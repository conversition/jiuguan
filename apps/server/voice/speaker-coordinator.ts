import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {VoiceSpeakerQueue,SPEAKER_CPU,SPEAKER_CUDA} from './speaker-queue.ts';
import {createSpeakerTask} from './speaker-task.ts';
import type {SpeakerWindow} from './speaker-adapter.ts';
import {isVoiceCandidateMethod} from './audio-candidates.ts';

type AnalysisHost={analysis(jobId:string,fileId:string):{status:string;result:unknown}};
export interface SpeakerCoordinatorConfig {dataRoot:string;python:string;script:string;ffmpeg:string;ffprobe:string;model:string;device?:'cpu'|'cuda';ortPythonPath?:string;runtimeSitePackages?:string;withGpu?:<T>(work:()=>Promise<T>,signal?:AbortSignal)=>Promise<T>}
const digestPattern=/^[a-f0-9]{64}$/u;
const idPattern=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const fail=(suffix:string)=>new Error(`voice-speaker-coordinator-${suffix}`);
const obj=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** Validate a result read directly from the trusted import service. Client data
 * never supplies source hashes or audio windows. No classification is asserted. */
export function windowsFromImport(host:AnalysisHost,jobId:string,fileId:string):{sourceDigest:string;windows:SpeakerWindow[]} {
  if(!idPattern.test(jobId)||!idPattern.test(fileId))throw fail('invalid');
  const analysis=host.analysis(jobId,fileId),result=analysis.result;
  if(analysis.status!=='needs-review'||!obj(result)||typeof result.sourceSha256!=='string'||!digestPattern.test(result.sourceSha256)
    ||!isVoiceCandidateMethod(result.method)||!Array.isArray(result.candidates))throw fail('analysis-not-ready');
  if(!result.candidates.length)throw fail('no-candidates');
  if(result.candidates.length>100000)throw fail('too-many-candidates');
  const windows=result.candidates.map((value,index)=>{
    if(!obj(value)||!Number.isSafeInteger(value.startMs)||!Number.isSafeInteger(value.endMs)
      || Number(value.startMs)<0||Number(value.endMs)-Number(value.startMs)<1000||Number(value.endMs)-Number(value.startMs)>15000
      ||value.speaker!=='unknown'||value.overlap!=='unknown'||value.expression!=='unknown'||value.status!=='needs-review')throw fail('analysis-invalid');
    return {id:`window_${String(index).padStart(4,'0')}`,startMs:Number(value.startMs),endMs:Number(value.endMs)};
  });
  return {sourceDigest:result.sourceSha256,windows};
}

async function fileDigest(path:string) {
  const h=createHash('sha256');for await(const piece of createReadStream(path))h.update(piece);return h.digest('hex');
}
async function validateConfig(config:SpeakerCoordinatorConfig):Promise<string> {
  if(!config||![config.dataRoot,config.python,config.script,config.ffmpeg,config.ffprobe,config.model].every(path=>typeof path==='string'&&isAbsolute(path)))throw fail('needs-configuration');
  try {
    const entries=await Promise.all([config.python,config.script,config.ffmpeg,config.ffprobe,config.model].map(path=>lstat(path)));
    if(entries.some(info=>!info.isFile()||info.isSymbolicLink()))throw fail('needs-configuration');
    return await fileDigest(config.model);
  } catch {throw fail('needs-configuration');}
}

/** Host creates exactly one instance while holding the data-root process lock.
 * Its start/queue state is backed by SQLite; no worker starts until start() is
 * explicitly called. Interrupted jobs are retried only on another start(). */
export class VoiceSpeakerCoordinator {
  private current:Promise<unknown>|null=null;
  private pendingStart=false;
  private closed=false;
  private constructor(private readonly config:SpeakerCoordinatorConfig,private readonly importHost:AnalysisHost,private readonly queue:VoiceSpeakerQueue){}
  static async open(config:SpeakerCoordinatorConfig,importHost:AnalysisHost) {
    // Validate syntax without loading models. Missing runtime is reported by capability/start.
    if(!config||!isAbsolute(config.dataRoot))throw fail('needs-configuration');
    const task=createSpeakerTask(config);
    const queue=await VoiceSpeakerQueue.open(config.dataRoot,input=>task.run(input));
    return new VoiceSpeakerCoordinator(config,importHost,queue);
  }
  async capability(){try{return {available:true as const,modelDigest:await validateConfig(this.config)};}catch{return {available:false as const,reason:'voice-speaker-coordinator-needs-configuration'};}}
  async start(jobId:string,fileId:string) {
    if(this.closed)throw fail('closed');
    if(this.pendingStart||this.current||this.queue.isBusy())throw fail('busy');
    this.pendingStart=true;
    try {
      const source=windowsFromImport(this.importHost,jobId,fileId),modelDigest=await validateConfig(this.config);
      if(this.closed)throw fail('closed');
      // Re-read after asynchronous model hashing; changing or removing an
      // import result while awaiting must not admit stale windows.
      const verified=windowsFromImport(this.importHost,jobId,fileId);
      if(JSON.stringify(source)!==JSON.stringify(verified))throw fail('analysis-changed');
      const job=this.queue.enqueue({jobId,fileId,...source,modelDigest,method:this.config.device==='cuda'?SPEAKER_CUDA:SPEAKER_CPU});
      if(['queued','interrupted','failed'].includes(job.status)) {
        const work=this.queue.run(job.id);this.current=work;
        void work.then(()=>{if(this.current===work)this.current=null;},()=>{if(this.current===work)this.current=null;});
        return this.queue.get(job.id)!;
      }
      return job;
    } finally {this.pendingStart=false;}
  }
  get(id:string){return this.queue.get(id);}
  getForImport(jobId:string,fileId:string){
    const current=windowsFromImport(this.importHost,jobId,fileId);
    return this.queue.getForImport({jobId,fileId,...current},false,this.config.device==='cuda'?SPEAKER_CUDA:SPEAKER_CPU);
  }
  // Cancelled work is hidden from normal results but must remain suppressed
  // for automatic dispatch, including after a server restart.
  getForImportForAuto(jobId:string,fileId:string){
    const current=windowsFromImport(this.importHost,jobId,fileId);
    return this.queue.getForImport({jobId,fileId,...current},true,this.config.device==='cuda'?SPEAKER_CUDA:SPEAKER_CPU);
  }
  list(limit?:number,before?:{createdAt:number;id:string}){return this.queue.list(limit,before);}
  getBatchPage(id:string,after?:number,limit?:number){return this.queue.getBatchPage(id,after,limit);}
  cancel(id:string){return this.queue.cancel(id);}
  isBusy(){return this.pendingStart||this.current!==null||this.queue.isBusy();}
  async drain(){if(this.current)await this.current;}
  async close(){this.closed=true;await this.drain();this.queue.close();}
}

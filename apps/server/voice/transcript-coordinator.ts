import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,mkdir,realpath} from 'node:fs/promises';
import {delimiter,isAbsolute,join,relative,sep} from 'node:path';
import {spawn} from 'node:child_process';
import {isVoiceCandidateMethod} from './audio-candidates.ts';
import {validAudioExpression,type AudioExpression,type ExpressionInput} from './audio-expression.ts';

export const VOICE_TRANSCRIPT_APPLICATION_ID=0x4a475654; // JGVT
export const VOICE_TRANSCRIPT_SCHEMA_VERSION=1;
type ImportHost={analysis(jobId:string,fileId:string):{status:string;result:unknown}};
export type TranscriptConfig={dataRoot:string;python:string;script:string;ffmpeg:string;model:string;dependencies?:string;runtimeSitePackages?:string;timeoutMs?:number;device?:'cpu'|'cuda';withGpu?:<T>(work:()=>Promise<T>,signal:AbortSignal)=>Promise<T>;expression?:{identity:string;analyze(input:ExpressionInput):Promise<AudioExpression>}};
type Row={id:string;fingerprint:string;job_id:string;file_id:string;source_digest:string;model_digest:string;script_digest:string;candidate_index:number;start_ms:number;end_ms:number;status:string;revision:number;result_json:string|null;error_code:string|null;created_at:number};
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const fail=(code:string)=>new Error(`voice-transcript-${code}`);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
async function digest(path:string,signal?:AbortSignal){const h=createHash('sha256');for await(const piece of createReadStream(path,{signal}))h.update(piece);return h.digest('hex');}

/** Source and offsets come only from the admitted import service. */
function candidate(host:ImportHost,jobId:string,fileId:string,index:number){
  if(!id(jobId)||!id(fileId)||!Number.isSafeInteger(index)||index<0||index>100000)throw fail('invalid');
  const analysis=host.analysis(jobId,fileId),result=analysis.result;
  if(analysis.status!=='needs-review'||!object(result)||!sha(result.sourceSha256)||!isVoiceCandidateMethod(result.method)||!Array.isArray(result.candidates))throw fail('analysis-not-ready');
  const item=result.candidates[index];
  if(!object(item)||!Number.isSafeInteger(item.startMs)||!Number.isSafeInteger(item.endMs)||Number(item.startMs)<0
    ||Number(item.endMs)<=Number(item.startMs)||Number(item.endMs)-Number(item.startMs)>30000||item.status!=='needs-review')throw fail('candidate-invalid');
  return {sourceDigest:result.sourceSha256,startMs:Number(item.startMs),endMs:Number(item.endMs)};
}
async function file(path:string){if(!isAbsolute(path))throw fail('needs-configuration');const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink())throw fail('needs-configuration');return realpath(path);}
type TranscriptResult={schemaVersion:1;sourceSha256:string;modelSha256:string;startMs:number;endMs:number;text:string;language:string|null;transcriptSource:'whisper-machine';humanVerified:false;device:'cpu'|'cuda';expression?:AudioExpression;expressionError?:string;expressionIdentity?:string};

/** Preserve legacy CPU identity while ensuring CUDA never reuses a CPU job. */
export function transcriptFingerprint(identity:readonly unknown[],device:'cpu'|'cuda'):string {
  return createHash('sha256').update(JSON.stringify(device==='cuda'?[...identity,'device:cuda']:identity)).digest('hex');
}
export function validTranscriptResult(result:TranscriptResult,input:{sourceDigest:string;modelDigest:string;startMs:number;endMs:number},device:'cpu'|'cuda'):boolean {
  return result?.schemaVersion===1&&result.sourceSha256===input.sourceDigest&&result.modelSha256===input.modelDigest&&result.startMs===input.startMs&&result.endMs===input.endMs
    &&typeof result.text==='string'&&result.text.length<=4000&&(result.language===null||typeof result.language==='string'&&/^[a-z-]{1,16}$/u.test(result.language))
    &&result.transcriptSource==='whisper-machine'&&result.humanVerified===false&&result.device===device;
}

/** Each native child is owned directly by Node. Cancellation waits for its
 * close event before releasing the coordinator or snapshot busy fence. */
export async function runTrackedTranscriptChild(command:string,args:string[],signal:AbortSignal,timeout:number,limit:number,stdin?:Buffer,allowWhisperErrors=false,env?:NodeJS.ProcessEnv):Promise<Buffer>{
  if(signal.aborted)throw fail('cancelled');
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{windowsHide:true,shell:false,stdio:[stdin?'pipe':'ignore','pipe','pipe'],env});
    const parts:Buffer[]=[],errors:Buffer[]=[];let size=0,errorSize=0,settled=false,stopping:Error|undefined;
    const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',cancel);error?reject(error):resolve(Buffer.concat(parts));};
    const stop=(error:Error)=>{if(stopping)return;stopping=error;child.kill();};const cancel=()=>stop(fail('cancelled'));const timer=setTimeout(()=>stop(fail('timeout')),timeout);
    signal.addEventListener('abort',cancel,{once:true});child.stdout!.on('data',(part:Buffer)=>{size+=part.length;if(size>limit)stop(fail('output-limit'));else parts.push(part);});
    child.stderr!.on('data',(part:Buffer)=>{if(allowWhisperErrors&&errorSize<8192){const keep=part.subarray(0,8192-errorSize);errors.push(keep);errorSize+=keep.length;}});
    child.on('error',()=>{if(child.pid===undefined)finish(stopping??fail('unavailable'));else stopping??=fail('unavailable');});
    child.on('close',code=>{
      let mapped:Error|undefined;
      if(code!==0&&allowWhisperErrors)try {
        const lines=Buffer.concat(errors).toString('utf8').trim().split(/\r?\n/u);
        const diagnostic:unknown=JSON.parse(lines.at(-1)??'');
        if(object(diagnostic)&&diagnostic.error==='voice-asr-cuda-unavailable')mapped=fail('cuda-unavailable');
        else if(object(diagnostic)&&diagnostic.error==='voice-asr-device-mismatch')mapped=fail('device-mismatch');
      }catch{/* stderr is untrusted and never exposed */}
      finish(stopping??(code===0?undefined:mapped??fail('failed')));
    });
    if(child.stdin){child.stdin.on('error',()=>{});child.stdin.end(stdin);}if(signal.aborted)cancel();
  });
}

/** One singleton per data root. The host enforces local authorization, shares
 * resource admission with other workers, and captures this ledger in snapshots. */
export class VoiceTranscriptCoordinator {
  private active:Promise<unknown>|null=null; private abort:AbortController|null=null; private pending=false;private closed=false;
  private constructor(private config:TranscriptConfig,private host:ImportHost,private db:DatabaseSync){}
  static async open(config:TranscriptConfig,host:ImportHost){
    if(!config||!isAbsolute(config.dataRoot)||config.dependencies!==undefined&&!isAbsolute(config.dependencies)||config.runtimeSitePackages!==undefined&&!isAbsolute(config.runtimeSitePackages)||!['cpu','cuda'].includes(config.device??'cpu')||(config.device==='cuda'&&typeof config.withGpu!=='function')||config.expression&&(!sha(config.expression.identity)||typeof config.expression.analyze!=='function'))throw fail('needs-configuration');
    const root=await realpath(config.dataRoot),voice=join(root,'voice'),staging=join(voice,'upload-staging');
    const v=await lstat(voice);if(!v.isDirectory()||v.isSymbolicLink()||!inside(root,await realpath(voice)))throw fail('storage-invalid');
    await mkdir(staging,{recursive:true});const s=await lstat(staging),actual=await realpath(staging);if(!s.isDirectory()||s.isSymbolicLink()||!inside(root,actual))throw fail('storage-invalid');
    const path=join(actual,'transcript-jobs.sqlite');let exists=false;try{const st=await lstat(path);exists=true;if(!st.isFile()||st.isSymbolicLink())throw fail('storage-invalid');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    const db=new DatabaseSync(path);try {
      const app=Number(db.prepare('PRAGMA application_id').get()?.application_id),ver=Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if(!((!exists&&app===0&&ver===0)||(app===VOICE_TRANSCRIPT_APPLICATION_ID&&ver===VOICE_TRANSCRIPT_SCHEMA_VERSION)))throw fail('schema-unsupported');
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA application_id=${VOICE_TRANSCRIPT_APPLICATION_ID};
        CREATE TABLE IF NOT EXISTS transcript_jobs(id TEXT PRIMARY KEY,fingerprint TEXT UNIQUE NOT NULL,job_id TEXT NOT NULL,file_id TEXT NOT NULL,
          source_digest TEXT NOT NULL,model_digest TEXT NOT NULL,script_digest TEXT NOT NULL,candidate_index INTEGER NOT NULL,start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,
          status TEXT NOT NULL,revision INTEGER NOT NULL,result_json TEXT,error_code TEXT,created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS transcript_jobs_candidate_lookup ON transcript_jobs(job_id,file_id,source_digest,candidate_index,start_ms,end_ms);
        PRAGMA user_version=${VOICE_TRANSCRIPT_SCHEMA_VERSION};
        UPDATE transcript_jobs SET status='interrupted',revision=revision+1,error_code='voice-transcript-interrupted' WHERE status='running';`);
      return new VoiceTranscriptCoordinator(config,host,db);
    }catch(e){db.close();throw e;}
  }
  async capability(){try{await Promise.all([this.config.python,this.config.script,this.config.ffmpeg,this.config.model,...(this.config.dependencies?[join(this.config.dependencies,'whisper','__init__.py')]:[])].map(file));if(this.config.runtimeSitePackages&&!(await lstat(this.config.runtimeSitePackages)).isDirectory())throw fail('needs-configuration');return {available:true as const,device:this.config.device??'cpu'};}catch{return {available:false as const,reason:'voice-transcript-needs-configuration'};}}
  private public(row:Row){return {id:row.id,jobId:row.job_id,fileId:row.file_id,candidateIndex:row.candidate_index,sourceDigest:row.source_digest,
    modelDigest:row.model_digest,startMs:row.start_ms,endMs:row.end_ms,status:row.status,revision:row.revision,result:row.result_json?JSON.parse(row.result_json) as TranscriptResult:null,errorCode:row.error_code,createdAt:row.created_at};}
  get(idValue:string){if(!id(idValue))throw fail('invalid');const row=this.db.prepare('SELECT * FROM transcript_jobs WHERE id=?').get(idValue) as Row|undefined;return row?this.public(row):null;}
  /** Stop automatic fan-out when the worker cannot launch, or three most
   * recent attempts failed in the worker. Ledger survives restart. A manual
   * successful retry clears the condition; no failure is asserted global. */
  automaticBlockReason(){
    const rows=this.db.prepare('SELECT status,error_code FROM transcript_jobs ORDER BY rowid DESC LIMIT 3').all() as Array<{status:string;error_code:string|null}>;
    if(rows[0]?.status==='failed'&&['voice-transcript-unavailable','voice-transcript-cuda-unavailable','voice-transcript-device-mismatch'].includes(rows[0].error_code??''))return 'voice-transcript-auto-worker-unavailable';
    const workerErrors=['voice-transcript-failed','voice-transcript-response-invalid','voice-transcript-timeout'];
    return rows.length===3&&rows.every(row=>row.status==='failed'&&row.error_code!==null&&workerErrors.includes(row.error_code))?'voice-transcript-auto-repeated-failures':null;
  }
  automaticBlockJob(){
    if(!this.automaticBlockReason())return null;
    const row=this.db.prepare('SELECT job_id AS jobId,file_id AS fileId,candidate_index AS candidateIndex FROM transcript_jobs ORDER BY rowid DESC LIMIT 1').get() as {jobId:string;fileId:string;candidateIndex:number}|undefined;
    return row?{jobId:row.jobId,fileId:row.fileId,candidateIndex:row.candidateIndex}:null;
  }
  getForImport(jobId:string,fileId:string,index:number,includeCancelled=false){const c=candidate(this.host,jobId,fileId,index);const row=this.db.prepare(`SELECT * FROM transcript_jobs WHERE job_id=? AND file_id=? AND candidate_index=? AND source_digest=? AND start_ms=? AND end_ms=? ${includeCancelled?'':"AND status<>'cancelled'"} ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(jobId,fileId,index,c.sourceDigest,c.startMs,c.endMs) as Row|undefined;return row?this.public(row):null;}
  /** The caller must supply a validated current import page. This is a bounded
   * ledger lookup only; start() independently rechecks the live source. */
  existingCandidates(jobId:string,fileId:string,items:readonly {index:number;sourceDigest:string;startMs:number;endMs:number}[]) {
    if(!id(jobId)||!id(fileId)||!Array.isArray(items)||items.length>50)throw fail('invalid');
    if(!items.length)return new Set<number>();
    const sourceDigest=items[0]!.sourceDigest,byIndex=new Map<number,{startMs:number;endMs:number}>();
    if(!sha(sourceDigest))throw fail('invalid');
    for(const item of items){if(!item||item.sourceDigest!==sourceDigest||!Number.isSafeInteger(item.index)||item.index<0||item.index>100000
      ||!Number.isSafeInteger(item.startMs)||!Number.isSafeInteger(item.endMs)||item.startMs<0||item.endMs<=item.startMs||item.endMs-item.startMs>30000||byIndex.has(item.index))throw fail('invalid');
      byIndex.set(item.index,item);}
    const rows=this.db.prepare(`SELECT candidate_index,start_ms,end_ms,status,result_json FROM transcript_jobs WHERE job_id=? AND file_id=? AND source_digest=? AND candidate_index IN (${items.map(()=>'?').join(',')}) ORDER BY created_at DESC,rowid DESC`)
      .all(jobId,fileId,sourceDigest,...items.map(item=>item.index)) as Array<{candidate_index:number;start_ms:number;end_ms:number;status:string;result_json:string|null}>;
    const found=new Set<number>(),seen=new Set<number>();for(const row of rows){const current=byIndex.get(row.candidate_index);if(!current||current.startMs!==row.start_ms||current.endMs!==row.end_ms||seen.has(row.candidate_index))continue;seen.add(row.candidate_index);
      // Revisit only successful legacy/outdated results when expression analysis
      // becomes available. Failed, cancelled and interrupted work stays stopped.
      if(this.config.expression&&row.status==='needs-review'){try{const result=JSON.parse(row.result_json??'null');if(result?.expressionIdentity!==this.config.expression.identity)continue;}catch{continue;}}
      found.add(row.candidate_index);}
    return found;
  }
  async start(jobId:string,fileId:string,index:number,assertAuthorization:()=>void=()=>{}){
    if(this.closed)throw fail('closed');if(this.pending||this.active)throw fail('busy');this.pending=true;
    try {
      const c=candidate(this.host,jobId,fileId,index);
      let python:string,script:string,ffmpeg:string,model:string;
      try{[python,script,ffmpeg,model]=await Promise.all([this.config.python,this.config.script,this.config.ffmpeg,this.config.model].map(file));}catch{throw fail('needs-configuration');}
      const [modelDigest,workerScriptDigest]=await Promise.all([digest(model),digest(script)]);
      const dependencyDigest=this.config.dependencies?await digest(await file(join(this.config.dependencies,'whisper','__init__.py'))):undefined;
      const baseScriptDigest=this.config.expression?createHash('sha256').update(JSON.stringify([workerScriptDigest,this.config.expression.identity])).digest('hex'):workerScriptDigest;
      const scriptDigest=dependencyDigest?createHash('sha256').update(JSON.stringify([baseScriptDigest,dependencyDigest])).digest('hex'):baseScriptDigest;
      if(this.closed)throw fail('closed');if(JSON.stringify(c)!==JSON.stringify(candidate(this.host,jobId,fileId,index)))throw fail('candidate-changed');
      const root=await realpath(this.config.dataRoot),originals=join(root,'voice','originals'),originalRoot=await realpath(originals),rootInfo=await lstat(originals);
      if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||!inside(root,originalRoot))throw fail('storage-invalid');
      const source=join(originalRoot,c.sourceDigest),entry=await lstat(source);if(!entry.isFile()||entry.isSymbolicLink()||!inside(originalRoot,await realpath(source)))throw fail('source-invalid');
      if(this.closed)throw fail('closed');if(JSON.stringify(c)!==JSON.stringify(candidate(this.host,jobId,fileId,index)))throw fail('candidate-changed');
      assertAuthorization();
      const identity:unknown[]=[jobId,fileId,index,c.sourceDigest,c.startMs,c.endMs,modelDigest,scriptDigest];
      const fingerprint=transcriptFingerprint(identity,this.config.device??'cpu');
      const newId=`transcript_${randomUUID().replaceAll('-','')}`,now=Date.now();
      this.db.prepare("INSERT OR IGNORE INTO transcript_jobs VALUES(?,?,?,?,?,?,?,?,?,?,'queued',1,NULL,NULL,?)").run(newId,fingerprint,jobId,fileId,c.sourceDigest,modelDigest,scriptDigest,index,c.startMs,c.endMs,now);
      const row=this.db.prepare('SELECT * FROM transcript_jobs WHERE fingerprint=?').get(fingerprint) as Row;
      let retryExpression=false;
      if(row.status==='needs-review'&&this.config.expression){try{const previous=JSON.parse(row.result_json??'null');retryExpression=typeof previous?.expressionError==='string';}catch{/* malformed persisted result is not silently retried */}}
      if(!retryExpression&&!['queued','failed','interrupted','cancelled'].includes(row.status))return this.public(row);
      const revision=row.revision+1;this.db.prepare("UPDATE transcript_jobs SET status='running',revision=?,result_json=NULL,error_code=NULL WHERE id=? AND revision=?").run(revision,row.id,row.revision);
      const controller=new AbortController();this.abort=controller;
      const work=this.runProcess({python,script,ffmpeg,model,source,...c,modelDigest,scriptDigest:workerScriptDigest,dependencyDigest,signal:controller.signal}).then(result=>{
        const json=JSON.stringify(result);this.db.prepare("UPDATE transcript_jobs SET status='needs-review',result_json=?,error_code=NULL WHERE id=? AND status='running' AND revision=?").run(json,row.id,revision);
      }).catch(error=>{
        const code=error instanceof Error&&/^voice-transcript-[a-z-]+$/u.test(error.message)?error.message:'voice-transcript-failed';
        this.db.prepare("UPDATE transcript_jobs SET status='failed',error_code=? WHERE id=? AND status='running' AND revision=?").run(code,row.id,revision);
      }).finally(()=>{this.active=null;this.abort=null;});
      this.active=work;return this.get(row.id)!;
    } finally {this.pending=false;}
  }
  private async runProcess(input:{python:string;script:string;ffmpeg:string;model:string;source:string;sourceDigest:string;modelDigest:string;scriptDigest:string;dependencyDigest?:string;startMs:number;endMs:number;signal:AbortSignal}):Promise<TranscriptResult>{
    const timeout=this.config.timeoutMs??600000;if(!Number.isSafeInteger(timeout)||timeout<1000||timeout>3600000)throw fail('needs-configuration');
    const pcm=await runTrackedTranscriptChild(input.ffmpeg,['-nostdin','-v','error','-ss',String(input.startMs/1000),'-i',input.source,'-t',String((input.endMs-input.startMs)/1000),'-map','0:a:0','-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],input.signal,60000,30*16000*2+3200);
    if(!pcm.length||pcm.length%2||Math.abs(pcm.length/32000-(input.endMs-input.startMs)/1000)>0.15)throw fail('audio-invalid');
    const device=this.config.device??'cpu';
    const pythonPath=[this.config.dependencies,this.config.runtimeSitePackages].filter((v):v is string=>!!v).join(delimiter);
    const run=()=>runTrackedTranscriptChild(input.python,['-B',input.script,'--source',input.source,'--model',input.model,'--ffmpeg',input.ffmpeg,'--start',String(input.startMs/1000),'--end',String(input.endMs/1000),'--pcm-input',...(device==='cuda'?['--device','cuda']:[])],input.signal,timeout,128*1024,pcm,true,pythonPath?{...process.env,PYTHONPATH:pythonPath}:undefined);
    const raw=device==='cuda'?await this.config.withGpu!(run,input.signal):await run();
    let result:TranscriptResult;try{result=JSON.parse(raw.toString('utf8'));}catch{throw fail('response-invalid');}
    if(!validTranscriptResult(result,input,device)||await digest(input.script)!==input.scriptDigest||input.dependencyDigest&&(!this.config.dependencies||await digest(join(this.config.dependencies,'whisper','__init__.py'))!==input.dependencyDigest))throw fail('response-invalid');
    if(this.config.expression){
      result.expressionIdentity=this.config.expression.identity;
      try{const expression=await this.config.expression.analyze({...input,pcm});if(!validAudioExpression(expression,input))throw new Error('voice-expression-response-invalid');result.expression=expression;}
      catch(error){if(input.signal.aborted)throw fail('cancelled');result.expressionError=error instanceof Error&&/^voice-expression-[a-z-]+$/u.test(error.message)?error.message:'voice-expression-unavailable';}
    }
    return result;
  }
  cancel(idValue:string){const row=this.get(idValue);if(!row||!['queued','running','failed','interrupted'].includes(row.status))throw fail('state');this.db.prepare("UPDATE transcript_jobs SET status='cancelled',revision=revision+1,error_code=NULL WHERE id=? AND revision=?").run(idValue,row.revision);if(this.active&&row.status==='running')this.abort?.abort();return this.get(idValue);}
  isBusy(){return this.pending||!!this.active;}
  async drain(){if(this.active)await this.active;}
  async close(){this.closed=true;await this.drain();this.db.close();}
}

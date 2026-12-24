import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { prepareVoiceTraining, type TrainingPrepareSource } from './training-prepare.ts';
import type { TrainingResources } from './training-preflight.ts';

type Source = TrainingPrepareSource & { name: string; transcriptText: string };
type State = { version:1; sources:Source[]; job: null | { status:'preparing'|'interrupted'|'prepared'|'blocked'|'failed'; jobId?:string; reasons?:string[]; errorCode?:string } };
type Prepare = typeof prepareVoiceTraining;
const inside=(root:string,p:string)=>{const r=relative(root,p);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
const validId=(v:unknown):v is string=>typeof v==='string' && /^rec_[a-f0-9]{32}$/u.test(v);
/** Local staging service. Callers must authorize access and obtain user attestations;
 * this only prepares a dataset and does not train or start a model. */
export class VoiceTrainingStore {
  readonly #dataRoot:string; readonly #root:string; readonly #sourcesRoot:string; readonly #file:string;
  readonly #ffmpeg:string; readonly #ffprobe:string; readonly #prepare:Prepare;
  #state:State; #busy=false;
  constructor(config:{dataRoot:string;ffmpeg:string;ffprobe:string;prepare?:Prepare}) {
    if (![config.dataRoot,config.ffmpeg,config.ffprobe].every(isAbsolute)) throw new Error('training-config-invalid');
    this.#dataRoot=realpathSync(config.dataRoot); this.#ffmpeg=config.ffmpeg; this.#ffprobe=config.ffprobe; this.#prepare=config.prepare ?? prepareVoiceTraining;
    const voice=join(this.#dataRoot,'voice'); mkdirSync(voice,{recursive:true});
    if(lstatSync(voice).isSymbolicLink() || !inside(this.#dataRoot,realpathSync(voice))) throw new Error('training-storage-invalid');
    this.#root=join(voice,'training-inputs'); mkdirSync(this.#root,{recursive:true});
    if(lstatSync(this.#root).isSymbolicLink() || !inside(voice,realpathSync(this.#root))) throw new Error('training-storage-invalid');
    this.#sourcesRoot=join(this.#root,'sources'); mkdirSync(this.#sourcesRoot,{recursive:true});
    if(lstatSync(this.#sourcesRoot).isSymbolicLink() || !inside(this.#root,realpathSync(this.#sourcesRoot))) throw new Error('training-storage-invalid');
    this.#file=join(this.#root,'state.json');
    if(existsSync(this.#file) && lstatSync(this.#file).isSymbolicLink()) throw new Error('training-storage-invalid');
    if(existsSync(this.#file)) {
      let s:State; try{s=JSON.parse(readFileSync(this.#file,'utf8'));}catch{throw new Error('training-state-invalid');}
      if(s?.version!==1 || !Array.isArray(s.sources) || s.sources.length>10000 || s.sources.some(x=>!x || !validId(x.id) || x.relativePath!==`${x.id}.wav` || typeof x.digest!=='string' || !/^[a-f0-9]{64}$/u.test(x.digest) || typeof x.name!=='string' || !x.name.trim() || x.name.length>100 || !Number.isSafeInteger(x.durationMs) || x.durationMs<=0 || x.durationMs>86400000 || !['speech','event'].includes(x.kind) || !['verified','missing'].includes(x.authorization) || !['verified','ambiguous'].includes(x.speaker) || !['verified','missing'].includes(x.transcript) || typeof x.transcriptText!=='string' || x.transcriptText.length>100000 || (x.kind==='speech' && x.transcript==='verified' && !x.transcriptText.trim())) || new Set(s.sources.map(x=>x.id)).size!==s.sources.length || new Set(s.sources.map(x=>x.digest)).size!==s.sources.length || !(s.job===null || (s.job && ['preparing','interrupted','prepared','blocked','failed'].includes(s.job.status) && (s.job.jobId===undefined || (typeof s.job.jobId==='string' && /^[a-f0-9-]{36}$/u.test(s.job.jobId))) && (s.job.errorCode===undefined || typeof s.job.errorCode==='string') && (s.job.reasons===undefined || (Array.isArray(s.job.reasons) && s.job.reasons.every(x=>typeof x==='string')))))) throw new Error('training-state-invalid');
      this.#state=s;
      if(s.job?.status==='preparing'){s.job={status:'interrupted',errorCode:'training-process-interrupted'};this.#save();}
    } else this.#state={version:1,sources:[],job:null};
    // This store is a process singleton. Only our own generated, unreferenced
    // regular files are removed after recovery; never follow links or recurse.
    const referenced=new Set(this.#state.sources.map(s=>s.relativePath));
    for(const name of readdirSync(this.#sourcesRoot)) if (/^rec_[a-f0-9]{32}\.wav$/u.test(name) && !referenced.has(name)) {
      const p=join(this.#sourcesRoot,name); if(lstatSync(p).isFile()) unlinkSync(p);
    }
  }
  #save(){const temp=join(this.#root,`.state-${randomUUID()}.tmp`);writeFileSync(temp,JSON.stringify(this.#state),{flag:'wx'});renameSync(temp,this.#file);}
  status(){return {sources:this.#state.sources.map(({relativePath:_,...s})=>({...s})),job:this.#state.job ? {...this.#state.job,...(this.#state.job.reasons ? {reasons:[...this.#state.job.reasons]} : {})} : null};}
  import(input:{name:string;audio:Buffer;durationMs:number;kind:'speech'|'event';rightsConfirmed:boolean;speakerConfirmed:boolean;transcriptText:string;transcriptConfirmed:boolean}) {
    if(this.#busy) throw new Error('training-busy');
    if(!input || typeof input.name!=='string' || !input.name.trim() || input.name.length>100 || !Buffer.isBuffer(input.audio) || input.audio.length<44 || input.audio.length>128*1024*1024 || input.audio.toString('ascii',0,4)!=='RIFF' || input.audio.toString('ascii',8,12)!=='WAVE' || input.audio.readUInt32LE(4)+8!==input.audio.length || !Number.isSafeInteger(input.durationMs) || input.durationMs<=0 || input.durationMs>86400000 || !['speech','event'].includes(input.kind) || typeof input.rightsConfirmed!=='boolean' || typeof input.speakerConfirmed!=='boolean' || typeof input.transcriptConfirmed!=='boolean' || typeof input.transcriptText!=='string' || input.transcriptText.length>100000 || (input.transcriptConfirmed && input.kind==='speech' && !input.transcriptText.trim())) throw new Error('training-input-invalid');
    const digest=createHash('sha256').update(input.audio).digest('hex');
    if(this.#state.sources.some(s=>s.digest===digest)) throw new Error('training-source-duplicate');
    const id=`rec_${randomUUID().replaceAll('-','')}`, relativePath=`${id}.wav`;
    writeFileSync(join(this.#sourcesRoot,relativePath),input.audio,{flag:'wx'});
    const source:Source={id,name:input.name.trim(),relativePath,digest,durationMs:input.durationMs,kind:input.kind,authorization:input.rightsConfirmed?'verified':'missing',speaker:input.speakerConfirmed?'verified':'ambiguous',transcript:input.transcriptConfirmed?'verified':'missing',transcriptText:input.transcriptText};
    const previousJob=this.#state.job;
    this.#state.sources.push(source); this.#state.job=null;
    try{this.#save();}catch(e){this.#state.sources.pop();this.#state.job=previousJob;try{unlinkSync(join(this.#sourcesRoot,relativePath));}catch{}throw e;}
    return this.status().sources.find(s=>s.id===id)!;
  }
  async prepare(resources:TrainingResources){
    if(this.#busy) throw new Error('training-busy'); this.#busy=true;
    try {
      this.#state.job={status:'preparing'}; this.#save();
      const result=await this.#prepare({dataRoot:this.#dataRoot,sourceRoot:this.#sourcesRoot,ffmpeg:this.#ffmpeg,ffprobe:this.#ffprobe},this.#state.sources,resources);
      this.#state.job=result.status==='blocked'?{status:'blocked',reasons:[...result.reasons]}:{status:'prepared',jobId:result.jobId};
      this.#save(); return this.status().job;
    } catch(error){this.#state.job={status:'failed',errorCode:'training-prepare-failed'};this.#save();throw error;} finally {this.#busy=false;}
  }
}

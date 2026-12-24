import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,lstatSync} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,stat,unlink} from 'node:fs/promises';
import {delimiter,extname,isAbsolute,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readVoiceWavChunks} from './wav-chunks.ts';
import {runTrackedTranscriptChild} from './transcript-coordinator.ts';
import {validateReferenceTrialTarget,type ReferenceTrialTarget} from './reference-trial-contract.ts';
import type {ReferenceTrialRequest} from './reference-trial-client.ts';

/** This is an intelligibility smoke test, not proof of accent, identity, or emotion. */
export function chineseQualityPolicy(mode:string,skipChineseQualityGate:boolean){
  return mode==='ja-to-zh'&&skipChineseQualityGate?'advisory':'required';
}
export const CHINESE_TRIAL_TEXT='今天的天气很好，我们一起出门走走吧。';
const QUALITY_VERSION='chinese-trial-whisper-cuda-v3';
export type ChineseReferenceQuality='pass'|'fail'|'unknown';
export type ChineseQualityKey={audioDigest:string;referenceTextDigest:string;modelDigest:string;asrFingerprint:string;target:ReferenceTrialTarget;nativeWhisper?:boolean};
export type ChineseQualityInput=Omit<ChineseQualityKey,'asrFingerprint'> & {referencePath:string;referenceText:string};
export type ChineseQualityLookupInput=Omit<ChineseQualityInput,'referencePath'|'referenceText'>;
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
const digestFile=async(path:string)=>{const h=createHash('sha256');for await(const part of createReadStream(path))h.update(part as Buffer);return h.digest('hex');};
function keyValues(key:ChineseQualityKey){
  if(!key||![key.audioDigest,key.referenceTextDigest,key.modelDigest,key.asrFingerprint].every(sha))throw new Error('voice-quality-key-invalid');
  if(key.nativeWhisper!==undefined&&typeof key.nativeWhisper!=='boolean')throw new Error('voice-quality-key-invalid');
  const target=validateReferenceTrialTarget(key.target);
  if(key.nativeWhisper===true&&target.targetDelivery!=='whisper')throw new Error('voice-quality-key-invalid');
  return [key.audioDigest,key.referenceTextDigest,key.modelDigest,key.asrFingerprint,target.targetEmotion,target.targetDelivery,key.nativeWhisper?1:0] as const;
}
export function createChineseReferenceQualitySchema(db:DatabaseSync){db.exec(`CREATE TABLE IF NOT EXISTS voice_chinese_reference_quality_v3 (
  audio_digest TEXT NOT NULL, reference_text_digest TEXT NOT NULL, model_digest TEXT NOT NULL, asr_fingerprint TEXT NOT NULL,
  emotion TEXT NOT NULL, delivery TEXT NOT NULL, native_whisper INTEGER NOT NULL CHECK(native_whisper IN (0,1)), outcome TEXT NOT NULL CHECK(outcome IN ('pass','fail','unknown')),
  asr_language TEXT, similarity REAL NOT NULL, audio_output_digest TEXT NOT NULL, assessed_at INTEGER NOT NULL,
  PRIMARY KEY(audio_digest,reference_text_digest,model_digest,asr_fingerprint,emotion,delivery,native_whisper));`);}
/** Unknown includes no table, missing identity, inconclusive or unavailable evaluation. */
function readChineseReferenceQuality(db:DatabaseSync,key:ChineseQualityKey):ChineseReferenceQuality|null {
  const values=keyValues(key);if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_chinese_reference_quality_v3'").get())return null;
  const row=db.prepare(`SELECT outcome FROM voice_chinese_reference_quality_v3 WHERE audio_digest=? AND reference_text_digest=? AND model_digest=? AND asr_fingerprint=? AND emotion=? AND delivery=? AND native_whisper=?`).get(...values);
  return row?.outcome==='pass'||row?.outcome==='fail'||row?.outcome==='unknown'?row.outcome:null;
}
export function getChineseReferenceQuality(db:DatabaseSync,key:ChineseQualityKey):ChineseReferenceQuality {
  try{return readChineseReferenceQuality(db,key)??'unknown';}catch{return 'unknown';}
}
const norm=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[氣們門]/gu,c=>({'氣':'气','們':'们','門':'门'}[c]!)).replace(/[^\p{L}\p{N}]/gu,'');
function distance(a:string,b:string){const x=Array.from(a),y=Array.from(b);let prev=Array.from({length:y.length+1},(_,i)=>i);
  for(let i=0;i<x.length;i++){const curr=[i+1];for(let j=0;j<y.length;j++)curr.push(Math.min(curr[j]!+1,prev[j+1]!+1,prev[j]!+(x[i]===y[j]?0:1)));prev=curr;}return prev[y.length]!;}
export function classifyChineseTrial(text:string,language:string|null):{outcome:ChineseReferenceQuality;similarity:number}{
  if(typeof text!=='string'||text.length>4000||!(language===null||typeof language==='string'&&/^[a-z-]{1,16}$/u.test(language)))return {outcome:'unknown',similarity:0};
  const actual=norm(text),expected=norm(CHINESE_TRIAL_TEXT),similarity=Math.max(0,1-distance(actual,expected)/Math.max(actual.length,expected.length));
  // Short or ambiguous recognitions are unknown; clearly Japanese speech or a
  // substantially different full-length sentence is a failed Chinese trial.
  if(actual.length<6)return {outcome:'unknown',similarity};
  if(language==='zh'&&similarity>=0.8&&!/[\u3040-\u30ff]/u.test(actual))return {outcome:'pass',similarity};
  if((language==='ja'&&/[\u3040-\u30ff]/u.test(actual))||(actual.length>=8&&similarity<0.35))return {outcome:'fail',similarity};
  return {outcome:'unknown',similarity};
}

export type ChineseQualityConfig={dataRoot:string;scratchRoot:string;python:string;script:string;ffmpeg:string;model:string;dependencies:string;runtimeSitePackages:string;
  synthesize:(input:ReferenceTrialRequest,assertCurrent:()=>void,nativeWhisper:boolean)=>Promise<{wav:Buffer;modelDigest:string}>;
  withGpu:<T>(work:()=>Promise<T>,signal:AbortSignal)=>Promise<T>;
  /** Trusted host test seam; production always uses tracked child processes. */
  runChild?:typeof runTrackedTranscriptChild;
  onEvidence?:(e:{outcome:ChineseReferenceQuality;language:string|null;similarity:number;device:'cuda';outputDigest:string})=>void;
  onUnavailable?:(code:string)=>void};
/** The caller owns task admission and snapshot mutation fencing. GPU gates are
 * entered separately by synthesize and Whisper; they must never be nested. */
export function createChineseReferenceQualityHost(config:ChineseQualityConfig){
  let identityCache:{signature:string;digest:string}|undefined;
  const runChild=config.runChild??runTrackedTranscriptChild;
  const fingerprint=async()=>{
    const whisperRoot=join(config.dependencies,'whisper'),whisperFiles:string[]=[];
    const walk=async(dir:string):Promise<void>=>{const entries=await readdir(dir,{withFileTypes:true});for(const entry of entries){
      if(entry.isSymbolicLink())throw new Error('voice-quality-config-invalid');
      const path=join(dir,entry.name);if(entry.isDirectory()){if(entry.name!=='__pycache__')await walk(path);}
      else if(entry.isFile()&&['.py','.json','.npz','.tiktoken'].includes(extname(entry.name).toLowerCase()))whisperFiles.push(path);
      if(whisperFiles.length>4096)throw new Error('voice-quality-config-invalid');
    }};
    await walk(whisperRoot);if(!whisperFiles.includes(join(whisperRoot,'__init__.py')))throw new Error('voice-quality-config-invalid');
    const versions:string[]=[];
    for(const name of ['torch','numpy']){
      const candidates=[join(config.dependencies,name),join(config.runtimeSitePackages,name)];
      const packageRoot=candidates.find(path=>existsSync(join(path,'version.py')));if(!packageRoot)throw new Error('voice-quality-config-invalid');
      for(const entry of ['version.py','__init__.py']){const path=join(packageRoot,entry);if(existsSync(path))versions.push(path);}
    }
    const files=[config.model,config.script,config.ffmpeg,config.python,...whisperFiles.sort(),...versions];
    const stats=await Promise.all(files.map(async p=>{if(!isAbsolute(p))throw new Error('voice-quality-config-invalid');const l=await lstat(p);if(!l.isFile()||l.isSymbolicLink())throw new Error('voice-quality-config-invalid');return stat(p);}));
    const signature=JSON.stringify(stats.map((s,i)=>[files[i],s.size,s.mtimeMs,s.ctimeMs]));
    if(identityCache && identityCache.signature===signature)return identityCache.digest;
    const digests=await Promise.all(files.map(digestFile));
    const post=await Promise.all(files.map(path=>stat(path)));if(JSON.stringify(post.map((s,i)=>[files[i],s.size,s.mtimeMs,s.ctimeMs]))!==signature)throw new Error('voice-quality-config-changed');
    const digest=hash(JSON.stringify([QUALITY_VERSION,CHINESE_TRIAL_TEXT,'cuda',...digests]));identityCache={signature,digest};return digest;
  };
  // Disposable cache: keep quality writes outside voice.sqlite so they never
  // invalidate the frozen render snapshot or alter human feedback/training.
  const dbPath=join(config.dataRoot,'voice','quality-cache.sqlite');
  const withDb=<T>(fn:(db:DatabaseSync)=>T):T=>{
    if(existsSync(dbPath)){const info=lstatSync(dbPath);if(!info.isFile()||info.isSymbolicLink())throw new Error('voice-quality-storage-invalid');}
    const db=new DatabaseSync(dbPath);try{
      db.exec('PRAGMA busy_timeout=5000');const app=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if(app===0&&version===0&&!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()){
        db.exec('BEGIN IMMEDIATE');try{db.exec('PRAGMA application_id=1246189137');createChineseReferenceQualitySchema(db);db.exec('PRAGMA user_version=1; COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
      }else if(app!==1246189137||version!==1)throw new Error('voice-quality-schema-unsupported');
      createChineseReferenceQualitySchema(db);
      return fn(db);
    }finally{db.close();}
  };
  const lookup=async(input:ChineseQualityLookupInput):Promise<ChineseReferenceQuality|'inconclusive'>=>{try{const key={...input,asrFingerprint:await fingerprint()};const result=withDb(db=>readChineseReferenceQuality(db,key));return result==='unknown'?'inconclusive':result??'unknown';}catch{return 'unknown';}};
  const qualify=async(input:ChineseQualityInput,assertCurrent:()=>void):Promise<ChineseReferenceQuality>=>{
    let temp:string|undefined,admissionFailed=false;
    const check=()=>{try{assertCurrent();}catch(error){admissionFailed=true;throw error;}};
    try{
      if(typeof assertCurrent!=='function'||!isAbsolute(input.referencePath)||typeof input.referenceText!=='string'||!input.referenceText.trim()||input.referenceText.length>2000||hash(input.referenceText)!==input.referenceTextDigest)throw new Error('voice-quality-reference-invalid');
      const asrFingerprint=await fingerprint(),key:ChineseQualityKey={...input,asrFingerprint};keyValues(key);check();
      const referenceStat=await lstat(input.referencePath);if(!referenceStat.isFile()||referenceStat.isSymbolicLink()||await digestFile(input.referencePath)!==input.audioDigest)throw new Error('voice-quality-reference-changed');
      const cached=withDb(db=>readChineseReferenceQuality(db,key));if(cached!==null){check();return cached;}
      const synthesis=await config.synthesize({text:CHINESE_TRIAL_TEXT,referencePath:input.referencePath,referenceText:input.referenceText,expectedModelDigest:input.modelDigest,target:input.target},check,input.nativeWhisper===true);
      check();if(synthesis.modelDigest!==input.modelDigest)throw new Error('voice-quality-model-changed');
      const wav=synthesis.wav,{format,data}=readVoiceWavChunks(wav);const byteRate=format.readUInt32LE(8),duration=data.length/byteRate;
      if(!byteRate||!Number.isFinite(duration)||duration<=0||duration>30||wav.length>32*1024*1024)throw new Error('voice-quality-audio-invalid');
      await mkdir(config.scratchRoot,{recursive:true});const root=await realpath(config.scratchRoot);if(!isAbsolute(root)||(await lstat(config.scratchRoot)).isSymbolicLink())throw new Error('voice-quality-storage-invalid');
      temp=join(root,`quality-${randomUUID()}.wav`);const handle=await open(temp,'wx',0o600);try{await handle.writeFile(wav);}finally{await handle.close();}
      const controller=new AbortController();const pcm=await runChild(config.ffmpeg,['-nostdin','-v','error','-i',temp,'-map','0:a:0','-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],controller.signal,60000,30*16000*2+3200);
      check();const env={...process.env,PYTHONPATH:[config.dependencies,config.runtimeSitePackages].join(delimiter)};
      const raw=await config.withGpu(()=>{check();return runChild(config.python,['-B',config.script,'--source',temp!,'--model',config.model,'--ffmpeg',config.ffmpeg,'--start','0','--end',String(duration),'--pcm-input','--device','cuda'],controller.signal,600000,128*1024,pcm,true,env);},controller.signal);
      check();const result:unknown=JSON.parse(raw.toString('utf8'));if(!result||typeof result!=='object')throw new Error('voice-quality-asr-invalid');
      const r=result as Record<string,unknown>;if(r.device!=='cuda'||r.transcriptSource!=='whisper-machine'||r.humanVerified!==false||r.sourceSha256!==hash(wav)||r.modelSha256!==await digestFile(config.model)||typeof r.text!=='string'||!(r.language===null||typeof r.language==='string'))throw new Error('voice-quality-asr-invalid');
      if(await fingerprint()!==asrFingerprint||await digestFile(input.referencePath)!==input.audioDigest)throw new Error('voice-quality-identity-changed');check();
      const verdict=classifyChineseTrial(r.text,r.language as string|null);
      config.onEvidence?.({...verdict,language:r.language as string|null,device:'cuda',outputDigest:hash(wav)});
      withDb(db=>db.prepare(`INSERT OR REPLACE INTO voice_chinese_reference_quality_v3 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(...keyValues(key),verdict.outcome,r.language as string|null,verdict.similarity,hash(wav),Date.now()));
      return verdict.outcome;
    }catch(error){if(admissionFailed||error instanceof Error&&['voice-waiting-runtime','voice-waiting-resource'].includes(error.message))throw error;const code=error instanceof Error&&/^voice-(?:quality|transcript|reference|render)-[a-z-]+$/u.test(error.message)?error.message:'voice-quality-unavailable';config.onUnavailable?.(code);return 'unknown';}finally{if(temp)await unlink(temp).catch(()=>{});}
  };
  return {fingerprint,lookup,qualify};
}

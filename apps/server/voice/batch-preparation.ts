import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {lstat,mkdir,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import {VoiceLibraryAssets} from './library-assets.ts';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';

export const VOICE_BATCH_PREPARATION_APPLICATION_ID=0x4a475642;
export const VOICE_BATCH_PREPARATION_SCHEMA_VERSION=1;
type Candidate={index:number;sourceDigest:string;startMs:number;endMs:number};
type Page={analysisDigest:string;items:Candidate[];nextOffset:number|null};
type Suggestion={voiceId:string|null;emotion:'happy'|'sad'|'angry'|null;delivery:'normal'|'gentle'|'whisper'|null;conflict:boolean};
type Host={gate:VoiceSnapshotGate;page(jobId:string,fileId:string,offset:number,digest?:string):Page;
  revisionToken(jobId:string,fileId:string):string;suggest(jobId:string,fileId:string):Suggestion;preview(input:{jobId:string;fileId:string;candidateIndex:number;expectedSourceDigest:string;expectedStartMs:number;expectedEndMs:number},verifiedSourcePath:string):Promise<Buffer>};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const fail=(s:string):never=>{throw new Error(`voice-batch-preparation-${s}`);};
const candidateKey=(jobId:string,fileId:string,analysisDigest:string,c:Candidate)=>createHash('sha256').update(JSON.stringify([jobId,fileId,c.index,analysisDigest,c.sourceDigest,c.startMs,c.endMs])).digest('hex');
function authorize(check:()=>void){if(typeof check!=='function')fail('forbidden');const value=check() as unknown;if(value&&typeof (value as {then?:unknown}).then==='function')fail('forbidden');}
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
async function sourceHash(path:string){const h=createHash('sha256');for await(const chunk of createReadStream(path))h.update(chunk as Buffer);return h.digest('hex');}
/** A prepared reference remains unverified; it is never a ready library sample. */
export class VoiceBatchPreparation {
  private busy=false;
  private stopped=false;
  private idleWaiters:Array<()=>void>=[];
  private constructor(private db:DatabaseSync,private root:string,private host:Host){}
  static async open(root:string,host:Host){
    if(!isAbsolute(root)||!host?.gate)fail('invalid');
    return host.gate.runMutation(async lease=>{
      const actual=await realpath(root),voice=join(actual,'voice'),vs=await lstat(voice),vr=await realpath(voice);
      if(!vs.isDirectory()||vs.isSymbolicLink()||!inside(actual,vr))fail('storage');
      const staging=join(vr,'upload-staging');await mkdir(staging,{recursive:true});const st=await lstat(staging),sr=await realpath(staging);
      if(!st.isDirectory()||st.isSymbolicLink()||!inside(vr,sr))fail('storage');
      const path=join(sr,'batch-preparation.sqlite');let exists=false;
      try{const f=await lstat(path);exists=true;if(!f.isFile()||f.isSymbolicLink())fail('storage');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
      lease.assert();const db=new DatabaseSync(path);
      try{const app=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
        if(!((!exists&&app===0&&version===0)||(app===VOICE_BATCH_PREPARATION_APPLICATION_ID&&version===VOICE_BATCH_PREPARATION_SCHEMA_VERSION)))fail('schema');
        if(exists)validatePreparedCandidateRows(db);
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS prepared_candidates(
          key TEXT PRIMARY KEY,job_id TEXT NOT NULL,file_id TEXT NOT NULL,candidate_index INTEGER NOT NULL,analysis_digest TEXT NOT NULL,source_digest TEXT NOT NULL,
          start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,voice_id TEXT,emotion TEXT,delivery TEXT,style_conflict INTEGER NOT NULL,asset_digest TEXT NOT NULL,created_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS prepared_failures(key TEXT PRIMARY KEY,job_id TEXT NOT NULL,file_id TEXT NOT NULL,candidate_index INTEGER NOT NULL,analysis_digest TEXT NOT NULL,source_digest TEXT NOT NULL,start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,error_code TEXT NOT NULL,created_at INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS prepared_candidates_page ON prepared_candidates(job_id,file_id,candidate_index,key);
          PRAGMA application_id=${VOICE_BATCH_PREPARATION_APPLICATION_ID}; PRAGMA user_version=${VOICE_BATCH_PREPARATION_SCHEMA_VERSION};`);
        return new VoiceBatchPreparation(db,actual,host);
      }catch(e){db.close();throw e;}
    });
  }
  async preparePage(input:{jobId:string;fileId:string;offset:number;analysisDigest?:string},assertAdmin:()=>void){
    if(this.busy)fail('busy');if(this.stopped)fail('stopped');if(!input||!id(input.jobId)||!id(input.fileId)||!Number.isSafeInteger(input.offset)||input.offset<0||typeof assertAdmin!=='function')fail('invalid');
    authorize(assertAdmin);this.busy=true;
    try{return await this.host.gate.runMutation(async lease=>{
      const revision=this.host.revisionToken(input.jobId,input.fileId),page=this.host.page(input.jobId,input.fileId,input.offset,input.analysisDigest);if(!sha(page.analysisDigest)||page.items.length>50||revision!==this.host.revisionToken(input.jobId,input.fileId))fail('stale');
      const suggestion=this.host.suggest(input.jobId,input.fileId);
      if(!suggestion||!(suggestion.voiceId===null||id(suggestion.voiceId))||!(suggestion.emotion===null||['happy','sad','angry'].includes(suggestion.emotion))
        ||!(suggestion.delivery===null||['normal','gentle','whisper'].includes(suggestion.delivery))||typeof suggestion.conflict!=='boolean')fail('invalid');
      const results:Array<{index:number;status:'needs-review'|'failed';assetDigest?:string;errorCode?:string}>=[];
      const selected=page.items.slice(0,8);let nextOffset=page.items.length>8?page.items[8]!.index:page.nextOffset;
      if(!selected.length)return {analysisDigest:page.analysisDigest,nextOffset,results};
      const sourceDigest=selected[0]!.sourceDigest;if(!sha(sourceDigest)||selected.some(c=>c.sourceDigest!==sourceDigest))fail('invalid');
      const voiceDirectory=join(this.root,'voice'),voiceInfo=await lstat(voiceDirectory),voiceRoot=await realpath(voiceDirectory);
      if(!voiceInfo.isDirectory()||voiceInfo.isSymbolicLink()||!inside(this.root,voiceRoot))fail('storage');
      const originalDirectory=join(voiceRoot,'originals'),originalInfo=await lstat(originalDirectory),originalRoot=await realpath(originalDirectory);
      if(!originalInfo.isDirectory()||originalInfo.isSymbolicLink()||!inside(voiceRoot,originalRoot))fail('storage');
      const sourcePath=join(originalRoot,sourceDigest),before=await lstat(sourcePath),resolved=await realpath(sourcePath);
      if(!before.isFile()||before.isSymbolicLink()||!inside(originalRoot,resolved)||await sourceHash(resolved)!==sourceDigest)fail('source-changed');
      const pending:Array<{key:string;c:Candidate;assetDigest?:string;errorCode?:string}>=[];
      for(const c of selected){
        if(this.stopped){nextOffset=c.index;break;}
        authorize(assertAdmin);lease.assert();
        if(!Number.isSafeInteger(c.index)||!sha(c.sourceDigest)||!Number.isSafeInteger(c.startMs)||!Number.isSafeInteger(c.endMs)||c.endMs-c.startMs<3000||c.endMs-c.startMs>15000)fail('invalid');
        const key=candidateKey(input.jobId,input.fileId,page.analysisDigest,c);
        const existing=this.db.prepare('SELECT asset_digest FROM prepared_candidates WHERE key=?').get(key) as {asset_digest:string}|undefined;
        if(existing){await (await VoiceLibraryAssets.open(this.root)).verify(existing.asset_digest);results.push({index:c.index,status:'needs-review',assetDigest:existing.asset_digest});continue;}
        const failed=this.db.prepare('SELECT error_code FROM prepared_failures WHERE key=?').get(key) as {error_code:string}|undefined;
        if(failed){results.push({index:c.index,status:'failed',errorCode:failed.error_code});continue;}
        let asset:{digest:string};
        try{
          const wav=await this.host.preview({jobId:input.jobId,fileId:input.fileId,candidateIndex:c.index,expectedSourceDigest:c.sourceDigest,expectedStartMs:c.startMs,expectedEndMs:c.endMs},resolved);
          asset=await (await VoiceLibraryAssets.open(this.root)).publishWav(wav);
        }catch(e){const code=e instanceof Error&&/^voice-candidate-reference-[a-z-]+$/u.test(e.message)?e.message:'voice-batch-preparation-failed';
          pending.push({key,c,errorCode:code});
          results.push({index:c.index,status:'failed',errorCode:code});continue;}
        pending.push({key,c,assetDigest:asset.digest});
        results.push({index:c.index,status:'needs-review',assetDigest:asset.digest});
      }
      const after=await lstat(sourcePath);
      const voiceAfter=await lstat(voiceDirectory),rootAfter=await lstat(originalDirectory);
      if(!voiceAfter.isDirectory()||voiceAfter.isSymbolicLink()||await realpath(voiceDirectory)!==voiceRoot||!inside(this.root,voiceRoot)||!rootAfter.isDirectory()||rootAfter.isSymbolicLink()||await realpath(originalDirectory)!==originalRoot||!after.isFile()||after.isSymbolicLink()||after.size!==before.size||after.mtimeMs!==before.mtimeMs||await realpath(sourcePath)!==resolved||await sourceHash(resolved)!==sourceDigest)fail('source-changed');
      const finalSuggestion=this.host.suggest(input.jobId,input.fileId);
      if(!finalSuggestion||finalSuggestion.voiceId!==suggestion.voiceId||finalSuggestion.emotion!==suggestion.emotion||finalSuggestion.delivery!==suggestion.delivery||finalSuggestion.conflict!==suggestion.conflict)fail('mapping-changed');
      if(revision!==this.host.revisionToken(input.jobId,input.fileId))fail('stale');authorize(assertAdmin);lease.assert();
      this.db.exec('BEGIN IMMEDIATE');try{
        for(const item of pending){if(item.errorCode)this.db.prepare('INSERT OR IGNORE INTO prepared_failures VALUES(?,?,?,?,?,?,?,?,?,?)').run(item.key,input.jobId,input.fileId,item.c.index,page.analysisDigest,item.c.sourceDigest,item.c.startMs,item.c.endMs,item.errorCode,Date.now());
          else this.db.prepare('INSERT OR IGNORE INTO prepared_candidates VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(item.key,input.jobId,input.fileId,item.c.index,page.analysisDigest,item.c.sourceDigest,item.c.startMs,item.c.endMs,suggestion.voiceId,suggestion.conflict?null:suggestion.emotion,suggestion.conflict?null:suggestion.delivery,suggestion.conflict?1:0,item.assetDigest!,Date.now());}
        authorize(assertAdmin);lease.assert();this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      return {analysisDigest:page.analysisDigest,nextOffset,results};
    });}finally{this.busy=false;for(const done of this.idleWaiters.splice(0))done();}
  }
  list(jobId:string,fileId:string,analysisDigest:string,after=-1,assertAdmin?:()=>void){if(!id(jobId)||!id(fileId)||!sha(analysisDigest)||!Number.isSafeInteger(after)||after< -1)fail('invalid');
    if(!assertAdmin)fail('forbidden');authorize(assertAdmin!);
    const page=this.host.page(jobId,fileId,after+1,analysisDigest),items:Array<Record<string,unknown>>=[];
    for(const c of page.items){const key=candidateKey(jobId,fileId,analysisDigest,c),row=this.db.prepare('SELECT voice_id AS voiceId,emotion,delivery,style_conflict AS styleConflict,asset_digest AS assetDigest FROM prepared_candidates WHERE key=?').get(key);
      const failure=this.db.prepare('SELECT error_code AS errorCode FROM prepared_failures WHERE key=?').get(key);
      if(row){const {voiceId,emotion,delivery,styleConflict,...rest}=row;items.push({...c,...rest,suggestionAtPreparation:{voiceId,emotion,delivery,styleConflict:styleConflict===1},status:'needs-review',speaker:'unknown',overlap:'unknown'});}
      else if(failure)items.push({...c,status:'failed',errorCode:failure.errorCode});}
    return {items,nextOffset:page.nextOffset===null?null:page.nextOffset-1};}
  /** Preview only; returning this asset never confirms identity or publishes a sample. */
  async getPrepared(jobId:string,fileId:string,index:number,analysisDigest:string,assertAdmin:()=>void){
    if(!id(jobId)||!id(fileId)||!Number.isSafeInteger(index)||index<0||!sha(analysisDigest))fail('invalid');authorize(assertAdmin);
    const revision=this.host.revisionToken(jobId,fileId),page=this.host.page(jobId,fileId,index,analysisDigest),c=page.items.find(item=>item.index===index);if(!c)fail('not-found');
    const key=candidateKey(jobId,fileId,analysisDigest,c!);
    const row=this.db.prepare('SELECT asset_digest AS digest FROM prepared_candidates WHERE key=?').get(key) as {digest:string}|undefined;if(!row||!sha(row.digest))fail('not-found');
    const voice=join(this.root,'voice'),voiceInfo=await lstat(voice),voiceRoot=await realpath(voice),originals=join(voiceRoot,'originals'),originalInfo=await lstat(originals),originalRoot=await realpath(originals),source=join(originalRoot,c!.sourceDigest),sourceInfo=await lstat(source),resolved=await realpath(source);
    if(!voiceInfo.isDirectory()||voiceInfo.isSymbolicLink()||!inside(this.root,voiceRoot)||!originalInfo.isDirectory()||originalInfo.isSymbolicLink()||!inside(voiceRoot,originalRoot)||!sourceInfo.isFile()||sourceInfo.isSymbolicLink()||!inside(originalRoot,resolved)||await sourceHash(resolved)!==c!.sourceDigest)fail('source-changed');
    const asset=await (await VoiceLibraryAssets.open(this.root)).verify(row!.digest),wav=await readFile(asset.path);
    if(createHash('sha256').update(wav).digest('hex')!==row!.digest)fail('asset-changed');
    const voiceAfter=await lstat(voice),originalAfter=await lstat(originals),sourceAfter=await lstat(source);
    if(voiceAfter.isSymbolicLink()||await realpath(voice)!==voiceRoot||originalAfter.isSymbolicLink()||await realpath(originals)!==originalRoot||sourceAfter.isSymbolicLink()||sourceAfter.size!==sourceInfo.size||sourceAfter.mtimeMs!==sourceInfo.mtimeMs||await realpath(source)!==resolved)fail('source-changed');
    if(revision!==this.host.revisionToken(jobId,fileId))fail('stale');authorize(assertAdmin);return {wav,digest:row!.digest,status:'needs-review' as const};
  }
  pageState(jobId:string,fileId:string,offset:number,digest?:string){
    const page=this.host.page(jobId,fileId,offset,digest);if(!sha(page.analysisDigest)||page.items.length>50)fail('invalid');
    const suggestion=this.host.suggest(jobId,fileId);if(!suggestion||!(suggestion.voiceId===null||id(suggestion.voiceId)))fail('invalid');
    if(!page.items.length)return {analysisDigest:page.analysisDigest,nextOffset:page.nextOffset,needsWork:false,mapped:!!suggestion.voiceId};
    const keys=page.items.map(c=>candidateKey(jobId,fileId,page.analysisDigest,c)),marks=keys.map(()=>'?').join(',');
    const completed=this.db.prepare(`SELECT key FROM prepared_candidates WHERE key IN (${marks}) UNION SELECT key FROM prepared_failures WHERE key IN (${marks})`).all(...keys,...keys);
    return {analysisDigest:page.analysisDigest,nextOffset:page.nextOffset,needsWork:completed.length<keys.length,mapped:!!suggestion.voiceId};
  }
  async retryFailure(jobId:string,fileId:string,analysisDigest:string,index:number,assertAdmin:()=>void){
    if(this.busy)fail('busy');if(!id(jobId)||!id(fileId)||!sha(analysisDigest)||!Number.isSafeInteger(index)||index<0)fail('invalid');authorize(assertAdmin);
    await this.host.gate.runMutation(async lease=>{this.host.page(jobId,fileId,index,analysisDigest);authorize(assertAdmin);lease.assert();
      this.db.prepare('DELETE FROM prepared_failures WHERE job_id=? AND file_id=? AND analysis_digest=? AND candidate_index=?').run(jobId,fileId,analysisDigest,index);});
  }
  isBusy(){return this.busy;}
  stop(){this.stopped=true;}
  async drain(){while(this.busy)await new Promise<void>(done=>this.idleWaiters.push(done));}
  close(){if(this.busy)fail('busy');this.db.close();}
}

/** Snapshot and open-time validation reject forged identity/status metadata. */
export function validatePreparedCandidateRows(db:DatabaseSync) {
  const expected='key,job_id,file_id,candidate_index,analysis_digest,source_digest,start_ms,end_ms,voice_id,emotion,delivery,style_conflict,asset_digest,created_at';
  const tables=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{name:string}>).map(x=>x.name).join(',');
  if(tables!=='prepared_candidates,prepared_failures'||(db.prepare('PRAGMA table_info(prepared_candidates)').all() as Array<{name:string}>).map(x=>x.name).join(',')!==expected||(db.prepare('PRAGMA table_info(prepared_failures)').all() as Array<{name:string}>).map(x=>x.name).join(',')!=='key,job_id,file_id,candidate_index,analysis_digest,source_digest,start_ms,end_ms,error_code,created_at'||db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger') LIMIT 1").get())fail('schema');
  for(const row of db.prepare('SELECT * FROM prepared_candidates').iterate()){
    if(!id(row.job_id)||!id(row.file_id)||!sha(row.key)||!sha(row.analysis_digest)||!sha(row.source_digest)||!sha(row.asset_digest)
      ||!Number.isSafeInteger(row.candidate_index)||Number(row.candidate_index)<0||!Number.isSafeInteger(row.start_ms)||Number(row.start_ms)<0||!Number.isSafeInteger(row.end_ms)
      ||Number(row.end_ms)-Number(row.start_ms)<3000||Number(row.end_ms)-Number(row.start_ms)>15000||!(row.voice_id===null||id(row.voice_id))
      ||!(row.emotion===null||['happy','sad','angry'].includes(String(row.emotion)))||!(row.delivery===null||['normal','gentle','whisper'].includes(String(row.delivery)))
      ||!(row.style_conflict===0||row.style_conflict===1)||row.style_conflict===1&&(row.emotion!==null||row.delivery!==null)||!Number.isSafeInteger(row.created_at)||Number(row.created_at)<0)fail('schema');
    const key=createHash('sha256').update(JSON.stringify([row.job_id,row.file_id,row.candidate_index,row.analysis_digest,row.source_digest,row.start_ms,row.end_ms])).digest('hex');
    if(row.key!==key)fail('schema');
  }
  for(const row of db.prepare('SELECT * FROM prepared_failures').iterate()){
    if(!sha(row.key)||!id(row.job_id)||!id(row.file_id)||!sha(row.analysis_digest)||!sha(row.source_digest)||!Number.isSafeInteger(row.candidate_index)||Number(row.candidate_index)<0||!Number.isSafeInteger(row.start_ms)||Number(row.start_ms)<0||!Number.isSafeInteger(row.end_ms)||Number(row.end_ms)-Number(row.start_ms)<3000||Number(row.end_ms)-Number(row.start_ms)>15000||typeof row.error_code!=='string'||!/^voice-(?:candidate-reference|batch-preparation)-[a-z-]+$/u.test(row.error_code)||!Number.isSafeInteger(row.created_at)||Number(row.created_at)<0)fail('schema');
    if(row.key!==createHash('sha256').update(JSON.stringify([row.job_id,row.file_id,row.candidate_index,row.analysis_digest,row.source_digest,row.start_ms,row.end_ms])).digest('hex'))fail('schema');
  }
}

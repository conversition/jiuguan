import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { VoiceUploadStore, type UploadFileSpec } from './import-upload.ts';
import { scanAudioCandidates,isVoiceCandidateMethod } from './audio-candidates.ts';
import type {SileroVadConfig} from './vad-silero.ts';
import {SILERO_VAD_623_SHA256} from './vad-silero.ts';
export const VOICE_IMPORT_APPLICATION_ID=0x4a475649;
export const VOICE_IMPORT_SCHEMA_VERSION=2;

export interface VoiceImportFileSummary {
  jobId:string; fileId:string; relativePath:string; bytes:number; chunkSize:number;
  uploadStatus:'uploading'|'complete';
  analysisStatus:'not-started'|'queued'|'running'|'needs-review'|'failed'|'interrupted';
  errorCode:string|null;
}
const opaqueId = (value:unknown):value is string => typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
function normalizedSpec<T extends UploadFileSpec>(spec:T){
  if (!spec || !opaqueId(spec.jobId) || !opaqueId(spec.fileId) || typeof spec.relativePath!=='string' || !Number.isSafeInteger(spec.bytes) || spec.bytes<=0
    ||!Number.isSafeInteger(spec.chunkSize)||spec.chunkSize<1||spec.chunkSize>8*1024**2)throw new Error('voice-upload-spec-invalid');
  const path=spec.relativePath.replaceAll('\\','/');
  if(!path||path.length>2048||path.startsWith('/')||path.includes('\0')||/^[A-Za-z]:/u.test(path)||path.split('/').some(p=>!p||p==='.'||p==='..'||p.includes(':'))||Math.ceil(spec.bytes/spec.chunkSize)>1_000_000)throw new Error('voice-upload-spec-invalid');
  return {...spec,relativePath:path};
}
type PlanFile=Omit<UploadFileSpec,'jobId'>&{fingerprintVersion:1;chunkFingerprint:string};
function planDigest(files:PlanFile[]){
  const ordered=[...files].sort((a,b)=>a.fileId<b.fileId?-1:a.fileId>b.fileId?1:0);
  return createHash('sha256').update(JSON.stringify(ordered.map(({fileId,relativePath,bytes,chunkSize,fingerprintVersion,chunkFingerprint})=>({fileId,relativePath,bytes,chunkSize,fingerprintVersion,chunkFingerprint})))).digest('hex');
}
export function verifyVoiceImportPlans(db:DatabaseSync){
  for(const row of db.prepare('SELECT job_id,plan_digest,created_at FROM upload_plans').iterate()){
    if(!opaqueId(row.job_id)||typeof row.plan_digest!=='string'||!/^[a-f0-9]{64}$/u.test(row.plan_digest)||!Number.isSafeInteger(row.created_at)||Number(row.created_at)<0)throw new Error('voice-import-plan-corrupt');
    const files=db.prepare('SELECT f.file_id AS fileId,f.path AS relativePath,f.bytes,f.chunk_size AS chunkSize,p.fingerprint_version AS fingerprintVersion,p.chunk_fingerprint AS chunkFingerprint FROM upload_files f LEFT JOIN upload_plan_files p ON p.job_id=f.job_id AND p.file_id=f.file_id WHERE f.job_id=? ORDER BY f.file_id').all(row.job_id) as unknown as PlanFile[];
    if(!files.length||files.length>10000||files.some(file=>{try{normalizedSpec({...file,jobId:row.job_id as string});return file.chunkSize!==8388608||file.fingerprintVersion!==1||!/^[a-f0-9]{64}$/u.test(file.chunkFingerprint);}catch{return true;}})||new Set(files.map(f=>f.relativePath)).size!==files.length||planDigest(files)!==row.plan_digest)throw new Error('voice-import-plan-corrupt');
  }
  if(db.prepare('SELECT 1 FROM upload_plan_files f LEFT JOIN upload_plans p ON p.job_id=f.job_id LEFT JOIN upload_files u ON u.job_id=f.job_id AND u.file_id=f.file_id WHERE p.job_id IS NULL OR u.job_id IS NULL LIMIT 1').get())throw new Error('voice-import-plan-corrupt');
}
function originalExists(root:string,digest:string):boolean {
  if (!/^[a-f0-9]{64}$/u.test(digest)) return false;
  try {const info=lstatSync(join(root,'voice','originals',digest));return info.isFile()&&!info.isSymbolicLink();} catch {return false;}
}

/** Persistent bounded upload admission. Host must authenticate all calls and
 * provide a cross-process publication/backup barrier for completed originals. */
export class VoiceImportService {
  private active = 0;
  private readonly background = new Set<Promise<unknown>>();
  private autoTools: {ffmpeg:string;ffprobe:string;vad?:SileroVadConfig}|null=null;
  private autoCanDispatch:(()=>boolean)|null=null;
  private queueRunning=false;
  private readonly analysisRevisions=new Map<string,number>();
  private readonly idleWaiters:Array<()=>void>=[];
  private readonly fileLocks=new Map<string,Promise<void>>();
  private constructor(private readonly dataRoot:string, private readonly uploads: VoiceUploadStore, private readonly db: DatabaseSync,
    private readonly limits: {maxBytes:number; maxFiles:number; maxConcurrent:number}) {}
  static async open(dataRoot:string, options:{maxBytes?:number; maxFiles?:number; maxConcurrent?:number}={}) {
    const limits={maxBytes:options.maxBytes??100*1024**3,maxFiles:options.maxFiles??10000,maxConcurrent:options.maxConcurrent??2};
    if (![limits.maxBytes,limits.maxFiles,limits.maxConcurrent].every(x=>Number.isSafeInteger(x)&&x>0)) throw new Error('voice-import-config-invalid');
    const uploads=await VoiceUploadStore.open(dataRoot);
    const dbPath=join(dataRoot,'voice','upload-staging','admission.sqlite');
    try {const existing=await lstat(dbPath);if(!existing.isFile()||existing.isSymbolicLink())throw new Error('voice-import-storage-invalid');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const db=new DatabaseSync(dbPath);
    try {
      const appId=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if (!((appId===0 && version===0) || (appId===VOICE_IMPORT_APPLICATION_ID && [1,2].includes(version)))) throw new Error('voice-import-schema-unsupported');
      const tables=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{name:string}>).map(row=>row.name);
      if ((appId===VOICE_IMPORT_APPLICATION_ID || tables.length>0) && tables.join(',')!==(version===2?'upload_files,upload_plan_files,upload_plans,upload_results':'upload_files,upload_results')) throw new Error('voice-import-schema-unsupported');
      for(const [table,expected] of [['upload_files','job_id,file_id,path,bytes,chunk_size'],['upload_results','job_id,file_id,digest,analysis_status,analysis_json,error_code'],...(version===2?[['upload_plans','job_id,plan_digest,created_at'] as const,['upload_plan_files','job_id,file_id,fingerprint_version,chunk_fingerprint'] as const]:[])] as const) {
        if(tables.length && (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(row=>row.name).join(',')!==expected) throw new Error('voice-import-schema-unsupported');
      }
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS upload_files(job_id TEXT NOT NULL,file_id TEXT NOT NULL,path TEXT NOT NULL,bytes INTEGER NOT NULL,chunk_size INTEGER NOT NULL,PRIMARY KEY(job_id,file_id));
      CREATE TABLE IF NOT EXISTS upload_results(job_id TEXT NOT NULL,file_id TEXT NOT NULL,digest TEXT NOT NULL,analysis_status TEXT NOT NULL,analysis_json TEXT,error_code TEXT,PRIMARY KEY(job_id,file_id));
      PRAGMA application_id=${VOICE_IMPORT_APPLICATION_ID}; PRAGMA user_version=${version===2?2:1};
      UPDATE upload_results SET analysis_status='interrupted',error_code='voice-import-interrupted' WHERE analysis_status='running';`);
      if(version===2)verifyVoiceImportPlans(db);
    } catch(error) {db.close();throw error;}
    return new VoiceImportService(dataRoot,uploads,db,limits);
  }
  /** Called inside the admission transaction. Every unfinished upload reserves
   * its full size; completed content is charged once per verified identity.
   * A missing original reserves each possible concurrent restoration. */
  private quotaUsage() {
    const used=this.db.prepare(`SELECT COALESCE(SUM(f.bytes),0) AS bytes,COUNT(*) AS count FROM upload_files f WHERE NOT EXISTS
      (SELECT 1 FROM upload_results r WHERE r.job_id=f.job_id AND r.file_id=f.file_id)`).get() as {count:number;bytes:number};
    const completed=this.db.prepare(`SELECT r.digest AS digest,MIN(f.bytes) AS minBytes,MAX(f.bytes) AS maxBytes,COUNT(*) AS refs
      FROM upload_files f JOIN upload_results r ON r.job_id=f.job_id AND r.file_id=f.file_id GROUP BY r.digest`).iterate() as Iterable<{digest:string;minBytes:number;maxBytes:number;refs:number}>;
    for(const group of completed){
      if(!/^[a-f0-9]{64}$/u.test(group.digest)||group.minBytes!==group.maxBytes)throw new Error('voice-import-quota-invalid');
      used.count+=group.refs;used.bytes+=(originalExists(this.dataRoot,group.digest)?1:group.refs)*group.maxBytes;
    }
    if(!Number.isSafeInteger(used.bytes)||!Number.isSafeInteger(used.count))throw new Error('voice-import-quota-invalid');
    return used;
  }
  async register(spec:UploadFileSpec) {
    return this.limit(()=>this.registerInner(spec));
  }
  private async registerInner(spec:UploadFileSpec) {
    // The lower-level store validates file/path lengths and does an atomic
    // idempotent registration. Admission is persisted before writing chunks.
    const normalized=normalizedSpec(spec),path=normalized.relativePath;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old=this.db.prepare('SELECT path,bytes,chunk_size AS chunkSize FROM upload_files WHERE job_id=? AND file_id=?').get(spec.jobId,spec.fileId) as {path:string;bytes:number;chunkSize:number}|undefined;
      if(old && (old.path!==path || old.bytes!==spec.bytes || old.chunkSize!==spec.chunkSize)) throw new Error('voice-upload-spec-conflict');
      if(!old){
        if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===2&&this.db.prepare('SELECT 1 FROM upload_plans WHERE job_id=?').get(spec.jobId))throw new Error('voice-upload-spec-conflict');
        // Completed imports own a content-addressed original and their bytes
        // are counted once per digest. The file count still limits all import
        // records, including duplicate content. An uncompleted import reserves its full size: its
        // identity cannot be trusted until the uploaded bytes are verified.
        // This query and insertion share BEGIN IMMEDIATE so another admission
        // cannot spend the same remaining quota concurrently.
        const used=this.quotaUsage();
        if(used.count>=this.limits.maxFiles || spec.bytes>this.limits.maxBytes-used.bytes) throw new Error('voice-import-quota-exceeded');
        this.db.prepare('INSERT INTO upload_files VALUES(?,?,?,?,?)').run(spec.jobId,spec.fileId,path,spec.bytes,spec.chunkSize);
      }
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
    // Keep reservation on filesystem failure: a concurrent identical register
    // may already be succeeding; the original request can safely retry.
    await this.uploads.register({...spec,relativePath:path});
    return {ok:true as const};
  }
  /** Persist the entire selected-file manifest in one bounded transaction.
   * Chunks are still created lazily by register(), so a crash or browser close
   * cannot turn a partially enumerated directory into a complete job. */
  async registerPlan(jobId:string,files:PlanFile[]){
    if(!opaqueId(jobId)||!Array.isArray(files)||files.length<1||files.length>this.limits.maxFiles||Buffer.byteLength(JSON.stringify(files))>12*1024*1024)throw new Error('voice-upload-spec-invalid');
    const specs=files.map(file=>normalizedSpec({...file,jobId}));
    if(specs.some(s=>s.chunkSize!==8388608||s.fingerprintVersion!==1||typeof s.chunkFingerprint!=='string'||!/^[a-f0-9]{64}$/u.test(s.chunkFingerprint)))throw new Error('voice-upload-spec-invalid');
    if(new Set(specs.map(s=>s.fileId)).size!==specs.length||new Set(specs.map(s=>s.relativePath)).size!==specs.length)throw new Error('voice-upload-spec-invalid');
    const directories=new Set(specs.map(s=>s.relativePath.includes('/')?s.relativePath.split('/')[0]:'.'));
    if(directories.size!==1)throw new Error('voice-upload-spec-invalid');
    const bytes=specs.reduce((sum,s)=>sum+s.bytes,0);if(!Number.isSafeInteger(bytes))throw new Error('voice-upload-spec-invalid');
    return this.limit(async()=>{
      this.db.exec('BEGIN IMMEDIATE');try{
        if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===1)this.db.exec('CREATE TABLE upload_plans(job_id TEXT PRIMARY KEY,plan_digest TEXT NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE upload_plan_files(job_id TEXT NOT NULL,file_id TEXT NOT NULL,fingerprint_version INTEGER NOT NULL,chunk_fingerprint TEXT NOT NULL,PRIMARY KEY(job_id,file_id)); PRAGMA user_version=2');
        const fingerprint=planDigest(specs),sealed=this.db.prepare('SELECT plan_digest FROM upload_plans WHERE job_id=?').get(jobId) as {plan_digest:string}|undefined;
        const old=this.db.prepare('SELECT file_id AS fileId,path,bytes,chunk_size AS chunkSize FROM upload_files WHERE job_id=? ORDER BY file_id').all(jobId) as unknown as Array<{fileId:string;path:string;bytes:number;chunkSize:number}>;
        if(old.length){if(!sealed||sealed.plan_digest!==fingerprint)throw new Error('voice-upload-spec-conflict');const ordered=[...specs].sort((a,b)=>a.fileId<b.fileId?-1:a.fileId>b.fileId?1:0);
          if(old.length!==ordered.length||old.some((r,i)=>r.fileId!==ordered[i]?.fileId||r.path!==ordered[i]?.relativePath||r.bytes!==ordered[i]?.bytes||r.chunkSize!==ordered[i]?.chunkSize))throw new Error('voice-upload-spec-conflict');
        }else{
          const used=this.quotaUsage();
          if(used.count+specs.length>this.limits.maxFiles||bytes>this.limits.maxBytes-used.bytes)throw new Error('voice-import-quota-exceeded');
          const insert=this.db.prepare('INSERT INTO upload_files VALUES(?,?,?,?,?)');for(const s of specs)insert.run(jobId,s.fileId,s.relativePath,s.bytes,s.chunkSize);
          this.db.prepare('INSERT INTO upload_plans VALUES(?,?,?)').run(jobId,fingerprint,Date.now());
          const put=this.db.prepare('INSERT INTO upload_plan_files VALUES(?,?,?,?)');for(const s of specs)put.run(jobId,s.fileId,s.fingerprintVersion,s.chunkFingerprint);
        }
        this.db.exec('COMMIT');return {jobId,totalFiles:specs.length,totalBytes:bytes,directory:[...directories][0]!};
      }catch(error){try{this.db.exec('ROLLBACK');}catch{}throw error;}
    });
  }
  listPlans(options:{limit?:number;cursor?:string}={}){
    const limit=options.limit??50;if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw new Error('voice-import-page-invalid');
    const after=options.cursor??'';if(after&&!opaqueId(after))throw new Error('voice-import-page-invalid');
    if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===1)return {items:[],nextCursor:null};
    const rows=this.db.prepare(`SELECT f.job_id AS jobId,COUNT(*) AS totalFiles,SUM(f.bytes) AS totalBytes,MIN(f.path) AS firstPath,
      SUM(CASE WHEN r.digest IS NULL THEN 0 ELSE 1 END) AS completedFiles FROM upload_files f LEFT JOIN upload_results r ON r.job_id=f.job_id AND r.file_id=f.file_id
      JOIN upload_plans p ON p.job_id=f.job_id WHERE f.job_id>? GROUP BY f.job_id ORDER BY f.job_id LIMIT ?`).all(after,limit+1) as unknown as Array<{jobId:string;totalFiles:number;totalBytes:number;firstPath:string;completedFiles:number}>;
    const items=rows.slice(0,limit),digests=this.db.prepare('SELECT r.digest AS digest,COUNT(*) AS refs FROM upload_results r WHERE r.job_id=? GROUP BY r.digest');
    for(const item of items)for(const entry of digests.iterate(item.jobId) as Iterable<{digest:string;refs:number}>)if(!originalExists(this.dataRoot,entry.digest))item.completedFiles-=entry.refs;
    return {items,nextCursor:rows.length>limit?items.at(-1)!.jobId:null};
  }
  listPlanFiles(jobId:string,options:{limit?:number;cursor?:string}={}){
    if(!opaqueId(jobId)||Number(this.db.prepare('PRAGMA user_version').get()?.user_version)!==2||!this.db.prepare('SELECT 1 FROM upload_plans WHERE job_id=?').get(jobId))throw new Error('voice-upload-file-not-registered');
    const limit=options.limit??50,after=options.cursor??'';if(!Number.isSafeInteger(limit)||limit<1||limit>200||after&&!opaqueId(after))throw new Error('voice-import-page-invalid');
    const rows=this.db.prepare(`SELECT f.job_id AS jobId,f.file_id AS fileId,f.path AS relativePath,f.bytes,f.chunk_size AS chunkSize,p.fingerprint_version AS fingerprintVersion,p.chunk_fingerprint AS chunkFingerprint,
      CASE WHEN r.digest IS NULL THEN 'uploading' ELSE 'complete' END AS uploadStatus,r.digest AS originalDigest,
      COALESCE(r.analysis_status,'not-started') AS analysisStatus,r.error_code AS errorCode FROM upload_files f
      LEFT JOIN upload_results r ON r.job_id=f.job_id AND r.file_id=f.file_id JOIN upload_plan_files p ON p.job_id=f.job_id AND p.file_id=f.file_id WHERE f.job_id=? AND f.file_id>? ORDER BY f.file_id LIMIT ?`).all(jobId,after,limit+1) as unknown as Array<VoiceImportFileSummary&{originalDigest:string|null;fingerprintVersion:number;chunkFingerprint:string}>;
    const items=rows.slice(0,limit).map(({originalDigest,...item})=>originalDigest&&!originalExists(this.dataRoot,originalDigest)?{...item,uploadStatus:'uploading' as const,analysisStatus:'interrupted' as const,errorCode:'voice-import-original-missing'}:item);
    return {items,nextCursor:rows.length>limit?items.at(-1)!.fileId:null};
  }
  private async limit<T>(fn:()=>Promise<T>):Promise<T> {
    if(this.active>=this.limits.maxConcurrent) throw new Error('voice-import-busy');
    this.active++;try{return await fn();}finally{this.active--;this.pump();this.notifyIdle();}
  }
  private async withFile<T>(jobId:string,fileId:string,fn:()=>Promise<T>):Promise<T> {
    const key=`${jobId}\0${fileId}`,previous=this.fileLocks.get(key)??Promise.resolve();let release!:()=>void;
    const current=new Promise<void>(done=>{release=done;});this.fileLocks.set(key,current);
    await previous;
    try{return await fn();}finally{release();if(this.fileLocks.get(key)===current)this.fileLocks.delete(key);}
  }
  private completedDigest(jobId:string,fileId:string) {
    const row=this.db.prepare('SELECT digest FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {digest:string}|undefined;
    return row&&originalExists(this.dataRoot,row.digest)?row.digest:null;
  }
  private admitted(jobId:string,fileId:string) {
    if (!opaqueId(jobId) || !opaqueId(fileId)) throw new Error('voice-upload-spec-invalid');
    if(!this.db.prepare('SELECT 1 FROM upload_files WHERE job_id=? AND file_id=?').get(jobId,fileId)) throw new Error('voice-upload-file-not-registered');
  }
  hasJob(jobId:string) {
    if(!opaqueId(jobId))return false;
    return !!this.db.prepare('SELECT 1 FROM upload_files WHERE job_id=? LIMIT 1').get(jobId);
  }
  fileRelativePath(jobId:string,fileId:string):string|null {
    if(!opaqueId(jobId)||!opaqueId(fileId))return null;
    return (this.db.prepare('SELECT path FROM upload_files WHERE job_id=? AND file_id=?').get(jobId,fileId) as {path:string}|undefined)?.path??null;
  }
  hasDirectory(jobId:string,directory:string) {
    if(directory==='.')return this.hasJob(jobId);
    if(!opaqueId(jobId)||typeof directory!=='string'||!directory||directory.length>2048||directory.startsWith('/')||directory.endsWith('/')||directory.includes('\0')
      ||directory.split('/').some(part=>!part||part==='.'||part==='..'||part.includes(':')||part.includes('\\')))return false;
    return !!this.db.prepare("SELECT 1 FROM upload_files WHERE job_id=? AND substr(path,1,length(?)+1)=?||'/' LIMIT 1").get(jobId,directory,directory);
  }
  /** Keyset pagination is stable even when files are registered between reads. */
  listFiles(options:{limit?:number;cursor?:string}={}) {
    const limit=options.limit??50;
    if (!Number.isSafeInteger(limit)||limit<1||limit>200) throw new Error('voice-import-page-invalid');
    let jobId='',fileId='';
    if (options.cursor !== undefined) {
      try {
        if(typeof options.cursor!=='string'||options.cursor.length>512||!/^[A-Za-z0-9_-]+$/u.test(options.cursor)) throw new Error();
        const decoded=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'));
        if (!Array.isArray(decoded)||decoded.length!==2||!opaqueId(decoded[0])||!opaqueId(decoded[1])) throw new Error();
        [jobId,fileId]=decoded;
      } catch {throw new Error('voice-import-page-invalid');}
    }
    const rows=this.db.prepare(`SELECT f.job_id AS jobId,f.file_id AS fileId,f.path AS relativePath,f.bytes,f.chunk_size AS chunkSize,
      CASE WHEN r.digest IS NULL THEN 'uploading' ELSE 'complete' END AS uploadStatus,
      r.digest AS originalDigest,
      COALESCE(r.analysis_status,'not-started') AS analysisStatus,r.error_code AS errorCode
      FROM upload_files f LEFT JOIN upload_results r ON r.job_id=f.job_id AND r.file_id=f.file_id
      WHERE (f.job_id>? OR (f.job_id=? AND f.file_id>?)) ORDER BY f.job_id,f.file_id LIMIT ?`).all(jobId,jobId,fileId,limit+1) as unknown as VoiceImportFileSummary[];
    const items=rows.slice(0,limit).map(row=>{
      const {originalDigest,...visible}=row as VoiceImportFileSummary & {originalDigest:string|null};
      if(originalDigest && !originalExists(this.dataRoot,originalDigest))
        return {...visible,uploadStatus:'uploading' as const,analysisStatus:'interrupted' as const,errorCode:'voice-import-original-missing'};
      return visible;
    }),last=items.at(-1);
    return {items,nextCursor:rows.length>limit && last ? Buffer.from(JSON.stringify([last.jobId,last.fileId])).toString('base64url') : null};
  }
  async putChunk(jobId:string,fileId:string,index:number,digest:string,body:AsyncIterable<Uint8Array>) {
    this.admitted(jobId,fileId);return this.limit(()=>this.withFile(jobId,fileId,async()=>{
      const complete=this.completedDigest(jobId,fileId);
      if(!complete)return this.uploads.putChunk(jobId,fileId,index,digest,body);
      const page=await this.uploads.listCompletedChunks(jobId,fileId,complete,index,1),expected=page.chunks[0];
      if(!expected||expected.digest!==digest)throw new Error('voice-upload-chunk-conflict');
      const hash=createHash('sha256');let bytes=0;
      for await(const part of body){if(!(part instanceof Uint8Array))throw new Error('voice-upload-chunk-invalid');bytes+=part.byteLength;if(bytes>expected.bytes)throw new Error('voice-upload-chunk-length');hash.update(part);}
      if(bytes!==expected.bytes||hash.digest('hex')!==digest)throw new Error('voice-upload-chunk-digest');
      return expected;
    }));
  }
  async listChunks(jobId:string,fileId:string,start?:number,limit?:number) {
    this.admitted(jobId,fileId);return this.limit(()=>this.withFile(jobId,fileId,()=>{
      const complete=this.completedDigest(jobId,fileId);
      return complete?this.uploads.listCompletedChunks(jobId,fileId,complete,start,limit):this.uploads.listChunks(jobId,fileId,start,limit);
    }));
  }
  /** The host holds its data-root process lock and snapshot mutation lease;
   * each page independently checks the durable receipt and verified original. */
  async reclaimCompletedChunksPage(jobId:string,fileId:string,start:number,assertCurrent:()=>void) {
    this.admitted(jobId,fileId);if(typeof assertCurrent!=='function')throw new Error('voice-import-authorization-invalid');
    return this.limit(()=>this.withFile(jobId,fileId,async()=>{
      assertCurrent();const digest=this.completedDigest(jobId,fileId);if(!digest)throw new Error('voice-import-not-complete');
      return this.uploads.reclaimChunksPage(jobId,fileId,digest,start,64,()=>{assertCurrent();if(this.completedDigest(jobId,fileId)!==digest)throw new Error('voice-import-source-changed');});
    }));
  }
  async complete(jobId:string,fileId:string) {
    this.admitted(jobId,fileId);return this.limit(()=>this.withFile(jobId,fileId,async()=>{
      const prior=this.completedDigest(jobId,fileId);
      if(prior){
        const spec=this.db.prepare('SELECT path,bytes FROM upload_files WHERE job_id=? AND file_id=?').get(jobId,fileId) as {path:string;bytes:number};
        await this.uploads.reclaimChunks(jobId,fileId,prior);
        return {digest:prior,bytes:spec.bytes,relativePath:spec.path};
      }
      const plan=Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===2?this.db.prepare('SELECT chunk_fingerprint AS fingerprint FROM upload_plan_files WHERE job_id=? AND file_id=?').get(jobId,fileId) as {fingerprint:string}|undefined:undefined;
      let result:Awaited<ReturnType<VoiceUploadStore['complete']>>;
      try{result=await this.uploads.complete(jobId,fileId,undefined,plan?.fingerprint);}
      catch(error){if(plan&&error instanceof Error&&error.message==='voice-upload-digest-mismatch'&&!this.completedDigest(jobId,fileId))await this.uploads.discardIncompleteChunks(jobId,fileId);throw error;}
      const existing=this.db.prepare('SELECT digest FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {digest:string}|undefined;
      if(existing && existing.digest!==result.digest) throw new Error('voice-upload-digest-mismatch');
      if(!existing)this.db.prepare('INSERT INTO upload_results VALUES(?,?,?,?,NULL,NULL)').run(jobId,fileId,result.digest,this.autoTools?'queued':'not-started');
      // The receipt is durable before reclaim; a crash leaves only harmless
      // duplicate chunks and retrying complete finishes cleanup.
      await this.uploads.reclaimChunks(jobId,fileId,result.digest);
      return result;
    }));
  }
  /** Enables a single CPU queue. Previously interrupted work is not retried
   * implicitly; previously queued work is resumed after restart. */
  configureAutoAnalysis(tools:{ffmpeg:string;ffprobe:string;vad?:SileroVadConfig},canDispatch?:()=>boolean) {
    const available=(path:unknown)=>{if(typeof path!=='string'||!isAbsolute(path))return false;try{return lstatSync(path).isFile();}catch{return false;}};
    if (!tools || !available(tools.ffmpeg) || !available(tools.ffprobe)) {
      this.autoTools=null;this.autoCanDispatch=null;
      this.db.prepare("UPDATE upload_results SET analysis_status='not-started' WHERE analysis_status='queued'").run();
      return false;
    }
    this.autoTools={...tools};this.autoCanDispatch=canDispatch??null;
    this.db.prepare("UPDATE upload_results SET analysis_status='queued' WHERE analysis_status='not-started'").run();
    this.pump();
    return true;
  }
  private pump() {
    if (!this.autoTools || this.queueRunning || this.active>=this.limits.maxConcurrent || this.autoCanDispatch && !this.autoCanDispatch()) return;
    const row=this.db.prepare("SELECT job_id AS jobId,file_id AS fileId FROM upload_results WHERE analysis_status='queued' ORDER BY job_id,file_id LIMIT 1").get() as {jobId:string;fileId:string}|undefined;
    if(!row)return;
    this.queueRunning=true;
    const pending=this.analyze(row.jobId,row.fileId,this.autoTools).catch(()=>{});
    this.background.add(pending);
    void pending.then(()=>{this.background.delete(pending);this.queueRunning=false;this.pump();this.notifyIdle();});
  }
  wakeAutoAnalysis(){this.pump();}
  /** Conservative VAD or acoustic proposals; neither identifies speaker or emotion. */
  asmrMode?:(jobId:string)=>boolean;
  async analyze(jobId:string,fileId:string,tools:{ffmpeg:string;ffprobe:string;vad?:SileroVadConfig}) {
    this.admitted(jobId,fileId);
    const result=this.db.prepare('SELECT digest,analysis_status AS status FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {digest:string;status:string}|undefined;
    if(!result) throw new Error('voice-import-not-complete');
    if(result.status==='running') throw new Error('voice-import-busy');
    return this.limit(async()=>{
      const revisionKey=`${jobId}\0${fileId}`;
      this.analysisRevisions.set(revisionKey,(this.analysisRevisions.get(revisionKey)??0)+1);
      this.db.prepare("UPDATE upload_results SET analysis_status='running',analysis_json=NULL,error_code=NULL WHERE job_id=? AND file_id=?").run(jobId,fileId);
      try {
        const data=await scanAudioCandidates({asmrMode:this.asmrMode?.(jobId),sourcePath:join(this.dataRoot,'voice','originals',result.digest),...tools});
        if(data.sourceSha256!==result.digest) throw new Error('voice-import-source-changed');
        this.db.prepare("UPDATE upload_results SET analysis_status='needs-review',analysis_json=? WHERE job_id=? AND file_id=?").run(JSON.stringify(data),jobId,fileId);
        return {status:'needs-review' as const,result:data};
      }catch(error){
        const code=error instanceof Error && /^voice-(?:import|candidate)-[a-z-]+$/u.test(error.message)?error.message:'voice-import-analysis-failed';
        this.db.prepare("UPDATE upload_results SET analysis_status='failed',error_code=? WHERE job_id=? AND file_id=?").run(code,jobId,fileId);
        throw new Error(code);
      } finally {this.analysisRevisions.set(revisionKey,(this.analysisRevisions.get(revisionKey)??0)+1);}
    });
  }
  analysis(jobId:string,fileId:string) {
    this.admitted(jobId,fileId);
    const row=this.db.prepare('SELECT analysis_status AS status,analysis_json AS result,error_code AS errorCode FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {status:string;result:string|null;errorCode:string|null}|undefined;
    if(!row) throw new Error('voice-import-not-complete');
    return {status:row.status,result:row.result?JSON.parse(row.result):null,errorCode:row.errorCode};
  }
  /** Cheap in-process cache token. SQLite's data_version detects commits from
   * other connections; our own analysis updates advance the local counter. */
  analysisRevisionToken(jobId:string,fileId:string) {
    this.admitted(jobId,fileId);
    const row=this.db.prepare('SELECT analysis_status AS status FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {status:string}|undefined;
    if(!row)throw new Error('voice-import-not-complete');
    const version=Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
    return `${version}:${this.analysisRevisions.get(`${jobId}\0${fileId}`)??0}:${row.status}`;
  }
  /** Bound the response to one page and reject a cursor from an older analysis. */
  candidatePage(jobId:string,fileId:string,offset=0,expectedDigest?:string) {
    this.admitted(jobId,fileId);
    if(!Number.isSafeInteger(offset)||offset<0||expectedDigest!==undefined&&!/^[a-f0-9]{64}$/u.test(expectedDigest))throw new Error('voice-import-page-invalid');
    const row=this.db.prepare('SELECT analysis_status AS status,analysis_json AS result FROM upload_results WHERE job_id=? AND file_id=?').get(jobId,fileId) as {status:string;result:string|null}|undefined;
    if(!row||row.status!=='needs-review'||typeof row.result!=='string')throw new Error('voice-import-analysis-not-ready');
    const digest=createHash('sha256').update(row.result).digest('hex');
    if(expectedDigest!==undefined&&expectedDigest!==digest)throw new Error('voice-import-analysis-stale');
    const result=JSON.parse(row.result) as {sourceSha256?:unknown;durationMs?:unknown;warnings?:unknown;candidates?:unknown;method?:unknown;vad?:unknown};
    if(typeof result.sourceSha256!=='string'||!/^[a-f0-9]{64}$/u.test(result.sourceSha256)||!Array.isArray(result.candidates)
      ||!Array.isArray(result.warnings)||result.warnings.some(w=>typeof w!=='string')||!Number.isSafeInteger(result.durationMs)||!isVoiceCandidateMethod(result.method))throw new Error('voice-import-analysis-invalid');
    let vad:{modelSha256:string;processorSha256:string;onnxRuntimeVersion?:string;threshold:0.5;thresholdCalibrated:false;overlapDetectionPerformed:false;speakerIdentityVerified:false}|undefined;
    if(result.method==='silero-vad-6.2.3-onnx'||result.method==='silero-vad-6.2.3-onnx-cuda-cpu') {
      const value=result.vad as Record<string,unknown>|null;
      if(!value||typeof value!=='object'||Array.isArray(value)||value.modelSha256!==SILERO_VAD_623_SHA256||typeof value.processorSha256!=='string'||!/^[a-f0-9]{64}$/u.test(value.processorSha256)||value.threshold!==0.5||value.thresholdCalibrated!==false||value.overlapDetectionPerformed!==false||value.speakerIdentityVerified!==false)throw new Error('voice-import-analysis-invalid');
      if(result.method==='silero-vad-6.2.3-onnx-cuda-cpu'&&value.onnxRuntimeVersion!=='1.22.0')throw new Error('voice-import-analysis-invalid');
      vad={modelSha256:SILERO_VAD_623_SHA256,processorSha256:value.processorSha256,...(result.method==='silero-vad-6.2.3-onnx-cuda-cpu'?{onnxRuntimeVersion:'1.22.0'}:{}),threshold:0.5,thresholdCalibrated:false,overlapDetectionPerformed:false,speakerIdentityVerified:false};
    }
    const sourceDigest=result.sourceSha256;
    const total=result.candidates.length;if(offset>total)throw new Error('voice-import-page-invalid');
    const items=result.candidates.slice(offset,offset+50).map((value,index)=>{
      if(!value||typeof value!=='object'||!Number.isSafeInteger(value.startMs)||!Number.isSafeInteger(value.endMs)||value.startMs<0||value.endMs<=value.startMs||value.status!=='needs-review')throw new Error('voice-import-analysis-invalid');
      return {index:offset+index,sourceDigest,startMs:value.startMs,endMs:value.endMs};
    });
    return {analysisDigest:digest,sourceDigest,method:result.method,...(vad?{vad}:{}),total,offset,items,nextOffset:offset+items.length<total?offset+items.length:null,warnings:result.warnings};
  }
  /** Explicit asynchronous analysis; interrupted/failed jobs are retried only
   * when requested. Already analyzed results are not recomputed implicitly. */
  startAnalysis(jobId:string,fileId:string,tools:{ffmpeg:string;ffprobe:string;vad?:SileroVadConfig}) {
    const current=this.analysis(jobId,fileId);
    if(current.status==='running' || current.status==='needs-review' || current.status==='queued') return {status:current.status as 'queued'|'running'|'needs-review'};
    if(this.active>=this.limits.maxConcurrent) throw new Error('voice-import-busy');
    // analyze updates running state synchronously before yielding and records
    // all failures; a detached rejection must never become unhandled.
    const pending=this.analyze(jobId,fileId,tools).catch(()=>{});
    this.background.add(pending);
    void pending.then(()=>{this.background.delete(pending);this.notifyIdle();});
    return {status:'running' as const};
  }
  private notifyIdle() {if(!this.active&&!this.queueRunning&&!this.background.size) for(const done of this.idleWaiters.splice(0))done();}
  async drain() {while(this.active||this.queueRunning||this.background.size) await new Promise<void>(done=>this.idleWaiters.push(done));}
  isBusy(){return this.active>0;}
  close(){this.db.close();}
}

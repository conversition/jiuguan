import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,realpath,mkdir} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import type {SpeakerProposalResult,SpeakerWindow,SpeakerMethod} from './speaker-adapter.ts';

type Runner=(input:{sourceDigest:string;windows:readonly SpeakerWindow[];method:SpeakerMethod;signal:AbortSignal})=>Promise<SpeakerProposalResult>;
export const SPEAKER_CPU:SpeakerMethod='campplus-cpu-incremental-cosine-v1';
export const SPEAKER_CUDA:SpeakerMethod='campplus-cuda-cpu-incremental-cosine-v1';
export function speakerFingerprint(jobId:string,fileId:string,sourceDigest:string,modelDigest:string,windows:string,method:SpeakerMethod) {
  const fields=[jobId,fileId,sourceDigest,modelDigest,windows];if(method===SPEAKER_CUDA)fields.push(method);
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
const opaque=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
const fail=(s:string)=>new Error(`voice-speaker-queue-${s}`);
export const VOICE_SPEAKER_APPLICATION_ID=0x4a475653; // JGVS
export const VOICE_SPEAKER_SCHEMA_VERSION=2;
type RecordRow={id:string;fingerprint:string;job_id:string;file_id:string;source_digest:string;model_digest:string;windows_json:string;status:string;revision:number;result_json:string|null;error_code:string|null;created_at:number};

/** Independent staging ledger. The host authorizes source ownership before enqueue,
 * enforces shared resource limits and includes/reconciles staging in its backup policy. */
export class VoiceSpeakerQueue {
  private current: {id:string;abort:AbortController}|null=null;
  private constructor(private db:DatabaseSync,private runner:Runner){}
  static async open(dataRoot:string,runner:Runner) {
    if(!isAbsolute(dataRoot))throw fail('config-invalid');
    const root=await realpath(dataRoot),staging=join(root,'voice','upload-staging');
    const voice=await lstat(join(root,'voice'));if(!voice.isDirectory()||voice.isSymbolicLink()||!inside(root,await realpath(join(root,'voice'))))throw fail('storage-invalid');
    await mkdir(staging,{recursive:true});const stat=await lstat(staging),actual=await realpath(staging);
    if(!stat.isDirectory()||stat.isSymbolicLink()||!inside(root,actual))throw fail('storage-invalid');
    const file=join(actual,'speaker-jobs.sqlite');let existed=false;
    try{const entry=await lstat(file);existed=true;if(!entry.isFile()||entry.isSymbolicLink())throw fail('storage-invalid');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    const db=new DatabaseSync(file);
    const appId=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if(!((!existed&&appId===0&&version===0)||(appId===VOICE_SPEAKER_APPLICATION_ID&&(version===1||version===VOICE_SPEAKER_SCHEMA_VERSION)))){db.close();throw fail('schema-unsupported');}
    try {db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; PRAGMA application_id=${VOICE_SPEAKER_APPLICATION_ID};
      CREATE TABLE IF NOT EXISTS speaker_jobs(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE,job_id TEXT NOT NULL,file_id TEXT NOT NULL,
        source_digest TEXT NOT NULL,model_digest TEXT NOT NULL,windows_json TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,result_json TEXT,error_code TEXT,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS speaker_jobs_page ON speaker_jobs(created_at DESC,id DESC);
      ${version===1?'':`CREATE TABLE IF NOT EXISTS speaker_job_batches(job_id TEXT NOT NULL,batch_index INTEGER NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(job_id,batch_index),FOREIGN KEY(job_id) REFERENCES speaker_jobs(id)); PRAGMA user_version=${VOICE_SPEAKER_SCHEMA_VERSION};`}
      UPDATE speaker_jobs SET status='interrupted',revision=revision+1,error_code='voice-speaker-queue-interrupted' WHERE status='running'; COMMIT;`);
    } catch(error) {try{db.exec('ROLLBACK');}catch{} db.close();throw error;}
    return new VoiceSpeakerQueue(db,runner);
  }
  private ensureV2(){
    if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===VOICE_SPEAKER_SCHEMA_VERSION)return;
    // Host excludes snapshots while accepting a start. Existing v1 files stay
    // v1 for read-only inspection; the migration commits atomically on start.
    try{this.db.exec(`BEGIN IMMEDIATE; CREATE TABLE speaker_job_batches(job_id TEXT NOT NULL,batch_index INTEGER NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(job_id,batch_index),FOREIGN KEY(job_id) REFERENCES speaker_jobs(id)); PRAGMA user_version=${VOICE_SPEAKER_SCHEMA_VERSION}; COMMIT;`);}
    catch(error){try{this.db.exec('ROLLBACK');}catch{}throw error;}
  }
  enqueue(input:{jobId:string;fileId:string;sourceDigest:string;modelDigest:string;windows:readonly SpeakerWindow[];method?:SpeakerMethod}) {
    if(!opaque(input.jobId)||!opaque(input.fileId)||!sha(input.sourceDigest)||!sha(input.modelDigest)||!Array.isArray(input.windows)||!input.windows.length||input.windows.length>100000
      || input.windows.some(w=>!w||!opaque(w.id)||!Number.isSafeInteger(w.startMs)||!Number.isSafeInteger(w.endMs)||w.startMs<0||w.endMs-w.startMs<1000||w.endMs-w.startMs>15000)
      ||new Set(input.windows.map(w=>w.id)).size!==input.windows.length||!([SPEAKER_CPU,SPEAKER_CUDA] as SpeakerMethod[]).includes(input.method??SPEAKER_CPU))throw fail('invalid');
    this.ensureV2();
    const windows=JSON.stringify(input.windows.map(w=>({id:w.id,startMs:w.startMs,endMs:w.endMs})));
    const fingerprint=speakerFingerprint(input.jobId,input.fileId,input.sourceDigest,input.modelDigest,windows,input.method??SPEAKER_CPU);
    const id=`speaker_${randomUUID().replaceAll('-','')}`,now=Date.now();
    this.db.prepare("INSERT OR IGNORE INTO speaker_jobs VALUES(?,?,?,?,?,?,?,'queued',1,NULL,NULL,?)").run(id,fingerprint,input.jobId,input.fileId,input.sourceDigest,input.modelDigest,windows,now);
    const row=this.db.prepare('SELECT * FROM speaker_jobs WHERE fingerprint=?').get(fingerprint) as RecordRow;
    return this.public(row);
  }
  private public(row:RecordRow) {
    const windows=JSON.parse(row.windows_json) as SpeakerWindow[],batchCount=Math.ceil(windows.length/128);
    const method=row.fingerprint===speakerFingerprint(row.job_id,row.file_id,row.source_digest,row.model_digest,row.windows_json,SPEAKER_CPU)?SPEAKER_CPU:
      row.fingerprint===speakerFingerprint(row.job_id,row.file_id,row.source_digest,row.model_digest,row.windows_json,SPEAKER_CUDA)?SPEAKER_CUDA:null;
    if(!method)throw fail('identity-invalid');
    const completedBatchCount=batchCount===1?(row.status==='needs-review'?1:0):Number(this.db.prepare('SELECT count(*) AS n FROM speaker_job_batches WHERE job_id=?').get(row.id)?.n??0);
    return {id:row.id,jobId:row.job_id,fileId:row.file_id,sourceDigest:row.source_digest,
      modelDigest:row.model_digest,windows:batchCount===1?windows:[],status:row.status,revision:row.revision,
      result:row.result_json?JSON.parse(row.result_json) as SpeakerProposalResult:null,errorCode:row.error_code,createdAt:row.created_at,batchCount,completedBatchCount,method};
  }
  get(id:string) {if(!opaque(id))throw fail('invalid');const row=this.db.prepare('SELECT * FROM speaker_jobs WHERE id=?').get(id) as RecordRow|undefined;return row?this.public(row):null;}
  /** Only the result for the current server-derived source and windows is
   * returned; cancelled jobs and results from older analyses are excluded. */
  getForImport(input:{jobId:string;fileId:string;sourceDigest:string;windows:readonly SpeakerWindow[]},includeCancelled=false,method:SpeakerMethod=SPEAKER_CPU) {
    if(!opaque(input.jobId)||!opaque(input.fileId)||!sha(input.sourceDigest)||!Array.isArray(input.windows)||!input.windows.length||input.windows.length>100000
      ||input.windows.some(w=>!w||!opaque(w.id)||!Number.isSafeInteger(w.startMs)||!Number.isSafeInteger(w.endMs)||w.startMs<0||w.endMs-w.startMs<1000||w.endMs-w.startMs>15000)
      ||new Set(input.windows.map(w=>w.id)).size!==input.windows.length)throw fail('invalid');
    const windows=JSON.stringify(input.windows.map(w=>({id:w.id,startMs:w.startMs,endMs:w.endMs})));
    const rows=this.db.prepare("SELECT * FROM speaker_jobs WHERE job_id=? AND file_id=? AND source_digest=? AND windows_json=? AND (? OR status<>'cancelled') ORDER BY created_at DESC,rowid DESC")
      .iterate(input.jobId,input.fileId,input.sourceDigest,windows,includeCancelled?1:0) as IterableIterator<RecordRow>;
    let row:RecordRow|undefined;for(const candidate of rows){if(candidate.fingerprint===speakerFingerprint(candidate.job_id,candidate.file_id,candidate.source_digest,candidate.model_digest,candidate.windows_json,method)){row=candidate;break;}}
    return row?this.public(row):null;
  }
  list(limit=50,before?:{createdAt:number;id:string}) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>200||before&&(!Number.isSafeInteger(before.createdAt)||!opaque(before.id)))throw fail('invalid');
    const rows=this.db.prepare('SELECT * FROM speaker_jobs WHERE (? IS NULL OR created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?')
      .all(before?.createdAt??null,before?.createdAt??null,before?.createdAt??null,before?.id??null,limit+1) as unknown as RecordRow[];
    const items=rows.slice(0,limit).map(r=>this.public(r)),last=items.at(-1);
    return {items,nextCursor:rows.length>limit&&last?{createdAt:last.createdAt,id:last.id}:null};
  }
  /** Batch indices are separate clustering scopes; matching labels across batches
   * have no identity or similarity implication. Pages contain completed batches. */
  getBatchPage(id:string,after=-1,limit=1) {
    if(!opaque(id)||!Number.isSafeInteger(after)||after< -1||!Number.isSafeInteger(limit)||limit<1||limit>2)throw fail('invalid');
    const job=this.get(id);if(!job)throw fail('not-found');
    if(job.batchCount===1) return {items:after<0&&job.result?[{batchIndex:0,result:job.result}]:[],nextCursor:null};
    const rows=this.db.prepare('SELECT batch_index,result_json FROM speaker_job_batches WHERE job_id=? AND batch_index>? ORDER BY batch_index LIMIT ?').all(id,after,limit+1) as Array<{batch_index:number;result_json:string}>;
    const items=rows.slice(0,limit).map(row=>({batchIndex:row.batch_index,result:JSON.parse(row.result_json) as SpeakerProposalResult}));
    return {items,nextCursor:rows.length>limit?items.at(-1)!.batchIndex:null};
  }
  async run(id:string) {
    if(this.current)throw fail('busy');const job=this.get(id);if(!job||!['queued','interrupted','failed'].includes(job.status))throw fail('state');
    const row=this.db.prepare('SELECT * FROM speaker_jobs WHERE id=?').get(id) as RecordRow;
    const allWindows=JSON.parse(row.windows_json) as SpeakerWindow[];
    const revision=job.revision+1,update=this.db.prepare("UPDATE speaker_jobs SET status='running',revision=?,error_code=NULL WHERE id=? AND revision=?").run(revision,id,job.revision);
    if(!update.changes)throw fail('state');const abort=new AbortController();this.current={id,abort};
    try {
      for(let batchIndex=0;batchIndex<job.batchCount;batchIndex++) {
      if(abort.signal.aborted)throw fail('cancelled');
      if(job.batchCount>1 && this.db.prepare('SELECT 1 FROM speaker_job_batches WHERE job_id=? AND batch_index=?').get(id,batchIndex))continue;
      const batchWindows=allWindows.slice(batchIndex*128,(batchIndex+1)*128);
      const result=await this.runner({sourceDigest:job.sourceDigest,windows:batchWindows,method:job.method,signal:abort.signal});
      if(result.schemaVersion!==1||result.method!==job.method||result.threshold!==0.70||result.transcriptProcessed!==false
        ||result.sourceSha256!==job.sourceDigest||result.modelSha256!==job.modelDigest||!Array.isArray(result.windows)||result.windows.length!==batchWindows.length
        ||result.windows.some((w,i)=>!w||w.id!==batchWindows[i]!.id||w.startMs!==batchWindows[i]!.startMs||w.endMs!==batchWindows[i]!.endMs||w.status!=='needs-review'||w.overlap!=='unknown'||w.speakerIdentity!=='unknown'||w.expression!=='unknown'||!(w.clusterProposal===null||typeof w.clusterProposal==='string'&&/^proposal-\d{4}$/u.test(w.clusterProposal)))
        ||result.thresholdCalibrated!==false||result.speakerIdentityVerified!==false||result.overlapDetectionPerformed!==false)throw fail('response-invalid');
      const json=JSON.stringify(result);if(Buffer.byteLength(json)>512*1024)throw fail('response-invalid');
      if(job.batchCount===1) this.db.prepare("UPDATE speaker_jobs SET status='needs-review',result_json=?,error_code=NULL WHERE id=? AND status='running' AND revision=?").run(json,id,revision);
      else this.db.prepare("INSERT INTO speaker_job_batches(job_id,batch_index,result_json) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM speaker_jobs WHERE id=? AND status='running' AND revision=?)").run(id,batchIndex,json,id,revision);
      }
      if(job.batchCount>1)this.db.prepare("UPDATE speaker_jobs SET status='needs-review',error_code=NULL WHERE id=? AND status='running' AND revision=?").run(id,revision);
    } catch(error) {
      const code=error instanceof Error&&/^voice-speaker-(adapter|task|queue)-[a-z-]+$/u.test(error.message)?error.message:'voice-speaker-queue-failed';
      this.db.prepare("UPDATE speaker_jobs SET status='failed',error_code=? WHERE id=? AND status='running' AND revision=?").run(code,id,revision);
    } finally {if(this.current?.id===id)this.current=null;}
    return this.get(id);
  }
  cancel(id:string) {
    const job=this.get(id);if(!job||!['queued','running','interrupted','failed'].includes(job.status))throw fail('state');
    this.db.prepare("UPDATE speaker_jobs SET status='cancelled',revision=revision+1,error_code=NULL WHERE id=? AND revision=?").run(id,job.revision);
    if(this.current?.id===id)this.current.abort.abort();return this.get(id);
  }
  isBusy(){return this.current!==null;}
  close(){if(this.current)throw fail('busy');this.db.close();}
}

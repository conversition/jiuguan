import {DatabaseSync} from 'node:sqlite';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import {importProfileId} from './library-store.ts';

const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};
/** Point-in-time operational counts, not a transaction across databases.
 * Missing ledgers mean not yet recorded; unreadable ones remain unknown. */
export async function voiceImportProgress(dataRoot:string,jobId:string){
  if(!isAbsolute(dataRoot)||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(jobId))throw new Error('voice-import-progress-invalid');
  const root=await realpath(dataRoot),voice=join(root,'voice');
  const info=await lstat(voice),actual=await realpath(voice);if(!info.isDirectory()||info.isSymbolicLink()||!inside(root,actual))throw new Error('voice-import-progress-invalid');
  async function read<T>(parts:string[],query:(db:DatabaseSync)=>T):Promise<T|null>{
    try{
      let current=actual;
      for(const part of parts.slice(0,-1)){const next=join(current,part),st=await lstat(next),resolved=await realpath(next);if(!st.isDirectory()||st.isSymbolicLink()||!inside(actual,resolved))throw new Error('invalid directory');current=resolved;}
      const path=join(current,parts.at(-1)!),st=await lstat(path),resolved=await realpath(path);if(!st.isFile()||st.isSymbolicLink()||!inside(actual,resolved))throw new Error('invalid database');
      const db=new DatabaseSync(resolved,{readOnly:true});try{return query(db);}finally{db.close();}
    }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  }
  const imports=await read(['upload-staging','admission.sqlite'],db=>db.prepare(`SELECT COUNT(*) AS files,
    COALESCE(SUM(CASE WHEN r.digest IS NOT NULL THEN 1 ELSE 0 END),0) AS uploaded,
    COALESCE(SUM(CASE WHEN r.analysis_status='needs-review' THEN 1 ELSE 0 END),0) AS analyzed,
    COALESCE(SUM(CASE WHEN r.analysis_status IN ('failed','interrupted') THEN 1 ELSE 0 END),0) AS analysisFailures,
    COALESCE(SUM(CASE WHEN r.analysis_status='needs-review' AND json_valid(r.analysis_json) THEN json_array_length(r.analysis_json,'$.candidates') ELSE 0 END),0) AS candidates
    FROM upload_files f LEFT JOIN upload_results r ON f.job_id=r.job_id AND f.file_id=r.file_id WHERE f.job_id=?`).get(jobId));
  if(!imports||!Number(imports.files))throw new Error('voice-import-progress-not-found');
  const prepared=await read(['upload-staging','batch-preparation.sqlite'],db=>({
    prepared:db.prepare('SELECT COUNT(*) AS n FROM prepared_candidates WHERE job_id=?').get(jobId)!.n,
    failed:db.prepare('SELECT COUNT(*) AS n FROM prepared_failures WHERE job_id=?').get(jobId)!.n}));
  const transcript=await read(['upload-staging','transcript-jobs.sqlite'],db=>db.prepare(`SELECT
    COUNT(DISTINCT CASE WHEN status='needs-review' AND json_valid(result_json) AND json_extract(result_json,'$.device')='cuda' AND length(trim(json_extract(result_json,'$.text')))>0 THEN file_id||':'||candidate_index||':'||source_digest||':'||start_ms||':'||end_ms END) AS done,
    COUNT(DISTINCT CASE WHEN status IN ('failed','interrupted') THEN file_id||':'||candidate_index||':'||source_digest||':'||start_ms||':'||end_ms END) AS failed,
    COUNT(CASE WHEN status IN ('queued','running') THEN 1 END) AS active FROM transcript_jobs WHERE job_id=?`).get(jobId));
  const trial=await read(['voice.sqlite'],db=>{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_library_trial_sources'").get())return 0;
    return Number(db.prepare("SELECT COUNT(*) AS n FROM voice_library_samples s INDEXED BY voice_library_samples_page JOIN voice_library_trial_sources t ON t.sample_id=s.id JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND json_valid(t.source_json) AND json_extract(t.source_json,'$.jobId')=? AND r.status IN ('trial','ready')").get(importProfileId(jobId),jobId)!.n);
  });
  return {jobId,imports,prepared,transcript,trial,scope:'recorded-current-job' as const};
}

import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

export type VoicePlaybackTimeline={jobId:string;assetId:string;snapshotDigest:string;sampleRate:number;totalFrames:number;segments:Array<{segmentIndex:number;startFrame:number;endFrame:number}>};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const fail=():never=>{throw new Error('voice-playback-timeline-invalid');};
function check(input:VoicePlaybackTimeline){
  if(!input||!id(input.jobId)||!id(input.assetId)||!sha(input.snapshotDigest)||!Number.isSafeInteger(input.sampleRate)||input.sampleRate<8000||input.sampleRate>192000||!Number.isSafeInteger(input.totalFrames)||input.totalFrames<1||!Array.isArray(input.segments)||!input.segments.length||input.segments.length>10000)fail();
  let end=0;for(let i=0;i<input.segments.length;i++){const s=input.segments[i];if(!s||s.segmentIndex!==i||!Number.isSafeInteger(s.startFrame)||!Number.isSafeInteger(s.endFrame)||s.startFrame<end||s.endFrame<=s.startFrame||s.endFrame>input.totalFrames)fail();end=s.endFrame;}
}
function verifyBinding(db:DatabaseSync,t:VoicePlaybackTimeline,backup=false) {
  check(t);
  const job=db.prepare('SELECT status,asset_id,render_version FROM voice_jobs WHERE id=?').get(t.jobId) as {status:string;asset_id:string|null;render_version:number}|undefined;
  if(!job||job.asset_id!==t.assetId||![8,9,10].includes(job.render_version))return fail();
  // Editing an act fences its old take but does not delete the recording.
  // Validate that retained timeline during backup; never expose it for playback.
  if(job.status!=='ready'&&!(backup&&job.status==='obsolete'&&job.render_version===10&&
    db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND error_code='voice-source-stale'").get(t.jobId)))return fail();
  const table=job.render_version===10?'voice_render_v10_snapshots':'voice_render_v8_bindings';
  const row=db.prepare(`SELECT snapshot_json,snapshot_digest FROM ${table} WHERE job_id=?`).get(t.jobId) as {snapshot_json:string|null;snapshot_digest:string|null}|undefined;
  if(!row?.snapshot_json||row.snapshot_digest!==t.snapshotDigest||createHash('sha256').update(row.snapshot_json).digest('hex')!==t.snapshotDigest)return fail();
  let snapshot:unknown;try{snapshot=JSON.parse(row.snapshot_json);}catch{return fail();}
  if(!snapshot||typeof snapshot!=='object')return fail();
  const value=snapshot as {segments?:unknown;groups?:unknown};
  const count=job.render_version===10&&Array.isArray(value.groups)
    ? value.groups.reduce((n,g)=>n+(g&&typeof g==='object'&&Array.isArray((g as {segments?:unknown}).segments)?(g as {segments:unknown[]}).segments.length:NaN),0)
    : Array.isArray(value.segments)?value.segments.length:NaN;
  if(count!==t.segments.length)fail();
  const parts=db.prepare('SELECT segment_index FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(t.jobId) as {segment_index:number}[];
  if(parts.length!==t.segments.length||parts.some((p,i)=>p.segment_index!==i))fail();
}
export function validateVoicePlaybackTimeline(db:DatabaseSync,t:VoicePlaybackTimeline) {verifyBinding(db,t);}
/** Call under the host snapshot/write gate inside the SAME transaction that
 * marks the job ready. Caller validates the finalized WAV rate/frame count. */
export function saveVoicePlaybackTimelineInTransaction(db:DatabaseSync,t:VoicePlaybackTimeline){
    verifyBinding(db,t);
    const old=readVoicePlaybackTimeline(db,t.jobId);
    if(old){if(old.jobId!==t.jobId||old.assetId!==t.assetId||old.snapshotDigest!==t.snapshotDigest||old.sampleRate!==t.sampleRate||old.totalFrames!==t.totalFrames||old.segments.length!==t.segments.length||old.segments.some((s,i)=>s.segmentIndex!==t.segments[i]?.segmentIndex||s.startFrame!==t.segments[i]?.startFrame||s.endFrame!==t.segments[i]?.endFrame))throw new Error('voice-playback-timeline-conflict');return;}
    db.prepare('INSERT INTO voice_playback_timelines VALUES(?,?,?,?,?)').run(t.jobId,t.assetId,t.snapshotDigest,t.sampleRate,t.totalFrames);
    const put=db.prepare('INSERT INTO voice_playback_timeline_segments VALUES(?,?,?,?)');for(const s of t.segments)put.run(t.jobId,s.segmentIndex,s.startFrame,s.endFrame);
}
/** Convenience wrapper for an already completed immutable job. */
export function saveVoicePlaybackTimeline(db:DatabaseSync,t:VoicePlaybackTimeline){
  db.exec('BEGIN IMMEDIATE');try{
    saveVoicePlaybackTimelineInTransaction(db,t);
    db.exec('COMMIT');
  }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}
export function readVoicePlaybackTimeline(db:DatabaseSync,jobId:string):VoicePlaybackTimeline|null {
  if(!id(jobId))return fail();
  const row=db.prepare('SELECT job_id AS jobId,asset_id AS assetId,snapshot_digest AS snapshotDigest,sample_rate AS sampleRate,total_frames AS totalFrames FROM voice_playback_timelines WHERE job_id=?').get(jobId) as Omit<VoicePlaybackTimeline,'segments'>|undefined;
  if(!row)return null;
  const segments=db.prepare('SELECT segment_index AS segmentIndex,start_frame AS startFrame,end_frame AS endFrame FROM voice_playback_timeline_segments WHERE job_id=? ORDER BY segment_index').all(jobId) as VoicePlaybackTimeline['segments'];
  return {...row,segments:segments.map(s=>({...s}))};
}
export function verifyVoicePlaybackTimelines(db:DatabaseSync){
  if(db.prepare('SELECT 1 FROM voice_playback_timeline_segments s LEFT JOIN voice_playback_timelines t ON t.job_id=s.job_id WHERE t.job_id IS NULL LIMIT 1').get())fail();
  if(db.prepare("SELECT 1 FROM voice_jobs j LEFT JOIN voice_playback_timelines t ON t.job_id=j.id WHERE j.render_version=10 AND j.status='ready' AND t.job_id IS NULL LIMIT 1").get())fail();
  for(const row of db.prepare('SELECT job_id FROM voice_playback_timelines').iterate()){
    if(!id(row.job_id))return fail();const timeline=readVoicePlaybackTimeline(db,row.job_id);if(!timeline)return fail();verifyBinding(db,timeline,true);
  }
}

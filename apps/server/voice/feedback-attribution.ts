import type {DatabaseSync} from 'node:sqlite';
import {RenderV8Store} from './render-v8-store.ts';
import type {FeedbackAttribution} from './reference-feedback.ts';
import {verifyTrialSources,type TrialSource} from './trial-library.ts';
import {loadVerifiedRenderV10,type V10ExecutionMode} from './render-v10.ts';

/** Trial provenance is accepted only after checking the key, immutable first
 * revision, role and source JSON against the library integrity contract. */
export function resolveTrialFeedbackSource(db:DatabaseSync,sampleId:string,voiceId:string) {
  if(Number(db.prepare('PRAGMA user_version').get()?.user_version)<8)return null;
  const row=db.prepare('SELECT source_json FROM voice_library_trial_sources WHERE sample_id=?').get(sampleId) as {source_json:string}|undefined;
  if(!row){if(sampleId.startsWith('trial_'))throw new Error('voice-feedback-attribution-invalid');return null;}
  verifyTrialSources(db);
  const source=JSON.parse(row.source_json) as TrialSource;
  if(source.voiceId!==voiceId)throw new Error('voice-feedback-attribution-invalid');
  return {digest:source.sourceDigest,startMs:source.startMs,endMs:source.endMs,channel:0};
}

/** Resolve an entire v10 timeline once: avoids repeating validation of all
 * candidate groups once per segment on long audio. Caller authorizes scope. */
export function resolveV10PlaybackAttributions(db:DatabaseSync,input:{sessionId:string;partition:'nsf'|'nsfw';jobId:string;assetId:string}):{attributions:FeedbackAttribution[];actualModes:V10ExecutionMode[]} {
  const valid=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
  const fail=():never=>{throw new Error('voice-feedback-attribution-invalid');};
  if(!input||Object.keys(input).some(k=>!['sessionId','partition','jobId','assetId'].includes(k))||!valid(input.sessionId)||!valid(input.jobId)||!valid(input.assetId)||!['nsf','nsfw'].includes(input.partition))return fail();
  const job=db.prepare('SELECT status,asset_id,render_version FROM voice_jobs WHERE id=? AND session_id=? AND partition=?').get(input.jobId,input.sessionId,input.partition) as {status:string;asset_id:string|null;render_version:number}|undefined;
  if(!job||job.status!=='ready'||job.asset_id!==input.assetId||job.render_version!==10)return fail();
  const {snapshot}=loadVerifiedRenderV10(db,input.jobId),parts=db.prepare('SELECT segment_index FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(input.jobId) as {segment_index:number}[];
  const count=snapshot.groups.reduce((n,g)=>n+g.segments.length,0);if(parts.length!==count||parts.some((p,i)=>p.segment_index!==i))return fail();
  // verifyTrialSources authenticates trial provenance against immutable first
  // revisions, including candidate aliases used for later exclusion.
  verifyTrialSources(db);
  const result:FeedbackAttribution[]=[],actualModes:V10ExecutionMode[]=[];
  for(const [index,group] of snapshot.groups.entries()){
    const selection=snapshot.selections[index],candidate=group.candidates.find(c=>c.sampleId===selection?.sampleId);if(!candidate)return fail();
    const row=db.prepare('SELECT source_json FROM voice_library_trial_sources WHERE sample_id=?').get(candidate.sampleId) as {source_json:string}|undefined;
    if(row){const s=JSON.parse(row.source_json) as TrialSource;if(s.voiceId!==candidate.voiceId||!candidate.source||s.sourceDigest!==candidate.source.digest||s.startMs!==candidate.source.startMs||s.endMs!==candidate.source.endMs)return fail();}
    else if(candidate.sampleId.startsWith('trial_'))return fail();
    for(const segment of group.segments){result.push({jobId:input.jobId,segmentIndex:segment.index,voiceId:candidate.voiceId,sampleId:candidate.sampleId,sampleRevision:candidate.revision,audioDigest:candidate.audioDigest,
      emotion:group.target.targetEmotion,delivery:group.target.targetDelivery,engine:'voicestudio-omnivoice',modelDigest:snapshot.modelDigest,rvcModelId:group.rvcModelId??null,...(candidate.source?{source:candidate.source}:{}),actualMode:selection?.actualMode??'reference-trial-v1'});
      actualModes.push(selection?.actualMode??'reference-trial-v1');}
  }
  return {attributions:result,actualModes};
}

export function resolveV10FeedbackAttributions(db:DatabaseSync,input:{sessionId:string;partition:'nsf'|'nsfw';jobId:string;assetId:string}):FeedbackAttribution[] {
  return resolveV10PlaybackAttributions(db,input).attributions;
}

/** The caller must first authenticate and authorize access to the session and
 * partition. Only IDs locating an already-playable job/segment are accepted;
 * voice, reference, expression and models are recovered from the snapshot. */
export function resolveFeedbackAttribution(db:DatabaseSync,input:{sessionId:string;partition:'nsf'|'nsfw';jobId:string;assetId:string;segmentIndex:number}):FeedbackAttribution {
  const valid=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
  const fail=():never=>{throw new Error('voice-feedback-attribution-invalid');};
  if(!input||Object.keys(input).some(k=>!['sessionId','partition','jobId','assetId','segmentIndex'].includes(k))||!valid(input.sessionId)||!valid(input.jobId)||!valid(input.assetId)||!['nsf','nsfw'].includes(input.partition)||!Number.isSafeInteger(input.segmentIndex)||input.segmentIndex<0)return fail();
  const job=db.prepare('SELECT status,asset_id,render_version FROM voice_jobs WHERE id=? AND session_id=? AND partition=?').get(input.jobId,input.sessionId,input.partition) as {status:string;asset_id:string|null;render_version:number}|undefined;
  if(!job||job.status!=='ready'||job.asset_id!==input.assetId||![8,9,10].includes(job.render_version))return fail();
  if(job.render_version===10){
    const {snapshot}=loadVerifiedRenderV10(db,input.jobId);
    const parts=db.prepare('SELECT segment_index FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(input.jobId) as {segment_index:number}[];
    const count=snapshot.groups.reduce((n,g)=>n+g.segments.length,0);
    if(parts.length!==count||parts.some((p,i)=>p.segment_index!==i))return fail();
    const groupIndex=snapshot.groups.findIndex(g=>g.segments.some(s=>s.index===input.segmentIndex));
    if(groupIndex<0)return fail();
    const group=snapshot.groups[groupIndex]!,selection=snapshot.selections[groupIndex];
    const candidate=group.candidates.find(c=>c.sampleId===selection?.sampleId);
    if(!candidate)return fail();
    const source=resolveTrialFeedbackSource(db,candidate.sampleId,candidate.voiceId);
    if(source&&(!candidate.source||source.digest!==candidate.source.digest||source.startMs!==candidate.source.startMs||source.endMs!==candidate.source.endMs))return fail();
    return {jobId:input.jobId,segmentIndex:input.segmentIndex,voiceId:candidate.voiceId,sampleId:candidate.sampleId,sampleRevision:candidate.revision,audioDigest:candidate.audioDigest,
      emotion:group.target.targetEmotion,delivery:group.target.targetDelivery,engine:'voicestudio-omnivoice',modelDigest:snapshot.modelDigest,rvcModelId:group.rvcModelId??null,...(candidate.source?{source:candidate.source}:{}),actualMode:selection?.actualMode??'reference-trial-v1'};
  }
  const loaded=new RenderV8Store(db).loadSnapshot(input.jobId),snapshot=loaded.snapshot;
  // Every render part must exist in the job record; a partial job cannot
  // legitimately attribute a rating to a playable completed output.
  const parts=db.prepare('SELECT segment_index FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(input.jobId) as {segment_index:number}[];
  if(parts.length!==snapshot.segments.length||parts.some((part,i)=>part.segment_index!==i))return fail();
  const s=snapshot.segments[input.segmentIndex];if(!s||s.index!==input.segmentIndex||!s.target.emotion||!s.target.delivery)return fail();
  const source=db.prepare('SELECT voice_id,source_digest,start_ms,end_ms FROM voice_library_sample_sources WHERE sample_id=?').get(s.sampleId) as {voice_id:string;source_digest:string;start_ms:number;end_ms:number}|undefined;
  if(source&&(source.voice_id!==s.voiceId||!/^[a-f0-9]{64}$/u.test(source.source_digest)||!Number.isSafeInteger(source.start_ms)||!Number.isSafeInteger(source.end_ms)||source.start_ms<0||source.end_ms<=source.start_ms))return fail();
  const trialSource=resolveTrialFeedbackSource(db,s.sampleId,s.voiceId);
  if(source&&trialSource)return fail();
  return {jobId:input.jobId,segmentIndex:input.segmentIndex,voiceId:s.voiceId,sampleId:s.sampleId,sampleRevision:s.sampleRevision,audioDigest:s.audioDigest,emotion:s.target.emotion,delivery:s.target.delivery,engine:snapshot.model.engine,modelDigest:snapshot.model.modelDigest,rvcModelId:s.rvcModelId,
    ...(source?{source:{digest:source.source_digest,startMs:source.start_ms,endMs:source.end_ms,channel:0}}:trialSource?{source:trialSource}:{})};
}

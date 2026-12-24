import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {loadVerifiedRenderV10,type V10Group} from './render-v10.ts';
import {readVoicePlaybackTimeline,validateVoicePlaybackTimeline} from './playback-timeline.ts';

/** Durable caller-owned proposal for replacing one utterance. This module is
 * deliberately not an HTTP route or executor: a caller must persist the plan
 * under the snapshot gate before reserving/dispatching any new reference. */
export type V10AlternatePlan={version:1;sourceJobId:string;sourceSnapshotDigest:string;newJobId:string;groupIndex:number;segmentIndex:number;
  avoidCanonicalId:string;sourceAssetId:string;preserved:Array<{groupIndex:number;sampleId:string;canonicalId:string;segments:number[]}>};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const fail=():never=>{throw new Error('voice-render-v10-alternate-invalid');};

/** Caller first authorizes the source job's session and partition. Only a
 * complete playable job and its verified timeline can be used as lineage. */
export function prepareV10Alternate(db:DatabaseSync,input:{sourceJobId:string;newJobId:string;segmentIndex:number;sessionId:string;partition:'nsf'|'nsfw'}){
  if(!input||!id(input.sourceJobId)||!id(input.newJobId)||input.sourceJobId===input.newJobId||!id(input.sessionId)||!['nsf','nsfw'].includes(input.partition)||!Number.isSafeInteger(input.segmentIndex)||input.segmentIndex<0)return fail();
  const job=db.prepare("SELECT asset_id AS assetId FROM voice_jobs WHERE id=? AND session_id=? AND partition=? AND render_version=10 AND status='ready'").get(input.sourceJobId,input.sessionId,input.partition) as {assetId:string}|undefined;
  if(!job||!id(job.assetId))return fail();
  const {snapshot,digest}=loadVerifiedRenderV10(db,input.sourceJobId),timeline=readVoicePlaybackTimeline(db,input.sourceJobId);
  if(!timeline||timeline.assetId!==job.assetId||timeline.snapshotDigest!==digest||!timeline.segments.some(item=>item.segmentIndex===input.segmentIndex))return fail();
  validateVoicePlaybackTimeline(db,timeline);
  const groupIndex=snapshot.groups.findIndex(group=>group.segments.some(segment=>segment.index===input.segmentIndex)),selection=snapshot.selections[groupIndex];
  if(groupIndex<0||!selection)return fail();
  const preserved=snapshot.groups.flatMap((group,index)=>{if(index===groupIndex)return [];const selected=snapshot.selections[index];if(!selected)return fail();
    return [{groupIndex:index,sampleId:selected.sampleId,canonicalId:selected.canonicalId,segments:group.segments.map(segment=>segment.index)}];});
  const plan:V10AlternatePlan={version:1,sourceJobId:input.sourceJobId,sourceSnapshotDigest:digest,newJobId:input.newJobId,groupIndex,segmentIndex:input.segmentIndex,
    avoidCanonicalId:selection.canonicalId,sourceAssetId:job.assetId,preserved};
  const serialized=JSON.stringify(plan);return {plan,serialized,digest:sha(serialized)};
}

/** Reject accidental changes to other voices, expressions or transport
 * boundaries. Missing reusable cache is an explicit host decision. */
export function assertV10AlternateGroups(source:V10Group[],proposed:V10Group[],groupIndex:number){
  if(!Array.isArray(source)||!Array.isArray(proposed)||source.length!==proposed.length||!Number.isSafeInteger(groupIndex)||groupIndex<0||groupIndex>=source.length)return fail();
  for(let i=0;i<source.length;i++){
    const a=source[i]!,b=proposed[i]!;
    if(a.voiceId!==b.voiceId||a.characterId!==b.characterId||(a.speakerSource??null)!==(b.speakerSource??null)||JSON.stringify(a.target)!==JSON.stringify(b.target)||JSON.stringify(a.targetOrigin)!==JSON.stringify(b.targetOrigin)
      ||(a.rvcModelId??null)!==(b.rvcModelId??null)||JSON.stringify(a.segments)!==JSON.stringify(b.segments))return fail();
    if(i!==groupIndex&&JSON.stringify(a.candidates)!==JSON.stringify(b.candidates))return fail();
  }
}

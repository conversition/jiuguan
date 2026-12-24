import { createHash } from 'node:crypto';

/** Trusted-host observations, not raw HTTP fields. ColorSplitter cluster labels
 * are proposals and cannot establish a speaker identity or a clean waveform. */
export interface SeparatedClip {
  id: string; assetId: string; audioDigest: string;
  sourceId: string; sourceDigest: string; startMs: number; endMs: number;
  cluster: string | null; kind: 'speech' | 'event';
  overlap: 'clear' | 'detected' | 'unknown'; quality: 'passed' | 'failed' | 'unknown';
}
export interface SeparationManifest {
  version: 1; pipelineRevision: string;
  sources: Array<{id:string;digest:string;durationMs:number;rightsConfirmed:boolean}>;
  clips: SeparatedClip[];
}
export interface SeparationReview {
  manifestDigest: string;
  decisions: Array<{clipId:string;action:'accept'|'reject';speakerId:string|null;transcriptText:string;transcriptConfirmed:boolean}>;
}
export interface AdmittedSeparatedClip extends SeparatedClip {
  speakerId: string;
  transcriptText: string;
  /** Preserve original-recording lineage; independent clips are not independent
   * train/holdout sources. Split by this group before cutting or augmenting. */
  splitGroup: string;
}
const id=(v:unknown):v is string=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const digest=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v);
const integer=(v:unknown):v is number=>Number.isSafeInteger(v) && Number(v)>=0;
function normalized(input:SeparationManifest) {
  if(!input || input.version!==1 || !id(input.pipelineRevision) || !Array.isArray(input.sources) || input.sources.length<1 || input.sources.length>1000 || !Array.isArray(input.clips) || input.clips.length>10000) throw new Error('voice-separation-manifest-invalid');
  const sources=new Map<string,SeparationManifest['sources'][number]>();
  for(const source of input.sources) {
    if(!source || !id(source.id) || !digest(source.digest) || !integer(source.durationMs) || source.durationMs===0 || source.durationMs>86400000 || typeof source.rightsConfirmed!=='boolean' || sources.has(source.id)) throw new Error('voice-separation-manifest-invalid');
    sources.set(source.id,{id:source.id,digest:source.digest,durationMs:source.durationMs,rightsConfirmed:source.rightsConfirmed});
  }
  const ids=new Set<string>(), assets=new Set<string>();
  const clips=input.clips.map(clip=>{
    const source=clip && sources.get(clip.sourceId);
    if(!clip || !id(clip.id) || !id(clip.assetId) || !digest(clip.audioDigest) || !source || clip.sourceDigest!==source.digest || !integer(clip.startMs) || !integer(clip.endMs) || clip.endMs<=clip.startMs || clip.endMs>source.durationMs || (clip.cluster!==null && !id(clip.cluster)) || !['speech','event'].includes(clip.kind) || !['clear','detected','unknown'].includes(clip.overlap) || !['passed','failed','unknown'].includes(clip.quality) || ids.has(clip.id) || assets.has(clip.assetId)) throw new Error('voice-separation-manifest-invalid');
    ids.add(clip.id);assets.add(clip.assetId);
    return {id:clip.id,assetId:clip.assetId,audioDigest:clip.audioDigest,sourceId:clip.sourceId,sourceDigest:clip.sourceDigest,startMs:clip.startMs,endMs:clip.endMs,cluster:clip.cluster,kind:clip.kind,overlap:clip.overlap,quality:clip.quality};
  });
  return {version:1,pipelineRevision:input.pipelineRevision,sources:[...sources.values()].sort((a,b)=>a.id.localeCompare(b.id,'en')),clips:clips.sort((a,b)=>a.id.localeCompare(b.id,'en'))};
}
export function separationManifestDigest(manifest:SeparationManifest):string {
  return createHash('sha256').update(JSON.stringify(normalized(manifest))).digest('hex');
}

/** No process or training is launched. The host binds explicit human review to
 * an immutable manifest and rechecks actual asset digests before materializing.
 * Output still needs origin-aware holdout splitting and trainer preflight. */
export function admitSeparatedClips(manifest:SeparationManifest, review:SeparationReview, targetSpeakerId:string) {
  const snapshot=normalized(manifest), manifestDigest=separationManifestDigest(manifest);
  if(!id(targetSpeakerId) || !review || review.manifestDigest!==manifestDigest || !Array.isArray(review.decisions) || review.decisions.length>snapshot.clips.length) throw new Error('voice-separation-review-stale');
  const byId=new Map(snapshot.clips.map(c=>[c.id,c]));
  const decisions=new Map<string,SeparationReview['decisions'][number]>();
  for(const decision of review.decisions) {
    if(!decision || !byId.has(decision.clipId) || decisions.has(decision.clipId) || !['accept','reject'].includes(decision.action) || (decision.speakerId!==null && !id(decision.speakerId)) || typeof decision.transcriptText!=='string' || decision.transcriptText.length>100000 || typeof decision.transcriptConfirmed!=='boolean') throw new Error('voice-separation-review-invalid');
    decisions.set(decision.clipId,decision);
  }
  const speech:AdmittedSeparatedClip[]=[], events:AdmittedSeparatedClip[]=[];
  const held:Array<{clipId:string;reason:string}>=[];
  const seenAudio=new Set<string>();
  const rights=new Map(snapshot.sources.map(s=>[s.id,s.rightsConfirmed]));
  for(const clip of snapshot.clips) {
    const decision=decisions.get(clip.id);
    let reason:string|null=null;
    if(!rights.get(clip.sourceId)) reason='rights-required';
    else if(!decision) reason='review-required';
    else if(decision.action==='reject') reason='review-rejected';
    else if(decision.speakerId!==targetSpeakerId) reason='speaker-unconfirmed';
    else if(clip.overlap!=='clear') reason='overlap-unresolved';
    else if(clip.quality!=='passed') reason='quality-unverified';
    else if(clip.kind==='speech' && (!decision.transcriptConfirmed || !decision.transcriptText.trim())) reason='transcript-unverified';
    else if(seenAudio.has(clip.audioDigest)) reason='duplicate-audio';
    if(reason) {held.push({clipId:clip.id,reason});continue;}
    seenAudio.add(clip.audioDigest);
    const admitted:AdmittedSeparatedClip={...clip,speakerId:targetSpeakerId,transcriptText:clip.kind==='speech'?decision!.transcriptText:'',splitGroup:clip.sourceDigest};
    (clip.kind==='speech'?speech:events).push(admitted);
  }
  return {manifestDigest,speakerId:targetSpeakerId,speech,events,held};
}

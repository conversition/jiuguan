import type {createVoiceClient,VoiceJob,VoiceCharacter,VoiceBinding,VoiceSourcePreview} from './voiceClient.ts';
import type {ArtRecord} from '../../../packages/core/public/art.ts';
import {byPerformanceTime,type ScreenplayAct,type ScriptBeat} from '../../../packages/core/public/screenplay.ts';

type Profile={id:string;name:string;canRender?:boolean};
const normalizedName=(name:string)=>name.normalize('NFKC').toLowerCase().replace(/[\s\p{P}·~～]+/gu,'');

export function matchProfileForSpeaker<T extends Profile>(speaker:string,profiles:readonly T[],external=false){
  const key=normalizedName(speaker);
  if(!key)return;
  for(const virtual of external?[false,true]:[false]){
    const candidates=profiles.filter(p=>p.canRender!==false&&p.id.startsWith('tts_')===virtual&&normalizedName(p.name).startsWith(key));
    const exact=candidates.filter(p=>normalizedName(p.name)===key);
    if(exact.length)return exact.length===1?exact[0]:undefined;
    // A longer personal name is not a suffix. Accept a unique labelled variant only.
    if(candidates.length){
      if(candidates.length!==1||virtual)return;
      const name=candidates[0]!.name.normalize('NFKC');
      const labelled=[...name.matchAll(/[\s·・|(/【\[—_-]+/gu)].some(m=>normalizedName(name.slice(0,m.index))===key);
      return labelled?candidates[0]:undefined;
    }
  }
}

export function hasBreathCue(beat:ScriptBeat){
  return /(?:喘|气声|叹息|轻叹|低吟|呻吟|吸气|拟声)/u.test(beat.cue+' '+(beat.kind==='action'?beat.text:''));
}

export async function bindDialogue(speakers:string[],characters:VoiceCharacter[],bindings:VoiceBinding[],
  profiles:readonly Profile[],bind:(characterId:string,voiceId:string,revision:number)=>Promise<VoiceBinding>,external=false){
  const cast=[...bindings],available=profiles.filter(p=>p.canRender!==false);
  let primary:string|undefined,matched:string|undefined;
  for(const speaker of new Set(speakers)){
    const current=speakerBinding(speaker,characters,cast);
    if(current?.voiceId){
      if(bindings.some(b=>b.characterId===current.characterId))primary??=available.find(p=>p.id===current.voiceId&&!p.id.startsWith('tts_'))?.id;
      continue;
    }
    if(!current)continue;
    const profile=matchProfileForSpeaker(speaker,available,external);
    if(!profile)continue;
    if(!profile.id.startsWith('tts_'))matched??=profile.id;
    cast.push(await bind(current.characterId,profile.id,current.revision));
  }
  const narrator=bindings.find(b=>b.characterId==='@narrator');
  return {count:cast.length-bindings.length,voiceId:available.find(p=>p.id===narrator?.voiceId)?.id??primary??matched
    ??(external?'tts_base':undefined)};
}

export function wholeActJob(jobs:VoiceJob[],messageId:number,source:VoiceSourcePreview){
  // The server orders newest first. Do not let an older ready take displace a pending full reread.
  return jobs.find(j=>!j.performance&&j.messageId===messageId&&j.screenplayDigest===source.digest&&
    j.renderVersion===10&&
    (!j.screenplayParagraphs||j.screenplayParagraphs.length===source.paragraphs.length&&j.screenplayParagraphs.every((p,i)=>p===i))&&
    (j.status==='ready'?!!j.assetId&&!!j.segmentLengths?.length:['running','queued','waiting-runtime','waiting-source','waiting-resource'].includes(j.status)));
}
export async function verifiedActJob(client:ReturnType<typeof createVoiceClient>,jobs:VoiceJob[],act:ScreenplayAct,
  source:VoiceSourcePreview,signal:AbortSignal){
  const job=wholeActJob(jobs,act.messageId,source);
  // Archived takes have no reading-cache entry on the recipient's machine.
  // The full current script digest and the server's asset source fence still apply.
  if(!job?.voiceId||job.playbackOnly)return job;
  // A script digest intentionally excludes voices, references, RVC settings and speaker bindings.
  const current=await client.source(job.sessionId,job.partition,act.messageId,{screenplay:act,signal,voiceId:job.voiceId,
    paragraphs:source.paragraphs.map(p=>p.index)});
  signal.throwIfAborted();
  if(current.digest!==source.digest||!current.reading?.jobId)return;
  const active=current.reading.jobId===job.id?job:await client.job(current.reading.jobId,job.sessionId,job.partition,signal);
  return wholeActJob([active],act.messageId,source);
}

export function speakerBinding(speaker:string,characters:VoiceCharacter[],bindings:VoiceBinding[]){
  const normalize=(value:string)=>value.normalize('NFKC').trim().toLocaleLowerCase();
  const matches=characters.filter(c=>[c.name,...c.aliases??[]].some(name=>normalize(name)===normalize(speaker)));
  if(!speaker.trim()||matches.length!==1)return;
  const characterId=matches[0]!.id;
  const existing=bindings.find(b=>b.characterId===characterId);
  return {characterId,voiceId:existing?.voiceId,revision:existing?.revision??0};
}

export {matchStill} from '../../../packages/core/public/art.ts';

export const countReady=(job:VoiceJob)=>job.readySegments??job.segmentsReady??0;
export function matchingJob(jobs:VoiceJob[],messageId:number,digest:string,paragraph?:number){
  if(!digest.startsWith('screenplay:v1:'))return;
  const matches=jobs.filter(j=>!j.performance&&j.messageId===messageId && j.screenplayDigest===digest &&
    ((j.status==='ready' && !!j.assetId) || (j.status==='running' && !!j.segmentLengths?.length)));
  const covers=matches.filter(j=>!j.screenplayParagraphs || paragraph===undefined || j.screenplayParagraphs.includes(paragraph));
  return covers.find(j=>j.status==='ready' && j.assetId)??covers.find(j=>countReady(j)>0)??covers[0];
}

export {audioWindows,speechRateProblem,type Timeline,type Window} from '../../../packages/core/public/audio-windows.ts';

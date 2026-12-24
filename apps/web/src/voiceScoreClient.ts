import {authFetch} from './authClient.ts';
import type {VoiceScore,ScoreLine,Advice} from '../../../packages/core/public/voice-performance.ts';
import type {MediaScope} from '../../../packages/core/public/video.ts';
import type {VoiceJob} from './voiceClient.ts';

// Keep per-act changes for this page only, including when the voice panel is unmounted.
export type VoiceSettings=Advice&{voice:string;startMs:number;instruction:string;candidate?:string;proposal?:Advice};
export const voiceScratch=new Map<string,{drafts:Record<string,VoiceSettings>;version:number}>();
export const voiceDraftKey=(s:MediaScope)=>JSON.stringify([s.sessionId,s.partition,s.messageId,s.sourceDigest,s.revision]);

type Commands={
  state:{};
  inherit:{version:number};
  audio:{version:number;beatId:string;jobId:string};
  edit:{version:number;beatId:string;line:ScoreLine|null};
  preview:{version:number};
  publish:{version:number;remove?:boolean};
  advise:{beatId:string;instruction:string};
};
type ScoreResult<T>=T extends 'advise'?Advice:T extends 'preview'|'audio'?Blob:VoiceScore;
export async function scoreRequest<T extends keyof Commands>(scope:MediaScope,op:T,params:Commands[T],signal:AbortSignal):
  Promise<ScoreResult<T>>{
  const response=await authFetch('/api/video/score/'+op,{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({scope,...params})});
  if(response.ok&&(op==='preview'||op==='audio')){
    const blob=await response.blob();
    if(!blob.size||!blob.type.startsWith('audio/'))throw Error('试听音频无效');
    return blob as ScoreResult<T>;
  }
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'无法读取本幕配音');
  return data;
}
export function matchesLine(job:VoiceJob,scope:MediaScope,digest:string,index:number){
  return !!digest&&job.sessionId===scope.sessionId&&job.partition===scope.partition&&job.messageId===scope.messageId&&
    job.screenplayDigest===digest&&job.screenplayParagraphs?.length===1&&job.screenplayParagraphs[0]===index;
}
export function pendingJob(job:VoiceJob){
  return !['ready','obsolete','failed','cancelled'].includes(job.status);
}

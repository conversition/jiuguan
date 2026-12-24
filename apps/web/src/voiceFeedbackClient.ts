import type {VoiceFeedbackAction,VoiceFeedbackRequest,VoiceFeedbackTimeline} from './voiceFeedbackTimeline.ts';

type Fetcher=(path:string,init?:RequestInit)=>Promise<Response>;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const emotionNames:Record<string,string>={neutral:'自然',happy:'兴奋',sad:'悲伤',angry:'生气'};
const deliveryNames:Record<string,string>={normal:'正常',gentle:'温柔',whisper:'耳语'};
const executionDescriptions:Record<string,string>={
  'reference-expression-v1':'使用与目标标签匹配的参考录音；实际语气尚未验证。',
  'native-whisper-v1':'已请求原生耳语；目标情绪尚未验证。',
  'native-neutral-v1':'使用普通朗读方式；实际语气尚未验证。',
  'reference-trial-v1':'使用试用参考录音；目标语气尚未验证。',
};

/** All identity/authorization checks remain server-side. The client accepts
 * only a complete ordered timeline for the exact currently playing job. */
export function createVoiceFeedbackClient(fetcher:Fetcher){
  return {
    async timeline(jobId:string,assetId:string,profileName:(voiceId:string)=>string|undefined=()=>undefined):Promise<VoiceFeedbackTimeline>{
      if(!id(jobId)||!id(assetId))throw new Error('配音任务信息无效。');
      const response=await fetcher(`/api/voice/jobs/${encodeURIComponent(jobId)}/timeline`,{cache:'no-store'});
      if(!response.ok)throw new Error(response.status===401||response.status===403?'没有评价此配音的权限。':'该配音暂不支持逐句评价。');
      const body:unknown=await response.json().catch(()=>null);const t=object(body)&&object(body.timeline)?body.timeline:null;
      if(!t||!Number.isSafeInteger(t.sampleRate)||Number(t.sampleRate)<8000||Number(t.sampleRate)>192000||!Number.isSafeInteger(t.totalFrames)||Number(t.totalFrames)<=0||!Array.isArray(t.segments)||!t.segments.length||t.segments.length>10000)throw new Error('配音片段信息不完整。');
      let end=0;
      const segments=t.segments.map((s:unknown,index:number)=>{
        if(!object(s)||s.segmentIndex!==index||!Number.isSafeInteger(s.startFrame)||!Number.isSafeInteger(s.endFrame)||Number(s.startFrame)<end||Number(s.endFrame)<=Number(s.startFrame)||Number(s.endFrame)>Number(t.totalFrames)||!id(s.voiceId)||typeof s.emotion!=='string'||!Object.hasOwn(emotionNames,s.emotion)||typeof s.delivery!=='string'||!Object.hasOwn(deliveryNames,s.delivery)||s.actualMode!==undefined&&(typeof s.actualMode!=='string'||!Object.hasOwn(executionDescriptions,s.actualMode))||!['trial','preferred','excluded'].includes(String(s.state))||!Number.isSafeInteger(s.revision)||Number(s.revision)<0)throw new Error('配音片段信息不完整。');
        end=Number(s.endFrame);
        return {index,startMs:Number(s.startFrame)*1000/Number(t.sampleRate),endMs:Number(s.endFrame)*1000/Number(t.sampleRate),characterName:profileName(s.voiceId)||`声音 ${s.voiceId}`,expressionLabel:`目标：${emotionNames[s.emotion]} · ${deliveryNames[s.delivery]}`,executionDescription:typeof s.actualMode==='string'?executionDescriptions[s.actualMode]:'执行方式未返回，实际语气尚未验证。',feedback:s.state as 'trial'|'preferred'|'excluded',revision:Number(s.revision)};
      });
      // Preserve exact frame boundaries rather than round each endpoint: the
      // matcher accepts millisecond fractions and never guesses in gaps.
      return {jobId,assetId,segments};
    },
    async submit(request:VoiceFeedbackRequest,eventId:string){
      if(!request||!id(request.jobId)||!id(request.assetId)||!id(eventId)||!Number.isSafeInteger(request.segmentIndex)||request.segmentIndex<0||!Number.isSafeInteger(request.expectedRevision)||request.expectedRevision<0||!(['preferred','excluded','undo'] as VoiceFeedbackAction[]).includes(request.action))throw new Error('评价请求无效。');
      const response=await fetcher(`/api/voice/jobs/${encodeURIComponent(request.jobId)}/segments/${request.segmentIndex}/feedback`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({eventId,action:request.action,expectedRevision:request.expectedRevision})});
      if(!response.ok)throw new Error(response.status===409?'评价状态已变化，请刷新后重试。':response.status===401||response.status===403?'没有评价此配音的权限。':'评价暂未保存，请重试。');
      const body:unknown=await response.json().catch(()=>null),f=object(body)&&object(body.feedback)?body.feedback:null;
      if(!f||!['trial','preferred','excluded'].includes(String(f.state))||!Number.isSafeInteger(f.revision)||Number(f.revision)<request.expectedRevision+1)throw new Error('评价结果不完整，请刷新后确认。');
      return {state:f.state as 'trial'|'preferred'|'excluded',revision:Number(f.revision)};
    },
  };
}

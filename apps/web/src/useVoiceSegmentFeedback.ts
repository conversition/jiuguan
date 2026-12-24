import {useCallback,useEffect,useRef,useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceFeedbackClient} from './voiceFeedbackClient.ts';
import {feedbackSegmentAt,type VoiceFeedbackRequest,type VoiceFeedbackTimeline} from './voiceFeedbackTimeline.ts';
import {submitVoiceFeedbackAndRefresh} from './voiceFeedbackReconcile.ts';

const client=createVoiceFeedbackClient(authFetch);
/** A result is usable only while its originating job and actual asset remain
 * selected. Late network responses cannot vote on a different playback. */
export function useVoiceSegmentFeedback(jobId:string|undefined,assetId:string|undefined,scopeKey:string){
  const [timeline,setTimeline]=useState<VoiceFeedbackTimeline|null>(null),[timeMs,setTimeMs]=useState<number>(NaN);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const generation=useRef(0),current=useRef<VoiceFeedbackTimeline|null>(null),lastValid=useRef<number>(NaN),hasEnded=useRef(false);
  const observed=useRef<number[]>([]);
  const pending=useRef<{request:VoiceFeedbackRequest;eventId:string}|null>(null);
  useEffect(()=>{
    const version=++generation.current;current.current=null;pending.current=null;lastValid.current=NaN;hasEnded.current=false;observed.current=[];
    setTimeline(null);setTimeMs(NaN);setBusy(false);setError('');
    if(jobId&&assetId)void client.timeline(jobId,assetId).then(value=>{if(generation.current===version){current.current=value;setTimeline(value);
      for(let i=observed.current.length-1;i>=0;i--){const timestamp=observed.current[i]!;if(feedbackSegmentAt(value,timestamp)){lastValid.current=timestamp;break;}}
      if(hasEnded.current)setTimeMs(lastValid.current);
    }}).catch(()=>{});
    return()=>{generation.current++;};
  },[jobId,assetId,scopeKey]);
  const time=useCallback((seconds:number)=>{if(hasEnded.current)return;const value=seconds*1000;if(Number.isFinite(value)&&value>=0){observed.current.push(value);if(observed.current.length>64)observed.current.shift();}
    setTimeMs(value);if(feedbackSegmentAt(current.current,value))lastValid.current=value;},[]);
  const ended=useCallback(()=>{hasEnded.current=true;setTimeMs(lastValid.current);},[]);
  const started=useCallback(()=>{hasEnded.current=false;},[]);
  const submit=useCallback(async(request:VoiceFeedbackRequest,eventId:string)=>{
    const version=generation.current;setBusy(true);setError('');
    try{
      await submitVoiceFeedbackAndRefresh({client,request,eventId,
        isCurrent:()=>generation.current===version&&current.current?.jobId===request.jobId&&current.current?.assetId===request.assetId,
        onCommitted:value=>{pending.current=null;const old=current.current!;
          const next={...old,segments:old.segments.map(s=>s.index===request.segmentIndex?{...s,feedback:value.state,revision:value.revision}:s)};
          current.current=next;setTimeline(next);},
        onRefresh:fresh=>{current.current=fresh;setTimeline(fresh);}});
    }catch(e){if(generation.current===version){setError(e instanceof Error?e.message:'评价暂未保存。');}}
    finally{if(generation.current===version)setBusy(false);}
  },[]);
  const action=useCallback((request:VoiceFeedbackRequest)=>{
    if(busy||pending.current||request.action==='alternate'||!current.current||current.current.jobId!==request.jobId||current.current.assetId!==request.assetId)return;
    const eventId=`feedback_${crypto.randomUUID().replaceAll('-','')}`;pending.current={request,eventId};void submit(request,eventId);
  },[busy,submit]);
  const retry=useCallback(()=>{if(!busy&&pending.current)void submit(pending.current.request,pending.current.eventId);},[busy,submit]);
  const refresh=useCallback(async()=>{
    if(busy||!jobId||!assetId)return;const version=generation.current;setBusy(true);setError('');
    try{const fresh=await client.timeline(jobId,assetId);if(generation.current===version){current.current=fresh;setTimeline(fresh);pending.current=null;}}
    catch(e){if(generation.current===version)setError(e instanceof Error?e.message:'刷新评价失败。');}
    finally{if(generation.current===version)setBusy(false);}
  },[busy,jobId,assetId]);
  return {timeline,timeMs,time,ended,started,busy,error,canRetry:!!pending.current,action,retry,refresh};
}

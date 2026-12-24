import React,{useEffect,useRef,useState} from 'react';
import {VoiceSegmentFeedback} from './VoiceSegmentFeedback.tsx';
import {useVoiceSegmentFeedback} from './useVoiceSegmentFeedback.ts';
import {VoiceSegmentCache} from './VoiceSegmentCache.tsx';
import {authFetch} from './authClient.ts';
import {createVoiceClient,type VoiceJob,type VoicePartition} from './voiceClient.ts';
import {voiceJobErrorDescription} from './voiceJobPresentation.ts';
import type {VoiceFeedbackRequest} from './voiceFeedbackTimeline.ts';

const voiceClient=createVoiceClient(authFetch);

/** Optional: unsupported/old jobs never show an unverified feedback UI. */
export function VoicePlaybackFeedback({audio,jobId,assetId,scopeKey,sessionId,partition,playbackGroup,heardSegments}:{heardSegments?:number;audio:React.RefObject<HTMLAudioElement|null>;jobId?:string;assetId?:string;scopeKey:string;sessionId:string;partition:VoicePartition;playbackGroup?:Set<HTMLAudioElement>}){
  const feedback=useVoiceSegmentFeedback(jobId,assetId,scopeKey);
  const [reviewIndex,setReviewIndex]=useState<number|undefined>();
  const localGroup=useRef(new Set<HTMLAudioElement>()),group=playbackGroup??localGroup.current;
  const [alternate,setAlternate]=useState<VoiceJob|null>(null),[alternateError,setAlternateError]=useState(''),[alternateBusy,setAlternateBusy]=useState(false),[alternateMedia,setAlternateMedia]=useState<{assetId:string;url:string}|null>(null);
  const [mediaRevision,setMediaRevision]=useState(0);
  const pending=useRef<{request:VoiceFeedbackRequest;eventId:string;attempt:number}|null>(null),generation=useRef(0),attemptGeneration=useRef(0),alternateAudio=useRef<HTMLAudioElement>(null);
  useEffect(()=>{generation.current++;attemptGeneration.current++;pending.current=null;setAlternate(null);setAlternateError('');setAlternateBusy(false);setAlternateMedia(null);return()=>{generation.current++;attemptGeneration.current++;};},[jobId,assetId,scopeKey]);
  async function sendAlternate(item:{request:VoiceFeedbackRequest;eventId:string;attempt:number}){
    const version=generation.current;setAlternateBusy(true);setAlternateError('');
    try{const job=await voiceClient.alternate(item.request.jobId,item.request.segmentIndex,item.eventId,sessionId,partition);if(generation.current===version&&attemptGeneration.current===item.attempt){pending.current=null;setAlternateMedia(null);setAlternate(job);}}
    catch(error){if(generation.current===version&&attemptGeneration.current===item.attempt)setAlternateError(error instanceof Error?error.message:'换参考暂未完成，请重试。');}
    finally{if(generation.current===version&&attemptGeneration.current===item.attempt)setAlternateBusy(false);}
  }
  function action(request:VoiceFeedbackRequest){
    if(request.action!=='alternate'){feedback.action(request);return;}
    if(alternateBusy||pending.current||request.jobId!==jobId||request.assetId!==assetId)return;
    const item={request,eventId:`alternate_${crypto.randomUUID().replaceAll('-','')}`,attempt:++attemptGeneration.current};pending.current=item;setAlternate(null);setAlternateMedia(null);void sendAlternate(item);
  }
  async function refreshAlternate(retry:boolean){
    if(!alternate||alternateBusy)return;const version=generation.current,attempt=attemptGeneration.current;setAlternateBusy(true);setAlternateError('');
    try{const job=retry?await voiceClient.retry(alternate.id):await voiceClient.job(alternate.id,sessionId,partition);
      if(job.id!==alternate.id||job.sessionId!==sessionId||job.partition!==partition)throw new Error('配音任务响应不完整');
      if(generation.current===version&&attemptGeneration.current===attempt){setAlternate(job);if(job.status==='ready')setMediaRevision(value=>value+1);}
    }catch(error){if(generation.current===version&&attemptGeneration.current===attempt)setAlternateError(error instanceof Error?error.message:'无法读取新朗读状态。');}
    finally{if(generation.current===version&&attemptGeneration.current===attempt)setAlternateBusy(false);}
  }
  useEffect(()=>{
    if(!alternate||!['queued','running','waiting-source'].includes(alternate.status))return;
    let active=true;const attempt=attemptGeneration.current,timer=setTimeout(()=>{void voiceClient.job(alternate.id,sessionId,partition).then(job=>{if(active&&attemptGeneration.current===attempt)setAlternate(job);}).catch(error=>{if(active&&attemptGeneration.current===attempt)setAlternateError(error instanceof Error?error.message:'无法读取新朗读状态。');});},1500);
    return()=>{active=false;clearTimeout(timer);};
  },[alternate,sessionId,partition]);
  useEffect(()=>{
    if(!alternate?.assetId||alternate.status!=='ready')return;
    const asset=alternate.assetId,attempt=attemptGeneration.current;let active=true,url='';void voiceClient.asset(asset).then(blob=>{url=URL.createObjectURL(blob);if(active&&attemptGeneration.current===attempt)setAlternateMedia({assetId:asset,url});else URL.revokeObjectURL(url);}).catch(error=>{if(active&&attemptGeneration.current===attempt)setAlternateError(error instanceof Error?error.message:'新音频暂不可用。');});
    return()=>{active=false;if(url)URL.revokeObjectURL(url);};
  },[alternate?.id,alternate?.assetId,alternate?.status,mediaRevision]);
  useEffect(()=>{const element=audio.current;if(!element||heardSegments!==undefined)return;
    group.add(element);const time=()=>feedback.time(element.currentTime),ended=()=>feedback.ended(),play=()=>{for(const other of group)if(other!==element)other.pause();feedback.started();};
    element.addEventListener('timeupdate',time);element.addEventListener('seeking',time);element.addEventListener('ended',ended);element.addEventListener('play',play);time();if(element.ended)ended();
    return()=>{group.delete(element);element.removeEventListener('timeupdate',time);element.removeEventListener('seeking',time);element.removeEventListener('ended',ended);element.removeEventListener('play',play);};
  },[audio,group,feedback.time,feedback.ended,feedback.started,heardSegments]);
  if(!feedback.timeline)return null;
  // A streamed sentence has its own time origin, unrelated to the final mix.
  // Only allow review of indices that were played and have a verified interval.
  const heard=heardSegments===undefined?[]:feedback.timeline.segments.filter(s=>s.index<heardSegments);
  const chosen=heard.find(s=>s.index===reviewIndex)??heard.at(-1);
  if(heardSegments!==undefined&&!chosen)return null;
  return <>{chosen&&<label>刚刚逐句播放的配音<select value={chosen.index}
    disabled={feedback.busy||alternateBusy} onChange={e=>setReviewIndex(Number(e.target.value))}>
    {heard.map(s=><option key={s.index} value={s.index}>第 {s.index+1} 句 · {s.characterName} · {s.expressionLabel}</option>)}
  </select></label>}
  <VoiceSegmentFeedback timeline={feedback.timeline} timeMs={chosen?chosen.startMs:feedback.timeMs} busy={feedback.busy||!!feedback.error||alternateBusy} allowAlternate={!pending.current} onAction={action} onPromote={async index=>{
      if(!jobId||!window.confirm('确认试听中的中文与正文一致？生成音频只用于朗读参考。'))return;
      try{
        const response=await authFetch('/api/voice/jobs/'+encodeURIComponent(jobId)+'/segments/'+index+'/promote-zh',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
        window.alert(response.ok?'已保存中文优化版':'仅支持已完成的日语原声克隆，请检查权限和缓存。');
      }catch{window.alert('保存失败');}
    }} />
    {feedback.error&&<div role="alert">{feedback.error} {feedback.canRetry&&<button type="button" disabled={feedback.busy} onClick={()=>feedback.retry()}>重试同一评价</button>} <button type="button" disabled={feedback.busy} onClick={()=>void feedback.refresh()}>刷新状态</button></div>}
    {alternateBusy&&<p role="status">正在创建新的参考尝试…</p>}
    {alternateError&&<div role="alert">{alternateError} {pending.current?<><button type="button" disabled={alternateBusy} onClick={()=>pending.current&&void sendAlternate(pending.current)}>重试同一请求</button><button type="button" disabled={alternateBusy} onClick={()=>{pending.current=null;setAlternateError('');}}>放弃等待并重新选择</button><span>该任务可能已经开始。</span></>:alternate&&<button type="button" disabled={alternateBusy} onClick={()=>void refreshAlternate(false)}>刷新新朗读状态</button>}</div>}
    {alternate&&alternate.status!=='ready'&&<p role="status">新参考朗读：{voiceJobErrorDescription(alternate.errorCode)??({queued:'等待生成',running:'生成中','waiting-source':'等待正文','waiting-resource':'等待声音资源','waiting-runtime':'等待声音服务',failed:'生成失败',obsolete:'任务已失效'} as Record<string,string>)[alternate.status]??alternate.status}</p>}
    {alternate&&['failed','waiting-resource','waiting-runtime'].includes(alternate.status)&&alternate.errorCode!=='voice-render-v10-alternate-no-reference'&&<button type="button" disabled={alternateBusy} onClick={()=>void refreshAlternate(true)}>重试新朗读</button>}
    {alternate?.status==='ready'&&alternate.assetId&&alternateMedia?.assetId===alternate.assetId&&<section aria-label="新的参考朗读"><p>新参考朗读已生成：</p><audio ref={alternateAudio} src={alternateMedia.url} controls aria-label="新参考音频" /><VoicePlaybackFeedback key={JSON.stringify([sessionId,partition,alternate.id,alternate.assetId])} audio={alternateAudio} jobId={alternate.id} assetId={alternate.assetId} scopeKey={scopeKey} sessionId={sessionId} partition={partition} playbackGroup={group} /></section>}
    {jobId&&<VoiceSegmentCache jobId={jobId} scopeKey={scopeKey} />}
  </>;
}

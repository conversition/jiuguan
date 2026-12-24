import React,{useEffect,useRef,useState} from 'react';
import {authFetch} from './authClient.ts';

type Preview={jobId:string;files:number;bytes:number;receipt:string;scope:'ready-job-segment-cache'};
const valid=(x:any,jobId:string):x is Preview=>!!x&&x.jobId===jobId&&x.scope==='ready-job-segment-cache'&&Number.isSafeInteger(x.files)&&x.files>=0&&Number.isSafeInteger(x.bytes)&&x.bytes>=0&&typeof x.receipt==='string'&&/^[a-f0-9]{64}$/u.test(x.receipt);

/** Task-level generated cache, not a character's original or reference audio. */
export function VoiceSegmentCache({jobId,scopeKey}:{jobId:string;scopeKey:string}) {
  const [preview,setPreview]=useState<Preview|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const generation=useRef(0);
  useEffect(()=>{generation.current++;setPreview(null);setBusy(false);setMessage('');return()=>{generation.current++;};},[jobId,scopeKey]);
  async function request(clean:boolean){
    if(busy||clean&&!preview)return;const current=generation.current;setBusy(true);setMessage('');
    try{
      const response=await authFetch(`/api/voice/jobs/${encodeURIComponent(jobId)}/segment-cache`,clean?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({receipt:preview!.receipt})}:undefined);
      const result=await response.json().catch(()=>null);if(current!==generation.current)return;
      if(!response.ok)throw new Error(typeof result?.error==='string'?result.error:'缓存操作失败，请重试。');
      if(clean){if(result?.cache?.jobId!==jobId||!Number.isSafeInteger(result?.cache?.files))throw new Error('缓存操作响应不完整。');setPreview(null);setMessage(`已清理 ${result.cache.files} 个中间分段文件。`);}
      else {if(!valid(result?.cache,jobId))throw new Error('缓存预览响应不完整。');setPreview(result.cache);}
    }catch(error){if(current===generation.current){setPreview(null);setMessage(error instanceof Error?error.message:'缓存操作失败，请重试。');}}
    finally{if(current===generation.current)setBusy(false);}
  }
  return <details><summary>本次朗读的缓存</summary>
    <p>仅清理本次已完成朗读的中间分段文件，保留最终音频、评价和原始录音。多角色朗读的缓存属于整次任务。</p>
    <button type="button" disabled={busy} onClick={()=>void request(false)}>预览可清理分段</button>
    {preview&&<p>可清理 {preview.files} 个文件，共 {preview.bytes} 字节。{preview.files>0&&<button type="button" disabled={busy} onClick={()=>void request(true)}>确认清理</button>}</p>}
    {message&&<p role="status">{message}</p>}
  </details>;
}

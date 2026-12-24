import React,{useEffect,useRef,useState} from 'react';
import type {MediaScope,VideoDraft} from '../../../packages/core/public/video.ts';
import type {Cut} from './videoClient.ts';
import {authFetch} from './authClient.ts';
import {assetClient} from './assetClient.ts';
import type {ShotRewrite} from './artClient.ts';

const api=assetClient(authFetch);
type Proposal=ShotRewrite&{base:string};
export const revisionPresets=['相机更稳，减少晃动','减小动作幅度，保留节奏','加强动作力度，保持身体平衡','保持人物朝向和道具位置'];
export function RewriteDiff({changes}:Pick<ShotRewrite,'changes'>){
  return <>{changes.map((change,i)=><div className="va-diff" key={i}>
    <b>原文</b><del>{change.before}</del><b>建议</b><ins>{change.after}</ins>
  </div>)}</>;
}
type SaveMode='draft'|'sync'|'art';
export type SavePrompt=(text:string,mode:SaveMode)=>Promise<boolean>;
export function VideoPromptActions({prompt,save,disabled}:{prompt:string;save:SavePrompt;disabled?:boolean}){
  return <div className="va-prompt-actions">
    <button disabled={disabled} onClick={()=>void save(prompt,'draft')}>仅保留视频草稿</button>
    <button disabled={disabled||!prompt.trim()} onClick={()=>void save(prompt,'sync')}>同步替换本镜分镜定稿</button>
    <button disabled={disabled||!prompt.trim()} onClick={()=>void save(prompt,'art')}>同步并更新未绘制配图</button>
  </div>;
}
export function VideoRevision({scope,cut,draft,save}:{scope:MediaScope;cut:Cut;draft:VideoDraft;save:SavePrompt}){
  const [instruction,write]=useState(''),[shot,choose]=useState(1);
  const [pending,wait]=useState(false),[error,warn]=useState('');
  const [proposal,review]=useState<Proposal>(),[previous,backup]=useState<{before:string;after:string}>();
  const request=useRef<AbortController>();
  useEffect(()=>()=>{request.current?.abort();request.current=undefined;},[]);
  const {prompt,preset,ratio}=draft;
  const base=JSON.stringify([prompt,preset,ratio,shot]);
  const locked=!!cut.selected?.locked;
  const stale=proposal&&proposal.base!==base;
  const parts=cut.clip.shots;
  async function revise(){
    if(locked||request.current||!instruction.trim()||!prompt.trim())return;
    const controller=new AbortController();
    request.current=controller;
    wait(true);warn('');review(undefined);
    try{
      const result=await api.rewrite<ShotRewrite>({action:'rewrite',scope,rewrite:{clip:cut.key,shot,instruction,prompt,preset,ratio}},controller.signal);
      if(!controller.signal.aborted)review({...result,base});
    }catch(e){if(!controller.signal.aborted)warn((e as Error).message);}
    finally{if(request.current===controller){request.current=undefined;wait(false);}}
  }
  return <details className="va-revision">
    <summary>AI 改本镜{pending?' · 改写中':proposal?' · 待确认':''}</summary>
    {parts&&parts.length>1&&<label>只改其中一镜
      <select aria-label="改写子镜头" disabled={pending||!!proposal} value={shot} onChange={e=>choose(Number(e.target.value))}>
        {parts.map((s,i)=><option key={i} value={i+1}>镜 {i+1} · {(s.startMs-cut.clip.startMs)/1000}s · {s.summary.slice(0,24)}</option>)}
      </select></label>}
    <small>极速副驾驶调用一次。仅发送本镜描述、时长、画幅、动作预设和要求。保留原台词、切点和其他镜头，不上传参考图。</small>
    {!proposal&&<>
      <div className="va-line">{revisionPresets.map(p=><button key={p} disabled={pending||locked} onClick={()=>write(p)}>{p}</button>)}</div>
      <textarea aria-label="单镜修改要求" rows={3} maxLength={600} disabled={pending||locked} value={instruction}
        placeholder="先停顿半秒，再慢慢转头。保持视线和构图。" onChange={e=>write(e.target.value)}/>
      {pending?<button onClick={()=>{request.current?.abort();request.current=undefined;wait(false);warn('已停止等待，已发出的调用可能计费');}}>取消改写</button>:
        <button disabled={locked||!instruction.trim()||!prompt.trim()} onClick={()=>void revise()}>生成修改候选</button>}
    </>}
    {error&&<p role="alert">{error}</p>}
    {proposal&&<>
      <RewriteDiff changes={proposal.changes}/>
      {stale&&<p role="alert">本镜参数或提示词已改变，请放弃候选并重新改写。</p>}
      <VideoPromptActions prompt={proposal.candidate} disabled={!!stale||locked} save={async (text,mode)=>{
        const ok=await save(text,mode);
        if(ok){
          if(mode==='draft')backup({before:prompt,after:text});
          review(undefined);
        }
        return ok;
      }}/>
      <button onClick={()=>review(undefined)}>放弃候选</button>
    </>}
    {previous&&previous.after===prompt&&!pending&&!proposal&&
      <button disabled={locked} onClick={async()=>{if(await save(previous.before,'draft'))backup(undefined);}}>撤销本次改写</button>}
    <small>同步仅替换本镜定稿，保留其他镜头和已有成图。不会提交视频或绘图任务。</small>
  </details>;
}

import React,{useEffect,useRef,useState} from 'react';
import {h3PromptPart,type ScreenplayH3Clip} from '../../../packages/core/public/screenplay.ts';
import type {VideoDraft} from '../../../packages/core/public/video.ts';
import type {ArtSource} from './useActArt.ts';
import {shotClient,type ShotRewrite} from './artClient.ts';
import {useShots} from './useShotWorkspace.ts';
import {revisionPresets,RewriteDiff} from './VideoRevision.tsx';

export type RevisionTarget={
  source:ArtSource;materialId:string;clipIndex:number;cutId?:string;original:ScreenplayH3Clip;
  disabled:boolean;onApplied:(id:string,shot:number,prompt:string,updateArt:boolean)=>void;
} & Partial<Pick<VideoDraft,'ratio'|'preset'>>;

export function H3Revision({target,shot,initiallyOpen}:{
  target:RevisionTarget;shot:number;initiallyOpen?:boolean;
}){
  const workspace=useShots();
  const {source,original,materialId,clipIndex,cutId,ratio,preset,disabled}=target;
  const [instruction,write]=useState(''),[error,warn]=useState('');
  const [proposal,review]=useState<Pick<ShotRewrite,'changes'>&ReturnType<typeof h3PromptPart>>();
  const [pending,wait]=useState<'rewrite'|'save'>();
  const request=useRef<AbortController>();
  useEffect(()=>()=>request.current?.abort(),[]);
  const destination={materialId,clipIndex,cutId,shot};
  function cancel(){
    request.current?.abort();request.current=undefined;
    wait(undefined);warn('已停止等待，已发出的调用可能计费。');
  }
  async function rewrite(){
    const controller=request.current=new AbortController();
    warn('');wait('rewrite');
    try{
      const {candidate,changes}=await shotClient(source,controller.signal).rewrite({
        ...destination,ratio,preset,prompt:original.prompt,instruction,
      });
      if(!controller.signal.aborted)review({changes,...h3PromptPart(candidate,shot)});
    }catch(e){if(!controller.signal.aborted)warn((e as Error).message);}
    finally{if(request.current===controller){request.current=undefined;wait(undefined);}}
  }
  async function apply(updateArt:boolean){
    if(!proposal)return;
    warn('');wait('save');
    const prompt=proposal.prefix+proposal.text+proposal.suffix;
    const result=await workspace.sync({action:'prompt',...destination,prompt,instruction,updateArt});
    wait(undefined);
    if(result?.materialId)target.onApplied(result.materialId,shot,prompt,updateArt);
    else warn('未能同步，已保留本次修改。');
  }
  const saving=pending==='save';
  return <details className="h3-revision" open={initiallyOpen}>
    <summary>AI 修改提示词{pending==='rewrite'?' · 改写中':saving?' · 同步中':proposal?' · 待确认':''}</summary>
    <div className="h3-revision-body">
      {!proposal?<>
        <small>仅改写当前子镜。提交给文本模型的内容包括本镜描述与修改要求，不上传图片。</small>
        <div className="sc-row">{revisionPresets.map(p=><button key={p} disabled={!!pending}
          onClick={()=>write(p)}>{p}</button>)}</div>
        <textarea rows={3} aria-label="本镜修改要求" placeholder="例如，让人物先停顿，再转身看向窗外。"
          disabled={!!pending} value={instruction} onChange={e=>write(e.target.value)}/>
        {pending==='rewrite'?<button onClick={cancel}>取消改写</button>:
          <button className="sc-primary" disabled={disabled||!instruction.trim()} onClick={()=>void rewrite()}>生成修改候选</button>}
      </>:<>
        <div className="h3-revision-diff"><RewriteDiff changes={proposal.changes}/></div>
        <label>微调本镜提示词
          <textarea rows={5} value={proposal.text} disabled={saving}
            onChange={e=>review({...proposal,text:e.target.value})}/>
        </label>
        <small>应用后将{cutId?'此定稿片段':'此条完整成稿'}同步到视频草稿。旧版和已绘制图片都会保留。</small>
        <div className="sc-row">
          <button className="sc-primary" disabled={disabled||saving||!proposal.text.trim()}
            onClick={()=>void apply(false)}>应用并同步定稿</button>
          <button disabled={disabled||saving||!proposal.text.trim()}
            onClick={()=>void apply(true)}>应用并同步更新未绘制配图</button>
          <button disabled={saving} onClick={()=>{review(undefined);warn('');}}>放弃候选</button>
        </div>
      </>}
      {error&&<small role="alert">{error} {proposal&&workspace.notice?.retry&&workspace.notice.text}</small>}
    </div>
  </details>;
}

import React,{useEffect,useRef,useState} from 'react';
import type {Take,Asset,FrameState,MediaScope,VideoRef} from '../../../packages/core/public/video.ts';
import {inArtScope} from '../../../packages/core/public/art-coverage.ts';
import {assetClient,assetUrl} from './assetClient.ts';
import {authFetch} from './authClient.ts';
import {artStylesUrl} from './artClient.ts';
import {CropPreview} from './CropPreview.tsx';
import {sequenceLabel} from './screenplayTiming.ts';
import {ArtWorkspace} from './ScriptArt.tsx';

const api=assetClient(authFetch);
type Role='first'|'last';
const names={first:'首帧',last:'尾帧'};
const modes={auto:'自动跟随',pinned:'已固定',empty:'主动留空'};
type Ratio=Take['ratio'];
type Props={
  ratio:Ratio;
  scope:MediaScope;clipKey:string;artUrl?:string;round?:number;assets:Asset[];refs:VideoRef[];pair:boolean;
  firstIds?:string[];lastIds?:string[];candidates:Asset[];strict:boolean;multiOnly:boolean;still?:string;setStill:(id:string,preferred?:boolean)=>void;linkImage?:Asset;full:boolean;
  frameState:FrameState;setMode:(role:Role,mode:'auto'|'empty')=>void;enableTail:()=>void;
  beforePlan:()=>Promise<void>;previousTail?:Asset;
  promote:(role:Role,asset:Asset,preferred:boolean)=>Promise<boolean>;
  open:(role:Role)=>void;put:(asset:Asset,role:VideoRef['role'])=>string|undefined;
  refresh:()=>void;wait:(busy:boolean)=>void;
};
export function VideoFrames({ratio='16:9',scope,round,artUrl,clipKey,assets,refs,pair,open,put,refresh,wait,
  frameState,setMode,enableTail,beforePlan,previousTail,promote,
  firstIds,lastIds,candidates=[],strict,multiOnly,still,setStill,linkImage,full}:Props){
  const [error,report]=useState(''),[draw,paint]=useState<Role>(),[source,select]=useState('');
  const preview=useRef<HTMLDialogElement>(null),video=useRef<HTMLVideoElement>(null);
  const live=useRef(true),working=useRef(false);
  const roles:Role[]=multiOnly?[]:pair?['first','last']:['first'];
  const movies=assets.filter(a=>a.category==='video');
  const movie=movies.find(a=>a.id===source);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  const frame=(role:Role)=>assets.find(a=>a.id===refs.find(r=>r.role===role)?.id);
  async function apply(role:VideoRef['role'],load:()=>Promise<Asset>,preferred?:boolean){
    if(working.current)return;
    working.current=true;wait(true);report('');
    try{
      const asset=await load();
      if(!live.current)return;
      if(preferred!==undefined&&role!=='reference'){
        if(await promote(role,asset,preferred))paint(undefined);
      }else{
        const problem=put(asset,role);
        if(problem)report(problem);else paint(undefined);
      }
      refresh();
    }catch(e){if(live.current)report((e as Error).message);}
    finally{working.current=false;if(live.current)wait(false);}
  }
  function upload(role:Role,file?:File){
    if(!file)return;
    if(!/\.(png|webp|jpe?g)$/i.test(file.name)){report('请选择 PNG、JPEG 或 WebP 图片');return;}
    void apply(role,async()=>(await api.upload(file,'keyframe','')).asset);
  }
  function capture(role:Role){
    const el=video.current;
    if(!movie||!el||el.readyState<2||el.seeking){report('请等待画面加载后截帧');return;}
    el.pause();
    const atMs=Math.max(0,Math.round(Math.min(el.currentTime,el.duration-.05)*1000));
    void apply(role,async()=>(await api.video<{asset:Asset}>({action:'frameAt',scope,id:movie.id,atMs})).asset);
  }
  return <div className="va-frames">
    <small>青框为 {ratio} 中心安全裁切区，框外可能被裁掉。</small>
    <div className="va-frame-grid">{roles.map(role=>{
      const a=frame(role);
      const mode=frameState?.[role].mode??'auto';
      const recommended=(role==='first'?firstIds:lastIds)?.[0];
      const slot=candidates.find(item=>item.id===recommended)?.sequence;
      const special=assets.filter(item=>item.artId&&item.clipKey===clipKey&&item.frameRole===role&&
        inArtScope(item,scope)&&(!item.sourceDigest||item.sourceDigest===scope.sourceDigest)&&
        item.messageId===scope.messageId&&item.revision===scope.revision&&item.id!==a?.id&&
        (item.bindingVersion??0)>=0&&item.mime.startsWith('image/')&&item.size>0);
      return <section key={role} data-frame-slot={role} tabIndex={-1} onDragOver={e=>e.preventDefault()} onDrop={e=>{
        e.preventDefault();e.stopPropagation();upload(role,e.dataTransfer.files[0]);
      }}>
        <div className="va-slot-title"><b>{names[role]}</b>
          <span data-mode={mode}>{modes[mode]}</span>
        </div>
        <div className="va-line va-slot-mode">
          {mode!=='auto'&&<button aria-label={names[role]+'恢复自动'} onClick={()=>setMode(role,'auto')}>恢复自动</button>}
          {mode!=='empty'&&<button aria-label={names[role]+'主动留空'} onClick={()=>setMode(role,'empty')}>主动留空</button>}
          {mode==='auto'&&a&&<button onClick={()=>void apply(role,async()=>a)}>固定此图</button>}
        </div>
        {slot&&<small>推荐{names[role]} · {sequenceLabel(slot)}</small>}
        <button className="va-frame" title={a?.name} onClick={()=>a?preview.current?.showModal():open(role)}>
          {a?<CropPreview key={a.id} src={assetUrl(a.id)} alt={a.name} ratio={ratio}/>:<>拖图到这里<br/>或选资产库</>}
        </button>
        {a&&<small title={a.name}>{a.artId?'本幕配图':a.takeId?'视频截帧':'资产库'} · {a.name}</small>}
        <div className="va-line">
          <button onClick={()=>open(role)}>选图</button>
          <label>导入<input type="file" aria-label={'导入'+names[role]} accept="image/jpeg,image/png,image/webp"
            onChange={e=>{upload(role,e.target.files?.[0]);e.target.value='';}}/></label>
          {artUrl&&<button aria-pressed={draw===role} onClick={()=>paint(draw===role?undefined:role)}>画风库</button>}
        </div>
        {role==='first'&&previousTail&&a?.id!==previousTail.id&&
          <button onClick={()=>void apply(role,async()=>previousTail)}>继承上一镜尾帧</button>}
        {a&&<details className="va-promote">
          <summary>同步配图</summary>
          <button onClick={()=>void apply(role,async()=>a,false)}>用作{names[role]}并设为本镜配图</button>
          <button onClick={()=>void apply(role,async()=>a,true)}>用作{names[role]}并设为本镜优先配图</button>
          <button onClick={()=>setStill(a.id,true)}>设为静帧并同步为本镜优先配图</button>
        </details>}
        {special.length>0&&<details>
          <summary>本镜专用{names[role]}候选 · {special.length}</summary>
          {special.map((item,i)=><button key={item.id} className="va-frame" title={'选用此'+names[role]}
            aria-label={'选用'+names[role]+'候选 '+(i+1)} onClick={()=>void apply(role,async()=>item)}>
            <CropPreview key={item.id} src={assetUrl(item.id)} alt={item.name} ratio={ratio}/>
          </button>)}
        </details>}
      </section>;
    })}</div>
    {!pair&&!multiOnly&&<div className="va-line" data-frame-slot="last" tabIndex={-1}>
      <small>尾帧 · {modes[frameState?.last.mode??'auto']} · 当前预设不使用</small>
      <button onClick={enableTail}>启用首尾帧</button>
    </div>}
    {pair&&!multiOnly&&frame('first')&&!frame('last')&&<div className="va-line">
      <small>{strict?'可选独立尾帧':'缺少独立尾帧'}</small>
      {linkImage&&<button disabled={full} onClick={()=>void apply('last',async()=>linkImage)}>场景连续，衔接下一镜首帧</button>}
    </div>}
    {!!candidates.length&&<details open className="va-matches">
      <summary>对应段落的配图 · {candidates.length}</summary>
      <div>{candidates.map((item,i)=>{
        const used=refs.find(r=>r.id===item.id)?.role;
        return <div key={item.id}>
          <a href={assetUrl(item.id)} target="_blank" rel="noreferrer">
            <CropPreview key={item.id} src={assetUrl(item.id)} alt={item.name} ratio={ratio}/>
          </a>
          <section>
            {item.sequence&&<small>{sequenceLabel(item.sequence)}</small>}
            <small>{item.clipKey?'本镜图':'段落图'} {i+1}{item.preferred?' · 优先':''}{used?' · '+(used==='reference'?'普通参考':names[used]):''}{still===item.id?' · 成片静帧':''}</small>
            <div className="va-line">
              {roles.map(role=><button key={role} disabled={!!used&&used!=='reference'||full&&!used&&!frame(role)||strict&&role==='last'&&!frame('first')}
                onClick={()=>void apply(role,async()=>item)}>作为{names[role]}</button>)}
              {!strict&&<button disabled={!!used||full} onClick={()=>void apply('reference',async()=>item)}>作为普通参考</button>}
              <button disabled={still===item.id} onClick={()=>setStill(item.id)}>作为成片静帧</button>
              <button onClick={()=>setStill(item.id,true)}>设为静帧并同步为本镜优先配图</button>
            </div>
          </section>
        </div>;
      })}</div>
    </details>}
    {error&&<p role="alert">{error}</p>}
    <dialog ref={preview} className="va-frame-view">
      <button onClick={()=>preview.current?.close()}>关闭预览</button>
      <small>青框为 {ratio} 中心安全裁切区，框外可能被裁掉。</small>
    <div className="va-frame-grid">{roles.map(role=>{
        const a=frame(role);
        return a&&<figure key={role}><CropPreview key={a.id} src={assetUrl(a.id)} alt={a.name} ratio={ratio}/><figcaption>{names[role]} · {a.name}</figcaption></figure>;
      })}</div>
    </dialog>
    {draw&&roles.includes(draw)&&artUrl&&<section className="sc-art">
      <small>规划使用本镜最新视频草稿，未改写时沿用分镜定稿。</small>
      <ArtWorkspace key={draw+ratio} shots={1} round={round??0}
      source={{...scope,url:artUrl,stylesUrl:artStylesUrl(scope.sessionId,scope.partition)}} disabled={false}
      seek={()=>{}} single={{ratio,clip:clipKey,role:draw,beforePlan,choose:(recordId,preferred)=>void apply(draw,async()=>{
        const state=await api.video<{assets:Asset[]}>({action:'state',scope});
        const asset=state.assets.find(a=>a.artId===recordId);
        if(!asset)throw Error('图片尚未归档，请稍后再选用');
        return asset;
      },preferred)}}/></section>}
    {!!roles.length&&!!movies.length&&<details onToggle={e=>{if(!e.currentTarget.open)video.current?.pause();}}>
      <summary>从视频截取画面</summary>
      <select aria-label="截帧视频" value={source} onChange={e=>select(e.target.value)}>
        <option value="">选取已有视频</option>
        {movies.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
      {movie&&<><video ref={video} key={source} controls playsInline preload="metadata" src={assetUrl(source)}/>
        {roles.map(role=><button key={role} onClick={()=>capture(role)}>截为{names[role]}</button>)}</>}
    </details>}
  </div>;
}

import React,{useEffect,useRef,useState} from 'react';
import type {ScriptBeat,ScriptMaterial,ScriptReference} from '../../../packages/core/public/screenplay.ts';
import {resolveSelection} from '../../../packages/core/public/beat-selection.ts';
import {boundBeats,directionText,suggestBindings,type HandoffCommand,type HandoffReview,type ShotBinding,type ShotBindingV2} from '../../../packages/core/public/screenplay-handoff.ts';
import {clipBeatSpans,intersectSpans} from '../../../packages/core/public/shot-groups.ts';
import {useShots} from './useShotWorkspace.ts';
import {timecode} from './ScriptTimeline.tsx';
import {VideoContext} from './VideoDesk.tsx';
import './material-handoff.css';

type Props={
  row:ScriptMaterial;item?:ScriptReference;round:number;beats:ScriptBeat[];range:ScriptBeat[];
  review:(command:HandoffCommand,signal:AbortSignal)=>Promise<HandoffReview>;
  submit:(command:HandoffCommand)=>void;close:()=>void;
};
const seconds=(ms:number)=>Number((ms/1000).toFixed(3))+' 秒';
export default function MaterialHandoff({row,item,round,beats,range,review,submit,close}:Props){
  const desk=React.useContext(VideoContext);
  const workspace=useShots();
  const projected=workspace.projection?.shots??[];
  const dialog=useRef<HTMLDialogElement>(null);
  const current=useRef<AbortController>();
  const [busy,wait]=useState(false),[error,warn]=useState('');
  const [preview,show]=useState<HandoffReview>();
  const [active,focus]=useState(0);
  const existing=row.kind==='h3',video=row.kind==='video-prompt',final=video||existing;
  const choices=projected.filter(s=>!existing||row.clips.some(clip=>intersectSpans(s.spans,clipBeatSpans(beats,clip)).length));
  const local=choices.find(s=>s.shotId===workspace.activeShotId);
  const [scope,limit]=useState<string>(local?.groupId?'shot':'all');
  const shots=item?.shots??[];
  const initial=beats.filter(b=>row.beatIds.includes(b.id));
  const contiguous=initial.length>0&&beats.indexOf(initial.at(-1)!)-beats.indexOf(initial[0]!)+1===initial.length;
  const [bindings,set]=useState<ShotBinding[]>(()=>{
    if(row.direction&&row.direction.referenceId===item?.id)return row.direction.bindings;
    return contiguous?suggestBindings(initial,shots):[];
  });
  const exact=scope==='group'?choices.filter(s=>s.groupId===local?.groupId):
    choices.filter(s=>s.shotId===(scope==='shot'?local?.shotId:scope));
  const scoped:ShotBindingV2[]=exact.map(({groupId,shotId,spans},i)=>({
    panel:i+1,groupId,shotId:groupId?shotId:undefined,spans
  }));
  const command:HandoffCommand={action:'handoff',id:row.id,referenceId:item?.id,
    bindings:existing?scope==='all'?[]:scoped:bindings};
  const shot=shots[active];
  const binding=bindings.find(b=>b.panel===shot?.panel);
  const number=(id:string)=>beats.findIndex(b=>b.id===id)+1;
  const numbers=(ids:string[])=>ids.map(number).join('、');
  const label=(id:string)=>'第 '+number(id)+' 段';
  const mapped=(b:ShotBinding)=>b.shotId?workspace.label(b.shotId):label(b.first)+(b.last!==b.first?' 至 '+label(b.last):'');
  const sorted=(changes:ShotBinding[])=>[...changes].sort((a,b)=>a.panel-b.panel);
  function amend(next?:ShotBinding){
    if(!shot)return;
    const others=bindings.filter(b=>b.panel!==shot.panel);
    set(next?sorted([...others,next]):others);
    warn('');
  }
  const groups=resolveSelection(beats,range.map(b=>b.id)).groups;
  function forPanel(panel:number){
    const i=shots.findIndex(s=>s.panel===panel);
    const group=groups[Math.floor(i*groups.length/shots.length)]!;
    return {panel,first:group[0]!.id,last:group.at(-1)!.id};
  }
  function distribute(){
    if(groups.length>shots.length){warn('镜头少于连续组数，无法逐组分配。请缩小选区或手动指定。');return;}
    const partitions=groups.map((group,i)=>suggestBindings(group,shots.filter((_,j)=>Math.floor(j*groups.length/shots.length)===i)));
    set(partitions.flat());focus(0);warn('');
  }
  function reset(rows:ScriptBeat[]){set(suggestBindings(rows,shots));focus(0);warn('');}
  async function inspect(){
    current.current?.abort();
    const c=current.current=new AbortController();
    wait(true);warn('');
    try{
      const result=await review(command,c.signal);
      if(!c.signal.aborted)show(result);
    }catch(e){if(!c.signal.aborted)warn(e instanceof Error?e.message:'请刷新本幕再核对');}
    finally{if(!c.signal.aborted)wait(false);}
  }
  useEffect(()=>{
    dialog.current?.showModal();
    return ()=>current.current?.abort();
  },[]);
  useEffect(()=>{if(preview)dialog.current?.querySelector('.sh-body')?.scrollTo(0,0);},[preview]);
  const windows=preview?.shots.flatMap(s=>clipBeatSpans(beats,s))??[];
  const touches=(s:typeof projected[number])=>intersectSpans(s.spans,windows).length>0;
  const kept=projected.filter(s=>!touches(s)&&s.cuts.some(c=>c.source));
  const affected=projected.filter(touches);
  const locked=desk?.cuts.filter(c=>c.selected?.locked&&intersectSpans(clipBeatSpans(beats,c.clip),windows).length)??[];
  return <dialog ref={dialog} className="sh-dialog" aria-label="逐镜回填核对" onCancel={e=>{e.preventDefault();close();}}>
    <header><div><small>第 {round} 幕　/　{existing?'已有分镜':video?'MiniMax H3':row.kind==='creative'?'改编创作':'选区导演'}</small>
      <h2>{preview?'确认本次变更':existing?'选用已有定稿':video?'将现有提示词转为定稿':'逐镜回填到剧本'}</h2></div>
      <button onClick={close}>关闭</button></header>
    <div className="sh-body">
      {!preview&&<>
        <p>{final?'使用已有 H3 提示词，不会重新调用模型或生成视频。':'将调度、走位和声音标在剧本对应段落，保留原文、对白、配音和定稿。'}</p>
        {existing?<>
          {choices.length>0&&<label>采用范围
            <select disabled={busy} value={scope} onChange={e=>limit(e.target.value)}>
              {local&&<option value="shot">仅当前镜 · {workspace.label(local.shotId)}</option>}
              {local?.groupId&&<option value="group">当前组与本版重合的部分</option>}
              <option value="all">本版全部有效区间</option>
              {choices.filter(s=>s!==local).map(s=><option key={s.shotId} value={s.shotId}>{workspace.label(s.shotId)} · {timecode(s.ranges[0]!.startMs)}</option>)}
            </select>
          </label>}
          {row.clips.map((clip,i)=>scope==='all'||exact.some(s=>intersectSpans(clipBeatSpans(beats,clip),s.spans).length)?
            <div key={i} className="sh-line"><b>镜 {i+1} · 段 {numbers(clip.beatIds)} · {timecode(clip.startMs)}–{timecode(clip.startMs+clip.durationMs)}</b>
              <p>{clip.summary}</p><details><summary>原提示词</summary><pre>{clip.prompt}</pre></details></div>:null)}
        </>:<>
        <fieldset className="sh-mapping" disabled={busy}>
        <div className="sc-row">
          <button onClick={distribute}>按当前选段分配 · {numbers(range.map(b=>b.id))}</button>
          {contiguous&&<button onClick={()=>reset(initial)}>按关联段落分配</button>}
          <button onClick={()=>reset(beats)}>按全幕分配</button>
          <button onClick={()=>set([])}>清空选择</button>
        </div>
        <p><small>{!contiguous&&!row.direction?'原选区未能唯一定位到连续段落，请先指定范围。':''}以下按时间顺序建议，可逐镜调整。{video?'同一范围的多镜按原时长占比分段，保留各自生成时长。':'同段可对应多镜，仅回填勾选的镜头。'}</small></p>
        <div className="sh-columns">
          <div className="sh-list" role="group" aria-label="选择来源镜头">
            {shots.map((s,i)=>{
              const b=bindings.find(v=>v.panel===s.panel);
              return <div key={s.panel} data-selected={active===i}>
                <input type="checkbox" aria-label={'采用镜 '+s.panel} checked={!!b} onChange={()=>{
                  focus(i);warn('');
                  set(b?bindings.filter(v=>v.panel!==s.panel):sorted([...bindings,forPanel(s.panel)]));
                }}/>
                <button aria-pressed={active===i} onClick={()=>focus(i)}>镜 {String(s.panel).padStart(2,'0')}　{b?mapped(b):'跳过'}<small>{s.summary}</small></button>
              </div>;
            })}
          </div>
          {shot&&<section className="sh-source">
            <b>镜 {shot.panel} {shot.durationMs?' · '+seconds(shot.durationMs):''}</b>
            <div className="sh-range">
              {binding?<>
                <label>起始段落<select value={binding.first} onChange={e=>amend({panel:binding.panel,first:e.target.value,
                  last:number(e.target.value)>number(binding.last)?e.target.value:binding.last})}>
                  {beats.map((b,i)=><option key={b.id} value={b.id}>{i+1} · {b.text.slice(0,23)}</option>)}
                </select></label>
                <label>结束段落<select value={binding.last} onChange={e=>amend({panel:binding.panel,first:binding.first,last:e.target.value})}>
                  {beats.slice(number(binding.first)-1).map(b=><option key={b.id} value={b.id}>{number(b.id)} · {b.text.slice(0,23)}</option>)}
                </select></label>
              </>:<button onClick={()=>amend(forPanel(shot.panel))}>采用本镜</button>}
            </div>
            {binding&&choices.some(s=>s.groupId)&&<label>精确到子镜
              <select value={binding.shotId??''} onChange={e=>{
                const target=choices.find(s=>s.shotId===e.target.value);
                if(!target){amend({panel:binding.panel,first:binding.first,last:binding.last});return;}
                const {groupId,shotId,spans}=target;
                amend({panel:binding.panel,groupId,shotId,spans,first:spans[0]!.beatId,last:spans.at(-1)!.beatId});
              }}>
                <option value="">按上方段落范围</option>
                {choices.filter(s=>s.groupId).map(s=><option key={s.shotId} value={s.shotId}>{workspace.label(s.shotId)} · {timecode(s.ranges[0]!.startMs)}</option>)}
              </select>
            </label>}
            {binding&&<blockquote>{boundBeats(beats,binding).map(b=><div key={b.id}>{timecode(b.startMs)}　{b.speaker} {b.text}</div>)}</blockquote>}
            <p>{directionText(shot)}</p>
            {shot.prompt&&<details><summary>核对 H3 原提示词</summary><pre>{shot.prompt}</pre></details>}
          </section>}
        </div></fieldset></>}
      </>}
      {preview&&<>
        <p>{preview.already?'本次选择已生效，继续会定位已有结果。':final?'将以下镜头选为定稿。只改变本幕选用状态，旧版本仍可查看。':'只更新本素材的段落标注，不改动原剧本和定稿。'}</p>
        {!!preview.previous.length&&<p>原回填覆盖第 {numbers(preview.previous)} 段，确认后按下表更新。</p>}
        {final&&affected.length>0&&<p className="sh-alert"><strong>本次采用 · {affected.map(s=>workspace.label(s.shotId)).join('、')}</strong>
          <br/>仅覆盖下方时间交集。原材料保留，可再次选用。</p>}
        {final&&kept.length>0&&<p>保留 {kept.length} 镜 · {kept.map(s=>workspace.label(s.shotId)).join('、')}<br/>这些镜头的定稿、配图与选片均不变。</p>}
        {preview.replaces.map(r=><details key={r.id}><summary>查看被替换区间的原稿 · {r.id.slice(-6)}</summary>
          {r.summaries.map((v,i)=><p key={i}>原镜 {i+1}　{v}</p>)}</details>)}
        {final&&locked.length>0&&<p className="sh-alert">涉及 {locked.length} 个已锁定视频。采用后请核对相交时段的选片。</p>}
        {!!preview.uncovered.length&&<p className="sh-alert">第 {numbers(preview.uncovered)} 段将失去原定稿，需要重新选片或编写分镜。</p>}
        {!!preview.parallel.length&&<p className="sh-alert">与段 {numbers(preview.parallel)} 已有镜头时间重叠，这些镜头仍保留。请核对时间轴。</p>}
        {preview.shots.map(s=><div className="sh-line" key={s.panel}>
          <b>镜 {s.panel}　→　段 {numbers(s.beatIds)}</b>
          {final&&<small>　{timecode(s.startMs)} – {timecode(s.startMs+s.durationMs)}　占时 {seconds(s.durationMs)} · 生成 {seconds(s.targetDurationMs!)}</small>}
          <p>{s.summary}</p>
          {final&&s.durationMs>s.targetDurationMs!&&<small className="sc-invalid">原片短于分配时长，制作后请核对末帧停留或调整时长。</small>}
        </div>)}
      </>}
      {error&&<p className="sh-alert" role="alert">{error}</p>}
    </div>
    <footer>
      {preview&&<button onClick={()=>show(undefined)}>返回调整</button>}
      <small>本地处理 · 无模型调用</small>
      {preview?<button className="sc-primary" onClick={()=>{submit({...command,signature:preview.signature});close();}}>
        {preview.already?'定位已有结果':final?'确认选为定稿':'确认回填'}</button>:
        <button className="sc-primary" disabled={busy||!existing&&!bindings.length||existing&&scope!=='all'&&!scoped.length} onClick={()=>void inspect()}>
          {busy?'核对中…':'预览变更 · '+(existing?scope==='all'?row.clips.length:scoped.length:bindings.length)+' 镜'}</button>}
    </footer>
  </dialog>;
}

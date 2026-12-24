import React, { useEffect, useState } from 'react';
import type { ScriptBeat, ScriptMaterial, ScriptReference } from '../../../packages/core/public/screenplay.ts';
import { timecode } from './ScriptTimeline.tsx';

import {VideoContext} from './VideoDesk.tsx';
import { Copy, H3Result } from './H3ScriptReader.tsx';
import type {RevisionTarget} from './H3Revision.tsx';
import type {ActArt,ActImage,ArtSource} from './useActArt.ts';
import type {SelectionController} from './useBeatSelection.ts';
import {BeatArtBadge,PictureContext} from './BeatArtBadge.tsx';
import {groupedPictures,pictureLinks} from './shotPictures.ts';
import {selectionArt} from '../../../packages/core/public/art-coverage.ts';
import {artSummary,maxArtReferences,type ArtReference,type ArtVisualBrief} from '../../../packages/core/public/art-reference.ts';
import {clipBeatSpans,executionSpans,intersectSpans,subtractRanges,type BeatSpan,type ShotGroup} from '../../../packages/core/public/shot-groups.ts';
import {effectiveEnvelope} from '../../../packages/core/public/prompt-envelope.ts';
import type {ShotProjection} from '../../../packages/core/public/shot-projection.ts';
import {useShots,type ShotLocation,type ShotWorkspace} from './useShotWorkspace.ts';
import './shot-materials.css';

import type {HandoffCommand,HandoffReview} from '../../../packages/core/public/screenplay-handoff.ts';
const MaterialHandoff=React.lazy(()=>import('./MaterialHandoff.tsx'));

export type MaterialAction =
  | HandoffCommand
  | {action:'restore-shots';id:string}
  | {action:'generate'; beatIds:string[]; instruction:string; referenceId?:string; continuous?:boolean; artRefs?:ArtReference[];
     groupId?:string;shotId?:string;spans?:BeatSpan[];mode?:ShotGroup['mode']}
  | {action:'prefer'; id:string}
  | {action:'assign'; id:string; beatIds:string[]};
export type ScriptJump = {clipKey?:string;id:string; messageId:number;position?:ShotLocation};
type Scope = 'beat'|'all'|'review'|'final';
type Props = {
  draftScope?:string;
  syncH3Draft?:ActArt['syncH3Draft'];
  reviewHandoff?:(command:HandoffCommand,signal:AbortSignal)=>Promise<HandoffReview>;
  openVideo?:(key:string)=>void;
  openVoice?:(ids:string[],clipKey?:string)=>void;
  rows:ScriptMaterial[]; beats:ScriptBeat[]; target:ScriptBeat; round:number; heading:string;
  saveNeeded:boolean; busy:boolean; jump?:ScriptJump; loading:boolean; message:string;
  source?:ArtSource;images?:ActImage[];editor?:SelectionController;openArt?:(id?:string)=>void;
  select:(b:ScriptBeat,ms?:number)=>void; run:(command:MaterialAction)=>void; reload:()=>void; cancel:()=>void;
};
const labels = {creative:'改编创作',storyboard:'选区导演','video-prompt':'导演视频提示词',h3:'MiniMax H3'};
const seconds = (ms:number)=>ms/1000+'s';
function segmentNumbers(ids:string[],beats:ScriptBeat[]) {
  return beats.flatMap((b,i)=>ids.includes(b.id)?[i+1]:[]).join('、');
}
export function finalClips(rows:ScriptMaterial[]) {
  return rows.filter(r=>r.kind==='h3'&&r.match==='current')
    .flatMap(row=>(row.activeClips??(row.preferred?row.clips.map((clip,clipIndex)=>({key:row.id+':'+clipIndex,clip,clipIndex})):[]))
      .map(({clip,key,clipIndex})=>({row,clip,key,clipIndex:clipIndex??row.clips.findIndex((_,i)=>key===row.id+':'+i)})))
    .sort((a,b)=>a.clip.startMs-b.clip.startMs);
}
function adoptionLabel(row:ScriptMaterial){
  return row.adoption?.state==='partial'?'部分采用 '+row.adoption.adopted+'/'+row.adoption.total:row.preferred?'已选用':'';
}

function VisualBrief({summary}:{summary:ArtVisualBrief}){
  const evidence=summary.evidence;
  const fields=[
    ['主视觉',summary.primary],['取景',summary.framing],['焦点',summary.focus],['出场人物',summary.visibleCast.join('、')],
    ['空间锚点',summary.landmarks.join('、')],['道具',summary.props.join('、')],['光线',summary.lighting],
    ['动作',summary.motion],['走位',summary.blocking],['构图',summary.composition],
    ['识图与记忆',evidence.observations.join('、')],['人工修正',evidence.corrections.join('、')]
  ];
  return <dl className="sc-visual-brief">{fields.map(([label,value])=>value&&<React.Fragment key={label}>
    <dt>{label}</dt><dd>{value}</dd>
  </React.Fragment>)}</dl>;
}

function ShotReferences({workspace,shot,images,disabled}:{
  workspace:ShotWorkspace;shot:ShotProjection;images:ActImage[];disabled:boolean;
}){
  const mode=shot.artRefs?.mode??'follow-preferred';
  const pinned=mode==='pinned'?shot.artRefs?.recordIds??[]:[];
  const [choosing,choose]=useState(false);
  const available=images.filter(i=>!i.row.candidate&&i.row.bindingVersion!==-1);
  let remaining=shot.ranges;
  const automatic=shot.art.flatMap(item=>{
    if(item.use!=='art')return [];
    const before=remaining;
    remaining=subtractRanges(before,item.ranges);
    return JSON.stringify(before)!==JSON.stringify(remaining)?[item.recordId]:[];
  });
  const ids=mode==='pinned'?pinned:mode==='none'?[]:[...new Set(automatic)].slice(0,maxArtReferences);
  const [proposed,propose]=useState<string[]>();
  const selected=proposed??ids;
  const group=workspace.activeGroup;
  async function change(next:'pinned'|'none'|'follow-preferred'){
    const result=await workspace.sync({action:'artRefs',shotId:shot.shotId,
      artRefs:{mode:next,recordIds:next==='pinned'?selected:undefined}});
    if(result){choose(false);propose(undefined);}
  }
  return <section className="sc-visual-references">
    <strong>{workspace.label(shot.shotId)} · 分镜参考</strong>
    <div className="sc-row">
      <button disabled={disabled} aria-pressed={!choosing&&mode==='follow-preferred'} onClick={()=>void change('follow-preferred')}>自动跟随本镜优先配图</button>
      <button disabled={disabled} aria-pressed={choosing||mode==='pinned'} onClick={()=>choose(true)}>指定固定参考图</button>
      <button disabled={disabled} aria-pressed={!choosing&&mode==='none'} onClick={()=>void change('none')}>不参考</button>
    </div>
    {choosing&&<>
      <div className="sc-ref-choices">
        {available.map(({row,number})=>{
          const checked=selected.includes(row.id);
          return <label key={row.id}><input type="checkbox" checked={checked} disabled={disabled||!checked&&selected.length>=maxArtReferences}
            onChange={()=>propose(checked?selected.filter(id=>id!==row.id):[...selected,row.id])}/>
            图 {number} · {row.title||row.styleName}</label>;
        })}
      </div>
      <div className="sc-row">
        <button disabled={disabled||!selected.length||selected.some(id=>!available.some(i=>i.row.id===id))}
          onClick={()=>void change('pinned')}>保存固定参考 · {selected.length} / {maxArtReferences}</button>
        <button onClick={()=>propose([])}>清空选择</button>
        <button onClick={()=>{choose(false);propose(undefined);}}>取消</button>
      </div>
      <small>保存后用于本镜下一次编写，其他镜头保留各自的参考。</small>
    </>}
    {!choosing&&mode!=='none'&&!ids.length&&<small>本镜暂无可参考的配图。</small>}
    {(choosing?selected:ids).map(id=>{
      const image=available.find(item=>item.row.id===id);
      if(!image)return <small key={id} role="alert">原参考图不可用，请重新选择。</small>;
      const delta=group?.shots.find(s=>s.shotId===shot.shotId)?.delta;
      const summary=artSummary(image.row,{envelope:group&&delta?effectiveEnvelope(group.envelope,delta):group?.envelope,delta});
      return <details key={id}><summary>图 {image.number} · {summary.title} · 查看视觉摘要</summary>
        <VisualBrief summary={summary}/>
      </details>;
    })}
    <small>只向文本模型提供对应镜头的文字摘要，不发送图片。</small>
  </section>;
}
export function continuousRange(beats:ScriptBeat[]) {
  let until=beats[0]!.startMs, count=0;
  for (const beat of beats) {
    if (beat.startMs>until) return null;
    if (beat.startMs===until) count++;
    until=Math.max(until,beat.startMs+beat.durationMs);
  }
  const duration=until-beats[0]!.startMs;
  return count>1 && count<=5 && duration<=15000 ? {count,duration} : null;
}
function countWindows(groups:ScriptBeat[][]){
  let count=0;
  for(const group of groups){
    let start=0,end=0;
    for(const b of group){
      if(b.startMs>=end){
        count+=Math.ceil((end-start)/15000);
        start=b.startMs;
      }
      end=Math.max(end,b.startMs+b.durationMs);
    }
    count+=Math.ceil((end-start)/15000);
  }
  return count;
}
type WritingDraft={separate:boolean;instruction:string;referenceId:string};
const blankWriting:WritingDraft={separate:false,instruction:'',referenceId:''};
function restoreWriting(key:string):WritingDraft{
  try{
    const d=JSON.parse(sessionStorage.getItem(key)??'null');
    if(d&&typeof d.separate==='boolean'&&typeof d.referenceId==='string'&&typeof d.instruction==='string')return d;
  }catch{/* private window or disabled storage */}
  return blankWriting;
}
export function ScriptMaterials({draftScope,syncH3Draft,reviewHandoff,openVideo,openVoice,rows,beats,target,round,heading,saveNeeded,busy,jump,loading,message,select,run,reload,cancel,editor,source,images=[],openArt}:Props) {
  const workspace=useShots();
  const active=workspace.activeShot,group=workspace.activeGroup;
  const selection=editor?.selection.beats??[target];
  const ids=selection.map(b=>b.id);
  const videos=React.useContext(VideoContext);
  const drafts=new Map(videos?.cuts.map(c=>[c.key,videos.draft(c)]));
  const [filter,show]=useState<Scope>();
  const [handoff,stage]=useState<{row:ScriptMaterial;item?:ScriptReference}>();
  const [handoffError,fail]=useState('');
  function launch(row:ScriptMaterial,item?:ScriptReference){
    fail('');stage({row,item});
  }
  useEffect(()=>{stage(undefined);},[draftScope]);
  const key='jg.script.compose.'+JSON.stringify(group?[draftScope,ids,active?.shotId]:[draftScope,ids]);
  const [entries,setEntries]=useState<Record<string,WritingDraft>>({});
  const [warning,storageWarning]=useState(false);
  const draft=entries[key]??(draftScope?restoreWriting(key):blankWriting);
  const {separate,instruction,referenceId}=draft;
  function patch(value:Partial<WritingDraft>){
    const next={...draft,...value};
    setEntries(old=>({...old,[key]:next}));
    if(draftScope)try{
      sessionStorage.setItem(key,JSON.stringify(next));storageWarning(false);
    }catch{storageWarning(true);}
  }
  const useReference=(referenceId:string)=>patch({referenceId});
  const [opened,open]=useState('');
  const [focus,focusOn]=useState('');
  const index=beats.indexOf(target);
  const span=editor&&!editor.selection.contiguous?null:continuousRange(selection);
  const continuous=!!span && !separate;
  const selectedShots=workspace.projection?.shots.filter(s=>s.spans.some(p=>ids.includes(p.beatId)));
  const projected=selectedShots?.some(s=>s.groupId);
  const windows=projected?selectedShots!.reduce((sum,s)=>sum+executionSpans(beats,s.spans.filter(p=>ids.includes(p.beatId))).length,0):
    countWindows(editor?.selection.groups??[selection]);
  const seekShot=({beatIds,startMs}:{beatIds:string[];startMs:number})=>{
    const beat=beats.find(b=>beatIds.includes(b.id));
    if (beat && !busy) select(beat,startMs);
  };
  const range=editor?.label??'第 '+(index+1)+' 段';
  const finals=finalClips(rows);
  const requestedKey=(jump?.position?.cutId&&finals.find(f=>f.clip.cutId===jump.position!.cutId)?.key)||jump?.clipKey;
  const clips=new Map(finals.map(({key,clip})=>[key,clip]));
  const singleShot=!!(active&&group&&!editor?.selectedBeatIds?.length);
  const localShots=singleShot?[active]:selectedShots;
  const links=source&&!saveNeeded?videos?.pictures??pictureLinks(workspace.projection?.shots,images,videos,beats):[];
  const pictures=source&&!saveNeeded?{source,workspace,links,open:openArt,preview:editor?.preview,disabled:busy}:undefined;
  const eligible=new Set(source&&!localShots?selectionArt(images.map(i=>i.row),{...source,content:{beats,heading}},clips,ids):[]);
  const localIds=new Set(localShots?.map(s=>s.shotId));
  const local=links.filter(l=>{
    if(localShots&&l.shotId){
      if(!localIds.has(l.shotId))return false;
      if(singleShot)return true;
    }
    if(!localShots&&l.row?.clipKey&&!clips.has(l.row.clipKey))return false;
    if(!localShots&&l.use==='art'&&!l.candidate&&(!l.row||!eligible.has(l.row)))return false;
    return selection.some(b=>l.beatIds.includes(b.id)&&(!l.ranges.length||
      l.ranges.some(r=>r.startMs<b.startMs+b.durationMs&&r.endMs>b.startMs)));
  });
  // Video assignments are visible here without silently adding them to model references.
  const relatedIds=new Set(local.filter(l=>l.use==='art'&&!l.candidate).map(l=>l.id));
  const related=images.filter(i=>relatedIds.has(i.row.id)).sort((a,b)=>Number(!!b.row.preferred)-Number(!!a.row.preferred)||b.row.created-a.row.created);
  // Snapshot IDs and versions on opt-in. Background refreshes must never
  // silently add new material to the next model request.
  const [chosenArt,chooseArt]=useState<{key:string;refs:ArtReference[]}>();
  const artRefs=!active&&chosenArt?.key===key?chosenArt.refs:undefined;
  const lostImage=artRefs?.some(ref=>!related.some(({row})=>row.id===ref.recordId&&(row.bindingVersion??0)===ref.version));
  const referenceFor=({row}:ActImage)=>({recordId:row.id,version:row.bindingVersion??0});
  // Materials load asynchronously. Follow the first available cut only until
  // the user chooses a filter or arrives via a specific material.
  const scope=filter ?? (finals.length && !jump&&!group&&!editor?.selectedBeatIds?.length?'final':'beat');
  const shotCount=finals.reduce((n,f)=>n+(f.clip.shots?.length ?? 1),0);
  const gaps=workspace.projection?.shots.flatMap(shot=>shot.coverage.h3.gaps.map(range=>({shot,range})));
  const nextGap=gaps?.find(g=>g.range.startMs>(workspace.atMs??0))??gaps?.[0];
  const covered=new Set(finals.flatMap(({clip})=>clip.beatIds));
  for(const {shot,range} of gaps??[]){
    for(const p of shot.spans){
      const b=beats.find(beat=>beat.id===p.beatId);
      if(b&&b.startMs+p.fromMs<range.endMs&&b.startMs+p.toMs>range.startMs)covered.delete(p.beatId);
    }
  }
  const missing=[...beats.slice(index+1),...beats.slice(0,index+1)].find(b=>!covered.has(b.id));
  const review=rows.filter(r=>r.match!=='current');
  const materials=rows.filter(r=>r.match==='current' && r.beatIds.some(id=>ids.includes(id))&&
    (!group||!active||editor?.selectedBeatIds?.length||r.kind!=='h3'||r.clips.some(c=>intersectSpans(clipBeatSpans(beats,c),active.spans).length)));
  const choices=materials.flatMap(r=>r.items.filter(i=>!r.direction||r.direction.referenceId===i.id).map(item=>({...item,from:r})));
  const chosen=choices.find(item=>item.id===referenceId);
  const lostChoice=!!referenceId&&!chosen;
  const staged=choices.filter(c=>c.from.direction);
  const list=scope==='all'?rows:scope==='review'?review:materials;
  const currentMaterial=active?.cuts.find(c=>c.cutId===workspace.activeCutId)?.source?.materialId;
  const entry=list.find(r=>r.id===opened) ?? list.find(r=>r.id===currentMaterial)??list.find(r=>r.preferred && r.match==='current') ?? list[0];
  const reference=entry?.referenceId && rows.find(r=>r.items.some(i=>i.id===entry.referenceId));
  const fullText=['第 '+round+' 幕　'+heading+'　已选 '+covered.size+'/'+beats.length+' 段',
    ...finals.map(({clip},i)=>['片 '+String(i+1).padStart(2,'0')+'　段 '+segmentNumbers(clip.beatIds,beats)+'　'+
      timecode(clip.startMs)+'–'+timecode(clip.startMs+clip.durationMs)+'　生成 '+seconds(clip.targetDurationMs),
      clip.summary,clip.sound && '声音 · '+clip.sound,clip.prompt].filter(Boolean).join('\n'))].join('\n\n');
  useEffect(()=>{
    if(!jump&&(editor?.selectedBeatIds?.length||draftScope&&restoreWriting(key).instruction))show('beat');
    // Choosing a destination for an unresolved item must not switch the item.
    if (scope==='beat') open('');
  },[key]);
  useEffect(()=>{
    if (!jump) return;
    if(requestedKey){show('final');return;}
    if(!jump.id){show('beat');open('');return;}
    const found=rows.find(r=>r.id===jump.id);
    if (!found) return;
    show(found.match!=='current'?'review':materials.includes(found)?'beat':'all');open(found.id);focusOn(found.id);
  },[jump]);
  useEffect(()=>{
    if(!focus)return;
    const detail=document.getElementById('script-detail');
    if (detail) detail.scrollIntoView({block:'nearest'});
    focusOn('');
  },[focus]);
  useEffect(()=>{
    if(scope==='final'&&requestedKey)document.getElementById('shot-'+requestedKey)?.scrollIntoView({block:'start'});
  },[scope,requestedKey,loading]);
  const blocked=saveNeeded || busy || loading || !!message||workspace.busy;
  function revisionFor(row:ScriptMaterial,clipIndex:number,clipKey?:string,cutId?:string):RevisionTarget|undefined{
    const original=row.clips[clipIndex];
    if(!source||!original||row.match!=='current'||row.kind!=='h3')return;
    const draft=drafts.get(clipKey??row.id+':'+clipIndex);
    return {source,materialId:row.id,clipIndex,original,cutId,ratio:draft?.ratio,preset:draft?.preset,disabled:blocked,
      onApplied(id,shot,prompt,updateArt){
        const keys=clipKey?[clipKey]:finals.filter(f=>f.row===row&&f.clipIndex===clipIndex).map(f=>f.key);
        syncH3Draft?.(keys,id+':0',shot,prompt,updateArt);
        // The server keeps the old take. Follow the new version in the archive.
        if(scope!=='final'){open(id);show('all');}
      }};
  }
  const activeGroupShots=group?.shots??[];
  const groupCount=activeGroupShots.reduce((n,s)=>n+executionSpans(beats,s.spans).length,0);
  const localCount=active&&executionSpans(beats,active.spans).length;
  function writeGroup(single:boolean){
    if(!active||!group)return;
    const spans=single?active.spans:group.shots.flatMap(s=>s.spans);
    const beatIds=beats.filter(b=>spans.some(p=>p.beatId===b.id)).map(b=>b.id);
    run({action:'generate',beatIds,instruction,mode:group.mode,groupId:group.groupId,
      shotId:single?active.shotId:undefined,spans,referenceId:chosen?.id});
  }
  return <PictureContext.Provider value={pictures}><div className="sc-materials">
    <div className="sc-row">
      <h3>{range}　{timecode(active?.ranges[0]?.startMs??selection[0]!.startMs)}</h3>
      <button disabled={busy||!missing&&!nextGap} onClick={()=>{
        if(nextGap)workspace.go({groupId:nextGap.shot.groupId,shotId:nextGap.shot.shotId,atMs:nextGap.range.startMs});
        else if(missing)select(missing);
        editor?.replace([]);show('beat');
      }}>下一待编段{nextGap?' · '+workspace.label(nextGap.shot.shotId)+' '+seconds(nextGap.range.endMs-nextGap.range.startMs):''}</button>
      <button disabled={busy || loading} onClick={reload}>刷新</button>
    </div>
    <div className="sc-row sc-filters" role="group" aria-label="脚本筛选">
      {([['beat','选段',materials.length],['all','全幕',rows.length],['review','待定位 / 旧稿',review.length],
        ['final','定稿',covered.size+'/'+beats.length]] as const).map(([key,name,n])=>
          <button key={key} aria-pressed={scope===key} onClick={()=>{show(key);open('');}}>{name} {n}</button>)}
    </div>
    {handoff&&reviewHandoff&&<ReviewBoundary failed={()=>{fail('回填界面加载失败，请刷新页面。已有素材已保留。');stage(undefined);}}>
      <React.Suspense fallback={<small>正在打开逐镜核对…</small>}>
        <MaterialHandoff row={handoff.row} item={handoff.item} round={round} range={selection} beats={beats}
          review={reviewHandoff} submit={run} close={()=>stage(undefined)}/>
      </React.Suspense>
    </ReviewBoundary>}
    {handoffError&&<small role="alert">{handoffError}</small>}
    {message && <p className="sc-invalid" role="alert">{message}</p>}
    {loading && <small role="status">正在核对关联素材…</small>}
    {saveNeeded && <small className="sc-invalid">请先保存本幕，再生成脚本或调整关联。</small>}
    {busy && <div className="sc-row" role="status">正在处理选段…<button onClick={cancel}>取消</button></div>}
    <div className="sc-row sc-related">
      <button disabled={busy} onClick={()=>active&&!editor?.selectedBeatIds?.length?
        workspace.go({groupId:active.groupId,shotId:active.shotId,cutId:workspace.activeCutId,atMs:workspace.atMs},'art'):openArt?.()}>为选段配图 →</button>
      {openVoice&&<button disabled={busy} onClick={()=>openVoice(ids)}>选段配音 →</button>}
      <small>当前选区已有 {groupedPictures(local).length} 张配图</small>
      {pictures&&<BeatArtBadge {...pictures} links={local}/>}
    </div>
    {scope==='final' ? <>
      {!finals.length ? <p>还没有定稿。选中段落后，可用当前文本模型编写 MiniMax 脚本。</p> :
        <><div className="sc-row"><h3>第 {round} 幕定稿 · {finals.length} 条 / {shotCount} 镜</h3><Copy text={fullText} label="复制剪辑清单"/></div>
          {finals.map(({clip,row,key,clipIndex},i)=><section key={key} className="sc-shot" onPointerEnter={()=>editor?.preview(clip.beatIds)} onPointerLeave={()=>editor?.preview([])} id={'shot-'+key} data-current={clip.cutId&&workspace.activeCutId?clip.cutId===workspace.activeCutId:requestedKey===key}>
            <div className="sc-row"><button disabled={busy} onClick={()=>{
              if(clip.cutId&&workspace.projection)workspace.go({cutId:clip.cutId,atMs:clip.startMs});
              else select(beats.find(b=>clip.beatIds.includes(b.id))!,clip.startMs);
            }}>片 {String(i+1).padStart(2,'0')} · {timecode(clip.startMs)} ↗</button>
              {row.adoption?.state==='partial'&&<small>{adoptionLabel(row)}</small>}
              <small>段 {segmentNumbers(clip.beatIds,beats)}　{seconds(clip.targetDurationMs)}</small></div>
            <H3Result clip={clip} beats={beats} selected={target.id} onSeek={busy?undefined:seekShot}
              revision={revisionFor(row,clipIndex,key,clip.cutId)}/>
            {drafts.has(key)&&drafts.get(key)!.prompt!==clip.prompt&&
              <details><summary>视频草稿已修改 · 查看实际生成提示词</summary>
                <small>上方为分镜定稿，下次制作使用此草稿。</small>
                <pre>{drafts.get(key)!.prompt}</pre>
                <Copy text={drafts.get(key)!.prompt} label="复制视频草稿"/>
              </details>}
            {openVideo&&<button className="sc-primary" disabled={blocked} onClick={()=>clip.cutId&&workspace.projection?
              workspace.go({cutId:clip.cutId,atMs:clip.startMs},'video'):openVideo(key)}>制作本镜视频 →</button>}
            {openVoice&&<button disabled={blocked} onClick={()=>openVoice(clip.beatIds,key)}>本镜配音 →</button>}
          </section>)}</>}
    </> : <>
      {scope==='beat' && <section className="sc-compose">
        {active?<ShotReferences key={active.shotId} workspace={workspace} shot={active} images={images} disabled={blocked}/>:
        (!!related.length||artRefs)&&<div className="sc-visual-references">
          <label><input type="checkbox" checked={!!artRefs} disabled={busy} onChange={e=>chooseArt(e.target.checked?
            {key,refs:related.slice(0,maxArtReferences).map(referenceFor)}:undefined)}/> 参考已有配图的构图与人物站位</label>
          <small>只向文本模型发送所勾选的标题、构图摘要和选段公开人物信息，不发送图片。</small>
          {artRefs&&<details open={related.length>maxArtReferences||undefined}>
            <summary>核对文字摘要 · 已选 {artRefs.length} / {maxArtReferences} 张</summary>
            {related.map(image=>{
              const {row,number}=image,summary=artSummary(row);
              const checked=artRefs.some(ref=>ref.recordId===row.id);
              return <React.Fragment key={row.id}><label><input type="checkbox" checked={checked} disabled={busy||!checked&&artRefs.length>=maxArtReferences}
                onChange={()=>chooseArt({key,refs:checked?artRefs.filter(ref=>ref.recordId!==row.id):[...artRefs,referenceFor(image)]})}/>
                <span>图 {number} · {summary.title}</span>
              </label><VisualBrief summary={summary}/></React.Fragment>;
            })}
          </details>}
          {lostImage&&<small role="alert">所选配图关联已变化，请取消勾选后重新核对。</small>}
          {artRefs&&!artRefs.length&&<small role="alert">请勾选至少一张图或取消参考。</small>}
        </div>}
        {!projected&&ids.length>1 && (span ? <>
          <div className="sc-row sc-filters" role="group" aria-label="成稿方式">
            <button aria-pressed={continuous} disabled={busy} onClick={()=>patch({separate:false})}>连续多镜</button>
            <button aria-pressed={!continuous} disabled={busy} onClick={()=>patch({separate:true})}>逐镜独立</button>
          </div>
          <small>{continuous?'合成一条 '+seconds(Math.max(4000,span.duration))+' 提示词，含 '+span.count+' 镜，共用环境声与配乐。':
            '每镜单独生成一条提示词，短镜各自补到 4 秒。'}</small>
        </> : <small>按独立短片编写。连续多镜需要 2–5 个相邻镜头，合计最多 15 秒。时间重叠的段落归入同一镜。</small>)}
        {choices.length>0 && <label>采用一份参考
          <select disabled={busy} value={chosen?.id ?? ''} onChange={e=>{useReference(e.target.value);open(choices.find(c=>c.id===e.target.value)?.from.id ?? '');}}>
            <option value="">仅根据剧本</option>
            {choices.map(c=><option key={c.id} value={c.id}>{c.title} · {c.from.selection.slice(0,14)} · {c.from.id.slice(-5)}</option>)}
          </select></label>}
        {staged.length===1&&!chosen&&<button disabled={busy} onClick={()=>{useReference(staged[0]!.id);open(staged[0]!.from.id);}}>
          带入已回填的镜头调度</button>}
        {staged.length>1&&!chosen&&<small>本选段有多份调度，可从上方挑选一份参考。</small>}
        {lostChoice&&!loading&&<div role="alert">上次的参考已失效或不在选段中。请重选，或
          <button disabled={busy} onClick={()=>useReference('')}>改用剧本原文</button></div>}
        <textarea aria-label="MiniMax 脚本要求" rows={2} maxLength={2000} disabled={busy} placeholder="可选要求，如跟拍手部，保留雨声和原对白"
          value={instruction} onChange={e=>patch({instruction:e.target.value})}/>
        {warning?<small role="alert">浏览器存储不可用，离开前请复制要求。</small>:instruction&&draftScope&&<small>要求已保存在当前浏览器标签页</small>}
        {group&&active&&<>
          <div className="sc-row">
            <button className="sc-primary" disabled={blocked||lostChoice||!localCount||localCount>5} onClick={()=>writeGroup(true)}>
              {active.coverage.h3.covered.length?'仅重写本镜':'编写本镜'} · {workspace.label(active.shotId)}</button>
            <button disabled={blocked||lostChoice||!groupCount||groupCount>5} onClick={()=>writeGroup(false)}>编写整组 · {groupCount} 个窗口</button>
          </div>
          <small>本镜按子镜时间范围编写。整组沿用各镜参考，保留单镜覆写。{groupCount>5?'整组超过 5 个窗口，请逐镜编写。':''}</small>
        </>}
        {windows>5&&<small role="alert">选段需要 {windows} 个生成窗口，至少分 {Math.ceil(windows/5)} 批。每批最多 5 个窗口，请缩小范围或缩短时长。</small>}
        <button className="sc-primary" disabled={blocked||lostChoice||lostImage||artRefs?.length===0||windows>5}
          onClick={()=>run({action:'generate',beatIds:ids,instruction,referenceId:chosen?.id,continuous:!projected&&continuous,...(!active&&artRefs?{artRefs}:{})})}>
          编写 {range} · MiniMax H3</button>
        <small>当前文本模型调用一次，发送场景、选段{chosen?.from.direction?'及对应镜头调度':chosen?'和所选参考全文':''}。每次最多 5 镜，不生成视频。首稿自动选用，重写保留旧版。</small>
      </section>}
      {list.length>0 ? <>
        <label>剧本档案 · {list.length} 份
          <select value={entry?.id} onChange={e=>open(e.target.value)}>
            {list.map(r=><option key={r.id} value={r.id}>{r.match==='stale'?'旧稿':r.match==='unassigned'?'待定位':adoptionLabel(r)||'段 '+segmentNumbers(r.beatIds,beats)}
              {' · '+labels[r.kind]+' · '+new Date(r.created).toLocaleTimeString()+' · '+r.id.slice(-5)}</option>)}
          </select></label>
        {entry && <section id="script-detail" className="sc-shot" key={entry.id}>
          <div className="sc-row"><h3>{labels[entry.kind]} · {entry.revision?'v'+entry.revision:'初稿'}</h3>
            {entry.match==='current' && adoptionLabel(entry) && <b>{adoptionLabel(entry)}</b>}
            {entry.match==='current'&&entry.kind==='h3'&&active?.groupId&&!entry.preferred&&
              entry.clips.some(c=>intersectSpans(clipBeatSpans(beats,c),active.spans).length)&&
              <button disabled={blocked} onClick={()=>void workspace.adopt({action:'h3',materialId:entry.id,
                groupId:active.groupId,shotId:active.shotId})}>仅本镜采用 · {workspace.label(active.shotId)}</button>}
            {entry.match==='current' && entry.kind==='h3' && !entry.preferred &&
              <button disabled={blocked||!reviewHandoff} title="仅替换选定交集，其他镜头与旧版保留"
                onClick={()=>launch(entry)}>核对并选用本版</button>}
          </div>
          {entry.match==='current' ? <div className="sc-row">
            {beats.map((b,i)=>entry.beatIds.includes(b.id) && <button key={b.id} disabled={busy}
              aria-pressed={target.id===b.id} onClick={()=>select(b)}>段 {i+1} ↗</button>)}
          </div> : <p className="sc-invalid">{entry.match==='stale'?'剧本已改动，原关联仅供回看。':'原选区无法唯一定位，请指定段落。'}</p>}
          <details open={entry.match!=='current'}><summary>{entry.kind==='h3'?'生成时的选段':'正文选区'} · {new Date(entry.created).toLocaleString()}</summary>
            <p>{entry.selection}</p></details>
          {entry.kind==='creative' && <small>改编取材于整轮，选区用于定位。</small>}
          {entry.kind!=='h3' && <>
            {entry.state==='pending' && <p>暂未产出可用方案，可稍后刷新。</p>}
            {entry.state==='unavailable' && <p>来源已失效或任务未通过校验，无法作为参考。</p>}
            {entry.items.map(item=>{
              const direct=entry.kind==='video-prompt';
              const take=rows.find(r=>r.kind==='h3'&&r.directKey&&r.referenceId===item.id&&r.preferred&&r.match==='current');
              return <div key={item.id}><h4>{item.title}</h4>
                <div className="sc-row">
                  {!!item.shots?.length&&entry.match!=='stale'&&
                    <button className="sc-primary" disabled={blocked||!reviewHandoff} onClick={()=>launch(entry,item)}>
                      {direct?'H3 直接定稿':entry.direction?'调整逐镜回填':'逐镜回填到剧本'}</button>}
                  {!item.shots?.length&&entry.kind!=='creative'&&<button disabled={blocked}
                    onClick={()=>run({action:'restore-shots',id:entry.id})}>从原任务核对镜头</button>}
                  {take&&<button disabled={busy} onClick={()=>{show('all');open(take.id);}}>查看直接定稿 ↗</button>}
                  {materials.includes(entry) && <button disabled={busy} onClick={()=>{useReference(item.id);show('beat');}}>用作选段参考</button>}
                  <Copy text={item.text} label="复制素材"/>
                </div>
                {entry.direction&&entry.direction.referenceId===item.id&&<div className="sc-row">
                  <small>已回填</small>{entry.direction.bindings.map((b,i)=><button key={b.panel} disabled={busy}
                    onClick={()=>{
                      if(b.shotId)workspace.go({groupId:b.groupId,shotId:b.shotId});
                      else select(beats.find(v=>v.id===b.first)!);
                      open(entry.id);
                    }}>
                    镜 {b.panel} → {b.shotId?workspace.label(b.shotId):'段 '+segmentNumbers(entry.direction!.beatGroups[i]??[],beats)}</button>)}
                </div>}
                <details><summary>查看完整素材</summary><pre>{item.text}</pre></details></div>;
            })}
            <button disabled={blocked || (!entry.direction&&entry.match==='current' && entry.beatIds.length===ids.length && ids.every(id=>entry.beatIds.includes(id)))}
              onClick={()=>{
                if(entry.direction&&!window.confirm('清除本素材的逐镜标注并重新关联到'+range+'？原素材、剧本和选片不变。'))return;
                run({action:'assign',id:entry.id,beatIds:ids});
              }}>{entry.direction?'撤下标注并关联到':'将素材关联到'}{range}</button>
          </>}
          {entry.referenceTitle && (reference
            ? <button onClick={()=>{show('all');open(reference.id);}}>查看参考 · {entry.referenceTitle} ↗</button>
            : <small>生成时参考 · {entry.referenceTitle}（原版已变更或不可用）</small>)}
          {entry.instruction && <p>要求 · {entry.instruction}</p>}
          {entry.clips.map((clip,i)=><div key={i} className="sc-take">
            <h4>{clip.shots ? '连续 '+clip.shots.length+' 镜' : '镜 '+(i+1)}　{timecode(clip.startMs)}–{timecode(clip.startMs+clip.durationMs)}　生成 {seconds(clip.targetDurationMs)}</h4>
            <H3Result clip={clip} beats={entry.match==='current'?beats:undefined} selected={target.id}
              onSeek={!busy && entry.match==='current'?seekShot:undefined} revision={revisionFor(entry,i)}/>
          </div>)}
        </section>}
      </> : !loading && <p>{scope==='review'?'没有待定位的素材或旧稿。':'尚无关联稿。正文中选出片段后，导演分镜和改编方案也会出现在这里。'}</p>}
    </>}
  </div></PictureContext.Provider>;
}

class ReviewBoundary extends React.Component<{failed:()=>void;children:React.ReactNode},{error:boolean}>{
  state={error:false};
  static getDerivedStateFromError(){return {error:true};}
  componentDidCatch(){this.props.failed();}
  render(){return this.state.error?null:this.props.children;}
}

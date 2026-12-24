import {pipelineLabel} from './GroupEnvelopeEditor.tsx';
import {mossOptions,type MossOptions,type ArtFrame} from '../../../packages/core/public/art.ts';
import React,{useEffect,useRef,useState} from 'react';
import {VisionFeedback} from './VisionFeedbackModal.tsx';
import {CharacterFeaturePanel} from './CharacterFeaturePanel.tsx';
import {CropPreview} from './CropPreview.tsx';
import {MossControls,DeleteArtButton,CanvasSelect,ArtService,ActArtHistory,ArtActions,SavedImage} from './ComfyArt.tsx';
import {sessionArtUrl,artPartitionQuery,request,artError} from './artClient.ts';
import {ArtRevisionEditor,type RevisionReference} from './ArtRevisionEditor.tsx';
import {sequenceLabel} from './screenplayTiming.ts';
import {timecode,seconds} from './ScriptTimeline.tsx';
import {useActArt,groupSize,splitPositive,pictureTargets,shotStyle,type ArtOptions,type ActArt,type ActImage} from './useActArt.ts';
import type {ShotWorkspace} from './useShotWorkspace.ts';
import {absoluteSpans,intersectSpans,spansForWindow} from '../../../packages/core/public/shot-groups.ts';
import type {ShotProjection} from '../../../packages/core/public/shot-projection.ts';
import './shot-materials.css';
import {resolveSelection,selectionLabel} from '../../../packages/core/public/beat-selection.ts';
import type {ScreenplayH3Clip} from '../../../packages/core/public/screenplay.ts';
import {artWritingTargets,promptLimits,validateAnima,type ArtRecord} from '../../../packages/core/public/art.ts';
import {artIntervals,intersectsBeat} from '../../../packages/core/public/art-coverage.ts';

type View={round:number;simple?:boolean;seek:(frame:{beatIds:string[];atMs:number})=>void};
type Props=View&{
  art:ActArt;clips:{key:string;clip:ScreenplayH3Clip}[];target?:{id:string};allowed:boolean;error?:string;
  navigate:(tab:'voice'|'video'|'script',ids:string[],clipKey?:string,recordId?:string)=>void;
};

// VideoFrames embeds only the single-shot controls and owns its own ticket.
export function ArtWorkspace(props:Omit<ArtOptions,'visible'>&View){
  const art=useActArt({...props,visible:true});
  return <><ArtControls {...props} art={art}/><History art={art}/></>;
}
function History({art:{source,current,phase}}:{art:ActArt}){
  return <ActArtHistory sessionId={source.sessionId} partition={source.partition} messageId={source.messageId}
    version={phase==='rendering'?current:''}/>;
}

export function ScriptArt(props:Props){
  const {art,target}=props;
  const {images,older,editor,saveNeeded}=art;
  const [draft,adjust]=useState<CoverageEdit>();
  const [filter,show]=useState<'all'|'selection'>('all');
  useEffect(()=>{if(target)show('all');},[target]);
  const active=art.workspace?.activeShot;
  const byShot=active?.groupId&&!editor?.selectedBeatIds?.length?active:undefined;
  const localShots=byShot?[byShot]:art.workspace?.projection?.shots.filter(s=>
    s.spans.some(p=>editor!.selection.beatIds.includes(p.beatId)));
  const associated=new Set(localShots?.flatMap(s=>s.art.map(a=>a.recordId)));
  const related=images.filter(i=>associated.has(i.row.id)||(byShot?pictureTargets(i.row,editor!.ordered,[byShot]).length:
    i.row.beatIds?.some(id=>editor!.selection.beatIds.includes(id))));
  const current=filter==='all'?images:related;
  const editing=draft&&images.find(image=>image.row.id===draft.base.id);
  const shown=editing&&!current.includes(editing)?[...current,editing]:current;
  // Newest groups first, then chronological slots, keeping each slot's latest revision first.
  const groups=new Map<string,ActImage[]>();
  for(const image of shown.slice().reverse()){
    const key=image.row.sequence?'seq:'+image.row.sequence.sequenceId:image.row.id;
    const group=groups.get(key);
    if(group)group.push(image);else groups.set(key,[image]);
  }
  const cards=[...groups.values()].flatMap(group=>group.sort((a,b)=>
    (a.row.sequence?.slotIndex??0)-(b.row.sequence?.slotIndex??0)));
  return <section className="sc-art" aria-label="按段落与分镜配图">
    <h3>分镜配图 · {editor!.label}</h3>
    {art.workspace?.activeGroup&&<GroupIllustrations key={art.workspace.activeGroup.groupId} art={art} workspace={art.workspace}/>}
    <ArtControls {...props}/>
    {props.error&&<small role="alert">{props.error}</small>}
    {saveNeeded?<small>保存后可调整当前修订的配图覆盖。历史图片仍可在记录中查看。</small>:<>
      <div className="sc-row">
        <button aria-pressed={filter==='selection'} onClick={()=>show('selection')}>{byShot?'本镜':'当前选段'} {related.length}</button>
        <button aria-pressed={filter==='all'} onClick={()=>show('all')}>本幕配图 {images.length}</button>
      </div>
      {!shown.length&&<small>暂无对应图片。规划后确认绘制，完成的图片会在这里显示。</small>}
      {cards.map(image=><ArtCard {...props} image={image} key={image.row.id}
        draft={draft?.base.id===image.row.id?draft:undefined} adjust={adjust}/>)}
    </>}
    {!!older.length&&<details>
      <summary>旧稿配图 · {older.length} 张</summary>
      <small>原修订的图片仅供核对，不参与当前段落的覆盖。</small>
      {older.map(row=><figure key={row.id}>
        <figcaption>{row.title} · {row.revision?'剧本 v'+row.revision:'旧版'} · {row.styleName}</figcaption>
        <SavedImage row={row} url={sessionArtUrl(art.source.sessionId)} partition={art.source.partition} eager={false}/>
      </figure>)}
    </details>}
    <History art={art}/>
  </section>;
}

function Pipeline({style,value}:{style:ActArt['style'];value:MossOptions}){
  if(style?.supportsCaption){
    const a=value.mossRoute!=='B';
    const finish=value.animaDenoise??(a ? style.defaultAnimaDenoise??.22 : style.defaultAnimaDenoiseB??.18);
    return <strong>Route {a?'A':'B'} · 当前实跑：MOSS 构图（{value.mossSteps??style.mossSteps??20}步） → {a?
      'Anima 收尾（降噪 '+finish+'，跳过 Krea2）':
      'Krea2 精绘（'+(value.kreaDenoise??style.defaultKreaDenoise??.6)+'） → Anima 收尾（'+finish+'）'}</strong>;
  }
  if(style?.pipeline==='moss')return <strong>当前实跑：MOSS 构图 → Krea2 转绘 → Anima 收尾</strong>;
  if(style?.pipeline==='pair')return <small>当前为 {style.stages?.includes('anima')?'Krea2 + Anima 双采':'Krea2 单采'}（未使用 MOSS；如需 MOSS 请在画风下拉选择「MOSS 双路 A/B」）</small>;
  return null;
}

function GroupIllustrations({art,workspace}:{art:ActArt;workspace:ShotWorkspace}){
  const group=workspace.activeGroup!;
  const current=group.shots.find(s=>s.shotId===workspace.activeShotId);
  const shots=workspace.projection?.shots.filter(s=>s.groupId===group.groupId)??[];
  const pending=group.shots.filter(s=>!shots.find(item=>item.shotId===s.shotId)?.preferredArtId);
  const blocked=art.locked||art.invalid||art.saveNeeded||!art.library?.enabled;
  const style=current&&art.library?.styles.find(s=>s.id===shotStyle(group,current,art.styleId));
  const [compiled,setCompiled]=useState<ArtFrame>();
  const [issue,setIssue]=useState('');
  const {url,partition,sourceDigest,revision}=art.source;
  const shotId=current?.shotId,styleId=style?.id;
  useEffect(()=>{
    setCompiled(undefined);setIssue('');
    if(!shotId||!styleId||art.saveNeeded)return;
    const controller=new AbortController();
    request<ArtFrame>(url+'/art/plan'+artPartitionQuery(partition),controller.signal,
      {preview:true,sourceDigest,revision,groupId:group.groupId,shotId,styleId})
      .then(data=>{if(!controller.signal.aborted)setCompiled(data);})
      .catch(error=>{if(!controller.signal.aborted)setIssue(artError(error));});
    return ()=>controller.abort();
  },[group,shotId,styleId,url,partition,sourceDigest,revision,art.saveNeeded]);
  // A single image shared across several shots must never be rebound by the
  // batch operation. Adopt the newest local receipt for each rendered shot.
  const ownership=new Map<string,string|null>();
  for(const shot of workspace.projection?.shots??[])for(const {recordId,use} of shot.art){
    if(use!=='art')continue;
    ownership.set(recordId,ownership.has(recordId)&&ownership.get(recordId)!==shot.shotId?null:shot.shotId);
  }
  const newest=art.images.slice().reverse();
  const latest=shots.flatMap(shot=>{
    const selected=newest.find(({row})=>ownership.get(row.id)===shot.shotId&&!row.candidate&&row.bindingVersion!==-1);
    const range=selected&&pictureTargets(selected.row,art.editor!.ordered,[shot])[0];
    return selected&&range?.bound?[{shotId:shot.shotId,recordId:selected.row.id,spans:range.spans}]:[];
  });
  const [progress,report]=useState('');
  async function adoptGroup(){
    let done=0;
    for(const item of latest){
      if(!await workspace.adopt({action:'art',groupId:group.groupId,...item,preferred:true}))break;
      done++;
    }
    report('已同步 '+done+' / '+latest.length+' 镜，保留其他镜头。');
  }
  return <section className="sc-visual-references" aria-label="按镜头组绘制">
    <strong>{current&&workspace.label(current.shotId)} · {group.title} · {style?.name??'请选择画风'}</strong>
    {style?.supportsCaption&&<MossControls defaults={style} planning disabled={blocked} value={art.mossSettings} change={art.setMossSettings}/>}
    <Pipeline style={style} value={art.mossSettings}/>
    {issue&&<small>{issue}</small>}
    {compiled&&<div>
      <small>本镜编译预览 · 未叠加画风、LoRA 和自由创作随机词</small>
      {Object.entries({MOSS:compiled.moss,Krea2:compiled.positive,Anima:compiled.anima}).map(([name,text])=>text&&
        <details key={name}><summary>{name}{name==='Krea2'&&style?.supportsCaption&&art.mossSettings.mossRoute!=='B'?'（备用）':''} · {text.slice(0,60)}{text.length>60?'…':''}</summary><pre>{text}</pre></details>)}
    </div>}
    {current?.delta.videoPrompt&&<details>
      <summary>查看本镜同步的配图说明</summary>
      <p>{current.delta.videoPrompt}</p>
    </details>}
    <small>使用已保存的包裹与逐镜细化直接绘制，不重新规划。整组采用每镜最新的单镜成图，跳过多镜共享图。</small>
    <div className="sc-row">
      {current&&<button className="sc-primary" disabled={blocked||!style}
        onClick={()=>art.renderShots(group,[current],!!workspace.activeShot?.preferredArtId)}>
        {workspace.activeShot?.preferredArtId?'换种子再绘本镜':'绘制本镜'}</button>}
      {current&&workspace.activeShot?.preferredArtId&&art.sceneLock.sharedSeed!==undefined&&
        <button disabled={blocked||!style} onClick={()=>art.renderShots(group,[current])}>沿用共享种子绘制新稿</button>}
      <button disabled={blocked||!pending.length} onClick={()=>art.renderShots(group,pending)}>绘制组内未出图 · {pending.length}</button>
      <button disabled={art.locked||art.saveNeeded||!latest.length} onClick={()=>void adoptGroup()}>整组采用 · {latest.length}</button>
    </div>
    {progress&&<small role="status">{progress}</small>}
  </section>;
}

type CoverageEdit={base:ArtRecord;ids:string[]};
function ArtCard({art,clips,seek,allowed,navigate,image,target,draft,adjust}:Props&{
  image:ActImage;draft?:CoverageEdit;adjust:(draft?:CoverageEdit)=>void;
}){
  const {editor,bind,source,locked,workspace}=art;
  const {ordered,preview,replace,selection}=editor!;
  const {row,number}=image;
  const coverage=resolveSelection(ordered,row.beatIds??[]);
  const {beatIds,beats,startMs,coveredMs}=coverage;
  const card=useRef<HTMLElement>(null);
  const slot=row.sequence;
  const incomplete=slot&&new Set(art.images.filter(({row:item})=>item.sequence?.sequenceId===slot.sequenceId&&
    (!item.candidate||item.id===row.id))
    .map(({row})=>row.sequence!.slotIndex)).size<slot.slotCount;
  const linked=clips.filter(c=>(!slot||c.clip.startMs<slot.endMs&&c.clip.startMs+c.clip.durationMs>slot.startMs)&&(!row.clipKey||row.clipKey===c.key)&&beats.some(b=>intersectsBeat(c.clip,b)));
  const shotCount=linked.reduce((count,c)=>count+(c.clip.shots?.filter(s=>beats.some(b=>intersectsBeat(s,b))).length??1),0);
  const slots=workspace?.projection&&pictureTargets(row,ordered,workspace.projection.shots);
  const assignments=workspace?.projection?.shots.flatMap(shot=>shot.art.flatMap(item=>
    item.use!=='art'&&item.recordId===row.id?[{shot,role:item.use,atMs:item.ranges[0]?.startMs}]:[]));
  const first=slots?.find(({shot})=>shot.shotId===workspace?.activeShotId)??slots?.[0];
  const atMs=first?absoluteSpans(ordered,first.spans)[0]?.startMs:row.sequence?.startMs??startMs;
  const relevantCut=first?.shot.cuts.find(c=>c.cutId===workspace?.activeCutId)??first?.shot.cuts.find(c=>c.source);
  const retired=!first&&!!row.clipKey&&!clips.some(c=>c.key===row.clipKey);
  const targetPosition={groupId:first?.shot.groupId,shotId:first?.shot.shotId,cutId:relevantCut?.cutId,recordId:row.id,atMs};
  const url=sessionArtUrl(source.sessionId);
  const conflict=draft&&draft.base.bindingVersion!==row.bindingVersion;
  useEffect(()=>{
    if(target?.id!==row.id||!card.current)return;
    const panel=card.current.closest('.sc-inspector');
    card.current.focus({preventScroll:true});
    if(panel)panel.scrollTop+=card.current.getBoundingClientRect().top-panel.getBoundingClientRect().top-12;
  },[target,row.id]);
  return <article className="sc-picture" ref={card} tabIndex={-1}
    onPointerEnter={()=>preview(beatIds)} onPointerLeave={()=>preview([])}
    onFocus={()=>preview(beatIds)} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))preview([]);}}>
    <h3>图 {number} · {row.title||row.styleName}{row.candidate&&!row.preferred&&' · 修订候选'}</h3>
    {allowed&&!!assignments?.length&&<div className="sc-row">{assignments.map(({shot,role,atMs})=>
      <button key={shot.shotId+role+atMs} disabled={locked}
        onClick={()=>workspace?.go({groupId:shot.groupId,shotId:shot.shotId,recordId:row.id,atMs,role},'video')}>
        {workspace!.label(shot.shotId)} · {timecode(atMs??0)} · {roles[role]} ↗
      </button>)}</div>}
    {slots?.length?<div className="sc-row">{slots.map(({shot,spans,bound})=>
      <button key={shot.shotId} disabled={locked} aria-pressed={workspace?.activeShotId===shot.shotId}
        onClick={()=>workspace?.go({groupId:shot.groupId,shotId:shot.shotId,recordId:row.id,atMs:absoluteSpans(ordered,spans)[0]?.startMs})}>
        {workspace!.label(shot.shotId)} · {absoluteSpans(ordered,spans).map(r=>timecode(r.startMs)+'–'+timecode(r.endMs)).join('、')}
        {!bound?' · 候选':shot.preferredArtId===row.id?' · 首选':''}
      </button>)}</div>:row.sequence?<small>{sequenceLabel(row.sequence)} · {selectionLabel(ordered,coverage)}</small>:
      <small>{selectionLabel(ordered,coverage)} · {artIntervals(ordered,beatIds).map(r=>timecode(r.startMs)+'–'+timecode(r.endMs)).join('、')} · 覆盖 {beats.length} 段 · {seconds(coveredMs)} 秒</small>}
    <small>{row.preferred&&<strong>优先配图 · </strong>}{row.frameRole&&(row.frameRole==='first'?'首帧候选 · ':'尾帧候选 · ')}
      {retired?'原镜头已变更 · 需核对':'关联 '+(slots?.filter(s=>s.bound).length??shotCount)+' 个镜头'} · {beats.filter(b=>b.kind==='dialogue').length} 句对白</small>
    <SavedImage url={url} partition={source.partition} row={row} eager={false}/>
    <PictureTools art={art} row={row}/>
    <div className="sc-row">
      {source.partition&&<VisionFeedback key={source.sessionId+source.partition+row.id} row={row} sessionId={source.sessionId} partition={source.partition}/>}
      <DeleteArtButton row={row} sessionId={source.sessionId} partition={source.partition} locked={locked}/>
      <button disabled={locked||!beats.length} onClick={()=>first?workspace?.go(targetPosition):seek({beatIds,atMs:atMs??startMs})}>定位原文</button>
      <button disabled={locked||!beats.length} onClick={()=>replace(beatIds)}>选中覆盖段落</button>
      {row.sequence&&<button disabled={incomplete||locked||!beats.length||row.bindingVersion===-1}
        title="其他镜保留已采用版本，未采用的镜头使用原图。视频手选帧保持不变。"
        onClick={()=>bind(row,beatIds,true,undefined,true)}>{incomplete?'序列缺镜，可单独采用':'整组采用本序列'}</button>}
      <button disabled={locked} onClick={()=>adjust({base:{...row},ids:beatIds})}>调整覆盖</button>
      {(slots||!row.frameRole&&row.origin!=='single')&&<button disabled={locked||!beats.length||retired&&!row.preferred||row.bindingVersion===-1||slots?.length===0} onClick={()=>bind(row,beatIds,!row.preferred)}>{row.preferred?'取消优先':row.candidate?'采用此版':'设为优先配图'}</button>}
    </div>
    {draft&&workspace?.projection&&slots?<ShotCoverage art={art} workspace={workspace} draft={draft} slots={slots} conflict={!!conflict} close={()=>adjust(undefined)}/>:
    draft&&<fieldset className="sc-coverage" disabled={locked}>
      <legend>重划图 {number} 覆盖 · {selectionLabel(ordered,resolveSelection(ordered,draft.ids))}</legend>
      <button onClick={()=>adjust({...draft,ids:selection.beatIds})}>使用当前选区 · {editor!.label}</button>
      <div>{ordered.map((b,i)=><label key={b.id}><input type="checkbox" checked={draft.ids.includes(b.id)}
        onChange={e=>adjust({...draft,ids:e.target.checked?[...draft.ids,b.id]:draft.ids.filter(id=>id!==b.id)})}/>
        {i+1}　{b.text.slice(0,42)}</label>)}</div>
      {conflict&&<small role="alert">覆盖已被修改。请重新点击「调整覆盖」核对最新版本。</small>}
      <button disabled={!draft.ids.length||conflict} onClick={()=>bind(draft.base,resolveSelection(ordered,draft.ids).beatIds,undefined,()=>adjust(undefined),false,!!(draft.base.sequence||draft.base.candidate))}>保存覆盖</button>
      <button onClick={()=>adjust(undefined)}>取消调整</button>
    </fieldset>}
    {row.warnings?.length ? <small>{row.warnings.join(' ')}</small> : null}
    <ArtActions sessionId={source.sessionId} url={url} messageId={row.messageId} partition={source.partition} row={row} drawLabel="重绘此图"/>
    <div className="sc-row">
      <button disabled={locked||!beats.length} onClick={()=>first?workspace?.go(targetPosition,'h3'):navigate('script',beatIds)}>编写分镜</button>
      {allowed&&<>
        <button disabled={locked||!beats.length} onClick={()=>navigate('voice',beatIds,retired?undefined:row.clipKey,row.id)}>声音演绎</button>
        {workspace?.projection&&<UseInVideo workspace={workspace} row={row} disabled={locked} defaults={first?.shot}/>}
      </>}
    </div>
  </article>;
}

const roles={first:'首帧',last:'尾帧',still:'静帧'};
type VideoRole=keyof typeof roles;

function UseInVideo({workspace,row,disabled,defaults}:{
  workspace:ShotWorkspace;row:ArtRecord;disabled:boolean;defaults?:ShotProjection
}){
  const [target,choose]=useState('');
  const windows=workspace.projection!.shots.flatMap(shot=>shot.cuts.flatMap(cut=>cut.source?
    [{shot,cut,id:JSON.stringify([shot.shotId,cut.cutId])}]:[]));
  const fallback=defaults??workspace.activeShot;
  const selected=windows.find(w=>w.id===target)??windows.find(w=>w.cut.cutId===workspace.activeCutId&&w.shot===fallback)
    ??windows.find(w=>w.shot===fallback);
  async function send(role:VideoRole){
    if(!selected)return;
    const {shot:{groupId,shotId},cut:{cutId,ranges}}=selected;
    const result=await workspace.sync({action:'frame',role,groupId,shotId,cutId,recordId:row.id});
    if(result)workspace.go({groupId,shotId,cutId,recordId:row.id,atMs:ranges[0]?.startMs,role},'video');
  }
  return <details className="sc-use-video">
    <summary>用于视频</summary>
    <div className="sc-row">
      {windows.length>0&&<select aria-label="目标视频镜头" value={selected?.id??''} disabled={disabled} onChange={e=>choose(e.target.value)}>
        <option value="" disabled>选择已定稿镜头</option>
        {windows.map(({id,cut,shot})=><option key={id} value={id}>
          {workspace.label(shot.shotId)} · {timecode(cut.ranges[0]!.startMs)}–{timecode(cut.ranges.at(-1)!.endMs)}
        </option>)}
      </select>}
      {selected?(Object.keys(roles) as VideoRole[]).map(role=><button key={role} disabled={disabled} onClick={()=>void send(role)}>
        用作{roles[role]} ↗</button>):<small>先选用目标镜头的分镜定稿，再指定视频帧。</small>}
    </div>
  </details>;
}

function ShotCoverage({art,workspace,draft,slots,conflict,close}:{
  art:ActArt;workspace:ShotWorkspace;draft:CoverageEdit;slots:ReturnType<typeof pictureTargets>;conflict:boolean;close:()=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const {ordered,selection}=art.editor!;
  const {base}=draft;
  const all=workspace.projection!.shots;
  const [ids,pickBeats]=useState(draft.ids);
  const [picked,setPicked]=useState(slots.map(s=>s.shot.shotId));
  const [use,setUse]=useState<'art'|'preferred'|VideoRole>(base.preferred?'preferred':'art');
  const [error,warn]=useState('');
  const [edited,mark]=useState(false);
  useEffect(()=>{dialog.current?.showModal();},[]);
  const eligible=all.filter(s=>s.spans.some(p=>ids.includes(p.beatId)));
  const targets=eligible.filter(s=>picked.includes(s.shotId)).map(({groupId,shotId,spans})=>({
    groupId,shotId,spans:(!edited&&slots.find(s=>s.shot.shotId===shotId)?.spans)||spans.filter(p=>ids.includes(p.beatId))
  }));
  function chooseBeats(next:string[],reset=false){
    mark(true);
    pickBeats(next);
    setPicked(all.filter(s=>s.spans.some(p=>next.includes(p.beatId)&&(reset||!ids.includes(p.beatId)||picked.includes(s.shotId)))).map(s=>s.shotId));
  }
  const role=use==='art'||use==='preferred'?undefined:use;
  const noCut=!!role&&targets.some(t=>!all.find(s=>s.shotId===t.shotId)?.cuts.some(c=>c.source&&
    c.ranges.some(r=>intersectSpans(t.spans,spansForWindow(ordered,r)).length)));
  async function save(detach=false){
    warn('');
    const result=await workspace.adopt({action:'bind',recordId:base.id,targets:detach?[]:targets,
      preferred:use==='preferred'||!!role&&!!base.preferred,role:detach?undefined:role});
    if(!result){warn('覆盖尚未更新，请核对所选镜头和当前分镜定稿。');return;}
    close();
    const first=targets[0];
    if(!detach&&first){
      const atMs=absoluteSpans(ordered,first.spans)[0]?.startMs;
      workspace.go({groupId:first.groupId,shotId:first.shotId,recordId:base.id,atMs,role},role&&!noCut?'video':undefined);
    }
  }
  return <dialog className="sc-coverage-dialog" ref={dialog} aria-label="调整配图覆盖" onCancel={e=>{e.preventDefault();close();}}>
    <div className="sc-row"><strong>调整覆盖 · {base.title||base.styleName}</strong><button onClick={close}>关闭</button></div>
    <fieldset className="sc-coverage" disabled={art.locked}>
      <legend>对应段落</legend>
      <button onClick={()=>chooseBeats(selection.beatIds,true)}>使用当前选区 · {art.editor!.label}</button>
      <div>{ordered.map((b,i)=><label key={b.id}><input type="checkbox" checked={ids.includes(b.id)}
        onChange={e=>chooseBeats(e.target.checked?[...ids,b.id]:ids.filter(id=>id!==b.id))}/>{i+1}　{b.text.slice(0,55)}</label>)}</div>
    </fieldset>
    <fieldset className="sc-coverage" disabled={art.locked}>
      <legend>目标子镜 · {targets.length} 镜</legend>
      <div>{eligible.map(s=><label key={s.shotId}><input type="checkbox" checked={picked.includes(s.shotId)}
        onChange={e=>{mark(true);setPicked(e.target.checked?[...picked,s.shotId]:picked.filter(id=>id!==s.shotId));}}/>
        {workspace.label(s.shotId)} · {absoluteSpans(ordered,targets.find(t=>t.shotId===s.shotId)?.spans??
          s.spans.filter(p=>ids.includes(p.beatId))).map(r=>timecode(r.startMs)+'–'+timecode(r.endMs)).join('、')}
      </label>)}</div>
    </fieldset>
    <label>用途<select value={use} disabled={art.locked} onChange={e=>setUse(e.target.value as typeof use)}>
      <option value="art">普通配图</option><option value="preferred">优先配图</option>
      {(Object.keys(roles) as VideoRole[]).map(role=><option key={role} value={role}>视频{roles[role]}</option>)}
    </select></label>
    {role&&<small>同时更新所选子镜的配图关联，并写入对应执行窗口的{roles[role]}。</small>}
    {noCut&&<small>尚未定稿的镜头会保留用途，选用分镜定稿后同步视频槽位。</small>}
    {conflict&&<small role="alert">覆盖已被修改。请重新点击「调整覆盖」核对最新版本。</small>}
    {error&&<small role="alert">{error}</small>}
    <div className="sc-row">
      <button className="sc-primary" disabled={art.locked||!targets.length||conflict} onClick={()=>void save()}>保存覆盖</button>
      <button disabled={art.locked||conflict} onClick={()=>void save(true)}>解除配图关联</button>
      <button onClick={close}>取消调整</button>
    </div>
  </dialog>;
}

function PictureTools({art,row,frame,image}:{art:ActArt;row?:ArtRecord;frame?:ActArt['remaining'][number];image?:NonNullable<ReturnType<ActArt['results']['get']>>}){
  const seed=image?.seed??row?.stages?.at(-1)?.seed??row?.base?.seed;
  return <div className="sc-row">
    {row?.prompts?.positive&&!art.single&&<button disabled={art.locked} onClick={()=>art.reuseConfirmed([row])}>沿用此镜提示词</button>}
    <button disabled={art.locked} aria-pressed={art.sceneLock.lastHandoff?.recordId===(image?.recordId??row?.id)}
      onClick={()=>art.applyPicture('handoff',row,frame,image)}>设为下组上一棒</button>
    <button disabled={art.locked} title="从本图保存的场景与提示词回填，可继续编辑"
      onClick={()=>art.applyPicture('lock',row,frame,image)}>用本图锁定片场</button>
    {seed!==undefined&&<button disabled={art.locked} onClick={()=>art.editScene({sharedSeed:seed})}>本组用种子 {seed}</button>}
  </div>;
}

function ScenePanel({art}:{art:ActArt}){
  const {sceneLock:scene,editScene,sceneOpen,openScene,locked,plan,memos}=art;
  const {lastHandoff:last,memoIds,sharedSeed}=scene;
  return <section className="sc-scene" aria-label="本场片场锁（跨组有效）">
    <div className="sc-row">
      <strong>本场片场锁（跨组有效）</strong>
      <button disabled={locked} aria-pressed={scene.locked} onClick={()=>{
        if(!scene.locked)art.setAtmosphere({environment:'',lighting:'',avoid:''});
        editScene({locked:!scene.locked});
      }}>
        {scene.locked?'已锁定 · 解锁':'未锁定 · 锁定'}</button>
      <button aria-expanded={sceneOpen} onClick={()=>openScene(!sceneOpen)}>{sceneOpen?'收起资产':'编辑资产'}</button>
    </div>
    {!sceneOpen&&scene.roomShell&&<small className="sc-room-summary" title={scene.roomShell}>{scene.roomShell}</small>}
    {art.sceneError&&<div role="alert">{art.sceneError} <button onClick={art.retryScene}>重试</button></div>}
    <div className="sc-row">
      <button disabled={locked||art.invalid} onClick={art.distill}>AI 提炼本场资产</button>
      <small>{last?'上一棒 · '+(last.title||last.summary.slice(0,30))+(last.seed!==undefined?' · '+last.seed:''):
        art.sceneStored?'自动接力 · 暂无上一棒':'出图后自动接力'}</small>
      {last&&<button disabled={locked} onClick={()=>editScene({lastHandoff:undefined})}>清空上一棒</button>}
    </div>
    {sceneOpen&&<>
      <div className="sc-scene-grid">
        {(['roomShell','anchorProps','lightRig','avoidDrift'] as const).map((key,i)=>{
          const label=['房间与窗位','核心道具','主辅光线','反漂移排除'][i];
          return <label key={key}>{label}<textarea rows={3} aria-label={label} disabled={locked} value={scene[key]}
            onChange={e=>editScene({[key]:e.target.value},true)} onBlur={()=>void art.flush()}/></label>;
        })}
      </div>
      {last&&<small>{last.summary}</small>}
      <div className="sc-row"><small>自动保存 · 锁定后用于下次规划</small>
        <button disabled={locked} onClick={art.resetScene}>重置片场与接力</button>
      </div>
    </>}
    {!plan&&<>
      <div className="sc-scene-grid">
        <label>运镜节奏<select aria-label="运镜节奏" disabled={locked} value={scene.cameraCurve??'auto'}
          onChange={e=>editScene({cameraCurve:e.target.value as typeof scene.cameraCurve})}>
          <option value="auto">自动</option><option value="dolly-in">缓慢推近</option><option value="rack-focus">移焦揭示</option>
          <option value="pan">平摇</option><option value="pull-out">拉远</option><option value="hold">固定机位</option>
        </select></label>
        <label>氛围走向<select aria-label="氛围走向" disabled={locked} value={scene.moodCurve??'auto'}
          onChange={e=>editScene({moodCurve:e.target.value as typeof scene.moodCurve})}>
          <option value="auto">自动</option><option value="cold-suspense">全冷悬念</option>
          <option value="cold-to-warm">冷暗渐入局部暖光</option><option value="chiaroscuro">高反差剪影</option>
        </select></label>
      </div>
      {!!memos.length&&<div className="sc-row sc-memo-picks" role="group" aria-label="视觉记忆点">
        <small>视觉记忆点 · {memoIds===undefined?'自动':memos.filter(m=>memoIds.includes(m.id)).length+' 项'}</small>
        {memos.map(m=>{
          const checked=memoIds?.includes(m.id)??m.active;
          return <button key={m.id} disabled={locked} title={m.content} aria-pressed={checked} onClick={()=>{
            const selected=memoIds??memos.filter(item=>item.active).map(item=>item.id);
            editScene({memoIds:checked?selected.filter(id=>id!==m.id):[...selected,m.id]});
          }}>{checked?'✓ ':''}{m.sceneLabel||m.content.slice(0,18)}</button>;
        })}
        {memoIds&&<button disabled={locked} onClick={()=>editScene({memoIds:undefined})}>恢复自动</button>}
      </div>}
    </>}
    <div className="sc-row">
      <label>同组共享种子<input type="number" aria-label="同组共享种子" min={0} max={4294967295} placeholder="沿用各镜种子"
        value={sharedSeed??''} disabled={locked} onChange={e=>{
          const seed=Number(e.target.value);
          if(Number.isInteger(seed)&&seed>=0&&seed<=4294967295)editScene({sharedSeed:e.target.value===''?undefined:seed},true);
        }} onBlur={()=>void art.flush()}/></label>
      {last?.seed!==undefined&&<button disabled={locked} onClick={()=>editScene({sharedSeed:last.seed})}>用上一棒种子</button>}
      {sharedSeed!==undefined&&<button disabled={locked} onClick={()=>editScene({sharedSeed:undefined})}>取消共享</button>}
    </div>
  </section>;
}

function OutlineEditor({art,disabled}:{art:ActArt;disabled:boolean}){
  const {outline,locked,setOutline}=art;
  if(!outline)return <button disabled={disabled} onClick={()=>art.prepare('outline')}>先列中文运行单（可调节奏）</button>;
  function move(i:number,to:number){
    const next=[...outline!];
    next.splice(to,0,...next.splice(i,1));
    setOutline(next.map((shot,index)=>({...shot,index:index+1})));
  }
  return <section className="sc-outline" aria-label="中文分镜运行单">
    <div className="sc-row"><strong>中文分镜运行单 · {outline.length} 镜</strong>
      <button disabled={locked} onClick={()=>setOutline(undefined)}>清空运行单</button>
      <button disabled={disabled} onClick={()=>art.prepare('outline')}>重新排镜</button>
    </div>
    {outline.map((shot,i)=><section key={i}>
      <div className="sc-row"><strong>第 {i+1} 镜</strong>
        {art.mode==='beats'&&art.distribution==='sequence'&&<>
          <button disabled={locked||!i} onClick={()=>move(i,i-1)}>上移</button>
          <button disabled={locked||i===outline.length-1} onClick={()=>move(i,i+1)}>下移</button>
        </>}
      </div>
      <div className="sc-scene-grid">{(['title','cameraMove','framing','focusTarget','lightNote','characterNote'] as const).map((key,j)=>{
        const label=['镜名','运镜','景别','焦点','光线','人物'][j];
        return <label key={key}>{label}<input aria-label={'第'+(i+1)+'镜'+label} disabled={locked} value={shot[key]??''}
          onChange={e=>setOutline(outline.map((s,n)=>n===i?{...s,[key]:e.target.value}:s))}/></label>;
      })}</div>
    </section>)}
    <button className="sc-primary" disabled={disabled} onClick={()=>art.prepare('expand')}>按运行单生成英文提示词</button>
  </section>;
}

export function ArtControls({art,round,simple,seek}:View&{art:ActArt}){
  const {single,shots,editor,library,styleId,pick,style,mode,change,distribution,distribute,offset,page,total,
    instruction,write,plan,preview,results,phase,current,error,locked,remaining,cancel,refresh,prepare,render,clear,stale,
    directions,directionId,chooseDirection,needsChoice,saveNeeded,invalid}=art;
  const needsTags=style?.pipeline==='moss'||style?.stages?.includes('anima');
  const cannotPlan=!!(invalid||locked||!style||!total||needsChoice||art.missingContext||mode!=='beats'&&!shots);
  const drafts=plan?.frames.filter(f=>!results.get(f.id))??[];
  const denoise=drafts[0]?.denoise??style?.denoise;
  const [batchRefKey,setBatchRefKey]=useState('');
  const [batchNote,setBatchNote]=useState('');
  const [draftBeatEditId,setDraftBeatEditId]=useState<string>();
  const actImageLabels=new Map(art.images.map(item=>[item.row.id,'图 '+item.number+' · '+(item.row.title||item.row.styleName)]));
  const recordRefs:RevisionReference[]=art.anchors.map(r=>({
    key:'rec:'+r.id,recordId:r.id,
    label:actImageLabels.get(r.id)??('第'+r.round+'轮 · '+(r.title||r.styleName)),
    prompts:r.prompts?{title:r.title,positive:r.prompts.positive,negative:r.prompts.negative,anima:r.prompts.anima,...r.prompts.layout}:undefined,
  }));
  const frameRefs:RevisionReference[]=(plan?.frames??[]).map((f,i)=>({
    key:'frame:'+f.id,
    label:'第 '+(i+1)+' 镜 · '+f.title+(results.get(f.id)?'（已出图）':''),
    prompts:{title:f.title,positive:f.positive,negative:f.negative,anima:f.anima,moss:f.moss,boxes:f.boxes},
  }));
  const allBatchRefs=[...frameRefs,...recordRefs];
  const chosenBatchRef=allBatchRefs.find(r=>r.key===batchRefKey)??allBatchRefs[0];
  const errors=new Map<string,string>();
  const casting=<>
    <div className="sc-row" role="group" aria-label="本批出场人物">
      <strong>本批出场人物</strong>
      {art.characters.map(c=>{
        const ids=art.castIds??[],selected=ids.includes(c.id);
        return <button type="button" key={c.id} disabled={locked} aria-pressed={selected}
          onClick={()=>art.setCast(selected?ids.filter(id=>id!==c.id):[...ids,c.id])}>{selected?'✓ ':''}{c.name}</button>;
      })}
      <button type="button" disabled={locked} aria-pressed={art.castIds?.length===0} onClick={()=>art.setCast([])}>无人纯景</button>
      <button type="button" disabled={locked} onClick={()=>art.setCast(undefined)}>恢复推荐</button>
    </div>
    <label>取景景别<select aria-label="取景景别" disabled={locked} value={art.shotScale} onChange={e=>art.setShotScale(e.target.value as typeof art.shotScale)}>
      <option value="auto">自动识别</option><option value="distant">远景·远端人物</option>
      <option value="medium">中景·常规互动</option><option value="close">近景·面部特写</option>
    </select></label>
  </>;
  for(const frame of plan?.frames??[]){
    if(results.get(frame.id))continue;
    if(!frame.positive.trim())errors.set(frame.id,'请填写正向画面描述。');
    else if(needsTags){
      const issue=validateAnima(frame.anima??'',frame.positive)[0];
      if(issue)errors.set(frame.id,issue.message);
    }
  }
  const directionField=!!directions.length&&<label>已回填的导演调度
    <select disabled={locked} value={directionId??'choose'} onChange={e=>chooseDirection(e.target.value)}>
      {needsChoice&&<option disabled value="choose">请选择一份调度</option>}
      <option value="">不带入调度</option>
      {directions.map(r=><option key={r.id} value={r.id}>{r.selection.slice(0,20)} · {r.id.slice(-5)}</option>)}
    </select>
  </label>;
  return <>
    <ArtService locked={phase==='rendering'}/>
    <CharacterFeaturePanel key={JSON.stringify([art.source.sessionId,art.source.partition,art.source.messageId])} {...art.source} disabled={locked}/>
    {phase && <div className="sc-row" role="status">
      <span>{phase==='outline'?'正在编排中文分镜…':phase==='syncing'?'正在同步已确认的特征…':phase==='library'?'正在读取本地画风库…':phase==='binding'?'正在保存配图覆盖…':phase==='planning'?'AI 正在提取画面与编写提示词…':phase==='revising'?'AI 正在按参考镜顺改第 '+((plan?.frames.findIndex(f=>f.id===current) ?? 0)+1)+' 镜…':
        art.workspace?.projection?.shots.some(s=>s.shotId===current)?'ComfyUI 正在绘制 '+art.workspace.label(current)+'…':
        'ComfyUI 正在生成第 '+((plan?.frames.findIndex(f=>f.id===current) ?? 0)+1)+' 张图…'}</span>
      {phase!=='binding'&&<button onClick={cancel}>{phase==='rendering'?'停止出图':'取消'}</button>}
    </div>}
    {error && <p className="sc-invalid" role="alert">{error}</p>}
    {!single&&<ScenePanel art={art}/>}
    {!plan ? <>
      {phase!=='library' && <div className="sc-row">
        <h3>本地画风库</h3>
        <button disabled={locked} onClick={refresh}>刷新画风</button>
      </div>}
      {library && (!library.enabled || !library.styles.length ? <div>
        <p>{library.reason || (library.enabled?'画风库暂无可用画风。':'本机尚未启用 ComfyUI 接口。')}</p>
        <small>请按 art-library/README.md 配置画风卡和工作流，再刷新画风。</small>
      </div> : <>
        {library.reason && <small className="sc-invalid">{library.reason}</small>}
        <label>画风与工作流
          <select value={styleId} disabled={locked} onChange={e=>pick(e.target.value)}>
            {library.styles.map(s=><option key={s.id} value={s.id}>{pipelineLabel(s)} · {s.name} · {s.supportsCaption?'A / B':s.pipeline==='moss'?'三阶段':s.workflow}{s.rating && ' · '+s.rating.toUpperCase()}</option>)}
          </select>
        </label>
        {style?.supportsCaption&&<MossControls defaults={style} planning disabled={locked} value={art.mossSettings} change={art.setMossSettings}/>}
        <CanvasSelect value={art.aspectPreset} disabled={locked} change={art.changeAspect}/>
        <label>写作精度<select aria-label="写作精度" value={art.precision} disabled={locked}
          onChange={e=>art.setPrecision(e.target.value as typeof art.precision)}>
          <option value="fine">精细导演 · {artWritingTargets.fine.words.join('–')} 词</option>
          <option value="quick">快速创作 · {artWritingTargets.quick.words.join('–')} 词</option>
        </select></label>
        {art.aspectPreset==='recipe'&&style?.canvas&&<small>配方尺寸 {style.canvas.width}×{style.canvas.height}</small>}
        <Pipeline style={style} value={art.mossSettings}/>
        {single?<small>按当前视频提示词草稿规划本镜{roles[single.role]}，生成后可预览并手动选用。</small>:<>
          <div className="sc-row" role="group" aria-label="配图模式">
            <button disabled={locked} aria-pressed={mode==='beats'} onClick={()=>change('beats')}>按选段配图</button>
            <button disabled={locked||!shots} aria-pressed={mode==='board'} onClick={()=>change('board')}>按定稿分镜</button>
            <button disabled={locked||!shots} aria-pressed={mode==='best'} onClick={()=>change('best')}>本幕精选</button>
          </div>
          {!shots&&<small>尚无 H3 定稿，可直接按选段配图。</small>}
          {mode==='beats'?<>
            <div className="sc-row" role="group" aria-label="出图方式">
              <button disabled={locked} aria-pressed={distribution==='perGroup'} onClick={()=>distribute('perGroup')}>每组选一张</button>
              <button disabled={locked} aria-pressed={distribution==='perBeat'} onClick={()=>distribute('perBeat')}>每段一张</button>
              <button disabled={locked} aria-pressed={distribution==='sequence'} onClick={()=>distribute('sequence')}>连续拆镜（2–6 镜）</button>
              {distribution==='sequence'?<>
                <label>目标镜数<select aria-label="目标镜数" disabled={locked} value={art.sequenceCount??''} onChange={e=>art.setSequenceCount(Number(e.target.value)||undefined)}>
                  <option value="">导演按节奏决定</option>
                  {[2,3,4,5,6].map(n=><option value={n} key={n}>{n} 镜</option>)}
                </select></label>
                <small>{total?'共享外观、道具与主光，逐镜推进。':'请在同一场景连续选择段落。'}</small>
              </>:<small>预计 {total} 张</small>}
            </div>
            <label>选段上下文<select aria-label="选段上下文" value={art.contextPolicy} disabled={locked}
              onChange={e=>art.setContext(e.target.value as typeof art.contextPolicy)}>
              <option value="same-scene">同场前后文（推荐）</option>
              <option value="strict">严格限定选段</option>
              <option value="explicit">手动补充上下文</option>
            </select></label>
            {art.contextPolicy==='same-scene'&&<small>模型还会参考同场前后文中的陈设、光线与人物位置。</small>}
            {art.contextPolicy==='explicit'&&<label>补充同场信息<textarea disabled={locked} value={art.explicitContext}
              maxLength={1200} placeholder="例如，昏黄台灯在节拍器后方" onChange={e=>art.setExplicit(e.target.value)}/></label>}
            {directionField}
          </>:<small>{mode==='best'?'从 '+shots+' 镜中精选 1 帧':'每镜 1 张，共 '+shots+' 镜'}</small>}
          {total>groupSize&&<label>共 {Math.ceil(total/groupSize)} 批，本次规划范围
            <select aria-label="本次规划范围" disabled={locked} value={offset} onChange={e=>page(Number(e.target.value))}>
              {Array.from({length:Math.ceil(total/groupSize)},(_,i)=>i*groupSize).map(start=>
                <option key={start} value={start}>第 {start+1}–{Math.min(total,start+groupSize)} {mode==='board'?'镜':distribution==='perBeat'?'段':'组'}</option>)}
            </select>
          </label>}
        </>}
        <label>画面要求（可选，{instruction.length}/{promptLimits.instruction}）
          <textarea rows={2} disabled={locked} maxLength={promptLimits.instruction} value={instruction} placeholder="如，突出窗边的逆光和人物神情"
            onChange={e=>write(e.target.value)}/>
        </label>
        <small>当前模型会收到{mode==='beats'?'场景标题、所选段落、相关调度、分镜与出场角色的公开外观':'镜头描述及可用的场景和角色外观'}、画风与画面要求。若开启双采看图纠偏，还会收到一采缩略图。确认后才提交给本地 ComfyUI。</small>
        {casting}
        <details open={!art.sceneLock.locked||!!art.anchors.length||!!art.anchorRecordId} onToggle={e=>art.setBrowseAnchors(e.currentTarget.open)}>
          <summary>本场统一氛围与光影定调</summary>
          {!single&&<div className="sc-row">
            <label>参考已确认分镜（沿用提示词与氛围）
              <select aria-label="对齐已有氛围提示词" disabled={locked} value={art.anchorRecordId} onChange={e=>art.setAnchor(e.target.value)}>
                <option value="">不沿用</option>
                {art.anchors?.map(r=><option key={r.id} value={r.id}>{r.preferred?'★ ':''}{actImageLabels.get(r.id)??('第'+r.round+'轮 · '+r.title)} · {r.styleName}</option>)}
              </select>
            </label>
            {art.anchorMode!=='auto'&&<button type="button" disabled={locked} onClick={art.restoreAnchor}>恢复默认参考</button>}
            {art.anchorRecordId&&<button type="button" disabled={locked} onClick={()=>art.setAnchor('')}>不沿用</button>}
          </div>}
          {art.sceneLock.locked?<small>固定资产已锁定，可在上方编辑房间、道具与光位。</small>:<>
          <small>只沿用文字提示词，无需识图。可用英文调整本幕氛围。</small>
          {(['environment','lighting','avoid'] as const).map((key,i)=><label key={key}>
            {['环境空间','主辅光色调','反漂移排除'][i]}
            <textarea rows={2} maxLength={600} disabled={locked} value={art.atmosphere?.[key]??''}
              onChange={e=>art.setAtmosphere({...art.atmosphere,[key]:e.target.value})}/>
          </label>)}
          <button disabled={invalid||locked} onClick={art.distill}>AI 提炼本幕统一氛围</button>
          </>}
        </details>
        {!single&&<OutlineEditor art={art} disabled={cannotPlan}/>}
        {!single&&art.exactConfirmedHits.length>0&&<button type="button" className="sc-primary" disabled={locked||!!invalid||!style}
          onClick={()=>art.reuseConfirmed()}>直接沿用已确认镜头的提示词与氛围（{art.exactConfirmedHits.length} 张 · 不重抽 AI）</button>}
        <button className={(!single&&art.exactConfirmedHits.length>0)||art.outline?'':'sc-primary'} disabled={cannotPlan} onClick={()=>prepare()}>
          {!single&&art.exactConfirmedHits.length>0?'放弃旧词，重新 AI 规划 ':(saveNeeded?'保存本幕并规划':'AI 规划 ')}{mode==='beats'&&distribution==='sequence'&&!art.sequenceCount?'2–6':Math.min(groupSize,total-offset)} 张配图{art.outline?'（跳过运行单）':''}
        </button>
      </>)}
    </> : <>
      <div className="sc-row"><h3>{mode==='best'?'本幕精选':mode==='board'?'分镜图':'选段配图'} · {plan.frames.length} 张</h3>
        {art.canUndoReuse&&<button type="button" disabled={locked} onClick={art.undoReuse}>撤销沿用</button>}
        <button disabled={locked} onClick={clear}>清空并调整</button>
      </div>
      {style?.supportsCaption&&drafts.length>0&&<div className="sc-scene">
        <MossControls defaults={style} planning disabled={locked} value={art.mossSettings} change={art.setMossSettings}/>
        <button disabled={locked} onClick={()=>art.syncMoss(art.mossSettings)}>应用到全部待出图镜头</button>
        <small>同步路线、降噪、步数和预设。自由创作在重新规划时生效。</small>
      </div>}
      {plan.canvas&&<small>本批画幅 {plan.canvas.width}×{plan.canvas.height}{single&&' · 视频安全裁切区 '+single.ratio}</small>}
      {plan.range&&<strong>计划原范围 · {plan.range} · v{plan.revision}</strong>}
      {mode==='beats'&&directionField}
      {casting}
      <button disabled={invalid||locked||needsChoice||art.missingContext||!style||(mode==='beats'?!total:!shots)} onClick={()=>prepare()}>
        {saveNeeded?'保存本幕并':''}{mode==='beats'?'按当前选区重新规划':'重新 AI 规划'}
      </button>
      {mode!=='beats'&&!shots&&<small role="status">重新规划需要当前定稿镜头。同步生成会核对原镜头，失效后请重新选定。</small>}
      {plan.frames.some(f=>!results.get(f.id))&&<button disabled={locked} onClick={art.syncModules}>同步已确认角色特征到当前草稿</button>}
      {art.dirty&&<small role="status">提示词修改尚未生成，草稿保留在本幕。</small>}
      {art.selectionChanged?<div role="alert">选段已变化。直接生成沿用原段落，重新规划使用新选区。
        <button disabled={locked} onClick={()=>editor?.replace(JSON.parse(plan.selectionKey!))}>恢复原选段</button>
      </div>:stale&&<small role="status">{saveNeeded?'生成前将自动保存本幕。':''}将按当前剧本核对原段落，保留提示词直接绘制，无需重新规划。</small>}
      {plan.context&&<small>已带入 {plan.context.characters.join('、')||'0 位已知角色'} · 外观锁 {plan.context.locked.length} · 调度 {plan.context.directions} · 定稿镜头 {plan.context.shots}</small>}
      <small>{style?.name} · {style?.workflow}　计划有效 2 小时，修订或绘制成功后续期。成功后可从记录重绘。</small>
      {drafts.length>1&&denoise!==undefined&&<div className="sc-row sc-group-denoise">
        <label>整组统一降噪 · {drafts.some(f=>(f.denoise??style?.denoise)!==denoise)?'各镜不同':denoise.toFixed(2)}
          <input type="range" aria-label="整组统一降噪" min="0.18" max="0.36" step="0.01" value={denoise}
            disabled={locked} onChange={e=>art.syncDenoise(Number(e.target.value))}/>
        </label>
        <button disabled={locked} onClick={()=>art.syncDenoise(.20)}>统一为 0.20</button>
        {style?.denoise!==undefined&&<button disabled={locked} onClick={()=>art.syncDenoise(style.denoise!)}>配方 {style.denoise.toFixed(2)}</button>}
      </div>}
      {!single&&drafts.length>0&&allBatchRefs.length>0&&<div className="sc-scene">
        <div className="sc-row">
          <label>按参考镜批量顺改其余待出图
            <select aria-label="批量顺改参考镜" disabled={locked} value={chosenBatchRef?.key??''} onChange={e=>setBatchRefKey(e.target.value)}>
              {allBatchRefs.map(ref=><option key={ref.key} value={ref.key}>{ref.label}</option>)}
            </select>
          </label>
          <input aria-label="批量顺改要求" disabled={locked} value={batchNote} placeholder="可选：如改冷调、统一木纹与风衣，留空自动对齐"
            onChange={e=>setBatchNote(e.target.value)}/>
          <button type="button" disabled={locked||!chosenBatchRef||(drafts.length===1&&chosenBatchRef.key==='frame:'+drafts[0]!.id)}
            onClick={()=>{
              if(!chosenBatchRef)return;
              const isFrame=chosenBatchRef.key.startsWith('frame:');
              const frameId=isFrame?chosenBatchRef.key.slice(6):undefined;
              if(chosenBatchRef.prompts)art.propagateDrafts({frameId,recordId:chosenBatchRef.recordId,...chosenBatchRef.prompts},batchNote);
            }}>让其余待生成镜头跟随顺改</button>
        </div>
      </div>}
      {remaining.length>1 && <button className="sc-primary" disabled={locked||!!invalid||remaining.some(f=>errors.has(f.id))} onClick={()=>render(remaining)}>
        {stale?'依次生成（同步当前提示词）':'依次生成'} {remaining.length} 张
      </button>}
      {plan.frames.map((frame,index)=>{
        const image=results.get(frame.id);
        const consumed=art.isConsumed(frame.id);
        const problem=errors.get(frame.id);
        const edit=(field:'positive'|'negative'|'anima'|'moss',value:string)=>preview({...plan,
          frames:plan.frames.map(item=>item.id===frame.id?{...item,[field]:value,...(field==='positive'?splitPositive(item,value):{}),edits:{...item.edits,[field]:value}}:item)});
        const header=frame.assetHeader??'';
        const body=frame.shotBody??splitPositive(frame,frame.positive).shotBody;
        const ext=image?.dataUrl.split(';',1)[0]?.slice(11);
        const frameRefChoices=[...frameRefs.filter(r=>r.key!=='frame:'+frame.id),...recordRefs];
        const editingBeats=draftBeatEditId===frame.id;
        return <figure key={frame.id} onPointerEnter={()=>editor?.preview(frame.beatIds)} onPointerLeave={()=>editor?.preview([])}>
          {editor&&<div className="sc-row">
            <small>{selectionLabel(editor.ordered,resolveSelection(editor.ordered,frame.beatIds))}</small>
            {!single&&!image&&<button type="button" disabled={locked} onClick={()=>setDraftBeatEditId(editingBeats?undefined:frame.id)}>
              {editingBeats?'收起段落':'调整段落'}</button>}
          </div>}
          {!single&&!image&&editingBeats&&editor&&<fieldset className="sc-coverage" disabled={locked}>
            <legend>第 {index+1} 镜代表段落</legend>
            <button type="button" onClick={()=>art.rebindDraft(frame.id,editor.selection.beatIds)}>使用当前选区 · {editor.label}</button>
            <div>{editor.ordered.map((b,i)=>{
              const checked=frame.beatIds.includes(b.id);
              return <label key={b.id}><input type="checkbox" checked={checked}
                disabled={checked&&frame.beatIds.length<=1}
                onChange={e=>art.rebindDraft(frame.id,e.target.checked?[...frame.beatIds,b.id]:frame.beatIds.filter(id=>id!==b.id))}/>
                {i+1}　{b.text.slice(0,36)}</label>;
            })}</div>
          </fieldset>}
          <figcaption className="sc-row">
            <button disabled={locked||stale} onClick={()=>seek(frame)}>{timecode(frame.atMs)} ↗</button>
            <strong>{frame.title}</strong>
            {frame.sequence&&<small>{sequenceLabel(frame.sequence)}</small>}
          </figcaption>
          {frame.directorNote&&<small className="sc-director">导演 · {frame.directorNote}</small>}
            {frame.h3Visual&&!image&&<small role="status">已同步本镜 H3 画面说明，可继续微调正向提示词。</small>}
          <div className="sc-row">
            {!image&&!single&&frame.seed!==undefined&&<button disabled={locked} onClick={()=>art.editScene({sharedSeed:frame.seed})}>本组用本镜种子 {frame.seed}</button>}
            {!single&&drafts.length>1&&!image&&<button type="button" disabled={locked}
              onClick={()=>art.propagateDrafts({frameId:frame.id,title:frame.title,positive:frame.positive,negative:frame.negative,anima:frame.anima,moss:frame.moss,boxes:frame.boxes})}>让其余待生成镜头顺应此镜</button>}
          </div>
          {frame.warnings?.length ? <small role="status">{frame.warnings.join(' ')}</small> : null}
          {problem && <small role="alert">{problem}</small>}
          <Pipeline style={style} value={frame}/>
          {frame.moduleStatus&&<small role="status">{frame.moduleStatus}</small>}
          <details open={style?.pipeline==='moss'||plan.direct||!simple&&plan.frames.length===1}>
            <summary>AI 提示词草稿</summary>
            {style?.pipeline==='moss'&&<label>MOSS 构图描述（一采实际生效） · {style.supportsCaption?'boxes=[] 纯描述模式':'SVG 分框'} · {frame.moss?.length??0}/{promptLimits.moss}
              <textarea aria-label={'第'+(index+1)+'镜 MOSS 构图'} rows={5} disabled={locked||!!image} maxLength={promptLimits.moss}
                value={frame.moss??''} onChange={e=>edit('moss',e.target.value)}/>
            </label>}
            {needsTags && <label>Anima 收尾（{frame.anima?.length??0}/{promptLimits.anima}）<textarea disabled={locked||!!image} maxLength={promptLimits.anima} placeholder="至少两个英文逗号标签，如 rain, red scarf" value={frame.anima??''} onChange={event=>edit('anima',event.target.value)}/></label>}
            {!single&&<>
              <div className="sc-fixed-header">
                <label>{style?.pipeline==='moss'&&'Krea2 · '}固定头 · 房间 / 道具 / 光位<textarea rows={3} aria-label={'第'+(index+1)+'镜固定头'} disabled={locked||!!image}
                  value={header} onChange={e=>art.editParts(frame.id,e.target.value,body)}/></label>
                {drafts.length>0&&plan.frames.length>1&&<button disabled={locked} onClick={()=>art.syncHeader(header)}>{style?.pipeline==='moss'?'同步固定头到整组（含 MOSS 基调）':'同步固定头到整组'}</button>}
              </div>
              <label>{style?.pipeline==='moss'&&'Krea2 · '}本镜变化体<textarea rows={5} aria-label={'第'+(index+1)+'镜变化体'} disabled={locked||!!image}
                value={body} onChange={e=>art.editParts(frame.id,header,e.target.value)}/></label>
            </>}
            {frame.boxes?.map((box,i)=><div key={i}>
              <small>{box.label==='character'?'人物':'物件'} {i+1} · {box.bbox.join(', ')}</small>
              <pre>{box.caption}</pre>
            </div>)}
            <label>{style?.supportsCaption&&frame.mossRoute!=='B'?'Krea2 正向（备用 / 切 B 路线生效）':style?.pipeline==='moss'||style?.pipeline==='pair'?'Krea2 正向':'正向'}{!single&&' · 完整提示词'}（{frame.positive.length}/{promptLimits.krea}）<textarea aria-label={'第'+(index+1)+'镜完整正向'} disabled={locked||!!image} rows={4} maxLength={promptLimits.krea} value={frame.positive} onChange={event=>edit('positive',event.target.value)}/></label>
            {style?.supportsCaption&&<>
              <MossControls defaults={style} disabled={locked||!!image} value={mossOptions(frame)}
                change={next=>preview({...plan,frames:plan.frames.map(item=>item.id===frame.id?{...item,...next,edits:{...item.edits}}:item)})}/>
              {drafts.length>1&&<button disabled={locked} onClick={()=>art.syncMoss(frame)}>整组跟随本镜路线、降噪、步数和预设</button>}
            </>}
            {style?.denoise && <label>Anima 降噪 {(frame.denoise??style.denoise).toFixed(2)}<input type="range" min="0.18" max="0.36" step="0.01"
              disabled={locked||!!image} value={frame.denoise??style.denoise} onChange={event=>preview({...plan,frames:plan.frames.map(item=>
                item.id===frame.id?{...item,denoise:Number(event.target.value)}:item)})}/></label>}
            {style?.denoise&&!image&&drafts.length>1&&<button disabled={locked}
              onClick={()=>art.syncDenoise(frame.denoise??style.denoise!)}>整组跟随本镜降噪</button>}
            <label>负向<textarea maxLength={promptLimits.negative} disabled={locked||!!image} value={frame.negative} onChange={event=>edit('negative',event.target.value)}/></label>
            <small>出图时会合并画风卡和 LoRA 触发词。最终提示词见下方本幕记录。</small>
          </details>
          {!image&&!consumed&&<ArtRevisionEditor key={plan.planId+':'+frame.id} planId={plan.planId} frameId={frame.id} previousProposalId={frame.proposalId}
            disabled={locked} renew={art.renew} expired={art.expired} prompts={frame} options={mossOptions(frame)} references={frameRefChoices}
            directFallback={{title:frame.title,canvas:plan.canvas,stale:!!stale||!!plan.direct}}
            url={art.source.url+'/art/revise'+artPartitionQuery(art.source.partition)}
            apply={({proposalId,direction,prompts,warnings,direct})=>{
              const {positive,negative,anima,layout}=prompts;
              preview({...plan,frames:plan.frames.map(item=>item.id!==frame.id?item:{
                ...item,...splitPositive(item,positive),...(direct?{}:{proposalId}),direction,positive,negative,anima,edits:{positive,negative,anima,moss:layout?.moss},warnings,
                ...(layout?{moss:layout.moss,boxes:layout.boxes}:{})
              })});
            }}/>}
          {image ? <>
            {art.images.filter(item=>item.row.id===image.recordId).map(({row})=>
              <ArtActions key={row.id} row={row} sessionId={art.source.sessionId} messageId={row.messageId}
                url={sessionArtUrl(art.source.sessionId)} partition={art.source.partition} drawLabel="重绘此图"/> )}
            {single?<CropPreview src={image.dataUrl} alt={frame.title} ratio={single.ratio}/>:<img src={image.dataUrl} alt={frame.title}/>}
            {!single&&<PictureTools art={art} frame={frame} image={image} row={art.images.find(item=>item.row.id===image.recordId)?.row}/>}
            {single&&<div className="sc-row">
              <button disabled={locked} onClick={()=>single.choose(image.recordId)}>使用此图作为{roles[single.role]}</button>
              <button disabled={locked} onClick={()=>single.choose(image.recordId,false)}>用作{roles[single.role]}并设为本镜配图</button>
              <button disabled={locked} onClick={()=>single.choose(image.recordId,true)}>用作{roles[single.role]}并设为本镜优先配图</button>
            </div>}
            <div className="sc-row">
              <a href={image.dataUrl} download={'第'+round+'幕-'+(mode==='best'?'精选':(mode==='beats'?'图':'镜')+(plan.offset+index+1))+'-'+image.seed+'.'+ext}>保存图片</a>
              <small>种子 {image.seed}</small>
            </div>
          </> : image===null ? current!==frame.id && <button disabled={locked||!!invalid||!!problem} onClick={()=>render([frame])}>{stale?'核对记录后重试 · 同步并生成（保留当前提示词）':'核对记录后重试'}</button> :
            <button disabled={locked||!!invalid||!!problem} className="sc-primary" onClick={()=>render([frame])}>{stale?'同步并生成（保留当前提示词）':consumed?'直接重绘':'生成这张图'}</button>}
        </figure>;
      })}
    </>}
  </>;
}

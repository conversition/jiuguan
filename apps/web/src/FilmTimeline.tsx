import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  filmDuration, filmLabels, filmTracks, maxFilmClips, maxFilmMs, visualTrack,
  type FilmProject, type FilmClip, type FilmSource, type FilmTrack,
} from '../../../packages/core/public/film.ts';
import {filmStamp as stamp} from './filmProject.ts';
import './film-timeline.css';

type Props = {
  project:FilmProject; change:(next:FilmProject)=>void; sources:FilmSource[];
  selected:string; select:(id:string)=>void; clock:number; seek:(ms:number)=>void;
  playing:boolean; simple:boolean; disabled:boolean;
};
type Grip = 'move'|'left'|'right';
type Drag = {clip:FilmClip; grip:Grip; pointer:number; x:number; scroll:number; scale:number; base:FilmProject};
const minSpan=100;
const rowHeight=42;
const end=(c:FilmClip)=>c.startMs+c.durationMs;
const clipName=(source?:FilmSource)=>source ? (source.act?'第 '+source.act+' 幕 · ':'')+source.name : '素材不可用';
const clamp=(value:number,min:number,max:number)=>Math.min(Math.max(value,min),max);
const seconds=(ms:number)=>String(Number((ms/1000).toFixed(3)));
const newId=()=>Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(36)).join('_');
const isImage=(s?:FilmSource)=>s?.mime.startsWith('image/');
const hasSound=(s?:FilmSource)=>!!s&&(s.hasAudio??s.mime.startsWith('audio/'));
const canUse=(s:FilmSource|undefined,t:FilmTrack)=>visualTrack(t)?isImage(s)||s?.hasVideo:hasSound(s);
const iconPath={
  picture:'M3 5H21V19H3ZM8 5V19M16 5V19M3 10H8M16 10H21M3 14H8M16 14H21',
  overlay:'M3 4H20V9M3 4V17H7M10 11H22V20H10Z',
  audio:'M3 9H7L12 5V19L7 15H3ZM16 8Q20 12 16 16M19 5Q25 12 19 19',
  muted:'M3 9H7L12 5V19L7 15H3ZM16 9L22 15M16 15L22 9',
  hidden:'M3 4L21 20M2 12Q5 7 8 7M12 6Q18 6 22 12L19 15M15 18Q7 19 2 12',
};

// A simultaneous pair of foley cues needs two hit targets, even when one is very short.
function lanes(clips:FilmClip[]){
  return filmTracks.map(track=>{
    const rows:number[]=[];
    const items=clips.filter(c=>c.track===track).sort((a,b)=>a.startMs-b.startMs).map(clip=>{
      let row=rows.findIndex(last=>last<=clip.startMs);
      if(row<0)row=rows.length;
      rows[row]=end(clip);
      return {clip,row};
    });
    return {track,items,height:Math.max(1,rows.length)*rowHeight};
  });
}
function reason(c:FilmClip,project:FilmProject,s?:FilmSource){
  if(c.startMs<0||end(c)>maxFilmMs||c.durationMs<(isImage(s)?1:minSpan))return '静帧至少 1 毫秒，音视频至少 0.1 秒，结束时间不得超过一小时。';
  if(c.fadeInMs+c.fadeOutMs>c.durationMs)return '淡入和淡出的总时长超过片长。';
  if(c.loop&&visualTrack(c.track))return '请先关闭声音循环，再移到画面轨。';
  if(s?.durationMs&&(c.inMs>=s.durationMs||!c.loop&&c.inMs+c.durationMs>s.durationMs))
    return '已超出素材长度，请缩短片长或提前素材入点。';
  if(visualTrack(c.track)&&project.clips.some(b=>b.id!==c.id&&b.track===c.track&&c.startMs<end(b)&&b.startMs<end(c)))
    return filmLabels[c.track]+'已有画面，请调整位置或改用另一条画面轨。';
  return '';
}

function edited(c:FilmClip,grip:Grip,delta:number,s?:FilmSource):FilmClip{
  if(grip==='move')return {...c,startMs:clamp(c.startMs+delta,0,maxFilmMs-c.durationMs)};
  const minimum=Math.max(isImage(s)?1:minSpan,c.fadeInMs+c.fadeOutMs);
  if(grip==='right'){
    const room=s?.durationMs&&!c.loop?s.durationMs-c.inMs:maxFilmMs;
    return {...c,durationMs:clamp(c.durationMs+delta,minimum,Math.min(room,maxFilmMs-c.startMs))};
  }
  // The left edge of a repeating bed moves its anchor, preserving its loop period.
  const adjustsSource=!isImage(s)&&!c.loop;
  const dx=clamp(delta,Math.max(-c.startMs,adjustsSource?-c.inMs:-c.startMs),c.durationMs-minimum);
  return {...c,startMs:c.startMs+dx,durationMs:c.durationMs-dx,inMs:c.inMs+(adjustsSource?dx:0)};
}
function snapped(c:FilmClip,grip:Grip,delta:number,project:FilmProject,clock:number,scale:number){
  let correction=0,limit=Math.min(7/scale,350);
  const anchors=[0,clock,...project.clips.filter(b=>b.id!==c.id).flatMap(b=>[b.startMs,end(b)])];
  const edges=grip==='move'?[c.startMs,end(c)]:[grip==='left'?c.startMs:end(c)];
  for(const edge of edges)for(const anchor of anchors){
    const diff=anchor-edge-delta;
    if(Math.abs(diff)<limit){correction=diff;limit=Math.abs(diff);}
  }
  return delta+correction;
}

function divide(c:FilmClip,clock:number,source?:FilmSource){
  const left=Math.round(clock)-c.startMs,right=c.durationMs-left;
  if(Math.min(left,right)<(isImage(source)?1:minSpan))return isImage(source)?'请在静帧内部切分。':'将播放头移到片段内部，两侧至少保留 0.1 秒。';
  if(left<c.fadeInMs||right<c.fadeOutMs)return '分割点在淡入或淡出区内，请移动播放头。';
  let inMs=isImage(source)?0:c.inMs+left,loop=c.loop;
  if(c.loop){
    const period=(source?.durationMs??0)-c.inMs;
    if(period<=0)return '无法核对当前循环长度。';
    const phase=left%period;
    if(phase&&phase+right>period)return '为保持循环节奏，请在循环边界分割。下一处为 '+seconds(clock+period-phase)+' 秒。';
    inMs=c.inMs+phase;
    loop=right>period;
  }
  return [{...c,durationMs:left,fadeOutMs:0},{...c,startMs:c.startMs+left,inMs,durationMs:right,loop,fadeInMs:0}] as const;
}

// A numeric edit and an entire drag each create at most one history entry.
function NumberField({label,value,max,min=0,step=1,save,disabled}:{
  label:string;value:number;min?:number;max:number;step?:number;save:(value:number)=>void;disabled?:boolean;
}){
  const [input,write]=useState<string>();
  const text=String(Number(value.toFixed(3)));
  useEffect(()=>write(undefined),[value]);
  return <label>{label}
    <input aria-label={label} type="number" inputMode="decimal" value={input??text} min={min} max={max}
      step={step} disabled={disabled} onChange={e=>write(e.target.value)}
      onKeyDown={e=>{
        if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur();}
        if(e.key==='Escape'){e.preventDefault();write(undefined);}
      }}
      onBlur={e=>{
        const n=e.currentTarget.valueAsNumber;
        write(undefined);
        if(Number.isFinite(n)&&n!==value)save(clamp(n,min,max));
      }}/>
  </label>;
}

export default function FilmTimeline({project,change,sources,selected,select,clock,seek,playing,simple,disabled}:Props){
  const [zoom,setZoom]=useState(0),[width,size]=useState(860),[snap,toggle]=useState(true);
  const [scrollLeft,scroll]=useState(0);
  const [advanced,expand]=useState(false),[mix,mixer]=useState(false);
  const [error,report]=useState(''),[preview,show]=useState<FilmClip>();
  const rail=useRef<HTMLDivElement>(null),drag=useRef<Drag>();
  const byId=useMemo(()=>new Map(sources.map(s=>[s.id,s])),[sources]);
  const ordered=useMemo(()=>[...project.clips].sort((a,b)=>a.startMs-b.startMs),[project]);
  const rows=useMemo(()=>lanes(project.clips),[project]);
  const current=project.clips.find(c=>c.id===selected),source=current&&byId.get(current.assetId);
  const detail=!simple||advanced;
  const blocked=disabled||playing;
  const gutter=width<450?88:114;
  const duration=filmDuration(project);
  const visible=Math.max(100,width-gutter-4);
  const scale=zoom?zoom/1000:visible/Math.max(1000,duration);
  const length=Math.max(duration,preview?end(preview):0,1000);
  const units=[100,200,500,1000,2000,5000,10000,15000,30000,60000,120000,300000,600000,1200000,1800000,3600000];
  const step=units.find(n=>n*scale>=60)??maxFilmMs;
  // A one-hour edit at high zoom may have 18,000 ticks. Draw just the viewport.
  const tick=step*scale;
  const firstTick=Math.max(0,Math.floor(scrollLeft/tick)-1);
  const tickCount=Math.max(0,Math.min(Math.ceil(visible/tick)+3,Math.ceil(length/step)-firstTick));
  const activeIssue=preview?reason(preview,project,byId.get(preview.assetId)):'';
  const atLimit=project.clips.length>=maxFilmClips;
  const divided=current?divide(current,clock,source):undefined;
  useEffect(()=>{
    const node=rail.current;
    if(!node)return;
    const update=()=>size(node.clientWidth);
    update();
    if(typeof ResizeObserver!=='undefined'){
      const observer=new ResizeObserver(update);
      observer.observe(node);
      return ()=>observer.disconnect();
    }
  },[]);
  useEffect(()=>{
    const node=rail.current;
    if(!node||drag.current)return;
    const x=clock*scale;
    if(x<node.scrollLeft||x>node.scrollLeft+visible-2)node.scrollLeft=Math.max(0,x-visible*.3);
  },[clock,scale,visible]);
  useEffect(()=>{
    const node=rail.current;
    if(!node||!current||drag.current)return;
    const button=node.querySelector('.ft-clip[aria-pressed="true"]');
    if(!button)return;
    const rect=button.getBoundingClientRect(),box=node.getBoundingClientRect();
    if(rect.top<box.top+28||rect.bottom>box.bottom)node.scrollTop+=rect.top-box.top-32;
  },[current?.id,current?.track]);
  useEffect(()=>{
    report('');
    if(blocked||drag.current?.base!==project){drag.current=undefined;show(undefined);}
  },[project,blocked,selected]);

  function apply(next:FilmClip,focus?:number){
    const original=project.clips.find(c=>c.id===next.id);
    if(blocked||!original)return;
    const issue=reason(next,project,byId.get(next.assetId));
    report(issue);
    if(issue)return;
    if((Object.keys(next) as (keyof FilmClip)[]).some(k=>original[k]!==next[k]))
      change({...project,clips:project.clips.map(c=>c.id===next.id?next:c)});
    if(focus!==undefined)seek(focus);
  }
  function patch(fields:Partial<FilmClip>){if(current)apply({...current,...fields});}
  function trackEdit(track:FilmTrack,patch:{muted?:boolean;gain?:number}){
    if(!blocked)change({...project,tracks:{...project.tracks,[track]:{...project.tracks[track],...patch}}});
  }
  function duplicate(){
    if(blocked||!current||atLimit)return;
    let startMs=end(current);
    if(visualTrack(current.track)){
      for(const c of [...project.clips].sort((a,b)=>a.startMs-b.startMs))
        if(c.track===current.track&&c.startMs<startMs+current.durationMs&&end(c)>startMs)startMs=end(c);
    }
    const copy={...current,id:newId(),startMs};
    const issue=reason(copy,project,source);
    if(issue){report(issue);return;}
    change({...project,clips:[...project.clips,copy]});select(copy.id);seek(startMs);
  }
  function split(){
    if(blocked||!current||!divided||atLimit)return;
    if(typeof divided==='string'){report(divided);return;}
    const [first,tail]=divided,second={...tail,id:newId()};
    change({...project,clips:project.clips.flatMap(c=>c===current?[first,second]:[c])});
    select(second.id);
  }
  function remove(){
    if(blocked||!current)return;
    const clips=project.clips.filter(c=>c.id!==current.id);
    change({...project,clips});select('');
  }
  const pickTime=(e:React.MouseEvent<HTMLElement>)=>seek(clamp(Math.round((e.clientX-e.currentTarget.getBoundingClientRect().left)/scale),0,duration));
  function begin(e:React.PointerEvent<HTMLButtonElement>,clip:FilmClip){
    if(e.button!==0||blocked||drag.current||!rail.current)return;
    const grip=(e.target as HTMLElement).dataset.grip as Grip|undefined;
    drag.current={clip,grip:grip??'move',pointer:e.pointerId,x:e.clientX,scroll:rail.current.scrollLeft,scale,base:project};
    e.currentTarget.setPointerCapture(e.pointerId);
    select(clip.id);
  }
  function cancel(){drag.current=undefined;show(undefined);}
  function update(e:React.PointerEvent<HTMLButtonElement>,finish=false){
    const d=drag.current,node=rail.current;
    if(!d||!node||e.pointerId!==d.pointer)return;
    if(blocked||d.base!==project){cancel();return;}
    const rect=node.getBoundingClientRect();
    if(!finish&&zoom){
      if(e.clientX>rect.right-12)node.scrollLeft+=10;
      if(e.clientX<rect.left+gutter+12)node.scrollLeft-=10;
    }
    const dx=e.clientX-d.x+node.scrollLeft-d.scroll;
    if(Math.abs(dx)<3){
      show(undefined);
      if(finish){
        cancel();
        const ms=Math.round((e.clientX-rect.left-gutter+node.scrollLeft)/d.scale);
        seek(clamp(ms,d.clip.startMs,end(d.clip)));
      }
      return;
    }
    const delta=Math.round(dx/d.scale);
    const next=edited(d.clip,d.grip,snap&&!e.altKey?snapped(d.clip,d.grip,delta,project,clock,d.scale):delta,byId.get(d.clip.assetId));
    if(!finish){show(next);return;}
    cancel();apply(next,d.grip==='right'?end(next):next.startMs);
  }
  function clipButton(clip:FilmClip,row:number){
    const s=byId.get(clip.assetId),title=clipName(s);
    const moving=preview?.id===clip.id,c=moving?preview:clip;
    const width=c.durationMs*scale;
    const caption=filmLabels[c.track]+' · '+title+'　'+stamp(c.startMs)+' – '+stamp(end(c));
    return <button type="button" key={c.id} className="ft-clip" aria-label={caption}
      title={caption} aria-pressed={c.id===selected} data-muted={c.muted&&!visualTrack(c.track)||undefined}
      data-invalid={!s||moving&&!!activeIssue||undefined} data-moving={moving||undefined}
      style={{top:row*rowHeight+4,left:c.startMs*scale,width:Math.max(3,width)}} disabled={disabled}
      onPointerDown={e=>begin(e,clip)} onPointerMove={e=>update(e)} onPointerUp={e=>update(e,true)}
      onLostPointerCapture={e=>{if(drag.current?.pointer===e.pointerId)cancel();}}
      onClick={e=>{
        e.stopPropagation();
        if(!e.detail||playing){select(c.id);seek(c.startMs);}
      }}
      onKeyDown={e=>{
        if(e.key==='Escape'){cancel();return;}
        if(blocked||!['ArrowLeft','ArrowRight'].includes(e.key))return;
        e.preventDefault();
        const grip=e.altKey?'left':e.shiftKey?'right':'move';
        const next=edited(clip,grip,e.key==='ArrowLeft'?-100:100,s);
        select(c.id);apply(next,grip==='right'?end(next):next.startMs);
      }}>
      {width>=44&&<i data-grip="left" title="裁剪开始" />}
      <span>{c.loop?'↻ ':''}{c.muted&&hasSound(s)?'静音 · ':''}{title}</span>
      {width>180&&<small>{seconds(c.durationMs)}s</small>}
      {width>=44&&<i data-grip="right" title="裁剪结束" />}
    </button>;
  }
  return <section className="ft-studio" aria-label="多轨时间轴">
    <div className="ft-tools">
      <strong>多轨时间轴</strong>
      <output>{stamp(Math.round(clock))} / {stamp(duration)}</output>
      <select className="ft-jump" aria-label="定位片段" value="" disabled={disabled||!ordered.length} onChange={e=>{
        const clip=ordered.find(c=>c.id===e.target.value);
        if(clip){select(clip.id);seek(clip.startMs);}
      }}>
        <option value="" disabled>定位片段</option>
        {ordered.map((c,i)=><option value={c.id} key={c.id}>{i+1}　{stamp(c.startMs)} · {filmLabels[c.track]} · {clipName(byId.get(c.assetId))}</option>)}
      </select>
      <button type="button" onClick={()=>toggle(!snap)} aria-pressed={snap} title="拖动时对齐片段边界和播放头，按住 Alt 临时关闭">吸附</button>
      <button type="button" onClick={()=>mixer(!mix)} aria-expanded={mix}>轨道音量</button>
      <select aria-label="多轨缩放" value={zoom} onChange={e=>setZoom(Number(e.target.value))}>
        <option value="0">适应全片</option>
        {[5,10,25,50,100,200,400].map(z=><option key={z} value={z}>{z/50}×</option>)}
      </select>
    </div>
    {mix&&<fieldset disabled={blocked} className="ft-mixer" aria-label="调节轨道音量">
      {filmTracks.map(t=><NumberField key={t} label={filmLabels[t]+' %'} value={project.tracks[t].gain*100}
        max={200} save={v=>trackEdit(t,{gain:v/100})}/>)}
    </fieldset>}
    <div className="ft-rail" ref={rail} onScroll={e=>scroll(e.currentTarget.scrollLeft)}>
      <div className="ft-sheet" style={{width:length*scale+gutter}}>
        <div className="ft-row ft-ruler">
          <span className="ft-label" style={{width:gutter}}>时间 · 秒</span>
          <div className="ft-time" onClick={pickTime}>
            {Array.from({length:tickCount},(_,i)=>firstTick+i).map(i=>
              <span key={i} style={{left:i*tick}}>{seconds(i*step)}</span>)}
          </div>
        </div>
        {rows.map(({track,height,items})=>{
          const visual=visualTrack(track),off=project.tracks[track].muted;
          const icon=visual?(off?'hidden':track==='picture'?'picture':'overlay'):off?'muted':'audio';
          const title=filmLabels[track]+' · '+(visual?'关闭画面与声音':'静音');
          return <div className="ft-row" key={track} data-track={track} data-off={off||undefined}>
            <button className="ft-label" type="button" style={{width:gutter}} aria-label={title} aria-pressed={off}
              title={off?'启用'+filmLabels[track]:title} disabled={blocked} onClick={()=>trackEdit(track,{muted:!off})}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <path d={iconPath[icon]} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
              </svg>
              <span>{filmLabels[track]}</span>
            </button>
            <div className="ft-time" style={{height,backgroundSize:step*scale+'px 100%'}} onClick={pickTime}>
              {items.map(({clip,row})=>clipButton(clip,row))}
            </div>
          </div>;
        })}
        <i className="ft-head" style={{left:gutter+clock*scale}}/>
      </div>
    </div>
    <div className="ft-foot">
      {preview?<output>调整至 {stamp(preview.startMs)} – {stamp(end(preview))}　{seconds(preview.durationMs)} 秒</output>:
        playing?<small>暂停后可编辑轨道。</small>:
        <small>点刻度定位，拖片段移动，拖两端裁剪。{!simple&&'左右键微调 0.1 秒，Alt 调起点，Shift 调终点。'}</small>}
      {(activeIssue||error)&&<span role="alert">{activeIssue||error}</span>}
    </div>
    {current&&<fieldset key={current.id} disabled={blocked} className="ft-inspector" aria-label="片段编辑">
      <div className="ft-actions">
        <strong title={clipName(source)}>{clipName(source)}</strong>
        <button type="button" onClick={()=>seek(current.startMs)}>定位开头</button>
        <button type="button" disabled={atLimit} title={typeof divided==='string'?divided:'在播放头处分割'} onClick={split}>分割</button>
        <button type="button" disabled={atLimit} onClick={duplicate}>复制</button>
        <button type="button" className="ft-remove" onClick={remove} title="从时间轴移除，保留原素材">移除</button>
      </div>
      <div className="ft-fields">
        <label>轨道<select aria-label="片段轨道" value={current.track} onChange={e=>patch({track:e.target.value as FilmTrack})}>
          {filmTracks.filter(t=>t===current.track||canUse(source,t)).map(t=><option key={t} value={t}>{filmLabels[t]}</option>)}
        </select></label>
        <NumberField label="开始（秒）" value={current.startMs/1000} max={(maxFilmMs-current.durationMs)/1000}
          step={.1} save={n=>patch({startMs:Math.round(n*1000)})}/>
        <NumberField label="片长（秒）" value={current.durationMs/1000} min={isImage(source)?0.001:0.1} max={(maxFilmMs-current.startMs)/1000}
          step={isImage(source)?0.001:0.1} save={n=>patch({durationMs:Math.round(n*1000)})}/>
        {!isImage(source)&&<NumberField label="素材入点（秒）" value={current.inMs/1000} max={maxFilmMs/1000}
          step={.1} save={n=>patch({inMs:Math.round(n*1000)})}/>}
        {hasSound(source)&&<NumberField label="音量 %" value={current.gain*100} max={200} save={n=>patch({gain:n/100})}/>}
        {hasSound(source)&&<label className="ft-check"><input type="checkbox" checked={current.muted}
          onChange={e=>patch({muted:e.target.checked})}/>{visualTrack(current.track)?'静音原声':'片段静音'}</label>}
        {!visualTrack(current.track)&&<label className="ft-check"><input type="checkbox" checked={current.loop}
          onChange={e=>patch({loop:e.target.checked})}/>循环播放</label>}
      </div>
      <div className="ft-options">
        {simple&&<button type="button" aria-expanded={detail} onClick={()=>expand(!detail)}>{detail?'收起细调':visualTrack(current.track)?'淡入淡出与构图':'淡入淡出'}</button>}
        {source?.durationMs?<small>素材 {seconds(source.durationMs)} 秒{current.loop?' · 从入点循环至片段结束':''}</small>:null}
        {atLimit&&<small>已达 {maxFilmClips} 段，移除片段后可继续添加。</small>}
      </div>
      {detail&&<div className="ft-fields">
        <NumberField label="淡入（秒）" value={current.fadeInMs/1000} max={current.durationMs/1000}
          step={.1} save={n=>patch({fadeInMs:Math.round(n*1000)})}/>
        <NumberField label="淡出（秒）" value={current.fadeOutMs/1000} max={current.durationMs/1000}
          step={.1} save={n=>patch({fadeOutMs:Math.round(n*1000)})}/>
        {visualTrack(current.track)&&<>
          <NumberField label="画面大小 %" value={current.scale*100} min={10} max={100} save={n=>patch({scale:n/100})}/>
          <NumberField label="水平位置 %" value={current.x*100} max={100} save={n=>patch({x:n/100})} disabled={current.scale===1}/>
          <NumberField label="垂直位置 %" value={current.y*100} max={100} save={n=>patch({y:n/100})} disabled={current.scale===1}/>
          <NumberField label="不透明度 %" value={current.opacity*100} max={100} save={n=>patch({opacity:n/100})}/>
        </>}
      </div>}
    </fieldset>}
  </section>;
}

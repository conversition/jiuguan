import {VideoContext,ExportButton} from './VideoDesk.tsx';
import React, { useEffect, useRef, useState } from 'react';
import type {SelectionController} from './useBeatSelection.ts';
import type {GapTarget} from './productionNavigation.ts';
import type { ScriptBeat } from '../../../packages/core/public/screenplay.ts';
import type {Media} from './ScreenplayMedia.tsx';
import {ShotContext} from './useShotWorkspace.ts';
import { sequenceTrack, sequenceLabel, endMs, retime, trackLayout, type Grip } from './screenplayTiming.ts';

export const seconds = (ms:number) => (ms/1000).toFixed(ms%100 ? 3 : 1);
export function timecode(ms:number) {
  const tenths = Math.floor(ms/100);
  return [Math.floor(tenths/600), Math.floor(tenths/10)%60].map(n => String(n).padStart(2,'0')).join(':')+'.'+tenths%10;
}
type Drag = {beat:ScriptBeat; grip:Grip; x:number; scroll:number; id:number};
const tracks = ['动作','人声','音效','视频'];
export function ScriptTimeline({stage,editor,compact,reveal,focusClip,readOnly,audioLabel,audition,beats,selected,select,patch,clock,seek,playing,play,locked,duration}:{
  stage?:Media;editor?:SelectionController; compact?:boolean; reveal?:GapTarget; readOnly?:boolean; audioLabel:string; audition:(beat:ScriptBeat)=>void;
  beats:ScriptBeat[]; selected:string; select:(b:ScriptBeat)=>void; patch:(b:ScriptBeat)=>void;
  focusClip?:(key:string)=>void;clock:number; seek:(ms:number)=>void; playing:boolean; play:(value:boolean)=>void; locked:boolean; duration:number;
}) {
  const [expanded,expand]=useState(!!reveal);
  useEffect(()=>{if(reveal)expand(true);},[reveal]);
  const showTracks=!compact||expanded;
  const [zoom,setZoom] = useState(40);
  const rail = useRef<HTMLDivElement>(null);
  const position=useRef<HTMLInputElement>(null);
  const timelineOnly=reveal&&!reveal.beatId&&!reveal.clipKey;
  useEffect(()=>{
    if(!timelineOnly||!showTracks)return;
    position.current?.focus({preventScroll:true});
    rail.current?.parentElement?.scrollIntoView({block:'nearest'});
  },[reveal,showTracks,timelineOnly]);
  const drag = useRef<Drag|null>(null);
  const [preview,setPreview] = useState<ScriptBeat|null>(null);
  const scale = Math.min(zoom, 3_000_000/(duration/1000))/1000;
  const {clips,heights} = trackLayout(beats);
  const desk=React.useContext(VideoContext);
  const workspace=React.useContext(ShotContext);
  const ends:number[]=[];
  const videos=desk?.cuts.map(c=>{
    let row=ends.findIndex(t=>t<=c.clip.startMs);
    if(row<0)row=ends.length;
    ends[row]=c.clip.startMs+c.clip.durationMs;
    return {...c,row};
  });
  if(desk)heights.push(Math.max(1,ends.length));
  const spans=React.useMemo(()=>stage&&showTracks?sequenceTrack(stage,beats,
    desk?.cuts.filter(c=>c.selected?.output||desk.stills?.[c.key]).map(c=>c.clip)):[],
    [stage?.records,stage?.revision,stage?.sourceDigest,stage?.messageId,stage?.clips,beats,showTracks,desk?.cuts,desk?.stills]);
  const sequenceLane=heights.length;
  if(spans.length)heights.push(1);
  const shotLane=heights.length;
  const points=workspace?.projection?.shots.flatMap(s=>s.groupId?s.ranges.map(r=>({...r,id:s.shotId})):[])??[];
  if(points.length)heights.push(1);
  const height = heights.reduce((a,b)=>a+b)*36;
  const top = (track:number) => heights.slice(0,track).reduce((a,b)=>a+b,0)*36;
  const length = Math.max(duration+3000, preview ? endMs(preview)+1500 : 0);
  const step = Math.max(1,Math.ceil(52/zoom),Math.ceil(length/500000))*1000;
  const focusTime = preview ? drag.current?.grip==='end' ? endMs(preview) : preview.startMs : clock;
  useEffect(() => {
    const el = rail.current;
    if (!el || drag.current) return;
    const x = clock*scale;
    if (x<el.scrollLeft || x>el.scrollLeft+el.clientWidth-65) el.scrollLeft = Math.max(0,x-el.clientWidth/4);
  },[clock,scale,showTracks,reveal]);
  function start(event:React.PointerEvent<HTMLButtonElement>,beat:ScriptBeat) {
    if (event.button!==0 || drag.current) return;
    if(locked)return;
    const grip = (event.target as HTMLElement).dataset.grip as Grip|undefined;
    if(editor&&!grip&&(event.shiftKey||event.ctrlKey||event.metaKey)){
      event.preventDefault();
      editor.toggle(beat.id,event);
      return;
    }
    select(beat);
    if(readOnly)return;
    drag.current = {beat,grip:grip ?? 'move',x:event.clientX,scroll:rail.current!.scrollLeft,id:event.pointerId};
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function update(event:React.PointerEvent<HTMLButtonElement>,finish=false) {
    const source = drag.current;
    if (!source || event.pointerId!==source.id) return;
    const dx = event.clientX-source.x+rail.current!.scrollLeft-source.scroll;
    const next = retime(source.beat,source.grip,dx/scale);
    if (!finish) {setPreview(next);return;}
    drag.current = null; setPreview(null);
    if (!locked && (next.startMs!==source.beat.startMs || next.durationMs!==source.beat.durationMs)) {
      patch(next); seek(source.grip==='end'?endMs(next):next.startMs);
    } else if(!locked)audition(source.beat);
  }
  return <section className="sc-timeline" aria-label="本幕排练时间轴">
    <div className="sc-controls">
      <button type="button" disabled={locked} onClick={()=>{if(!playing && clock>=duration)seek(0);play(!playing);}}>{playing?'暂停':'▶ 试排'}</button>
      <ExportButton/>
      {playing && <small role="status">{audioLabel}</small>}
      <output>{timecode(focusTime)} / {timecode(duration)}</output>
      <input ref={position} type="range" aria-label="排练进度" aria-describedby={timelineOnly?'sc-export-location':undefined} min={0} max={duration} step={reveal?1:10} value={Math.min(duration,clock)}
        onChange={e=>seek(Number(e.target.value))}/>
      {compact&&<button type="button" aria-expanded={expanded} onClick={()=>expand(!expanded)}>{expanded?'收起时间轴':'展开时间轴'}</button>}
      {showTracks&&<select aria-label="时间轴缩放" value={zoom} onChange={e=>setZoom(Number(e.target.value))}>
        {[10,20,40,80,160].map(n=><option key={n} value={n}>{n/40}×</option>)}
      </select>}
    </div>
    {showTracks&&<><div className="sc-rail" ref={rail}>
      <div className="sc-tracks" style={{width:length*scale+52, height:height+27}}>
        <div className="sc-ruler" style={{backgroundSize:step*scale/2+'px 100%'}}
          onPointerDown={e=>seek(Math.min(duration,Math.max(0,Math.round((e.clientX-e.currentTarget.getBoundingClientRect().left)/scale))))}>
          {Array.from({length:Math.ceil(length/step)},(_,i)=><span key={i} style={{left:i*step*scale}}>{step*i/1000}s</span>)}
        </div>
        {tracks.slice(0,sequenceLane).concat(spans.length?['配图']:[]).map((name,t)=><div key={name} className="sc-lane" style={{top:27+top(t),height:heights[t]!*36}}><b>{name}</b></div>)}
        {points.length>0&&<div className="sc-lane" style={{top:27+top(shotLane),height:36}}><b>子镜</b></div>}
        {points.map(({id,startMs,endMs})=><button key={id+':'+startMs} className="sc-clip sg-clip" disabled={locked}
          title={workspace!.label(id)+' · '+seconds(endMs-startMs)+'s'} aria-pressed={workspace!.activeShotId===id}
          onClick={()=>workspace!.go({shotId:id,atMs:startMs})}
          style={{left:52+startMs*scale,width:(endMs-startMs)*scale,top:30+top(shotLane)}}>
          <span>{workspace!.label(id)}</span>
        </button>)}
        {spans.map(({startMs,endMs,sequence})=><button key={'seq'+startMs} type="button" className="sc-clip sc-action"
          disabled={locked} title={sequenceLabel(sequence)} aria-label={sequenceLabel(sequence)}
          aria-pressed={startMs<=clock&&clock<endMs} onClick={()=>seek(startMs)}
          style={{left:52+startMs*scale,width:(endMs-startMs)*scale,top:30+top(sequenceLane)}}>
          <span>{sequence.slotIndex+1}/{sequence.slotCount}</span>
        </button>)}
        {videos?.map(({key,clip,label,row})=><button key={key} className="sc-clip va-cut" data-status={label}
          disabled={locked} title={label+' · '+clip.summary} onClick={()=>{seek(clip.startMs);focusClip?.(key);}}
          style={{left:52+clip.startMs*scale,width:Math.max(2,clip.durationMs*scale),top:30+top(3)+row*36}}><span>{label} · {clip.summary}</span></button>)}
        {clips.map(({beat,track,row})=>{
          const b = beat.id===preview?.id ? preview : beat;
          const label = (b.speaker ? b.speaker+'　':'')+b.text;
          const width = b.durationMs*scale;
          return <button type="button" key={b.id} className={'sc-clip sc-'+b.kind} aria-pressed={!timelineOnly&&b.id===selected}
            data-checked={editor?.selectedBeatIds.includes(b.id)} data-preview={editor?.previewBeatIds.includes(b.id)}
            style={{left:52+b.startMs*scale,width:Math.max(2,width),top:30+top(track)+row*36}}
            title={label+' · '+seconds(b.startMs)+'–'+seconds(endMs(b))+' 秒'}
            aria-label={tracks[track]+' '+label+(readOnly?'':'，左右键移动，Shift 调整结束，Alt 调整开始')}
            onPointerDown={e=>start(e,b)} onPointerMove={e=>update(e)} onPointerUp={e=>update(e,true)}
            onLostPointerCapture={e=>{if(drag.current?.id===e.pointerId){drag.current=null;setPreview(null);}}}
            onClick={e=>{if(!locked && !e.detail)audition(b);}}
            onKeyDown={e=>{
              if(editor&&!locked&&(e.ctrlKey||e.metaKey)&&e.key===' '){
                e.preventDefault();
                if(!e.repeat)editor.toggle(b.id);
                return;
              }
              if (readOnly || locked || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
              e.preventDefault();
              const next = retime(b,e.altKey?'start':e.shiftKey?'end':'move',e.key==='ArrowLeft'?-100:100);
              patch(next); select(next);
            }}>
            {!readOnly && width>=32 && <i data-grip="start"/>}<span>{label}</span>{!readOnly && width>=32 && <i data-grip="end"/>}
          </button>;
        })}
        <i className="sc-playhead" style={{left:52+focusTime*scale}}/>
      </div>
    </div>
    <small>{preview ? seconds(preview.startMs)+' – '+seconds(endMs(preview))+' 秒' :
      readOnly?'点击片段定位。':'Ctrl 勾选，Shift 连选，拖动片段平移，拖两端调时长。试排使用匹配当前版本的配音，缺少配音时静音。'}</small></>}
  </section>;
}

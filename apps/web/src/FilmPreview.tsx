import React,{useEffect,useRef,useState} from 'react';
import {filmDuration,visualTrack,type FilmClip,type FilmProject,type FilmSource} from '../../../packages/core/public/film.ts';
import {assetUrl} from './assetClient.ts';
import {filmStamp,playbackAt} from './filmProject.ts';

type Bus={context:AudioContext;channels:WeakMap<HTMLMediaElement,GainNode>};
function PreviewItem({clip,source,clock,playing,level,bus,warn}:{
  clip:FilmClip;source:FilmSource;clock:number;playing:boolean;level:number;bus?:Bus;warn:(note:string)=>void;
}){
  const ref=useRef<HTMLMediaElement|null>(null);
  const {timeMs,envelope,iteration}=playbackAt(clip,clock,source);
  const visual=visualTrack(clip.track),image=source.mime.startsWith('image/');
  const style:React.CSSProperties={left:(1-clip.scale)*clip.x*100+'%',top:(1-clip.scale)*clip.y*100+'%',
    width:clip.scale*100+'%',height:clip.scale*100+'%',opacity:clip.opacity*envelope,zIndex:clip.track==='overlay'?2:1};
  useEffect(()=>{
    const el=ref.current;
    if(!el)return;
    let channel=bus?.channels.get(el);
    if(bus&&source.hasAudio&&!channel){
      try{
        const input=bus.context.createMediaElementSource(el);
        channel=bus.context.createGain();
        input.connect(channel);
        bus.channels.set(el,channel);
      }catch{warn('此浏览器仅支持原音量以内的预览，导出仍按设置混音。');}
    }
    if(bus&&channel)channel.connect(bus.context.destination);
    return ()=>{el.pause();channel?.disconnect();};
  },[bus,source.hasAudio]);
  useEffect(()=>{
    const el=ref.current;
    if(!el)return;
    const channel=bus?.channels.get(el);
    const volume=clip.muted?0:level*clip.gain*envelope;
    el.muted=!source.hasAudio||clip.muted;
    if(channel)channel.gain.value=volume;
    else el.volume=Math.min(1,volume);
    const sync=()=>{
      const at=timeMs/1000;
      if(el.ended||Math.abs(el.currentTime-at)>(playing ? 0.14 : 0.002))el.currentTime=at;
    };
    if(el.readyState)sync();
    else el.addEventListener('loadedmetadata',sync,{once:true});
    return ()=>el.removeEventListener('loadedmetadata',sync);
  },[timeMs,playing,clip,source.hasAudio,envelope,bus,level]);
  useEffect(()=>{
    const el=ref.current;
    if(!el||!playing)return;
    // Native looping handles full files. Re-start the element on wrapped trims,
    // since seeking a media element after 'ended' alone leaves it paused.
    el.loop=clip.loop&&!clip.inMs;
    let live=true;
    void el.play().catch(()=>{if(live)warn('浏览器无法播放部分素材，请检查格式或重新点播放。');});
    return ()=>{live=false;el.pause();};
  },[playing,bus,clip.loop,clip.inMs,clip.inMs ? iteration : 0]);
  const src=assetUrl(source.id),error=()=>warn('预览失败 · '+source.name);
  if(image)return <img style={style} src={src} onError={error} alt={source.name}/>;
  if(!visual)return <audio ref={el=>{ref.current=el;}} preload="metadata" src={src} onError={error}/>;
  return <video style={style} ref={el=>{ref.current=el;}} playsInline preload="auto" src={src} onError={error}/>;
}

export default function FilmPreview({project,sources,clock,seek,playing,play}:{
  project:FilmProject;sources:Map<string,FilmSource>;clock:number;seek:(ms:number)=>void;
  playing:boolean;play:(on:boolean)=>void;
}){
  const bus=useRef<Bus>();
  const [note,warn]=useState('');
  useEffect(()=>()=>{void bus.current?.context.close();bus.current=undefined;},[]);
  const duration=filmDuration(project);
  function toggle(){
    if(playing){play(false);return;}
    warn('');
    try{
      if(!bus.current)bus.current={context:new AudioContext(),channels:new WeakMap()};
      void bus.current.context.resume().catch(()=>warn('音频未能启用，请检查浏览器播放设置。'));
    }catch{warn('已使用浏览器基础音量预览。');}
    if(clock>=duration)seek(0);
    play(true);
  }
  const time=Math.min(clock,Math.max(duration-1,0));
  const visible=project.clips.filter(c=>c.startMs<=time&&c.startMs+c.durationMs>time&&!project.tracks[c.track].muted&&sources.has(c.assetId));
  return <section className="film-monitor" aria-label="多轨预览">
    <div className="film-stage">
      <div style={{aspectRatio:project.format.ratio.replace(':',' / ')}} data-ratio={project.format.ratio}>
        {!visible.some(c=>visualTrack(c.track))&&<span>{duration?'此处没有画面':'从素材区加入第一幕'}</span>}
        {visible.map(c=><PreviewItem key={c.id+':'+c.assetId+':'+c.track} clip={c} clock={time} source={sources.get(c.assetId)!}
          level={project.tracks[c.track].gain} playing={playing} bus={bus.current} warn={warn}/>)}
      </div>
    </div>
    <div className="film-row">
      <button className="sc-primary" disabled={!duration} onClick={toggle}>{playing?'暂停':'播放预览'}</button>
      <output>{filmStamp(clock)} / {filmStamp(duration)}</output>
    </div>
    <input aria-label="影片进度" type="range" min={0} max={duration} disabled={!duration} step={1} value={clock}
      onChange={e=>seek(Number(e.target.value))}/>
    {note&&<small role="status">{note}</small>}
  </section>;
}

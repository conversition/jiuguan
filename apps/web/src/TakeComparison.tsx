import React,{useEffect,useRef,useState} from 'react';
import type {Take} from '../../../packages/core/public/video.ts';
import {assetUrl} from './assetClient.ts';

export function TakeComparison({takes,disabled,select}:{takes:Take[];disabled:boolean;select:(id:string)=>void}){
  const ready=takes.filter(t=>t.output&&t.status==='ready');
  const [pair,set]=useState<string[]>([]);
  const [limit,range]=useState(0),[clock,position]=useState(0),[playing,play]=useState(false);
  const [error,warn]=useState('');
  const panel=useRef<HTMLDialogElement>(null);
  const movies=()=>Array.from(panel.current?.querySelectorAll('video')??[]);
  function pause(){movies().forEach(v=>v.pause());play(false);}
  function seek(at:number){
    position(at);
    movies().forEach(v=>{if(Number.isFinite(v.duration))v.currentTime=at;});
  }
  function duration(){
    const lengths=movies().map(v=>v.duration);
    if(lengths.length===2&&lengths.every(n=>Number.isFinite(n)&&n>0))range(Math.min(...lengths));
  }
  useEffect(()=>{
    if(!pair.length)return;
    panel.current?.showModal();
    warn('');range(0);seek(0);duration();
  },[pair]);
  function sync(){
    const [a,b]=movies();
    if(!a||!b||!playing)return;
    if(a.currentTime>=limit||a.ended||b.ended){pause();seek(limit);return;}
    if(Math.abs(a.currentTime-b.currentTime)>.09)b.currentTime=a.currentTime;
    position(a.currentTime);
  }
  async function toggle(){
    if(playing){pause();return;}
    if(clock>=limit-.025)seek(0);
    try{
      play(true);
      await Promise.all(movies().map(v=>v.play()));
    }catch{pause();warn('无法同步播放，请检查这两个版本能否单独播放');}
  }
  if(ready.length<2)return null;
  return <><button onClick={()=>{
    const a=ready.find(t=>t.selected)??ready.at(-2)!;
    set([a.id,ready.findLast(t=>t.id!==a.id)!.id]);
  }}>A/B 同步对比</button>
    {pair.length===2&&<dialog className="va-frame-view" ref={panel} onClose={()=>{pause();set([]);}}>
      <div className="va-line"><b>原片对比 · 静音 · 共同片长 {limit.toFixed(2)} 秒</b>
        <button onClick={()=>panel.current?.close()}>关闭对比</button></div>
      <div className="va-frame-grid">{pair.map((id,i)=>{
        const t=ready.find(v=>v.id===id);
        return t&&<figure key={i}>
          <video key={id} muted playsInline preload="auto" src={assetUrl(t.output!)} onLoadedMetadata={duration}
            onTimeUpdate={i===0?sync:undefined} onEnded={()=>{pause();seek(limit);}}
            onError={()=>{pause();warn('读取视频失败，请检查素材');}}/>
          <figcaption className="va-line">
            <label>{i?'B':'A'} <select aria-label={i?'B 版本':'A 版本'} value={id} onChange={e=>{
              pause();set(pair.map((v,j)=>i===j?e.target.value:v));
            }}>{ready.map(v=><option key={v.id} value={v.id} disabled={pair[1-i]===v.id}>版本 {takes.indexOf(v)+1} · {v.engine}</option>)}</select></label>
            <button disabled={disabled||t.selected} onClick={()=>{pause();panel.current?.close();select(id);}}>{t.selected?'已选用':'选用此版'}</button>
          </figcaption>
        </figure>;
      })}</div>
      <div className="va-line">
        <button disabled={!limit} onClick={()=>void toggle()}>{playing?'暂停对比':'同步播放'}</button>
        <input aria-label="同步查看位置" type="range" step=".01" min="0" max={limit} value={clock} onChange={e=>{pause();seek(+e.target.value);}}/>
        <output>{clock.toFixed(2)} 秒</output>
      </div>
      {error&&<p role="alert">{error}</p>}
    </dialog>}
  </>;
}

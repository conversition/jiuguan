/** Authenticated fetch keeps bearer/cookie handling in the existing API client. */
export function createVoicePlayback(load: (assetId: string) => Promise<Blob>, audio: HTMLAudioElement) {
  let url: string | null = null;
  let generation = 0;
  let paused = false;
  let playAttempt = 0;
  let cancelSeek:(()=>void)|undefined;
  function stop() {
    cancelSeek?.();
    generation++;
    playAttempt++;
    paused = false;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (url) URL.revokeObjectURL(url);
    url = null;
  }
  return {
    ownsSource() { return !!url && audio.currentSrc===url && audio.getAttribute('src')===url; },
    async play(assetId: string, fraction=0, offsetSeconds?:()=>number, prepareOnly=false) {
      stop();
      const current = generation;
      let blob:Blob;
      try { blob=await load(assetId); }
      catch(error){if(generation!==current)return;throw error;}
      if (generation !== current) return;
      url = URL.createObjectURL(blob);
      try {
        audio.src = url;
        if(fraction>0||offsetSeconds||prepareOnly) {
          // Never start from zero while waiting for metadata on a mid-act seek.
          if(audio.readyState<1)await new Promise<void>((resolve,reject)=>{
            function clear(){
              audio.removeEventListener('loadedmetadata',ready);
              audio.removeEventListener('error',error);
              cancelSeek=undefined;
            }
            function ready(){clear();resolve();}
            function error(){clear();reject(Error('音频元数据不可用'));}
            cancelSeek=ready;
            audio.addEventListener('loadedmetadata',ready);
            audio.addEventListener('error',error);
            audio.load();
          });
          if(generation!==current)return;
          if(!Number.isFinite(audio.duration)||audio.duration<=0)throw Error('音频时长无效');
          audio.currentTime=offsetSeconds?Math.min(audio.duration,offsetSeconds()):audio.duration*Math.min(1,fraction);
        }
      }catch(error){
        if(generation!==current)return;
        stop();throw error;
      }
      if (paused||prepareOnly) return;
      const attempt = ++playAttempt;
      try { await audio.play(); } catch (error) {
        // A pause/stop can reject a pending browser play promise. It must not
        // discard the paused clip or stop a subsequently selected clip.
        if (generation !== current || playAttempt !== attempt || paused) return;
        stop(); throw error;
      }
    },
    pause() { paused = true; playAttempt++; audio.pause(); },
    async resume() {
      paused = false; const current = generation, attempt = ++playAttempt;
      if (!url || cancelSeek) return;
      try { await audio.play(); } catch (error) {
        if (generation !== current || playAttempt !== attempt || paused) return;
        throw error;
      }
    },
    stop,
    dispose: stop,
  };
}

import {minSpeechRate,maxSpeechRate} from '../../../packages/core/public/audio-windows.ts';
import type {Window as AudioWindow} from './screenplaySync.ts';

// Audio is the clock while a spoken window is active. Stage directions and
// unavailable segments advance in wall time, including gaps between lines.
export function stageClock(audio:HTMLAudioElement,load:(segment?:number)=>Promise<Blob>,
  windows:AudioWindow[],start:number,duration:number,tick:(ms:number)=>void,failed:()=>void,
  motion?:(moving:boolean)=>void,makeAudio=()=>new Audio()){
  type Track={window:AudioWindow;el:HTMLAudioElement;player:ReturnType<typeof createVoicePlayback>;ready:boolean;starting:boolean};
  const tracks=new Map<number,Track>();
  let ms=start,last=performance.now(),progress=last,disposed=false,silent=false;
  function remove(i:number,t:Track){
    tracks.delete(i);t.el.onerror=null;t.player.dispose();
  }
  function fallback(){
    if(disposed||silent)return;
    silent=true;tracks.forEach((t,i)=>remove(i,t));failed();
  }
  function attach(i:number,w:AudioWindow){
    const el=tracks.size?makeAudio():audio;
    const player=createVoicePlayback(()=>load(w.segment),el);
    const t:Track={window:w,el,player,ready:false,starting:false};
    tracks.set(i,t);el.onerror=fallback;el.muted=audio.muted;
    const fraction=w.from+(w.to-w.from)*(ms-w.start)/(w.end-w.start);
    void player.play('window',fraction,undefined,true).then(()=>{
      if(tracks.get(i)!==t)return;
      el.playbackRate=Math.min(maxSpeechRate,Math.max(minSpeechRate,el.duration*1000*(w.to-w.from)/(w.end-w.start)));
      t.ready=true;
    }).catch(fallback);
  }
  const timer=setInterval(()=>{
    if(disposed)return;
    const now=performance.now(),elapsed=now-last;last=now;
    const prior=ms;
    let next=duration,waiting=false;
    tracks.forEach((t,i)=>{if(ms>=t.window.end)remove(i,t);});
    if(!silent)windows.forEach((w,i)=>{
      if(w.start>ms){next=Math.min(next,w.start);return;}
      if(ms>=w.end)return;
      next=Math.min(next,w.end);
      if(!tracks.has(i)){
        if(w.waiting)waiting=true;
        else attach(i,w);
      }
    });
    const live=[...tracks.values()];
    const blocked=waiting||live.some(t=>!t.ready||t.el.readyState<2||t.el.seeking);
    if(blocked){
      for(const t of live)if(!t.el.paused)t.player.pause();
    }else if(live.length){
      for(const t of live){
        const {window:w,el}=t;
        const at=el.ended?w.end:w.start+(w.end-w.start)*(el.currentTime/el.duration-w.from)/(w.to-w.from);
        next=Math.min(next,at);
        if(at>ms+65){if(!el.paused)t.player.pause();}
        else if(el.paused&&!el.ended&&!t.starting){
          t.starting=true;
          void t.player.resume().catch(fallback).finally(()=>{t.starting=false;});
        }
      }
      if(Number.isFinite(next))ms=Math.max(ms,next);
    }else ms=Math.min(next,ms+elapsed);
    if(ms>prior)progress=now;
    else if(waiting)progress=now; // The stage polls queued segments and owns cancellation.
    else if(now-progress>15000)fallback();
    motion?.(ms>prior);
    tick(ms);
    for(const t of live)t.el.muted=audio.muted;
    if(ms>=duration)dispose();
  },30);
  function dispose(){
    disposed=true;clearInterval(timer);tracks.forEach((t,i)=>remove(i,t));motion?.(false);
  }
  return dispose;
}

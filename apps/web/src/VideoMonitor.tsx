import React,{useEffect,useState} from 'react';
import type {GpuMeter,Take,RenderProgress} from '../../../packages/core/public/video.ts';
import {authFetch} from './authClient.ts';

export function NodeMeter({event:p}:{event:RenderProgress}){
  return <span className="va-node-meter">
    {p.stage}{p.frame?' · 第 '+p.frame+'/'+p.frames+' 帧':''}
    {p.node&&<> · #{p.node} {p.name}</>}
    {p.max!==undefined&&<>　{p.value}/{p.max} <progress aria-label="节点进度" value={p.value} max={p.max}/></>}
    {p.connected===false&&' · 节点连接中断，等待回执'}
  </span>;
}
export function VideoMonitor({takes}:{takes:Take[]}){
  const [meter,set]=useState<GpuMeter>();
  const current=takes.find(t=>t.progress&&t.progress.stage!=='等待 GPU');
  const waiting=takes.filter(t=>t.progress?.stage==='等待 GPU').length;
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function read(){
      try{
        const response=await authFetch('/api/media?monitor=1',{signal:controller.signal});
        const sample=await response.json() as GpuMeter;
        if(!controller.signal.aborted)set(response.ok&&Array.isArray(sample.devices)?sample:{online:false,at:Date.now(),devices:[]});
      }catch{if(!controller.signal.aborted)set({online:false,at:Date.now(),devices:[]});}
      if(!controller.signal.aborted)timer=setTimeout(read,document.hidden?12000:3500);
    }
    void read();return ()=>{controller.abort();clearTimeout(timer);};
  },[]);
  return <div className="va-monitor-bar">
    <b>ComfyUI</b>
    {!meter?'正在连接…':!meter.online?'未连接':!meter.devices.length?'显存数据不可用':meter.devices.map(g=>
      <span key={g.index}>GPU {g.index}　整卡已用 {(g.usedMiB/1024).toFixed(1)} / {(g.totalMiB/1024).toFixed(1)} GiB
        <meter aria-label={'GPU '+g.index+' 显存占用'} min={0} max={g.totalMiB} value={g.usedMiB}/> 可用 {(g.freeMiB/1024).toFixed(1)} GiB</span>)}
    {meter?.queue!==undefined&&<>服务队列 {meter.queue}</>}
    {!!waiting&&<>本幕等待 {waiting}</>}
    {current?.progress&&<NodeMeter event={current.progress}/>}
  </div>;
}

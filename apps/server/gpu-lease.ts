import {setTimeout as delay} from 'node:timers/promises';
import {VoiceGpuGate} from './voice/gpu-gate.ts';
import {ensure} from './media-assets.ts';

// One FIFO for all callers. A failed teardown must be retried before the next admission.
export class GpuLease extends VoiceGpuGate {
  private drain?:()=>Promise<void>;
  private deferred?:()=>Promise<void>;
  constructor(recover?:ConstructorParameters<typeof VoiceGpuGate>[0]){
    super(async options=>{
      if(this.drain){await this.drain();this.drain=undefined;}
      if(!options.visual&&this.deferred){await this.deferred();this.deferred=undefined;}
      await recover?.(options);
    });
  }
  visual<T>(prepare:()=>Promise<void>,release:()=>Promise<void>,work:()=>Promise<T>,signal?:AbortSignal,deferRelease?:()=>Promise<void>){
    return this.run(async()=>{
      this.drain=release;
      try{
        await prepare();
        signal?.throwIfAborted();
        if(deferRelease)this.deferred=deferRelease;
        return await work();
      }finally{await release();this.drain=undefined;}
    },signal,{visual:true});
  }
}
const comfyCall=(port:number,path:string,body?:object)=>fetch('http://127.0.0.1:'+port+path,{redirect:'error',signal:AbortSignal.timeout(5000),
  ...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
export async function comfyIdle(port:number){
  for(let i=0;i<60;i++){
    try{
      const response=await comfyCall(port,'/queue');
      ensure(response.ok);
      const q=await response.json() as {queue_running:unknown[];queue_pending:unknown[]};
      if(q.queue_pending.length===0&&q.queue_running.length===0)return;
    }catch(error){
      const code=(error as {cause?:{code?:string}}).cause?.code;
      if(code==='ECONNREFUSED')return;
      if(code!=='ECONNRESET')throw error;
    }
    await delay(500);
  }
  ensure(false,'ComfyUI 队列尚未空闲，请等待当前任务完成后重试');
}
export async function freeComfy(port:number,preparing=false){
  let requested=false,idle=0,refused=0;
  for(let i=0;i<60;i++){
    try{
      const response=await comfyCall(port,'/queue');
      ensure(response.ok);
      const q=await response.json() as {queue_running:unknown[];queue_pending:unknown[]};
      if(q.queue_pending.length===0&&q.queue_running.length===0){
        if(!requested){
          ensure((await comfyCall(port,'/free',{unload_models:true,free_memory:true})).ok,'ComfyUI 显存释放失败');
          requested=true;
        }else{
          const stats=await comfyCall(port,'/system_stats');ensure(stats.ok);
          const {devices}=await stats.json() as {devices:{type:string;vram_free:number;vram_total:number;torch_vram_total:number}[]};
          const gpu=devices.find(d=>d.type==='cuda');
          // Comfy reports torch reserved bytes separately from system-wide free VRAM.
          // VoiceStudio may still be resident during the initial queue check.
          const available=gpu&&gpu.vram_total>0&&gpu.vram_free>0&&(preparing||gpu.vram_free>=gpu.vram_total/2);
          idle=available&&gpu.torch_vram_total>=0&&gpu.torch_vram_total<=256*1024**2?idle+1:0;
          if(idle>=2)return;
        }
      }else{requested=false;idle=0;}
      refused=0;
    }catch(error){
      const code=(error as {cause?:{code?:string}}).cause?.code;
      if(code==='ECONNRESET'){refused=idle=0;await delay(500);continue;}
      if(code!=='ECONNREFUSED')throw error;
      idle=0;if(++refused>=2)return;
    }
    await delay(500);
  }
  ensure(false,'ComfyUI 队列或显存尚未释放，请等待后重试');
}

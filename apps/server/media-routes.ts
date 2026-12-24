import {resolve} from 'node:path';
import {gpuMeter} from './comfy-service.ts';
import {comfyPort} from './comfy-bridge.ts';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {delimiter} from 'node:path';
import {z} from 'zod';
import {categories} from '../../packages/core/public/video.ts';
import {h3Template,inspectH3} from './comfy-h3.ts';
import {MediaError} from './media-assets.ts';
import type {VideoRunner} from './video-runner.ts';

const kind=z.enum(categories);
const character=z.string().trim().min(1).max(100).optional();
const command=z.discriminatedUnion('action',[
  z.object({action:z.literal('scan'),path:z.string().max(512),category:kind,characterKey:character}),
  z.object({action:z.literal('portrait'),scope:z.enum(['name','id']).optional(),id:z.string().uuid(),key:z.string().min(1).max(100)}),
  z.object({action:z.literal('key'),value:z.string()})
]);
export async function mediaRoute(runner:VideoRunner,req:IncomingMessage,res:ServerResponse,path:string,url:URL,
  read:()=>Promise<unknown>,send:(value:unknown,status?:number)=>void){
  res.setHeader('Cache-Control','no-store');
  try{
    const {assets,key}=runner;
    if(path==='/api/video'||path==='/api/video/draft'||path==='/api/video/state'){
      const body=await read();
      const {action}=z.object({action:z.string()}).parse(body);
      const state=path.endsWith('/state'),draft=path.endsWith('/draft');
      if(state)z.enum(['state','filmState','filmProbe','filmStatus','filmTimeline']).parse(action);
      else if(draft)z.enum(['draft','filmSave','filmCancel']).parse(action);
      else if(action.startsWith('film'))z.literal('filmRender').parse(action);
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      res.once('close',cancel);
      try{
        if(action.startsWith('film'))return send(await runner.film.command(body,controller.signal));
        return send(await runner.command(body,controller.signal));
      }
      finally{res.off('close',cancel);}
    }
    if(path==='/api/media/upload'){
      const q=url.searchParams;
      const item=await assets.put(q.get('name')??'',kind.parse(q.get('category')),req,{characterKey:character.parse(q.get('characterKey')||undefined)});
      return send({asset:item});
    }
    if(path!=='/api/media'){assets.stream(z.string().uuid().parse(path.split('/').at(-1)),req,res);return;}
    if(req.method==='GET'){
      if(url.searchParams.has('monitor'))return send(await gpuMeter(comfyPort(resolve('art-library'))));
      if(url.searchParams.has('inspect')){
        let nodes={h3:'无法连接，请检查服务',anime:'无法连接，请检查服务'};
        try{nodes=await inspectH3(comfyPort(resolve('art-library')));}catch{}
        return send({...nodes,ffmpeg:runner.ffmpegReady(),key:key.isLocked()?'凭据封锁':key.available()?'已保存':'未配置'});
      }
      let valid=true;
      try{h3Template();}catch{valid=false;}
      const page=url.searchParams.has('tab')?assets.page(
        z.coerce.number().int().min(0).max(5).parse(url.searchParams.get('tab')),
        z.string().max(256).parse(url.searchParams.get('q')??''),
        z.coerce.number().int().positive().parse(url.searchParams.get('before')??Number.MAX_SAFE_INTEGER)
      ):{assets:assets.list()};
      return send({...page,hasKey:key.available(),template:process.env.JG_H3_TEMPLATE||'未配置 JG_H3_TEMPLATE',valid});
    }
    const body=command.parse(await read());
    if(body.action==='scan'){
      const roots=(process.env.JG_MEDIA_ROOTS??'').split(delimiter).filter(Boolean);
      return send({count:await assets.scan(body.path,body.category,roots,body.characterKey)});
    }
    if(body.action==='key')key.save(body.value);
    else assets.portrait(body.id,body.key,body.scope);
    send({});
  }catch(e){
    if(!res.headersSent)send({error:e instanceof MediaError?e.message:e instanceof z.ZodError?'请检查素材和版本参数':'无法处理，请检查本机路径、文件格式和剧本版本'},400);
  }
}

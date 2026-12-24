import type {FilmRequest} from '../../../packages/core/public/film.ts';
import type {Asset,Category} from '../../../packages/core/public/video.ts';
export const assetUrl=(id:string)=>'/api/media/'+encodeURIComponent(id);
export function assetClient(request:(url:string,init?:RequestInit)=>Promise<Response>){
  async function call<T>(url:string,init?:RequestInit):Promise<T>{
    const res=await request(url,init);
    const result=await res.json().catch(()=>null);
    if(!res.ok||!result)throw Error(typeof result?.error==='string'?result.error:result?.error?.message??'视觉资产不可用，请使用本机管理员入口');
    return result;
  }
  const post=<T>(url:string,data:unknown)=>call<T>(url,{method:'POST',keepalive:(data as {action?:string})?.action==='draft'&&JSON.stringify(data).length<15000,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  return {
    inspect:()=>call<{h3:string;anime:string;ffmpeg:boolean;key:string}>('/api/media?inspect=1'),
    list:(tab?:number,q='',before?:number)=>call<{assets:Asset[];nextBefore?:number;hasKey:boolean;template:string;valid:boolean}>(
      '/api/media'+(tab===undefined?'':'?'+new URLSearchParams({tab:String(tab),q,...(before?{before:String(before)}:{})}))),
    update:(data:unknown)=>post<{count?:number}>('/api/media',data),
    upload:(file:File,category:Category,characterKey:string)=>call<{asset:Asset}>('/api/media/upload?'+new URLSearchParams({name:file.name,category,characterKey}),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file}),
    rewrite:<T>(body:unknown,signal:AbortSignal)=>call<T>('/api/video',{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
    video:<T>(body:{action:string;[key:string]:unknown})=>post<T>(videoPath(body.action),body),
    film:<T>(body:FilmRequest,signal?:AbortSignal)=>call<T>(videoPath(body.action),
      {method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  };
}
function videoPath(action:string){
  if(['state','filmState','filmProbe','filmStatus','filmTimeline'].includes(action))return '/api/video/state';
  if(['draft','filmSave','filmCancel'].includes(action))return '/api/video/draft';
  return '/api/video';
}

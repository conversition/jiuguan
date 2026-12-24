import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,renameSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import type {Take} from '../../packages/core/public/video.ts';
import {ensure,MediaError} from './media-assets.ts';

const endpoint='https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks';
export class ArkKey {
  constructor(private file:string,private locked=()=>!['','0','off','no','false'].includes((process.env.JG_TEST_CREDENTIAL_LOCKDOWN??'').trim().toLowerCase())){}
  private protect(value:string,encrypt:boolean){
    ensure(!this.locked(),'测试模式已禁用凭据');
    const input=encrypt?'[Text.Encoding]::UTF8.GetBytes($s)':'[Convert]::FromBase64String($s)';
    const output=encrypt?'[Convert]::ToBase64String($b)':'[Text.Encoding]::UTF8.GetString($b)';
    const cmd="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); "+
      '$b=[Security.Cryptography.ProtectedData]::'+(encrypt?'Protect':'Unprotect')+'(('+input+'),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write('+output+')';
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',cmd],{windowsHide:true,input:value,encoding:'utf8',timeout:10000});
    ensure(r.status===0&&r.stdout,'当前账户无法使用 Windows DPAPI，请设置 JG_SEEDANCE_API_KEY');return r.stdout;
  }
  save(value:string){
    ensure(/^[!-~]{8,512}$/.test(value),'API Key 格式无效');
    const cipher=this.protect(value,true);
    const tmp=this.file+'.'+randomUUID();
    writeFileSync(tmp,cipher,{flag:'wx',mode:0o600});renameSync(tmp,this.file);
  }
  isLocked(){return this.locked();}
  available(){return !this.locked()&&!!(process.env.JG_SEEDANCE_API_KEY||existsSync(this.file));}
  read(){
    ensure(this.available(),'请先在视觉资产库设置火山引擎 API Key');
    return process.env.JG_SEEDANCE_API_KEY||this.protect(readFileSync(this.file,'utf8'),false);
  }
}
type Ref={role?:'first'|'last'|'reference';name:string;mime:string;bytes:Buffer;durationMs?:number};
export function seedancePayload(t:Take,refs:Ref[]){
  ensure(t.engine!=='h3'&&refs.length<=8&&t.duration>0&&t.duration<=15000&&t.prompt.trim());
  const frames=refs.some(r=>r.role==='first'||r.role==='last');
  if(frames)ensure(refs.every(r=>r.mime.startsWith('image/')&&(r.role==='first'||r.role==='last')) &&
    refs.filter(r=>r.role==='first').length===1 && refs.length<=2,'首尾帧与多参考不能混用');
  ensure(t.engine!=='fast'||t.resolution!=='1080p','Fast 最高支持 720p');
  const counts={image:0,video:0,audio:0},labels={image:'图片',video:'视频',audio:'音频'};
  const prefix:string[]=[];
  let audio=0;
  const content=refs.map(r=>{
    const kind=r.mime.split('/')[0] as keyof typeof counts;
    ensure(Object.hasOwn(labels,kind)&&r.bytes.length);
    if(kind==='audio'){audio+=r.durationMs??Infinity;ensure(audio<=15000,'音频参考合计不能超过 15 秒');}
    if(!frames)prefix.push('"'+r.name.replace(/["@\r\n]/g,'')+'"@'+labels[kind]+(++counts[kind]));
    const type=kind+'_url';
    return {type,role:frames?(r.role==='first'?'first_frame':'last_frame'):'reference_'+kind,[type]:{url:'data:'+r.mime+';base64,'+r.bytes.toString('base64')}};
  });
  ensure(!counts.audio||counts.video||counts.image,'有参考音频时请同时添加画面');
  return {model:'doubao-seedance-2-0'+(t.engine==='fast'?'-fast':'')+'-260128',ratio:t.ratio,resolution:t.resolution,
    duration:Math.max(5,Math.ceil(t.duration/1000)),generate_audio:true,watermark:false,
    content:[{type:'text',text:[...prefix,t.prompt].join(' ')},...content]};
}
export class Seedance {
  constructor(private key:()=>string,private request:typeof fetch=fetch){}
  private async call(method:string,id:string,signal:AbortSignal,body?:unknown){
    ensure(!id||/^[\w-]{1,180}$/.test(id));
    const response=await this.request(endpoint+(id?'/'+id:''),{method,signal:AbortSignal.any([signal,AbortSignal.timeout(90000)]),
      headers:{Authorization:'Bearer '+this.key(),'Content-Type':'application/json'},redirect:'error',body:JSON.stringify(body)});
    if(response.status>=500||response.status===429)throw Error('busy');
    ensure(response.ok,[401,403].includes(response.status)?'请检查 Seedance API Key 和模型权限':'Seedance 拒绝请求，请检查参考素材和模型参数 ('+response.status+')');
    return method==='DELETE'?{}:await response.json() as {id?:string;status?:string;content?:{video_url?:string}};
  }
  async run(t:Take,refs:Ref[],persist:()=>void,signal:AbortSignal){
    try{
      if(!t.remote){
        const {id}=await this.call('POST','',signal,seedancePayload(t,refs));
        ensure(id&&/^[\w-]{1,180}$/.test(id),'云端未返回任务编号');
        t.remote=id;persist();
      }
      for(let i=0;i<28800;i++){
        signal.throwIfAborted();
        try{
          const result=await this.call('GET',t.remote,signal);
          ensure(!['failed','cancelled','expired'].includes(result.status??''),'云端任务失败或已过期，可恢复快照重试');
          if(result.status==='succeeded'){
            ensure(result.content?.video_url,'云端任务缺少成片地址');
            const url=new URL(result.content?.video_url??'');
            ensure(url.protocol==='https:'&&/\.(volces\.com|byteplus\.com|bytedance\.com|volcengineapi\.com)$/.test(url.hostname),'云端视频地址无效');
            const r=await this.request(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(180000)])});
            ensure(r.ok&&r.body,'云端视频下载失败');return r.body;
          }
        }catch(e){if(e instanceof MediaError)throw e;}
        await delay(3000,undefined,{signal});
      }
      throw new MediaError('云端等待超时');
    }finally{
      if(signal.aborted&&t.remote)await this.call('DELETE',t.remote,AbortSignal.timeout(8000)).catch(()=>{throw new MediaError('本机已停止等待，云端未确认取消，请检查火山方舟任务');});
    }
  }
}

export function wavDuration(bytes:Buffer){
  ensure(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WAVE');
  let rate=0,align=0,size=0;
  const end=bytes.readUInt32LE(4)+8;
  ensure(end<=bytes.length);
  for(let i=12;i+8<=end;){
    const kind=bytes.toString('ascii',i,i+4),n=bytes.readUInt32LE(i+4);
    i+=8;ensure(i+n<=end);
    if(kind==='fmt '){
      ensure(n>=16&&bytes.readUInt16LE(i)===1);
      rate=bytes.readUInt32LE(i+4);align=bytes.readUInt16LE(i+12);
      ensure(align===bytes.readUInt16LE(i+2)*bytes.readUInt16LE(i+14)/8);
    }
    if(kind==='data')size+=n;
    i+=n+(n%2);
  }
  ensure(rate&&align&&size&&size%align===0,'无效的 PCM 音频');
  return size/align*1000/rate;
}

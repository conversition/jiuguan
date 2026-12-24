import type { VoicePack } from './voiceClient.ts';
export interface VoiceFolderFile {id:string;name:string;bytes:number;durationSeconds:number}
export interface VoiceFolderScan {id:string;sourceRoot:string;status:'scanning'|'ready'|'failed'|'interrupted';files:VoiceFolderFile[];createdAt:number;errorCode?:string}
type Fetcher=(path:string,init?:RequestInit)=>Promise<Response>;
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const isScan=(v:unknown):v is VoiceFolderScan=>obj(v)&&typeof v.id==='string'&&typeof v.sourceRoot==='string'&&['scanning','ready','failed','interrupted'].includes(String(v.status))&&Number.isFinite(v.createdAt)&&Array.isArray(v.files)&&v.files.every(f=>obj(f)&&typeof f.id==='string'&&typeof f.name==='string'&&Number.isSafeInteger(f.bytes)&&Number(f.bytes)>0&&typeof f.durationSeconds==='number'&&Number.isFinite(f.durationSeconds)&&f.durationSeconds>0)&&(v.errorCode===undefined||typeof v.errorCode==='string');
const messages:Record<string,string>={
  'agent-control-local-authority-required':'目录准备仅允许在本机维护界面使用。',
  'voice-folder-path-invalid':'请输入本机存在的完整文件夹路径，不支持网络共享路径或快捷链接。',
  'voice-folder-busy':'目录任务正在处理，请稍后再试。',
  'voice-folder-empty':'这个目录中没有找到支持的音频文件。',
  'voice-folder-scan-limit':'目录超过处理范围：最多 128 个音频、总计 10 GiB / 24 小时。请缩小目录后重试。',
  'voice-folder-source-changed':'原录音已变化，请重新扫描目录后选择片段。',
  'voice-folder-window-invalid':'请选择同一人的完整对白，起止范围应在文件内，长度为 6–15 秒。',
  'voice-folder-audio-invalid':'录音无法读取或片段不完整，请换一个文件或时间范围。',
  'voice-folder-reference-quality':'这段录音近乎静音或有明显削波，请选择另一段清晰的单人对白。',
  'voice-folder-audio-process-failed':'音频处理未完成，请检查本地 FFmpeg 配置或换一个文件。',
  'voice-folder-interrupted':'上次扫描因服务重启中断，请重新扫描。',
  'voice-folder-forbidden':'目录准备仅允许在本机维护界面使用。',
};
export const voiceFolderError=(code?:string)=>code&&Object.hasOwn(messages,code)?messages[code]:'目录准备暂不可用，请稍后重试。';
export function createVoiceFolderClient(fetcher:Fetcher){
  const request=async(path:string,body?:unknown)=>{const response=await fetcher(path,body===undefined?undefined:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data:unknown=await response.json().catch(()=>null);if(!response.ok){const detail=obj(data)&&obj(data.error)&&obj(data.error.details)?data.error.details:null;throw new Error(voiceFolderError(obj(data)&&typeof data.code==='string'?data.code:detail&&typeof detail.reasonCode==='string'?detail.reasonCode:undefined));}if(!obj(data))throw new Error('目录准备响应不完整');return data;};
  return {
    async list():Promise<VoiceFolderScan[]>{const data=await request('/api/voice/folders');if(!Array.isArray(data.scans)||!data.scans.every(isScan))throw new Error('目录清单响应不完整');return data.scans;},
    async start(sourceRoot:string):Promise<VoiceFolderScan>{const data=await request('/api/voice/folders',{sourceRoot});if(!isScan(data.scan))throw new Error('目录扫描响应不完整');return data.scan;},
    async reference(input:{scanId:string;fileId:string;startSeconds:number;endSeconds:number;name:string}):Promise<VoicePack>{
      const data=await request('/api/voice/folders/reference',input),pack=data.pack;
      if(!obj(pack)||typeof pack.id!=='string'||typeof pack.name!=='string'||typeof pack.referenceText!=='string'||!(typeof pack.createdAt==='number'||typeof pack.createdAt==='string'))throw new Error('参考音色响应不完整');
      return pack as VoicePack;
    },
  };
}

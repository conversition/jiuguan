import type { ArtPlanRequest,ArtOutlineShot,ArtSceneLock,ArtSceneAtmosphere,ArtCanvasDimensions, ArtRecord,ArtVisionFeedbackLoreCandidate,ArtVisionFeedbackProposal,
  SceneVisualMemo,ArtVisionFeedbackScene } from '../../../packages/core/public/art.ts';
import {authFetch} from './authClient.ts';
import type {ShotProjectionResult,ShotChangeResult} from '../../../packages/core/public/shot-projection.ts';
import type {ActShotMap,ShotGroup} from '../../../packages/core/public/shot-groups.ts';
import type {ArtPromptSet} from '../../../packages/core/public/art.ts';
import type {VideoDraft} from '../../../packages/core/public/video.ts';

export type ShotSnapshot=ShotProjectionResult & {
  revision:number;sourceDigest:string;groups:ShotGroup[];map:ActShotMap;
};
export type ShotUpdate=ShotChangeResult & {materialId?:string;updatedArtShots?:string[]};
export type ShotRewrite={candidate:string;changes:{before:string;after:string}[]};
type RewriteInput={materialId:string;clipIndex:number;cutId?:string;shot:number;prompt:string;instruction:string}
  & Partial<Pick<VideoDraft,'ratio'|'preset'>>;
export type ShotCompilation={
  group:ShotGroup;skipped:string[];failures:{shotId:string;reason:string}[];
  compiled:{shotId:string;prompts:ArtPromptSet;h3:string;warnings:string[]}[];
};
export function shotClient(scope:{url:string;partition?:'nsf'|'nsfw';revision:number;sourceDigest:string},signal:AbortSignal){
  const {url,partition,revision,sourceDigest}=scope;
  const path=(route:string)=>url+'/'+route+artPartitionQuery(partition);
  const write=<T>(route:string,body:object,method:'POST'|'PATCH'='POST')=>
    request<T>(path(route),signal,{...body,revision,sourceDigest},method);
  return {
    read:()=>request<ShotSnapshot>(path('shots'),signal),
    create:(body:object)=>write<ShotSnapshot>('groups',body),
    patch:(id:string,body:object)=>write<ShotSnapshot>('groups/'+encodeURIComponent(id),body,'PATCH'),
    compile:(body:object)=>write<ShotCompilation>('shots/compile',body),
    rewrite:(body:RewriteInput)=>write<ShotRewrite>('shots/rewrite',body),
    adopt:(body:object)=>write<ShotUpdate>('shots/adopt',body),
    sync:(body:object)=>write<ShotUpdate>('shots/sync',body),
  };
}

export type Library = {enabled:boolean; styles:(import('../../../packages/core/public/art.ts').ArtStyle & {canvas?:ArtCanvasDimensions;id:string;name:string;workflow:string;pipeline?:'moss'|'pair'|'single';rating?:'sfw'|'nsfw';stages?:string[];denoise?:number})[]; reason?:string};
export const artPartitionQuery=(partition?:'nsf'|'nsfw')=>partition?'?partition='+partition:'';
export const artStylesUrl=(sessionId:string,partition?:'nsf'|'nsfw')=>'/api/session/'+encodeURIComponent(sessionId)+'/screenplay/art/styles'+artPartitionQuery(partition);
export function distillActAtmosphere(sessionId:string,messageId:number,body:{revision:number;sourceDigest:string},signal:AbortSignal,partition?:'nsf'|'nsfw'){
  return request<ArtSceneAtmosphere>('/api/session/'+encodeURIComponent(sessionId)+'/screenplay/'+messageId+'/art/atmosphere'+artPartitionQuery(partition),signal,body);
}
export const sessionArtUrl=(sessionId:string)=>'/api/session/'+encodeURIComponent(sessionId)+'/art';
export function readSceneLock(sessionId:string,partition:SceneVisualMemo['partition']|undefined,signal:AbortSignal){
  return request<ArtSceneLock|null>(sessionArtUrl(sessionId)+'/scene-lock'+artPartitionQuery(partition),signal);
}
export function saveSceneLock(sessionId:string,partition:SceneVisualMemo['partition']|undefined,lock:ArtSceneLock,signal:AbortSignal){
  return request<ArtSceneLock>(sessionArtUrl(sessionId)+'/scene-lock'+artPartitionQuery(partition),signal,lock,'PUT');
}
export function planOutline(sessionId:string,messageId:number,body:ArtPlanRequest,signal:AbortSignal,partition?:SceneVisualMemo['partition']){
  return request<{shots:ArtOutlineShot[]}>('/api/session/'+encodeURIComponent(sessionId)+'/screenplay/'+messageId+'/art/outline'+artPartitionQuery(partition),signal,body);
}
export const isArtImage=(dataUrl:string)=>/^data:image\/(?:png|jpeg|webp);base64,/.test(dataUrl);
export const activeArt=(row:ArtRecord)=>['queued','planning','rendering'].includes(row.status);

// Fallback only when there is no gallery. Unadopted candidates stay in history.
export function bodyRecords(rows:ArtRecord[]) {
  const records=new Map<number,ArtRecord>();
  for(const row of rows) {
    if(row.kind==='body' && (!row.candidate||row.preferred) && !records.has(row.messageId))records.set(row.messageId,row);
  }
  return records;
}

const choices=new Map<string,number>();
export function galleryIndex(slot:string,count:number,advance=false,preferred=-1){
  let index=preferred>=0?preferred:choices.get(slot);
  if(index!==undefined&&index>=count)index=undefined;
  if(index===undefined)index=preferred>=0?preferred:Math.floor(Math.random()*count);
  else if(advance && count>1)index=(index+1+Math.floor(Math.random()*(count-1)))%count;
  if(choices.size>=1024&&!choices.has(slot))choices.delete(choices.keys().next().value!);
  choices.set(slot,index);
  return index;
}
export function artPools(rows:ArtRecord[]) {
  const pools=new Map<number,ArtRecord[]>();
  for(const r of rows) {
    if(r.frameRole||r.origin==='single'||r.bindingVersion===-1||r.candidate||r.status!=='succeeded'||!r.hasImage||!['body','script'].includes(r.kind))continue;
    const pool=pools.get(r.messageId)??[];
    if(!pool.some(p=>p.id===r.id))pool.push(r);
    pools.set(r.messageId,pool);
  }
  return pools;
}
export function announceArt(sessionId:string,partition:string|undefined,messageId?:number,bindingVersion?:number,deletedId?:string) {
  if(typeof window==='undefined'||typeof CustomEvent==='undefined')return;
  window.dispatchEvent(new CustomEvent('art-feed-updated',{detail:{sessionId,partition,messageId,bindingVersion,...(deletedId?{deletedId}:{})}}));
}

export function readArtModules(sessionId:string,partition:'nsf'|'nsfw'|undefined,signal:AbortSignal){
  return request<import('../../../packages/core/public/art.ts').ArtCharacterSessionState>(
    sessionArtUrl(sessionId)+'/modules'+artPartitionQuery(partition),signal);
}
export function followArt(scope:{sessionId:string;partition?:string;messageId?:number},refresh:()=>void){
  function changed(event:Event){
    const detail=(event as CustomEvent).detail;
    if(detail?.sessionId===scope.sessionId&&detail.partition===scope.partition&&(detail.deletedId||detail.messageId===undefined||detail.messageId===scope.messageId))refresh();
  }
  window.addEventListener('art-feed-updated',changed);
  return ()=>window.removeEventListener('art-feed-updated',changed);
}

export function reuseArtHistory(history:readonly ArtRecord[],cursor:number,previous?:number,current?:number){
  return previous===current&&history.some(r=>r.created===cursor)&&!history.some(r=>r.created<cursor&&activeArt(r));
}

const reasons:Record<string,string>={
  'screenplay-stale':'本幕已有新版本，请重新载入后再编辑镜头。',
  'screenplay-target-missing':'找不到对应镜头、定稿或帧素材，请刷新本幕。',
  'screenplay-input-invalid':'请核对镜头范围、片场字段和目标执行窗口。',
  'screenplay-save-required':'请先保存本幕。',
  'art-vision-unsupported':'当前模型不支持识图，请切换到支持视觉输入的模型后重试。',
  'art-vision-conflict':'请检查公开设定是否含幕后信息、格式是否有效，并等待当前回合结束。',
  'art-memo-limit':'备忘已满，请先删除不用的条目。',
  'art-vision-invalid':'识图失败，请检查图片大小、模型响应和公开内容。',
  'art-memo-invalid':'请检查备忘内容和长度。',
  'screenplay-art-not-found':'未找到要删除的配图记录',
  'screenplay-art-active':'正在规划或绘制中，请等待完成或停止后再删除',
  'screenplay-art-portrait':'该图片已设为默认立绘，请先在媒体库更换或取消后再删除',
  'screenplay-art-referenced':'该图片被视频或影片引用，请先解除引用后再删除',
  'screenplay-art-ownership':'无法安全删除配图，请检查媒体库',
  'screenplay-art-binding-conflict':'其他窗口已调整覆盖，正在刷新。请核对最新范围后再保存。',
  'screenplay-art-unavailable':'配图暂不可用，请检查画风库和本机服务配置，并刷新画风。',
  'screenplay-art-invalid':'配图参数无效，请核对画风、镜头范围与画面要求。',
  'screenplay-art-stale':'剧本、定稿或画风已变更，请刷新后重新规划。',
  'screenplay-art-busy':'本会话已有配图任务，请等它完成后再试。',
  'screenplay-art-expired':'配图计划已过期或这张图已提交，请先核对记录，再同步当前提示词生成。',
  'screenplay-art-model':'文本模型未能完成规划，请检查当前 Provider 与镜头内容。',
  'screenplay-art-render':'没有收到图片，请核对本机 ComfyUI 任务记录、模型与工作流。',
  'screenplay-art-cancelled':'配图任务已取消或超时。',
  'screenplay-art-empty':'本幕还没有可用镜头，请先选用 H3 成稿。',
  'screenplay-art-filtered':'配图内容未通过审核，请检查所选镜头与画面要求。',
};

export class ArtError extends Error {
  constructor(message:string,readonly reason?:string){super(message);}
}
export function lostArtPlan(error:unknown){
  return error instanceof ArtError&&['screenplay-art-expired','screenplay-art-stale'].includes(error.reason??'');
}
export async function request<T>(url:string,signal:AbortSignal,body?:unknown,method:'POST'|'PUT'|'PATCH'|'DELETE'='POST'):Promise<T> {
  const response=await authFetch(url,{signal,cache:'no-store',...(body
    ? {method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}
    : method==='DELETE'?{method,headers:{'Content-Type':'application/json'}}:{method:'GET'})});
  if(response.status===404 && url.split('?')[0].endsWith('/styles'))
    throw new ArtError('当前酒馆后端还没有配图接口。请先保存工作，再用原一键启动脚本重启酒馆。');
  const value=await response.json();
  if(!response.ok) {
    const reason=value?.error?.details?.reasonCode ?? value?.code;
    if(typeof value?.error==='string' && value.error && value.error!==reason)throw new ArtError(value.error,reason);
    if(typeof reason==='string' && Object.hasOwn(reasons,reason))throw new ArtError(reasons[reason],reason);
    if(typeof value?.error?.message==='string' && value.error.message)throw new ArtError(value.error.message);
    throw new ArtError('配图请求失败，请检查服务状态与访问权限。');
  }
  return value as T;
}

export type VisualScope={sessionId:string;partition:SceneVisualMemo['partition']};
export const visualUrl=(s:VisualScope,path:string)=>sessionArtUrl(s.sessionId)+'/'+path+artPartitionQuery(s.partition);
export const requestVisionFeedback=(s:VisualScope,id:string,signal:AbortSignal)=>
  request<ArtVisionFeedbackProposal&{version:string}>(visualUrl(s,encodeURIComponent(id)+'/vision-feedback'),signal,{confirm:true});
export const listSceneMemos=(s:{sessionId:string;partition?:SceneVisualMemo['partition']},signal:AbortSignal)=>
  request<SceneVisualMemo[]>(sessionArtUrl(s.sessionId)+'/scene-memos'+artPartitionQuery(s.partition),signal);
async function mutation<T>(s:VisualScope,result:Promise<T>){
  const value=await result;
  announceArt(s.sessionId,s.partition);
  return value;
}
export const saveSceneMemo=(s:VisualScope,input:ArtVisionFeedbackScene&{artId?:string;isGlobal:boolean},signal:AbortSignal)=>
  mutation(s,request<SceneVisualMemo>(visualUrl(s,'scene-memos'),signal,input));
export const patchSceneMemo=(s:VisualScope,id:string,patch:Partial<ArtVisionFeedbackScene&{active:boolean;isGlobal:boolean}>&{expectedUpdated:number},signal:AbortSignal)=>
  mutation(s,request<Pick<SceneVisualMemo,'active'|'updated'|'id'>>(visualUrl(s,'scene-memos/'+encodeURIComponent(id)),signal,patch,'PATCH'));
export const deleteSceneMemo=(s:VisualScope,id:string,signal:AbortSignal)=>
  mutation(s,request<{deleted:boolean}>(visualUrl(s,'scene-memos/'+encodeURIComponent(id)),signal,undefined,'DELETE'));
export const promoteSceneMemoToWorldbook=(s:VisualScope,id:string,input:ArtVisionFeedbackLoreCandidate&{expectedUpdated:number;expectedRevision?:string},signal:AbortSignal)=>
  mutation(s,request<Pick<SceneVisualMemo,'promotedLoreUid'|'updated'|'id'>&{revision:string;book:string;warning?:string}>(visualUrl(s,'scene-memos/'+encodeURIComponent(id)+'/promote-lorebook'),signal,input));

export async function cancelArtRender(sessionId:string,partition?:'nsf'|'nsfw',recordId?:string){
  const result=await request<{ok:true;cancelled:number;interruptedPrompts:number}>(
    sessionArtUrl(sessionId)+'/cancel'+artPartitionQuery(partition),AbortSignal.timeout(8000),{recordId});
  announceArt(sessionId,partition);
  return result;
}

export async function deleteArtRecord(sessionId:string,id:string,partition:'nsf'|'nsfw',signal:AbortSignal){
  const state=await request<{ok:true;deletedId:string}>(sessionArtUrl(sessionId)+'/'+encodeURIComponent(id)+
    artPartitionQuery(partition),signal,undefined,'DELETE');
  if(state.ok!==true||state.deletedId!==id)throw new ArtError('删除结果无效，请刷新记录。');
  announceArt(sessionId,partition,undefined,undefined,id);
  return state;
}

export const artError=(e:unknown)=>e instanceof ArtError ? e.message : '配图服务暂不可用，请检查酒馆连接。';

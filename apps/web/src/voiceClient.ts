import { voiceReadingErrorDescription } from './voiceJobPresentation.ts';

export type VoicePartition = 'nsf' | 'nsfw';
export const VOICE_DELIVERIES = ['neutral', 'gentle', 'whisper', 'excited', 'sad', 'angry'] as const;
export type VoiceDelivery = typeof VOICE_DELIVERIES[number];
export type VoicePack = { id: string; name: string; referenceText: string; createdAt: number | string; rvcModelId?: string | null; defaultDelivery?: VoiceDelivery; isDraft?:boolean; canRender?:boolean };
export type RvcCandidate = { pairedIndexId?:string;category?:string; id: string; kind: 'model' | 'index'; name: string; bytes: number };
export type RvcModel = { name?:string;category?:string;traits?:{voiceStyle:string;tags?:string[]}; id: string; modelId: string; indexId?: string; modelSha256: string };
export type VoiceCharacter = { aliases?:string[]; id: string; name: string };
export type VoiceBinding = { voiceName?:string;rvcModelId?:string|null; sessionId: string; partition: VoicePartition; characterId: string; voiceId: string; revision: number };
export type VoiceReadingSpeaker = { id:string; name:string; bound:boolean; voiceId:string|null; voiceName:string|null };
import {isPerformance,type Performance} from '../../../packages/core/public/voice-performance.ts';
export type VoiceReadingStatus = { fallbackParagraphs?:number[]; state:'ready'|'pending'|'missing'|'unavailable'; paragraphs:number[]; plansCached:number; planTotal:number;
  jobId?:string; assetId?:string; status?:string; fallbackVoiceId?:string; fallbackVoiceName?:string;
  speakers?:VoiceReadingSpeaker[]; speakersEstimated?:boolean };
export type VoiceScreenplayRef = {sourceDigest:string;revision:number};
export type VoiceSourcePreview = { digest:string; paragraphs:Array<{index:number;text:string;speaker?:string;unresolved?:boolean}>; reading?:VoiceReadingStatus };
export type VoiceSelection = {digest:string;paragraphs:number[]};
export type TtsBackend='voicestudio'|'cosyvoice_local'|'edge_tts'|'custom_openai';
export type VoiceProgress={phase:'planning'|'synthesizing'|'converting_rvc'|'mixing'|'ready';completedSegments:number;totalSegments:number;activeCharacter?:string;activeRvcModel?:string;backend?:string};
export type VoiceJob = { performance?:Performance;voiceId?:string; paragraphs?:number[];referenceIssue?:{characterId:string|null;characterName:string;voiceId:string;emotion:string;delivery:string;segmentIndex:number}; progress?:VoiceProgress; externalTts?:boolean; playbackOnly?:boolean; id: string; sessionId: string; partition: VoicePartition; messageId?:number; screenplayDigest?:string; readySegments?:number; segmentsReady?:number; screenplayParagraphs?:number[]; segmentLengths?:number[]; status: 'queued' | 'running' | 'waiting-source' | 'waiting-resource' | 'waiting-runtime' | 'ready' | 'failed' | 'cancelled' | 'obsolete'; createdAt: number | string; updatedAt: number | string; assetId?: string; errorCode?: string; planMode?: 'model' | 'rules' | 'gal'; expressionPlanned?:boolean; planFallbackReason?: string; renderVersion?: number; renderFallbacks?: string[]; automatic?:boolean; automaticPosition?:number };
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const time = (v: unknown) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const isDelivery = (v: unknown): v is VoiceDelivery => typeof v === 'string' && VOICE_DELIVERIES.includes(v as VoiceDelivery);
const isPack = (v: unknown): v is VoicePack => obj(v) && typeof v.id === 'string' && !!v.id && typeof v.name === 'string' && typeof v.referenceText === 'string' && time(v.createdAt)
  && (v.defaultDelivery === undefined || isDelivery(v.defaultDelivery)) && (v.isDraft===undefined||typeof v.isDraft==='boolean') && (v.canRender===undefined||typeof v.canRender==='boolean');
const isReadingStatus = (v: unknown): v is VoiceReadingStatus => obj(v) && ['ready','pending','missing','unavailable'].includes(String(v.state))
  && (v.fallbackParagraphs===undefined||Array.isArray(v.fallbackParagraphs)&&v.fallbackParagraphs.every(Number.isSafeInteger))
  && Array.isArray(v.paragraphs) && v.paragraphs.every(index => Number.isSafeInteger(index) && Number(index) >= 0)
  && Number.isSafeInteger(v.plansCached) && Number.isSafeInteger(v.planTotal)
  && (v.jobId === undefined || typeof v.jobId === 'string') && (v.assetId === undefined || typeof v.assetId === 'string')
  && (v.status === undefined || typeof v.status === 'string')
  && (v.fallbackVoiceId === undefined || typeof v.fallbackVoiceId === 'string')
  && (v.fallbackVoiceName === undefined || typeof v.fallbackVoiceName === 'string')
  && (v.speakersEstimated === undefined || typeof v.speakersEstimated === 'boolean')
  && (v.speakers === undefined || Array.isArray(v.speakers) && v.speakers.every(speaker => obj(speaker)
    && typeof speaker.id === 'string' && typeof speaker.name === 'string' && typeof speaker.bound === 'boolean'
    && (speaker.voiceId === null || typeof speaker.voiceId === 'string')
    && (speaker.voiceName === null || typeof speaker.voiceName === 'string')));
const count=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0;
const isJob = (v: unknown): v is VoiceJob => obj(v)
  && (v.voiceId===undefined||typeof v.voiceId==='string') && (v.performance===undefined||isPerformance(v.performance))
  && (v.paragraphs===undefined||Array.isArray(v.paragraphs)&&v.paragraphs.every(Number.isSafeInteger))
  && (v.referenceIssue===undefined||obj(v.referenceIssue)&&typeof v.referenceIssue.characterName==='string'&&Number.isSafeInteger(v.referenceIssue.segmentIndex)) && typeof v.id === 'string' && !!v.id && typeof v.sessionId === 'string' && (v.partition === 'nsf' || v.partition === 'nsfw') && ['queued', 'running', 'waiting-source', 'waiting-resource', 'waiting-runtime', 'ready', 'failed', 'cancelled', 'obsolete'].includes(String(v.status)) && time(v.createdAt) && time(v.updatedAt) && (v.assetId === undefined || typeof v.assetId === 'string') && (v.errorCode === undefined || typeof v.errorCode === 'string')
  && (v.planMode === undefined || v.planMode === 'model' || v.planMode === 'rules' || v.planMode === 'gal')
  && (v.screenplayDigest === undefined || typeof v.screenplayDigest === 'string' && v.screenplayDigest.startsWith('screenplay:v1:') && Number.isSafeInteger(v.messageId))
  && (v.playbackOnly===undefined||typeof v.playbackOnly==='boolean')
  && (v.externalTts===undefined||typeof v.externalTts==='boolean')
  && (v.progress===undefined||obj(v.progress)&&typeof v.progress.phase==='string'&&['planning','synthesizing','converting_rvc','mixing','ready'].includes(String(v.progress.phase))
    &&count(v.progress.completedSegments)&&count(v.progress.totalSegments)&&Number(v.progress.completedSegments)<=Number(v.progress.totalSegments)
    &&[v.progress.activeCharacter,v.progress.activeRvcModel,v.progress.backend].every(x=>x===undefined||typeof x==='string'))
  && (v.readySegments===undefined||count(v.readySegments))
  && (v.segmentsReady===undefined||count(v.segmentsReady))
  && (v.screenplayParagraphs===undefined||Array.isArray(v.screenplayParagraphs)&&v.screenplayParagraphs.every((n,i,all)=>count(n)&&(!i||n>all[i-1])))
  && (v.segmentLengths===undefined||Array.isArray(v.segmentLengths)&&v.segmentLengths.every(n=>count(n)&&n>0))
  && (v.planFallbackReason === undefined || typeof v.planFallbackReason === 'string')
  && (v.expressionPlanned === undefined || typeof v.expressionPlanned==='boolean')
  && (v.renderVersion === undefined || Number.isSafeInteger(v.renderVersion) && Number(v.renderVersion) >= 1)
  && (v.renderFallbacks === undefined || Array.isArray(v.renderFallbacks) && v.renderFallbacks.length<=64 && v.renderFallbacks.every(reason=>typeof reason==='string' && reason.length<=200))
  && (v.automatic === undefined || typeof v.automatic === 'boolean')
  && (v.automaticPosition === undefined || Number.isSafeInteger(v.automaticPosition) && Number(v.automaticPosition) >= 1);

async function json(fetcher: Fetcher, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetcher(path, init);
  if (!response.ok) {
    const detail: unknown = await response.json().catch(() => null);
    const messages: Record<string, string> = {
      'voice-asmr-picker-busy':'已有文件夹选择窗口打开，请先完成选择。',
      'voice-asmr-picker-unavailable':'本机 Windows 文件夹选择不可用或已超时，请粘贴绝对路径。',
      'voice-asmr-missing':'提纯任务已失效，请重新读取任务列表。',
      'voice-asmr-invalid':'请检查本机绝对路径和档案名称，目录不能包含符号链接或联接。队列已满时请稍后重试。',
      'voice-tts-config-changed':'底音设置已变化，请重新打开工坊后再试。',
      'voice-binding-conflict':'角色绑定或共用档案已更新，请刷新后再操作。',
      'voice-binding-invalid':'角色或声音档案不存在，请刷新后重选。',
      'rvc-model-missing':'模型已移除，请刷新后重选。',
      'voice-source-unavailable': '这条消息暂时无法朗读，请重新打开会话后选择已保存的回复。',
      'voice-source-stale': '朗读来源已变化，请回到当前正文或剧本重新打开朗读。',
      'voice-text-empty': '当前没有可朗读的文本，请先保存对白或旁白。',
      'voice-text-unsupported-markup': '朗读文本含有不支持的标签，请检查所选段落。',
      'voice-session-unavailable': '会话或内容分区已变化，请重新打开会话和声音工坊。',
      'voice-pack-missing': '所选声音档案已不可用，请重新选择声音。',
      'voice-request-invalid': '配音参数无效，请重新选择声音和已保存消息。',
      'voice-delivery-invalid': '请选择有效的默认语气。',
      'voice-selection-stale': '正文已经变化，请重新选择消息和段落。',
      'voice-selection-invalid': '请选择至少一个有效段落后生成朗读。',
      'voice-waiting-runtime': '请先在声音控制中启用推理，再提交多语气朗读。',
      'voice-render-v8-unavailable': '声音服务暂无法校验当前模型，请更新并重启声音服务后重试。',
      'voice-render-v10-rvc-unsupported': '试用参考与 RVC 暂不能同时使用，请先为本次朗读涉及的角色关闭 RVC，或使用已确认的声音档案。',
      'voice-render-v10-legacy-reference-unavailable': '这次朗读包含旧声音档案；该角色缺少带转写的可用参考，请补充参考后重试。',
      'voice-render-v10-alternate-cache-missing': '这次朗读的中间缓存已清理，请完整重新朗读后再换参考。',
      'voice-render-v10-language-unavailable': '可用参考的语言与档案设置不符，请检查档案的参考语言。',
      'voice-chinese-quality-unavailable': '中文试读尚未取得明确结果，请检查声音推理和 GPU 转写服务后重试。',
      'voice-chinese-quality-no-reference': '当前语气还没有通过中文试读的参考，可补充同角色的清晰录音。',
      'voice-expression-v2-needs-samples': '双维语气需要该角色有可用的多语气参考样本，请先在声音档案中保存录音。',
    };
    const nested = obj(detail) && obj(detail.error) && obj(detail.error.details) ? detail.error.details : null;
    const reasonCode = obj(detail) && typeof detail.code === 'string' ? detail.code : nested && typeof nested.reasonCode === 'string' ? nested.reasonCode : undefined;
    const message = voiceReadingErrorDescription(reasonCode) ?? (reasonCode && Object.hasOwn(messages, reasonCode) ? messages[reasonCode] : undefined);
    if(reasonCode==='voice-asmr-missing')throw Object.assign(new Error(messages[reasonCode]),{name:'AsmrMissingError'});
    throw new Error(message ?? (response.status === 404 ? '声音服务尚未启用或资源不可用' : `声音服务请求失败（${response.status}）`));
  }
  const result: unknown = await response.json();
  if (!obj(result)) throw new Error('声音服务响应不完整');
  return result;
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export type AsmrJob={
  rawAccepted?:number;
  jobId:string;profileName:string;state:'queued'|'scanning'|'clustering'|'distilling'|'verifying'|'publishing'|'ready'|'failed'|'cancelled';
  progress:{stage:string;detail:string;completed:number;total:number;clustersFound:number;acceptedCount:number;rejectedCount:number};
  skipped:Array<{bucket:string;label:string;reason:string}>;
  results:Array<{bucket:string;label:string;quality:number;mode:'instruct'|'zero_shot'}>;
  profile?:VoicePack & {defaultDelivery:VoiceDelivery;createdAt:number};
};
const asmrPath='/api/voice/asmr-distill/jobs';
function asmrJob(value:unknown,expectedId?:string):AsmrJob{
  const bad=()=>Error('提纯任务响应不完整');
  if(!obj(value)||typeof value.jobId!=='string'||!value.jobId||expectedId!==undefined&&value.jobId!==expectedId||
    typeof value.profileName!=='string'||typeof value.state!=='string'||
    !['queued','scanning','clustering','distilling','verifying','publishing','ready','failed','cancelled'].includes(value.state)||
    (value.rawAccepted!==undefined&&(!count(value.rawAccepted)||Number(value.rawAccepted)>5))||
    !obj(value.progress)||typeof value.progress.detail!=='string')throw bad();
  const p=value.progress;
  if(![p.completed,p.total,p.clustersFound,p.acceptedCount,p.rejectedCount].every(count)||
    Number(p.total)<1||Number(p.total)>5||Number(p.completed)>Number(p.total)||
    !Array.isArray(value.skipped)||!Array.isArray(value.results)||
    !value.skipped.every(x=>obj(x)&&typeof x.label==='string'&&typeof x.reason==='string'&&typeof x.bucket==='string')||
    !value.results.every(x=>obj(x)&&typeof x.label==='string'&&typeof x.bucket==='string'&&
      typeof x.quality==='number'&&x.quality>=0&&x.quality<=1&&(x.mode==='instruct'||x.mode==='zero_shot')))throw bad();
  const entries=[...value.results,...value.skipped];
  if(p.stage!==value.state||entries.length!==p.completed||value.results.length!==p.acceptedCount||
    new Set(entries.map(x=>x.bucket)).size!==entries.length||
    entries.some(x=>!['neutral','gentle','whisper','happy','sad'].includes(x.bucket))||
    value.state==='ready'&&(!value.results.length||p.completed!==p.total))throw bad();
  const profile=value.profile;
  if((value.state==='ready'||profile!==undefined)&&(!isPack(profile)||!/^voice_asmr_[a-f0-9]{32}$/.test(profile.id)||!isDelivery(profile.defaultDelivery)||
    !count(profile.createdAt)||profile.isDraft||profile.canRender!==true))throw bad();
  return value as AsmrJob;
}

export function createVoiceClient(fetcher: Fetcher) {
  return {
    async pickAsmrFolder(signal?:AbortSignal){
      const result=await json(fetcher,'/api/voice/asmr-distill/pick-folder',{...post({}),signal});
      if(result.cancelled===true)return {cancelled:true} as const;
      const {folder,suggestedName}=result;
      if(result.cancelled!==false||typeof folder!=='string'||!folder.trim()||
        typeof suggestedName!=='string'||!suggestedName.trim()||suggestedName.length>100)throw Error('文件夹选择响应不完整');
      return {cancelled:false,folder,suggestedName} as const;
    },
    async asmrJobs(signal?:AbortSignal){
      const {jobs}=await json(fetcher,asmrPath,{signal,cache:'no-store'});
      if(!Array.isArray(jobs))throw Error('无法读取提纯任务');
      return jobs.map(job=>asmrJob(job));
    },
    async startAsmr(folder:string,profileName:string,signal?:AbortSignal,mode:'dual_track'|'full_emotions'='dual_track'){
      return asmrJob((await json(fetcher,asmrPath,{...post({folder,profileName,mode}),signal})).job);
    },
    async asmrStatus(id:string,signal?:AbortSignal){
      return asmrJob((await json(fetcher,asmrPath+'/'+encodeURIComponent(id),{signal,cache:'no-store'})).job,id);
    },
    async cancelAsmr(id:string,signal?:AbortSignal){
      return asmrJob((await json(fetcher,asmrPath+'/'+encodeURIComponent(id)+'/cancel',{...post({}),signal})).job,id);
    },
    async cosyVoiceSpeakers(signal?:AbortSignal):Promise<string[]>{
      const {speakers}=await json(fetcher,'/api/voice/cosyvoice/speakers',{cache:'no-store',signal});
      if(!Array.isArray(speakers)||speakers.some(item=>typeof item!=='string'||!item.trim()))throw Error('本地声线列表无效');
      return speakers;
    },
    async backend(signal?:AbortSignal):Promise<TtsBackend>{
      const {backend}=await json(fetcher,'/api/voice/runtime?view=backend',{cache:'no-store',signal});
      if(backend!=='voicestudio'&&backend!=='cosyvoice_local'&&backend!=='edge_tts'&&backend!=='custom_openai')throw Error('底音引擎响应无效');
      return backend;
    },
    async packs(): Promise<VoicePack[]> {
      const data = await json(fetcher, '/api/voice/packs');
      if (!Array.isArray(data.packs) || !data.packs.every(isPack)) throw new Error('声音库响应不完整');
      return data.packs;
    },
    async importPack(name: string, audioBase64: string, referenceText: string): Promise<VoicePack> {
      const data = await json(fetcher, '/api/voice/packs', post({ name, audioBase64, referenceText }));
      if (!isPack(data.pack)) throw new Error('声音导入响应不完整');
      return data.pack;
    },
    async jobs(sessionId: string, partition: VoicePartition, screenplayMessageId?:number, signal?:AbortSignal): Promise<VoiceJob[]> {
      const params = new URLSearchParams({ sessionId, partition });
      if(screenplayMessageId!==undefined && (!Number.isSafeInteger(screenplayMessageId)||screenplayMessageId<1))throw Error('请选择有效幕次');
      if(screenplayMessageId)params.set('screenplayMessageId',String(screenplayMessageId));
      const data = await json(fetcher, `/api/voice/jobs?${params}`,signal?{signal}:undefined);
      if (!Array.isArray(data.jobs) || !data.jobs.every(isJob) || data.jobs.some(v => v.sessionId !== sessionId || v.partition !== partition || screenplayMessageId!==undefined && v.messageId!==screenplayMessageId)) throw new Error('配音任务响应不完整');
      return data.jobs;
    },
    async job(jobId:string,sessionId:string,partition:VoicePartition,signal?:AbortSignal):Promise<VoiceJob> {
      const data=await json(fetcher,`/api/voice/jobs/${encodeURIComponent(jobId)}`,signal?{signal}:undefined);
      if(!isJob(data.job)||data.job.id!==jobId||data.job.sessionId!==sessionId||data.job.partition!==partition)throw new Error('配音任务响应不完整');
      return data.job;
    },
    async alternate(jobId:string,segmentIndex:number,eventId:string,sessionId:string,partition:VoicePartition):Promise<VoiceJob> {
      if(!Number.isSafeInteger(segmentIndex)||segmentIndex<0||!/^alternate_[a-f0-9]{32}$/u.test(eventId))throw new Error('换参考请求无效。');
      const data=await json(fetcher,`/api/voice/jobs/${encodeURIComponent(jobId)}/alternate`,post({segmentIndex,eventId}));
      if(!isJob(data.job)||data.job.sessionId!==sessionId||data.job.partition!==partition)throw new Error('配音任务响应不完整');
      return data.job;
    },
    async source(sessionId:string,partition:VoicePartition,messageId:number,options?:{voiceId?:string;paragraphs?:number[];screenplay?:VoiceScreenplayRef;signal?:AbortSignal}):Promise<VoiceSourcePreview> {
      if(!Number.isSafeInteger(messageId)||messageId<0)throw new Error('请选择已保存的对话消息');
      const params=new URLSearchParams({sessionId,partition,messageId:String(messageId)});
      if(options?.screenplay){params.set('screenplayDigest',options.screenplay.sourceDigest);params.set('screenplayRevision',String(options.screenplay.revision));}
      if(options?.voiceId){params.set('voiceId',options.voiceId);if(options.paragraphs?.length)params.set('paragraphs',[...options.paragraphs].sort((a,b)=>a-b).join(','));}
      const data=await json(fetcher,`/api/voice/source?${params}`,options?.signal?{signal:options.signal}:undefined),source=data.source;
      if(!obj(source)||typeof source.digest!=='string'||!source.digest||!Array.isArray(source.paragraphs)||!source.paragraphs.length||source.paragraphs.some((p,i)=>!obj(p)||p.index!==i||typeof p.text!=='string'||!p.text.trim()))throw new Error('消息段落响应不完整');
      if(!!options?.screenplay!==source.digest.startsWith('screenplay:v1:')||options?.screenplay&&source.paragraphs.some(p=>typeof p.speaker!=='string'||typeof p.unresolved!=='boolean'))throw new Error('朗读来源与当前视图不一致，请更新服务后重新打开。');
      const reading=data.reading;
      if(reading!==undefined&&!isReadingStatus(reading))throw new Error('朗读状态响应不完整');
      return {...source as VoiceSourcePreview,...(reading===undefined?{}:{reading:reading as VoiceReadingStatus})};
    },
    async submit(sessionId: string, partition: VoicePartition, messageId: number, voiceId: string, selection?:VoiceSelection, expressionMode?:'dual', screenplay?:VoiceScreenplayRef,options?:{forceNew?:boolean;performance?:Performance}): Promise<{job:VoiceJob;cached:boolean}> {
      if (!Number.isSafeInteger(messageId) || messageId < 0) throw new Error('请选择已保存的对话消息');
      if(selection&&(!selection.digest||!Array.isArray(selection.paragraphs)||!selection.paragraphs.length||selection.paragraphs.some(i=>!Number.isSafeInteger(i)||i<0)||new Set(selection.paragraphs).size!==selection.paragraphs.length))throw new Error('请选择至少一个有效段落后生成朗读');
      if(expressionMode!==undefined&&expressionMode!=='dual')throw new Error('请选择有效的语气模式');
      if (!!screenplay !== !!selection?.digest.startsWith('screenplay:v1:')) throw new Error('朗读来源已变化，请重新选择段落。');
      const data = await json(fetcher, '/api/voice/jobs', post({ sessionId, partition, messageId, voiceId, ...(options?.forceNew?{forceNew:true}:{}),...(options?.performance?{performance:options.performance}:{}),...(selection?{selection}:{}),...(expressionMode?{expressionMode}:{}),
        ...(screenplay?{screenplay:{sourceDigest:screenplay.sourceDigest,revision:screenplay.revision}}:{}) }));
      if (!isJob(data.job) || data.job.sessionId !== sessionId || data.job.partition !== partition) throw new Error('配音任务响应不完整');
      if(screenplay ? data.job.screenplayDigest!==selection?.digest || data.job.messageId!==messageId : !!data.job.screenplayDigest)throw new Error('配音任务与当前朗读来源不一致，请刷新后重试。');
      if(data.cached!==undefined&&typeof data.cached!=='boolean')throw new Error('配音任务响应不完整');
      return {job:data.job,cached:data.cached===true};
    },
    async asset(assetId: string,signal?:AbortSignal): Promise<Blob> {
      const response = await fetcher(`/api/voice/assets/${encodeURIComponent(assetId)}`,signal?{signal}:undefined);
      if (!response.ok) throw new Error(`音频不可用（${response.status}）`);
      const blob = await response.blob();
      if (!blob.size || !/^audio\/(?:wav|wave|x-wav)(?:;|$)/i.test(blob.type)) throw new Error('音频格式无效');
      return blob;
    },
    async retry(jobId: string): Promise<VoiceJob> {
      const data = await json(fetcher, `/api/voice/jobs/${encodeURIComponent(jobId)}/retry`, post({}));
      if (!isJob(data.job)) throw new Error('配音任务响应不完整');
      return data.job;
    },
    async cancel(jobId: string): Promise<VoiceJob> {
      const data = await json(fetcher, `/api/voice/jobs/${encodeURIComponent(jobId)}/cancel`, post({}));
      if (!isJob(data.job) || data.job.id !== jobId) throw new Error('配音任务响应不完整');
      return data.job;
    },
    async scanRvc(): Promise<RvcCandidate[]> {
      const data=await json(fetcher,'/api/voice/rvc/candidates');
      if (!Array.isArray(data.candidates) || !data.candidates.every(c=>obj(c) && typeof c.id==='string' && (c.kind==='model'||c.kind==='index') && typeof c.name==='string' && typeof c.bytes==='number')) throw new Error('RVC 模型列表无效');
      return data.candidates as RvcCandidate[];
    },
    async rvcModels(): Promise<RvcModel[]> {
      const data=await json(fetcher,'/api/voice/rvc/models');
      if (!Array.isArray(data.models) || !data.models.every(m=>obj(m) && typeof m.id==='string' && typeof m.modelId==='string' && typeof m.modelSha256==='string')) throw new Error('RVC 登记列表无效');
      return data.models as RvcModel[];
    },
    async registerRvc(modelId:string,indexId:string|null,trusted:boolean): Promise<RvcModel> {
      if(trusted!==true)throw new Error('请先确认模型来源可信');
      const data=await json(fetcher,'/api/voice/rvc/models',post({modelId,indexId,trusted}));
      if (!obj(data.model) || typeof data.model.id!=='string' || typeof data.model.modelId!=='string' || typeof data.model.modelSha256!=='string') throw new Error('RVC 登记失败');
      return data.model as RvcModel;
    },
    async setPackRvc(packId:string,modelId:string|null,expected?:Pick<VoiceBinding,'sessionId'|'partition'|'characterId'|'revision'|'rvcModelId'>): Promise<VoicePack> {
      const data=await json(fetcher,`/api/voice/packs/${encodeURIComponent(packId)}/rvc`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({modelId,expected})});
      if (!isPack(data.pack)||data.pack.id!==packId || (data.pack.rvcModelId??null)!==modelId) throw new Error('声音配置无效');
      return data.pack;
    },
    async setPackDelivery(voiceId: string, delivery: VoiceDelivery): Promise<VoicePack> {
      if (typeof voiceId !== 'string' || !voiceId.trim() || !isDelivery(delivery)) throw new Error('请选择有效的声音档案和默认语气');
      const data = await json(fetcher, `/api/voice/packs/${encodeURIComponent(voiceId)}/delivery`, post({delivery}));
      if (!isPack(data.pack) || data.pack.id !== voiceId || (data.pack.defaultDelivery ?? 'neutral') !== delivery) throw new Error('默认语气保存响应不完整');
      return data.pack;
    },
    async bindings(sessionId: string, partition: VoicePartition, summary=false): Promise<{ bindings: VoiceBinding[]; characters: VoiceCharacter[] }> {
      const data = await json(fetcher, `/api/voice/bindings?${new URLSearchParams({sessionId,partition,...(summary?{summary:'true'}:{})})}`);
      if (!Array.isArray(data.bindings) || !Array.isArray(data.characters)
        || !data.bindings.every(b => obj(b) && b.sessionId === sessionId && b.partition === partition && typeof b.characterId === 'string' && typeof b.voiceId === 'string' && Number.isSafeInteger(b.revision) && Number(b.revision) > 0 && (b.rvcModelId==null||typeof b.rvcModelId==='string') && (b.voiceName==null||typeof b.voiceName==='string'))
        || !data.characters.every(c => obj(c) && typeof c.id === 'string' && typeof c.name === 'string' && (c.aliases===undefined||Array.isArray(c.aliases)&&c.aliases.every(a=>typeof a==='string')))) throw new Error('人物声音绑定响应不完整');
      return {bindings:data.bindings as VoiceBinding[],characters:data.characters as VoiceCharacter[]};
    },
    async unbind(sessionId:string,partition:VoicePartition,characterId:string,expectedRevision:number):Promise<void>{
      const data=await json(fetcher,'/api/voice/bindings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId,partition,characterId,voiceId:null,expectedRevision})});
      if(data.removed!==true)throw Error('解除绑定失败，请刷新后重试');
    },
    async bind(sessionId: string, partition: VoicePartition, characterId: string, voiceId: string, expectedRevision: number): Promise<VoiceBinding> {
      const data = await json(fetcher, '/api/voice/bindings', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId,partition,characterId,voiceId,expectedRevision})});
      const b = data.binding;
      if (!obj(b) || b.sessionId !== sessionId || b.partition !== partition || b.characterId !== characterId || b.voiceId !== voiceId || !Number.isSafeInteger(b.revision) || Number(b.revision) !== expectedRevision + 1) throw new Error('人物声音绑定响应不完整');
      return b as VoiceBinding;
    },
  };
}

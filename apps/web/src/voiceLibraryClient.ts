export interface VoiceLibraryProfile { id: string; name: string; referenceText: string; defaultDelivery: string; createdAt: number; rvcModelId?:string|null; isDraft?:boolean; canRender?:boolean }
export type VoiceProfileLanguageMode = 'ja-to-zh' | 'zh-to-zh';
export interface VoiceLibrarySample {
  breathClip?:boolean;
  sampleId: string; voiceId: string; revision: number; audioDigest: string; referenceText: string;
  track?:'ja-original'|'zh-refined'; language: string | null; emotion: 'neutral' | 'happy' | 'sad' | 'angry' | null;
  delivery: 'normal' | 'gentle' | 'whisper' | null;
  status: 'ready' | 'trial' | 'needs-review' | 'rejected' | 'archived'; isDefault: boolean; createdAt: number;
}
export interface AsmrSource {sampleId:string;bucket:string;candidateIndex:number;promptText:string;lastInstruct:string}
export interface VoiceLibraryPage<T> { items: T[]; nextCursor: string | null }
export interface VoiceStoragePage {voiceId:string;originalBytes:number;referenceBytes:number;sharedBytes:number;exclusiveBytes:number;unknownOwnershipBytes:number;missingAssets:number;nextCursor:string|null;pageOnly:true}
export interface VoiceStorageOverview {generated:{bytes:number;files:number;missingFiles:number;unknownFiles:number;nextCursor:string|null;pageOnly:true;ownership:'unknown'};model:{available:boolean;bytes:number;files:number;missingFiles:number;unknownFiles:number;scope:'voicestudio-two-primary-weights'};unit:'file-bytes'}
export interface RvcStoragePage {modelBytes:number;indexBytes:number;files:number;missingFiles:number;unknownFiles:number;nextCursor:string|null;pageOnly:true;ownership:'unknown';contentVerified:false;unit:'file-bytes'}
export type TrainingStoragePage = {available:false;scope:'latest-registered-preparation'} | {available:true;scope:'latest-registered-preparation';bytes:number;files:number;missingFiles:number;unknownFiles:number;nextCursor:string|null;pageOnly:true;ownership:'unknown';contentVerified:false;unit:'file-bytes'};
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nullableOneOf = (value: unknown, options: string[]) => value === null || typeof value === 'string' && options.includes(value);
const isProfile = (v: unknown): v is VoiceLibraryProfile => obj(v) && typeof v.id === 'string' && !!v.id && typeof v.name === 'string'
  && typeof v.referenceText === 'string' && typeof v.defaultDelivery === 'string' && Number.isSafeInteger(v.createdAt)
  && (v.rvcModelId===undefined || v.rvcModelId===null || typeof v.rvcModelId==='string') && (v.isDraft===undefined || typeof v.isDraft==='boolean') && (v.canRender===undefined||typeof v.canRender==='boolean');
const isSample = (v: unknown): v is VoiceLibrarySample => obj(v) && (v.track===undefined||v.track==='zh-refined'||v.track==='ja-original') && typeof v.sampleId === 'string' && !!v.sampleId && typeof v.voiceId === 'string'
  && Number.isSafeInteger(v.revision) && Number(v.revision) > 0 && typeof v.audioDigest === 'string' && /^[a-f0-9]{64}$/u.test(v.audioDigest)
  && typeof v.referenceText === 'string' && (v.language === null || typeof v.language === 'string')
  && nullableOneOf(v.emotion,['neutral','happy','sad','angry']) && nullableOneOf(v.delivery,['normal','gentle','whisper'])
  && ['ready','trial','needs-review','rejected','archived'].includes(String(v.status)) && typeof v.isDefault === 'boolean' && Number.isSafeInteger(v.createdAt);

export function createVoiceLibraryClient(fetcher: Fetcher) {
  async function mutationWithBusyRetry(path:string,init:RequestInit):Promise<Response>{
    for(let attempt=0;;attempt++){
      const response=await fetcher(path,init);
      if(response.status!==409||attempt>=19)return response;
      const body:unknown=await response.clone().json().catch(()=>null);
      const nested=obj(body)&&obj(body.error)&&obj(body.error.details)?body.error.details:null;
      const code=obj(body)&&typeof body.code==='string'?body.code:nested&&typeof nested.reasonCode==='string'?nested.reasonCode:'';
      if(code!=='voice-publication-busy')return response;
      const raw=response.headers.get('Retry-After');const seconds=raw!==null&&/^\d+$/u.test(raw.trim())?Number(raw):1;
      if(!Number.isFinite(seconds)||seconds>5)return response;
      await response.body?.cancel();
      await new Promise<void>(resolve=>setTimeout(resolve,seconds*1000));
    }
  }
  async function page<T>(path: string, check: (value: unknown) => value is T,signal?:AbortSignal): Promise<VoiceLibraryPage<T>> {
    let response: Response;
    try { response = await fetcher(path,signal?{signal,cache:'no-store'}:undefined); } catch { throw new Error('角色声音库暂不可用，请检查服务后重试。'); }
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? '没有访问角色声音库的权限。' : '角色声音库暂不可用，请检查服务后重试。');
    const data: unknown = await response.json().catch(() => null);
    if (!obj(data) || !Array.isArray(data.items) || data.items.length > 50 || !data.items.every(check)
      || !(data.nextCursor === null || typeof data.nextCursor === 'string' && data.nextCursor.length > 0 && data.nextCursor.length <= 2048))
      throw new Error('角色声音库响应不完整。');
    return {items:data.items, nextCursor:data.nextCursor as string | null};
  }
  return {
    async languageMode(voiceId:string):Promise<VoiceProfileLanguageMode>{
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/language-mode`),value:unknown=await response.json().catch(()=>null);
      if(!response.ok||!obj(value)||value.voiceId!==voiceId||(value.mode!=='ja-to-zh'&&value.mode!=='zh-to-zh'))throw new Error('声音档案语言模式暂不可用。');
      return value.mode;
    },
    async setLanguageMode(voiceId:string,mode:VoiceProfileLanguageMode,expectedMode:VoiceProfileLanguageMode):Promise<VoiceProfileLanguageMode>{
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/language-mode`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode,expectedMode})});
      const value:unknown=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(response.status===409?'设置已变化或备份正在进行，请重新打开档案。':'语言模式保存失败。');
      if(!obj(value)||value.voiceId!==voiceId||value.mode!==mode)throw new Error('语言模式响应不完整。');
      return mode;
    },
    async create(name:string):Promise<VoiceLibraryProfile>{
      const response=await mutationWithBusyRetry('/api/voice/library/profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
      const data:unknown=await response.json().catch(()=>null);
      if(!response.ok){const details=obj(data)&&obj(data.error)&&obj(data.error.details)?data.error.details:null;const reason=obj(data)&&typeof data.code==='string'?data.code:details?.reasonCode;
        if(response.status===409&&reason==='voice-publication-busy')throw new Error('声音后台正在处理，请稍后重试。');
        if(response.status===409)throw new Error('角色声音状态已变化，请刷新后重试。');throw new Error(`创建角色声音失败（HTTP ${response.status}）`);}
      if(!obj(data)||!isProfile(data.profile))throw new Error('角色声音响应不完整。');return data.profile;
    },
    async deleteProfile(voiceId:string){
      const response=await fetcher('/api/voice/library/profiles/'+encodeURIComponent(voiceId),{method:'DELETE'});
      if(!response.ok)throw Error(response.status===409?'声音任务正在处理，请稍后重试。':
        response.status===404?'声音档案已不存在。':response.status===401||response.status===403?'没有删除权限。':'删除声音档案失败。');
      const result:unknown=await response.json();
      if(!obj(result)||result.id!==voiceId||!Number.isSafeInteger(result.cleanupFailures))throw Error('删除响应不完整。');
      return {cleanupFailures:Number(result.cleanupFailures)};
    },
    async rename(profile:VoiceLibraryProfile,name:string):Promise<VoiceLibraryProfile>{
      if(!isProfile(profile)||typeof name!=='string'||!name.trim()||name.length>100)throw new Error('请输入有效的角色声音名称。');
      const response=await mutationWithBusyRetry(`/api/voice/library/profiles/${encodeURIComponent(profile.id)}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name.trim(),expectedName:profile.name})});
      const data:unknown=await response.json().catch(()=>null);
      if(!response.ok){if(response.status===409){const details=obj(data)&&obj(data.error)&&obj(data.error.details)?data.error.details:null;const reason=obj(data)&&typeof data.code==='string'?data.code:details?.reasonCode;if(reason==='voice-publication-busy')throw new Error('声音后台正在处理，请稍后重试。');throw new Error('名称已被更改或备份正在进行，请刷新后重试。');}if(response.status===401||response.status===403)throw new Error('没有修改角色声音名称的权限。');throw new Error('角色声音改名失败。');}
      if(!obj(data)||!isProfile(data.profile)||data.profile.id!==profile.id||data.profile.name!==name.trim())throw new Error('角色声音响应不完整。');return data.profile;
    },
    profiles(query = '', cursor?: string,signal?:AbortSignal) {
      const params = new URLSearchParams({limit:'50'});
      if (query.trim()) params.set('q', query.trim());
      if (cursor) params.set('cursor', cursor);
      return page(`/api/voice/library/profiles?${params}`,isProfile,signal);
    },
    async storageOverview(cursor?:string):Promise<VoiceStorageOverview>{
      const params=new URLSearchParams({limit:'50'});if(cursor)params.set('cursor',cursor);
      const response=await fetcher(`/api/voice/storage-overview?${params}`),value:unknown=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(response.status===401||response.status===403?'没有查看全局声音空间的权限。':'空间概览暂不可用。');
      if(!obj(value)||!obj(value.generated)||!obj(value.model)||value.unit!=='file-bytes'||value.generated.pageOnly!==true||value.generated.ownership!=='unknown'
        ||!['bytes','files','missingFiles','unknownFiles'].every(key=>Number.isSafeInteger((value.generated as Record<string,unknown>)[key])&&Number((value.generated as Record<string,unknown>)[key])>=0)
        ||!(value.generated.nextCursor===null||typeof value.generated.nextCursor==='string'&&value.generated.nextCursor.length<=512)
        ||typeof value.model.available!=='boolean'||value.model.scope!=='voicestudio-two-primary-weights'
        ||!['bytes','files','missingFiles','unknownFiles'].every(key=>Number.isSafeInteger((value.model as Record<string,unknown>)[key])&&Number((value.model as Record<string,unknown>)[key])>=0))throw new Error('空间概览响应不完整。');
      return value as unknown as VoiceStorageOverview;
    },
    async rvcStorage(cursor?:string):Promise<RvcStoragePage>{
      const params=new URLSearchParams({limit:'50'});if(cursor)params.set('cursor',cursor);
      const response=await fetcher(`/api/voice/rvc/storage?${params}`),value:unknown=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(response.status===401||response.status===403?'没有查看 RVC 空间的权限。':'RVC 空间统计暂不可用。');
      if(!obj(value)||value.pageOnly!==true||value.ownership!=='unknown'||value.contentVerified!==false||value.unit!=='file-bytes'
        ||!['modelBytes','indexBytes','files','missingFiles','unknownFiles'].every(key=>Number.isSafeInteger(value[key])&&Number(value[key])>=0)
        ||!(value.nextCursor===null||typeof value.nextCursor==='string'&&value.nextCursor.length<=100))throw new Error('RVC 空间统计响应不完整。');
      return value as unknown as RvcStoragePage;
    },
    async trainingStorage(cursor?:string):Promise<TrainingStoragePage>{
      const params=new URLSearchParams({limit:'50'});if(cursor)params.set('cursor',cursor);
      const response=await fetcher(`/api/voice/training/storage?${params}`),value:unknown=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(response.status===401||response.status===403?'没有查看训练准备空间的权限。':response.status===409?'训练准备记录已变化，请重新查看。':'训练准备空间统计暂不可用。');
      if(!obj(value)||value.scope!=='latest-registered-preparation'||typeof value.available!=='boolean')throw new Error('训练准备空间响应不完整。');
      if(value.available&&(value.pageOnly!==true||value.ownership!=='unknown'||value.contentVerified!==false||value.unit!=='file-bytes'
        ||!['bytes','files','missingFiles','unknownFiles'].every(key=>Number.isSafeInteger(value[key])&&Number(value[key])>=0)
        ||!(value.nextCursor===null||typeof value.nextCursor==='string'&&value.nextCursor.length<=512)))throw new Error('训练准备空间响应不完整。');
      return value as unknown as TrainingStoragePage;
    },
    async storage(voiceId:string,cursor?:string):Promise<VoiceStoragePage> {
      if(!voiceId)throw new Error('请选择角色声音。');const params=new URLSearchParams({limit:'100'});if(cursor)params.set('cursor',cursor);
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/storage?${params}`);
      const value:unknown=await response.json().catch(()=>null);
      if(!response.ok)throw new Error(obj(value)&&typeof value.error==='string'?value.error:'空间统计暂不可用。');
      if(!obj(value)||value.voiceId!==voiceId||value.pageOnly!==true||!['originalBytes','referenceBytes','sharedBytes','exclusiveBytes','unknownOwnershipBytes','missingAssets'].every(k=>Number.isSafeInteger(value[k])&&Number(value[k])>=0)||!(value.nextCursor===null||typeof value.nextCursor==='string'&&value.nextCursor.length<=256))throw new Error('空间统计响应不完整。');
      return value as unknown as VoiceStoragePage;
    },
    async samples(voiceId: string, cursor?: string) {
      if (!voiceId) throw new Error('请选择角色声音。');
      const params = new URLSearchParams({limit:'50'});
      if (cursor) params.set('cursor', cursor);
      const result = await page(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/samples?${params}`,isSample);
      if (new Set(result.items.map(s=>s.sampleId)).size!==result.items.length||
        result.items.some(sample => sample.voiceId !== voiceId||
          voiceId.startsWith('voice_asmr_')&&(sample.isDefault&&sample.language!=='zh-CN'||
            sample.language==='zh-CN'&&sample.track!=='zh-refined'||sample.language==='ja'&&sample.track!=='ja-original')))
        throw new Error('角色声音库响应不完整。');
      return result;
    },
    async asmrCandidates(voiceId:string):Promise<AsmrSource[]>{
      const res=await fetcher('/api/voice/library/profiles/'+encodeURIComponent(voiceId)+'/asmr-candidates',{cache:'no-store'});
      const data:unknown=res.ok?await res.json():null;
      const validText=(s:unknown)=>typeof s==='string'&&s.length<=512&&!!s.trim()&&!/[<>\[\]\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s.normalize('NFKC'));
      if(!obj(data)||!Array.isArray(data.candidates)||data.candidates.length>15||!data.candidates.every(c=>
        obj(c)&&typeof c.sampleId==='string'&&/^sample_[a-f0-9]{32}$/.test(c.sampleId)&&typeof c.bucket==='string'&&['neutral','gentle','whisper','happy','sad'].includes(c.bucket)&&
        typeof c.candidateIndex==='number'&&[0,1,2].includes(c.candidateIndex)&&validText(c.promptText)&&validText(c.lastInstruct))||
        new Set(data.candidates.map(c=>c.sampleId+':'+c.candidateIndex)).size!==data.candidates.length)
        throw Error('原声候选暂不可用。');
      return data.candidates;
    },
    async retouch(sample:VoiceLibrarySample,input:{candidateIndex?:number;instructText?:string;referenceText?:string},signal?:AbortSignal){
      for(const text of [input.instructText,input.referenceText]){
        if(text!==undefined&&(typeof text!=='string'||!text.trim()||text.length>512||/[<>\[\]\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text.normalize('NFKC'))))throw Error('请输入不含特殊标记的单行文本。');
      }
      if(!isSample(sample)||sample.status!=='ready'||sample.track!=='zh-refined'||sample.language!=='zh-CN'||
        !/^voice_asmr_[a-f0-9]{32}$/.test(sample.voiceId)||!/^sample_[a-f0-9]{32}$/.test(sample.sampleId)||
        (input.referenceText?.length??0)>100||input.candidateIndex!==undefined&&![0,1,2].includes(input.candidateIndex))throw Error('请检查参考文本和候选序号。');
      const path='/api/voice/library/profiles/'+encodeURIComponent(sample.voiceId)+'/samples/'+encodeURIComponent(sample.sampleId)+'/retouch';
      const res=await fetcher(path,{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({...input,expectedRevision:sample.revision})});
      const data:unknown=await res.json();
      if(!res.ok){
        const nested=obj(data)&&obj(data.error)&&obj(data.error.details)?data.error.details.reasonCode:undefined;
        if(obj(data)&&(data.code??nested)==='voice-asmr-quality')throw Error('中文回听或语速未达标，请更换候选或指令。');
        throw Error(res.status===409?'样本已更新，请重新打开。':'精修失败，请检查本机权限、原声和模型。');
      }
      if(!obj(data)||!isSample(data.sample)||data.sample.sampleId!==sample.sampleId||data.sample.voiceId!==sample.voiceId||
        data.sample.revision!==sample.revision+1||data.sample.track!=='zh-refined'||data.sample.language!=='zh-CN'||data.sample.status!=='ready')throw Error('精修响应不完整。');
      return data.sample;
    },
    async audio(voiceId: string, sampleId: string, revision: number): Promise<Blob> {
      if (!voiceId || !sampleId || !Number.isSafeInteger(revision) || revision < 1) throw new Error('录音选择无效。');
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/samples/${encodeURIComponent(sampleId)}/audio?revision=${revision}`);
      if (!response.ok) throw new Error('参考录音不可用。');
      const blob=await response.blob();
      if (!blob.size || !/^audio\/(?:wav|wave|x-wav)(?:;|$)/iu.test(blob.type)) throw new Error('参考录音格式无效。');
      return blob;
    },
    async reviewAudio(voiceId:string,sampleId:string,revision:number):Promise<Blob> {
      if(!voiceId||!sampleId||!Number.isSafeInteger(revision)||revision<1)throw new Error('录音选择无效。');
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(voiceId)}/samples/${encodeURIComponent(sampleId)}/review-audio?revision=${revision}`);
      if(!response.ok)throw new Error('待核对录音不可用。');const blob=await response.blob();
      if(!blob.size||!/^audio\/(?:wav|wave|x-wav)(?:;|$)/iu.test(blob.type))throw new Error('参考录音格式无效。');return blob;
    },
    async reviseSample(sample:VoiceLibrarySample,changes:Pick<VoiceLibrarySample,'referenceText'|'language'|'emotion'|'delivery'|'status'|'isDefault'> & {speakerConfirmed?:boolean;overlapClearConfirmed?:boolean}):Promise<VoiceLibrarySample> {
      if(!isSample(sample))throw new Error('录音选择无效。');
      const response=await fetcher(`/api/voice/library/profiles/${encodeURIComponent(sample.voiceId)}/samples/${encodeURIComponent(sample.sampleId)}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...changes,expectedRevision:sample.revision,
        ...(sample.voiceId.startsWith('voice_asmr_')?{expectedDefault:sample.isDefault}:{})})});
      const data:unknown=await response.json().catch(()=>null);
      if(!response.ok){if(response.status===409)throw new Error('样本已更改或备份正在进行，请刷新后重试。');if(response.status===401||response.status===403)throw new Error('没有修改声音样本的权限。');throw new Error('声音样本保存失败。');}
      if(!obj(data)||!isSample(data.sample)||data.sample.sampleId!==sample.sampleId||data.sample.voiceId!==sample.voiceId||data.sample.revision!==sample.revision+1||data.sample.audioDigest!==sample.audioDigest)throw new Error('声音样本响应不完整。');
      return data.sample;
    },
  };
}
export type VoiceLibraryClient = ReturnType<typeof createVoiceLibraryClient>;

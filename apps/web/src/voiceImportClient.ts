export interface VoiceImportProgress { file: string; completed: number; total: number }
export interface VoiceImportFile {jobId:string;fileId:string;relativePath:string;bytes:number;chunkSize:number;uploadStatus:'uploading'|'complete';analysisStatus:'not-started'|'queued'|'running'|'needs-review'|'failed'|'interrupted';errorCode:string|null}
export interface VoiceCandidateRef {index:number;sourceDigest:string;startMs:number;endMs:number}
export interface VoiceCandidatePage {analysisDigest:string;sourceDigest:string;method?:'ffmpeg-silencedetect-v1'|'silero-vad-6.2.3-onnx'|'silero-vad-6.2.3-onnx-cuda-cpu';total:number;offset:number;items:VoiceCandidateRef[];nextOffset:number|null;warnings:string[]}
export interface VoicePreparedItem {index:number;status:'needs-review'|'failed';errorCode?:string}
import type {VoiceImportPlanFile} from './voiceImportPlan.ts';
export interface VoiceImportPlanSummary {jobId:string;totalFiles:number;totalBytes:number;firstPath:string;completedFiles:number}
export interface VoiceImportStatus {jobId:string;scope:'recorded-current-job';imports:{files:number;uploaded:number;analyzed:number;analysisFailures:number;candidates:number};prepared:{prepared:number;failed:number}|null;transcript:{done:number;failed:number;active:number}|null;trial:number|null}
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
const CHUNK_SIZE = 8 * 1024 * 1024;
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Uploads one browser-selected file without buffering the whole recording.
 * The server computes the complete file digest while assembling the chunks. */
export function createVoiceImportClient(fetcher: Fetcher) {
  async function request(path: string, init?: RequestInit, retryRateLimit = false): Promise<Record<string, unknown>> {
    let response: Response;
    for (let attempt=0;;attempt++) {
      init?.signal?.throwIfAborted();
      response=await fetcher(path, init);
      const conflict=retryRateLimit&&response.status===409?await response.clone().json().catch(()=>null):null;
      const retryBusy=object(conflict)&&['voice-import-busy','voice-publication-busy','voice-batch-preparation-busy'].includes(String(conflict.code));
      if (!retryRateLimit || response.status!==429&&!retryBusy || attempt>=8) break;
      const header=response.headers.get('Retry-After');
      const seconds=header===null?1:/^\d+$/u.test(header.trim())?Number(header.trim()):Math.max(0,(Date.parse(header)-Date.now())/1000);
      // Never retry earlier than requested or wait indefinitely on an invalid server value.
      if (!Number.isFinite(seconds) || seconds>30) break;
      await response.body?.cancel();
      const signal=init?.signal;
      await new Promise<void>((resolve,reject)=>{
        if(signal?.aborted){reject(signal.reason);return;}
        const abort=()=>{clearTimeout(timer);reject(signal?.reason);};
        const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},Math.max(0,seconds*1000));
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted){signal.removeEventListener('abort',abort);abort();}
      });
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const nested=object(body)&&object(body.error)&&object(body.error.details)?body.error.details:null;
      const code=object(body)&&typeof body.code==='string'?body.code:nested&&typeof nested.reasonCode==='string'?nested.reasonCode:'';
      const messages:Record<string,string>={
        'voice-speaker-coordinator-no-candidates':'没有可用于声纹分析的候选片段。',
        'voice-speaker-coordinator-too-many-candidates':'候选片段超过本次声纹分析上限（128 段），请先拆分录音。',
        'voice-speaker-coordinator-needs-configuration':'声纹分析所需的本地模型或运行环境不可用。',
        'voice-speaker-coordinator-busy':'声音资源正在使用，请稍后重试。',
        'voice-transcript-needs-configuration':'本地转写模型或运行环境尚未配置。',
        'voice-transcript-busy':'声音资源正在使用，请稍后重试。',
        'voice-import-analysis-stale':'候选分析已变化，请重新查看结果。',
        'voice-publication-busy':'录音后台处理正在进行，请稍后重试。',
        'voice-batch-preparation-busy':'录音后台处理正在进行，请稍后重试。',
      };
      throw new Error(messages[code] ?? `录音处理失败（HTTP ${response.status}）`);
    }
    if (!object(body)) throw new Error('录音上传响应不完整');
    return body;
  }
  const post = (body: unknown): RequestInit => ({method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  return {
    async progress(jobId:string):Promise<VoiceImportStatus>{
      const value=(await request(`/api/voice/imports/plans/${encodeURIComponent(jobId)}/progress`)).progress;
      const counts=(item:unknown,keys:string[])=>object(item)&&keys.every(key=>Number.isSafeInteger(item[key])&&Number(item[key])>=0);
      if(!object(value)||value.jobId!==jobId||value.scope!=='recorded-current-job'||!counts(value.imports,['files','uploaded','analyzed','analysisFailures','candidates'])||!(value.prepared===null||counts(value.prepared,['prepared','failed']))||!(value.transcript===null||counts(value.transcript,['done','failed','active']))||!(value.trial===null||Number.isSafeInteger(value.trial)&&Number(value.trial)>=0))throw new Error('导入进度响应不完整。');
      return value as unknown as VoiceImportStatus;
    },
    async createPlan(jobId:string,files:VoiceImportPlanFile[],signal?:AbortSignal):Promise<void> {
      const result=await request('/api/voice/imports/plans',{...post({jobId,files}),signal},true);
      if(result.jobId!==jobId||result.totalFiles!==files.length||result.totalBytes!==files.reduce((sum,file)=>sum+file.bytes,0))throw new Error('目录上传计划响应不完整。');
    },
    async plans(cursor?:string):Promise<{items:VoiceImportPlanSummary[];nextCursor:string|null}> {
      const query=new URLSearchParams({limit:'50'});if(cursor)query.set('cursor',cursor);
      const value=await request(`/api/voice/imports/plans?${query}`);
      if(!Array.isArray(value.items)||value.items.length>50||!(value.nextCursor===null||typeof value.nextCursor==='string')||value.items.some(item=>!object(item)||typeof item.jobId!=='string'||typeof item.firstPath!=='string'||!Number.isSafeInteger(item.totalFiles)||Number(item.totalFiles)<1||!Number.isSafeInteger(item.totalBytes)||Number(item.totalBytes)<1||!Number.isSafeInteger(item.completedFiles)||Number(item.completedFiles)<0||Number(item.completedFiles)>Number(item.totalFiles)))throw new Error('目录任务响应不完整。');
      return {items:value.items as VoiceImportPlanSummary[],nextCursor:value.nextCursor as string|null};
    },
    async planFiles(jobId:string,signal?:AbortSignal):Promise<VoiceImportPlanFile[]> {
      const files:VoiceImportPlanFile[]=[];let cursor:string|undefined;
      for(;;){
        const query=new URLSearchParams({limit:'200'});if(cursor)query.set('cursor',cursor);
        const value=await request(`/api/voice/imports/plans/${encodeURIComponent(jobId)}/files?${query}`,{signal});
        if(!Array.isArray(value.items)||value.items.length>200||!(value.nextCursor===null||typeof value.nextCursor==='string'&&(!cursor||value.nextCursor>cursor))||value.items.some((item,index)=>!object(item)||item.jobId!==jobId||typeof item.fileId!=='string'||!!cursor&&item.fileId<=cursor||index>0&&item.fileId<=String((value.items as Array<Record<string,unknown>>)[index-1]?.fileId)||typeof item.relativePath!=='string'||!Number.isSafeInteger(item.bytes)||Number(item.bytes)<1||!Number.isSafeInteger(item.chunkSize)||Number(item.chunkSize)<1||item.fingerprintVersion!==1||typeof item.chunkFingerprint!=='string'||!/^[a-f0-9]{64}$/u.test(item.chunkFingerprint)))throw new Error('目录文件清单响应不完整。');
        files.push(...value.items as VoiceImportPlanFile[]);
        if(files.length>10_000)throw new Error('目录文件数量超过上限。');
        if(value.nextCursor===null)break;
        if(!value.items.length||value.nextCursor!==value.items.at(-1)?.fileId)throw new Error('目录文件清单分页无效。');
        cursor=value.nextCursor as string;
      }
      if(!files.length)throw new Error('目录文件清单为空。');return files;
    },
    async files(cursor?:string):Promise<{items:VoiceImportFile[];nextCursor:string|null}> {
      const query=new URLSearchParams({limit:'50'});if(cursor)query.set('cursor',cursor);
      const page=await request(`/api/voice/imports/files?${query}`);
      if(!Array.isArray(page.items)||page.items.length>50||!(page.nextCursor===null||typeof page.nextCursor==='string')||page.items.some(item=>!object(item)||typeof item.jobId!=='string'||typeof item.fileId!=='string'||typeof item.relativePath!=='string'||!Number.isSafeInteger(item.bytes)||!Number.isSafeInteger(item.chunkSize)||!['uploading','complete'].includes(String(item.uploadStatus))||!['not-started','queued','running','needs-review','failed','interrupted'].includes(String(item.analysisStatus))||!(item.errorCode===null||typeof item.errorCode==='string'))) throw new Error('录音任务响应不完整');
      return {items:page.items as unknown as VoiceImportFile[],nextCursor:page.nextCursor as string|null};
    },
    async analyze(file:VoiceImportFile) {
      return request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/analyze`,post({}));
    },
    async analysis(file:VoiceImportFile) {
      return request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/analysis`);
    },
    async candidatePage(file:VoiceImportFile,offset=0,analysisDigest?:string):Promise<VoiceCandidatePage> {
      const query=new URLSearchParams({offset:String(offset)});if(analysisDigest)query.set('analysisDigest',analysisDigest);
      const value=await request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/analysis/candidates?${query}`);
      if(typeof value.analysisDigest!=='string'||!/^[a-f0-9]{64}$/u.test(value.analysisDigest)||analysisDigest&&value.analysisDigest!==analysisDigest
        ||typeof value.sourceDigest!=='string'||!/^[a-f0-9]{64}$/u.test(value.sourceDigest)||(value.method!==undefined&&!['ffmpeg-silencedetect-v1','silero-vad-6.2.3-onnx','silero-vad-6.2.3-onnx-cuda-cpu'].includes(String(value.method)))||!Number.isSafeInteger(value.total)||Number(value.total)<0||value.offset!==offset
        ||!Array.isArray(value.items)||value.items.length>50||!Array.isArray(value.warnings)||value.warnings.some(w=>typeof w!=='string')
        ||value.items.some((item,index)=>!object(item)||item.index!==offset+index||item.sourceDigest!==value.sourceDigest||!Number.isSafeInteger(item.startMs)||!Number.isSafeInteger(item.endMs)||Number(item.startMs)<0||Number(item.endMs)<=Number(item.startMs))
        ||!(value.nextOffset===null&&offset+value.items.length===value.total||value.nextOffset===offset+value.items.length&&Number(value.nextOffset)<Number(value.total)&&value.items.length===50))throw new Error('候选分页响应不完整');
      return value as unknown as VoiceCandidatePage;
    },
    async speaker(file:VoiceImportFile,start=false) {
      const path=`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/speaker`;
      return request(path,start?post({}):undefined);
    },
    async speakerBatches(file:VoiceImportFile,speakerJobId:string,after?:number) {
      const query=new URLSearchParams({speakerJobId});if(after!==undefined)query.set('after',String(after));
      return request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/speaker/batches?${query}`);
    },
    async prepared(file:VoiceImportFile,analysisDigest:string,after?:number):Promise<{items:VoicePreparedItem[];autoBlocked:string|null}> {
      const query=new URLSearchParams({analysisDigest});if(after!==undefined)query.set('after',String(after));
      const value=await request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/prepared?${query}`);
      if(!Array.isArray(value.items)||value.items.length>50||value.items.some(item=>!object(item)||!Number.isSafeInteger(item.index)||Number(item.index)<0||!['needs-review','failed'].includes(String(item.status))||item.status==='failed'&&typeof item.errorCode!=='string')||!(value.autoBlocked===null||typeof value.autoBlocked==='string'))throw new Error('录音准备状态响应不完整。');
      return {items:value.items as VoicePreparedItem[],autoBlocked:value.autoBlocked as string|null};
    },
    async preparedAudio(file:VoiceImportFile,candidate:VoiceCandidateRef,analysisDigest:string):Promise<Blob> {
      const response=await fetcher(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/prepared/${candidate.index}/audio?${new URLSearchParams({analysisDigest})}`);
      if(!response.ok)throw new Error('已准备的录音暂不可试听，请刷新后重试。');const blob=await response.blob();
      if(!blob.size||!/^audio\/(?:wav|wave|x-wav)(?:;|$)/iu.test(blob.type))throw new Error('候选片段音频格式无效。');return blob;
    },
    async retryPrepared(file:VoiceImportFile,index:number,analysisDigest:string) {
      return request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/prepared/${index}/retry`,post({analysisDigest}));
    },
    async transcript(file:VoiceImportFile,candidate:VoiceCandidateRef,action:'get'|'start'|'cancel'='get') {
      const path=`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/candidates/${candidate.index}/transcript`;
      return request(path,action==='start'?post({}):action==='cancel'?{method:'DELETE'}:undefined);
    },
    async retryTranscript(jobId:string,fileId:string,index:number) {
      if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(jobId)||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(fileId)||!Number.isSafeInteger(index)||index<0||index>100000)throw new Error('转写任务信息无效。');
      return request(`/api/voice/imports/${encodeURIComponent(jobId)}/files/${encodeURIComponent(fileId)}/candidates/${index}/transcript`,post({}));
    },
    async candidateAudio(file:VoiceImportFile,candidate:VoiceCandidateRef):Promise<Blob> {
      const query=new URLSearchParams({expectedSourceDigest:candidate.sourceDigest,startMs:String(candidate.startMs),endMs:String(candidate.endMs)});
      const response=await fetcher(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/candidates/${candidate.index}/audio?${query}`);
      if(!response.ok)throw new Error('候选片段试听失败，请重新分析后重试。');
      const blob=await response.blob();if(!blob.size||!/^audio\/(?:wav|wave|x-wav)(?:;|$)/iu.test(blob.type))throw new Error('候选片段音频格式无效。');return blob;
    },
    async publishCandidate(file:VoiceImportFile,candidate:VoiceCandidateRef,input:{voiceId:string;speakerConfirmed:boolean;overlapClearConfirmed:boolean;emotion:string|null;delivery:string|null;referenceText:string;language?:string|null}) {
      return request(`/api/voice/imports/${encodeURIComponent(file.jobId)}/files/${encodeURIComponent(file.fileId)}/candidates/${candidate.index}/publish`,post({...input,expectedSourceDigest:candidate.sourceDigest,expectedStartMs:candidate.startMs,expectedEndMs:candidate.endMs}));
    },
    async upload(file: File, jobId: string, fileId: string, onProgress?: (progress: VoiceImportProgress) => void, signal?: AbortSignal, options?:{autoProfile?:boolean;asmrMode?:boolean}) {
      const relativePath = file.webkitRelativePath || file.name;
      if (!file.size || !relativePath || !jobId || !fileId) throw new Error('请选择有效的录音文件');
      await request('/api/voice/imports/files', {...post({jobId,fileId,relativePath,...(options?.asmrMode?{asmrMode:true}:{}),bytes:file.size,chunkSize:CHUNK_SIZE,...(options?.autoProfile?{autoProfile:true}:{})}),signal},true);
      const base = `/api/voice/imports/${encodeURIComponent(jobId)}/files/${encodeURIComponent(fileId)}`;
      const total = Math.ceil(file.size / CHUNK_SIZE);
      const received = new Map<number, {bytes:number;digest:string}>();
      for (let start = 0; start < total;) {
        const page = await request(`${base}/chunks?start=${start}&limit=100`, {signal});
        if (!Array.isArray(page.chunks) || page.totalChunks !== total || page.chunks.length > 100
          || !(page.nextIndex === null || Number.isSafeInteger(page.nextIndex) && Number(page.nextIndex) > start && Number(page.nextIndex) < total)) throw new Error('录音续传状态无效');
        for (const item of page.chunks) {
          if (!object(item) || !Number.isSafeInteger(item.index) || Number(item.index) < start || Number(item.index) >= Math.min(start+100,total)
            || !Number.isSafeInteger(item.bytes) || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(item.digest) || received.has(Number(item.index))) throw new Error('录音续传状态无效');
          received.set(Number(item.index),{bytes:Number(item.bytes),digest:item.digest});
        }
        if (page.nextIndex === null) { if (start + 100 < total) throw new Error('录音续传状态无效'); break; }
        if (page.nextIndex !== Math.min(start + 100,total)) throw new Error('录音续传状态无效');
        start=Number(page.nextIndex);
      }
      for (let index = 0; index < total; index++) {
        signal?.throwIfAborted();
        const data = await file.slice(index * CHUNK_SIZE, Math.min((index + 1) * CHUNK_SIZE,file.size)).arrayBuffer();
        const digest = hex(await crypto.subtle.digest('SHA-256',data));
        const previous=received.get(index);
        if (previous && (previous.digest !== digest || previous.bytes !== data.byteLength)) throw new Error('所选录音与上次上传的文件不同，请重新选择原文件');
        if (!previous) {
          const result = await request(`${base}/chunks/${index}`, {method:'PUT',headers:{'Content-Type':'application/octet-stream','X-Voice-Chunk-SHA256':digest},body:data,signal},true);
          if (result.index !== index || result.digest !== digest || result.bytes !== data.byteLength) throw new Error('录音分块校验失败');
        }
        onProgress?.({file:relativePath,completed:Math.min((index+1)*CHUNK_SIZE,file.size),total:file.size});
      }
      const complete = await request(`${base}/complete`, {...post({}),signal},true);
      if (typeof complete.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(complete.digest) || complete.bytes !== file.size || complete.relativePath !== relativePath.replaceAll('\\','/')) throw new Error('录音完成校验失败');
      return {digest:complete.digest,bytes:file.size,relativePath};
    },
  };
}

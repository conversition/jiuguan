import React, { useEffect, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import { createVoiceClient, type AsmrJob, type VoiceJob, type VoicePack, type VoiceDelivery, type VoicePartition, type VoiceBinding, type VoiceCharacter, type RvcCandidate, type RvcModel, type VoiceSourcePreview, type VoiceReadingStatus, type VoiceScreenplayRef } from './voiceClient.ts';
import { createVoicePlayback } from './voicePlayback.ts';
import './voice.css';
import { VoiceAutoSettings } from './VoiceAutoSettings.tsx';
import { baseLabel,voiceRange,voiceJobTime,liveVoiceJob,progressLabel,voiceJobErrorDescription, voiceJobPlanDescription, voiceJobRenderDescription } from './voiceJobPresentation.ts';
import { VoiceFolderPanel } from './VoiceFolderPanel.tsx';
import { VoiceLibraryPanel } from './VoiceLibraryPanel.tsx';
import { VoiceImportPanel } from './VoiceImportPanel.tsx';
import { createVoiceLibraryClient,type VoiceLibraryProfile } from './voiceLibraryClient.ts';
import { VoicePlaybackFeedback } from './VoicePlaybackFeedback.tsx';
import './workshop.css';
const client = createVoiceClient(authFetch);
const libraryClient = createVoiceLibraryClient(authFetch);
const canUseVoice=(pack:VoicePack)=>pack.canRender??!pack.isDraft;
const labels: Record<VoiceJob['status'], string> = { queued: '排队中', running: '正在生成', 'waiting-source': '等待会话恢复', 'waiting-resource': '显存不足，等待资源', 'waiting-runtime': '推理已关闭，请在声音控制窗启用', ready: '可播放', failed: '生成失败', cancelled: '已取消', obsolete: '正文已变化，音频已失效' };
const deliveryOptions: Array<{value:VoiceDelivery;label:string}> = [
  {value:'neutral',label:'自然'}, {value:'gentle',label:'温柔'}, {value:'whisper',label:'耳语'},
  {value:'excited',label:'兴奋'}, {value:'sad',label:'悲伤'}, {value:'angry',label:'生气'},
];
export type VoiceMessageChoice = { id: number; label: string };
function fileBase64(file: File): Promise<string> {
  if (file.size === 0 || file.size > 10 * 1024 * 1024) return Promise.reject(new Error('请选择不超过 10 MiB 的 WAV 文件'));
  if (!/\.wav$/i.test(file.name)) return Promise.reject(new Error('目前仅支持 WAV 格式'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取录音失败'));
    reader.onload = () => {
      const data = typeof reader.result === 'string' ? reader.result : '';
      const comma = data.indexOf(',');
      if (comma < 0 || !data.slice(comma + 1)) reject(new Error('读取录音失败'));
      else resolve(data.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
type CastSettings={voiceMode?:string;baseVoiceId?:string;characters?:Record<string,string>};
async function workshopRequest(path:string,body?:unknown){
  const response=await authFetch('/api/voice/'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();
  if(!response.ok)throw new Error(typeof result?.error==='string'?result.error:result?.error?.message||'声音操作失败');
  return result;
}
function VoiceSwitches({sessionId,partition,packs,characters,rvcCount,external,cosy,onChanged}:{sessionId:string;partition:string;packs:VoicePack[];characters:VoiceCharacter[];rvcCount:number;external:boolean;cosy:boolean;onChanged:()=>void}){
  const [scope,setScope]=useState(sessionId?'session:'+partition+':'+sessionId:'global');
  const [settings,setSettings]=useState<CastSettings>({}),[globalMode,setGlobalMode]=useState<string|undefined>(),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const [profile,setProfile]=useState(''),[skip,setSkip]=useState(false);
  const [loadedScope,setLoadedScope]=useState(''),[loadedProfile,setLoadedProfile]=useState('');
  useEffect(()=>{
    let alive=true;
    setBusy(true);
    setLoadedScope('');setSettings({});
    Promise.all([
      workshopRequest('preferences?scope='+encodeURIComponent(scope)),
      scope==='global'?Promise.resolve(null):workshopRequest('preferences?scope=global').catch(()=>null),
    ]).then(([r,g])=>{
      if(!alive)return;
      setSettings(r.value??{});
      setGlobalMode(scope==='global'?r.value?.voiceMode:g?.value?.voiceMode);
      setLoadedScope(scope);
    }).catch(e=>{if(alive)setNotice(e.message);}).finally(()=>{if(alive)setBusy(false);});
    return ()=>{alive=false;};
  },[scope]);
  useEffect(()=>{
    let alive=true;setSkip(false);setLoadedProfile('');
    if(profile)void workshopRequest('preferences?scope='+encodeURIComponent('profile:'+profile)).then(r=>{if(alive){setSkip(r.value===true);setLoadedProfile(profile);}}).catch(e=>{if(alive)setNotice(e.message);});
    return ()=>{alive=false;};
  },[profile]);
  const command=useRef(0);
  const [starting,setStarting]=useState(false);
  async function run(path:string,body:unknown,save?:(value:any)=>void){
    const current=++command.current;
    const start=path==='runtime'&&(body as {action:string}).action==='start';
    setStarting(start);setBusy(true);
    if(start)setNotice('正在启动声音服务…');
    try{
      const result=await workshopRequest(path,body);
      if(current!==command.current)return;
      if(save){
        save(result.value);
        if(scope==='global'&&path==='preferences'&&typeof result.value==='object')setGlobalMode(result.value?.voiceMode);
        onChanged();setNotice('已保存');
      }else if(cosy)setNotice(result.cosyvoice?.ready?'CosyVoice3 已启用':'CosyVoice3 已停止');
      else setNotice(result.error||(result.unloadPending?'正在等待卸载':result.loading?'声音正在加载':result.enabled?'声音已启用':'声音已停用'));
    }
    catch(e){if(current===command.current)setNotice((e as Error).message);}
    finally{if(current===command.current){setBusy(false);setStarting(false);}}
  }
  const save=(value:CastSettings)=>run('preferences',{scope,value},setSettings);
  const effectiveMode=settings.voiceMode??globalMode??'voicestudio_first';
  const direct=external?'直接使用底音':'VoiceStudio 克隆';
  const options=<><option value="">{scope==='global'?'默认（'+direct+'）':'跟随全局'}</option><option value="rvc_first">RVC 优先</option><option value="voicestudio_first">{direct}</option></>;
  const voices=packs.map(p=><option key={p.id} value={p.id} disabled={!canUseVoice(p)}>{p.name}</option>);
  return <fieldset className="workshop-section"><legend>声音引擎与模式（当前：{effectiveMode==='rvc_first'?'RVC 优先':direct}）</legend>
    <div className="voice-runtime-actions">
      {(!external||cosy)&&<><button type="button" disabled={busy} onClick={()=>run('runtime',{action:'start'})}>启用 {cosy?'CosyVoice3':'VoiceStudio'}</button>
      <button type="button" disabled={busy} onClick={()=>run('runtime',{action:'stop'})}>停用 {cosy?'CosyVoice3':'VoiceStudio'}</button></>}
      <button type="button" disabled={busy&&!starting} onClick={()=>run('runtime',{action:'free-vram'})}>释放声音显存</button>
      <span role="status">{notice}</span>
    </div>
    <fieldset disabled={busy||loadedScope!==scope}>
      <div className="voice-mode-scope">
        <label>作用范围 <select aria-label="范围" value={scope} onChange={e=>setScope(e.target.value)}><option value="global">全局</option>{sessionId&&<option value={'session:'+partition+':'+sessionId}>当前会话</option>}</select></label>
      </div>
      <div className="voice-mode-inline-switches" role="group" aria-label="合成模式切换">
        <button type="button" aria-pressed={effectiveMode==='rvc_first'} className={effectiveMode==='rvc_first'?'workshop-primary':undefined}
          onClick={()=>void save({...settings,voiceMode:'rvc_first'})}>RVC 优先</button>
        <button type="button" aria-pressed={effectiveMode==='voicestudio_first'} className={effectiveMode==='voicestudio_first'?'workshop-primary':undefined}
          onClick={()=>void save({...settings,voiceMode:'voicestudio_first'})}>{direct}</button>
        {scope!=='global'&&settings.voiceMode!==undefined&&<button type="button" onClick={()=>void save({...settings,voiceMode:undefined})}>恢复跟随全局</button>}
      </div>
      <label>共享中文底音（用于 RVC 优先合成） <select value={settings.baseVoiceId??''} onChange={e=>save({...settings,baseVoiceId:e.target.value||undefined})}><option value="">继承或使用当前声音</option>{settings.baseVoiceId&&!packs.some(p=>p.id===settings.baseVoiceId)&&<option value={settings.baseVoiceId}>已选档案（不在当前页）</option>}{voices}</select></label>
      <p className="workshop-note">已登记 {rvcCount} 个本地 RVC 模型。{effectiveMode==='rvc_first'?'RVC 优先下，未单绑人物按名称与拼音特征匹配本地 RVC，并借用共享底音合成。':'当前直接使用所选底音；已单绑 RVC 的档案仍会转换。'}</p>
    </fieldset>
    <details><summary>按角色覆盖与轻声质检设置</summary>
      <fieldset disabled={busy||loadedScope!==scope}>
      <label>选角模式 <select aria-label="选角模式" value={settings.voiceMode??''} onChange={e=>save({...settings,voiceMode:e.target.value||undefined})}>{options}</select></label>
      {characters.map(c=><label key={c.id}>{c.name}<select value={settings.characters?.[c.id]??''} onChange={e=>{
        const next={...settings.characters};if(e.target.value)next[c.id]=e.target.value;else delete next[c.id];void save({...settings,characters:next});
      }}>{options}</select></label>)}
      </fieldset>
      {!external&&<p><select disabled={busy} aria-label="轻声档案" value={profile} onChange={e=>setProfile(e.target.value)}><option value="">选择轻声档案</option>{profile&&!packs.some(p=>p.id===profile)&&<option value={profile}>已选档案（不在当前页）</option>}{voices}</select>
      <label><input disabled={busy||!profile||profile!==loadedProfile||!packs.some(p=>p.id===profile)} type="checkbox" checked={skip} onChange={e=>run('preferences',{scope:'profile:'+profile,skipChineseQualityGate:e.target.checked},setSkip)}/>跳过中文试读否决，按试听评价筛选</label></p>}
    </details>
  </fieldset>;
}
type TtsSettings={readingSkill?:'balanced'|'asmr_intimate'|'drama_expressive';backend:'voicestudio'|'cosyvoice_local'|'edge_tts'|'custom_openai';cosyVoiceSpeaker:string;cosyVoiceMode:'instruct'|'zero_shot'|'cross_lingual';customInstructions?:boolean;edgeVoice:string;edgeRate:string;customBaseUrl:string;customModel:string;customVoice:string;customSpeed:number;hasApiKey:boolean};
const edgeNames=['Xiaoxiao','Yunxi','Xiaoyi','Yunjian','Yunxia','Xiaohan','Xiaoxuan'];
const phases={queued:'排队中',scanning:'扫描录音',clustering:'主讲人分析',distilling:'中文提纯',verifying:'回听校验',publishing:'正在建档',ready:'已完成',failed:'处理失败',cancelled:'已取消'};
function AsmrWorkbench({open,onReady,visible=true}:{visible?:boolean;onReady:()=>void;open:(profile:NonNullable<AsmrJob['profile']>)=>void}){
  const [folder,setFolder]=useState(''),[name,setName]=useState('');
  const [suggestion,setSuggestion]=useState('');
  const picker=useRef<AbortController|null>(null);
  const [operation,setOperation]=useState<'restore'|'pick'|'start'|'cancel'|null>('restore');
  const pending=operation!==null;
  const notified=useRef<string|null>(null);
  const [full,setFull]=useState(false);
  const [job,setJob]=useState<AsmrJob>(),[error,setError]=useState('');
  const [pollError,setPollError]=useState(''),[pollRevision,setPollRevision]=useState(0);
  const action=useRef<AbortController|null>(null),polling=useRef<AbortController|null>(null);
  const running=!!job&&!['ready','failed','cancelled'].includes(job.state);
  useEffect(()=>{
    const request=action.current=new AbortController();
    client.asmrJobs(request.signal).then(jobs=>{
      if(request.signal.aborted)return;
      const active=jobs.find(j=>!['ready','failed','cancelled'].includes(j.state));
      setJob(active??jobs[0]);
      if(active)setFull(active.progress.total===5);
    }).catch(()=>{if(!request.signal.aborted)setError('暂时无法读取提纯记录。');})
      .finally(()=>{if(!request.signal.aborted){action.current=null;setOperation(null);}});
    return ()=>{action.current?.abort();polling.current?.abort();};
  },[]);
  // Leaving the tab dismisses an unconfirmed picker. Already submitted work keeps polling.
  useEffect(()=>{
    if(!visible&&picker.current){
      picker.current.abort();
      picker.current=action.current=null;
      setOperation(null);
    }
  },[visible]);
  useEffect(()=>{
    if(pending||!running||!job)return;
    const request=polling.current=new AbortController(),id=job.jobId;
    let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      if(request.signal.aborted)return;
      try{
        const next=await client.asmrStatus(id,request.signal);
        if(request.signal.aborted)return;
        if(next.state==='ready')setSuggestion(old=>old?next.profileName:'');
        setJob(next);setPollError('');
        if(['ready','failed','cancelled'].includes(next.state))return;
      }catch(e){
        if(request.signal.aborted)return;
        if(e instanceof Error&&e.name==='AsmrMissingError'){setJob(undefined);setPollError(e.message);return;}
        setPollError('暂时无法读取进度，正在重试。');
      }
      timer=setTimeout(poll,1500);
    }
    timer=setTimeout(poll,1000);
    return ()=>{request.abort();clearTimeout(timer);};
  },[job?.jobId,running,pending,pollRevision]);
  useEffect(()=>{
    if(job?.state==='ready'&&job.profile&&job.jobId!==notified.current){
      notified.current=job.jobId;
      window.dispatchEvent(new CustomEvent('voice-library-changed'));
      onReady();
    }
  },[job,onReady]);
  async function submit(mode:'start'|'browse'|'quick'|'cancel'='start'){
    if(!visible||pending||action.current||running!==(mode==='cancel'))return;
    polling.current?.abort();
    const request=action.current=new AbortController();
    setPollRevision(n=>n+1);setError('');setPollError('');
    try{
      let path=folder.trim();
      if(mode==='browse'||mode==='quick'){
        picker.current=request;
        setOperation('pick');
        const picked=await client.pickAsmrFolder(request.signal);
        if(request.signal.aborted||picked.cancelled)return;
        picker.current=null;
        path=picked.folder;
        setFolder(path);
        setSuggestion(picked.suggestedName);
        if(mode==='browse')return;
      }
      // Only an explicit edit overrides server-side deduplication at submission.
      setOperation(mode==='cancel'?'cancel':'start');
      const next=mode==='cancel'?await client.cancelAsmr(job!.jobId,request.signal):
        await client.startAsmr(path,name.trim(),request.signal,full?'full_emotions':'dual_track');
      if(request.signal.aborted)return;
      if(mode!=='cancel'&&!name.trim())setSuggestion(next.profileName);
      setJob(next);
    }catch(e){
      if(request.signal.aborted)return;
      if(e instanceof Error&&e.name==='AsmrMissingError')setJob(undefined);
      setError(e instanceof Error?e.message:'操作失败');
    }finally{
      if(!request.signal.aborted&&action.current===request){
        picker.current=action.current=null;
        setOperation(null);
      }
    }
  }
  return <section className="workshop-section">
    <h3>ASMR 文件夹全自动提纯工作台</h3>
    <p className="workshop-note">用本机日语录音生成中文参考。主讲人和语气由模型估计，建议建档后逐条试听。最多 256 个音频文件，扫描至 4 层子目录。单文件上限 2 GiB、4 小时，合计上限 10 GiB、24 小时。</p>
    <div className="workshop-actions">
      <button type="button" className="workshop-primary" disabled={pending||running} onClick={()=>void submit('quick')}>选择文件夹并自动提纯</button>
      <button type="button" disabled={pending||running} onClick={()=>void submit('browse')}>浏览文件夹…</button>
    </div>
    {operation&&<p role="status">{{restore:'正在读取提纯记录…',pick:'请在本机窗口中选择文件夹或取消。',start:'正在提交提纯任务…',cancel:'正在取消提纯任务…'}[operation]}</p>}
    <label>ASMR 文件夹绝对路径<input placeholder="请选择自己的录音目录" disabled={pending||running} value={folder} onChange={e=>{setFolder(e.target.value);setSuggestion('');}} /></label>
    <label>目标角色档案名称（可选）<input placeholder="留空则根据文件夹自动命名" disabled={pending||running} value={name||suggestion} maxLength={100} onChange={e=>{setSuggestion('');setName(e.target.value);}}/></label>
    <label><input type="checkbox" checked={full} disabled={pending||running} onChange={e=>setFull(e.target.checked)} />同时生成全套 5 档中文情绪</label>
    <div className="workshop-actions">
      <button type="button" disabled={pending||running||!folder.trim()} onClick={()=>void submit()}>开始提纯 · 日常中文主声线 + ASMR 原声气声库</button>
      {running&&job&&<button type="button" disabled={pending} onClick={()=>void submit('cancel')}>取消</button>}
    </div>
    {error&&<p role="alert">{error}</p>}
    {pollError&&<p role="alert">{pollError}</p>}
    {job&&<>
      <p role="status"><strong>{job.profileName} · {phases[job.state]}</strong>　{job.progress.detail}</p>
      <progress aria-label="语气处理进度" max={job.progress.total} value={running&&!job.progress.completed?undefined:job.progress.completed}/>
      <p>语气 {job.progress.completed}/{job.progress.total}　声纹分组 {job.progress.clustersFound}　通过 {job.progress.acceptedCount}　淘汰片段 {job.progress.rejectedCount}</p>
      {job.skipped.length>0&&<ul>{job.skipped.map(item=><li key={item.bucket}>{item.label} · 已跳过（{item.reason}）</li>)}</ul>}
      {job.state==='ready'&&job.profile&&<>
        <p role="status">中文精修 {job.results.length} 条 · ASMR 原声直截 {job.rawAccepted??0} 条</p>
        <ul>{job.results.map(item=><li key={item.bucket}>{item.label} · 中文匹配度 {Math.round(item.quality*100)}%{item.mode==='zero_shot'?' · 零样本重试':''}</li>)}</ul>
        <button type="button" disabled={pending} onClick={()=>open(job.profile!)}>跳至 Tab 2 查看并试听档案</button>
      </>}
    </>}
  </section>;
}

export function VoiceWorkshopModal({ sessionId, partition, messages, screenplay, initialMessageId, initialTab='read', initialBackend, onClose }: { sessionId: string; partition: VoicePartition; messages: VoiceMessageChoice[]; screenplay?:VoiceScreenplayRef; initialMessageId?:number; initialBackend?:TtsSettings['backend']; initialTab?:'read'|'voices'|'folder'; onClose(): void }) {
  const body=useRef<HTMLDivElement>(null);
  const [visitedFolder,setVisitedFolder]=useState(false);
  const [distilled,setDistilled]=useState<VoiceLibraryProfile>();
  const deletedProfiles=useRef(new Set<string>());
  const previewPlayer=useRef<HTMLAudioElement|null>(null);
  const [advanced,setAdvanced]=useState(false);
  const [tab,setTab]=useState<'read'|'voices'|'folder'>(initialTab);
  const [source,setSource]=useState<VoiceSourcePreview|null>(null),[sourceLoading,setSourceLoading]=useState(false),[sourceError,setSourceError]=useState(''),[selectedParagraphs,setSelectedParagraphs]=useState<number[]>([]);
  const [sourceRevision,setSourceRevision]=useState(0),[listError,setListError]=useState('');
  const [packs, setPacks] = useState<VoicePack[]>([]), [jobs, setJobs] = useState<VoiceJob[]>([]);
  const [voiceSearch,setVoiceSearch]=useState(''),[voiceQuery,setVoiceQuery]=useState(''),[voicePages,setVoicePages]=useState<Array<string|undefined>>([undefined]);
  const [voiceNext,setVoiceNext]=useState<string|null>(null),[voiceLoading,setVoiceLoading]=useState(false),[voiceListError,setVoiceListError]=useState(''),[libraryRevision,setLibraryRevision]=useState(0);
  const [name, setName] = useState(''), [referenceText, setReferenceText] = useState('');
  const [file, setFile] = useState<File | null>(null), [voiceId, setVoiceId] = useState(''), [messageId, setMessageId] = useState('');
  const readTitle = screenplay ? '朗读剧本' : '朗读对话';
  const wholeLabel = screenplay ? '这一幕' : '这条回复';
  const matchesView = (job:VoiceJob) => screenplay
    ? !!source && job.messageId === Number(messageId) && job.screenplayDigest === source.digest
    : !job.screenplayDigest;
  const visibleJobs = jobs.filter(matchesView);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [playing, setPlaying] = useState('');
  const [paused, setPaused] = useState(false);
  const [auditionId,setAuditionId]=useState('');
  const [chosenNotice,setChosenNotice]=useState('');
  const voiceNames=useRef(new Map<string,string>());
  const playingJob=useRef<VoiceJob|null>(null);
  const [dualExpression,setDualExpression]=useState(false);
  const [reading,setReading]=useState<VoiceReadingStatus|null>(null),[readingRevision,setReadingRevision]=useState(0);
  const [bindings, setBindings] = useState<VoiceBinding[]>([]), [characters, setCharacters] = useState<VoiceCharacter[]>([]);
  const [candidates,setCandidates]=useState<RvcCandidate[]>([]), [rvcModels,setRvcModels]=useState<RvcModel[]>([]);
  const [candidateModel,setCandidateModel]=useState(''), [candidateIndex,setCandidateIndex]=useState('');
  const wavInput=useRef<HTMLInputElement>(null);
  const [speakers,setSpeakers]=useState<string[]>([]),[speakerRevision,refreshSpeakers]=useState(0);
  const [speakerNote,setSpeakerNote]=useState('');
  const audio = useRef<HTMLAudioElement>(null);
  const [feedbackTarget,setFeedbackTarget]=useState<{jobId:string;assetId:string}|null>(null);
  const playback = useRef<ReturnType<typeof createVoicePlayback> | null>(null);
  const generation = useRef(0);
  const playbackAction = useRef(0);
  const feedbackPlayRevision = useRef(0);
  const packRevision = useRef(0);
  const [saved,setSaved]=useState<TtsSettings|null>(null),[draft,setDraft]=useState<TtsSettings|null>(null);
  const [key,setKey]=useState(''),[clearKey,setClearKey]=useState(false),[notice,setNotice]=useState('');
  const [modelQuery,setModelQuery]=useState(''),[sample,setSample]=useState('');
  const currentJobs=visibleJobs.filter(j=>j.messageId===Number(messageId));
  const live=liveVoiceJob(currentJobs);
  const fallbackParagraphs=reading?.fallbackParagraphs??[];
  const selectedJob=currentJobs.find(j=>j.id===reading?.jobId)??live??currentJobs[0];
  const otherJobs=visibleJobs.filter(j=>j.id!==selectedJob?.id&&j.id!==playing);
  const playingRow=visibleJobs.find(j=>j.id===playing)??(playingJob.current?.id===playing?playingJob.current:undefined);
  const canCancel=(j:VoiceJob|undefined)=>!!j&&!j.automatic&&['queued','running','waiting-source','waiting-resource','waiting-runtime'].includes(j.status);
  const cancelTarget=currentJobs.find(j=>j.id===reading?.jobId)||live;
  const messageLabel=(j:VoiceJob)=>messages.find(m=>m.id===j.messageId)?.label??(j.messageId!=null?'消息 #'+j.messageId:'历史配音');
  const [activeBackend,setActiveBackend]=useState<TtsSettings['backend']>();
  const external=!!activeBackend&&activeBackend!=='voicestudio';
  useEffect(()=>{
    if(tab!=='voices'||draft?.backend!=='cosyvoice_local')return;
    const request=new AbortController();
    setSpeakers([]);setSpeakerNote('正在读取本地声线…');
    void client.cosyVoiceSpeakers(request.signal).then(items=>{
      if(request.signal.aborted)return;
      setSpeakers(items);
      setSpeakerNote(items.length?'':'未找到声线，请检查本地配置后刷新。');
    }).catch(()=>{if(!request.signal.aborted){setSpeakers([]);setSpeakerNote('无法读取声线，请检查本地配置或管理权限。');}});
    return ()=>request.abort();
  },[draft?.backend,tab,speakerRevision]);
  const virtual:VoicePack={id:'tts_base',name:'中文基础声线 · '+baseLabel(activeBackend),referenceText:'',createdAt:0};
  const choices=external?[virtual,...packs]:packs;
  const selectable:VoicePack[]=external?[...choices,...rvcModels.map(m=>({id:'tts_'+m.id,name:'底音 + '+(m.name??m.id),referenceText:'',createdAt:0}))]:choices;
  const voiceName=(id?:string)=>id?(selectable.find(p=>p.id===id)?.name??voiceNames.current.get(id)??bindings.find(b=>b.voiceId===id)?.voiceName??id):'';
  const hasOption=(id?:string|null)=>choices.some(p=>p.id===id)||external&&rvcModels.some(m=>'tts_'+m.id===id);
  const tags=(m:RvcModel)=>m.traits?.tags?.join(' · ')||m.traits?.voiceStyle;
  const models=rvcModels.filter(m=>[m.name,m.category,tags(m),m.id].join(' ').toLowerCase().includes(modelQuery.trim().toLowerCase()));
  const rvcOptions=external&&<optgroup label="中文底音 + RVC">{rvcModels.map(m=><option key={m.id} value={'tts_'+m.id}>{m.name??m.id}</option>)}</optgroup>;
  const preview=useRef<AbortController|null>(null);
  const previewUrl=useRef('');
  function stopPreviewPlayer(){
    const player=previewPlayer.current;
    if(player){player.pause();player.removeAttribute('src');player.load();}
  }
  const attachPreview=useRef((node:HTMLAudioElement|null)=>{
    if(!node)stopPreviewPlayer();
    previewPlayer.current=node;
  }).current;
  function clearPreview(){
    preview.current?.abort();preview.current=null;
    stopPreviewPlayer();
    if(previewUrl.current)URL.revokeObjectURL(previewUrl.current);
    previewUrl.current='';
  }
  useEffect(()=>{
    setSample('');
    return clearPreview;
  },[sessionId,partition,tab]);
  useEffect(()=>{
    const abort=new AbortController();
    void workshopRequest('tts-config').then(c=>{
      if(!abort.signal.aborted){setSaved(c);setDraft(initialBackend?{...c,backend:initialBackend}:c);setActiveBackend(c.backend);}
    }).catch(async()=>{
      if(abort.signal.aborted)return;
      setNotice('无法读取引擎配置，修改需要管理员权限。');
      try{
        const backend=await client.backend(abort.signal);
        if(!abort.signal.aborted)setActiveBackend(backend);
      }catch{if(!abort.signal.aborted)setError('无法读取当前底音服务');}
    });
    return ()=>abort.abort();
  },[]);
  useEffect(()=>{
    if(external)setVoiceId(old=>old||'tts_base');
    else setVoiceId(old=>old.startsWith('tts_')?packs.find(canUseVoice)?.id??'':old);
  },[external,sessionId,partition]);
  async function saveEngine(){
    if(!draft||busy)return;
    setBusy(true);setError('');
    try{
      const {backend,cosyVoiceSpeaker,cosyVoiceMode,edgeRate,edgeVoice}=draft;
      const next=await workshopRequest('tts-config',backend==='custom_openai'?{...draft,...(key?{customApiKey:key}:{}),clearApiKey:clearKey}:
        backend==='cosyvoice_local'?{backend,cosyVoiceSpeaker,cosyVoiceMode,readingSkill:draft.readingSkill}:backend==='edge_tts'?{backend,edgeRate,edgeVoice}:{backend});
      clearPreview();setActiveBackend(next.backend);
      setSaved(next);setDraft(next);setKey('');setClearKey(false);setNotice('已保存 · '+baseLabel(next.backend));setSample('');
      setReading(null);setReadingRevision(n=>n+1);
      window.dispatchEvent(new Event('voice-tts-changed'));
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function audition(rvcModelId?:string,profileId=auditionId){
    if(busy||!saved)return;
    clearPreview();setBusy(true);setError('');setSample('');
    const request=preview.current=new AbortController();
    const current=generation.current;
    try{
      const res=await authFetch('/api/voice/tts-config/test',{method:'POST',signal:request.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({voiceId:profileId,rvcModelId})});
      if(!res.ok){
        const detail=await res.json().catch(()=>null);
        throw Error(typeof detail?.error==='string'?detail.error:detail?.error?.message||'试听失败');
      }
      const blob=await res.blob();
      if(request.signal.aborted||current!==generation.current)return;
      if(blob.type!=='audio/wav'||blob.size<44||blob.size>10*1024*1024)throw Error('试听音频无效');
      previewUrl.current=URL.createObjectURL(blob);
      setSample(previewUrl.current);
    }catch(e){if(!request.signal.aborted)setError((e as Error).message);}
    finally{if(current===generation.current)setBusy(false);}
  }
  const noPreview=!saved||saved.backend==='cosyvoice_local'&&!speakers.includes(saved.cosyVoiceSpeaker)||!external&&!packs.some(p=>!p.isDraft&&p.id===auditionId);
  const dirty=!!key||clearKey||JSON.stringify(saved)!==JSON.stringify(draft);
  useEffect(() => {
    const abort=new AbortController();
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const current = ++generation.current;
    playbackAction.current++;
    feedbackPlayRevision.current++;
    playingJob.current=null;setAuditionId('');setChosenNotice('');
    setPacks([]); setJobs([]); setBindings([]); setCharacters([]); setVoiceId(external?'tts_base':''); setMessageId(''); setError(''); setBusy(false); setPlaying(''); setPaused(false);setDualExpression(false);
    setFeedbackTarget(null);setReading(null);
    if (audio.current) playback.current = createVoicePlayback(client.asset, audio.current);
    const refresh = async () => {
      try {
        let nextJobs = sessionId ? await client.jobs(sessionId, partition,screenplay?initialMessageId:undefined,abort.signal) : [];
        // The list is the latest 100 across all messages. A playing historical
        // result may be outside that page, including after a new result arrives.
        const playingId=playingJob.current?.id;
        if(active&&playingId&&!nextJobs.some(j=>j.id===playingId)){
          const pinned=await client.job(playingId,sessionId,partition,abort.signal);
          if(playingJob.current?.id===playingId)nextJobs=[pinned,...nextJobs];
        }
        if (active && generation.current === current) {
          setJobs(nextJobs); setListError('');
        }
      } catch (e) { if (active && generation.current === current) setListError(e instanceof Error ? e.message : '声音工坊暂不可用'); }
      if (active) timer = setTimeout(refresh, 2000);
    };
    void refresh();
    if (sessionId) void client.bindings(sessionId, partition).then(data => { if (active && generation.current === current) { setBindings(data.bindings.filter(b=>!deletedProfiles.current.has(b.voiceId))); setCharacters(data.characters); } }).catch(e => { if (active && generation.current === current) setError(e instanceof Error ? e.message : '人物声音不可用'); });
    void client.rvcModels().then(data => { if(active && generation.current===current) setRvcModels(data); }).catch(() => {});
    return () => { abort.abort();active = false; generation.current++; if (timer) clearTimeout(timer); playback.current?.dispose(); playback.current = null; };
  }, [sessionId, partition,screenplay?.revision,initialMessageId]);
  const showProfiles=useRef((profiles:VoiceLibraryProfile[])=>{
    const mapped:VoicePack[]=profiles.filter(p=>!deletedProfiles.current.has(p.id)).map(profile=>({...profile,
      defaultDelivery:deliveryOptions.find(option=>option.value===profile.defaultDelivery)?.value??'neutral'}));
    for(const profile of mapped)voiceNames.current.set(profile.id,profile.name);
    setPacks(mapped);
    setAuditionId(old=>mapped.some(p=>!p.isDraft&&p.id===old)?old:mapped.find(p=>!p.isDraft)?.id??'');
    setVoiceId(old=>old||mapped.find(canUseVoice)?.id||'');
  }).current;
  useEffect(()=>{
    if(tab!=='read'){setVoiceLoading(false);return;}
    const request=new AbortController();const revision=packRevision.current;setVoiceLoading(true);setVoiceListError('');
    void libraryClient.profiles(voiceQuery,voicePages.at(-1),request.signal).then(page=>{
      if(request.signal.aborted || revision!==packRevision.current)return;
      showProfiles(page.items);setVoiceNext(page.nextCursor);
    }).catch(e=>{if(!request.signal.aborted&&revision===packRevision.current)setVoiceListError(e instanceof Error?e.message:'无法读取声音库');}).finally(()=>{if(!request.signal.aborted)setVoiceLoading(false);});
    return()=>request.abort();
  },[voiceQuery,voicePages,libraryRevision,sessionId,partition,tab,showProfiles]);
  useEffect(()=>{if(body.current)body.current.scrollTop=0;},[tab]);
  useEffect(()=>{if(tab==='folder')setVisitedFolder(true);},[tab]);
  useEffect(()=>{setTab(!sessionId&&initialTab==='read'?'voices':initialTab);},[initialTab,sessionId,partition]);
  useEffect(()=>{
    setMessageId(old=>messages.some(m=>String(m.id)===old)?old:initialMessageId!==undefined&&messages.some(m=>m.id===initialMessageId)?String(initialMessageId):messages.length?String(Math.max(...messages.map(m=>m.id))):'');
  },[messages,initialMessageId,sessionId,partition]);
  useEffect(()=>{if(initialMessageId!==undefined)setMessageId(String(initialMessageId));},[initialMessageId]);
  useEffect(()=>{
    let active=true;setSource(null);setSelectedParagraphs([]);setSourceError('');setReading(null);
    if(messageId===''){setSourceLoading(false);return()=>{active=false;};}
    setSourceLoading(true);
    void client.source(sessionId,partition,Number(messageId),{screenplay}).then(next=>{if(active){setSource(next);setSelectedParagraphs(next.paragraphs.map(p=>p.index));}}).catch(e=>{if(active)setSourceError(e instanceof Error?e.message:'消息段落不可用');}).finally(()=>{if(active)setSourceLoading(false);});
    return()=>{active=false;};
  },[sessionId,partition,messageId,sourceRevision,screenplay?.sourceDigest,screenplay?.revision]);
  // Read-only status: opening the workshop or changing the selection must never
  // start an analysis or a GPU render.
  useEffect(()=>{
    setReading(null);
    if(tab!=='read'||messageId===''||!voiceId||!selectedParagraphs.length)return;
    let active=true;
    void client.source(sessionId,partition,Number(messageId),{voiceId,paragraphs:selectedParagraphs,screenplay})
      .then(next=>{if(active&&next.digest===source?.digest)setReading(next.reading??null);}).catch(()=>{if(active)setReading(null);});
    return()=>{active=false;};
  },[tab,sessionId,partition,messageId,voiceId,selectedParagraphs,readingRevision,rvcModels,packs,screenplay?.sourceDigest,screenplay?.revision,source?.digest]);
  useEffect(()=>{
    if(reading?.state!=='pending')return;
    const job=jobs.find(j=>j.id===reading.jobId);
    if(job&&['ready','failed','cancelled','obsolete'].includes(job.status))setReadingRevision(n=>n+1);
    else{
      const timer=setTimeout(()=>setReadingRevision(n=>n+1),8000);
      return()=>clearTimeout(timer);
    }
  },[reading,jobs]);
  useEffect(() => {
    const fresh=jobs.find(job=>job.id===playing);
    // Never infer revocation from pagination or a raced refresh.
    if (playing && fresh && (fresh.status!=='ready'||!fresh.assetId||fresh.assetId!==playingJob.current?.assetId)) {
      playingJob.current=null;
      playbackAction.current++;feedbackPlayRevision.current++;setFeedbackTarget(null);
      playback.current?.stop();
      setPlaying(''); setPaused(false);
    }
  }, [jobs, playing]);
  async function addPack() {
    if (!file || !name.trim()) return;
    const current = generation.current;
    packRevision.current++; setBusy(true); setError('');
    try {
      const base64 = await fileBase64(file);
      if (current !== generation.current) return;
      const pack = await client.importPack(name.trim(), base64, referenceText.trim());window.dispatchEvent(new CustomEvent('voice-library-changed'));
      if (current === generation.current) { packRevision.current++; setPacks(old => [pack, ...old.filter(p => p.id !== pack.id)].slice(0,50)); setLibraryRevision(n=>n+1); setVoiceId(pack.id); setName(''); setReferenceText(''); setFile(null);
        if(wavInput.current)wavInput.current.value='';
        try{
          const mode=await libraryClient.languageMode(pack.id);
          if(mode!=='zh-to-zh')await libraryClient.setLanguageMode(pack.id,'zh-to-zh',mode);
        }
        catch{if(current===generation.current)setError('档案已创建，请在音色与选角中确认参考语言为中文。');}
      }
    } catch (e) { if (current === generation.current) setError(e instanceof Error ? e.message : '导入失败'); }
    finally { if (current === generation.current) setBusy(false); }
  }
  async function submit(forceNew=false) {
    const id = Number(messageId);
    if (!voiceId || messageId === '' || !messages.some(m => m.id === id) || !source || !selectedParagraphs.length) return;
    if(forceNew&&(!fallbackParagraphs.length||screenplay||!window.confirm('仅重新分析规则回退的 '+fallbackParagraphs.length+' 段，并重新合成所选朗读。将调用阅读模型，可能计费。继续吗？')))return;
    const current = generation.current;
    setBusy(true); setError('');
    try {
      const {job} = await client.submit(sessionId, partition, id, voiceId,{digest:source.digest,paragraphs:[...selectedParagraphs].sort((a,b)=>a-b)},dualExpression?'dual':undefined,screenplay,forceNew?{forceNew:true}:undefined);
      if (current === generation.current) {
        setJobs(old => [job, ...old.filter(j => j.id !== job.id)]);
        setReadingRevision(n=>n+1);
        // A cache hit is playable immediately; the button never becomes a second job.
        if(job.status==='ready'&&job.assetId) void play(job);
      }
    } catch (e) { if (current === generation.current) setError(e instanceof Error ? e.message : '提交配音失败'); }
    finally { if (current === generation.current) setBusy(false); }
  }
  async function cancelJob(jobId:string) {
    const current = generation.current;
    setBusy(true);setError('');
    try {
      const job = await client.cancel(jobId);
      if (current !== generation.current) return;
      setJobs(old => old.map(item => item.id === job.id ? job : item));
      setReadingRevision(n=>n+1);
    } catch (e) { if (current === generation.current) setError(e instanceof Error ? e.message : '取消失败'); }
    finally { if(current===generation.current)setBusy(false); }
  }
  async function readOrPlay() {
    if(reading?.state==='ready'&&reading.jobId){
      const current = generation.current;
      setBusy(true); setError('');
      try {
        const job = await client.job(reading.jobId, sessionId, partition);
        if (current !== generation.current) return;
        setJobs(old => [job, ...old.filter(j => j.id !== job.id)]);
        await play(job);
      } catch (e) { if (current === generation.current) setError(e instanceof Error ? e.message : '播放失败'); }
      finally { if (current === generation.current) setBusy(false); }
      return;
    }
    await submit();
  }
  async function play(job: VoiceJob) {
    if(!matchesView(job)){setError('配音任务与当前朗读来源不一致，请重新打开。');return;}
    if (job.status !== 'ready' || !job.assetId || !playback.current) return;
    const current = generation.current;
    const action = ++playbackAction.current;
    const feedbackRevision=++feedbackPlayRevision.current;
    try { playingJob.current=job;setPlaying(job.id); setPaused(false);setFeedbackTarget(null); await playback.current.play(job.assetId);
      if(current===generation.current&&feedbackRevision===feedbackPlayRevision.current)setFeedbackTarget(job.renderVersion===10&&!job.externalTts&&!job.playbackOnly?{jobId:job.id,assetId:job.assetId}:null); }
    catch (e) { if (current === generation.current && action === playbackAction.current) { playingJob.current=null;setPlaying('');setFeedbackTarget(null); setPaused(false); setError(e instanceof Error ? e.message : '播放失败'); } }
  }
  async function togglePause() {
    if (!playing || !playback.current) return;
    const current = generation.current;
    const action = ++playbackAction.current;
    if (!paused) { playback.current.pause(); setPaused(true); return; }
    try { await playback.current.resume(); if (current === generation.current && action === playbackAction.current) setPaused(false); }
    catch (e) { if (current === generation.current && action === playbackAction.current) setError(e instanceof Error ? e.message : '继续播放失败'); }
  }
  async function bind(characterId: string, nextVoiceId: string) {
    const current=generation.current; const existing=bindings.find(b=>b.characterId===characterId);
    if(!nextVoiceId&&!existing)return;
    setBusy(true); setError('');
    try {
      if(!nextVoiceId&&existing){
        await client.unbind(sessionId,partition,characterId,existing.revision);
        window.dispatchEvent(new CustomEvent('voice-library-changed'));
        if(generation.current===current){
          setBindings(old=>old.filter(b=>b.characterId!==characterId));
          setReadingRevision(n=>n+1);
        }
        return;
      }
      const updated=await client.bind(sessionId,partition,characterId,nextVoiceId,existing?.revision ?? 0);window.dispatchEvent(new CustomEvent('voice-library-changed'));
      if (generation.current===current&&!deletedProfiles.current.has(nextVoiceId)) {
        setBindings(old=>[...old.filter(b=>b.characterId!==characterId),updated]);
        // A binding changes the render settings of this selection.
        setReadingRevision(n=>n+1);
      }
    } catch (e) { if (generation.current===current) setError(e instanceof Error ? e.message : '绑定失败'); }
    finally { if (generation.current===current) setBusy(false); }
  }
  async function scanRvc() { setBusy(true); setError(''); try { setCandidates(await client.scanRvc()); } catch(e) { setError(e instanceof Error ? e.message : 'RVC 扫描失败'); } finally { setBusy(false); } }
  async function registerRvc() {
    if(!candidateModel||!window.confirm('确认信任选中的模型和索引？加载不可信的权重可能执行恶意代码。'))return;
    setBusy(true);setError('');
    try { const model=await client.registerRvc(candidateModel,candidateIndex || null,true); setRvcModels(old=>[model,...old.filter(m=>m.id!==model.id)]); }
    catch(e) { setError(e instanceof Error ? e.message : 'RVC 登记失败'); } finally { setBusy(false); }
  }
  async function updateProfile(id:string,field:'defaultDelivery'|'rvcModelId',save:()=>Promise<VoicePack>){
    const current=generation.current;
    packRevision.current++;setBusy(true);setError('');
    try{
      const result=await save();
      if(current!==generation.current)return;
      packRevision.current++;
      const patch={[field]:result[field]};
      setLibraryRevision(n=>n+1);
      setPacks(old=>old.map(pack=>pack.id===id?{...pack,...patch}:pack));
      setReadingRevision(n=>n+1);
    }finally{if(current===generation.current)setBusy(false);}
  }
  const setRvc=(id:string,modelId:string)=>updateProfile(id,'rvcModelId',()=>client.setPackRvc(id,modelId||null));
  const saveDelivery=(id:string,delivery:VoiceDelivery)=>updateProfile(id,'defaultDelivery',()=>client.setPackDelivery(id,delivery));
  function jobRow(j:VoiceJob){
    const planDescription=voiceJobPlanDescription(j);
    const errorDescription=voiceJobErrorDescription(j.errorCode);
    const renderDescription=voiceJobRenderDescription(j);
    const issue=j.referenceIssue;
    const style=(key:string)=>deliveryOptions.find(o=>o.value===key)?.label??
      ({happy:'开心',normal:'平常',calm:'平静',fearful:'害怕',surprised:'惊讶'} as Record<string,string>)[key]??key;
    const range=voiceRange(j.screenplayParagraphs??j.paragraphs??(reading?.jobId===j.id?reading.paragraphs:undefined));
    return <div key={j.id} className="voice-job">
      <b>{[j.id===playing?'正在播放':'',messageLabel(j),range,j.voiceId?'默认声音 '+voiceName(j.voiceId):''].filter(Boolean).join(' · ')}</b>
      <small>{j.playbackOnly?'已导入 · 仅回放 · ':''}{j.performance?'演绎单句':j.automatic?'自动配音':'手动配音'} · {voiceJobTime(j.createdAt)}</small>
      <span>{screenplay&&j.status==='obsolete'?'剧本或原对话已变化，请回到剧本重新打开朗读。'
        :labels[j.status]+(errorDescription?'（'+errorDescription+'）':'')}</span>
      {planDescription&&<small>{planDescription}</small>}
      {renderDescription&&<small>{renderDescription}</small>}
      {issue&&<p className="workshop-error">第 {issue.segmentIndex+1} 句 · {issue.characterName} · {voiceName(issue.voiceId)}
        {' · '+[...new Set([style(issue.emotion),style(issue.delivery)])].join(' / ')}。请在音色与选角检查这个档案的可用参考，或调整人物绑定。</p>}
      {j.status==='ready'&&j.assetId&&<button onClick={()=>void play(j)}>播放</button>}
      {['failed','cancelled','waiting-resource','waiting-runtime'].includes(j.status)&&
        <button disabled={busy} onClick={()=>void retryJob(j)}>重试</button>}
      {canCancel(j)&&<button disabled={busy} onClick={()=>void cancelJob(j.id)}>取消</button>}
    </div>;
  }
  async function retryJob(job:VoiceJob){
    const current=generation.current;setBusy(true);setError('');
    try{
      const next=await client.retry(job.id);
      if(current!==generation.current)return;
      setJobs(old=>[next,...old.filter(item=>item.id!==next.id)]);
      setReadingRevision(n=>n+1);
    }catch(e){if(current===generation.current)setError(e instanceof Error?e.message:'重试失败');}
    finally{if(current===generation.current)setBusy(false);}
  }
  return <div role="dialog" aria-label="声音工坊" className="voice-workshop workshop-panel" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <header className="workshop-header"><div><h2>声音工坊</h2><p>选择声音与段落，让故事自然读出来</p></div><button onClick={onClose} aria-label="收起声音工坊">收起</button></header>
    <div className="workshop-tabs" role="tablist" aria-label="声音工坊功能">{([{id:'read',label:'1. 段落朗读'},{id:'voices',label:'2. 音色与选角'},{id:'folder',label:'3. 素材加工：ASMR 转中文档案'}] as const).map(item=><button key={item.id} role="tab" disabled={item.id==='read'&&!sessionId} aria-selected={tab===item.id} onClick={()=>{if(tab==='folder'&&item.id!==tab){setFile(null);setAdvanced(false);}if(item.id!==tab)setDistilled(undefined);setTab(item.id);}}>{item.label}</button>)}</div>
    {live&&<div role="status" className="voice-live"><strong>{messageLabel(live)} · {progressLabel(live)}</strong>
      <progress aria-label="朗读进度" max={live.progress?.totalSegments||1} value={live.progress?.totalSegments?live.progress.completedSegments:undefined}/></div>}
    <div className="workshop-body" ref={body}>
    {error && <p className="workshop-error" role="alert">{error}</p>}
    {listError && <p className="workshop-error" role="alert">{listError}</p>}
    {tab==='voices'&&<>
      <section className="workshop-section"><h3>中文底音引擎</h3>
        {draft&&<fieldset disabled={busy} className="tts-form">
          <label>合成服务<select value={draft.backend} onChange={e=>setDraft({...draft,backend:e.target.value as TtsSettings['backend']})}>
            <option value="cosyvoice_local">本地 CosyVoice3（自动托管）</option>
            <option value="voicestudio">本地 VoiceStudio (OmniVoice)</option>
            <option value="edge_tts">Edge-TTS（免费标准中文·0显存）</option>
            <option value="custom_openai">自定义外部 TTS API</option>
          </select></label>
          {draft.backend==='cosyvoice_local'&&<>
            <div className="tts-fields">
              <label>本地声线<select value={draft.cosyVoiceSpeaker} onChange={e=>setDraft({...draft,cosyVoiceSpeaker:e.target.value})}>
                {!speakers.includes(draft.cosyVoiceSpeaker)&&<option disabled value={draft.cosyVoiceSpeaker}>{draft.cosyVoiceSpeaker}（未找到）</option>}
                {speakers.map(name=><option key={name}>{name}</option>)}
              </select></label>
              <button type="button" onClick={()=>refreshSpeakers(n=>n+1)}>刷新声线</button>
              <label>推理模式<select value={draft.cosyVoiceMode} onChange={e=>setDraft({...draft,cosyVoiceMode:e.target.value as TtsSettings['cosyVoiceMode']})}>
                <option value="instruct">指令控制 · instruct</option><option value="zero_shot">零样本克隆 · zero_shot</option><option value="cross_lingual">跨语言 · cross_lingual</option>
              </select></label>
            </div>
            {speakerNote&&<small role="status">{speakerNote}</small>}
            <p className="workshop-note">启用或朗读时自动在安全端口拉起，点释放显存即自动卸载。使用指令模式可按语气朗读，其他模式以参考录音为主。</p>
          </>}
          {draft.backend==='edge_tts'&&<div className="tts-fields">
            <label>中文声线<select value={draft.edgeVoice} onChange={e=>setDraft({...draft,edgeVoice:e.target.value})}>{edgeNames.map(name=><option key={name}>{'zh-CN-'+name+'Neural'}</option>)}</select></label>
            <label>语速偏移<input value={draft.edgeRate} placeholder="+0%" onChange={e=>setDraft({...draft,edgeRate:e.target.value})}/></label>
          </div>}
          {draft.backend==='custom_openai'&&<>
            <label>服务地址<input type="url" value={draft.customBaseUrl} onChange={e=>setDraft({...draft,customBaseUrl:e.target.value})}/></label>
            <small>自动补全 /v1/audio/speech。已有 /v1 时只补 /audio/speech，完整端点保持原样。</small>
            <label>API 密钥<input type="password" autoComplete="new-password" disabled={clearKey} value={key} placeholder={draft.hasApiKey?'已保存，留空保留原密钥':'可选'} onChange={e=>setKey(e.target.value)}/></label>
            {draft.hasApiKey&&<label><input type="checkbox" checked={clearKey} onChange={e=>setClearKey(e.target.checked)}/>清除已存密钥</label>}
            <div className="tts-fields">
              <label>模型<input value={draft.customModel} onChange={e=>setDraft({...draft,customModel:e.target.value})}/></label>
              <label>声线<input value={draft.customVoice} onChange={e=>setDraft({...draft,customVoice:e.target.value})}/></label>
              <label>语速<input type="number" min=".25" max="4" step=".05" value={draft.customSpeed} onChange={e=>setDraft({...draft,customSpeed:Number(e.target.value)})}/></label>
            </div>
            <label><input type="checkbox" checked={!!draft.customInstructions} onChange={e=>setDraft({...draft,customInstructions:e.target.checked})}/>向支持 instructions 的外部服务发送语气指令</label>
          </>}
          {(draft.backend==='cosyvoice_local'&&draft.cosyVoiceMode==='instruct'||draft.backend==='custom_openai'&&draft.customInstructions)&&
            <label>朗读配方（Reading Skill）<select value={draft.readingSkill??'balanced'} onChange={e=>setDraft({...draft,readingSkill:e.target.value as TtsSettings['readingSkill']})}>
              <option value="balanced">均衡清晰</option><option value="asmr_intimate">亲密贴耳</option><option value="drama_expressive">戏剧对白</option>
            </select></label>}
          {draft.backend!=='cosyvoice_local'&&<p className="workshop-note">{draft.backend==='voicestudio'?'使用本地参考录音。试听时使用下方选中的单 WAV 档案。':'朗读正文会发送给所选服务。无需参考录音，RVC 转换仍在本机运行。'}</p>}
          {draft.backend==='custom_openai'&&saved?.hasApiKey&&saved.customBaseUrl!==draft.customBaseUrl&&!key&&!clearKey&&<p role="alert">更换服务地址时，请重新输入密钥或勾选清除原密钥。</p>}
          {draft.backend==='voicestudio'&&<label>试听档案（不改变朗读选择）<select value={auditionId} onChange={e=>{clearPreview();setSample('');setAuditionId(e.target.value);}}><option value="">选择参考录音</option>{packs.filter(p=>!p.isDraft).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
          <div className="workshop-actions"><button className="workshop-primary" disabled={!dirty||draft.backend==='cosyvoice_local'&&!speakers.includes(draft.cosyVoiceSpeaker)} onClick={()=>void saveEngine()}>保存引擎</button>
            <button disabled={dirty||noPreview} onClick={()=>void audition()}>测试中文底音</button></div>
        </fieldset>}
        {notice&&<p role="status">{notice}</p>}
        {sample&&<audio ref={attachPreview} key={sample} autoPlay controls src={sample} aria-label="试听底音"/>}
      </section>
    <VoiceSwitches cosy={activeBackend==='cosyvoice_local'} key={partition+sessionId+':'+deletedProfiles.current.size} {...{sessionId,partition,characters,external}} rvcCount={rvcModels.length} packs={choices} onChanged={()=>{setReading(null);setReadingRevision(n=>n+1);}}/>
    </>}
    {(tab==='folder'||visitedFolder)&&<div hidden={tab!=='folder'}><AsmrWorkbench visible={tab==='folder'} onReady={()=>setLibraryRevision(n=>n+1)} open={profile=>{
      if(deletedProfiles.current.has(profile.id)){setError('该声音档案已删除。');return;}
      packRevision.current++;setPacks(old=>[profile,...old.filter(p=>p.id!==profile.id)].slice(0,50));
      setVoiceQuery('');setVoiceSearch('');setVoicePages([undefined]);setVoiceNext(null);setVoiceListError('');
      setDistilled(profile);setLibraryRevision(n=>n+1);
      setAdvanced(false);setFile(null);setTab('voices');
    }}/></div>}
    {tab==='folder'&&
    <section className="workshop-section"><h3>导入单条中文参考录音</h3>
      <label>声音名称 <input disabled={busy} value={name} onChange={e => setName(e.target.value)} maxLength={100} /></label>
      <label>WAV 录音（最多 10 MiB） <input ref={wavInput} disabled={busy} type="file" accept=".wav,audio/wav" onChange={e => setFile(e.target.files?.[0] ?? null)} /></label>
      <label>录音逐字原文（可留空；不要填翻译字幕） <textarea disabled={busy} value={referenceText} onChange={e => setReferenceText(e.target.value)} rows={3} /></label>
      <button disabled={busy || !file || !name.trim()} onClick={() => void addPack()}>建立声音档案</button>
    </section>}
    {tab==='folder'&&<details className="workshop-section" onToggle={event=>{if(event.currentTarget.open)setAdvanced(true);}}>
      <summary>高级：手动逐段上传与校对工具</summary>
      {advanced&&<><VoiceImportPanel /><VoiceFolderPanel onPackAdded={pack=>{window.dispatchEvent(new CustomEvent('voice-library-changed'));packRevision.current++;setPacks(old=>[pack,...old.filter(p=>p.id!==pack.id)].slice(0,50));setLibraryRevision(n=>n+1);setVoiceId(pack.id);}}/></>}
    </details>}
    {tab==='read'&&(voiceNext||voicePages.length>1||voiceQuery||voiceSearch||voiceListError||packs.length>8)&&<section className="workshop-section" aria-label="声音选择搜索"><form onSubmit={event=>{event.preventDefault();setVoicePages([undefined]);setVoiceQuery(voiceSearch.trim());}}><label>搜索声音 <input value={voiceSearch} maxLength={100} onChange={event=>setVoiceSearch(event.target.value)} placeholder="输入角色名称开头" /></label><button type="submit">搜索声音</button></form>
      {voiceListError&&<p role="alert">{voiceListError}</p>}{voiceLoading&&<p role="status">正在读取声音…</p>}
      <div className="workshop-actions"><button type="button" disabled={voiceLoading||voicePages.length===1} onClick={()=>setVoicePages(old=>old.slice(0,-1))}>声音上一页</button><button type="button" disabled={voiceLoading||!voiceNext} onClick={()=>voiceNext&&setVoicePages(old=>[...old,voiceNext])}>声音下一页</button></div>
      <p className="workshop-note">下方选择项显示当前页；已选声音不会因翻页而改变。标为可试用的档案也可绑定或朗读。</p></section>}
    {tab==='voices'&&<p className="workshop-note">角色声音库的搜索和翻页也会更新试听、共享底音和人物绑定选项。已有绑定会保留。</p>}
    <div hidden={tab!=='voices'}>
    {sessionId && <section><h3>本会话人物声音绑定</h3><p>按人物 ID 保存。更改会立即生效，选「跟随默认声音」可解除绑定。</p>
      {[{id:'@narrator',name:'旁白'},...characters.filter(c=>c.id!=='@narrator')].map(c=><label key={c.id}>{c.name}（{c.id}）
        <select disabled={busy} value={bindings.find(b=>b.characterId===c.id)?.voiceId ?? ''} onChange={e=>void bind(c.id,e.target.value)}>
          <option value="">跟随默认声音（解除绑定）</option>{rvcOptions}{bindings.find(b=>b.characterId===c.id)?.voiceId && !hasOption(bindings.find(b=>b.characterId===c.id)?.voiceId) && <option value={bindings.find(b=>b.characterId===c.id)!.voiceId}>当前绑定（{bindings.find(b=>b.characterId===c.id)!.voiceId}）</option>}{choices.map(p=><option key={p.id} value={p.id} disabled={!canUseVoice(p)}>{p.name}{p.isDraft?(canUseVoice(p)?'（可试用）':'（准备中）'):''}</option>)}
        </select></label>)}
    </section>}
    {tab==='voices'&&<VoiceLibraryPanel libraryRevision={libraryRevision} key={distilled?.id} initialProfile={distilled} rvcModels={rvcModels} disabled={busy}
      onPage={showProfiles}
      trialReady={!!source?.paragraphs.length&&!sourceLoading}
      cast={[{id:'@narrator',name:'旁白'},...characters.filter(c=>c.id!=='@narrator')]}
      onUse={sessionId?(profile,firstOnly)=>{
        const first=source?.paragraphs[0];
        if(firstOnly&&first)setSelectedParagraphs([first.index]);
        voiceNames.current.set(profile.id,profile.name);setVoiceId(profile.id);setReading(null);
        setChosenNotice('已选择「'+profile.name+'」。已绑定的人物会沿用指定声音，确认范围后点击朗读。');
        setTab('read');
      }:undefined}
      onAssign={sessionId?(profile,characterId)=>void bind(characterId,profile.id):undefined}
      onSaveDelivery={saveDelivery} onSetRvc={setRvc}
      onProfileDeleted={id=>{
        deletedProfiles.current.add(id);voiceNames.current.delete(id);
        clearPreview();setSample('');setReading(null);setVoicePages([undefined]);setVoiceNext(null);
        packRevision.current++;setPacks(old=>old.filter(p=>p.id!==id));
        setBindings(old=>old.filter(b=>b.voiceId!==id));setDistilled(undefined);
        setVoiceId(old=>old===id?'':old);setLibraryRevision(n=>n+1);setReadingRevision(n=>n+1);
      }}
      onProfileRenamed={profile=>{voiceNames.current.set(profile.id,profile.name);packRevision.current++;setPacks(old=>old.map(pack=>pack.id===profile.id?{...pack,name:profile.name}:pack));setLibraryRevision(n=>n+1);}} />}
    {tab==='voices'&&
    <section><h3>RVC 本地模型库</h3><p>扫描本机模型并选择登记；批量登记只配对唯一匹配的索引。模型会在生成时加载，请选择来源可信的文件。</p>
      <button disabled={busy} onClick={() => void scanRvc()}>扫描本地 RVC</button>
          <button disabled={busy} onClick={async()=>{
            if(!window.confirm('信任本机权重和索引目录内全部文件？不可信权重可能执行恶意代码。'))return;
            setBusy(true);try{setRvcModels((await workshopRequest('rvc/scan-register',{userConfirmedTrust:true})).models);}catch(e){setError((e as Error).message);}finally{setBusy(false);}
          }}>扫描并批量登记</button>
      <label>搜索已登记模型<input type="search" value={modelQuery} onChange={e=>setModelQuery(e.target.value)} placeholder="名称、分类或音色标签"/></label>
      <div className="tts-models">{models.map(m=><div key={m.id} className="tts-model">
        <span><strong>{m.name??m.id}</strong><small>{[m.category,tags(m)].filter(Boolean).join(' · ')}</small></span>
        <button disabled={busy||dirty||noPreview} onClick={()=>void audition(m.id)}>试听</button>
        {external&&sessionId&&<button disabled={busy} onClick={()=>void bind('@narrator','tts_'+m.id)}>绑定旁白</button>}
        <button onClick={async()=>{
            let suggestion=m.name;
            if(sessionId&&window.confirm('调用阅读导演生成标签建议？会发送模型名称、分类和标签，可能产生费用。取消可直接手动编辑。')){
              try{suggestion=(await workshopRequest('rvc/describe',{id:m.id,sessionId,confirmSendName:true})).label;}catch(e){setError((e as Error).message);}
            }
            const label=window.prompt('显示名称及音色标签',suggestion);if(label===null)return;
            try{const {model}=await workshopRequest('rvc/label',{id:m.id,label});setRvcModels(old=>old.map(item=>item.id===m.id?model:item));}catch(e){setError((e as Error).message);}
          }}>编辑标签</button></div>)}{!models.length&&<small>暂无匹配模型</small>}</div>
      {candidates.length>0&&<><label>模型 <select value={candidateModel} onChange={e=>{setCandidateModel(e.target.value);setCandidateIndex(candidates.find(c=>c.id===e.target.value)?.pairedIndexId??"");}}><option value="">请选择</option>{candidates.filter(c=>c.kind==='model').map(c=><option key={c.id} value={c.id}>{c.category} / {c.name}</option>)}</select></label>
      <label>索引（可选） <select value={candidateIndex} onChange={e=>setCandidateIndex(e.target.value)}><option value="">不使用索引</option>{candidates.filter(c=>c.kind==='index').map(c=><option key={c.id} value={c.id}>{c.category} / {c.name}</option>)}</select></label>
      <button disabled={busy || !candidateModel} onClick={()=>void registerRvc()}>登记所选模型</button></>}
    </section>}
    </div>
    <div hidden={tab!=='read'}>
    <section className="workshop-section"><h3>{readTitle}</h3>
      {chosenNotice&&<p className="workshop-note" role="status">{chosenNotice}</p>}
      {external&&<p className="workshop-note">当前使用 {baseLabel(activeBackend)}，{activeBackend==='cosyvoice_local'?'正文在本机合成。':'正文会发送至该服务。'}选择本地档案仅沿用语气和 RVC 设置。</p>}
      <label>声音 <select value={voiceId} onChange={e=>{setChosenNotice('');setVoiceId(e.target.value);}}><option value="">请选择声音</option>{voiceId&&!hasOption(voiceId)&&<option value={voiceId}>已选择（{voiceName(voiceId)}）</option>}{selectable.map(p => <option value={p.id} key={p.id} disabled={!canUseVoice(p)}>{p.name}{p.isDraft?(canUseVoice(p)?'（可试用）':'（准备中）'):''}</option>)}</select></label>
      {screenplay ? <p className="workshop-note">{messages.find(m=>m.id===Number(messageId))?.label} · 剧本 v{screenplay.revision}。按时间顺序朗读对白与旁白，跳过动作和音效。停顿按最近的可用时长估算，实际语速取决于合成。</p>
        : <label>已保存消息 <select value={messageId} onChange={e => setMessageId(e.target.value)}><option value="">请选择消息</option>{[...messages].sort((a,b)=>b.id-a.id).map(m => <option key={m.id} value={String(m.id)}>{m.label}</option>)}</select></label>}
      <button disabled={sourceLoading||messageId===''} onClick={()=>setSourceRevision(old=>old+1)}>{screenplay?'重新读取剧本':'重新读取正文'}</button>
      {!messages.length&&<p className="workshop-note">当前没有可朗读的已保存回复。先完成一轮对话，再从回复旁的“朗读”打开。</p>}
      {!choices.length&&!voiceLoading&&<p className="workshop-note">可在「音色与选角」选择底音引擎，也可在「素材加工」导入录音。</p>}
      {sourceLoading&&<p role="status" className="workshop-note">正在读取消息段落…</p>}
      {sourceError&&<p role="alert" className="workshop-error">{sourceError}</p>}
      {source&&<fieldset className="voice-paragraph-picker"><legend>选择朗读范围 · 已选 {selectedParagraphs.length}/{source.paragraphs.length}</legend><div className="workshop-actions"><button onClick={()=>setSelectedParagraphs(source.paragraphs.map(p=>p.index))}>全选</button><button onClick={()=>setSelectedParagraphs([])}>清空</button></div>{source.paragraphs.map(p=><label key={p.index} className="voice-paragraph-choice"><input type="checkbox" checked={selectedParagraphs.includes(p.index)} onChange={e=>setSelectedParagraphs(old=>e.target.checked?[...old,p.index]:old.filter(i=>i!==p.index))}/><span><small>第 {p.index+1} 段{fallbackParagraphs.includes(p.index)&&' · 规则回退'}{screenplay&&<> · {p.speaker||'未署名'}{p.unresolved?'（人物未匹配，按旁白朗读）':''}</>}</small>{p.text}</span></label>)}</fieldset>}
      {source&&reading?.speakers&&reading.speakers.length>0&&(()=>{
        const unbound=reading.speakers.filter(speaker=>!speaker.bound);
        // A narrator left unbound is the normal case: the selected profile reads it.
        const unnamed=unbound.filter(speaker=>speaker.id!=='@narrator');
        const fallback=reading.fallbackVoiceName??'所选声音';
        const legend=unnamed.length?`${unbound.length} 个未绑定`:unbound.length?'旁白用所选声音':'全部已绑定';
        return <fieldset className="voice-speaker-picker"><legend>本段人物 · {legend}</legend><small>此处改动会保存到本会话，后续朗读也会使用。</small>
          {unnamed.length>0&&<p className="workshop-note" role="status">{reading.speakersEstimated?'按当前正文预估：':''}{unnamed.map(s=>s.name).join('、')} 还没绑定声音，会统一用「{fallback}」朗读；在这里改好再点朗读即可{reading.plansCached>0?'（改绑定会重新合成，但不会再调用阅读模型）':''}。</p>}
          {reading.speakers.map(speaker=><label key={speaker.id}>{speaker.name}
            <select value={speaker.voiceId ?? ''} disabled={busy} onChange={event=>void bind(speaker.id,event.target.value)}>
              <option value="">跟随默认（用「{fallback}」）</option>
              {speaker.voiceId&&!hasOption(speaker.voiceId)&&<option value={speaker.voiceId}>当前绑定（{speaker.voiceName??speaker.voiceId}）</option>}
              {rvcOptions}{choices.map(pack=><option key={pack.id} value={pack.id} disabled={!canUseVoice(pack)}>{pack.name}{pack.isDraft?(canUseVoice(pack)?'（可试用）':'（准备中）'):''}</option>)}
            </select></label>)}
        </fieldset>;
      })()}
      <label><input type="checkbox" checked={dualExpression} onChange={e=>setDualExpression(e.target.checked)} />双维语气（实验）</label>
      {dualExpression&&!screenplay&&external&&<p className="workshop-note">{activeBackend==='cosyvoice_local'?'CosyVoice3 在指令模式下按语气合成。':activeBackend==='edge_tts'?'Edge-TTS 通过音高、语速和音量近似表达语气。':'自定义接口仅在开启语气指令后发送 instructions。'}</p>}
      {dualExpression&&!screenplay&&!external&&<p className="workshop-note">阅读模型会分别判断情绪和说话方式，并尝试选择对应参考录音。当前 OmniVoice 不支持任意情绪文字指令，组合语气可能回退；请以试听效果为准。</p>}
      {reading&&reading.planTotal>0&&<p className="workshop-note" role="status">已选 {reading.planTotal} 段。{!screenplay&&(reading.plansCached===reading.planTotal?'阅读计划已缓存，复听不会再调用阅读模型。':`已缓存 ${reading.plansCached} 段计划，本次只分析缺失的 ${reading.planTotal-reading.plansCached} 段。`)}{reading.state==='ready'?' 成品已保存，可直接播放。':reading.state==='pending'?' 正在合成，完成后按钮会变为播放。':''}</p>}
      <p className="workshop-note">{screenplay?'人物按剧本署名分配。语气提示在本地匹配常见表达，不额外调用阅读模型。缺少相应参考时可能回退，请以试听为准。':'同一条回复的所选段落会一起分析，人物或语气变化时分别合成。'}</p>
      {!screenplay&&fallbackParagraphs.length>0&&<div className="voice-reanalyze">
        <p>{voiceRange(fallbackParagraphs)} 上次采用规则判断。可继续使用原朗读，或只让阅读模型重新分析这些段落并合成所选范围。</p>
        <button disabled={busy||reading?.state==='pending'||!source||!voiceId} onClick={()=>void submit(true)}>重新分析回退段（可能计费）</button>
      </div>}
    </section>
    {sessionId && !screenplay && <details className="voice-auto-settings"><summary>新回复自动配音（可选）</summary><VoiceAutoSettings sessionId={sessionId} partition={partition} packs={selectable.filter(canUseVoice)} /></details>}
    <section className="workshop-section voice-current">
      <h3>{screenplay?'本幕配音任务':'本条配音任务'}</h3>
      {selectedJob?jobRow(selectedJob):<p className="workshop-note">生成后会在这里显示进度和播放按钮。</p>}
      {playingRow&&playingRow.id!==selectedJob?.id&&jobRow(playingRow)}
      {feedbackTarget&&sessionId&&<VoicePlaybackFeedback key={JSON.stringify([sessionId,partition,feedbackTarget.jobId,feedbackTarget.assetId])} audio={audio} jobId={feedbackTarget.jobId} assetId={feedbackTarget.assetId} scopeKey={`${sessionId}:${partition}`} sessionId={sessionId} partition={partition} />}
    </section>
    {!!otherJobs.length&&<details className="voice-history">
      <summary>其他配音任务 · {otherJobs.length}</summary>
      {otherJobs.map(jobRow)}
    </details>}
    </div>
    </div>
    <footer className="voice-transport" hidden={tab!=='read'&&!playing}>
      <div className="voice-read-actions" hidden={tab!=='read'}>
        <span>{[messages.find(m=>m.id===Number(messageId))?.label,voiceName(voiceId)||'未选声音',selectedParagraphs.length+' 段'].filter(Boolean).join(' · ')}</span>
        <button className="workshop-primary" disabled={busy || !voiceId || messageId === '' || sourceLoading || !source || !selectedParagraphs.length || reading?.state==='pending'} onClick={() => void readOrPlay()}>{reading?.state==='pending' ? '处理中…' : reading?.state==='ready' ? (playing===reading.jobId ? '重新播放' : '播放这段朗读') : '朗读'+(source&&selectedParagraphs.length===source.paragraphs.length?wholeLabel:'所选段落')}</button>
        {canCancel(cancelTarget)&&<button type="button" disabled={busy} onClick={()=>void cancelJob(cancelTarget!.id)}>取消生成</button>}
      </div>
      <div className="voice-player" hidden={!playing}>
        <audio ref={audio} controls onEnded={() => { playingJob.current=null;playbackAction.current++; setPlaying(''); setPaused(false); }} onPlay={() => { playbackAction.current++; setPaused(false); }}
          onPause={() => { if (audio.current?.getAttribute('src') && audio.current.paused && !audio.current.ended) { playbackAction.current++; playback.current?.pause(); setPaused(true); } }} aria-label="配音播放器" />
        {playing && <><button type="button" onClick={() => void togglePause()}>{paused ? '继续播放' : '暂停播放'}</button>
          <button type="button" onClick={() => { playingJob.current=null;playbackAction.current++;feedbackPlayRevision.current++; playback.current?.stop(); setPlaying('');setFeedbackTarget(null); setPaused(false); }}>停止播放</button></>}
      </div>
    </footer>
  </div>;
}

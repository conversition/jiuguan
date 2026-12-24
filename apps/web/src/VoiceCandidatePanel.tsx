import React,{useEffect,useRef,useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceImportClient,type VoiceImportFile,type VoiceCandidateRef} from './voiceImportClient.ts';
import {createVoiceLibraryClient,type VoiceLibraryProfile} from './voiceLibraryClient.ts';
import {voiceFolderHint} from './voiceFolderHints.ts';
import {voiceDirectoryOptions,type VoiceDirectoryMapping} from './voiceDirectoryMapping.ts';

const imports=createVoiceImportClient(authFetch),library=createVoiceLibraryClient(authFetch);
const emotions=[['','未指定'],['neutral','自然'],['happy','兴奋'],['sad','悲伤'],['angry','生气']] as const;
const deliveries=[['','未指定'],['normal','正常'],['gentle','温柔'],['whisper','耳语']] as const;

export function VoiceCandidatePanel({file,candidate,onClose,suggestion,onMapDirectory,preparedDigest}:{file:VoiceImportFile;candidate:VoiceCandidateRef;onClose():void;suggestion:VoiceDirectoryMapping|null;onMapDirectory(mapping:VoiceDirectoryMapping):void;preparedDigest?:string}) {
  const [folderHint]=useState(()=>voiceFolderHint(file.relativePath,suggestion?.directory));
  const [query,setQuery]=useState(''),[profiles,setProfiles]=useState<VoiceLibraryProfile[]>([]),[cursor,setCursor]=useState<string|null>(null),[voiceId,setVoiceId]=useState(suggestion?.voiceId??''),[voiceName,setVoiceName]=useState(suggestion?.voiceName??''),[newName,setNewName]=useState('');
  const directories=voiceDirectoryOptions(file.relativePath);
  const [directory,setDirectory]=useState(suggestion?.directory??directories.at(-1)??'');
  const [emotion,setEmotion]=useState(folderHint?.emotion??''),[delivery,setDelivery]=useState(folderHint?.delivery??''),[transcript,setTranscript]=useState(''),[language,setLanguage]=useState(''),[speaker,setSpeaker]=useState(false),[overlap,setOverlap]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[audio,setAudio]=useState('');const request=useRef(0);
  const [transcriptJob,setTranscriptJob]=useState<Record<string,unknown>|null>(null),[transcriptAvailable,setTranscriptAvailable]=useState(false),[transcriptBusy,setTranscriptBusy]=useState(false);
  const [autoTranscriptIssue,setAutoTranscriptIssue]=useState('');
  const [autoTranscriptLocation,setAutoTranscriptLocation]=useState<{jobId:string;fileId:string;candidateIndex:number;relativePath:string}|null>(null);
  useEffect(()=>{let live=true;library.profiles().then(page=>{if(live){setProfiles(page.items);setCursor(page.nextCursor);}}).catch(e=>{if(live)setError(e instanceof Error?e.message:'角色库不可用');});return()=>{live=false;request.current++;};},[]);
  useEffect(()=>()=>{if(audio)URL.revokeObjectURL(audio);},[audio]);
  useEffect(()=>{let live=true;const load=()=>imports.transcript(file,candidate).then(value=>{if(!live)return;setTranscriptJob(value.job&&typeof value.job==='object'?value.job as Record<string,unknown>:null);const capability=value.capability as {available?:boolean}|undefined;if(capability)setTranscriptAvailable(capability.available===true);setAutoTranscriptIssue(typeof value.autoBlocked==='string'?value.autoBlocked:typeof value.autoError==='string'?value.autoError:'');const blocked=value.autoBlockedJob as {jobId?:unknown;fileId?:unknown;relativePath?:unknown;candidateIndex?:unknown}|null;setAutoTranscriptLocation(blocked&&typeof blocked.jobId==='string'&&typeof blocked.fileId==='string'&&typeof blocked.relativePath==='string'&&Number.isSafeInteger(blocked.candidateIndex)?{jobId:blocked.jobId,fileId:blocked.fileId,relativePath:blocked.relativePath,candidateIndex:Number(blocked.candidateIndex)}:null);}).catch(()=>{});void load();const timer=setInterval(()=>void load(),5000);return()=>{live=false;clearInterval(timer);};},[file,candidate]);
  async function search(next?:string){setError('');try{const page=await library.profiles(query,next);setProfiles(old=>next?[...old,...page.items]:page.items);setCursor(page.nextCursor);}catch(e){setError(e instanceof Error?e.message:'角色库不可用');}}
  async function create(){if(!newName.trim())return;setBusy(true);setError('');try{const profile=await library.create(newName.trim());window.dispatchEvent(new CustomEvent('voice-library-changed'));setProfiles(old=>[profile,...old]);setVoiceId(profile.id);setVoiceName(profile.name);setSpeaker(false);setNewName('');}catch(e){setError(e instanceof Error?e.message:'创建失败');}finally{setBusy(false);}}
  async function preview(){const id=++request.current;setError('');try{const blob=preparedDigest?await imports.preparedAudio(file,candidate,preparedDigest):await imports.candidateAudio(file,candidate);if(request.current===id)setAudio(URL.createObjectURL(blob));}catch(e){if(request.current===id)setError(e instanceof Error?e.message:'试听失败');}}
  async function transcribe(action:'start'|'cancel'){setTranscriptBusy(true);setError('');try{const value=await imports.transcript(file,candidate,action);setTranscriptJob(value.job&&typeof value.job==='object'?value.job as Record<string,unknown>:null);}catch(e){setError(e instanceof Error?e.message:'转写操作失败');}finally{setTranscriptBusy(false);}}
  async function retryBlocked(){if(!autoTranscriptLocation)return;setTranscriptBusy(true);setError('');try{await imports.retryTranscript(autoTranscriptLocation.jobId,autoTranscriptLocation.fileId,autoTranscriptLocation.candidateIndex);setAutoTranscriptIssue('');setAutoTranscriptLocation(null);setMessage('已重试最近失败的转写；成功后自动队列将继续。');}catch(e){setError(e instanceof Error?e.message:'转写重试失败');}finally{setTranscriptBusy(false);}}
  async function save(){if(!voiceId||!speaker||!overlap)return;setBusy(true);setError('');setMessage('');try{await imports.publishCandidate(file,candidate,{voiceId,speakerConfirmed:speaker,overlapClearConfirmed:overlap,emotion:emotion||null,delivery:delivery||null,referenceText:transcript.trim(),language:language.trim()||null});window.dispatchEvent(new CustomEvent('voice-library-changed'));setMessage('已保存到角色声音档案。');}catch(e){setError(e instanceof Error?e.message:'保存失败');}finally{setBusy(false);}}
  const transcriptResult=transcriptJob?.result&&typeof transcriptJob.result==='object'?transcriptJob.result as {text?:unknown;language?:unknown;device?:unknown;expression?:{emotion?:unknown;calibrated?:unknown};expressionError?:unknown}:null;
  const suggestedEmotion=transcriptResult?.expression?.calibrated===false&&['neutral','happy','sad','angry'].includes(String(transcriptResult.expression.emotion))?String(transcriptResult.expression.emotion):null;
  const transcriptRunning=transcriptJob?.status==='running'||transcriptJob?.status==='queued';
  return <section className="workshop-section" aria-label="保存参考录音">
    <h4>保存参考录音</h4><p className="workshop-note">{file.relativePath} · {(candidate.startMs/1000).toFixed(1)}–{(candidate.endMs/1000).toFixed(1)} 秒。先试听；不确定的片段可以暂时跳过。</p>
    <div className="workshop-actions"><button type="button" onClick={()=>void preview()}>试听片段</button><button type="button" onClick={onClose}>关闭</button></div>
    {audio&&<audio controls src={audio} aria-label="候选录音试听" />}
    <label className="workshop-field">搜索角色<input value={query} onChange={e=>setQuery(e.target.value)} /></label>
    <button type="button" onClick={()=>void search()}>搜索</button>{cursor&&<button type="button" onClick={()=>void search(cursor)}>加载更多</button>}
    <label className="workshop-field">保存到角色<select value={voiceId} onChange={e=>{const id=e.target.value;setVoiceId(id);setVoiceName(profiles.find(profile=>profile.id===id)?.name??'');setSpeaker(false);}}><option value="">请选择角色</option>{voiceId&&!profiles.some(profile=>profile.id===voiceId)&&<option value={voiceId}>{voiceName}（{voiceId}）</option>}{profiles.map(profile=><option key={profile.id} value={profile.id}>{profile.name}（{profile.id}）</option>)}</select></label>
    {suggestion&&<p className="workshop-note">角色建议来自已保存的目录映射，不能证明人物身份，请逐段试听确认。</p>}
    {!!directories.length&&<><p className="workshop-note">单角色目录可选择最上层目录；多角色目录可分别选择每个角色的一级子目录。建议仅对本次导入生效，子目录可以覆盖上层建议。</p><div className="workshop-actions"><label>目录建议范围<select value={directory} onChange={e=>setDirectory(e.target.value)}>{directories.map(path=><option key={path} value={path}>{path}</option>)}</select></label><button type="button" disabled={!voiceId||!voiceName||!directory} onClick={()=>onMapDirectory({jobId:file.jobId,directory,voiceId,voiceName})}>将所选角色用于此目录的复核建议</button></div></>}
    <label className="workshop-field">新角色名称<input value={newName} maxLength={100} onChange={e=>setNewName(e.target.value)} /></label><button type="button" disabled={busy||!newName.trim()} onClick={()=>void create()}>新建角色</button>
    <div className="workshop-actions"><label>情绪<select value={emotion} onChange={e=>setEmotion(e.target.value)}>{emotions.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label><label>说话方式<select value={delivery} onChange={e=>setDelivery(e.target.value)}>{deliveries.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label></div>
    {folderHint&&<p className="workshop-note">初始标签来自文件夹名称「{folderHint.folder}」，并非模型识别，可自行修改。</p>}
    <label className="workshop-field">录音原文（可留空）<input value={transcript} maxLength={2000} onChange={e=>setTranscript(e.target.value)} /></label>
    <label className="workshop-field">录音语言（可留空）<input value={language} maxLength={35} placeholder="例如 ja、zh、en" onChange={e=>setLanguage(e.target.value)} /></label>
    {!transcript.trim()&&<p className="workshop-note">未填写参考录音原文时，合成会使用跨语言参考模式，音色还原可能变化。可以先转写并对照录音核对，再保存。</p>}
    <div className="workshop-actions"><button type="button" disabled={transcriptBusy||transcriptRunning||!transcriptAvailable} onClick={()=>void transcribe('start')}>本地转写</button>{transcriptRunning&&<button type="button" disabled={transcriptBusy} onClick={()=>void transcribe('cancel')}>停止转写</button>}</div>
    {!transcriptAvailable&&<p className="workshop-note">配置本地 Whisper 模型后可使用机器转写。</p>}
    {transcriptAvailable&&!transcriptJob&&!autoTranscriptIssue&&<p className="workshop-note">候选会在声音资源空闲时自动转写，也可手动启动。</p>}
    {autoTranscriptIssue&&<p role="alert" className="workshop-error">自动转写已暂停或跳过：{autoTranscriptIssue==='voice-transcript-auto-repeated-failures'?'连续转写失败，请检查环境并手动重试最近失败的片段':autoTranscriptIssue==='voice-transcript-auto-worker-unavailable'?'转写程序无法启动，请检查配置并重试最近失败的片段':'该片段暂不可自动转写，可手动重试'}</p>}
    {autoTranscriptLocation&&<div><p className="workshop-note">最近失败位置：{autoTranscriptLocation.relativePath} · 第 {autoTranscriptLocation.candidateIndex+1} 段。</p><button type="button" disabled={transcriptBusy} onClick={()=>void retryBlocked()}>重试最近失败的转写</button></div>}
    {transcriptRunning&&<p role="status" className="workshop-note">正在本地转写，可能需要几分钟。</p>}
    {transcriptJob?.status==='failed'&&<p role="alert" className="workshop-error">转写未完成：{transcriptJob.errorCode==='voice-transcript-cuda-unavailable'?'GPU 不可用，请检查 CUDA 环境后重试':transcriptJob.errorCode==='voice-transcript-device-mismatch'?'转写模型未在指定 GPU 上运行':String(transcriptJob.errorCode??'未知原因')}</p>}
    {transcriptJob?.status==='needs-review'&&typeof transcriptResult?.text==='string'&&<div><p className="workshop-note">机器转写{transcriptResult.device==='cuda'?' · GPU':transcriptResult.device==='cpu'?' · CPU':''}（请对照录音核对）：{transcriptResult.text}</p><button type="button" onClick={()=>{setTranscript(String(transcriptResult.text).slice(0,2000));if(typeof transcriptResult.language==='string'&&/^[A-Za-z0-9-]{1,35}$/u.test(transcriptResult.language))setLanguage(transcriptResult.language);}}>使用此转写</button></div>}
    {suggestedEmotion&&<div><p className="workshop-note">此片段的声音情绪候选：{emotions.find(([value])=>value===suggestedEmotion)?.[1]}。这是音频模型判断，尚未校准；请试听核对。耳语、温柔等说话方式仍需另行确认。</p><button type="button" onClick={()=>setEmotion(suggestedEmotion)}>采用此情绪候选</button></div>}
    {transcriptResult?.expression&&!suggestedEmotion&&<p className="workshop-note">该片段的情绪未能归类，请试听后选择。</p>}
    {typeof transcriptResult?.expressionError==='string'&&<p role="alert">录音情绪分析未完成，已保留转写结果；请检查本地情绪模型并重试转写。</p>}
    <label><input type="checkbox" checked={speaker} onChange={e=>setSpeaker(e.target.checked)} />我已试听，确认这是所选角色的声音</label>
    <label><input type="checkbox" checked={overlap} onChange={e=>setOverlap(e.target.checked)} />我已试听，确认没有其他人同时说话</label>
    <button type="button" disabled={busy||!voiceId||!speaker||!overlap} onClick={()=>void save()}>保存到角色</button>
    {error&&<p role="alert" className="workshop-error">{error}</p>}{message&&<p role="status" className="workshop-note">{message}</p>}
  </section>;
}

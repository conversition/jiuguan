import React, {useEffect, useRef, useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceImportClient, type VoiceImportFile, type VoiceImportPlanSummary, type VoiceImportStatus, type VoiceCandidateRef, type VoiceCandidatePage, type VoicePreparedItem} from './voiceImportClient.ts';
import {createVoiceImportPlan,matchVoiceImportPlan,voiceImportFileFingerprint,type VoiceImportPlanFile} from './voiceImportPlan.ts';
import {VoiceCandidatePanel} from './VoiceCandidatePanel.tsx';
import {type VoiceDirectoryMapping} from './voiceDirectoryMapping.ts';
import {createVoiceRoleMappingClient} from './voiceRoleMappingClient.ts';
import {VoiceRoleMappingList} from './VoiceRoleMappingList.tsx';

const client = createVoiceImportClient(authFetch);
const mappings = createVoiceRoleMappingClient(authFetch);
const isAudio = (name:string) => /\.(wav|mp3|flac|m4a|ogg|opus|aac|aif|aiff|wma)$/iu.test(name);
type SpeakerWindow = {id:string;startMs:number;endMs:number;clusterProposal:string|null};
type SpeakerBatchPage = {items:Array<{batchIndex:number;result:{windows:SpeakerWindow[]}}>;nextCursor:number|null};
const CANDIDATES_PER_PAGE=50;
function speakerWindowIndex(window:SpeakerWindow):number|null {
  const match=/^window_(\d+)$/u.exec(window.id);if(!match)return null;
  const index=Number(match[1]);return Number.isSafeInteger(index)&&index>=0&&window.id===`window_${String(index).padStart(4,'0')}`?index:null;
}

function parseSpeakerBatchPage(value:Record<string,unknown>):SpeakerBatchPage {
  if(!Array.isArray(value.items)||value.items.length>1||!(value.nextCursor===null||Number.isSafeInteger(value.nextCursor)&&Number(value.nextCursor)>=0)) throw new Error('声纹分批结果不完整');
  for(const entry of value.items) {
    if(!entry||typeof entry!=='object'||!Number.isSafeInteger(entry.batchIndex)||entry.batchIndex<0||!entry.result||typeof entry.result!=='object'||!Array.isArray(entry.result.windows)||entry.result.windows.length>128
      ||entry.result.windows.some((window:SpeakerWindow)=>!window||typeof window.id!=='string'||!Number.isSafeInteger(window.startMs)||!Number.isSafeInteger(window.endMs)||window.startMs<0||window.endMs<=window.startMs||!(window.clusterProposal===null||typeof window.clusterProposal==='string')))throw new Error('声纹分批结果不完整');
  }
  return value as SpeakerBatchPage;
}

/** Browser folder uploads only. Analysis and publishing are separate stages. */
export function VoiceImportPanel() {
  const picker=useRef<HTMLInputElement>(null), abort=useRef<AbortController|null>(null);
  const mounted=useRef(true);
  const [asmrMode,setAsmr]=useState(false);
  const [files,setFiles]=useState<File[]>([]),[busy,setBusy]=useState(false),[status,setStatus]=useState(''),[error,setError]=useState('');
  const [page,setPage]=useState<{items:VoiceImportFile[];nextCursor:string|null}|null>(null),[cursors,setCursors]=useState<Array<string|undefined>>([undefined]);
  const [plans,setPlans]=useState<{items:VoiceImportPlanSummary[];nextCursor:string|null}|null>(null),[planCursors,setPlanCursors]=useState<Array<string|undefined>>([undefined]);
  const [progressJob,setProgressJob]=useState(''),[progress,setProgress]=useState<VoiceImportStatus|null>(null),[progressError,setProgressError]=useState('');
  const [refresh,setRefresh]=useState(0),[analysisText,setAnalysisText]=useState('');
  const [windows,setWindows]=useState<VoiceCandidateRef[]>([]),[candidateFile,setCandidateFile]=useState<VoiceImportFile|null>(null),[selectedCandidate,setSelectedCandidate]=useState<VoiceCandidateRef|null>(null);
  const [speakerFile,setSpeakerFile]=useState<VoiceImportFile|null>(null),[speakerJob,setSpeakerJob]=useState<Record<string,unknown>|null>(null);
  const [speakerAutoError,setSpeakerAutoError]=useState('');
  const [speakerRefresh,setSpeakerRefresh]=useState(0);
  const [candidatePage,setCandidatePage]=useState(0);
  const [candidatePageData,setCandidatePageData]=useState<VoiceCandidatePage|null>(null),[candidateLoading,setCandidateLoading]=useState(false);
  const [prepared,setPrepared]=useState<VoicePreparedItem[]>([]),[preparedError,setPreparedError]=useState(''),[preparedBlocked,setPreparedBlocked]=useState(''),[preparedRefresh,setPreparedRefresh]=useState(0);
  const candidateRequest=useRef(0);
  const [batchCursors,setBatchCursors]=useState<Array<number|undefined>>([undefined]);
  const [batchOwner,setBatchOwner]=useState<string|null>(null);
  const [batchPage,setBatchPage]=useState<SpeakerBatchPage|null>(null),[batchError,setBatchError]=useState('');
  const [mappingRefresh,setMappingRefresh]=useState(0),[mappingBusy,setMappingBusy]=useState(false),[mappingError,setMappingError]=useState(''),[mappingMessage,setMappingMessage]=useState('');
  const [resolved,setResolved]=useState<{key:string;suggestion:VoiceDirectoryMapping|null;error:string}|null>(null);
  const candidateKey=candidateFile&&selectedCandidate?JSON.stringify([candidateFile.jobId,candidateFile.fileId,selectedCandidate.index,selectedCandidate.sourceDigest,selectedCandidate.startMs,selectedCandidate.endMs]):'';
  const mappingContext=useRef({key:candidateKey,version:0});
  if(mappingContext.current.key!==candidateKey)mappingContext.current={key:candidateKey,version:mappingContext.current.version+1};
  useEffect(()=>{mounted.current=true;picker.current?.setAttribute('webkitdirectory','');return()=>{mounted.current=false;candidateRequest.current++;abort.current?.abort();};},[]);
  useEffect(()=>{let active=true;const load=()=>client.files(cursors.at(-1)).then(value=>{if(active)setPage(value);}).catch(e=>{if(active)setError(e instanceof Error?e.message:'无法读取导入任务');});void load();const timer=setInterval(()=>void load(),5000);return()=>{active=false;clearInterval(timer);};},[cursors,refresh]);
  useEffect(()=>{let active=true;const load=()=>client.plans(planCursors.at(-1)).then(value=>{if(active){setPlans(value);setProgressJob(old=>value.items.some(item=>item.jobId===old)?old:value.items[0]?.jobId??'');}}).catch(e=>{if(active)setError(e instanceof Error?e.message:'无法读取目录任务');});void load();const timer=setInterval(()=>void load(),5000);return()=>{active=false;clearInterval(timer);};},[planCursors,refresh]);
  useEffect(()=>{if(!progressJob){setProgress(null);return;}let active=true;setProgress(null);setProgressError('');const load=()=>client.progress(progressJob).then(value=>{if(active){setProgress(value);setProgressError('');}}).catch(e=>{if(active)setProgressError(e instanceof Error?e.message:'导入进度暂不可用');});void load();const timer=setInterval(()=>void load(),10000);return()=>{active=false;clearInterval(timer);};},[progressJob,refresh]);
  useEffect(()=>{if(!speakerFile)return;let active=true;const load=()=>client.speaker(speakerFile).then(value=>{if(active){setSpeakerJob(value.job && typeof value.job==='object'?value.job as Record<string,unknown>:null);setSpeakerAutoError(typeof value.autoError==='string'?value.autoError:'');}}).catch(e=>{if(active)setError(e instanceof Error?e.message:'声纹结果不可用');});void load();const timer=setInterval(()=>void load(),5000);return()=>{active=false;clearInterval(timer);};},[speakerFile,speakerRefresh]);
  useEffect(()=>{if(!candidateKey||!candidateFile)return;let live=true;setResolved(null);setMappingError('');setMappingMessage('');
    void mappings.resolve(candidateFile.jobId,candidateFile.fileId,candidateFile.relativePath).then(item=>{if(live)setResolved({key:candidateKey,suggestion:item?.voiceId?{jobId:item.jobId,directory:item.directory,voiceId:item.voiceId,voiceName:item.voiceId}:null,error:''});})
      .catch(e=>{if(live)setResolved({key:candidateKey,suggestion:null,error:e instanceof Error?e.message:'目录建议不可用'});});return()=>{live=false;};},[candidateKey]);
  useEffect(()=>{if(!candidateFile||!candidatePageData){setPrepared([]);return;}let live=true;setPrepared([]);setPreparedError('');setPreparedBlocked('');
    const load=()=>client.prepared(candidateFile,candidatePageData.analysisDigest,candidatePageData.offset?candidatePageData.offset-1:undefined).then(value=>{if(live){setPrepared(value.items);setPreparedBlocked(value.autoBlocked??'');}}).catch(e=>{if(live)setPreparedError(e instanceof Error?e.message:'录音准备状态不可用');});
    void load();const timer=setInterval(()=>void load(),5000);return()=>{live=false;clearInterval(timer);};},[candidateFile,candidatePageData,preparedRefresh]);
  const batchCount=typeof speakerJob?.batchCount==='number'?speakerJob.batchCount:0;
  const completedBatchCount=typeof speakerJob?.completedBatchCount==='number'?speakerJob.completedBatchCount:0;
  const speakerJobId=typeof speakerJob?.id==='string'?speakerJob.id:null;
  useEffect(()=>{setBatchOwner(speakerJobId);setBatchCursors([undefined]);setBatchPage(null);setBatchError('');},[speakerFile,speakerJobId]);
  useEffect(()=>{if(!speakerFile||!speakerJobId||batchOwner!==speakerJobId||batchCount<=1)return;let active=true;setBatchError('');setBatchPage(null);
    void client.speakerBatches(speakerFile,speakerJobId,batchCursors.at(-1)).then(value=>{if(active)setBatchPage(parseSpeakerBatchPage(value));}).catch(e=>{if(active)setBatchError(e instanceof Error?e.message:'声纹分批结果不可用');});
    return()=>{active=false;};},[speakerFile,speakerJobId,batchOwner,batchCount,completedBatchCount,batchCursors]);
  async function transferPlan(jobId:string,plan:VoiceImportPlanFile[],controller:AbortController) {
    const matched=matchVoiceImportPlan(files,plan);let completed=0;
    for(const {file,spec} of matched){
      await client.upload(file,jobId,spec.fileId,p=>{if(mounted.current)setStatus(`正在上传 ${completed+1}/${matched.length}：${p.file} · ${Math.round(p.completed/p.total*100)}%`);},controller.signal,{autoProfile:true,asmrMode});
      completed++;
    }
    return completed;
  }
  async function upload() {
    if (busy || !files.length) return;
    setBusy(true);setError('');setStatus('正在准备上传…');
    const controller=new AbortController();abort.current=controller;
    const jobId=`upload_${crypto.randomUUID().replaceAll('-','')}`;
    try {
      const plan=await createVoiceImportPlan(files,controller.signal,(index,total,completed,bytes)=>{if(mounted.current)setStatus(`正在核对录音 ${index}/${total} · ${Math.round(completed/bytes*100)}%，建立完整目录清单…`);});
      await client.createPlan(jobId,plan,controller.signal);
      const completed=await transferPlan(jobId,plan,controller);
      if(mounted.current)setStatus(`已上传 ${completed} 个录音原件。后台会继续切分、转写并准备试用参考，可在声音档案中查看角色和修改名称。`);
    } catch(e) {
      if(mounted.current) setError(controller.signal.aborted ? '上传已停止。重新选择原目录后，可在目录任务中继续。' : `${e instanceof Error ? e.message : '录音上传失败'} 请查看目录任务，可继续已创建的任务。`);
    } finally {if(abort.current===controller)abort.current=null;if(mounted.current){setBusy(false);setRefresh(x=>x+1);}}
  }
  async function resumePlan(item:VoiceImportPlanSummary){
    if(busy||!files.length)return;const controller=new AbortController();abort.current=controller;setBusy(true);setError('');setStatus('正在核对目录任务…');
    try{const plan=await client.planFiles(item.jobId,controller.signal);if(plan.length!==item.totalFiles||plan.reduce((sum,file)=>sum+file.bytes,0)!==item.totalBytes)throw new Error('目录任务清单不完整，请刷新后重试。');
      const matched=matchVoiceImportPlan(files,plan);for(const [index,entry] of matched.entries()){if(await voiceImportFileFingerprint(entry.file,controller.signal,(done,total)=>{if(mounted.current)setStatus(`正在核对原文件 ${index+1}/${matched.length} · ${Math.round(done/total*100)}%…`);})!==entry.spec.chunkFingerprint)throw new Error('录音内容与原任务不同，请重新选择原文件。');}
      const completed=await transferPlan(item.jobId,plan,controller);if(mounted.current)setStatus(`已核对并上传 ${completed} 个录音原件，后台继续准备角色档案。`);
    }catch(e){if(mounted.current)setError(controller.signal.aborted?'上传已停止，可再次继续。':e instanceof Error?e.message:'目录续传失败');}
    finally{if(abort.current===controller)abort.current=null;if(mounted.current){setBusy(false);setRefresh(x=>x+1);}}
  }
  async function resume(item:VoiceImportFile){
    const file=files.find(f=>(f.webkitRelativePath||f.name).replaceAll('\\','/')===item.relativePath&&f.size===item.bytes);
    if(!file){setError('请重新选择原来的文件夹，确保相对路径和文件大小一致。');return;}
    if(item.chunkSize!==8*1024*1024){setError('此任务的分块规格不受当前界面支持。');return;}
    const controller=new AbortController();abort.current=controller;setBusy(true);setError('');
    try{await client.upload(file,item.jobId,item.fileId,p=>{if(mounted.current)setStatus(`正在续传 ${p.file} · ${Math.round(p.completed/p.total*100)}%`);},controller.signal);if(mounted.current)setStatus('录音原件续传完成。');}
    catch(e){if(mounted.current)setError(controller.signal.aborted?'续传已停止':e instanceof Error?e.message:'续传失败');}
    finally{if(abort.current===controller)abort.current=null;if(mounted.current){setBusy(false);setRefresh(x=>x+1);}}
  }
  async function analyze(item:VoiceImportFile){setError('');try{await client.analyze(item);setRefresh(x=>x+1);}catch(e){setError(e instanceof Error?e.message:'分析未启动');}}
  async function loadCandidates(item:VoiceImportFile,offset:number,digest?:string,target?:{window:SpeakerWindow;sourceDigest:string;owner:string}){const request=++candidateRequest.current;setError('');setCandidateLoading(true);setSelectedCandidate(null);
    try{const data=await client.candidatePage(item,offset,digest);if(!mounted.current||request!==candidateRequest.current)return;
      let matched:VoiceCandidateRef|undefined;
      if(target){const index=speakerWindowIndex(target.window);matched=data.items.find(entry=>entry.index===index&&entry.startMs===target.window.startMs&&entry.endMs===target.window.endMs);
        if(data.sourceDigest!==target.sourceDigest||!matched||speakerContext.current!==target.owner)throw new Error('声纹候选已变化，请重新查看分析结果。');}
      setCandidateFile(item);setWindows(data.items);setCandidatePageData(data);setCandidatePage(Math.floor(data.offset/CANDIDATES_PER_PAGE));
      if(matched)setSelectedCandidate(matched);
      const method=data.method==='silero-vad-6.2.3-onnx-cuda-cpu'?'语音活动检测（GPU/CPU 混合执行）':data.method==='silero-vad-6.2.3-onnx'?'语音活动检测（CPU）':data.method==='ffmpeg-silencedetect-v1'?'静音边界检测':'音频分析';
      const notes=data.warnings.map(w=>w==='vad-uncalibrated'?'语音活动阈值尚未按素材校准':w==='vad-empty-fallback'?'未检测到活动，已改用静音边界':w.startsWith('vad-fallback-')?'语音活动模型不可用，已改用静音边界':w==='long-active-interval-split'?'较长片段已分段，边界可能跨词':w==='short-active-interval'?'部分活动片段过短':w==='no-active-interval'?'未检测到活动片段':w);
      setAnalysisText(`${item.relativePath}：${data.total} 个候选（${method}）；人物、重叠和语气尚未识别。${notes.length?` 提示：${notes.join('、')}`:''}`);
    }catch(e){if(mounted.current&&request===candidateRequest.current)setError(e instanceof Error?e.message:'分析结果不可用');}
    finally{if(mounted.current&&request===candidateRequest.current)setCandidateLoading(false);}}
  async function showAnalysis(item:VoiceImportFile){setWindows([]);setCandidatePageData(null);setCandidatePage(0);setCandidateFile(null);setAnalysisText('');await loadCandidates(item,0);}
  function resetBatches(){setBatchCursors([undefined]);setBatchPage(null);setBatchError('');}
  async function prepareMapping(candidate:VoiceDirectoryMapping){if(mappingBusy||!candidateFile||candidate.jobId!==candidateFile.jobId)return;const version=mappingContext.current.version;setMappingBusy(true);setMappingError('');setMappingMessage('');
    try{const current=await mappings.exact(candidate.jobId,candidate.directory);if(mappingContext.current.version!==version)return;
      await mappings.write(candidate.jobId,candidate.directory,candidate.voiceId,current?.revision??0);setMappingRefresh(n=>n+1);
      if(mappingContext.current.version===version)setMappingMessage(`已将「${candidate.directory}」的建议设为「${candidate.voiceName}」（${candidate.voiceId}）；候选仍须逐段确认。`);}
    catch(e){if(mappingContext.current.version===version)setMappingError(e instanceof Error?e.message:'目录建议保存失败');}finally{setMappingBusy(false);}}
  async function speaker(item:VoiceImportFile){candidateRequest.current++;setCandidateLoading(false);setError('');try{const result=await client.speaker(item,true);resetBatches();setSpeakerFile(item);setSpeakerJob(result.job && typeof result.job==='object'?result.job as Record<string,unknown>:null);setSpeakerRefresh(n=>n+1);}catch(e){setError(e instanceof Error?e.message:'声纹候选未启动');}}
  async function retryPrepared(index:number){if(!candidateFile||!candidatePageData)return;setPreparedError('');try{await client.retryPrepared(candidateFile,index,candidatePageData.analysisDigest);setPreparedRefresh(n=>n+1);}catch(e){setPreparedError(e instanceof Error?e.message:'重新准备失败');}}
  function viewSpeaker(item:VoiceImportFile){candidateRequest.current++;setCandidateLoading(false);resetBatches();setSpeakerJob(null);setSpeakerFile(item);setSpeakerRefresh(n=>n+1);}
  const speakerResult=speakerJob?.result && typeof speakerJob.result==='object' ? speakerJob.result as {windows?:SpeakerWindow[]} : null;
  const speakerSource=typeof speakerJob?.sourceDigest==='string'?speakerJob.sourceDigest:'';
  const speakerMatchesFile=!!speakerFile&&speakerJob?.jobId===speakerFile.jobId&&speakerJob?.fileId===speakerFile.fileId;
  const speakerOwner=JSON.stringify([speakerFile?.jobId,speakerFile?.fileId,speakerJobId,speakerSource]);
  const speakerContext=useRef(speakerOwner);speakerContext.current=speakerOwner;
  const visibleSpeakerWindows=!speakerMatchesFile?undefined:batchCount>1&&batchOwner===speakerJobId?batchPage?.items[0]?.result.windows:batchCount<=1?speakerResult?.windows:undefined;
  const matchingSpeakerFile=!!candidateFile&&!!speakerFile&&candidateFile.jobId===speakerFile.jobId&&candidateFile.fileId===speakerFile.fileId&&candidatePageData?.sourceDigest===speakerSource;
  function speakerProposal(candidate:VoiceCandidateRef){if(!matchingSpeakerFile||!visibleSpeakerWindows)return null;
    return visibleSpeakerWindows.find(w=>speakerWindowIndex(w)===candidate.index&&w.startMs===candidate.startMs&&w.endMs===candidate.endMs)?.clusterProposal??null;}
  function openSpeakerCandidate(window:SpeakerWindow){const index=speakerWindowIndex(window);if(!speakerMatchesFile||!speakerFile||!speakerJobId||!/^[a-f0-9]{64}$/u.test(speakerSource)||index===null)return;
    void loadCandidates(speakerFile,Math.floor(index/CANDIDATES_PER_PAGE)*CANDIDATES_PER_PAGE,undefined,{window,sourceDigest:speakerSource,owner:speakerOwner});}
  return <section className="workshop-section" aria-label="选择录音文件夹"><label><input type="checkbox" checked={asmrMode} disabled={busy} onChange={e=>setAsmr(e.target.checked)}/>ASMR 轻声切片（3–15 秒，保留原音量）</label>
    <h3>选择录音文件夹</h3>
    <p className="workshop-note">选择录音文件夹或文件后上传，后台将自动准备角色档案和试用参考；处理进度可在下方查看。自动分析的信息可能不准确，可在朗读时试听判断。</p>
    <label className="workshop-field">录音文件夹<input ref={picker} type="file" multiple disabled={busy} onChange={event=>{setFiles(Array.from(event.target.files ?? []).filter(file=>isAudio(file.name)));setStatus('');setError('');}} /></label>
    <label className="workshop-field">或选择单个或多个音频文件<input type="file" multiple accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.opus,.aac,.aif,.aiff,.wma" disabled={busy} onChange={event=>{setFiles(Array.from(event.target.files ?? []).filter(file=>isAudio(file.name)));setStatus('');setError('');}} /></label>
    <p className="workshop-note">已选择 {files.length} 个音频文件。</p>
    <div className="workshop-actions"><button type="button" disabled={busy||!files.length} onClick={()=>void upload()}>上传原件</button>
      {busy&&<button type="button" onClick={()=>abort.current?.abort()}>停止上传</button>}</div>
    {status&&<p role="status" className="workshop-note">{status}</p>}{error&&<p role="alert" className="workshop-error">{error}</p>}
    {plans&&plans.items.length>0&&<div><h4>目录任务</h4><p className="workshop-note">中断后重新选择完整原目录，再选择对应任务继续；已上传部分会核对内容。相同目录名按任务编号区分，角色改名后目录名保持不变。</p><ul>{plans.items.map(item=><li key={item.jobId}><button type="button" aria-pressed={progressJob===item.jobId} onClick={()=>setProgressJob(item.jobId)}>{item.firstPath.split('/')[0]}（任务 {item.jobId.slice(-6)}）</button> · {item.completedFiles}/{item.totalFiles} 个原件已上传 <button type="button" disabled={busy||!files.length} onClick={()=>void resumePlan(item)}>核对并继续</button></li>)}</ul>
      {progressError&&<p role="alert">{progressError}</p>}{progress&&progress.jobId===progressJob&&<div role="status"><p>当前：{progress.imports.uploaded<progress.imports.files?'等待原件上传完成':progress.trial?'已有参考可试用，其他素材可能继续处理':progress.imports.analysisFailures||progress.prepared?.failed||progress.transcript?.failed?'有失败或中断记录，请查看高级诊断':progress.transcript?.active?'转写排队或进行中':'等待后台处理或检查异常'}</p><p>原件 {progress.imports.uploaded}/{progress.imports.files} · 已切分文件 {progress.imports.analyzed}/{progress.imports.files} · 切分候选 {progress.imports.candidates}</p><p>已准备参考记录 {progress.prepared?.prepared??0} · 已完成 GPU 转写记录 {progress.transcript?.done??0} · 自动入库参考 {progress.trial??0}</p><p>失败或中断记录：切分 {progress.imports.analysisFailures} · 准备 {progress.prepared?.failed??0} · 转写 {progress.transcript?.failed??0}；转写排队/运行 {progress.transcript?.active??0}。</p><p>数字为各阶段已记录数量，可能包含旧分析或重试；不同阶段并非同时快照。自动入库参考出现后即可在声音档案中使用，不必逐条审批。</p></div>}
      <div className="workshop-actions"><button type="button" disabled={planCursors.length===1} onClick={()=>setPlanCursors(old=>old.slice(0,-1))}>上一页</button><button type="button" disabled={!plans.nextCursor} onClick={()=>plans.nextCursor&&setPlanCursors(old=>[...old,plans.nextCursor!])}>下一页</button></div></div>}
    <details><summary>导入记录与高级诊断</summary>
    <p className="workshop-note">续传前请重新选择原文件夹。分析会标明使用的方法；候选不能直接证明人物、无重叠或语气。</p>
    {candidateFile&&<VoiceRoleMappingList key={candidateFile.jobId} jobId={candidateFile.jobId} refresh={mappingRefresh} onRevoked={()=>setSelectedCandidate(null)} />}
    {page&&!page.items.length&&<p className="workshop-note">暂无导入记录。</p>}
    {page&&<><ul>{page.items.map(item=><li key={`${item.jobId}:${item.fileId}`}>
      <span>{item.relativePath} · {item.uploadStatus==='uploading'?'上传未完成':'原件已保存'} · {({ 'not-started':'未分析',queued:'等待分析',running:'分析中','needs-review':'已切分（参考自动处理）',failed:'分析失败',interrupted:'分析已中断' } as const)[item.analysisStatus]}</span>
      {item.errorCode==='voice-import-original-missing'&&<span> · 原件缺失，请重新选择原文件上传</span>}
      {item.errorCode==='voice-candidate-vad-cuda-unavailable'&&<span> · GPU 语音检测执行器不可用，请检查 CUDA 环境后重试</span>}
      {item.uploadStatus==='uploading'&&<button type="button" disabled={busy} onClick={()=>void resume(item)}>续传</button>}
      {item.uploadStatus==='complete'&&['not-started','failed','interrupted'].includes(item.analysisStatus)&&<button type="button" disabled={busy} onClick={()=>void analyze(item)}>{item.analysisStatus==='not-started'?'分析候选':'重试分析'}</button>}
      {item.analysisStatus==='needs-review'&&<button type="button" onClick={()=>void showAnalysis(item)}>查看结果</button>}
      {item.analysisStatus==='needs-review'&&<><button type="button" disabled={busy} onClick={()=>void speaker(item)}>生成声纹候选</button><button type="button" onClick={()=>viewSpeaker(item)}>查看声纹候选</button></>}
    </li>)}</ul><div className="workshop-actions"><button type="button" disabled={cursors.length===1} onClick={()=>setCursors(old=>old.slice(0,-1))}>上一页</button><button type="button" disabled={!page.nextCursor} onClick={()=>page.nextCursor&&setCursors(old=>[...old,page.nextCursor!])}>下一页</button></div></>}
    {analysisText&&<p role="status" className="workshop-note">{analysisText}</p>}
    {!!windows.length&&candidatePageData&&candidateFile&&<><p className="workshop-note">参考准备和试用入库由后台自动进行；下方仅供试听和手动纠错，无需逐条保存。</p>{preparedError&&<p role="alert">{preparedError}</p>}{preparedBlocked&&<p role="alert">自动准备已暂停：{preparedBlocked} <button type="button" onClick={()=>void retryPrepared(windows[0]!.index)}>重试自动准备</button></p>}<ol start={candidatePageData.offset+1}>{windows.map(window=>{const state=prepared.find(item=>item.index===window.index);return <li key={`${window.startMs}-${window.endMs}-${window.index}`}>{(window.startMs/1000).toFixed(1)}–{(window.endMs/1000).toFixed(1)} 秒 · {state?.status==='needs-review'?'参考已准备':state?.status==='failed'?(state.errorCode==='voice-candidate-reference-quality'?'准备失败：音量过低或削波':'准备失败'):'尚未准备'}{speakerProposal(window)&&<> · 本批声纹相似组 {speakerProposal(window)}</>} <button type="button" onClick={()=>setSelectedCandidate(window)}>试听并保存</button>{state?.status==='failed'&&<button type="button" onClick={()=>void retryPrepared(window.index)}>重新准备</button>}</li>;})}</ol><div className="workshop-actions"><span>候选第 {candidatePage+1} / {Math.ceil(candidatePageData.total/CANDIDATES_PER_PAGE)} 页</span><button type="button" disabled={candidateLoading||candidatePage===0} onClick={()=>void loadCandidates(candidateFile,Math.max(0,candidatePageData.offset-CANDIDATES_PER_PAGE),candidatePageData.analysisDigest)}>候选上一页</button><button type="button" disabled={candidateLoading||candidatePageData.nextOffset===null} onClick={()=>candidatePageData.nextOffset!==null&&void loadCandidates(candidateFile,candidatePageData.nextOffset,candidatePageData.analysisDigest)}>候选下一页</button></div></>}
    {candidateFile&&selectedCandidate&&resolved?.key!==candidateKey&&<p role="status">正在读取目录角色建议…</p>}
    {candidateFile&&selectedCandidate&&resolved?.key===candidateKey&&<>{resolved.error&&<p role="alert">{resolved.error}；可手动选择角色。</p>}<VoiceCandidatePanel key={candidateKey} file={candidateFile} candidate={selectedCandidate} suggestion={resolved.suggestion} preparedDigest={prepared.find(item=>item.index===selectedCandidate.index)?.status==='needs-review'?candidatePageData?.analysisDigest:undefined} onMapDirectory={mapping=>void prepareMapping(mapping)} onClose={()=>setSelectedCandidate(null)} />
      {mappingBusy&&<p role="status">正在保存目录建议…</p>}{mappingError&&<p role="alert">{mappingError}</p>}{mappingMessage&&<p role="status">{mappingMessage}</p>}
    </>}
    {speakerFile&&<div><p className="workshop-note">{speakerFile.relativePath} · {speakerJob?`声纹任务：${String(speakerJob.status)}${speakerJob.method==='campplus-cuda-cpu-incremental-cosine-v1'?' · GPU/CPU 混合执行':speakerJob.method==='campplus-cpu-incremental-cosine-v1'?' · CPU':''}`:'暂无声纹候选'}。分组仅表示声音相似，不能证明人物身份、无重叠或语气。</p>
      {speakerAutoError&&<p role="alert">自动声纹分析未完成：{speakerAutoError.endsWith('too-many-candidates')?'候选数量超过处理上限':speakerAutoError.endsWith('no-candidates')?'没有可用候选':speakerAutoError==='voice-speaker-auto-capacity'?'失败记录已达上限，请先重试或处理已有失败':'请检查模型配置或手动重试'}</p>}
      {speakerJob?.status==='failed'&&<p role="alert">声纹分析未完成：{speakerJob.errorCode==='voice-speaker-adapter-cuda-unavailable'?'GPU 声纹执行器不可用，请检查 CUDA 环境后重试':String(speakerJob.errorCode ?? '未知原因')}</p>}
      {batchCount>1&&<><p role="status">声纹分批进度：{completedBatchCount} / {batchCount} 批。分组标签只在本批内可比较，跨批相同标签不代表同一人。</p>{batchError&&<p role="alert">{batchError}</p>}{batchOwner===speakerJobId&&batchPage?.items.map(batch=><div key={batch.batchIndex}><p>第 {batch.batchIndex+1} 批</p><ol>{batch.result.windows.map(item=><li key={item.id}>{(item.startMs/1000).toFixed(1)}–{(item.endMs/1000).toFixed(1)} 秒 · {item.clusterProposal ?? '未分组'} · 待核对 {speakerMatchesFile&&speakerWindowIndex(item)!==null&&!!speakerJobId&&/^[a-f0-9]{64}$/u.test(speakerSource)&&<button type="button" disabled={candidateLoading} onClick={()=>openSpeakerCandidate(item)}>查看对应候选</button>}</li>)}</ol></div>)}{batchPage&&batchPage.nextCursor===null&&['queued','running'].includes(String(speakerJob?.status))&&<p className="workshop-note">已显示当前完成的批次，后续结果完成后会自动刷新。</p>}<div className="workshop-actions"><button type="button" disabled={batchOwner!==speakerJobId||batchCursors.length===1} onClick={()=>setBatchCursors(old=>old.slice(0,-1))}>声纹上一批</button><button type="button" disabled={batchOwner!==speakerJobId||batchPage?.nextCursor==null} onClick={()=>{if(batchPage?.nextCursor!=null)setBatchCursors(old=>[...old,batchPage.nextCursor!]);}}>声纹下一批</button></div></>}
      {batchCount<=1&&Array.isArray(speakerResult?.windows)&&<ol>{speakerResult.windows.map(item=><li key={item.id}>{(item.startMs/1000).toFixed(1)}–{(item.endMs/1000).toFixed(1)} 秒 · {item.clusterProposal ?? '未分组'} · 待核对 {speakerMatchesFile&&speakerWindowIndex(item)!==null&&!!speakerJobId&&/^[a-f0-9]{64}$/u.test(speakerSource)&&<button type="button" disabled={candidateLoading} onClick={()=>openSpeakerCandidate(item)}>查看对应候选</button>}</li>)}</ol>}
    </div>}
    </details>
  </section>;
}

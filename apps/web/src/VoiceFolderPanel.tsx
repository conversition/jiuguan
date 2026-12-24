import React,{useEffect,useRef,useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceFolderClient,voiceFolderError,type VoiceFolderScan} from './voiceFolderClient.ts';
import type {VoicePack} from './voiceClient.ts';
const client=createVoiceFolderClient(authFetch);
const duration=(seconds:number)=>`${Math.floor(seconds/60)}:${Math.floor(seconds%60).toString().padStart(2,'0')}`;
export function VoiceFolderPanel({onPackAdded}:{onPackAdded:(pack:VoicePack)=>void}){
  const [path,setPath]=useState(''),[scans,setScans]=useState<VoiceFolderScan[]>([]),[scanId,setScanId]=useState(''),[fileId,setFileId]=useState('');
  const [start,setStart]=useState('0'),[end,setEnd]=useState('12'),[name,setName]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[created,setCreated]=useState<VoicePack|null>(null);
  const active=useRef(true),revision=useRef(0);
  useEffect(()=>{active.current=true;let timer:ReturnType<typeof setTimeout>|undefined;const refresh=async()=>{const version=revision.current;try{const next=await client.list();if(active.current&&version===revision.current){setScans(next);setScanId(old=>old||next[0]?.id||'');}}catch(e){if(active.current)setError(e instanceof Error?e.message:'目录清单不可用');}if(active.current)timer=setTimeout(refresh,2500);};void refresh();return()=>{active.current=false;if(timer)clearTimeout(timer);};},[]);
  const scan=scans.find(s=>s.id===scanId),file=scan?.files.find(f=>f.id===fileId);
  const startNumber=Number(start),endNumber=Number(end),windowValid=!!file&&start.trim()!==''&&end.trim()!==''&&Number.isFinite(startNumber)&&Number.isFinite(endNumber)&&startNumber>=0&&endNumber<=file.durationSeconds&&endNumber-startNumber>=6&&endNumber-startNumber<=15;
  const scanning=scans.some(s=>s.status==='scanning');
  async function scanFolder(){if(!path.trim()||busy||scanning)return;setBusy(true);setError('');setCreated(null);revision.current++;try{const next=await client.start(path.trim());if(active.current){revision.current++;setScans(old=>[next,...old.filter(s=>s.id!==next.id)]);setScanId(next.id);setFileId('');}}catch(e){if(active.current)setError(e instanceof Error?e.message:'目录扫描失败');}finally{if(active.current)setBusy(false);}}
  async function prepare(){if(!windowValid||!name.trim()||busy)return;setBusy(true);setError('');setCreated(null);try{const pack=await client.reference({scanId,fileId,startSeconds:startNumber,endSeconds:endNumber,name:name.trim()});if(active.current){setCreated(pack);onPackAdded(pack);}}catch(e){if(active.current)setError(e instanceof Error?e.message:'参考准备失败');}finally{if(active.current)setBusy(false);}}
  return <section className="workshop-section voice-folder-panel">
    <h3>添加音色源文件夹</h3>
    <p className="workshop-note">扫描本机录音，再选择一段 6–15 秒的完整单人对白，自动提取并校准音量，建立可用于朗读的参考音色。扫描和提取不占用推理显存。</p>
    <label className="workshop-field">音频文件夹路径<input value={path} onChange={e=>setPath(e.target.value)} placeholder="例如 D:\录音素材\新角色" disabled={busy} /></label>
    <div className="workshop-actions"><button className="workshop-primary" disabled={!path.trim()||busy||scanning} onClick={()=>void scanFolder()}>{scanning?'正在扫描目录…':'扫描文件夹'}</button></div>
    {error&&<p className="workshop-error" role="alert">{error}</p>}
    <label className="workshop-field">已添加目录<select value={scanId} onChange={e=>{setScanId(e.target.value);setFileId('');setCreated(null);}}><option value="">请选择目录</option>{scans.map(s=><option key={s.id} value={s.id}>{s.sourceRoot} · {s.status==='scanning'?'扫描中':s.status==='ready'?`${s.files.length} 个音频`:s.status==='interrupted'?'已中断':'未完成'}</option>)}</select></label>
    {scan?.status==='scanning'&&<p role="status" className="workshop-note">正在读取音频信息。可以收起工坊，扫描会在后台继续。</p>}
    {scan&&(scan.status==='failed'||scan.status==='interrupted')&&<p className="workshop-error" role="alert">{voiceFolderError(scan.errorCode)}</p>}
    {scan?.status==='ready'&&<>
      <p className="workshop-note">共 {scan.files.length} 个音频，时长 {duration(scan.files.reduce((sum,f)=>sum+f.durationSeconds,0))}。选择文件和对白时间范围；此处不会把音色相近的录音自动认作同一个人物。</p>
      <label className="workshop-field">参考源音频<select value={fileId} onChange={e=>{setFileId(e.target.value);setStart('0');const f=scan.files.find(x=>x.id===e.target.value);setEnd(String(Math.min(12,f?.durationSeconds??12)));setCreated(null);}}><option value="">请选择录音文件</option>{scan.files.map(f=><option key={f.id} value={f.id}>{f.name} · {duration(f.durationSeconds)}</option>)}</select></label>
      <div className="workshop-actions"><label className="workshop-field">开始秒数<input type="number" min="0" step="0.1" value={start} onChange={e=>setStart(e.target.value)} /></label><label className="workshop-field">结束秒数<input type="number" min="6" step="0.1" value={end} onChange={e=>setEnd(e.target.value)} /></label></div>
      <label className="workshop-field">新音色名称<input value={name} maxLength={100} onChange={e=>setName(e.target.value)} placeholder="例如 澄音·温柔" /></label>
      <button className="workshop-primary" disabled={busy||!windowValid||!name.trim()} onClick={()=>void prepare()}>{busy?'正在提取并校准…':'提取参考并建立音色'}</button>
      {file&&!windowValid&&<p className="workshop-note">起止时间需在录音时长内，片段长度为 6–15 秒。</p>}
    </>}
    {created&&<p className="workshop-note" role="status">已建立「{created.name}」，并选为朗读音色。切换到“朗读对话”选择段落即可生成试听。</p>}
    <p className="workshop-note">这里完成参考音色准备。多人物自动分离和独立 RVC 权重训练尚未接入此入口；已有 RVC 模型可在“声音档案”中登记。</p>
  </section>;
}

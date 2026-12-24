import React, { useEffect, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import './session-pack.css';

type Props = {
  session?: {id:string; name:string; round?:number};
  existingIds:string[];
  activeId?:string|null;
  hasPendingImages?:boolean;
  beforeUpdate?:(sessionId:string)=>string|undefined;
  onClose:()=>void;
  onImported:()=>Promise<void>;
};
type Sync = {
  kind:'full'|'delta';
  state:'export'|'new'|'update'|'same'|'conflict';
  version:string;
  base?:string;
  localVersion?:string;
  round:number;
  localRound?:number;
  changed:string[];
  reusedBytes:number;
  canPair?:boolean;
  incomingSize?:number;
  backupSize?:number;
  backupName?:string;
};
type Job = {
  status:'working'|'preview'|'download'|'done'|'failed';
  stage:string;
  sessionId?:string;
  size?:number;
  readerSize?:number;
  sync?:Sync;
  counts?:Record<string,number>;
  warnings?:string[];
  error?:string;
};
type Operation = {controller:AbortController; id?:string; commit:boolean; downloading?:boolean};
const route = '/api/session-pack';
const countLabels:Record<string,string> = {
  messages:'消息',entries:'世界书条目',characters:'人物',resources:'资源文件',attachments:'附件',
  script_acts:'剧本幕次',art_renders:'配图记录',takes:'视频镜头',film_versions:'合片版本',film_outputs:'跨幕成片',
  voiceJobs:'声音任务',voiceProfiles:'声音档案',voiceSamples:'声音样本',pgChunks:'向量片段',sqliteVectors:'本地向量',pgAliases:'向量别名',artStyles:'画风卡',summaries:'摘要',states:'状态快照',refined:'世界书精炼'
};
const formatSize = (size:number) => {
  const step=size>=1024**3?3:size>=1024**2?2:size>=1024?1:0;
  return (size/1024**step).toLocaleString('zh-CN',{maximumFractionDigits:1})+' '+['B','KiB','MiB','GiB'][step];
};
async function request(path:string,signal:AbortSignal,body?:File|Record<string,unknown>,retry=true):Promise<any>{
  const upload=body instanceof File;
  const response=await authFetch(path,body?{
    method:'POST',signal,headers:{'Content-Type':upload?'application/octet-stream':'application/json'},
    body:upload?body:JSON.stringify(body)
  }:{signal,cache:'no-store'});
  const value=await response.json().catch(()=>null);
  // The local admission guard returns this response before invoking the
  // handler. Never replay a commit on a disconnect or an ambiguous error.
  if(response.status===429&&value?.error?.code==='rate_limited'){
    const seconds=Number(response.headers.get('Retry-After'));
    if(retry&&seconds>0&&seconds<=5){
      await pause(signal,Math.ceil(seconds*1000));
      signal.throwIfAborted();
      return request(path,signal,body,false);
    }
    throw Error('本机会话包操作过于频繁，请稍后重试。');
  }
  if(!response.ok||!value){
    const message=typeof value?.error==='string'?value.error:'本机服务未返回有效结果，请检查连接。';
    if(response.status>=500||response.ok)throw new TypeError(message);
    throw new Error(message);
  }
  return value;
}
async function begin(op:Operation,body:File|Record<string,unknown>){
  const {id}=await request(body instanceof File?route+'/upload':route,op.controller.signal,body);
  if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,160}$/.test(id))throw new Error('未收到有效的会话包任务编号。');
  if(op.id&&op.id!==id)throw new Error('任务编号已变化，请重新检查会话包。');
  op.id=id;
  if(op.controller.signal.aborted)release(op);
}
function release(op:Operation|undefined){
  if(!op)return;
  op.controller.abort();
  if(op.id&&!op.commit&&!op.downloading)void authFetch(route,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'cancel',id:op.id})
  }).catch(()=>{});
}
function pause(signal:AbortSignal,ms=850){
  return new Promise<void>(resolve=>{
    const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
    const timer=setTimeout(finish,ms);
    signal.addEventListener('abort',finish,{once:true});
  });
}

const shortVersion=(version?:string)=>version?.replace(/^sha256:/,'').slice(0,12)||'未记录';
export default function SessionPackDialog({session,existingIds,activeId,hasPendingImages,beforeUpdate,onClose,onImported}:Props){
  const dialog=useRef<HTMLDialogElement>(null);
  const password=useRef<HTMLInputElement>(null);
  const operation=useRef<Operation|undefined>(undefined);
  const [file,setFile]=useState<File>();
  const [delta,setDelta]=useState(false);
  const [confirmed,setConfirmed]=useState(false);
  const [profiles,setProfiles]=useState(false);
  const [art,setArt]=useState(false);
  const [reader,setReader]=useState(false);
  const [job,setJob]=useState<Job>();
  const [error,setError]=useState('');
  const [lost,setLost]=useState(false);
  const phase=job?.status;
  const busy=phase==='working'&&!lost;
  const committing=busy&&operation.current?.commit;
  const preview=phase==='preview';
  const ready=phase==='download';
  const done=phase==='done';
  const configure=!job||phase==='failed';
  const sync=job?.sync;
  const conflict=preview&&sync?.state==='conflict';
  const same=preview&&sync?.state==='same';
  const pairing=same&&sync.canPair;
  const updating=preview&&(sync?.state==='update'||conflict);
  const openTarget=updating&&!!job?.sessionId&&activeId===job.sessionId;
  const duplicate=preview&&!updating&&!same&&!!job?.sessionId&&existingIds.includes(job.sessionId);
  const mustConfirm=conflict||openTarget;
  const cannotCommit=!preview||!job?.sessionId||(same&&!pairing)||duplicate||
    (updating&&!sync?.localVersion)||!!(openTarget&&hasPendingImages)||(mustConfirm&&!confirmed);
  const isDelta=sync?.kind==='delta';
  const download=operation.current?.id?route+'/'+operation.current.id+'/download':undefined;
  function keepDownload(){if(operation.current)operation.current.downloading=true;}
  const labels=Object.entries(countLabels).filter(([key])=>(job?.counts?.[key]??0)>0);
  useEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>{release(operation.current);operation.current=undefined;node.close();};
  },[]);

  function close(){
    if(committing)return;
    release(operation.current);operation.current=undefined;
    onClose();
  }
  function fail(op:Operation,e:unknown){
    if(operation.current!==op)return;
    setJob(undefined);
    setError(e instanceof Error?e.message:'请求失败，请检查本机服务。');
    release(op);operation.current=undefined;
  }
  // A lost response must never turn a status check into a second import.
  async function poll(op:Operation){
    setLost(false);setError('');
    const signal=op.controller.signal;
    try{
      while(!signal.aborted){
        const next:Job=await request(route+'/'+op.id,signal);
        if(operation.current!==op)return;
        if(!['working','preview','download','done','failed'].includes(next.status))throw new Error('未识别的会话包状态');
        if(next.status==='preview'||next.status==='failed'){
          op.commit=false;
          setConfirmed(false);
        }
        setJob(next);
        if(next.status==='done'){
          await onImported();
          return;
        }
        if(next.status==='failed'){
          setError(next.error||'处理失败，请检查会话包或服务日志。');
          release(op);operation.current=undefined;
        }
        if(next.status!=='working')return;
        await pause(signal);
      }
    }catch(e){
      if(operation.current!==op)return;
      setLost(true);
      setError((e instanceof Error?e.message:'连接中断')+' 请重新查询进度，避免重复提交。');
    }
  }
  async function start(){
    if(operation.current)return;
    if(!session&&(!file||file.size<=52||file.size>128*1024**3+52)){
      setError('请选择有效的 .jgsession 或 .jgdelta 文件，最大 128 GiB。');return;
    }
    const secret=password.current?.value??'';
    if(secret&&(secret.length<8||secret.length>256)){
      setError('密码请使用 8 至 256 个字符，未加密可留空。');password.current?.focus();return;
    }
    if(password.current)password.current.value='';
    const op:Operation={controller:new AbortController(),commit:false};
    operation.current=op;setError('');setLost(false);
    setJob({status:'working',stage:session?'正在整理会话和素材…':'正在上传至本机酒馆…'});
    try{
      if(session)await begin(op,{action:'export',sessionId:session.id,profiles,password:secret,
        ...(reader?{reader}:{}),...(art?{art}:{}),...(delta?{delta}:{})});
      else{
        await begin(op,file!);
        if(operation.current!==op)return;
        setJob({status:'working',stage:'正在核对会话包…'});
        await begin(op,{action:'inspect',id:op.id,password:secret});
      }
      if(operation.current===op)await poll(op);
    }catch(e){fail(op,e);}
  }
  async function commit(){
    const op=operation.current;
    if(!op?.id||op.commit||cannotCommit||!job?.sessionId)return;
    if(updating){
      const blocked=beforeUpdate?.(job.sessionId);
      if(blocked){setError(blocked);return;}
    }
    op.commit=true;setError('');setJob({status:'working',stage:pairing?'正在登记共同版本…':'正在写入会话，请勿关闭页面…'});
    try{
      await begin(op,{action:'commit',id:op.id,...(updating||pairing?{expected:sync?.localVersion}:{}),...(conflict?{replace:true}:{})});
      if(operation.current===op)await poll(op);
    }catch(e){
      if(operation.current!==op)return;
      if(e instanceof TypeError){
        setLost(true);setError('确认响应中断，请先查询进度，避免重复导入。');
      }else{op.commit=false;fail(op,e);}
    }
  }
  const heading=done?(sync?.canPair?'已建立同步基线':sync?.backupName?'同步完成':'导入完成'):ready?(isDelta?'更新包已生成':'会话包已生成'):
    same?'已是相同版本':conflict?'两端进度有冲突':updating?'核对同步内容':preview?'确认导入':session?'导出会话包':'导入会话包';
  return <dialog className="session-pack" ref={dialog} aria-labelledby="pack-heading"
    onCancel={e=>{e.preventDefault();close();}} onKeyDown={e=>e.stopPropagation()}>
    <header>
      <h2 id="pack-heading" aria-live="polite">{heading}</h2>
      <button type="button" disabled={committing} aria-label="关闭会话包" onClick={close}>×</button>
    </header>
    <div className="sp-body" key={phase}>
      {session&&<div className="sp-source"><strong>{session.name}</strong>
        {session.round!==undefined&&<span>第 {session.round} 轮</span>}</div>}
      {configure&&<>
        {session?<div>
          <div className="sp-kind" role="radiogroup" aria-label="导出类型">
            {[false,true].map(incremental=><label key={String(incremental)}>
              <input type="radio" name="pack-kind" checked={delta===incremental} onChange={()=>setDelta(incremental)}/>
              <span>{incremental?'增量更新包':'完整会话包'}<small>{incremental?'.jgdelta':'.jgsession'}</small></span>
            </label>)}
          </div>
          <p className="sp-copy">{delta?'用于再次同步。接收端需要已有对应的基础版本。':'用于首次迁移或补齐缺件，可在空白酒馆中独立恢复。'}</p>
          <p className="sp-copy">只打包已保存的内容。请先保存剧本、声音和剪辑草稿。</p>
        </div>:<p>首次导入请选择完整会话包。已有同一会话时，选择更新包核对两端进度。</p>}
        {session?<label className="sp-option">
            <input type="checkbox" checked={profiles} onChange={e=>setProfiles(e.target.checked)}/>
            <span>附带相关角色的声音档案与参考样本
              <small>每次需要同步参考录音时都要勾选。请确认有权迁移这些录音。</small></span>
          </label>:<label className="sp-file">
            <input type="file" accept=".jgsession,.jgdelta" aria-label="选择会话包"
              onChange={e=>{setFile(e.target.files?.[0]);setError('');}}/>
            <strong>{file?.name??'选择会话包'}</strong>
            <span>{file?formatSize(file.size)+' · 重新选择':'支持 .jgsession 和 .jgdelta'}</span>
          </label>}
        {session&&<label className="sp-option">
          <input type="checkbox" checked={art} onChange={e=>setArt(e.target.checked)}/>
          <span>同步已使用的画风与工作流<small>支持单阶段及 MOSS、Krea2、Anima 配方。每次同步画风都要勾选。模型另装，在接收端手动启用。</small></span>
        </label>}
        {session&&<label className="sp-option">
          <input type="checkbox" checked={reader} onChange={e=>setReader(e.target.checked)}/>
          <span>另存网页阅读副本<small>另行下载 HTML，含对话和已找回的消息图片。副本不加密，请单独保管。</small></span>
        </label>}
        <label className="sp-password">{session?'设置加密密码（可选）':'会话包密码（未加密请留空）'}
          <input ref={password} type="password" maxLength={256} autoComplete="off" aria-describedby="sp-password-hint"
            onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void start();}}}/>
          <small id="sp-password-hint">{session?'8 至 256 个字符。留空将生成未加密的文件，密码遗失无法找回。':'请输入导出时设置的密码。'}</small>
        </label>
        <p className="sp-note">{session?'会话包可能包含私人内容，请妥善保管。不导出本机 Provider 配置。':
          '请只导入可信的文件。检查阶段不会写入会话，发现冲突时默认保留本机进度。'}</p>
      </>}
      {busy&&<div role="status" className="sp-progress"><progress/>{job?.stage||'正在处理…'}</div>}
      {(preview||ready||done)&&job&&<>
        <div className="sp-source">
          <span>{job.sessionId??session?.id}</span>
          {!!job.size&&<strong>{formatSize(job.size)}</strong>}
        </div>
        {sync&&<section className="sp-sync" aria-label="进度比较">
          <div className="sp-versions">
            {!!sync.localVersion&&<div>
              <span>{done?'更新前':'本机版本'}</span>
              <strong>{sync.localRound==null?'轮次未知':'第 '+sync.localRound+' 轮'}</strong>
              <code title={sync.localVersion}>{shortVersion(sync.localVersion)}</code>
            </div>}
            <div>
              <span>{isDelta?'增量更新包':'完整会话包'}</span>
              <strong>第 {sync.round} 轮</strong>
              <code title={sync.version}>{shortVersion(sync.version)}</code>
            </div>
          </div>
          {sync.base&&<p className="sp-copy">基础版本 <code title={sync.base}>{shortVersion(sync.base)}</code>
            {sync.reusedBytes>0&&<> · 复用 {formatSize(sync.reusedBytes)}</>}</p>}
          {!same&&!!sync.changed.length&&<p className="sp-copy">{sync.base||sync.localVersion?'差异涉及':'包含内容'} · {sync.changed.join('、')}</p>}
        </section>}
        {same&&<p className="sp-note">这份进度已在本机，无需重复写入。{pairing&&'两端还没有登记这个共同版本。建立基线后可以直接互发更新包，当前对话保持打开。'}</p>}
        {updating&&<div className="sp-plan">
          {conflict?<p className="sp-conflict">两个版本不能直接合并。可以保留本机，或改用对方的整份进度。</p>:
            <p>确认后将使用包内进度更新本机同一会话。</p>}
          <p className="sp-copy">写入前自动备份本机进度至 <code>session-backups/</code>，备份不加密。</p>
          {openTarget&&<p className="sp-note">本页将退出会话并保留输入框文字。请先保存剧本、声音和剪辑草稿。</p>}
          {openTarget&&hasPendingImages?<p role="alert">输入框有未发送的图片。请先发送或移除图片，再重新检查会话包。</p>:
            mustConfirm&&<label className="sp-option sp-confirm">
              <input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>
              <span>{conflict?'我已保存所需内容，确认用对方版本替换本机进度':'已保存制作草稿，允许退出当前会话进行更新'}</span>
            </label>}
          {conflict&&!!sync?.incomingSize&&download&&<a href={download+'?incoming=1'}
            download={job.sessionId+'-incoming.jgsession'} onClick={keepDownload}>另存对方完整包（未加密，{formatSize(sync.incomingSize)}）</a>}
          <p className="sp-copy">同步前请关闭其他正在编辑本会话的页面。</p>
        </div>}
        {done&&sync?.backupName&&<div className="sp-plan">
          <p>本机旧版已备份。请从会话列表重新打开更新后的会话。</p>
          {download&&!!sync.backupSize&&<a download={sync.backupName} href={download+'?backup=1'}
            onClick={keepDownload}>下载本机旧版（未加密，{formatSize(sync.backupSize)}）</a>}
          <p className="sp-copy">数据目录内的备份 · <code>session-backups/{sync.backupName}</code></p>
        </div>}
        {preview&&!updating&&!same&&<p className="sp-note">{duplicate?'本机已有相同编号的会话，不能覆盖。请核对两边进度。':
          '请核对会话和素材数量。导入后可在会话列表继续创作，本机会保留已有会话。'}</p>}
        {ready&&<p>{isDelta?'请在已有基础版本的设备上导入最新更新包。若缺少基础版本，请重新导出完整会话包。':'下载后，到另一台设备的会话列表选择「导入会话包」。'}</p>}
        {ready&&!!job.readerSize&&download&&<p><a
          download={(job.sessionId??session?.id??'session')+'.html'} href={download+'?reader=1'}
          onClick={keepDownload}>下载独立阅读副本（未加密，{formatSize(job.readerSize)}）</a></p>}
        {done&&sync?.canPair&&<p>下次导出请选择「增量更新包」。会话内容和草稿已保留。</p>}
        {done&&!sync?.canPair&&!sync?.backupName&&<p>已刷新会话列表。新设备若尚未配置模型，请先到 Provider 设置接口和密钥。</p>}
        {!!job.warnings?.length&&<details open className="sp-warnings">
          <summary>需要注意（{job.warnings.length}）</summary>
          <ul>{job.warnings.map((warning,i)=><li key={i}>{warning}</li>)}</ul>
        </details>}
        {!!labels.length&&<details open={!updating&&!same} className="sp-counts">
          <summary>会话内容与素材数量</summary>
          <dl>{labels.map(([key,title])=><div key={key}>
            <dt>{title}</dt><dd>{job.counts![key]!.toLocaleString('zh-CN')}</dd>
          </div>)}</dl>
        </details>}
      </>}
    </div>
    {error&&<p role="alert" className="sp-error">{error}</p>}
    <footer>
      <button type="button" className={conflict?'sp-primary':undefined} onClick={close} disabled={committing}>
        {conflict?'保留本机':done||ready||same||lost?'关闭':busy?'取消任务':'取消'}
      </button>
      {lost?<button className="sp-primary" onClick={()=>{const op=operation.current;if(op)void poll(op);}}>重新查询进度</button>:
        configure?<button className="sp-primary" disabled={!session&&!file} onClick={()=>void start()}>{session?(delta?'生成更新包':'生成会话包'):'检查会话包'}</button>:
        pairing?<button className="sp-primary" disabled={cannotCommit} onClick={()=>void commit()}>建立同步基线</button>:
        preview&&!same?<button className={conflict?'sp-replace':'sp-primary'} disabled={cannotCommit}
          onClick={()=>void commit()}>{conflict?'切换到对方版本':updating?'确认更新':'确认导入'}</button>:
        ready&&download?<a className="sp-primary" download={(job?.sessionId??session?.id??'session')+(isDelta?'.jgdelta':'.jgsession')} href={download}
          onClick={keepDownload}>{isDelta?'下载更新包':'下载会话包'}</a>:null}
    </footer>
  </dialog>;
}

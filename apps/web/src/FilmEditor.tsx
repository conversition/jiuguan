import React,{useEffect,useMemo,useRef,useState} from 'react';
import type {MediaScope,OutputFormat} from '../../../packages/core/public/video.ts';
import {
  filmDuration,filmGaps,filmLabels,visualTrack,maxFilmClips,maxFilmMs,
  type FilmJob,type FilmProject,type FilmProbe,type FilmSource,type FilmState,type FilmTrack,type FilmTimelinePlan,type FilmTimelineItem
} from '../../../packages/core/public/film.ts';
import {authFetch} from './authClient.ts';
import {assetClient,assetUrl} from './assetClient.ts';
import FilmPreview from './FilmPreview.tsx';
import FilmShelf from './FilmShelf.tsx';
import FilmTimeline from './FilmTimeline.tsx';
import {emptyFilm,appendSources,appendActTimeline,filmStamp,projectActTimeline} from './filmProject.ts';
import {useShots} from './useShotWorkspace.ts';
import './film-editor.css';

const api=assetClient(authFetch);
type Props={scope:MediaScope;round:number;simple:boolean};
type History={base:number;original:FilmProject;now:FilmProject;past:FilmProject[];future:FilmProject[]};
// Keep edits while moving through chat and acts. Only explicit saves write a version.
const scratch=new Map<string,{history:History;selected:string;clock:number}>();
const same=(a:FilmProject,b:FilmProject)=>a===b||JSON.stringify(a)===JSON.stringify(b);
const explain=(e:unknown)=>e instanceof Error?e.message:'请检查本机服务与素材权限。';
const date=(t:number)=>new Date(t).toLocaleString();
const useStage=typeof window==='undefined'?useEffect:React.useLayoutEffect;
const clipId=()=>Array.from(crypto.getRandomValues(new Uint32Array(4)),v=>v.toString(16)).join('-');
type Kind=FilmTimelineItem['kind'];
const labels:Record<Kind,string>={video:'已选视频',pinned:'指定静帧',art:'当前段落配图与分镜图',mix:'已发布对白混音',export:'单幕成片'};

export default function FilmEditor({scope,round,simple}:Props){
  const {projection}=useShots();
  const key=JSON.stringify([scope.sessionId,scope.partition]);
  const cached=useRef(scratch.get(key)).current;
  const [data,show]=useState<FilmState>(),[history,edit]=useState<History>();
  const [selected,select]=useState(cached?.selected??''),[clock,setClock]=useState(cached?.clock??0);
  const [playing,play]=useState(false),[busy,wait]=useState(''),[error,fail]=useState(''),[note,report]=useState('');
  const [job,setJob]=useState<FilmJob>(),[pollIssue,pollFail]=useState('');
  const [allow,allowGaps]=useState(false);
  const review=useRef<HTMLDialogElement>(null),versions=useRef<HTMLDialogElement>(null);
  const importer=useRef<HTMLDialogElement>(null);
  const [plan,setPlan]=useState<FilmTimelinePlan>(),[excluded,exclude]=useState<Kind[]>([]);
  const task=useRef<AbortController>(),root=useRef<HTMLElement>(null);
  const project=history?.now;
  const sources=useMemo(()=>new Map(data?.sources.map(s=>[s.id,s])),[data?.sources]);
  const duration=project?filmDuration(project):0;
  const dirty=useMemo(()=>!!history&&!same(history.original,history.now),[history]);
  const conflict=!!history&&!!data&&history.base!==data.version;
  const missing=project?.clips.filter(c=>!sources.has(c.assetId))??[];
  const running=job?.status==='running';
  const gaps=useMemo(()=>project?filmGaps(project):[],[project]);
  const visible=project?.clips.some(c=>visualTrack(c.track)&&!project.tracks[c.track].muted&&c.opacity>0);
  const canRender=visible&&!missing.length&&!dirty&&!running&&!conflict&&!!data?.version&&!busy;
  const read=(signal:AbortSignal,version?:number)=>api.film<FilmState>({scope,action:'filmState',version},signal);
  async function perform<T>(text:string,work:(signal:AbortSignal)=>Promise<T>):Promise<T|undefined>{
    if(task.current)return;
    const controller=task.current=new AbortController();
    play(false);wait(text);fail('');report('');
    try{return await work(controller.signal);}
    catch(e){if(!controller.signal.aborted)fail(explain(e));}
    finally{if(task.current===controller){task.current=undefined;wait('');}}
  }
  function install(state:FilmState,restore=false){
    show(state);setJob(state.job);
    const initial=state.project??emptyFilm();
    const draft=restore?scratch.get(key):undefined;
    edit(draft?.history??{base:state.version,original:initial,now:initial,past:[],future:[]});
    setClock(draft?.clock??0);select(draft?.selected??'');
    report(draft?'已恢复本页暂存的多轨草稿。':'');
  }
  function load(){
    void perform('读取工程',async signal=>{
      const state=await read(signal);
      if(!signal.aborted)install(state,true);
    });
  }
  useEffect(()=>{
    load();
    return ()=>{task.current?.abort();task.current=undefined;};
  },[key]);
  useStage(()=>{
    if(!history)return;
    if(dirty)scratch.set(key,{history,selected,clock});
    else scratch.delete(key);
  },[key,dirty,history,selected,clock]);
  useEffect(()=>{
    if(!dirty)return;
    const guard=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true;};
    window.addEventListener('beforeunload',guard);
    return ()=>window.removeEventListener('beforeunload',guard);
  },[dirty]);
  useEffect(()=>{
    if(!running)return;
    const c=new AbortController();
    let timer:number;
    async function poll(){
      try{
        const result=await api.film<{job?:FilmJob}>({scope,action:'filmStatus'},c.signal);
        if(c.signal.aborted)return;
        pollFail('');
        if(result.job?.status==='running')setJob(result.job);
        else{
          const state=await read(c.signal);
          if(c.signal.aborted)return;
          show(old=>old&&{...old,project:state.project,version:state.version,outputs:state.outputs,versions:state.versions});
          setJob(state.job);
          if(state.job?.status!=='running')return;
        }
      }catch{if(!c.signal.aborted)pollFail('暂时无法核对进度，将自动重试。');}
      if(!c.signal.aborted)timer=window.setTimeout(poll,2500);
    }
    timer=window.setTimeout(poll,900);
    return ()=>{c.abort();window.clearTimeout(timer);};
  },[running,job?.id,key]);
  useEffect(()=>{
    if(!playing)return;
    root.current?.querySelectorAll('audio[controls],video[controls]').forEach(el=>(el as HTMLMediaElement).pause());
    const start=performance.now()-clock;
    let frame=0,last=0;
    function advance(now:number){
      if(now-start>=duration){setClock(duration);play(false);return;}
      if(now-last>=30){setClock(Math.max(0,Math.floor(now-start)));last=now;}
      frame=requestAnimationFrame(advance);
    }
    frame=requestAnimationFrame(advance);
    return ()=>cancelAnimationFrame(frame);
  },[playing,duration]);
  function seek(ms:number){play(false);setClock(Math.max(0,Math.round(ms)));}
  function locate(id:string,ms:number){select(id);seek(ms);}
  function change(next:FilmProject){
    if(!history||same(history.now,next))return;
    play(false);report('');fail('');
    edit({...history,now:next,past:[...history.past.slice(-39),history.now],future:[]});
    setClock(t=>Math.min(t,filmDuration(next)));
  }
  function step(undo:boolean){
    if(!history)return;
    const {past,now,future}=history,next=undo?past.at(-1):future[0];
    if(!next)return;
    edit({...history,now:next,past:undo?past.slice(0,-1):[...past,now],future:undo?[now,...future]:future.slice(1)});
    seek(Math.min(clock,filmDuration(next)));fail('');report('');
  }
  function refresh(){
    void perform('刷新素材',async signal=>{
      const state=await read(signal);
      if(signal.aborted)return;
      if(!dirty)install(state);
      else{
        const merged=state.sources.map(s=>({...sources.get(s.id),...s}));
        show({...state,sources:merged});setJob(state.job);
      }
    });
  }
  function save(){
    if(!project||!history||conflict)return;
    void perform('保存工程',async signal=>{
      const now={...project,name:project.name.trim()};
      const {version}=await api.film<{version:number}>({action:'filmSave',scope,expectedVersion:history.base,project:now},signal);
      if(signal.aborted)return;
      edit({...history,base:version,original:now,now});
      show(old=>old&&{...old,project:now,version,versions:old.versions.some(v=>v.version===version)?old.versions:
        [{version,name:now.name,created:Date.now(),clips:now.clips.length,durationMs:duration},...old.versions]});
      report('已保存工程 v'+version+'。');
    });
  }
  function restore(version:number){
    if(!data||!history)return;
    void perform('读取版本',async signal=>{
      const state=await read(signal,version);
      if(signal.aborted||!state.project)return;
      const original=version===state.version?state.project:data.project??emptyFilm();
      if(state.version!==data.version&&version!==state.version)throw new Error('版本列表已变化，请刷新再试。');
      show({...state,project:original});setJob(state.job);
      edit({...history,base:state.version,original,now:state.project,past:[...history.past.slice(-39),history.now],future:[]});
      seek(0);select('');versions.current?.close();
      report(version===state.version?'已载入最新保存版本，可撤销。':'已将 v'+version+' 载入草稿。保存后生成新版本。');
    });
  }
  async function upload(file:File){
    return perform('导入素材',async signal=>{
      if(file.size>256*1024*1024)throw new Error('单个素材最大 256 MiB。');
      const {asset}=await api.upload(file,'keyframe','');
      if(signal.aborted)return;
      const item:FilmSource={...asset,kind:'upload'};
      show(old=>old&&{...old,sources:[item,...old.sources.filter(s=>s.id!==item.id)]});
      report('素材已存入公共素材库，请选择目标轨道。');
      return item;
    });
  }
  async function add(items:FilmSource[],track:FilmTrack){
    if(!project||!items.length)return false;
    return !!await perform('检查素材',async signal=>{
      if(items.length+project.clips.length>maxFilmClips)throw new Error('请将工程控制在 '+maxFilmClips+' 段内。');
      const resolved:FilmSource[]=[];
      for(const s of items){
        if(signal.aborted)return false;
        if(items.length>1)wait('检查素材 '+(resolved.length+1)+' / '+items.length);
        const info=s.durationMs!==undefined?s:await api.film<FilmProbe>({action:'filmProbe',scope,assetId:s.id},signal);
        resolved.push({...s,...info});
      }
      if(signal.aborted)return false;
      const next=appendSources(project,resolved,track,clock,clipId);
      const entry=next.clips[project.clips.length]!;
      const updated=new Map(resolved.map(s=>[s.id,s]));
      show(old=>old&&{...old,sources:old.sources.map(s=>updated.get(s.id)??s)});
      change(next);locate(entry.id,entry.startMs);
      report('已加入'+filmLabels[track]+' · '+items.length+' 段。');
      return true;
    });
  }
  const items=plan?.items.filter(i=>!excluded.includes(i.kind))??[];
  function importAct(confirm:boolean){
    if(!project||confirm&&(!plan||!items.length))return;
    if(!confirm){
      importer.current?.showModal();
      setPlan(undefined);exclude([]);
    }
    void perform(confirm?'核对画面与对白':'读取本幕时间轴',async signal=>{
      const current=projectActTimeline(await api.film<FilmTimelinePlan>({action:'filmTimeline',scope},signal),projection);
      if(signal.aborted||!importer.current?.open)return;
      if(!confirm||JSON.stringify(plan)!==JSON.stringify(current)){
        setPlan(current);
        if(confirm)fail('本幕画面或音轨有变化，请核对新清单后再加入。');
        return;
      }
      const next=appendActTimeline(project,{...current,items},clipId);
      const incoming=new Map(items.map(i=>[i.source.id,i.source]));
      show(old=>old&&{...old,sources:[...incoming.values(),...old.sources.filter(s=>!incoming.has(s.id))]});
      change(next);locate(next.clips[project.clips.length]!.id,duration);
      report('第 '+round+' 幕已加入 '+items.length+' 段，可撤销或保存工程。');
      importer.current.close();
    });
  }
  function render(){
    if(!data||!canRender||gaps.length&&!allow)return;
    void perform('提交合片',async signal=>{
      const {job}=await api.film<{job:FilmJob}>({action:'filmRender',scope,version:data.version,allowGaps:allow},signal);
      if(signal.aborted)return;
      setJob(job);pollFail('');review.current?.close();
    });
  }
  function cancel(){
    if(!job)return;
    void perform('取消合片',async signal=>{
      const result=await api.film<{job:FilmJob}>({scope,action:'filmCancel',id:job.id},signal);
      if(!signal.aborted){setJob(result.job);pollFail('');}
    });
  }
  if(!data||!project||!history)return <div className="sc-bar" role="status">{error||'正在打开多轨工程…'}
    {error&&<button disabled={!!busy} onClick={load}>重新读取</button>}</div>;
  const fmt=project.format,latest=data.outputs[0];
  function selectFormat(patch:Partial<OutputFormat>){
    if(project)change({...project,format:{...project.format,...patch}});
  }
  const format=fmt.ratio+' · 短边 '+fmt.height+' · '+fmt.fps+' fps';
  const overflow=project.clips.length+items.length>maxFilmClips?'超过 '+maxFilmClips+' 段，请减少选项或先导出单幕成片。':
    duration+(plan?.durationMs??0)>maxFilmMs?'接入本幕后超过一小时，请拆分工程。':'';
  return <section className="film-editor" aria-label="多轨音画与跨幕合片" ref={root}>
    <header className="film-row">
      <input className="film-name" aria-label="影片名称" value={project.name} disabled={!!busy} maxLength={80}
        onChange={e=>change({...project,name:e.target.value})}/>
      <small>{history.base?'工程 v'+history.base:'新工程'} · {dirty?'修改暂存于本页':'本会话共享'}</small>
      <button disabled={!!busy||!history.past.length} onClick={()=>step(true)}>撤销</button>
      <button disabled={!!busy||!history.future.length} onClick={()=>step(false)}>重做</button>
      <button disabled={!!busy} onClick={refresh}>刷新素材</button>
      <button disabled={!!busy||conflict} onClick={()=>importAct(false)}>按本幕时间轴导入</button>
      <button disabled={!!busy||!data.versions.length} onClick={()=>{play(false);versions.current?.showModal();}}>历史版本</button>
      <button disabled={!!busy||!project.name.trim()||!!missing.length||conflict||!dirty&&!!history.base}
        onClick={save}>保存工程</button>
      <button className="sc-primary" disabled={!canRender} onClick={()=>{play(false);allowGaps(false);fail('');review.current?.showModal();}}>导出影片</button>
    </header>
    <div className="film-row film-hints">
      <small>当前会话 · {scope.partition}　{project.clips.length} / {maxFilmClips} 段　{format}</small>
      <small role="status">{busy||note||(dirty?'先保存工程再导出。':!visible?'请选择已有成片或加入画面。':'预览为浏览器实时播放，以本地合片为准。')}</small>
      {conflict&&<><strong>另一窗口已保存 v{data.version}。载入后可撤销找回当前草稿。</strong>
        <button disabled={!!busy} onClick={()=>restore(data.version)}>载入最新版本</button></>}
      {error&&<strong role="alert">{error}</strong>}
      {!!project.endMs&&project.endMs===duration&&<button disabled={!!busy} onClick={()=>change({...project,endMs:undefined})}>取消保留幕尾空档 · {filmStamp(project.endMs)}</button>}
      {missing.map(c=><button key={c.id} onClick={()=>locate(c.id,c.startMs)}>
        {filmLabels[c.track]} · {filmStamp(c.startMs)} 素材失效，请移除</button>)}
    </div>
    {(job||latest)&&<div className="film-row film-exports" role="status">
      {job&&<strong>v{job.version} · {({running:'正在合片',ready:'合片完成',cancelled:'已取消',failed:'本次合片失败'})[job.status]}</strong>}
      {running&&job&&<><progress aria-label="合片进度" max={job.durationMs} value={job.progressMs}/>
        <small>{filmStamp(job.progressMs)} / {filmStamp(job.durationMs)} · 可返回正文</small>
        <button disabled={!!busy} onClick={cancel}>取消合片</button></>}
      {job?.error||pollIssue}
      {latest&&<><a href={assetUrl(latest.id)} target="_blank" rel="noreferrer">查看成片 v{latest.version}</a>
        <a href={assetUrl(latest.id)} download={latest.name}>下载 MP4</a>
        {(dirty||latest.version!==data.version)&&<small>当前工程已有改动</small>}</>}
    </div>}
    <div className="film-upper">
      <FilmPreview project={project} sources={sources} clock={clock} seek={seek} playing={playing} play={play}/>
      <FilmShelf sources={data.sources} round={round} project={project} disabled={!!busy} selected={selected} change={change}
        clock={clock} pause={()=>play(false)} locate={locate} add={add} upload={upload}/>
    </div>
    <div className="film-row film-delivery">
      <label>画幅 <select disabled={!!busy} value={fmt.ratio} onChange={e=>selectFormat({ratio:e.target.value as OutputFormat['ratio']})}>
        <option>16:9</option><option>9:16</option><option>1:1</option>
      </select></label>
      <label>短边 <select disabled={!!busy} value={fmt.height} onChange={e=>selectFormat({height:Number(e.target.value) as OutputFormat['height']})}>
        <option value={720}>720p</option><option value={1080}>1080p</option>
      </select></label>
      <label>帧率 <select disabled={!!busy} value={fmt.fps} onChange={e=>selectFormat({fps:Number(e.target.value) as OutputFormat['fps']})}>
        {[24,25,30].map(n=><option key={n} value={n}>{n} fps</option>)}
      </select></label>
      {!!gaps.length&&<details><summary>主画面空档 · {gaps.length}</summary>
        {gaps.map(g=><button key={g.startMs} onClick={()=>seek(g.startMs)}>{filmStamp(g.startMs)} – {filmStamp(g.endMs)}</button>)}
      </details>}
    </div>
    <FilmTimeline project={project} change={change} sources={data.sources} selected={selected} select={select}
      clock={clock} seek={seek} playing={playing} simple={simple} disabled={!!busy}/>
    <dialog ref={importer} aria-label="按本幕时间轴导入" onClose={()=>{setPlan(undefined);task.current?.abort();}}>
      <h3>导入第 {round} 幕 · 剧本 v{scope.revision}</h3>
      {plan&&<>
        <p>从工程末尾 {filmStamp(duration)} 接入，保留本幕 {filmStamp(plan.durationMs)} 的时间位置和空档。</p>
        {plan.notice&&<p>{plan.notice}</p>}
        {plan.items.some(i=>i.kind==='video')&&<small>已选视频只取画面，原声静音。未选用的候选图留在素材库。</small>}
        {(Object.keys(labels) as Kind[]).map(kind=>{
          const count=plan.items.filter(i=>i.kind===kind).length;
          if(!count&&(kind==='export'||plan.items.some(i=>i.kind==='export')))return null;
          return <label key={kind} className="film-act">
            <input type="checkbox" aria-label={labels[kind]} checked={!!count&&!excluded.includes(kind)} disabled={!count||!!busy}
              onChange={e=>exclude(e.target.checked?excluded.filter(x=>x!==kind):[...excluded,kind])}/>
            <span>{labels[kind]}</span><small>{count} 段</small>
          </label>;
        })}
        {!plan.items.length?<p>本幕还没有可用素材。请先配图、选用视频或发布混音。</p>:<>
          <p role="status">预计导入 {items.length} 段 · 视频 {items.filter(i=>i.kind==='video'||i.kind==='export').length}
           　静帧 {items.filter(i=>i.kind==='pinned'||i.kind==='art').length}　独立对白轨 {items.filter(i=>i.kind==='mix').length}</p>
          {!!items.length&&<details className="film-import"><summary>预览时间轴</summary>
            <ol>{items.map(({kind,source,startMs,durationMs},i)=><li key={i}>
              <small>{filmStamp(duration+startMs)} – {filmStamp(duration+startMs+durationMs)} · {labels[kind]}</small>
              <span>{source.name}</span>
            </li>)}</ol>
          </details>}
        </>}
        {overflow&&<strong role="alert">{overflow}</strong>}
      </>}
      {busy&&<p role="status">{busy}…</p>}
      {error&&<strong role="alert">{error}</strong>}
      <div className="film-row">
        <button onClick={()=>importer.current?.close()}>取消</button>
        <button className="sc-primary" disabled={!!busy||!items.length||!!overflow} onClick={()=>importAct(true)}>加入多轨工程</button>
      </div>
    </dialog>
    <dialog ref={versions} aria-label="工程历史">
      <div className="film-row"><h3>历史版本与成片</h3><button onClick={()=>versions.current?.close()}>关闭</button></div>
      <p>载入只更新本页草稿，可撤销。再次保存会保留旧版。</p>
      {error&&<strong role="alert">{error}</strong>}
      {data.versions.map(v=><article key={v.version}>
        <div className="film-row"><b>v{v.version} · {v.name}</b><small>{date(v.created)} · {filmStamp(v.durationMs)} · {v.clips} 段</small>
          <button disabled={!!busy} onClick={()=>restore(v.version)}>载入 v{v.version}</button></div>
        {data.outputs.filter(o=>o.version===v.version).map(o=><div key={o.id} className="film-row">
          <a href={assetUrl(o.id)} target="_blank" rel="noreferrer">{date(o.created)} · 查看影片</a>
          <a href={assetUrl(o.id)} download={o.name}>下载 MP4</a>
        </div>)}
      </article>)}
    </dialog>
    <dialog ref={review} aria-label="确认多轨合片">
      <h3>{project.name} · 工程 v{data.version}</h3>
      <p>{format}　{filmStamp(duration)}　共 {project.clips.length} 段</p>
      <p>本机 FFmpeg 将按当前轨道混音并生成新的 MP4。单片最长一小时，文件上限 4 GiB。可切回正文，关闭后端会中断合片。</p>
      {!!gaps.length&&<>
        <p>主画面有 {gaps.length} 处空档，未被叠加画面覆盖的部分会显示黑色。点时间返回检查。</p>
        {gaps.map(g=><button key={g.startMs} onClick={()=>{review.current?.close();seek(g.startMs);}}>
          {filmStamp(g.startMs)} – {filmStamp(g.endMs)}</button>)}
        <label className="film-row"><input type="checkbox" checked={allow} onChange={e=>allowGaps(e.target.checked)}/>我已核对，允许导出黑场</label>
      </>}
      {error&&<strong role="alert">{error}</strong>}
      <div className="film-row"><button onClick={()=>review.current?.close()}>返回检查</button>
        <button className="sc-primary" disabled={!canRender||!!gaps.length&&!allow} onClick={render}>确认合片</button></div>
    </dialog>
  </section>;
}

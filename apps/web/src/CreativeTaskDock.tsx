import React, { useEffect, useMemo, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { createTaskScope, loadStoryboardJobs, loadCreativeJobs, taskDestination, checkTaskBinding,
  type ScreenplayLink, type TaskBinding, type TaskOrigin } from './background-creation-client.ts';
import { createCharacterLearningClient, mergeCharacterLearningJobs } from './characterLearningClient.ts';
import type { PublicCharacterLearningJob } from '@jiuguan/mobile-contracts/character-learning';
import './workshop.css';

type StoryJob = TaskBinding & { sessionId: string | null; status: string; kind?: string; type?: string; error?: string | null;
  stages?: { label: string; detail?: string }[]; partial?: Record<string, unknown>; result?: { markdown?: string; passed?:boolean } | null };
type CreativeJob = TaskBinding & { status: string; stage?: string; failureCode?: string; updatedAt?: string;
  activeRevision?:number; ownerSessionId?:string; partition?:string };
type Props={
  sessionId:string|null; partition?:'nsf'|'nsfw'; messages?:readonly TaskOrigin[];
  onViewScreenplay?:(link:ScreenplayLink)=>void; onOpenStoryboard?:(link:ScreenplayLink)=>void;
  onOpenCreative?:(id:string)=>void; onOpenCharacterLearning?:(id?:string)=>void; onOpenVoice?:()=>void;
  open?:boolean; onOpenChange?:(open:boolean)=>void;
};
const labels: Record<string, string> = { running: '进行中', queued: '等待中', succeeded: '已完成', failed: '失败',
  cancelled: '已取消', interrupted: '服务重启中断，已保留阶段结果', paused: '可继续操作',
  'needs-review': '待查看', 'ready-to-publish': '待发布', publishing: '发布中', reconciliation: '待核对' };
const characterClient = createCharacterLearningClient(authFetch);
export function CreativeTaskDock({ sessionId, partition, messages, onOpenStoryboard, onViewScreenplay,
  onOpenCreative, onOpenCharacterLearning, onOpenVoice, open: controlledOpen, onOpenChange }: Props) {
  const [localOpen, setLocalOpen] = useState(false), [story, setStory] = useState<StoryJob[]>([]), [creative, setCreative] = useState<CreativeJob[]>([]);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = controlledOpen ?? localOpen;
  const setOpen = (value: boolean) => { if (controlledOpen === undefined) setLocalOpen(value); onOpenChange?.(value); };
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const [characterJobs, setCharacterJobs] = useState<PublicCharacterLearningJob[]>([]);
  const [selected, setSelected] = useState<string | null>(null), [error, setError] = useState('');
  const [creativeNotice, setCreativeNotice] = useState(''), [retry, setRetry] = useState(0);
  const [query,search]=useState(''),[checking,locate]=useState(''),[missing,mark]=useState('');
  const navigation=useRef<AbortController>();
  const latest=useRef(onViewScreenplay);
  useEffect(()=>{latest.current=onViewScreenplay;},[onViewScreenplay]);
  useEffect(() => { setStory([]); setCreative([]); setCharacterJobs([]); setSelected(null); setError(''); setCreativeNotice(''); search(''); }, [sessionId,partition]);
  useEffect(()=>{
    locate('');mark('');
    return ()=>navigation.current?.abort();
  },[sessionId,partition,open]);
  const rounds=useMemo(()=>{
    const rows=new Map<number,number>();
    if(open)for(const row of messages??[])if(row.role==='assistant'&&row.serverId&&row.round>0)rows.set(row.serverId,row.round);
    return rows;
  },[open,messages]);
  async function visit(link:ScreenplayLink,kind:'storyboard'|'video-prompt'|'creative'){
    if(!sessionId||!open||!onViewScreenplay)return;
    navigation.current?.abort();
    const c=navigation.current=new AbortController();
    locate(link.id);mark('');
    try{
      const valid=await checkTaskBinding(authFetch,sessionId,link,kind,c.signal);
      if(!c.signal.aborted){
        if(valid)latest.current?.(link);
        else mark(link.id);
      }
    }catch{if(!c.signal.aborted)mark(link.id);}
    finally{if(!c.signal.aborted)locate('');}
  }
  useEffect(() => {
    if (!open) return;
    const scope = createTaskScope();
    setError(''); setCreativeNotice('');
    let creativeBlocked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const jobs = await loadStoryboardJobs<StoryJob>(authFetch, sessionId);
        if (scope.isActive()) { setStory(jobs); setError(''); }
      } catch { if (scope.isActive()) setError('分镜任务暂不可用'); }
      if (sessionId && !creativeBlocked && scope.isActive()) {
        try {
          const data = await loadCreativeJobs<CreativeJob>(authFetch, sessionId);
          if (scope.isActive()) {
            setCreative(data.sessions.filter(j=>(!j.ownerSessionId||j.ownerSessionId===sessionId)&&(!j.partition||!partition||j.partition===partition)));
            setCreativeNotice(data.unavailable ?? ''); creativeBlocked = Boolean(data.unavailable);
          }
        } catch { if (scope.isActive()) setCreativeNotice('改编任务暂时无法读取，稍后自动重试。'); }
      }
      if (scope.isActive()) timer = setTimeout(read, 3000);
    };
    void read();
    return () => { scope.close(); if (timer) clearTimeout(timer); };
  }, [sessionId, partition, open, retry]);
  useEffect(() => {
    if (!open) return;
    const scope = createTaskScope();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (!sessionId) return;
      try {
        const jobs = await characterClient.jobs(sessionId);
        if (scope.isActive()) setCharacterJobs(old => mergeCharacterLearningJobs(old, jobs));
      } catch { /* 工坊自身展示详细错误，不影响其它后台任务 */ }
      if (scope.isActive()) timer = setTimeout(read, 3000);
    };
    void read();
    return () => { scope.close(); if (timer) clearTimeout(timer); };
  }, [sessionId, open]);
  const needle=query.replace(/\s+/gu,'').toLowerCase();
  const matches=(...parts:string[])=>!needle||parts.some(part=>part.replace(/\s+/gu,'').toLowerCase().includes(needle));
  const location=(item:TaskBinding,kind:'storyboard'|'video-prompt'|'creative',link?:ScreenplayLink,reopen?:boolean)=>
    <div className="creation-location">
      {link&&onViewScreenplay&&<button type="button" disabled={!!checking} onClick={()=>void visit(link,kind)}>
        {checking===item.id?'核对中…':'定位剧本'}</button>}
      {link&&reopen&&onOpenStoryboard&&<button type="button" disabled={!!checking} onClick={()=>onOpenStoryboard(link)}>打开选区导演</button>}
      {!link&&<span>{item.screenplayLink?'原消息不在当前会话或分区':'没有可用的剧本关联'}</span>}
      {missing===item.id&&<span role="alert">无法核对原素材，已留在任务列表。请检查原消息和网络后重试。</span>}
    </div>;
  const activeCount = story.filter(j => j.status === 'running').length + creative.filter(j => j.status === 'running').length + characterJobs.filter(j => j.status === 'running').length;
  const stories=open?story.flatMap(item=>{
    const video=item.kind==='video-prompt'||item.type==='video-prompt';
    const target=sessionId&&item.sessionId===sessionId?taskDestination(item,partition,rounds):undefined;
    const title=video?'H3 提示词':'选区导演';
    const status=item.status==='succeeded'&&item.result?.passed===false?'校验未通过':labels[item.status]??item.status;
    return matches(title,video?'视频提示词':'分镜',target?'第'+target.round+'幕':'',status,item.id)?[{item,title,status,video,target}]:[];
  }):[];
  const adaptations=open?creative.flatMap(item=>{
    const target=taskDestination(item,partition,rounds);
    const status=labels[item.status]??item.status;
    return matches('改编创作',target?'第'+target.round+'幕':'',status,item.id)?[{item,status,target}]:[];
  }):[];
  const characters=open?characterJobs.filter(item=>matches('角色工坊',item.jobId,labels[item.status]??item.status)):[];
  return <div className="creative-task-dock" onKeyDown={event => { if (open && event.key === 'Escape') { event.stopPropagation(); close(); } }}>
    <button type="button" ref={trigger} className="workshop-dock-trigger chat-tool-trigger" onClick={() => setOpen(!open)}
      aria-expanded={open} aria-controls="creative-task-panel">创作任务{open && activeCount > 0 && <span className="workshop-badge">{activeCount}</span>}</button>
    {open && <section id="creative-task-panel" className="workshop-panel creative-task-panel chat-tool-panel" aria-label="创作后台任务">
      <header className="workshop-header"><div><h2>创作任务</h2><p>查看进度，继续未完成的创作</p></div><button type="button" onClick={close} aria-label="收起任务窗口">收起</button></header>
      <div className="workshop-body">
      {sessionId && <nav className="workshop-quick-links" aria-label="创作工具"><button onClick={() => onOpenCharacterLearning?.()} disabled={!onOpenCharacterLearning}><strong>角色工坊</strong><span>构思并查看新角色</span></button><button onClick={() => onOpenVoice?.()} disabled={!onOpenVoice}><strong>声音工坊</strong><span>选择音色与朗读内容</span></button></nav>}
      {error && <p className="workshop-error" role="alert">{error}</p>}
      {creativeNotice && <div className="workshop-note" role="status"><p>{creativeNotice}</p><button onClick={() => setRetry(value => value + 1)}>重试读取改编任务</button></div>}
      {(!!query||!!story.length||!!creative.length||!!characterJobs.length)&&<input type="search"
        aria-label="查找创作任务" placeholder="搜索幕号、类型、状态或任务编号" value={query} onChange={e=>search(e.target.value)}/>}
      {!stories.length && !adaptations.length && !characters.length && <p className="workshop-empty">
        {needle?'没有匹配的任务。':'当前没有后台创作任务。开始创作后，任务进度会显示在这里。'}</p>}
      <div className="workshop-job-list">
      {stories.map(({item:job,title,status,video,target})=><article key={job.id} className="creation-task">
        <button className="workshop-job-row" aria-expanded={selected===job.id} aria-pressed={selected===job.id}
          onClick={()=>setSelected(selected===job.id?null:job.id)}>
          <span>{target&&'第 '+target.round+' 幕 · '}{title}<small title={job.id}>{selected===job.id?'收起':'查看'}进度 · {job.id.slice(-8)}</small></span>
          <span className="workshop-badge" data-status={job.status}>{status}</span>
        </button>
        {job.sessionId&&location(job,video?'video-prompt':'storyboard',target?.link,
          !video&&job.status==='succeeded'&&job.result?.passed===true&&!job.error)}
        {selected===job.id&&<section className="workshop-section">
        {job.error && <p className="workshop-error" role="alert">{job.error === 'server-restarted' ? '服务重启中断了任务，已完成内容仍保留；不会自动重复调用模型。'
          : job.error === 'storyboard-generation-failed' ? '生成失败，已完成内容仍可查看。' : job.error}</p>}
        {job.stages?.map((s, i) => <p className="workshop-stage" key={i}>{s.label}{s.detail ? `：${s.detail}` : ''}</p>)}
        {job.result?.markdown ? <MarkdownMessage text={job.result.markdown} /> : job.partial && <><h4>已完成内容</h4><pre className="workshop-result">{JSON.stringify(job.partial, null, 2)}</pre></>}
        {!job.error&&!job.stages?.length&&!job.result?.markdown&&!job.partial&&<span>暂无阶段结果</span>}
        </section>}
      </article>)}
      {adaptations.map(({item,status,target})=><article key={item.id} className="creation-task">
        <button className="workshop-job-row" onClick={()=>onOpenCreative?.(item.id)} disabled={!onOpenCreative}>
          <span>{target&&'第 '+target.round+' 幕 · '}改编创作{item.activeRevision?' v'+item.activeRevision:''}
            <small title={item.id}>打开改编 · {item.id.slice(-8)}</small></span>
          <span className="workshop-badge" data-status={item.status}>{status}</span>
        </button>
        {location(item,'creative',target?.link)}
        {item.failureCode&&<p className="workshop-muted">{item.failureCode}</p>}
      </article>)}
      {characters.map(item => <button className="workshop-job-row" key={item.jobId} onClick={() => onOpenCharacterLearning?.(item.jobId)} disabled={!onOpenCharacterLearning}><span>角色工坊</span><span className="workshop-badge" data-status={item.status}>{labels[item.status] ?? item.status}</span></button>)}
      </div>
      </div>
    </section>}
  </div>;
}

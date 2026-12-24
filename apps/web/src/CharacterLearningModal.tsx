import React,{useEffect,useRef,useState} from 'react';
import {authFetch} from './authClient.ts';
import {downloadText} from './filetools.ts';
import './workshop.css';
import {VisualTable} from './VisualTable.tsx';
import type {VisualRow} from '../../../packages/core/public/visual.ts';

type Entry={comment:string;keys:string[];content:string;constant:boolean;jiuguanRole:string};
type Draft={moduleId:string;revision:string;name:string;aliases:string[];visualTraits:string;voiceId:string;voiceHint:string;
  status:string;enabled:boolean;entries:Entry[];error?:string;instruction:string};
type Book={book:string;name:string};
const split=(text:string)=>text.split(/[,，、]/);
async function request<T>(url:string,method='GET',data?:unknown):Promise<T>{
  const res=await authFetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const value=await res.json();
  if(!res.ok) throw Error(value.error?.message||value.error||'请求失败');
  return value;
}

export function CharacterLearningModal({sessionId,onClose}:{sessionId:string;initialJobId?:string;onClose():void}){
  const path='/api/session/'+encodeURIComponent(sessionId)+'/character-modules';
  const [modules,setModules]=useState<Draft[]>([]);
  const [visuals,setVisuals]=useState<VisualRow[]>([]);
  const [books,setBooks]=useState<Book[]>([]);
  const [draft,setDraft]=useState<Draft>();
  const [instruction,setInstruction]=useState('');
  const [feedback,setFeedback]=useState('');
  const [recent,setRecent]=useState(false);
  const [selected,setSelected]=useState<string[]>([]);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const sequence=useRef(0);
  async function refresh(){
    const n=++sequence.current;
    try{
      const data=await request<{modules:Draft[];books:Book[];visuals?:VisualRow[]}>(path);
      if(n!==sequence.current)return;
      setModules(data.modules);setBooks(data.books);
      setVisuals(data.visuals??[]);
      setDraft(prev=>!prev?data.modules[0]:prev.status==='generating'?data.modules.find(x=>x.moduleId===prev.moduleId):prev);
    }catch(e){if(n===sequence.current)setError((e as Error).message);}
  }
  const running=draft?.status==='generating'||modules.some(m=>m.status==='generating');
  useEffect(()=>{void refresh();return ()=>{sequence.current++;};},[path]);
  useEffect(()=>{
    if(!running || busy)return;
    let stopped=false;
    const poll=async()=>{await refresh();if(!stopped)timer=setTimeout(poll,1800);};
    let timer=setTimeout(poll,1800);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[running,busy,path]);
  const context={includeRecentTurns:recent,worldbooks:selected};
  async function run(action:'create'|'blank'|'revise'|'save'|'toggle'|'export'|'cancel'){
    sequence.current++;
    setBusy(true);setError('');setMessage('');
    try{
      let next:Draft;
      if(action==='create'||action==='blank'){
        next=await request<Draft>(path,'POST',{...context,instruction:action==='blank'?'':instruction});
        setInstruction('');
      }else{
        if(!draft)return;
        const url=path+'/'+draft.moduleId;
        next=await request<Draft>(url,'PATCH',action==='cancel'?{cancel:true,revision:draft.revision}:{...draft,enabled:action==='toggle'?!draft.enabled:draft.enabled||undefined});
        setDraft(next);
        if(action==='revise'){
          next=await request<Draft>(url+'/revise','POST',{...context,instruction:feedback,revision:next.revision});
        }else if(action==='export'){
          downloadText(next.name+'.json',JSON.stringify(await request(url+'/export'),null,2));
        }else setMessage(next.enabled?'已同步到当前会话':action==='toggle'?'已停用，草稿保留':'草稿已保存');
      }
      setDraft(next);setFeedback('');await refresh();
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const edit=(patch:Partial<Draft>)=>{if(draft)setDraft({...draft,...patch});setMessage('');};
  return <div role="dialog" aria-label="角色工坊" aria-modal={false} className="workshop-panel character-workshop"
    onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape')onClose();}}>
    <header className="workshop-header"><div><h2>角色工坊</h2><p>角色插拔工坊 · 仅影响当前会话</p></div>
      <button onClick={onClose} aria-label="收起角色工坊，继续聊天">收起</button></header>
    <div className="workshop-body">
      <label className="workshop-field">角色设定<textarea disabled={busy} placeholder="例如，住在码头的钟表匠，认识主角却一直装作陌生人…" value={instruction} onChange={e=>setInstruction(e.target.value)}/></label>
      <label className="workshop-check"><input type="checkbox" checked={recent} onChange={e=>setRecent(e.target.checked)}/>参考近期对话</label>
      {!!books.length&&<details><summary>参考会话世界书 · 已选 {selected.length} / 4</summary>{books.map(b=><label key={b.book} className="workshop-check">
        <input type="checkbox" checked={selected.includes(b.book)} disabled={selected.length>=4&&!selected.includes(b.book)}
          onChange={e=>setSelected(e.target.checked?[...selected,b.book]:selected.filter(x=>x!==b.book))}/>{b.name||'内嵌世界书'}</label>)}</details>}
      <div className="workshop-actions"><button className="primary" disabled={busy||!instruction.trim()} onClick={()=>run('create')}>后台生成</button>
        <button disabled={busy} onClick={()=>run('blank')}>＋ 手写角色</button></div>
      {error&&<p role="alert" className="workshop-error">{error} <button onClick={()=>{setDraft(undefined);setError('');void refresh();}}>重新读取</button></p>}
      <section className="workshop-section"><h3>会话角色 · {modules.length}</h3>
        {!modules.length&&<p className="workshop-muted">生成后可收起面板继续聊天，草稿会留在这里。</p>}
        {modules.map(m=><button className="workshop-job-row" key={m.moduleId} disabled={busy} aria-pressed={draft?.moduleId===m.moduleId}
          onClick={()=>{setDraft(m);setFeedback('');setMessage('');}}>{m.name}<span className="workshop-badge">
            {m.enabled?'已启用 · ':''}{{generating:'生成中',error:'需重试',draft:'草稿',ready:'就绪'}[m.status]}</span></button>)}
      </section>
      {draft?.status==='generating'?<p role="status">后台生成中，可收起后继续聊天。<button disabled={busy} onClick={()=>run('cancel')}>取消生成</button></p>:draft&&<fieldset disabled={busy} className="workshop-section">
        <div className="workshop-section-title"><h3>{draft.name}</h3><button disabled={busy} aria-pressed={draft.enabled} onClick={()=>run('toggle')}>{draft.enabled?'停用退锁':'启用进主权'}</button></div>
        {draft.enabled && <VisualTable key={sessionId+draft.moduleId} sessionId={sessionId} rows={visuals.filter(v=>v.characterId===draft.moduleId)} refresh={refresh}/>}
        {draft.error&&<p role="alert">{draft.error} {draft.instruction}</p>}
        <div className="workshop-fields">{(['name','aliases','voiceHint','voiceId'] as const).map((k,i)=><label key={k} className="workshop-field">{['名字','别名（逗号分隔）','声音提示','声音 ID'][i]}
          <input value={k==='aliases'?draft.aliases.join('，'):draft[k]} onChange={e=>edit({[k]:k==='aliases'?split(e.target.value):e.target.value})}/></label>)}</div>
        <label className="workshop-field">外貌提示词 · English<input value={draft.visualTraits} placeholder="silver hair, amber eyes" onChange={e=>edit({visualTraits:e.target.value})}/></label>
        {draft.entries.map((entry,i)=>{
          const change=(patch:Partial<Entry>)=>edit({entries:draft.entries.map((x,j)=>j===i?{...x,...patch}:x)});
          return <section key={i} className="workshop-section">
            <label className="workshop-field">词条 {i+1}<input value={entry.comment} onChange={e=>change({comment:e.target.value})}/></label>
            <label className="workshop-field">触发词<input value={entry.keys.join('，')} onChange={e=>change({keys:split(e.target.value)})}/></label>
            <textarea aria-label="词条正文" value={entry.content} onChange={e=>change({content:e.target.value})}/>
            <select aria-label="角色属性" value={entry.jiuguanRole} onChange={e=>change({jiuguanRole:e.target.value})}><option value="story-sovereign">剧情主权</option><option value="seasoning">补充设定</option></select>
            <label className="workshop-check"><input type="checkbox" checked={entry.constant} onChange={e=>change({constant:e.target.checked})}/>常驻</label>
          </section>;
        })}
        <div className="workshop-actions"><button disabled={busy} onClick={()=>run('save')}>保存修改</button><button disabled={busy} onClick={()=>run('export')}>导出 V3 角色卡</button></div>
        <p role="status">{message}</p>
        <label className="workshop-field">修改要求<textarea placeholder="保留外貌，补充与主角的旧约…" value={feedback} onChange={e=>setFeedback(e.target.value)}/></label>
        <button disabled={busy||!feedback.trim()} onClick={()=>run('revise')}>AI 继续修改</button>
      </fieldset>}
    </div>
  </div>;
}

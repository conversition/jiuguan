import React, { useEffect, useRef, useState } from 'react';
import {
  NOVEL_ENTRY_LIMIT, characterModuleDraft, compileCharacterCard, compileNovel, decodeNovel, identifyNovelPair, MAX_NOVEL_BYTES, novelDraft, sliceNovel, restoreNovelProgress,
  type NovelDraft, type NovelEntry, type NovelReading, type NovelSlice,
} from '../../../packages/core/public/novel.ts';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import {readNovelSlice,rehearsal} from './novelSlice.ts';
import { authFetch } from './authClient.ts';
import { responseJson } from './revisionApi.ts';
import { downloadText } from './filetools.ts';

const LocalRehearsal = React.lazy(() => import('./ScreenplayView.tsx').then(m => ({ default: m.LocalRehearsal })));
const scopes = ['宪章', '起始', '条件', '幕后', '普通'] as const;
const draftKey='jiuguan.novel-workshop.v1';
type Progress={slices:NovelSlice[];title:string;focus:string;done:number;readings:NovelReading[];draft?:NovelDraft;tab:number};
// Long TXT slices can exceed the synchronous storage limit. Keep a small
// pointer locally and commit the complete checkpoint in one IndexedDB transaction.
const largeDraft='indexedDB';
let connection:Promise<IDBDatabase>|undefined;
async function largeCheckpoint(value?:Progress|null){
  const db=await (connection??=new Promise<IDBDatabase>((resolve,reject)=>{
    const open=indexedDB.open(draftKey,1);
    let blocked=false;
    open.onupgradeneeded=()=>open.result.createObjectStore('drafts');
    open.onsuccess=()=>{
      if(blocked){open.result.close();return;}
      open.result.onversionchange=()=>{open.result.close();connection=undefined;};
      open.result.onclose=()=>{connection=undefined;};
      resolve(open.result);
    };
    open.onerror=()=>reject(open.error);
    open.onblocked=()=>{blocked=true;reject(Error('存储被占用'));};
  }).catch(error=>{connection=undefined;throw error;}));
  return new Promise<Progress|undefined>((resolve,reject)=>{
    const tx=db.transaction('drafts',value===undefined?'readonly':'readwrite');
    const store=tx.objectStore('drafts');
    const request=value===undefined?store.get(draftKey):value===null?store.delete(draftKey):store.put(value,draftKey);
    tx.oncomplete=()=>resolve(value===undefined?request.result:undefined);
    tx.onabort=()=>reject(tx.error);
  });
}
// Keep pointer publication, replacements and deletes in the same order as edits.
let writes=Promise.resolve();
function persist(progress:Progress|null){
  const task=writes.then(async()=>{
    const large=localStorage.getItem(draftKey)===largeDraft;
    if(!progress){
      if(large)await largeCheckpoint(null);
      localStorage.removeItem(draftKey);
      return;
    }
    if(large){await largeCheckpoint(progress);return;}
    const raw=JSON.stringify(progress);
    try {localStorage.setItem(draftKey,raw);}
    catch(error){
      if(!(error instanceof DOMException && error.name==='QuotaExceededError'))throw error;
      await largeCheckpoint(progress);
      try {localStorage.setItem(draftKey,largeDraft);}
      catch(error){await largeCheckpoint(null);throw error;}
    }
  });
  writes=task.catch(()=>{});
  return task;
}
const pageSize = 12;

export function NovelWorkshop({ sessionId, partition, disabled, onImport }: {
  partition?:'nsf'|'nsfw';
  sessionId?:string;
  disabled: boolean;
  onImport: (card: File, book: File) => Promise<void>;
}) {
  const [slices,setSlices]=useState<NovelSlice[]>([]);
  const [title,setTitle]=useState('');
  const [focus,setFocus]=useState('');
  const [done,setDone]=useState(0);
  const cache=useRef<NovelReading[]>([]);
  const [draft,setDraft]=useState<NovelDraft>();
  const [tab,setTab]=useState(0);
  const [storageError,setStorageError]=useState(false);
  const [restoring,setRestoring]=useState(true);
  useEffect(()=>{
    let cancelled=false;
    void writes.then(async()=>{
      const raw=localStorage.getItem(draftKey);
      if(raw===null)return;
      const p=restoreNovelProgress(raw===largeDraft?await largeCheckpoint():JSON.parse(raw));
      if(cancelled)return;
      cache.current=p.readings;
      setSlices(p.slices);setTitle(p.title);setFocus(p.focus);setDone(p.done);setTab(p.tab);setDraft(p.draft);
    }).catch(()=>{if(!cancelled)setStorageError(true);}).finally(()=>{if(!cancelled)setRestoring(false);});
    return ()=>{cancelled=true;};
  },[]);
  const controller = useRef<AbortController | null>(null);
  const mounted=useRef(false);
  async function checkpoint(){
    if(!slices.length)return false;
    const progress={slices,title,focus,tab,done:cache.current.length,readings:[...cache.current],draft};
    try {
      await persist(progress);
      if(mounted.current)setStorageError(false);
      return true;
    } catch {if(mounted.current)setStorageError(true);return false;}
  }
  useEffect(()=>{if(!controller.current)void checkpoint();},[slices,title,focus,tab,draft]);
  const [filter, setFilter] = useState<NovelEntry['scope'] | '本片'>('本片');
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [phase, setPhase] = useState<'idle'|'reading'|'running'|'saving'>('idle');
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;controller.current?.abort();};},[]);
  const busy = restoring || disabled || phase !== 'idle';
  const reset = () => {
    cache.current = [];choosePerson('');rehearse(undefined);
    setFilter('本片'); setPage(0); setPreview('');
    setDone(0); setTab(0); setStatus(''); setDraft(undefined); setError('');
  };
  async function choose(file: File) {
    setPhase('reading');
    try {
      if (!/\.txt$/i.test(file.name)) throw new Error('请选择 .txt 小说文件');
      if (file.size > MAX_NOVEL_BYTES) throw new Error('文件超过 8 MiB，请按卷导入');
      const parts = sliceNovel(decodeNovel(new Uint8Array(await file.arrayBuffer())));
      if(!mounted.current)return;
      if (parts.length > 10000) throw new Error('章节过多，请分卷');
      if((slices.length || storageError) && !window.confirm('另选小说会替换本机草稿和提取进度，继续吗？'))return;
      reset(); setFocus('');
      setTitle(file.name.replace(/\.txt$/i, '').slice(0, 56));
      setSlices(parts);
    } catch (e) { setError((e as Error).message); }
    finally { setPhase('idle'); }
  }
  async function extract() {
    if (busy || controller.current) return;
    const job = new AbortController();
    controller.current = job;
    setPhase('running'); setStatus(''); setError('');
    try {
      if(!await checkpoint() || job.signal.aborted)return;
      for (let index = cache.current.length; index < slices.length; index++) {
        job.signal.throwIfAborted();
        const { text, context } = slices[index]!;
        const body = { index, text, context, focus, origin: cache.current[0]?.situation ?? '' };
        const reading = await readNovelSlice(async()=>responseJson(await authFetch('/api/novel/extract', {
          method:'POST', headers:{'Content-Type':'application/json'}, signal:job.signal, body:JSON.stringify(body),
        })), text, job.signal);
        if (job.signal.aborted) return;
        cache.current.push(reading);
        setDone(index + 1);
        if(!await checkpoint() || job.signal.aborted)return;
      }
      setDraft(novelDraft(title, cache.current, slices));
      setTab(0);
    } catch (e) {
      if (mounted.current && !job.signal.aborted) setError('第 ' + (cache.current.length + 1) + ' 片 · ' + (e as Error).message);
    } finally {
      if (mounted.current && job.signal.aborted) setStatus('已停止，本页保留完成的片段。');
      controller.current = null; if(mounted.current)setPhase('idle');
    }
  }
  function edit(patch: Partial<NovelDraft>) {
    setPreview('');
    setDraft(old => old && ({ ...old, ...patch })); setStatus(''); setError('');
  }
  function change(entry: NovelEntry, patch: Partial<NovelEntry>) {
    if (!draft) return;
    if (entry.source > 0 && patch.scope === '起始') {
      setError('条目 #' + entry.uid + ' 来自后续片段，不能设为起始');
      return;
    }
    const next = { ...entry, ...patch };
    if (next.scope === '起始' || next.scope === '宪章' || next.scope === '普通') {
      delete next.sceneTags;
      delete next.precondition;
    }
    edit({ entries: draft.entries.map(r => r.uid === entry.uid ? next : r) });
  }
  async function output(kind: 'card'|'book'|'import'|'preview'|'backstage') {
    if (!draft || busy) return;
    setError(''); setStatus('');
    try {
      const {card, book, backstage} = compileNovel(draft, slices);
      const base = card.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 54);
      if (kind === 'preview') return setPreview(JSON.stringify(backstage, null, 2));
      if (kind === 'backstage') return downloadText(base + '.backstage.json', JSON.stringify(backstage, null, 2));
      const cardJson = JSON.stringify(card, null, 2), bookJson = JSON.stringify(book, null, 2);
      if (kind === 'card') return downloadText(base + '-角色卡.json', cardJson);
      if (kind === 'book') return downloadText(base + '-世界书.json', bookJson);
      setPhase('saving');
      const file = (text: string, label: string) => new File([text], base + '-' + label + '.json', {type:'application/json'});
      await onImport(file(cardJson, '角色卡'), file(bookJson, '世界书'));
      setStatus('卡书已选中，已切换至纯净对话并清空预设。可在下方创建会话。');
    } catch (e) {
      setError((e as Error).message);
    } finally { setPhase('idle'); }
  }
  const [person,choosePerson]=useState('');
  const [excerpt,rehearse]=useState<string>();
  useEffect(()=>{rehearse(undefined);},[slices,tab]);
  const selected=draft?.characters?.find(p=>p.name===person) ?? draft?.characters?.[0];
  async function split(push:boolean) {
    if (busy || !draft || !selected) return;
    setError(''); setStatus('');
    try {
      const card=compileCharacterCard(draft,slices,selected.name);
      if(!push) return downloadText(card.name.replace(/[\\/:*?"<>|]/g,'_')+'.json',JSON.stringify(card,null,2));
      if(!sessionId)return;
      setPhase('saving');
      await responseJson(await authFetch('/api/session/'+encodeURIComponent(sessionId)+'/character-modules',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...characterModuleDraft(card),partition}),
      }));
      setStatus('已加入当前会话的角色工坊草稿，可审阅后启用。');
    } catch(e){setError((e as Error).message);} finally {setPhase('idle');}
  }
  const current = slices[tab];
  const incomplete = draft?.entries.find(r => r.scope === '条件'
    && (!r.precondition?.trim() || !r.sceneTags?.length || r.sceneTags.some(tag => !tag.trim())));
  const matches = draft?.entries.filter(r => filter === '本片' ? r.source === tab : r.scope === filter) ?? [];
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const activePage = Math.min(page, pages - 1);
  async function importFiles(files: File[]) {
    setPhase('saving'); setError(''); setStatus('');
    try {
      if (files.length !== 2 || files.some(f => f.size > 16 * 1024 * 1024 || !/\.json$/i.test(f.name)))
        throw new Error('请同时选择两个 JSON 文件，每个不超过 16 MiB');
      const pair = identifyNovelPair(await Promise.all(files.map(f => f.text())));
      await onImport(files[pair.card], files[pair.book]);
      setStatus('已选中 ' + files[pair.card].name + ' 和 ' + files[pair.book].name + '，可在下方创建纯净会话。');
    } catch (e) {
      setError(e instanceof SyntaxError ? 'JSON 解析失败，请检查文件格式' : (e as Error).message);
    } finally { setPhase('idle'); }
  }
  return <details className="console-section novel-workshop">
    <summary>小说转卡 <span className="muted"> TXT → 群像角色卡 + 独立世界书</span></summary>
    {storageError && <p role="alert">{current ? <>浏览器未能保存进度。请检查可用空间和存储权限。<button disabled={busy} onClick={checkpoint}>重试保存</button></>
      : '无法读取本机小说草稿，数据可能损坏或浏览器禁止访问。请检查存储权限后刷新，或清空草稿。'}</p>}
    <div className="console-bar">
      {(current || storageError) && <button type="button" disabled={busy} onClick={async()=>{
        if(!window.confirm('清空本机小说草稿和已付费提取的结果？')) return;
        setPhase('saving');
        try {
          await persist(null);
          reset();setTitle('');setFocus('');setSlices([]);setStorageError(false);
        } catch {setStorageError(true);}
        finally {setPhase('idle');}
      }}>清空草稿</button>}
      <label className="btn-file">{current ? '另选小说' : '选择小说 TXT'}
        <input type="file" accept=".txt,text/plain" hidden disabled={busy} onChange={e => {
          const file = e.target.files?.[0]; e.target.value = ''; if (file) void choose(file);
        }}/>
      </label>
      <label className="btn-file">载入小说套装（同时选卡与书两个 JSON）
        <input type="file" accept=".json" multiple hidden disabled={busy} onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) void importFiles(files);
        }}/>
      </label>
      <span className="muted">第三人称 · 场外编剧 · 无预写开场</span>
    </div>
    {current && <fieldset disabled={busy}>
      <label>作品名<input value={draft?.title ?? title} maxLength={60}
        onChange={e => draft ? edit({title:e.target.value}) : setTitle(e.target.value)} /></label>
      {!draft && <label>编剧约束（可选）<input value={focus} disabled={done > 0} maxLength={260}
        placeholder="默认从开篇第一个现场起，可指定视角、地点和在场者" onChange={e => setFocus(e.target.value)} /></label>}
      <label>原文定位<select value={tab} onChange={e => { setTab(Number(e.target.value)); setFilter('本片'); setPage(0); }}>
        {slices.map((p,i) => <option key={i} value={i}>{i+1} / {slices.length}　{p.chapter || '正文'}　行 {p.from}–{p.to}</option>)}
      </select></label>
      <div className="novel-excerpt">{current.text}</div>
    </fieldset>}
    {current && !draft && <>
      <p className="muted">已完成 {done} / {slices.length} 片。点击提取后，剩余 {slices.length - done} 片将逐片发送至当前模型，遇到引文或格式错误时每片最多自动重试一次，使用创作预算。进度自动保存在本机浏览器。</p>
      <progress value={done} max={slices.length} aria-label="小说提取进度"/>
      <div className="console-bar">{phase === 'running'
        ? <button onClick={() => controller.current?.abort()}>停止提取</button>
        : <><button onClick={extract} disabled={busy || !title.trim()}>{done ? '继续提取' : '开始提取'}</button>
          {done > 0 && <button onClick={reset} disabled={busy}>清空提取进度</button>}</>}
      </div>
    </>}
    {draft && <>
      <fieldset disabled={busy}>
        <label>初始处境<input maxLength={220} value={draft.situation} onChange={e => edit({situation:e.target.value})} /></label>
        <label>人物与动机<textarea rows={3} maxLength={360} value={draft.cast} onChange={e => edit({cast:e.target.value})} /></label>
        <div className="console-bar">
          {selected && <><select aria-label="拆卡人物" value={selected.name} onChange={e=>choosePerson(e.target.value)}>
            {draft.characters?.map(p=><option key={p.name}>{p.name}</option>)}
          </select>
          <button type="button" onClick={()=>split(false)}>拆出独立角色卡</button>
          {sessionId && <button type="button" onClick={()=>split(true)}>加入当前会话角色工坊</button>}</>}
          <button type="button" onClick={()=>{
            const text=rehearsal(draft,current);
            setError(text?'':'本片没有可试演的正文。');rehearse(text||undefined);
          }}>试演到剧本</button>
        </div>
        {excerpt!==undefined && <>
          <ErrorBoundary scope="novel-rehearsal">
            <React.Suspense fallback={<div role="status">正在加载本地试演…</div>}>
              <LocalRehearsal excerpt={excerpt}/>
            </React.Suspense>
          </ErrorBoundary>
          <textarea aria-label="本片试演稿" rows={7} value={excerpt} onChange={e=>rehearse(e.target.value)}/>
          <button type="button" disabled={!excerpt.trim()} onClick={()=>downloadText('试演剧本.txt',excerpt)}>导出试演稿</button>
          <button type="button" onClick={()=>rehearse(undefined)}>收起</button></>}
        <strong>入库前审阅 · 全书 {draft.entries.length} 条</strong>
        <p className="muted">宪章常驻，起始和条件按词触发。幕后随角色卡保存，不进入世界书或公开描述，也可单独下载。分享角色卡时，接收者可以查看暗线。</p>
        <div className="console-bar" role="group" aria-label="审阅范围">
          {(['本片', ...scopes] as const).map(scope => <button type="button" key={scope}
            aria-pressed={filter === scope} style={{fontWeight:filter === scope ? 700 : 400}}
            onClick={() => { setFilter(scope); setPage(0); }}>
            {scope} · {draft.entries.filter(r => scope === '本片' ? r.source === tab : r.scope === scope).length}
          </button>)}
        </div>
        <div className="console-bar">
          <span>{filter} · {matches.length ? `第 ${activePage + 1} / ${pages} 页` : '暂无条目'}</span>
          {pages > 1 && <>
            <button disabled={!activePage} onClick={()=>setPage(activePage-1)}>上一页</button>
            <button disabled={activePage+1 >= pages} onClick={()=>setPage(activePage+1)}>下一页</button>
          </>}
        </div>
        {matches.slice(activePage * pageSize, (activePage + 1) * pageSize).map(r=><div className="novel-entry" key={r.uid}>
          <div className="console-bar">
            <span>条目 #{r.uid}</span>
            <input aria-label="条目标题" value={r.label} maxLength={50} onChange={e=>change(r,{label:e.target.value})}/>
            <select aria-label="资料范围" value={r.scope} onChange={e=>change(r,{scope:e.target.value as NovelEntry['scope']})}>
              {scopes.map(scope => <option key={scope} disabled={scope === '起始' && r.source > 0}>{scope}</option>)}
            </select>
          </div>
          <details>
            <summary>第 {r.source+1} 片 · {r.chapter || '正文'} · 原文「{r.evidence}」</summary>
            <div className="novel-excerpt">{slices[r.source]?.text}</div>
          </details>
          <label>触发词（逗号分隔）<input value={r.keys.join('，')} onChange={e=>change(r,{keys:e.target.value.split(/[,，]/)})}/></label>
          <textarea rows={3} aria-label="条目内容" value={r.content} maxLength={NOVEL_ENTRY_LIMIT} placeholder={'单行，最多 '+NOVEL_ENTRY_LIMIT+' 字'} onChange={e=>change(r,{content:e.target.value})}/>
          <small>{r.content.length} / {NOVEL_ENTRY_LIMIT} 字 · 单行</small>
          {(r.scope === '条件' || r.scope === '幕后') && <>
            <label>前提（{r.scope === '条件' ? '必填' : '可选'}）<input required={r.scope === '条件'} placeholder="例如，尚未检票" maxLength={160} value={r.precondition ?? ''}
              onChange={e=>change(r,{precondition:e.target.value || undefined})}/></label>
            <label>场景标签（{r.scope === '条件' ? '必填，至少 1 个' : '可选'}，逗号分隔，最多 6 个，每个 24 字）<input required={r.scope === '条件'} placeholder="候车厅，售票窗" value={r.sceneTags?.join('，') ?? ''}
              onChange={e=>change(r,{sceneTags:e.target.value ? e.target.value.split(/[,，]/) : undefined})}/></label>
          </>}
        </div>)}
      </fieldset>
      {incomplete && <p role="alert" className="error">
        第 {incomplete.source + 1} 片的条件条目 #{incomplete.uid} 需填写前提和至少一个场景标签，不能留空。
        <button type="button" disabled={busy} onClick={() => {
          setTab(incomplete.source); setFilter('本片'); setPage(0);
        }}>定位原片</button>
        <button type="button" disabled={busy} onClick={()=>change(incomplete,{scope:'普通',precondition:undefined,sceneTags:undefined})}>转为普通词条</button>
      </p>}
      <fieldset className="console-bar" disabled={!!incomplete}>
        <button disabled={busy} onClick={()=>preview ? setPreview('') : output('preview')}>{preview ? '收起暗线清单' : '预览暗线清单'}</button>
        <button disabled={busy} onClick={()=>output('backstage')}>下载暗线清单</button>
        <button disabled={busy} onClick={()=>output('card')}>下载角色卡</button>
        <button disabled={busy} onClick={()=>output('book')}>下载世界书</button>
        <button disabled={busy} onClick={()=>output('import')}>使用本次生成的卡与书</button>
      </fieldset>
      {preview && <pre className="novel-excerpt" aria-label="暗线清单预览">{preview}</pre>}
    </>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </details>;
}

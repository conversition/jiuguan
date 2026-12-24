import React, { useState } from 'react';
import { WorldbookWorkbench } from './components/WorldbookWorkbench.tsx';
import { authFetch } from './authClient.ts';
import { RegexLibraryPanel } from './RegexLibraryPanel.tsx';
import {
  ABSENT_REVISION,
  RevisionApiError,
  conflictDetails,
  responseJson,
  revisionHeaders,
} from './revisionApi.ts';

interface AssetInfo { id: string; assetId: string; name: string; source: 'user' | 'asset'; revision: string }
const stableAssetRef = (asset: AssetInfo): string => asset.assetId || asset.id;
interface PresetBlock { index: number; role: string; name: string; enabled: boolean; content: string; contentLen: number }
const api = async <T,>(path: string, opts?: RequestInit): Promise<T> => {
  const headers = new Headers(opts?.headers);
  if (opts?.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await authFetch(path, { ...opts, headers });
  return responseJson<T>(res);
};

/** 资产编辑器（启动流程审查 P2 非只读：写 data/{presets,worldbooks} 用户层，源资产只读） */
export function EditorPanel() {
  const [sub, setSub] = useState<'preset' | 'worldbook' | 'regex' | 'card'>('preset');
  const [worldbookPending, setWorldbookPending] = useState(false);
  return (
    <div className="console">
      <h2>资产编辑器 <small>（写 data/ 用户层，优先于源资产；源文件只读）</small></h2>
      <div className="console-bar">
        <button className={sub === 'preset' ? 'tab-active' : ''} onClick={() => setSub('preset')}>预设</button>
        <button className={sub === 'card' ? 'tab-active' : ''} onClick={() => setSub('card')}>角色卡</button>
        <button className={sub === 'worldbook' ? 'tab-active' : ''} onClick={() => setSub('worldbook')}>世界书</button>
        <button className={sub === 'regex' ? 'tab-active' : ''} onClick={() => setSub('regex')}>正则库</button>
      </div>
      {sub === 'card' && <CardEditor />}
      {sub === 'preset' && <PresetEditor />}
      {(sub === 'worldbook' || worldbookPending) && <div hidden={sub !== 'worldbook'}>
        <WorldbookWorkbench onPendingChange={setWorldbookPending} />
      </div>}
      {sub === 'regex' && <RegexLibraryPanel />}
    </div>
  );
}

function SourceBadge({ source }: { source: 'user' | 'asset' }) {
  return <span className={`tag ${source === 'user' ? 'tag-locked' : ''}`}>{source === 'user' ? '用户' : '源'}</span>;
}

// ── 预设编辑器 ──
function PresetEditor() {
  const [list, setList] = useState<AssetInfo[] | null>(null);
  const [file, setFile] = useState('');
  const [name, setName] = useState('');
  const [blocks, setBlocks] = useState<PresetBlock[] | null>(null);
  const [saveAs, setSaveAs] = useState('');
  const [revision, setRevision] = useState('');
  const [conflictDraft, setConflictDraft] = useState<{ file: string; name: string; blocks: PresetBlock[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const load = async () => {
    setError('');
    try { setList((await api<{ presets: AssetInfo[] }>('/api/presets')).presets); } catch (e) { setError((e as Error).message); }
  };
  React.useEffect(() => { load(); }, []);

  const open = async (f: string) => {
    setBusy(true); setError(''); setMsg('');
    try {
      const d = await api<{ assetId: string; name: string; prompts: PresetBlock[]; source: 'user' | 'asset'; revision: string }>(`/api/preset/${encodeURIComponent(f)}`);
      setFile(f);
      setName(d.name || f.replace(/\.json$/, ''));
      setBlocks(d.prompts.map((p, i) => ({ ...p, index: i })));
      setRevision(d.revision);
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const patch = (index: number, part: Partial<PresetBlock>) => {
    setBlocks((prev) => (prev ?? []).map((b) => (b.index === index ? { ...b, ...part } : b)));
  };
  const addBlock = () => {
    setBlocks((prev) => [...(prev ?? []), { index: (prev ?? []).length, role: 'user', name: `新块${(prev ?? []).length + 1}`, enabled: true, content: '', contentLen: 0 }]);
  };
  const removeBlock = (index: number) => {
    setBlocks((prev) => (prev ?? []).filter((b) => b.index !== index).map((b, i) => ({ ...b, index: i })));
  };
  const moveBlock = (index: number, dir: -1 | 1) => {
    setBlocks((prev) => {
      const arr = [...(prev ?? [])];
      const i = arr.findIndex((b) => b.index === index);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= arr.length) return prev ?? [];
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return arr.map((b, k) => ({ ...b, index: k }));
    });
  };

  const save = async (target?: string) => {
    if (!file || !blocks) return;
    setBusy(true); setError(''); setMsg('');
    try {
      const targetFile = target ?? file;
      const targetRevision = target
        ? list?.find((item) => item.id === targetFile)?.revision ?? ABSENT_REVISION
        : revision;
      const d = await api<{ assetId: string; file: string; revision: string }>('/api/preset/save', {
        method: 'POST',
        headers: revisionHeaders(targetRevision),
        body: JSON.stringify({
          ...(target ? { file: targetFile } : { assetId: targetFile }),
          name: target ? (target.replace(/\.json$/, '') ?? name) : name,
          prompts: blocks.map(({ index: _i, contentLen: _l, ...b }) => b),
        }),
      });
      setMsg(`已保存 ${d.file}（用户层）`);
      setFile(d.assetId);
      setRevision(d.revision);
      setConflictDraft(null);
      setSaveAs('');
      await load();
    } catch (e) {
      if (conflictDetails(e)) {
        setConflictDraft({ file: target ?? file, name, blocks: blocks.map((block) => ({ ...block })) });
        setError('另一端已修改该预设。本地草稿已保留；请重新加载服务端版本，比较后可恢复草稿再保存。');
      } else setError((e as Error).message);
    }
    setBusy(false);
  };

  const restore = async () => {
    if (!file) return;
    setBusy(true); setError(''); setMsg('');
    try {
      await api('/api/preset/delete', { method: 'POST', headers: revisionHeaders(revision), body: JSON.stringify({ assetId: file }) });
      setMsg('已删除用户副本（恢复源资产）');
      await open(file);
      await load();
    } catch (e) {
      if (e instanceof RevisionApiError && e.status === 409) {
        setConflictDraft({ file, name, blocks: (blocks ?? []).map((block) => ({ ...block })) });
        setError('另一端已修改该预设，未执行恢复。本地草稿已保留。');
      } else setError((e as Error).message);
    }
    setBusy(false);
  };

  const totalChars = blocks?.reduce((a, b) => a + (b.content ?? '').length, 0) ?? 0;
  const enabledCount = blocks?.filter((b) => b.enabled).length ?? 0;

  return (
    <>
      <section className="console-section">
        <h3>预设列表</h3>
        <div className="console-bar">
          <button onClick={load} disabled={busy}>刷新</button>
        </div>
        {list && (
          <ul className="console-hits">
            {list.map((p) => (
              <li key={stableAssetRef(p)} className="hit">
                <SourceBadge source={p.source} />{' '}
                <button className="link-btn" onClick={() => open(stableAssetRef(p))}>{p.name}</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {blocks && (
        <section className="console-section">
          <h3>编辑：{name} <SourceBadge source={list?.find((l) => stableAssetRef(l) === file)?.source ?? 'asset'} />
            <span className="console-meta"> · {blocks.length} 块 · 启用 {enabledCount} · {totalChars} 字符</span>
          </h3>
          <div className="console-bar">
            <button onClick={() => save()} disabled={busy}>保存</button>
            <input value={saveAs} onChange={(e) => setSaveAs(e.target.value)} placeholder="另存为文件名（如 我的预设.json）" className="console-filter" />
            <button onClick={() => saveAs && save(saveAs)} disabled={busy || !saveAs.trim()}>另存为</button>
            <button onClick={addBlock} disabled={busy}>＋ 块</button>
            <button onClick={restore} disabled={busy}>恢复源文件</button>
          </div>
          {conflictDraft && (
            <div className="console-bar" role="alert">
              <span className="error">检测到版本冲突，本地草稿未丢失。</span>
              <button onClick={() => open(conflictDraft.file)} disabled={busy}>重新加载服务端版本</button>
              <button onClick={() => {
                setFile(conflictDraft.file);
                setName(conflictDraft.name);
                setBlocks(conflictDraft.blocks.map((block) => ({ ...block })));
              }} disabled={busy}>恢复本地草稿</button>
            </div>
          )}
          {msg && <p className="ok">{msg}</p>}
          {blocks.map((b) => (
            <div key={b.index} className="edit-card">
              <div className="edit-card-head">
                <label className="edit-check">
                  <input type="checkbox" checked={b.enabled} onChange={(e) => patch(b.index, { enabled: e.target.checked })} /> 启用
                </label>
                <select value={b.role} onChange={(e) => patch(b.index, { role: e.target.value })}>
                  <option value="user">user</option>
                  <option value="system">system</option>
                  <option value="assistant">assistant</option>
                </select>
                <input value={b.name} onChange={(e) => patch(b.index, { name: e.target.value })} placeholder="块名" className="console-filter" style={{ maxWidth: 220 }} />
                <span className="muted">{b.content.length} 字</span>
                <span className="edit-ops">
                  <button onClick={() => moveBlock(b.index, -1)} disabled={b.index === 0}>↑</button>
                  <button onClick={() => moveBlock(b.index, 1)} disabled={b.index === (blocks.length - 1)}>↓</button>
                  <button onClick={() => removeBlock(b.index)}>✕</button>
                </span>
              </div>
              <textarea
                className="console-textarea"
                value={b.content}
                onChange={(e) => patch(b.index, { content: e.target.value })}
                rows={4}
              />
            </div>
          ))}
          <div className="console-bar">
            <button onClick={() => save()} disabled={busy}>保存</button>
          </div>
        </section>
      )}
      {error && <p className="error">{error}</p>}
    </>
  );
}

const cardFields={name:'名字',description:'角色描述',personality:'性格',scenario:'场景',first_mes:'开场白',mes_example:'示例对话'};
const mediaFields={visualTraits:'固定外貌提示词 · English',voiceId:'声音 ID',rvcModelId:'RVC 模型 ID'};
type CardEdit=Record<keyof typeof cardFields,string>&{file:string;revision:string;tags:string[];
  extensions:{jiuguanMedia?:Record<string,string>}};
const blankCard:CardEdit={name:'',file:'',revision:ABSENT_REVISION,description:'',personality:'',scenario:'',first_mes:'',mes_example:'',tags:[],extensions:{}};
function CardEditor(){
  const [cards,setCards]=useState<AssetInfo[]>([]);
  const [card,setCard]=useState(blankCard);
  const [backup,setBackup]=useState<CardEdit>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const media=card.extensions.jiuguanMedia??{};
  const fresh=card.revision===ABSENT_REVISION;
  const patch=(p:Partial<CardEdit>)=>{setCard({...card,...p});setMessage('');};
  const bind=(key:string,value:string)=>patch({extensions:{...card.extensions,jiuguanMedia:{...media,[key]:value}}});
  async function load(){
    try{setCards((await api<{cards:AssetInfo[]}>('/api/cards')).cards);}
    catch(e){setMessage((e as Error).message);}
  }
  React.useEffect(()=>{void load();},[]);
  async function open(file:string){
    setBusy(true);setMessage('');
    try{setCard(file?await api<CardEdit>('/api/card/'+encodeURIComponent(file)):blankCard);}
    catch(e){setMessage((e as Error).message);}finally{setBusy(false);}
  }
  async function save(){
    setBusy(true);
    const file=fresh?(card.file.trim()||card.name.trim()).replace(/\.json$/i,'')+'.json':card.file;
    try{
      const saved=await api<{revision:string;file:string}>('/api/card/save',{method:'POST',headers:revisionHeaders(card.revision),
        body:JSON.stringify({...card,file,tags:card.tags.map(x=>x.trim()).filter(Boolean),
          extensions:{jiuguanMedia:{languageMode:'ja-to-zh',...media}}})});
      setCard({...card,file:saved.file,revision:saved.revision});setMessage('已保存到用户角色卡库');setBackup(undefined);await load();
    }catch(e){
      if(conflictDetails(e)){setBackup({...card,file});setMessage('文件已有新版本。草稿已保留，请重新读取后比较。');}
      else setMessage((e as Error).message);
    }finally{setBusy(false);}
  }
  return <section className="console-section">
    <div className="console-bar">
      <select aria-label="选择角色卡" disabled={busy} value={fresh?'':card.file} onChange={e=>open(e.target.value)}>
        <option value="">新建角色卡</option>{cards.map(c=><option key={c.id} value={c.id}>{c.name} · {c.id}</option>)}
      </select>
      <button disabled={busy} onClick={()=>open('')}>＋ 新建角色卡</button>
    </div>
    <fieldset disabled={busy}>
      {fresh&&<label className="workshop-field">文件名<input placeholder="默认使用名字.json" value={card.file} onChange={e=>patch({file:e.target.value})}/></label>}
      {Object.entries(cardFields).map(([key,label])=><label key={key} className="workshop-field">{label}
        {key==='name'?<input value={card.name} onChange={e=>patch({name:e.target.value})}/>:
          <textarea rows={3} value={card[key as keyof typeof cardFields]} onChange={e=>patch({[key]:e.target.value})}/>}</label>)}
      <label className="workshop-field">标签（逗号分隔）<input value={card.tags.join('，')} onChange={e=>patch({tags:e.target.value.split(/[,，]/)})}/></label>
      <h3>外貌与声音</h3>
      {Object.entries(mediaFields).map(([key,label])=><label className="workshop-field" key={key}>{label}
        <input value={media[key]??''} onChange={e=>bind(key,e.target.value)}/></label>)}
      <label className="workshop-field">参考语言<select value={media.languageMode??'ja-to-zh'} onChange={e=>bind('languageMode',e.target.value)}>
        <option value="ja-to-zh">日语参考 → 中文</option><option value="zh-to-zh">中文参考 → 中文</option></select></label>
      <div className="console-bar"><button disabled={!card.name.trim()} onClick={save}>保存角色卡</button>
        {backup&&<><button onClick={()=>open(backup.file)}>读取最新版本</button>
          {card.file===backup.file&&!fresh&&<button onClick={()=>patch({...backup,revision:card.revision,extensions:{...card.extensions,jiuguanMedia:{
            ...card.extensions.jiuguanMedia,...Object.fromEntries([...Object.keys(mediaFields),'languageMode']
              .filter(k=>backup.extensions.jiuguanMedia?.[k]!==undefined).map(k=>[k,backup.extensions.jiuguanMedia![k]!]))}}})}>恢复本地草稿</button>}</>}
        <span role="status">{message}</span></div>
    </fieldset>
  </section>;
}

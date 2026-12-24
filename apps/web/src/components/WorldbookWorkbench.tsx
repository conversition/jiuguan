import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { authFetch } from '../authClient.ts';
import { responseJson, revisionHeaders, RevisionApiError } from '../revisionApi.ts';
import './worldbook-workbench.css';

type Role = 'story-sovereign' | 'seasoning';
type Book = { book: string; name: string; bookRole: Role; source: string };
type Raw = Record<string, unknown>;
type Entry = {
  uid: string; name: string; content: string; key: string[]; secondary_keys: string[];
  enabled: boolean; constant: boolean; selective: boolean; selectiveLogic: number;
  use_regex: boolean; case_sensitive: boolean; match_whole_words: boolean;
  probability: number; useProbability: boolean; position: string | number; depth: number; order: number;
  sceneTags: string[]; precondition: string; poolRole: Role | null;
};
type Snapshot = { book: string; books: Book[]; revision: string; entries: Entry[]; createdUids?: string[] };
type Hit = { uid: string; book: string; matchType: string };
type Scan = { activated: Hit[]; stats?: { tokens: number } };
const matches: Record<string, string> = { constant: '常驻', keyword: '关键词', regex: '正则', semantic: '语义' };
const logic = ['AND_ANY', 'NOT_ALL', 'NOT_ANY', 'AND_ALL'];
const positions: Record<string, string> = { 0: '角色前', 1: '角色后', 2: '作者注前', 3: '作者注后', 4: '@深度',
  5: '示例前', 6: '示例后', before_char: '角色前', after_char: '角色后', at_depth: '@深度' };
const pageSize = 50;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(v => typeof v === 'string')
  : typeof value === 'string' && value ? [value] : [];
const roleName = (role: Role) => role === 'story-sovereign' ? '主权' : '调味';

async function request<T>(url: string, body?: unknown, revision?: string) {
  return responseJson<T>(await authFetch(url, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: revision ? revisionHeaders(revision) : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

// Standalone books can use either ST spelling and store some switches in extensions.
function project(raw: Raw, index: number): Entry {
  const ext = (raw.extensions ?? {}) as Raw;
  const mode = raw.selectiveLogic ?? ext.selectiveLogic;
  return {
    uid: String(raw.uid ?? raw.id ?? '') || 'idx-' + index, name: String(raw.name ?? raw.comment ?? ''),
    key: strings(raw.key ?? raw.keys), secondary_keys: strings(raw.secondary_keys ?? raw.keysecondary),
    content: String(raw.content ?? ''), enabled: raw.enabled !== false && raw.disable !== true && raw.active !== false,
    constant: !!raw.constant, selective: !!raw.selective,
    selectiveLogic: /^[0-3]$/.test(String(mode)) ? Number(mode) : Math.max(0, logic.indexOf(String(mode))),
    use_regex: !!raw.use_regex, case_sensitive: !!(raw.case_sensitive ?? raw.caseSensitive ?? ext.case_sensitive ?? ext.caseSensitive),
    match_whole_words: !!(raw.match_whole_words ?? raw.matchWholeWords ?? ext.match_whole_words ?? ext.matchWholeWords),
    probability: Number(ext.probability ?? raw.probability ?? 100), useProbability: !!(ext.useProbability ?? raw.useProbability),
    position: (raw.position ?? ext.position ?? 0) as string | number, depth: Number(raw.depth ?? ext.depth ?? 0),
    order: Number(raw.order ?? raw.insertion_order ?? 100), sceneTags: strings(ext.jiuguanSceneTags ?? raw.sceneTags),
    precondition: String(ext.jiuguanPrecondition ?? raw.precondition ?? ''),
    poolRole: (ext.jiuguanRole ?? raw.poolRole ?? null) as Role | null,
  };
}

function serialize(entry: Entry, original?: Raw) {
  const row: Raw = { ...original, uid: entry.uid };
  const ext: Raw = { ...original?.extensions as Raw };
  const before = project(original ?? {}, 0);
  const aliases: Partial<Record<keyof Entry, string[]>> = {
    name: ['comment', 'name'], key: ['key', 'keys'], secondary_keys: ['secondary_keys', 'keysecondary'],
    enabled: ['enabled', 'disable', 'active'], case_sensitive: ['case_sensitive', 'caseSensitive'],
    match_whole_words: ['match_whole_words', 'matchWholeWords'], order: ['order', 'insertion_order'],
  };
  const custom = { sceneTags: 'jiuguanSceneTags', precondition: 'jiuguanPrecondition', poolRole: 'jiuguanRole' };
  for (const field of Object.keys(before) as (keyof Entry)[]) {
    const value = entry[field];
    if (field === 'uid' || (original && JSON.stringify(before[field]) === JSON.stringify(value))) continue;
    if (field === 'sceneTags' || field === 'precondition' || field === 'poolRole') {
      if (value === null) delete ext[custom[field]];
      else ext[custom[field]] = value;
      if (Object.hasOwn(row, field)) row[field] = value;
      continue;
    }
    if (field === 'key' && JSON.stringify(row.triggers) === JSON.stringify(before.key)) row.triggers = value;
    const keys = aliases[field] ?? [field];
    const nested = ['depth','position','selectiveLogic','case_sensitive','match_whole_words','probability','useProbability'].includes(field);
    let found = false;
    for (const owner of nested ? [row, ext] : [row]) for (const key of keys) {
      if (!Object.hasOwn(owner, key)) continue;
      found = true;
      owner[key] = key === 'disable' ? !value : field === 'selectiveLogic' && logic.includes(String(owner[key]))
        ? logic[entry.selectiveLogic] : value;
    }
    if (!found) row[keys[0]] = value;
  }
  if (Object.keys(ext).length || original?.extensions) row.extensions = ext;
  return row;
}

function count(content: string) {
  const cjk = content.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  return `${content.length} 字 · ≈${Math.ceil(cjk * 1.5 + (content.length - cjk) * .4)} Token`;
}

function Chips({ label, values, change }: { label: string; values: string[]; change: (values: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const commit = (text: string) => {
    const next = [...new Set([...values, ...text.split(/[,，\n\r\t]+/).map(s => s.trim()).filter(Boolean)])];
    if (next.length > values.length) change(next);
    setDraft('');
  };
  return <div className="wb-chips">
    {values.map((word, i) => <button type="button" key={i} aria-label={'移除 ' + word}
      onClick={() => change(values.filter((_, index) => index !== i))}>{word} ×</button>)}
    <input aria-label={label} value={draft} placeholder={label + ' · 回车或逗号添加'}
      onChange={e => { const v = e.target.value; if (/[,，]/.test(v) && !(e.nativeEvent as InputEvent).isComposing) commit(v); else setDraft(v); }}
      onCompositionEnd={e => { if (/[,，]/.test(e.currentTarget.value)) commit(e.currentTarget.value); }}
      onBlur={e => commit(e.target.value)}
      onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === 'Enter') { e.preventDefault(); commit(draft); } }}
      onPaste={e => { e.preventDefault(); const input = e.currentTarget;
        commit(draft.slice(0, input.selectionStart ?? 0) + e.clipboardData.getData('text') + draft.slice(input.selectionEnd ?? draft.length)); }} />
  </div>;
}

type Patch = (part: Partial<Entry>) => void;
function Fields({ row, patch }: { row: Entry; patch: Patch }) {
  const toggle = (key: keyof Entry, label: string) => <label><input type="checkbox" checked={!!row[key]}
    onChange={e => patch({ [key]: e.target.checked })} />{label}</label>;
  const number = (key: 'probability' | 'order' | 'depth', label: string) => <label>{label}
    <input type="number" min={key === 'order' ? undefined : 0} max={key === 'probability' ? 100 : undefined}
      value={row[key]} onChange={e => {
        const n = Number(e.target.value);
        patch({ [key]: key === 'probability' ? Math.min(100, Math.max(0, n)) : key === 'depth' ? Math.max(0, n) : n });
      }} /></label>;
  return <div className="wb-fields">
    <div className="wb-line"><input className="wb-grow" aria-label="标题" placeholder="条目标题" value={row.name}
      onChange={e => patch({ name: e.target.value })} />{toggle('enabled', '启用')}{toggle('constant', '常驻')}</div>
    <Chips label="主触发词" values={row.key} change={key => patch({ key })} />
    <div className="wb-line">{toggle('selective', '次级逻辑')}
      <select aria-label="次级逻辑模式" value={row.selectiveLogic} onChange={e => patch({ selectiveLogic: Number(e.target.value) })}>
        {logic.map((name, i) => <option value={i} key={name}>{name}</option>)}</select>
      <Chips label="次级逻辑词" values={row.secondary_keys} change={secondary_keys => patch({ secondary_keys })} /></div>
    <div className="wb-line">{toggle('use_regex', '正则')}{toggle('case_sensitive', '区分大小写')}
      {toggle('match_whole_words', '整词匹配')}{toggle('useProbability', '使用概率')}{number('probability', '概率 %')}</div>
    <div className="wb-line"><label>位置<select value={row.position}
      onChange={e => patch({ position: Number(e.target.value) })}>
      {!/^[0-6]$/.test(String(row.position)) && <option value={row.position}>{positions[row.position] ?? row.position}</option>}
      {Array.from({ length: 7 }, (_, i) => <option key={i} value={i}>{positions[i]}</option>)}</select></label>
      {number('depth', '深度')}{number('order', '优先级')}</div>
    <details><summary>L1 条件机关 · {row.sceneTags.length} 个场景标签{row.precondition && ' · 已设前置条件'}</summary>
      <Chips label="场景标签" values={row.sceneTags} change={sceneTags => patch({ sceneTags })} />
      <div className="wb-line"><input className="wb-grow" aria-label="前置条件" placeholder="触发前置条件" value={row.precondition}
        onChange={e => patch({ precondition: e.target.value })} />
        <label>条目归属<select value={row.poolRole ?? ''} onChange={e => patch({ poolRole: e.target.value as Role || null })}>
          <option value="">跟随书源</option><option value="story-sovereign">主权</option><option value="seasoning">调味</option>
        </select></label></div></details>
    <textarea aria-label="条目正文" placeholder="条目正文" rows={7} value={row.content} onChange={e => patch({ content: e.target.value })} />
    <small>{count(row.content)}</small>
  </div>;
}

type DigestEntry = { entryId: number; comment: string; status: string; mode: string };
type Digest = { pinned_raw: DigestEntry[]; latestUsage: DigestEntry[]; latestRound: number };
type Lore = { id: number; book: string; comment: string; preview: string };
type Action = DigestEntry & { pinned: boolean };
function digestActions(status?: Digest) {
  const actions = new Map<number, Action>();
  for (const item of status?.latestUsage ?? []) if (item.mode === 'digest') actions.set(item.entryId, { ...item, pinned: false });
  for (const item of status?.pinned_raw ?? []) actions.set(item.entryId, { ...item, pinned: true });
  return actions;
}

// Database IDs are unrelated to ST UIDs. Only attach unambiguous preview matches to a row.
function linkActions(book: Book | undefined, entries: Entry[], lore: Lore[], actions: Map<number, Action>) {
  const result = new Map<string, Action>();
  if (!book || !actions.size) return result;
  const signature = (title: string, preview: string) => JSON.stringify([title, preview]);
  const index = new Map<string, string | null>();
  for (const row of entries) {
    const key = signature(row.name, row.content.replace(/\s+/g, ' ').slice(0, 60));
    index.set(key, index.has(key) ? null : row.uid);
  }
  const seen = new Set<string>();
  for (const item of lore) {
    if (item.book !== book.book && !(book.book === '__card__' &&
      (item.book === book.name || item.book.startsWith(book.name + '#')))) continue;
    const uid = index.get(signature(item.comment, item.preview));
    if (!uid) continue;
    const action = actions.get(item.id);
    if (seen.has(uid)) result.delete(uid);
    else if (action) result.set(uid, action);
    seen.add(uid);
  }
  return result;
}

type Asset = { id: string; assetId: string; source: string; defaultRole: Role; name: string };
type Props = { sessionId?: string; onPendingChange?: (pending: boolean) => void };
export function WorldbookWorkbench({ sessionId, onPendingChange }: Props) {
  const base = sessionId ? '/api/session/' + encodeURIComponent(sessionId) : '';
  const [books, setBooks] = useState<Book[]>([]);
  const [book, setBook] = useState('');
  const [rows, setRows] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState('');
  const [metadata, setMetadata] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search.trim().toLowerCase());
  const [filter, setFilter] = useState('全部');
  const [page, setPage] = useState(0);
  const [expanded, expand] = useState('');
  const [editingUid, setEditingUid] = useState('');
  const [deleting, setDeleting] = useState('');
  const [input, setInput] = useState('');
  const [scan, setScan] = useState<Scan>();
  const [digest, setDigest] = useState<Digest>();
  const [lore, setLore] = useState<Lore[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const raw = useRef(new Map<string, Raw>());
  const revision = useRef('');
  const current = useRef<Entry[]>([]);
  const saved = useRef(new Map<string, Entry>());
  const pending = useRef(new Set<string>());
  const renderKeys = useRef(new Map<string, string>());
  const sending = useRef<Promise<boolean> | null>(null);
  const paused = useRef(false);
  const selected = books.find(item => item.book === book);

  function resetView(uid = '') {
    setFilter('全部'); setSearch(''); setPage(0); expand(uid); setDeleting(''); setEditingUid('');
    if (list.current) list.current.scrollTop = 0;
  }

  async function open(target = '') {
    if (base && pending.current.size && !paused.current && !await flush()) return;
    if (sending.current || (pending.current.size && !window.confirm('放弃未同步的本地修改并重新读取？'))) return;
    const token = ++generation.current;
    window.clearTimeout(timer.current);
    setLoading(true); setError('');
    try {
      let data: Snapshot;
      const originals = new Map<string, Raw>();
      let extra = false;
      if (base) {
        data = await request<Snapshot>(base + '/worldbook-entries' + (target ? '?book=' + encodeURIComponent(target) : ''));
      } else {
        const { worldbooks } = await request<{ worldbooks: Asset[] }>('/api/worldbooks');
        const options = worldbooks.map(w => ({ book: w.assetId || w.id, name: w.name, source: w.source, bookRole: w.defaultRole }));
        if (generation.current !== token) return;
        setBooks(options);
        const id = options.find(w => w.book === target)?.book ?? options[0]?.book ?? '';
        data = { book: id, books: options, entries: [], revision: '' };
        if (id) {
          const file = await request<{ raw: string; revision: string }>('/api/worldbook/' + encodeURIComponent(id) + '/raw');
          const doc = JSON.parse(file.raw);
          const source = doc.entries ?? doc.originalData?.entries;
          if (!source || typeof source !== 'object') throw Error('无法识别世界书条目结构');
          extra = Object.keys(doc).some(k => k !== 'entries');
          data.revision = file.revision;
          data.entries = Object.values(source as Record<string, Raw>).map((item, i) => {
            const entry = project(item, i);
            if (entry.uid === '__proto__' || String(Number(entry.uid) || entry.uid) !== entry.uid)
              throw Error('保存接口无法原样保留 UID ' + entry.uid);
            originals.set(entry.uid, item);
            return entry;
          });
        }
      }
      if (generation.current !== token) return;
      const index = new Map(data.entries.map(row => [row.uid, row]));
      if (index.size !== data.entries.length) throw Error('条目 UID 重复，无法安全编辑');
      if (data.book && !data.revision) throw Error('缺少世界书版本号');
      renderKeys.current.clear();
      raw.current = originals; revision.current = data.revision; saved.current = index;
      current.current = data.entries; pending.current.clear(); paused.current = false;
      setMetadata(extra); setBook(data.book); setBooks(data.books); setRows(data.entries);
      setConflict(false); setDirty(false); resetView();
    } catch (e) {
      if (generation.current === token) setError((e as Error).message);
    } finally {
      if (generation.current === token) setLoading(false);
    }
  }

  useEffect(() => {
    void open();
    return () => { generation.current++; };
  }, [base]);
  useEffect(() => { onPendingChange?.(dirty || saving || busy); }, [dirty, saving, busy, onPendingChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!base || !book || saving || loading || busy) return;
    let live = true;
    setLore([]);
    void request<{ entries: Lore[] }>(base + '/lorebook-entries').then(r => { if (live) setLore(r.entries); }).catch(() => {});
    const refresh = () => request<Digest>(base + '/worldbook/digest-status').then(r => { if (live) setDigest(r); }).catch(() => {});
    void refresh();
    const interval = window.setInterval(() => { if (!document.hidden) void refresh(); }, 10000);
    return () => { live = false; window.clearInterval(interval); };
  }, [book, base, saving, loading, busy]);

  // One writer per book. Keep edits made during a request, including edits to provisional UIDs.
  async function submit() {
    setSaving(true); setError('');
    try {
      while (pending.current.size) {
        const snapshot = current.current;
        const sent = new Map(snapshot.map(row => [row.uid, row]));
        const changed: Entry[] = [], created: Entry[] = [], deletedUids: string[] = [];
        for (const uid of pending.current) {
          const row = sent.get(uid);
          if (row) (saved.current.has(uid) ? changed : created).push(row);
          else if (saved.current.has(uid)) deletedUids.push(uid);
        }
        if (!changed.length && !created.length && !deletedUids.length) { pending.current.clear(); break; }
        const result = base
          ? await request<Snapshot>(base + '/worldbook-update', { book, expectedRevision: revision.current,
            changed, created: created.map(({ uid, ...fields }) => fields), deletedUids }, revision.current)
          : await request<Snapshot>('/api/worldbook/save', { assetId: book,
            entries: snapshot.map(row => serialize(row, raw.current.get(row.uid))) }, revision.current);
        if (!result.revision || (base && created.length !== (result.createdUids?.length ?? 0)))
          throw Error('保存回执不完整，请重新读取');
        revision.current = result.revision;
        if (base) setBooks(result.books);
        else {
          setBooks(prev => prev.map(b => b.book === book ? { ...b, source: 'user' } : b));
        }
        const ids = new Map(created.map((row, i) => [row.uid, String(result.createdUids?.[i] ?? row.uid)]));
        ids.forEach((real, temporary) => renderKeys.current.set(real, temporary));
        const rename = (row: Entry) => ids.has(row.uid) ? { ...row, uid: ids.get(row.uid)! } : row;
        const latest = new Map(current.current.map(row => [row.uid, row]));
        pending.current = new Set([...pending.current].filter(uid => latest.get(uid) !== sent.get(uid)).map(uid => ids.get(uid) ?? uid));
        saved.current = new Map((result.entries ?? snapshot).map(row => [row.uid, row]));
        current.current = current.current.map(row => {
          const next = rename(row);
          return pending.current.has(next.uid) ? next : saved.current.get(next.uid) ?? next;
        });
        expand(uid => ids.get(uid) ?? uid);
        setEditingUid(uid => ids.get(uid) ?? uid);
        setDeleting(uid => ids.get(uid) ?? uid);
        setRows(current.current);
      }
      setDirty(false);
      return true;
    } catch (e) {
      paused.current = true;
      if (e instanceof RevisionApiError && e.status === 409 && !/等待|正在同步/.test(e.message)) setConflict(true);
      setError((e as Error).message + '。本地草稿已保留。');
      return false;
    } finally {
      setSaving(false);
    }
  }

  function flush(manual = false): Promise<boolean> {
    window.clearTimeout(timer.current);
    if (sending.current) return sending.current;
    if (!pending.current.size) return Promise.resolve(true);
    if (conflict || (paused.current && !manual)) return Promise.resolve(false);
    paused.current = false;
    sending.current = submit().finally(() => { sending.current = null; });
    return sending.current;
  }
  function edit(uid: string, next: Entry[]) {
    current.current = next; setRows(next); setScan(undefined);
    if (uid === expanded) setEditingUid(uid);
    pending.current.add(uid); setDirty(true);
    window.clearTimeout(timer.current);
    if (base && !paused.current) timer.current = window.setTimeout(() => void flush(), 500);
  }
  function add(source?: Entry) {
    const uid = 'new-' + crypto.getRandomValues(new Uint32Array(3)).join('-');
    const row = source ? { ...source, uid, name: source.name + ' 副本' } : project({ uid, name: '新条目' }, 0);
    if (source && raw.current.has(source.uid)) raw.current.set(uid, { ...raw.current.get(source.uid), id: uid });
    edit(uid, [row, ...current.current]); resetView(uid);
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    try { if (await flush()) { setError(''); await action(); } }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify({ book, revision: revision.current,
      entries: rows.map(row => base ? row : serialize(row, raw.current.get(row.uid))) }, null, 2)], { type: 'application/json' }));
    link.download = 'worldbook-draft.json'; link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  const actions = useMemo(() => digestActions(digest), [digest]);
  const linked = useMemo(() => linkActions(selected, dirty ? [] : rows, lore, actions), [selected, rows, lore, actions, dirty]);
  const hits = useMemo(() => new Map(scan?.activated.filter(hit => hit.book === book)
    .map(hit => [String(hit.uid), matches[hit.matchType] ?? hit.matchType])), [scan, book]);
  const filtered = useMemo(() => rows.filter(row => {
    // Keep focus when the user edits away the text or rule that matched the filter.
    if (row.uid === editingUid && row.uid === expanded) return true;
    if (query && ![row.name, row.uid, ...row.key, ...row.secondary_keys, ...row.sceneTags, row.content]
      .some(text => text.toLowerCase().includes(query))) return false;
    switch (filter) {
      case '常驻': return row.enabled && row.constant;
      case '关键词': return row.enabled && !row.constant;
      case 'L1 条件机关': return row.sceneTags.length || row.precondition;
      case '已启用': return row.enabled;
      case '已禁用': return !row.enabled;
      case '本轮命中': return hits.has(row.uid);
      default: return true;
    }
  }), [rows, query, filter, hits, editingUid, expanded]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const at = Math.min(page, pages - 1);
  useEffect(() => { if (list.current) list.current.scrollTop = 0; setDeleting(''); }, [at, filter, query]);
  const locked = loading || busy || saving;
  const pinButton = (action: Action) => <button type="button" disabled={locked || dirty || (action.pinned && action.status !== 'ready')}
    onClick={() => void run(async () => {
      setDigest(await request<Digest>(base + (action.pinned ? '/worldbook/unpin' : '/worldbook/dispute'),
        { entryIds: [action.entryId], ...(!action.pinned && { round: digest?.latestRound }) }));
    })}>{action.pinned ? action.status === 'ready' ? '切回精炼' : '原文已固定' : '退回原文'}</button>;
  const test = () => void run(async () => {
    setScan(await request<Scan>(base + '/lorebook-scan', { input }));
    setPage(0);
    if (list.current) list.current.scrollTop = 0;
  });
  return <div className="wb-work" aria-label="世界书条目工作台">
    <div className="wb-tabs" aria-label="世界书来源">
      {books.map(item => <div key={item.book} className={item.book === book ? 'wb-selected' : ''}>
        <button type="button" aria-pressed={item.book === book} disabled={loading || busy || item.source === 'missing'}
          onClick={() => { if (item.book !== book) void open(item.book); }}>
          {item.book === '__card__' ? '内嵌 · ' : ''}{item.name || item.book}
          {!base && <small>{item.source === 'user' ? '用户' : '源'}</small>}
          {item.source === 'missing' && '（缺失）'}</button>
        {base ? <button type="button" className="wb-role" title="点击切换本书的会话归属"
          disabled={locked || conflict || item.source === 'missing'} onClick={() => void run(async () => {
            const result = await request<{ books: Book[] }>(base + '/worldbook-role', { book: item.book,
              role: item.bookRole === 'seasoning' ? 'story-sovereign' : 'seasoning' });
            setBooks(result.books); setScan(undefined);
          })}>{roleName(item.bookRole)}</button> : <span className="wb-role">{roleName(item.bookRole)}</span>}
      </div>)}
    </div>
    <div className="wb-line">
      <input className="wb-grow" type="search" aria-label="搜索世界书条目" placeholder="搜索标题、关键词、正文、场景标签" value={search}
        onChange={e => { setSearch(e.target.value); setEditingUid(''); setPage(0); }} />
      <span className="wb-status" role="status">{loading ? '读取中…' : saving ? '保存中…' : conflict ? '版本冲突'
        : dirty ? '待保存' : book ? '已同步' : '未打开'}</span>
      <button type="button" onClick={() => { setScan(undefined); void open(book); }} disabled={locked}>{conflict ? '冲突：点击刷新' : '刷新'}</button>
      <button type="button" disabled={!dirty || conflict || locked} onClick={() => void flush(true)}>{base ? '立即保存' : '保存到用户层'}</button>
      <button type="button" className="wb-add" disabled={!book || loading || busy} onClick={() => add()}>＋ 新建条目</button>
    </div>
    {!base && book && <div className="wb-line">
      <span>{metadata ? '保存条目并保留书级元数据。' : '手动保存到用户副本'}</span>
      {selected?.source === 'user' && <button type="button" disabled={locked || dirty} onClick={() => {
        if (window.confirm('删除此用户副本？没有源文件的世界书将从列表移除。')) void run(async () => {
          await request('/api/worldbook/delete', { assetId: book }, revision.current);
          await open(book);
        });
      }}>恢复源文件</button>}
    </div>}
    {error && <div className="wb-line wb-error" role="alert">{error}
      {dirty && <button type="button" onClick={download}>下载本地草稿</button>}</div>}
    {base && book && <div className="wb-line">
      <input className="wb-grow" aria-label="试测文本" value={input} placeholder="输入一段对话，试测所有绑定书源"
        disabled={busy} onChange={e => { setInput(e.target.value); setScan(undefined); }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && input.trim() && !locked && !conflict) { e.preventDefault(); test(); } }} />
      <button type="button" disabled={!input.trim() || locked || conflict} onClick={test}>{busy ? '处理中…' : '试测触发'}</button>
      {scan && <span role="status">命中 {scan.activated.length} 条 · 本书 {hits.size}
        {scan.stats && ` · ≈${scan.stats.tokens} Token`}</span>}
      {!!actions.size && <details className="wb-digest"><summary>会话原文与精炼 · {actions.size}</summary>
        {[...actions.values()].map(action => <div className="wb-line" key={action.entryId}>
          #{action.entryId} {action.comment} {pinButton(action)}</div>)}</details>}
    </div>}
    {book && <div className="wb-line wb-filters">
      {['全部','常驻','关键词','L1 条件机关','已启用','已禁用', ...(base ? ['本轮命中'] : [])].map(value =>
        <button type="button" key={value} aria-pressed={filter === value}
          onClick={() => { setFilter(value); setEditingUid(''); setPage(0); }}>{value}</button>)}
      <span>{filtered.length} / {rows.length} 条</span>
      {pages > 1 && <div className="wb-line wb-page">
        <button type="button" disabled={!at} onClick={() => setPage(at - 1)}>上一页</button>
        <select aria-label="跳页" value={at} onChange={e => setPage(Number(e.target.value))}>
          {Array.from({ length: pages }, (_, i) => <option key={i} value={i}>{i + 1} / {pages}</option>)}</select>
        <button type="button" disabled={at === pages - 1} onClick={() => setPage(at + 1)}>下一页</button>
      </div>}
    </div>}
    <fieldset className="wb-list" disabled={loading || busy}
      onBlur={() => { if (base && !paused.current) void flush(); }}>
      <div ref={list} className="wb-scroll">
        {!loading && !filtered.length && <div className="wb-empty">{!book ? '暂无可编辑的世界书' : !rows.length ? '还没有条目，点击「新建条目」开始编辑。'
          : filter === '本轮命中' && !scan ? '请先输入文本试测触发。' : '没有符合条件的条目'}</div>}
        {filtered.slice(at * pageSize, (at + 1) * pageSize).map(row => {
          const { uid, enabled, constant } = row;
          const managed = book === '__card__' && /^mod_[0-9a-f-]{36}_\d+$/.test(uid);
          const patch: Patch = part => edit(uid, current.current.map(item => item.uid === uid ? { ...item, ...part } : item));
          const active = expanded === uid;
          const lamp = !enabled ? '禁用' : constant ? '常驻' : '按词';
          const position = positions[row.position] ?? row.position;
          const action = linked.get(uid);
          return <div className="wb-entry" data-hit={hits.has(uid)} data-open={active} key={renderKeys.current.get(uid) ?? uid}>
            <div className="wb-row">
              <button type="button" className="wb-lamp" disabled={managed} data-mode={lamp} title="常驻 → 按词 → 禁用"
                onClick={() => patch(!enabled ? { enabled: true, constant: true } : constant
                  ? { enabled: true, constant: false } : { enabled: false })}>{lamp}</button>
              <button type="button" className="wb-title" aria-expanded={active} onClick={() => { setEditingUid(''); expand(active ? '' : uid); }}>
                <span>{active ? '▾' : '▸'}</span><small title={uid}>#{uid}</small>
                <strong title={row.name}>{row.name || '未命名'}</strong>
                {hits.has(uid) && <b>{hits.get(uid)}</b>}
                <span className="wb-preview">{row.key.slice(0, 4).map((k, i) => <span key={i} title={k}>{k}</span>)}
                  {row.key.length > 4 && <small>+{row.key.length - 4}</small>}</span>
                <span className="wb-position">{position === '@深度' ? '@D' + row.depth : position} · ord {row.order}</span>
                <small className="wb-count">{count(row.content)}</small>
              </button>
              {action && pinButton(action)}
              {managed && <small>请在角色工坊修改</small>}
              <button type="button" onClick={() => add(row)}>复制</button>
              <button type="button" className="wb-remove" disabled={managed} aria-pressed={deleting === uid}
                onBlur={() => setDeleting('')} onClick={() => {
                  if (deleting !== uid) { setDeleting(uid); return; }
                  edit(uid, current.current.filter(item => item.uid !== uid)); setDeleting('');
                  if (active) expand('');
                }}>{deleting === uid ? '确认删除' : '删除'}</button>
            </div>
            {active && (managed ? <p>{row.content}</p> : <Fields row={row} patch={patch} />)}
          </div>;
        })}
      </div>
    </fieldset>
  </div>;
}

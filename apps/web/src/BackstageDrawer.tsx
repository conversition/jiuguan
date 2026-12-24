import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const sources = [
  ['card-backstage', '幕后暗线（主笔盲盒）'],
  ['card-conditional', '条件机关'],
  ['card-inferred', '卡面推断暗线'],
  ['dynamic-hook', '动态沉淀伏笔'],
  ['manual', '手动线索'],
] as const;
const statuses = ['hidden', 'teased', 'triggered', 'resolved'] as const;
type Status = typeof statuses[number];
const labels = { hidden: '潜伏中', teased: '已埋钩子', triggered: '已触发', resolved: '已揭晓' };
type Thread = {
  threadId: string;
  source: typeof sources[number][0];
  status: Status;
  label: string;
  secretSummary: string;
  precondition: string;
  sceneTags: string[];
  sourceChapter: string;
  sourceEvidence: string;
};
type Props = {
  counts?: { total: number; teased: number; triggered: number };
  sessionId: string;
  onThreadsChanged?: () => void;
  api: <T>(path: string, options?: RequestInit, timeout?: number) => Promise<T>;
};

export function BackstageDrawer({ counts, sessionId, api, onThreadsChanged }: Props) {
  const path = '/api/session/' + encodeURIComponent(sessionId) + '/backstage';
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const activeSession = useRef<string | null>(null);
  const pendingSave = useRef<AbortController | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [count, setCount] = useState<number>();
  const [filter, setFilter] = useState<Status | ''>('');
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [revision, setRevision] = useState(0);

  // App keys the drawer by session and run. Invalidate callbacks synchronously on unmount.
  useLayoutEffect(() => {
    activeSession.current = sessionId;
    return () => {
      activeSession.current = null;
      pendingSave.current?.abort();
      pendingSave.current = null;
    };
  }, [sessionId]);

  useLayoutEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && dialog.current?.open && activeSession.current === sessionId;
    setLoading(true);
    setError('');
    api<{ threads: Thread[] }>(path, { signal: controller.signal }, 15000).then(result => {
      if (!current()) return;
      setCount(result.threads.length);
      setThreads(result.threads);
    }).catch(err => {
      if (current()) setError(err.message || '读取暗线失败');
    }).finally(() => {
      if (current()) setLoading(false);
    });
    return () => controller.abort();
  }, [api, path, revision, open, sessionId]);

  async function save(body: object, id?: string) {
    if (!dialog.current?.open || activeSession.current !== sessionId || loading || pendingSave.current) return;
    const controller = new AbortController();
    pendingSave.current = controller;
    const current = () => pendingSave.current === controller && activeSession.current === sessionId;
    setSaving(true);
    setError('');
    setSaveError('');
    try {
      const { thread } = await api<{ thread: Thread }>(id ? path + '/' + encodeURIComponent(id) : path,
        { method: id ? 'PATCH' : 'POST', body: JSON.stringify(body), signal: controller.signal }, 15000);
      if (!current() || !dialog.current?.open) return;
      onThreadsChanged?.();
      if (id) {
        setThreads(rows => rows.map(row => row.threadId === id ? thread : row));
      } else {
        setThreads(rows => [...rows, thread]);
        setCount(n => (n ?? 0) + 1);
        setCreating(false);
        setFilter('');
      }
    } catch (err) {
      if (current()) setSaveError(err instanceof Error && err.message || '保存失败，请重试');
    } finally {
      if (current()) {
        pendingSave.current = null;
        setSaving(false);
      }
    }
  }

  return <>
    <button type="button" title="暗线档案" aria-haspopup="dialog" aria-expanded={!!open} disabled={saving}
      onClick={() => {
        setOpen(true);
        dialog.current?.showModal();
      }}>暗线档案{counts ? <small className="thread-count">{counts.total} · 活跃 {counts.teased + counts.triggered}</small>
        : count !== undefined && <small> ({count})</small>}{saveError && <small> 保存失败</small>}</button>
    {createPortal(<dialog ref={dialog} className="jg-backstage" aria-label="暗线档案"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { if (pendingSave.current) event.preventDefault(); }}
      onClick={event => {
        if (!pendingSave.current && event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left)
          event.currentTarget.close();
      }}
      onClose={event => {
        if (event.currentTarget.open || activeSession.current !== sessionId) return;
        setOpen(false); setLoading(false); setFilter(''); setCreating(false); setThreads([]);
      }}>
      <style>{drawerCss}</style>
      {open && <>
        <div className="bs-head">
          <div className="bs-row">
            <strong>暗线档案</strong>
            <button type="button" disabled={saving || loading} onClick={() => setRevision(n => n + 1)}>刷新</button>
            <button type="button" disabled={saving} onClick={() => dialog.current?.close()}>关闭</button>
          </div>
          <div className="bs-row">
            <select aria-label="按状态筛选" value={filter} onChange={e => setFilter(e.target.value as Status | '')}>
              <option value="">全部状态 ({threads.length})</option>
              {statuses.map(s => <option key={s} value={s}>{labels[s]} ({threads.filter(t => t.status === s).length})</option>)}
            </select>
            <button type="button" aria-expanded={creating} disabled={saving || loading || count === undefined}
              onClick={() => { setCreating(!creating); dialog.current?.querySelector('.bs-body')?.scrollTo(0, 0); }}>
              {creating ? '取消新建' : '＋ 新建暗线'}</button>
          </div>
          {error && <div role="alert">{error}</div>}
          {saving && <div role="status">正在保存暗线，请稍候…</div>}
          {saveError && <div role="alert">保存失败 · {saveError}
            <button type="button" onClick={() => setSaveError('')}>知道了</button>
          </div>}
        </div>
        <div className="bs-body">
          {creating && <form onSubmit={event => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const field = (name: string) => String(form.get(name) ?? '').trim();
            const sceneTags = field('tags').split(/[,，、]/).map(tag => tag.trim()).filter(Boolean);
            if (!field('label') || !field('secretSummary')) return setError('请填写标题和秘密内容');
            if (sceneTags.length > 16 || sceneTags.some(tag => tag.length > 40)) return setError('最多 16 个标签，每个不超过 40 字');
            void save({ label: field('label'), secretSummary: field('secretSummary'), sceneTags,
              ...(field('precondition') && { precondition: field('precondition') }) });
          }}>
            <label>标题<input name="label" required maxLength={120} autoFocus /></label>
            <label>秘密内容<textarea name="secretSummary" rows={3} required maxLength={2000} /></label>
            <label>触发条件（选填）<input name="precondition" maxLength={500} /></label>
            <label>场景标签（选填）<input name="tags" placeholder="用逗号分隔" /></label>
            <button disabled={saving || loading} type="submit">{saving ? '保存中…' : '保存为潜伏暗线'}</button>
          </form>}
          {loading ? <p role="status">正在读取暗线…</p> : <>
            {!error && <p>{!threads.length ? '本会话还没有暗线。' :
              filter && !threads.some(t => t.status === filter) ? '此状态下没有暗线。' : '展开条目会显示秘密和原著引文。'}</p>}
            {sources.map(([source, title]) => {
              const rows = threads.filter(t => t.source === source && (!filter || filter === t.status));
              if (!rows.length) return null;
              return <section key={source}>
                <h3>{title} · {rows.length}</h3>
                {rows.map(t => <details key={t.threadId}>
                  <summary><b data-status={t.status}>{labels[t.status]}</b>{t.label}</summary>
                  <div className="bs-detail">
                    <div>{t.secretSummary}</div>
                    {t.precondition && <p>触发条件 · {t.precondition}</p>}
                    {!!t.sceneTags.length && <p>场景 · {t.sceneTags.join('、')}</p>}
                    {(t.sourceChapter || t.sourceEvidence) && <blockquote>
                      <strong>{t.sourceChapter || '原著短引'}</strong>
                      {t.sourceEvidence && <div>「{t.sourceEvidence}」</div>}
                    </blockquote>}
                    <div className="bs-row" role="group" aria-label="切换状态">
                      {statuses.map(s => <button key={s} type="button" disabled={saving || s === t.status}
                        aria-pressed={s === t.status} onClick={() => void save({ status: s }, t.threadId)}>{labels[s]}</button>)}
                    </div>
                  </div>
                </details>)}
              </section>;
            })}
          </>}
        </div>
      </>}
    </dialog>, document.body)}
  </>;
}

const drawerCss = `
.jg-backstage {
  position:fixed; inset:0 0 0 auto; margin:0; box-sizing:border-box; width:min(460px,100vw);
  height:100dvh; max-width:100vw; max-height:100dvh; padding:0; border:0; border-inline-start:1px solid var(--border);
  background:var(--bg-elev); color:var(--ink-1); font-size:14px; line-height:1.6; overflow:hidden;
}
.jg-backstage[open] { display:flex; flex-direction:column }
.jg-backstage::backdrop { background:rgba(0,0,0,.5) }
.jg-backstage .bs-head { padding: max(16px,env(safe-area-inset-top)) 18px 14px; border-bottom:1px solid var(--border) }
.jg-backstage .bs-body { padding:0 18px max(24px,env(safe-area-inset-bottom)); overflow:auto; overscroll-behavior:contain; overflow-wrap:anywhere }
.jg-backstage .bs-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
.jg-backstage .bs-head strong { margin-right:auto; font-size:18px }
.jg-backstage .bs-row + .bs-row { margin-top:12px; justify-content:space-between }
.jg-backstage :is(button,select,input,textarea) { background:var(--bg-card); color:var(--ink-1); font:inherit;
  border:1px solid var(--border); border-radius:7px; padding:6px 10px; min-height:36px; box-sizing:border-box }
.jg-backstage :is(button,summary,select) { cursor:pointer }
.jg-backstage :is(button:enabled:hover,button[aria-pressed=true],summary:hover) { background:var(--bg-hover); color:var(--accent-ink) }
.jg-backstage button:disabled { cursor:default }
.jg-backstage :focus-visible { outline:2px solid var(--accent-ink) }
.jg-backstage form { display:grid; margin-top:16px; gap:10px }
.jg-backstage :is(input,textarea) { display:block; width:100%; margin-top:4px; font-size:16px }
.jg-backstage h3 { font-size:14px; margin:22px 0 8px; color:var(--accent-ink) }
.jg-backstage details { border-bottom:1px solid var(--border) }
.jg-backstage summary { padding:12px 0 }
.jg-backstage b { color:var(--ink-3); font-size:12px; margin-right:12px }
.jg-backstage b[data-status=teased] { color:var(--accent-ink) }
.jg-backstage b[data-status=triggered] { color:var(--warn) }
.jg-backstage b[data-status=resolved] { color:var(--ok) }
.jg-backstage .bs-detail { padding:4px 0 16px; white-space:pre-wrap }
.jg-backstage :is(p,blockquote) { color:var(--ink-2); margin:10px 0; font-size:13px }
.jg-backstage blockquote { padding:12px; background:var(--bg-card); border-radius:8px }
.jg-backstage .bs-detail button { flex:1; font-size:13px; padding-inline:4px; white-space:nowrap }
.jg-backstage [role=alert] { color:var(--danger); margin-top:8px }
@media(max-width:480px) { .jg-backstage :is(button,select) { min-height:42px } }
`;

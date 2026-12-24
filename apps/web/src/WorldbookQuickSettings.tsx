import React, { useEffect, useId, useRef, useState } from 'react';
import { isWorldbookTurnMode, type WorldbookTurnMode, type WorldbookTurnModeStatus } from '../../../packages/core/public/worldbook-turn-mode.ts';
import { AgentProviderRoutingEditor } from './AgentProviderRoutingControl.tsx';
import { authFetch } from './authClient.ts';
import { responseJson } from './revisionApi.ts';
import { WorldbookWorkbench } from './components/WorldbookWorkbench.tsx';

const LABELS = { refined: '前置精炼', full: '完整条目' } as const;

async function readMode(response: Response): Promise<WorldbookTurnModeStatus> {
  const result = await responseJson<WorldbookTurnModeStatus>(response);
  if (result.supported === false && result.mode === null) return result;
  if (result.supported === true && isWorldbookTurnMode(result.mode)) return result;
  throw new Error('世界书设置响应无效，请重新连接服务。');
}

export function WorldbookQuickSettings({ sessionId, open, onOpen, onClose, onProviderSettings, onModeSavingChange }: {
  sessionId: string; open: boolean; onOpen: () => void; onClose: () => void;
  onProviderSettings: () => void; onModeSavingChange: (saving: boolean) => void;
}) {
  const endpoint = `/api/session/${encodeURIComponent(sessionId)}/worldbook/mode`;
  const [status, setStatus] = useState<WorldbookTurnModeStatus | null>(null);
  const [routingOpen, setRoutingOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [routingSaving, setRoutingSaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [readRevision, setReadRevision] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    const controller = new AbortController();
    void authFetch(endpoint, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]), cache: 'no-store' }).then(readMode)
      .then(value => { if (!controller.signal.aborted) setStatus(value); })
      .catch(reason => { if (!controller.signal.aborted) setError((reason as Error).message); });
    return () => { controller.abort(); operation.current?.abort(); onModeSavingChange(false); };
  }, [endpoint, onModeSavingChange, readRevision]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!routingSaving && !area.current?.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !routingSaving) { onClose(); trigger.current?.focus(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open, onClose, routingSaving]);

  const choose = async (mode: WorldbookTurnMode) => {
    if (!status?.supported || mode === status.mode || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setSaving(true);
    onModeSavingChange(true);
    setError('');
    setNotice('');
    try {
      const value = await readMode(await authFetch(endpoint, { method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) }));
      if (controller.signal.aborted) return;
      setStatus(value);
      if (value.supported) setNotice(`已切换到${LABELS[value.mode]}，下一轮生效。`);
    } catch (reason) {
      if (!controller.signal.aborted) setError((reason as Error).message);
    } finally {
      if (!controller.signal.aborted) { setSaving(false); onModeSavingChange(false); }
      if (operation.current === controller) operation.current = null;
    }
  };

  const showEditor = editing || status?.supported === false;
  const mode = status?.mode;
  return <div className="worldbook-quick" ref={area}>
    <button className="worldbook-quick__orb chat-tool-trigger" type="button" ref={trigger} aria-label={`世界书设置${mode ? `，${LABELS[mode]}` : ''}`}
      aria-expanded={open} aria-controls={panelId} disabled={routingSaving} onClick={open ? onClose : onOpen}>
      <strong>世界书</strong><small>{mode === 'full' ? '完整' : mode === 'refined' ? '精炼' : '设置'}</small>
    </button>
    {(open || routingSaving || pending) && <section className={`worldbook-quick__panel chat-tool-panel${showEditor ? ' wb-wide' : ''}`} id={panelId} aria-label="世界书装配" hidden={!open}>
      <div className="worldbook-quick__heading"><h3>{showEditor ? '世界书条目' : '世界书装配'}</h3>
        {status?.supported !== false && <button type="button" className="worldbook-quick__close" disabled={saving || routingSaving}
          onClick={() => setEditing(!editing)}>{showEditor ? '装配设置' : '编辑条目'}</button>}
        <button type="button" disabled={routingSaving} className="worldbook-quick__close" aria-label="关闭世界书设置"
          onClick={() => { onClose(); trigger.current?.focus(); }}>×</button></div>
      {(showEditor || pending) && <div hidden={!showEditor}><WorldbookWorkbench sessionId={sessionId} onPendingChange={setPending} /></div>}
      {!showEditor && <>
      <div className="worldbook-quick__modes" role="group" aria-label="当前会话的世界书装配方式">
        {(Object.keys(LABELS) as WorldbookTurnMode[]).map(value => <button type="button" key={value}
          aria-pressed={mode === value} disabled={!status?.supported || saving || routingSaving} onClick={() => void choose(value)}>{LABELS[value]}</button>)}
      </div>
      <p>{mode === 'full' ? '完整装入本轮选中条目的可读正文，仍受输入预算与内容检查约束。'
        : '优先复用共享简档，新条目在正文发送前精炼。'}</p>
      {!status && !error && <p role="status">正在读取会话设置…</p>}
      {saving && <p role="status">正在保存…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="worldbook-quick__actions">
        {!status && error && <button type="button" onClick={() => { setError(''); setReadRevision(value => value + 1); }}>重新读取</button>}
        <button type="button" disabled={saving || routingSaving} aria-expanded={routingOpen}
          onClick={() => setRoutingOpen(value => !value)}>精炼 Provider</button>
        <button type="button" disabled={saving || routingSaving} onClick={onProviderSettings}>打开 Provider 页</button>
      </div>
      {routingOpen && <fieldset className="worldbook-quick__provider" disabled={saving} aria-label="全局世界书精炼 Provider">
        <AgentProviderRoutingEditor scope="worldbook-refinement" refreshKey="worldbook-quick" onSavingChange={active => {
          setRoutingSaving(active); onModeSavingChange(active);
        }} />
      </fieldset>}
      </>}
    </section>}
  </div>;
}

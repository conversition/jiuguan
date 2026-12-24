import React, { useEffect, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';

type Partition = 'nsf' | 'nsfw';
export type VoiceAutoSettingsValue = { enabled: boolean; voiceId: string | null; revision: number; status?: string };
type Settings = VoiceAutoSettingsValue;

async function readSettings(response: Response): Promise<Settings> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : null;
    const message = typeof error === 'string' ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message : '';
    throw new Error(response.status === 409 ? '设置已变化，请重新加载后再保存。' : message || `自动配音设置请求失败（${response.status}）`);
  }
  const settings = body && typeof body === 'object' ? (body as { settings?: unknown }).settings : null;
  if (!settings || typeof settings !== 'object') throw new Error('自动配音设置响应无效');
  const value = settings as Record<string, unknown>;
  if (typeof value.enabled !== 'boolean' || (value.voiceId !== null && typeof value.voiceId !== 'string')
      || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0
      || (value.status !== undefined && typeof value.status !== 'string')) throw new Error('自动配音设置响应无效');
  return value as Settings;
}

/** Session-scoped configuration; generation and playback run independently of this panel. */
export function VoiceAutoSettings({ sessionId, partition, packs, onChange }: {
  sessionId: string; partition: Partition; packs: Array<{ id: string; name: string }>;
  onChange?: (settings: VoiceAutoSettingsValue) => void;
}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [voiceId, setVoiceId] = useState('');
  // The current page may change after selecting; keep that selection valid.
  const [knownVoiceId,setKnownVoiceId]=useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const current = ++generation.current;
    const controller = new AbortController();
    setSettings(null); setEnabled(false); setVoiceId(''); setKnownVoiceId(''); setError(''); setSaved(false); setBusy(true);
    const query = new URLSearchParams({ sessionId, partition });
    void authFetch(`/api/voice/auto?${query}`, { signal: controller.signal, cache: 'no-store' })
      .then(readSettings).then(value => {
        if (generation.current !== current) return;
        setSettings(value); setEnabled(value.enabled); setVoiceId(value.voiceId ?? ''); setKnownVoiceId(value.voiceId ?? ''); onChangeRef.current?.(value);
      }).catch(e => {
        if (generation.current === current && !controller.signal.aborted) setError(e instanceof Error ? e.message : '无法读取自动配音设置');
      }).finally(() => { if (generation.current === current) setBusy(false); });
    return () => { generation.current++; controller.abort(); };
  }, [sessionId, partition, refresh]);

  const virtual=voiceId==='tts_base'||voiceId.startsWith('tts_rvc_');
  const usable=!!voiceId&&(packs.some(pack=>pack.id===voiceId)||!virtual&&voiceId===knownVoiceId);
  async function save() {
    if (!settings || busy || (enabled && !usable)) return;
    const current = generation.current;
    setBusy(true); setError(''); setSaved(false);
    try {
      const response = await authFetch('/api/voice/auto', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, partition, enabled, voiceId: voiceId || null, expectedRevision: settings.revision }) });
      const value = await readSettings(response);
      if (generation.current !== current) return;
        setSettings(value); setEnabled(value.enabled); setVoiceId(value.voiceId ?? ''); setKnownVoiceId(value.voiceId ?? ''); setSaved(true); onChangeRef.current?.(value);
    } catch (e) {
      if (generation.current === current) setError(e instanceof Error ? e.message : '保存自动配音设置失败');
    } finally { if (generation.current === current) setBusy(false); }
  }

  const missingVoice = voiceId && !packs.some(pack => pack.id === voiceId);
  const dirty = settings && (enabled !== settings.enabled || (voiceId || null) !== settings.voiceId);
  return <section aria-label="自动配音设置">
    <h3>自动配音</h3>
    <p>开启后，为本会话新提交的回复在后台生成配音。关闭时不会自动补读旧回合。</p>
    {error && <p role="alert">{error} <button type="button" onClick={() => setRefresh(n => n + 1)} disabled={busy}>重新加载</button></p>}
    {settings?.status === 'reconciliation-required' && <p role="status">自动配音正在核对正文。若仍无法继续，可先关闭并保存，再重新开启，只处理之后的新回复。<button type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新状态</button></p>}
    {!packs.some(p=>p.id==='tts_base')&&settings?.status === 'waiting-runtime' && <p role="status">多语气自动配音正在等待启用声音推理；启用后会继续处理。</p>}
    {settings?.status === 'worker-unavailable' && <p role="status">声音服务暂无法校验模型，请更新并重新启用声音服务。</p>}
    {settings?.status === 'ready' && <p role="status">自动配音已就绪。</p>}
    {settings?.status === 'disabled' && <p role="status">自动配音已关闭。</p>}
    <label><input type="checkbox" checked={enabled} disabled={!settings || busy} onChange={e => { setEnabled(e.target.checked); setSaved(false); }} /> 开启自动配音</label>
    <label>默认旁白声音 <select value={voiceId} disabled={!settings || busy} onChange={e => { setVoiceId(e.target.value); setKnownVoiceId(e.target.value); setSaved(false); }}>
      <option value="">请选择声音</option>
      {missingVoice && <option value={voiceId}>已选择（{voiceId}）</option>}
      {packs.map(pack => <option key={pack.id} value={pack.id}>{pack.name}</option>)}
    </select></label>
    {!packs.length && <p>当前声音页为空，可搜索或翻页选择。</p>}
    {enabled && !usable && <p>开启自动配音前请选择可用的旁白声音。</p>}
    <button type="button" disabled={!settings || busy || !dirty || (enabled && !usable)} onClick={() => void save()}>{busy ? '处理中…' : '保存自动配音设置'}</button>
    {saved && <span role="status"> 已保存</span>}
  </section>;
}

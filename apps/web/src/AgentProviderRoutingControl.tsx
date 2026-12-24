import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import {
  agentProviderConfigured,
  fetchAgentProviderDirectory,
  fetchAgentProviderModels,
  fetchAgentProviderProfiles,
  fetchAgentProviderRouting,
  parseAgentProviderRouting,
  updateAgentProviderRouting,
  type AgentProviderDescriptor,
  type AgentProviderMode,
  type AgentProviderModelInfo,
  type AgentProviderProfile,
  type AgentProviderRouting,
  type AgentProviderScope,
} from './agentProviderClient.ts';

const EFFECTIVE_REFRESH_MS = 10_000;

type WriterStatus = { key: string; sameAsMain: boolean; standbyAvailable: boolean; unavailableReason: string | null };

export function AgentProviderRoutingControl(props: { readonly refreshKey: string; readonly initialScope?: AgentProviderScope }) {
  const [scope, setScope] = useState<'default' | AgentProviderScope>(props.initialScope ?? 'default');
  const [saving, setSaving] = useState(false);
  return <div>
    <label>作用范围 <select aria-label="Agent 模型路由作用范围" value={scope} disabled={saving}
      onChange={(event) => setScope(event.target.value as 'default' | AgentProviderScope)}>
      <option value="default">Agent 默认路由</option>
      <option value="voice-director">阅读 Agent（配音）</option>
      <option value="fast-ops">极速副驾驶（统一辅助层：Prelude/索引/摘要/世界书/维护）</option>
      <option value="worldbook-refinement">世界书前置精炼（默认跟随极速副驾驶）</option>
      <option value="structured-planner">强指令规划维护（默认跟随极速副驾驶）</option>
      <option value="permissive-writer">备用正文模型（主模型截断或空回时接力）</option>
    </select></label>
    <small>切换作用范围不会保存当前未应用的修改。</small>
    <AgentProviderRoutingEditor key={scope} refreshKey={props.refreshKey}
      scope={scope === 'default' ? undefined : scope} onSavingChange={setSaving} />
  </div>;
}

export function AgentProviderRoutingEditor(props: { readonly refreshKey: string; readonly scope?: AgentProviderScope; readonly onSavingChange: (saving: boolean) => void }) {
  const [routing, setRouting] = useState<AgentProviderRouting | null>(null);
  const [providers, setProviders] = useState<readonly AgentProviderDescriptor[]>([]);
  const [mode, setMode] = useState<AgentProviderMode>('inherit-main');
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [profileId, setProfileId] = useState('');
  const [profiles, setProfiles] = useState<readonly AgentProviderProfile[]>([]);
  const [models, setModels] = useState<readonly AgentProviderModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [modelLoading, setModelLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const followsFastOps = props.scope === 'structured-planner' || props.scope === 'worldbook-refinement';
  const modelRequest = useRef(0);
  const routingRequest = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; modelRequest.current++; routingRequest.current++; };
  }, []);

  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.id === providerId),
    [providers, providerId],
  );
  const profileModel = profiles.find((profile) => profile.id === profileId)?.model;
  const providerConfigured = agentProviderConfigured(selectedProvider, profileId, profiles);
  const modelOptions = useMemo(() => {
    const extra = [profileModel, providerId === 'builtin.openai' ? model : '']
      .filter((id): id is string => Boolean(id) && !models.some((item) => item.id === id));
    return [...models, ...[...new Set(extra)].map((id): AgentProviderModelInfo => ({ id }))];
  }, [models, model, profileModel, providerId]);
  const currentModelExists = modelOptions.some((item) => item.id === model);
  const [writerStatus, setWriterStatus] = useState<WriterStatus | null>(null);
  const writerOverride = props.scope === 'permissive-writer' && mode === 'override';
  const previewKey = writerOverride && providerId && model
    ? new URLSearchParams({ previewProvider: providerId, previewModel: model, previewProfile: profileId }).toString() : '';
  const verified = writerStatus?.key === previewKey ? writerStatus : null;
  const writerWarning = writerOverride && (!verified || verified.sameAsMain || !verified.standbyAvailable);
  const canSaveOverride = mode === 'override' && !writerWarning
    && providerConfigured
    && selectedProvider?.capabilities.listModels === true
    && (!profileId || profiles.some((profile) => profile.id === profileId))
    && currentModelExists;
  const unchanged = routing?.mode === mode
    && (mode === 'inherit-main'
      || (routing.providerId === providerId && routing.model === model && (routing.profileId ?? '') === profileId));

  useEffect(() => {
    if (mode !== 'override' || providerId !== 'builtin.openai') return;
    const controller = new AbortController();
    void fetchAgentProviderProfiles({ signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) setProfiles(items);
    }).catch((reason: unknown) => {
      if ((reason as { name?: string }).name !== 'AbortError') {
        setError(reason instanceof Error ? reason.message : '配置档读取失败');
      }
    });
    return () => controller.abort();
  }, [mode, providerId, props.refreshKey]);

  const loadModels = useCallback(async (
    nextProviderId: string,
    preferredModel = '',
    signal?: AbortSignal,
  ) => {
    const requestId = ++modelRequest.current;
    const descriptor = providers.find((provider) => provider.id === nextProviderId);
    setModels([]);
    setModel(nextProviderId === 'builtin.openai' ? preferredModel : '');
    if (!descriptor?.configured || !descriptor.capabilities.listModels) { setModelLoading(false); return; }
    setModelLoading(true);
    try {
      const nextModels = await fetchAgentProviderModels(nextProviderId, { signal });
      if (!mounted.current || signal?.aborted || requestId !== modelRequest.current) return;
      setModels(nextModels);
      setModel(nextModels.some((item) => item.id === preferredModel) || nextProviderId === 'builtin.openai' ? preferredModel : '');
    } catch (reason) {
      if (mounted.current && requestId === modelRequest.current && (reason as { name?: string }).name !== 'AbortError') {
        setError(`模型列表读取失败：${reason instanceof Error ? reason.message : '未知错误'}`);
      }
    } finally {
      if (mounted.current && !signal?.aborted && requestId === modelRequest.current) setModelLoading(false);
    }
  }, [providers]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void Promise.all([
      fetchAgentProviderRouting({ signal: controller.signal, scope: props.scope }),
      fetchAgentProviderDirectory({ signal: controller.signal }),
    ]).then(([nextRouting, directory]) => {
      if (controller.signal.aborted) return;
      setRouting(nextRouting);
      setProviders(directory.providers);
      setMode(nextRouting.mode);
      setProfileId(nextRouting.profileId ?? '');
      const initialProviderId = nextRouting.mode === 'override'
        ? nextRouting.providerId ?? ''
        : nextRouting.effectiveProviderId;
      const initialModel = nextRouting.mode === 'override'
        ? nextRouting.model ?? ''
        : nextRouting.effectiveModel;
      setProviderId(initialProviderId);
      setModel(initialModel);
    }).catch((reason: unknown) => {
      if ((reason as { name?: string }).name !== 'AbortError') {
        setError(reason instanceof Error ? reason.message : 'Agent 模型路由读取失败');
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  // 目录加载完成后，以服务端当前生效模型初始化受约束的模型下拉框。
  useEffect(() => {
    if (providers.length === 0 || !providerId) return;
    const controller = new AbortController();
    const preferred = mode === 'override' ? routing?.model ?? model : routing?.effectiveModel ?? model;
    void loadModels(providerId, preferred, controller.signal);
    return () => controller.abort();
    // providerId 变化由 onProviderChange 显式处理，避免同一次交互重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers]);

  const refreshEffective = useCallback(async (signal?: AbortSignal) => {
    const requestId = ++routingRequest.current;
    try {
      let next: AgentProviderRouting;
      let status: WriterStatus | null = null;
      if (props.scope === 'permissive-writer') {
        const response = await authFetch('/api/agent-provider?scope=permissive-writer&' + previewKey, { signal });
        if (!response.ok) throw new Error('主对话模型尚未核验，请刷新后重试。');
        const data = await response.json();
        next = parseAgentProviderRouting(data);
        const check = previewKey ? data.preview : data;
        if (typeof check?.sameAsMain === 'boolean' && typeof check.standbyAvailable === 'boolean') {
          status = { key: previewKey, sameAsMain: check.sameAsMain, standbyAvailable: check.standbyAvailable,
            unavailableReason: typeof check.unavailableReason === 'string' ? check.unavailableReason : null };
        }
      } else next = await fetchAgentProviderRouting({ signal, scope: props.scope });
      if (mounted.current && !signal?.aborted && requestId === routingRequest.current) {
        setRouting(next);
        setWriterStatus(status);
      }
    } catch (reason) {
      if (mounted.current && requestId === routingRequest.current && (reason as { name?: string }).name !== 'AbortError') {
        setWriterStatus(null);
        setError(reason instanceof Error ? reason.message : 'Agent 模型路由刷新失败');
      }
    }
  }, [props.scope, previewKey]);

  useEffect(() => {
    if (loading) return;
    const controller = new AbortController();
    void refreshEffective(controller.signal);
    return () => controller.abort();
  }, [props.refreshKey, loading, refreshEffective]);

  useEffect(() => {
    if (loading || typeof window === 'undefined') return;
    const timer = window.setInterval(() => { void refreshEffective(); }, EFFECTIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loading, refreshEffective]);

  const onProviderChange = async (nextProviderId: string) => {
    setProviderId(nextProviderId);
    setProfileId('');
    setNotice('');
    setError('');
    await loadModels(nextProviderId);
  };

  const save = async () => {
    if (mode === 'override' && !canSaveOverride) {
      setError('请选择一个已配置、支持模型列表的 Provider，并从返回列表中选择模型。');
      return;
    }
    setSaving(true);
    props.onSavingChange(true);
    ++routingRequest.current;
    setError('');
    setNotice('');
    try {
      const next = await updateAgentProviderRouting(mode === 'inherit-main'
        ? { mode: 'inherit-main' }
        : { mode: 'override', providerId, model, ...(profileId ? { profileId } : {}) }, { scope: props.scope });
      if (!mounted.current) return;
      ++routingRequest.current;
      setRouting(next);
      setMode(next.mode);
      setNotice(next.mode === 'inherit-main'
        ? props.scope === 'permissive-writer' ? '已关闭独立备用正文模型。' : followsFastOps ? '当前作用范围已改为跟随极速副驾驶。' : props.scope ? '当前作用范围已改为跟随 Agent 默认路由。' : 'Agent 已改为跟随主对话；主对话切换 Provider/模型后会自动生效。'
        : props.scope === 'permissive-writer' ? `备用正文模型已保存：${next.effectiveProviderId} · ${next.effectiveModel}`
          : `独立路由已生效：${next.effectiveProviderId} · ${next.effectiveModel}`);
    } catch (reason) {
      if (mounted.current) {
        if (writerOverride) { setWriterStatus(null); void refreshEffective(); }
        setError(reason instanceof Error ? reason.message : 'Agent 模型路由保存失败');
      }
    } finally {
      if (mounted.current) { setSaving(false); props.onSavingChange(false); }
    }
  };

  const effectiveName = routing?.provider?.displayName
    ?? providers.find((provider) => provider.id === routing?.effectiveProviderId)?.displayName
    ?? routing?.effectiveProviderId
    ?? '未知 Provider';

  return (
    <div className="agent-status__controls agent-provider-routing" data-testid="agent-provider-routing">
      <div className="agent-provider-routing__heading">
        <h3>Agent 模型路由</h3>
        <span data-available={routing?.available ? '1' : '0'}>
          {loading ? '读取中…' : routing?.available ? '可用' : '不可用'}
        </span>
      </div>
      {routing && (
        <p className="agent-provider-routing__effective" aria-live="polite">
          {props.scope === 'permissive-writer' ? '当前配置：' : '当前生效：'}<strong>{effectiveName}</strong>
          <span>{routing.effectiveProviderId} · {routing.effectiveModel}</span>
        </p>
      )}
      <div className="agent-provider-routing__mode" role="radiogroup" aria-label="Agent Provider 路由方式">
        <label>
          <input type="radio" name="agent-provider-mode" value="inherit-main"
            checked={mode === 'inherit-main'} disabled={loading || saving}
            onChange={() => { setMode('inherit-main'); setError(''); setNotice(''); }} />
          {props.scope === 'permissive-writer' ? <span><strong>关闭备用正文模型</strong><small>高效模式由主对话模型生成</small></span>
            : followsFastOps ? <span><strong>跟随极速副驾驶</strong><small>自动采用极速副驾驶当前的 Provider 和模型。</small></span>
              : props.scope ? <span><strong>跟随 Agent 默认路由（推荐）</strong><small>当前作用范围自动使用 Agent 默认 Provider 与模型</small></span>
            : <span><strong>跟随主对话（推荐）</strong><small>Agent 自动使用主对话当前的 Provider 与模型</small></span>}
        </label>
        <label>
          <input type="radio" name="agent-provider-mode" value="override"
            checked={mode === 'override'} disabled={loading || saving}
            onChange={() => { setMode('override'); setError(''); setNotice(''); }} />
          <span><strong>独立配置</strong><small>{props.scope === 'permissive-writer'
            ? '高效模式下，选用与主对话不同的模型或 Provider 配置'
            : '只从已注册 Provider 的公开模型列表选择'}</small></span>
        </label>
      </div>
      {mode === 'override' && (
        <div className="agent-provider-routing__override">
          <label htmlFor="jg-agent-provider">Agent Provider</label>
          <select id="jg-agent-provider" value={providerId} disabled={loading || saving}
            onChange={(event) => void onProviderChange(event.target.value)}>
            <option value="">请选择 Provider…</option>
            {providerId && !providers.some((provider) => provider.id === providerId) && (
              <option value={providerId} disabled>已卸载：{providerId}</option>
            )}
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}
                disabled={(!provider.configured && provider.id !== 'builtin.openai') || !provider.capabilities.listModels}>
                {provider.displayName} · {provider.id}
                {!provider.configured ? provider.id === 'builtin.openai' ? '（请选择配置档）' : '（未配置）' : !provider.capabilities.listModels ? '（无模型目录）' : ''}
              </option>
            ))}
          </select>
          {providerId === 'builtin.openai' && <>
            <label htmlFor="jg-agent-profile">OpenAI 兼容配置档（可选，跨站独立路由）</label>
            <select id="jg-agent-profile" value={profileId} disabled={loading || saving}
              onChange={(event) => {
                const nextId = event.target.value;
                setProfileId(nextId);
                const profile = profiles.find((item) => item.id === nextId);
                if (profile?.model) {
                  ++modelRequest.current;
                  setModelLoading(false);
                  setModel(profile.model);
                }
                setError(''); setNotice('');
              }}>
              <option value="">使用全局 OpenAI 兼容配置</option>
              {profileId && !profiles.some((profile) => profile.id === profileId) &&
                <option value={profileId} disabled>配置档不可用：{profileId}</option>}
              {profiles.map((profile) => <option key={profile.id} value={profile.id}>
                {profile.baseUrl} · {profile.model}{profile.keyFingerprint ? ` · ${profile.keyFingerprint}` : ''}
              </option>)}
            </select>
          </>}
          <label htmlFor="jg-agent-model">Agent 模型</label>
          <select id="jg-agent-model" value={currentModelExists ? model : ''}
            disabled={saving || modelLoading || !providerConfigured
              || !selectedProvider?.capabilities.listModels}
            onChange={(event) => { setModel(event.target.value); setError(''); setNotice(''); }}>
            <option value="">{modelLoading ? '正在读取模型…' : '请选择模型…'}</option>
            {modelOptions.map((item) => (
              <option key={item.id} value={item.id}>{item.displayName ?? item.id}</option>
            ))}
          </select>
          {selectedProvider && (!providerConfigured || !selectedProvider.capabilities.listModels) && (
            <small className="agent-provider-routing__hint">
              {!providerConfigured ? providerId === 'builtin.openai' ? '全局配置不可用，请选择配置档。' : '该 Provider 尚未在电脑端配置。' : '该 Provider 不提供可验证的模型列表，不能用于独立路由。'}
            </small>
          )}
        </div>
      )}
      {props.scope === 'fast-ops' && mode === 'inherit-main' && routing
        && /argon|thinking|reasoner|r1/iu.test(routing.effectiveModel) && (
        <p className="agent-provider-routing__hint">当前继承的模型可能较慢；建议切换到独立极速配置档，降低延迟与空回风险。</p>
      )}
      {!loading && routing && !routing.available && (
        <p className="agent-provider-routing__warning">{props.scope === 'worldbook-refinement'
          ? '当前精炼接口不可用，世界书会使用已有简档或本地简档。'
          : '当前生效 Provider 已卸载或不可用；请恢复插件，或改为可用的独立路由。'}</p>
      )}
      {error && <p className="agent-status__error" role="alert">{error}</p>}
      {writerWarning && <p className="agent-provider-routing__warning" role="alert">
        {verified ? verified.unavailableReason ?? '备用正文模型不可用' : '主对话模型尚未核验，暂不能保存备用配置。'}
      </p>}
      {!writerWarning && notice && <p className="agent-provider-routing__notice" role="status">{notice}</p>}
      <div className="agent-provider-routing__actions">
        <button type="button" disabled={loading || saving || !routing || unchanged
          || (mode === 'override' && !canSaveOverride)} onClick={() => void save()}>
          {saving ? '保存中…' : '应用 Agent 路由'}
        </button>
        <button type="button" disabled={loading || saving} onClick={() => void refreshEffective()}>
          刷新生效状态
        </button>
      </div>
      <small className="agent-provider-routing__privacy">
        Agent 只保存 Provider ID、模型名和可选配置档 ID；凭据和连接地址继续由电脑端 Provider 统一保管。
      </small>
    </div>
  );
}

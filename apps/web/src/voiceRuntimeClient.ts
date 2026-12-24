export type VoiceRuntimeAction = 'enable' | 'disable' | 'unload';
export type VoiceRuntimeStatus = {
  cosyvoice?:{running:boolean;ready:boolean;busy:boolean;loading:boolean};
  running: boolean; enabled: boolean; loaded: boolean; busy: boolean; loading: boolean;
  unloadPending: boolean; idleUnloadSeconds: number; gpuFreeMiB: number | null; error: string | null;
  provider:'voicestudio';engine:'omnivoice'|null;engineVersion:string|null;modelLabel:string|null;device:'cuda'|null;
};
export type VoiceRuntimeView = { status: VoiceRuntimeStatus | null; pending: boolean; action?:VoiceRuntimeAction; error: string };
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
const booleanFields = ['running', 'enabled', 'loaded', 'busy', 'loading', 'unloadPending'] as const;
function parseStatus(value: unknown): VoiceRuntimeStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('声音运行状态响应无效');
  const state = value as Record<string, unknown>;
  const cosy=state.cosyvoice;
  if(cosy!==undefined&&(!cosy||typeof cosy!=='object'||['running','ready','busy','loading'].some(k=>typeof (cosy as Record<string,unknown>)[k]!=='boolean')))throw Error('本地 CosyVoice3 状态无效');
  if (booleanFields.some(key => typeof state[key] !== 'boolean')
    || typeof state.idleUnloadSeconds !== 'number' || !Number.isFinite(state.idleUnloadSeconds) || state.idleUnloadSeconds < 0
    || !(state.gpuFreeMiB === null || (typeof state.gpuFreeMiB === 'number' && Number.isFinite(state.gpuFreeMiB) && state.gpuFreeMiB >= 0))
    || !(state.error === null || typeof state.error === 'string')
    || state.provider!=='voicestudio' || !(state.engine===null||state.engine==='omnivoice')
    || !(state.engineVersion===null||typeof state.engineVersion==='string'&&!!state.engineVersion.trim()&&state.engineVersion.length<=200)
    || !(state.modelLabel===null||typeof state.modelLabel==='string'&&!!state.modelLabel.trim()&&state.modelLabel.length<=200)
    || !(state.device===null||state.device==='cuda')
    || (state.enabled===true||state.loaded===true)&&(!state.running||state.engine!=='omnivoice'||!state.engineVersion||!state.modelLabel||state.device!=='cuda')) throw new Error('声音运行状态或引擎身份无法验证');
  return state as VoiceRuntimeStatus;
}

/** Reads never start inference. Mutations are explicit, and older polls cannot overwrite them. */
export function createVoiceRuntimeController(fetcher: Fetcher, notify: (view: VoiceRuntimeView) => void) {
  let status: VoiceRuntimeStatus | null = null, pending = false, reading = false, error = '', revision = 0, closed = false;
  let active:VoiceRuntimeAction|undefined;
  const requests = new Set<AbortController>();
  const publish = () => { if (!closed) notify({status, pending, action:active, error}); };
  async function request(action?: VoiceRuntimeAction) {
    const controller = new AbortController(); requests.add(controller);
    const timeout = setTimeout(() => controller.abort(), action==='enable'?400_000:action==='unload'?120_000:30_000);
    try {
      const response = await fetcher('/api/voice/runtime', { cache:'no-store', signal:controller.signal,
        ...(action ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action})} : {}) });
      const value: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const body = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        const message = typeof body.error === 'string' ? body.error : `声音服务请求失败（${response.status}）`;
        throw new Error(typeof body.code === 'string' ? `${message}（${body.code}）` : message);
      }
      return parseStatus(value);
    } catch (cause) {
      if (controller.signal.aborted) throw new Error('声音服务响应超时，请刷新状态后再试');
      throw cause;
    } finally { clearTimeout(timeout); requests.delete(controller); }
  }
  async function refresh() {
    if (closed || pending || reading) return;
    const current = ++revision; reading = true;
    try { const next = await request(); if (!closed && revision === current) {status = next; error = ''; publish();} }
    catch (cause) { if (!closed && revision === current) {status=null;error = cause instanceof Error ? cause.message : '无法读取声音运行状态'; publish();} }
    finally { reading = false; }
  }
  async function control(action: VoiceRuntimeAction) {
    if (closed || pending && !(active==='enable'&&action==='unload')) return;
    if (!['enable','disable','unload'].includes(action)) throw new Error('声音操作无效');
    const current = ++revision; pending = true; active=action; error = ''; publish();
    try { const next = await request(action); if (!closed && revision === current) status = next; }
    catch (cause) { if (!closed && revision === current) {status=null;error = cause instanceof Error ? cause.message : '声音操作失败';} }
    finally { if (!closed && revision === current) {pending = false; active=undefined; publish();} }
  }
  function close() { closed = true; revision++; for (const request of requests) request.abort(); requests.clear(); }
  return { refresh, control, close };
}

export function voiceRuntimeLabel(status: VoiceRuntimeStatus | null): string {
  if (!status) return '默认关闭 · 状态待核对';
  if (status.error) return 'VoiceStudio 状态异常';
  if (status.unloadPending) return '等待当前片段完成后暂停';
  if (status.loading) return '正在加载模型';
  if (status.busy) return status.enabled ? '正在推理' : '正在完成当前片段';
  if (status.loaded) return status.enabled ? '模型已加载' : '已暂停 · 模型仍在显存中';
  if (status.enabled) return '已启用 · 使用时加载';
  return status.running ? '推理已关闭 · 模型未加载' : '推理已关闭 · 服务未运行';
}

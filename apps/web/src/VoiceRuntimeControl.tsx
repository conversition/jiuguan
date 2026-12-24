import React, { useEffect, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import { createVoiceRuntimeController, voiceRuntimeLabel, type VoiceRuntimeView } from './voiceRuntimeClient.ts';
import {baseLabel,liveVoiceJob,progressLabel} from './voiceJobPresentation.ts';
import {createVoiceClient,type TtsBackend} from './voiceClient.ts';
import './voice.css';
import './workshop.css';

/** This panel stays mounted when folded, so playback and runtime monitoring continue. */
type VoiceMode = 'rvc_first' | 'voicestudio_first';
type PrefShape = { voiceMode?: VoiceMode; baseVoiceId?: string; characters?: Record<string, VoiceMode> };
export function VoiceRuntimeControl({ children, open, onOpenChange, onOpenWorkshop, hasSession, sessionId = '', partition = 'nsf', syncKey = 0 }: {
  children?: React.ReactNode; open: boolean; onOpenChange(open: boolean): void;
  onOpenWorkshop(tab: 'read' | 'voices' | 'folder',backend?:TtsBackend): void; hasSession: boolean;
  sessionId?: string; partition?: 'nsf' | 'nsfw'; syncKey?: number;
}) {
  const [backend,setBackend]=useState('unknown');
  const [line,setLine]=useState('');
  const engine=baseLabel(backend),cosy=backend==='cosyvoice_local',external=backend==='custom_openai'||backend==='edge_tts';
  const direct=external||cosy?'直接使用底音':'VoiceStudio 克隆';
  useEffect(()=>{
    const client=createVoiceClient(authFetch);
    let request:AbortController|undefined;
    const refresh=()=>{
      request?.abort();
      const current=request=new AbortController();
      void client.backend(current.signal).then(value=>{
        if(!current.signal.aborted)setBackend(value);
      }).catch(()=>{if(!current.signal.aborted)setBackend('unknown');});
    };
    refresh();window.addEventListener('voice-tts-changed',refresh);
    return ()=>{request?.abort();window.removeEventListener('voice-tts-changed',refresh);};
  },[open,syncKey]);
  useEffect(()=>{
    setLine('');
    if(!sessionId)return;
    const client=createVoiceClient(authFetch),abort=new AbortController();
    let timer:number;
    async function refresh(){
      try{
        const job=liveVoiceJob(await client.jobs(sessionId,partition,undefined,abort.signal));
        if(!abort.signal.aborted)setLine(job?progressLabel(job):'');
      }catch{if(!abort.signal.aborted)setLine('');}
      if(!abort.signal.aborted)timer=window.setTimeout(refresh,open?1900:5000);
    }
    void refresh();
    return ()=>{abort.abort();window.clearTimeout(timer);};
  },[open,sessionId,partition]);
  const [view, setView] = useState<VoiceRuntimeView>({status:null,pending:false,error:''});
  const [prefScope, setPrefScope] = useState<'global' | 'session'>('global');
  const [globalPref, setGlobalPref] = useState<PrefShape | null>(null);
  const [sessionPref, setSessionPref] = useState<PrefShape | null>(null);
  const [rvcCount, setRvcCount] = useState<number | null>(null);
  const [rvcCandidateCount, setRvcCandidateCount] = useState<number | null>(null);
  const [rvcBusy, setRvcBusy] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [modeNotice, setModeNotice] = useState('');
  const controller = useRef<ReturnType<typeof createVoiceRuntimeController> | null>(null);
  const [prefLoaded,setPrefLoaded]=useState(false);
  const modeRequest=useRef<AbortController|null>(null);
  const scanRequest=useRef<AbortController|null>(null);
  useEffect(()=>{
    setSessionPref(null);setModeNotice('');setModeBusy(false);
    return ()=>{modeRequest.current?.abort();modeRequest.current=null;};
  },[sessionId,partition]);
  useEffect(()=>()=>{scanRequest.current?.abort();scanRequest.current=null;},[]);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const instance = createVoiceRuntimeController(authFetch, setView); controller.current = instance;
    void instance.refresh();
    const timer = window.setInterval(() => void instance.refresh(), 5000);
    return () => { window.clearInterval(timer); instance.close(); controller.current = null; };
  }, []);
  useEffect(() => {
    if (!sessionId) setPrefScope('global');
  }, [sessionId]);
  useEffect(() => {
    setPrefLoaded(false);
    if (!open) return;
    if(modeRequest.current||scanRequest.current)return;
    const abort = new AbortController();
    const readPref = async (scope: string): Promise<PrefShape | null> => {
      const r = await authFetch('/api/voice/preferences?scope=' + encodeURIComponent(scope), { cache: 'no-store', signal: abort.signal });
      const body = await r.json().catch(() => null);
      if(!r.ok||!body||!Object.hasOwn(body,'value'))throw Error('无法读取选角设置，请重新打开声音控制。');
      return body.value??null;
    };
    const readRvc = async (): Promise<number | null> => {
      const r = await authFetch('/api/voice/rvc/models', { cache: 'no-store', signal: abort.signal });
      const body = await r.json().catch(() => null);
      return r.ok && body && Array.isArray(body.models) ? body.models.length : null;
    };
    void Promise.all([
      readPref('global'),
      sessionId ? readPref(`session:${partition}:${sessionId}`) : Promise.resolve(null),
      readRvc().catch(() => null),
    ]).then(([g, s, count]) => {
      if (abort.signal.aborted||modeRequest.current||scanRequest.current) return;
      setPrefLoaded(true);
      setGlobalPref(g); setSessionPref(s); setRvcCount(count);
      if (s?.voiceMode) setPrefScope('session');
    }).catch(()=>{
      if(!abort.signal.aborted)setModeNotice('选角设置读取失败，请重新打开声音控制或检查管理员权限。');
    });
    return () => { abort.abort(); };
  }, [open, sessionId, partition, syncKey,modeBusy,rvcBusy]);
  useEffect(()=>{
    if(!open)return;
    const abort=new AbortController();
    const readRvcCandidates = async (): Promise<number | null> => {
      const r = await authFetch('/api/voice/rvc/candidates', { cache: 'no-store', signal: abort.signal });
      const body = await r.json().catch(() => null);
      return r.ok && body && Array.isArray(body.candidates)
        ? body.candidates.filter((c: { kind?: string }) => c?.kind === 'model').length
        : null;
    };
    void readRvcCandidates().catch(()=>null).then(count=>{
      if(!abort.signal.aborted)setRvcCandidateCount(count);
    });
    return ()=>abort.abort();
  },[open,syncKey]);
  const activeScope: 'global' | 'session' = sessionId ? prefScope : 'global';
  const effectiveMode: VoiceMode = (sessionId ? sessionPref?.voiceMode : undefined) ?? globalPref?.voiceMode ?? 'voicestudio_first';
  const hasSessionOverride = Boolean(sessionId && sessionPref?.voiceMode);
  const saveVoiceMode = async (nextMode: VoiceMode | undefined, targetScope: 'global' | 'session' = activeScope) => {
    if (!prefLoaded||modeRequest.current||scanRequest.current) return;
    const scopeName = targetScope === 'session' && sessionId ? `session:${partition}:${sessionId}` : 'global';
    const base = targetScope === 'session' ? sessionPref : globalPref;
    const payload: PrefShape = { ...(base ?? {}), voiceMode: nextMode };
    const request=modeRequest.current=new AbortController();
    setModeBusy(true); setModeNotice('');
    try {
      const r = await authFetch('/api/voice/preferences', {
        signal:request.signal,method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: scopeName, value: payload }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) throw new Error(typeof body?.error === 'string' ? body.error : '模式切换保存失败');
      if (request.signal.aborted) return;
      const saved = (body?.value ?? payload) as PrefShape;
      if (targetScope === 'session') setSessionPref(saved);
      else setGlobalPref(saved);
      const overriddenBySession = targetScope === 'global' && Boolean(sessionId && sessionPref?.voiceMode);
      setModeNotice(
        overriddenBySession
          ? `已保存全局默认（当前会话仍单独覆盖为${sessionPref?.voiceMode === 'rvc_first' ? 'RVC 优先' : direct}）`
          : nextMode ? `已切换为${nextMode === 'rvc_first' ? 'RVC 优先' : direct}` : '当前会话已恢复跟随全局',
      );
    } catch (e) {
      if (!request.signal.aborted) setModeNotice(e instanceof Error ? e.message : '模式切换保存失败');
    } finally {
      if (modeRequest.current===request){modeRequest.current=null;setModeBusy(false);}
    }
  };
  const scanAndRegisterRvc = async () => {
    if (modeRequest.current||scanRequest.current) return;
    if (!window.confirm('信任本机 RVC 权重和索引目录内的全部文件并批量登记？不可信权重可能存在执行风险。')) return;
    const request=scanRequest.current=new AbortController();
    setRvcBusy(true); setModeNotice('正在扫描并校验本地 RVC 模型哈希（模型较多时需数秒）…');
    try {
      const r = await authFetch('/api/voice/rvc/scan-register', {
        signal:request.signal,method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userConfirmedTrust: true }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'RVC 扫描登记失败');
      if (request.signal.aborted) return;
      const count = Array.isArray(body?.models) ? body.models.length : 0;
      setRvcCount(count);
      setModeNotice(`已成功登记 ${count} 个本地 RVC 模型。`);
    } catch (e) {
      if (!request.signal.aborted) setModeNotice(e instanceof Error ? e.message : 'RVC 扫描登记失败');
    } finally {
      if (scanRequest.current===request){scanRequest.current=null;setRvcBusy(false);}
    }
  };
  const {status, pending, error} = view;
  const local=status?.cosyvoice;
  const runtimeLabel=cosy?(view.action==='enable'?'启动中':!local?'状态待确认':local.loading?'启动中':local.busy?'合成中':local.ready?'已就绪':local.running?'卸载中':'按需启动'):external?'无需本地底音服务':voiceRuntimeLabel(status);
  const enabled=cosy?local?.ready:status?.enabled;
  const loading=cosy?local?.loading:status?.loading;
  const close = () => { onOpenChange(false); trigger.current?.focus(); };
  return <div className="voice-runtime-dock" onKeyDown={event => { if (open && event.key === 'Escape') { event.stopPropagation(); close(); } }}>
    <button type="button" ref={trigger} className="voice-dock-trigger chat-tool-trigger" aria-expanded={open} aria-controls="voice-runtime-panel"
      aria-label={`声音控制，${engine}，${effectiveMode === 'rvc_first' ? 'RVC优先' : '直接合成'}，${runtimeLabel}`} title={line||engine} onClick={() => onOpenChange(!open)}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z M15 8a6 6 0 0 1 0 8 M18 5a10 10 0 0 1 0 14" /></svg>
      <span>声音控制</span><span className={`voice-status-dot${external || enabled && (cosy||!status?.error) ? ' is-enabled' : ''}`} /><small>{line|| (external||cosy?engine:runtimeLabel)}</small>
    </button>
    <section id="voice-runtime-panel" className="voice-runtime-panel workshop-panel chat-tool-panel" aria-label="声音控制" hidden={!open}>
      <header className="workshop-header"><div><h2>声音控制</h2><p>选择音色模式、控制推理与显存释放。</p></div><button type="button" onClick={close} aria-label="收起声音控制">收起</button></header>
      <div className="workshop-body">
        <div className="voice-live" role="status"><strong>{engine} · {effectiveMode==='rvc_first'?'RVC 优先':'直接合成'}</strong>{line&&<span>{line}</span>}</div>
        <section className="workshop-section" aria-label="合成模式切换">
          <div className="voice-mode-header">
            <h3>合成模式</h3>
            <span role="status">{effectiveMode === 'rvc_first' ? 'RVC 优先' : direct}{hasSessionOverride ? '（本会话）' : '（全局）'}</span>
          </div>
          {hasSession && sessionId && (
            <div className="voice-mode-scope">
              <span>作用域</span>
              <select aria-label="合成模式作用域" value={activeScope} disabled={!prefLoaded||modeBusy||rvcBusy} onChange={e => setPrefScope(e.target.value as 'global' | 'session')}>
                <option value="global">全局默认</option>
                <option value="session">当前会话</option>
              </select>
              {hasSessionOverride && activeScope === 'global' && (
                <button type="button" disabled={!prefLoaded||modeBusy||rvcBusy} onClick={() => void saveVoiceMode(undefined, 'session')}>恢复本会话跟随全局</button>
              )}
            </div>
          )}
          <div className="voice-mode-switch" role="group" aria-label="切换 RVC 优先或直接合成">
            <button type="button" disabled={!prefLoaded||modeBusy||rvcBusy} aria-pressed={effectiveMode === 'rvc_first'}
              className={effectiveMode === 'rvc_first' ? 'workshop-primary' : undefined}
              onClick={() => void saveVoiceMode('rvc_first')}>RVC 优先</button>
            <button type="button" disabled={!prefLoaded||modeBusy||rvcBusy} aria-pressed={effectiveMode === 'voicestudio_first'}
              className={effectiveMode === 'voicestudio_first' ? 'workshop-primary' : undefined}
              onClick={() => void saveVoiceMode('voicestudio_first')}>{direct}</button>
          </div>
          {modeNotice && <p className="workshop-note" role="status">{modeNotice}</p>}
          <p className="workshop-note">
            {rvcCount === null ? 'RVC 本地模型可在「管理声音档案 / RVC」中扫描登记。'
              : rvcCount === 0 && rvcCandidateCount
                ? `检测到本机目录有 ${rvcCandidateCount} 个待登记 RVC 模型（当前已登记 0 个；出于安全策略需你确认信任目录后才会入库）。`
                : `本机已登记 ${rvcCount} 个 RVC 模型。`}
            {effectiveMode === 'rvc_first'
              ? ' 当前为 RVC 优先：先合成共享中文底音，再自动匹配角色 RVC 变声。'
              : ' 直接合成底音，单独绑定 RVC 的人物或档案仍会变声。'}
          </p>
          <div className="workshop-actions">
              <button type="button" className="workshop-primary" disabled={modeBusy||rvcBusy} onClick={() => void scanAndRegisterRvc()}>
                {rvcBusy ? '正在扫描登记 RVC…' : `一键扫描并批量登记本机 RVC${rvcCandidateCount ? `（${rvcCandidateCount} 个）` : ''}`}
              </button>
          </div>
        </section>
        <section className="workshop-section" aria-label="朗读入口">
          <button type="button" className="workshop-primary voice-read-entry" disabled={!hasSession} onClick={() => onOpenWorkshop('read')}>选择段落朗读</button>
          <div className="workshop-actions voice-library-actions">
            <button type="button" onClick={() => onOpenWorkshop('voices')}>管理声音档案 / RVC</button>
            <button type="button" onClick={() => onOpenWorkshop('folder')}>素材加工与导入</button>
          </div>
          <p className="workshop-note">{hasSession ? '选择已保存的回复和段落，再选择底音或档案生成。已有成品可直接播放。' : '可先管理 RVC 与声音档案；朗读对话需要打开会话。'}</p>
        </section>
        <section className="workshop-section" aria-label="语音推理控制">
          <div className="voice-runtime-state"><h3>底层服务：{engine}</h3><span role="status">{runtimeLabel}</span></div>
          <label>配置底音引擎
            <select value="" onChange={e=>onOpenWorkshop('voices',e.target.value as TtsBackend)}>
              <option value="" disabled>选择引擎，进入音色与选角配置</option>
              <option value="cosyvoice_local">本地 CosyVoice3（自动托管）</option>
              <option value="voicestudio">本地 VoiceStudio (OmniVoice)</option>
              <option value="edge_tts">Edge-TTS（免费标准中文·0显存）</option>
              <option value="custom_openai">自定义外部 TTS API</option>
            </select>
          </label>
          <p className="workshop-note">合成管线：{engine} → {effectiveMode === 'rvc_first' ? '匹配 RVC → ' : ''}拼接与响度匹配</p>
          {backend==='voicestudio'&&<p className="workshop-note">VoiceStudio：{status?.engine?`引擎 ${status.engine}`:'引擎尚未确认'}{status?.engineVersion?` · 版本 ${status.engineVersion}`:''} · {status?.modelLabel??'模型未加载'} · {status?.device==='cuda'?'GPU（CUDA）':'设备未确认'}</p>}
          {error && <p className="workshop-error" role="alert">{error}</p>}
          {status?.error && <p className="workshop-error" role="alert">VoiceStudio 状态异常：{status.error}</p>}
          {(cosy||external)&&status?.loaded&&<p className="workshop-note">VoiceStudio 仍占用显存，可点击“释放声音显存”一并卸载。</p>}
          {!cosy&&local?.running&&<p className="workshop-note">CosyVoice3 仍在运行，可点击“释放声音显存”关闭。</p>}
          <div className="voice-runtime-actions">
            {!external&&backend!=='unknown'&&<><button type="button" disabled={pending || !!enabled || !!loading || (!cosy&&(/引擎身份无法验证/u.test(error)||!!status?.unloadPending))}
              onClick={() => void controller.current?.control('enable')}>启用按需推理</button>
            <button type="button" disabled={pending || (cosy?!local?.running&&!loading:!enabled&&!status?.loaded&&!loading&&!status?.busy)}
              onClick={() => void controller.current?.control('disable')}>{cosy?'停止 CosyVoice3':'暂停 VoiceStudio'}</button></>}
            <button type="button" disabled={pending&&view.action!=='enable'}
              onClick={() => void controller.current?.control('unload')}>释放声音显存</button>
            <button type="button" disabled={pending} onClick={() => void controller.current?.refresh()}>刷新</button>
          </div>
          {pending && <p role="status">正在应用设置…</p>}
          <p className="workshop-note">{cosy?'新朗读会按需启动。释放显存会中止当前合成，待处理的任务可在启用后继续。':external?'底音由外部服务提供。':'独立开启的 VoiceStudio 需在原应用内卸载模型。'}释放显存会一并卸载常驻 RVC，已有音频仍可播放。</p>
          {status?.gpuFreeMiB != null && <p className="workshop-note">空闲显存 {(status.gpuFreeMiB / 1024).toFixed(1)} GiB</p>}
        </section>
        {children}
      </div>
    </section>
  </div>;
}

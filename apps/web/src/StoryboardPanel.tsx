import React, { useState } from 'react';
import { authFetch } from './authClient.ts';
import { createStoryboardSubmitter } from './background-creation-client.ts';

const api = async <T,>(path: string, opts?: RequestInit): Promise<T> => {
  const res = await authFetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const d = await res.json();
  if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
  return d as T;
};

interface PanelBrief {
  panel: number; time: string; shot_size: string; angle: string;
  transition_hint: string; positive_prompt_short: string;
}
interface ValidationIssue { stage: string; errors: string[]; warnings: string[] }
interface RunResult {
  passed: boolean; voice: string; intention: string;
  panels: PanelBrief[];
  sequence: { master_prompt: string; narrative: string; consistency: string; sfx: string } | null;
  humanized: string;
  validation: ValidationIssue[];
  errors: string[];
  warnings: string[];
}
/** H3 视频提示词（逐镜独立，一镜一段视频一份提示词） */
interface VideoPromptItem {
  panel: number; target_duration: number; english_prompt: string;
  chinese_translation: string; assumptions: string;
}
interface VideoPromptResult {
  passed: boolean; speakers: string[]; prompts: VideoPromptItem[];
  validation: ValidationIssue[]; errors: string[]; warnings: string[]; markdown: string;
}

interface StageEvent { label: string; detail: string }

/** 导演分镜面板（第三个创作选项：读本→逐镜→串联→人类化，SSE 阶段进度） */
export function StoryboardPanel() {
  const [scene, setScene] = useState('');
  const [shots, setShots] = useState(3);
  const [mode, setMode] = useState<'batch' | 'shot'>('batch');
  const [voice, setVoice] = useState('');
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [voices, setVoices] = useState<string[]>([]);
  const [workflow, setWorkflow] = useState('');
  const [busy, setBusy] = useState(false);
  const [stages, setStages] = useState<StageEvent[]>([]);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const submit = React.useRef(createStoryboardSubmitter(authFetch));
  // H3 视频提示词（按需旁路：panels 回传 + scene 作对白源）
  const [vpBusy, setVpBusy] = useState(false);
  const [vpStages, setVpStages] = useState<StageEvent[]>([]);
  const [vp, setVp] = useState<VideoPromptResult | null>(null);
  const [vpError, setVpError] = useState('');
  const [vpJobId, setVpJobId] = useState<string | null>(null);
  const submitVideo = React.useRef(createStoryboardSubmitter(authFetch));
  const [copied, setCopied] = useState<number | null>(null);

  React.useEffect(() => {
    api<{ workflows: string[]; defaultWorkflow: string; voices: string[] }>('/api/storyboard/workflows')
      .then((d) => { setWorkflows(d.workflows ?? []); setVoices(d.voices ?? []); setWorkflow(d.defaultWorkflow ?? ''); })
      .catch((e) => setError((e as Error).message));
  }, []);

  const run = async () => {
    if (!scene.trim() || busy) return;
    setBusy(true); setError(''); setResult(null); setStages([]); setVp(null); setVpStages([]); setVpError('');
    try {
      const payload = { scene: scene.trim(), shots, mode, voice: voice || undefined, workflow: workflow || undefined };
      const job = await submit.current(payload);
      setJobId(job.id);
      return;
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  React.useEffect(() => {
    if (!jobId) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await authFetch(`/api/storyboard/jobs/${encodeURIComponent(jobId)}`);
        if (!res.ok) throw new Error('任务状态不可用');
        const value = await res.json() as { job: { status: string; stages?: StageEvent[]; result?: RunResult; error?: string } };
        if (!active) return;
        setStages(value.job.stages ?? []);
        if (value.job.status === 'succeeded') { setResult(value.job.result ?? null); setBusy(false); setJobId(null); }
        else if (['failed', 'cancelled', 'interrupted'].includes(value.job.status)) {
          setError(value.job.error ?? '任务未完成，已完成内容可在任务窗口查看'); setBusy(false); setJobId(null);
        }
      } catch { if (active) setError('任务状态暂不可用，请在任务窗口查看'); }
    };
    void poll(); const timer = window.setInterval(() => void poll(), 1500);
    return () => { active = false; clearInterval(timer); };
  }, [jobId]);

  /** H3 视频提示词：分镜完成后按需生成（panels 回传，scene 作对白提取源） */
  const runVideoPrompt = async () => {
    if (!result?.panels?.length || vpBusy) return;
    setVpBusy(true); setVpError(''); setVpStages([]); setVp(null);
    try {
      const payload = { type: 'video-prompt', panels: result.panels, sequenceSfx: result.sequence?.sfx, scene: scene.trim() };
      const job = await submitVideo.current(payload);
      setVpJobId(job.id); return;
    } catch (e) { setVpError((e as Error).message); }
    setVpBusy(false);
  };

  React.useEffect(() => {
    if (!vpJobId) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await authFetch(`/api/storyboard/jobs/${encodeURIComponent(vpJobId)}`);
        if (!res.ok) throw new Error('任务状态不可用');
        const value = await res.json() as { job: { status: string; stages?: StageEvent[]; result?: VideoPromptResult; error?: string } };
        if (!active) return;
        setVpStages(value.job.stages ?? []);
        if (value.job.status === 'succeeded') { setVp(value.job.result ?? null); setVpBusy(false); setVpJobId(null); }
        else if (['failed', 'cancelled', 'interrupted'].includes(value.job.status)) {
          setVpError(value.job.error ?? '视频提示词任务未完成，已完成内容保存在任务窗口'); setVpBusy(false); setVpJobId(null);
        }
      } catch { if (active) setVpError('任务状态暂不可用，请在任务窗口查看'); }
    };
    void poll(); const timer = window.setInterval(() => void poll(), 1500);
    return () => { active = false; clearInterval(timer); };
  }, [vpJobId]);

  const copyPrompt = (panel: number, text: string): void => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(panel);
      setTimeout(() => setCopied((c) => (c === panel ? null : c)), 1500);
    }).catch(() => { /* 剪贴板不可用时静默 */ });
  };

  return (
    <>
      <p className="hint">导演分镜（Commit B）：导演读本 → 逐镜分镜 → 串联序列 → 人类化改写，五级校验内联，结果落库。</p>

      <section className="console-section">
        <h3>场景输入</h3>
        <textarea
          className="console-textarea"
          value={scene}
          onChange={(e) => setScene(e.target.value)}
          placeholder="描述要分镜的场景，如：深夜雨后铁桥，两人相拥坠落…"
          rows={4}
        />
        <div className="console-bar">
          <label className="edit-check">镜数
            <input type="number" min={1} max={30} value={shots} onChange={(e) => setShots(Number(e.target.value))} style={{ width: 64 }} />
          </label>
          <select value={mode} onChange={(e) => setMode(e.target.value as 'batch' | 'shot')}>
            <option value="batch">批量（多镜/次）</option>
            <option value="shot">单镜接力</option>
          </select>
          <select value={voice} onChange={(e) => setVoice(e.target.value)}>
            <option value="">导演之声（自动选择）</option>
            {voices.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
          <select value={workflow} onChange={(e) => setWorkflow(e.target.value)}>
            {workflows.map((w) => <option key={w} value={w}>{w}</option>)}
          </select>
          <button onClick={run} disabled={busy || !scene.trim()}>{busy ? '执行中…' : '开始分镜'}</button>
          <button onClick={runVideoPrompt} disabled={!result?.panels?.length || vpBusy}>🎞 {vpBusy ? '生成中…' : '生成视频提示词'}</button>
        </div>
      </section>

      {stages.length > 0 && (
        <section className="console-section">
          <h3>进度</h3>
          <div className="var-layers">
            {stages.map((s, i) => (
              <div key={i} className="var-layer">
                <span className="tag tag-locked">▶ {s.label}</span>
                {s.detail && <span className="muted">{s.detail}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

      {result && (
        <section className="console-section">
          <h3>结果 <span className={`tag ${result.passed ? 'tag-locked' : ''}`}>{result.passed ? '✅ VP PASS' : '❌ VP FAIL'}</span>
            <span className="console-meta"> · {result.panels.length} 镜 · errors {result.errors.length} / warnings {result.warnings.length}</span>
          </h3>
          {result.voice && <p className="ok">导演之声：{result.voice} ｜ 意图：{result.intention}</p>}
          {result.panels.length > 0 && (
            <table className="table">
              <thead><tr><th>镜</th><th>时间</th><th>景别</th><th>角度</th><th>转场</th><th>凝固帧（简）</th></tr></thead>
              <tbody>
                {result.panels.map((p) => (
                  <tr key={p.panel}>
                    <td>{p.panel}</td><td>{p.time}</td><td>{p.shot_size}</td><td>{p.angle}</td>
                    <td className="muted">{p.transition_hint}</td>
                    <td className="muted">{p.positive_prompt_short?.slice(0, 90)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.sequence && (
            <>
              <h3>串联序列</h3>
              <p className="muted"><b>Master:</b> {result.sequence.master_prompt}</p>
              <p className="muted"><b>叙事:</b> {result.sequence.narrative}</p>
              <p className="muted"><b>一致性:</b> {result.sequence.consistency}</p>
              <p className="muted"><b>音效:</b> {result.sequence.sfx}</p>
            </>
          )}
          {result.humanized && <p className="muted"><b>人类化改写:</b> {result.humanized}</p>}
          {result.errors.length > 0 && result.errors.map((e, i) => <p key={i} className="error">✕ {e}</p>)}
          {result.warnings.length > 0 && result.warnings.slice(0, 6).map((w, i) => <p key={i} className="hint">⚠ {w}</p>)}
        </section>
      )}
      {(vpStages.length > 0 || vpError) && (
        <section className="console-section">
          <h3>视频提示词</h3>
          {vpStages.map((s, i) => (
            <p key={i} className="muted">▶ {s.label}{s.detail ? `（${s.detail}）` : ''}</p>
          ))}
          {vpError && <p className="error">⚠ {vpError}</p>}
          {vp && (
            <>
              {vp.speakers.length > 0 && <p className="ok">🔊 声源名册：{vp.speakers.join(' ｜ ')}</p>}
              {vp.prompts.map((p) => (
                <div key={p.panel} className="vp-card">
                  <div className="vp-head">
                    <b>第 {p.panel} 镜（目标 {p.target_duration}s）</b>
                    <button className="vp-copy" onClick={() => copyPrompt(p.panel, p.english_prompt)}>
                      {copied === p.panel ? '✓ 已复制' : '📋 复制'}
                    </button>
                  </div>
                  <pre className="vp-code">{p.english_prompt}</pre>
                  {p.chinese_translation && <p className="vp-zh">{p.chinese_translation}</p>}
                  {p.assumptions && <p className="vp-assumption">💡 {p.assumptions}</p>}
                </div>
              ))}
            </>
          )}
        </section>
      )}
      {error && <p className="error">{error}</p>}
    </>
  );
}

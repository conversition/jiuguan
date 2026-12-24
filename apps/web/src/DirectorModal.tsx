/**
 * 对话内选区触发：分镜和 MiniMax H3 提示词均由后台任务执行。
 * 弹窗只轮询任务；最小化或刷新不取消任务，可从创作任务窗口重新查看。
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { authFetch } from './authClient.ts';
import { createStoryboardSubmitter, screenplayOriginFor, type ScreenplayLink } from './background-creation-client.ts';
import { DirectorJobUnavailable, readDirectorJob, readStorySource } from './director-review.ts';
import './director-review.css';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { ArtActions } from './ComfyArt.tsx';
import { sessionArtUrl } from './artClient.ts';
import type { TextSelection } from './hooks/useTextSelectionDirector.ts';

/** 面板全字段（后端 done payload 已全量下发；视频提示词转写的回传输入） */
interface PanelBrief {
  panel: number; time: string; shot_size: string; angle: string;
  lens_feel: string; camera_support: string; movement: string; subject_relation: string;
  start_frame: string; end_frame: string; fragile_anchors: string;
  canvas: { width: number; height: number; ratio: string };
  camera: string; lighting: string; focus: string;
  positive_prompt: string; positive_prompt_short: string; negative_prompt: string;
  nltags_sentences: string[]; narrative_prompt: string; transition_hint: string;
}
interface ValidationIssue { stage: string; errors: string[]; warnings: string[] }
interface DirectorResult {
  passed: boolean; voice: string; intention: string;
  panels: PanelBrief[];
  sequence: { master_prompt: string; narrative: string; consistency: string; sfx: string } | null;
  humanized: string;
  validation: ValidationIssue[];
  errors: string[];
  warnings: string[];
  markdown: string;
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
interface StageEvent { label: string; detail?: string }

interface DirectorModalProps {
  open: boolean;
  partition?: 'nsf'|'nsfw';
  sessionId: string | null;
  selection: TextSelection | null;
  initialStoryLink?: ScreenplayLink;
  onClose: () => void;
  /** 分镜结果落库后回调（App 刷新会话预览等） */
  onSaved?: () => void;
  onViewScreenplay?: (link: ScreenplayLink) => void;
}

function useDirectorJob<T>(sessionId:string|null,id:string|null,kind:'storyboard'|'video-prompt',
  stages:(s:StageEvent[])=>void,report:(s:string)=>void,finish:(result?:T)=>void) {
  const done=useRef(finish);
  useEffect(()=>{done.current=finish;},[finish]);
  useEffect(()=>{
    if(!sessionId || !id)return;
    const controller=new AbortController(),{signal}=controller;
    let timer:number|undefined;
    const poll=async()=>{
      try{
        const job=await readDirectorJob<T>(authFetch,sessionId,kind,id,signal);
        if(signal.aborted)return;
        stages(job.stages??[]);
        report('');
        if(job.status==='succeeded'&&job.result){done.current(job.result);return;}
        if(job.status!=='running'&&job.status!=='queued'){
          report(job.error || (job.status==='interrupted'?'服务已重启，阶段结果保存在创作任务中。':'任务没有完整结果，请在创作任务中核对。'));
          done.current();return;
        }
      }catch(error){
        if(signal.aborted)return;
        if(error instanceof DirectorJobUnavailable){report(error.message);done.current();return;}
        report('暂时读不到任务进度，正在重试。也可在创作任务中查看。');
      }
      timer=window.setTimeout(()=>void poll(),1500);
    };
    void poll();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[sessionId,id,kind,stages,report]);
}

export function DirectorModal(props: DirectorModalProps) {
  if (!props.open) return null;
  const s=props.selection;
  return <DirectorReview key={JSON.stringify([props.sessionId,props.partition,s?.messageKey,s?.messageId,
    props.initialStoryLink?.id,props.initialStoryLink?.messageId,s?.text])} {...props}/>;
}

function DirectorReview({ sessionId, partition, selection: source, initialStoryLink, onClose, onSaved, onViewScreenplay }: DirectorModalProps) {
  const [original,setOriginal] = useState<{text:string;digest:string}>();
  const selection = source && original ? {...source,text:original.text} : source;
  const [reading,setReading] = useState(!!initialStoryLink);
  const [retry,reread] = useState(0);
  const guard = useRef<AbortController>();
  const submitting = useRef(false);
  const [shots, setShots] = useState(3);
  const [voice, setVoice] = useState('');
  const [workflow, setWorkflow] = useState('');
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [voices, setVoices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [stages, setStages] = useState<StageEvent[]>([]);
  const [result, setResult] = useState<DirectorResult | null>(null);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [storyLink, setStoryLink] = useState<ScreenplayLink | null>();
  const submit = useRef(createStoryboardSubmitter(authFetch));
  // H3 视频提示词（按需旁路）
  const [vpBusy, setVpBusy] = useState(false);
  const [vpStages, setVpStages] = useState<StageEvent[]>([]);
  const [vp, setVp] = useState<VideoPromptResult | null>(null);
  const [vpError, setVpError] = useState('');
  const [vpJobId, setVpJobId] = useState<string | null>(null);
  const [videoLink, setVideoLink] = useState<ScreenplayLink | null>();
  const submitVideo = useRef(createStoryboardSubmitter(authFetch));
  const [copied, setCopied] = useState<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    guard.current = controller;
    return () => controller.abort();
  }, []);
  const linkedId = initialStoryLink?.id, linkedMessage = initialStoryLink?.messageId;
  useEffect(() => {
    if (!linkedId || !linkedMessage || !sessionId || source?.role !== 'assistant' || source.messageId !== linkedMessage) {
      if (initialStoryLink) {setReading(false);setError('无法确认原分镜所在的幕次。');}
      return;
    }
    const link = {id:linkedId,messageId:linkedMessage};
    const controller = new AbortController(), {signal} = controller;
    setReading(true);setError('');setStoryLink(link);
    void (async () => {
      const bound = await readStorySource(authFetch,sessionId,link,signal);
      const job = await readDirectorJob<DirectorResult>(authFetch,sessionId,'storyboard',link.id,signal);
      if (job.status!=='succeeded'||!job.result?.passed||!job.result.panels?.length)
        throw new Error('任务没有完整的分镜，请回创作任务查看。');
      if (signal.aborted) return;
      setOriginal(bound);setResult(job.result);setShots(job.result.panels.length);
    })().catch(e=>{if(!signal.aborted)setError((e as Error).message);})
      .finally(()=>{if(!signal.aborted)setReading(false);});
    return () => controller.abort();
  }, [sessionId,linkedId,linkedMessage,source?.messageId,source?.role,retry]);

  // 工作流注册表（导演之声池 + 工作流列表）
  useEffect(() => {
    if (initialStoryLink) return;
    let alive = true;
    authFetch('/api/storyboard/workflows')
      .then((r) => r.json())
      .then((d: { workflows?: string[]; defaultWorkflow?: string; voices?: string[] }) => {
        if (!alive) return;
        setWorkflows(d.workflows ?? []);
        setVoices(d.voices ?? []);
        setWorkflow(d.defaultWorkflow ?? '');
      })
      .catch(() => { /* 工作流列表拉取失败不阻塞分镜（服务端会回落默认） */ });
    return () => { alive = false; };
  }, []);

  const run = useCallback(async () => {
    if (initialStoryLink || busy || vpBusy || submitting.current || !sessionId || !selection?.text.trim()) return;
    if (result && !window.confirm('重新生成将再次调用模型，原结果可在创作任务中查看。继续吗？')) return;
    submitting.current = true;
    setBusy(true); setError(''); setStages([]); setResult(null); setVp(null); setVpStages([]); setVpError('');
    setStoryLink(undefined); setVideoLink(undefined);
    try {
      const payload = {
        sessionId,
        selectedText: selection.text,
        screenplayOrigin: screenplayOriginFor(selection),
        round: selection.round,
        role: selection.role,
        shots,
        voice: voice || undefined,
        workflow: workflow || undefined,
      };
      const job = await submit.current(payload);
      submitting.current = false;
      setStoryLink(job.screenplayLink);
      setJobId(job.id);
      return;
    } catch (e) {
      submitting.current = false;
      setError((e as Error).message);
    }
    setBusy(false);
  }, [busy, vpBusy, sessionId, selection, shots, voice, workflow,initialStoryLink]);

  useDirectorJob<DirectorResult>(sessionId,jobId,'storyboard',setStages,setError,value=>{
    setResult(value??null);setBusy(false);setJobId(null);
    if(value)onSaved?.();
  });

  /** H3 视频提示词：分镜完成后按需生成（panels 回传，会话上下文提取对白） */
  const runVideoPrompt = useCallback(async () => {
    const signal = guard.current?.signal;
    if (submitting.current || busy || vpBusy || !sessionId || !result?.panels?.length || !signal || signal.aborted) return;
    if (vp && !window.confirm('重新转写 H3 提示词将再次调用模型，原结果仍可在创作任务中查看。继续吗？')) return;
    submitting.current = true;
    setVpBusy(true); setVpError(''); setVpStages([]); setVp(null); setVideoLink(undefined);
    try {
      if(original && storyLink){
        const latest = await readStorySource(authFetch,sessionId,storyLink,signal);
        if(latest.digest!==original.digest || latest.text!==original.text)throw new Error('原选段已变化，请回剧本核对。');
        signal.throwIfAborted();
      }
      const payload = { type: 'video-prompt', sessionId,
        panels: result.panels,
        sequenceSfx: result.sequence?.sfx,
        selectedText: selection?.text,
        screenplayOrigin: screenplayOriginFor(selection),
        round: selection?.round,
      };
      const job = await submitVideo.current(payload);
      submitting.current = false;
      setVideoLink(job.screenplayLink);
      setVpJobId(job.id); return;
    } catch (e) {
      submitting.current = false;
      setVpError((e as Error).message);
    }
    setVpBusy(false);
  }, [busy,vpBusy,sessionId,result,selection,storyLink,original,vp]);

  useDirectorJob<VideoPromptResult>(sessionId,vpJobId,'video-prompt',setVpStages,setVpError,value=>{
    setVp(value??null);setVpBusy(false);setVpJobId(null);
  });

  const tracked = !!screenplayOriginFor(selection);
  const canReviewStory = result?.passed && !result.errors.length && !!result.panels.length;
  const canReviewVideo = vp?.passed && !vp.errors.length && !!vp.prompts.length;
  const download = (): void => {
    // 分镜 markdown + 视频提示词小节拼接（按需生成过才追加）
    const base = result?.markdown ?? '';
    const text = vp?.markdown ? `${base}\n\n---\n\n${vp.markdown}` : base;
    if (!text) return;
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `导演分镜_${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyPrompt = (panel: number, text: string): void => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(panel);
      setTimeout(() => setCopied((c) => (c === panel ? null : c)), 1500);
    }).catch(() => { /* 剪贴板不可用时静默（HTTP 非 https 环境常见） */ });
  };

  const passedErrors = (result?.validation ?? []).flatMap((v) => v.errors).length;
  const passedWarns = (result?.validation ?? []).flatMap((v) => v.warnings).length;

  return (
    <div className="director-modal" role="dialog" aria-modal="true" aria-label="选区导演">
      <div className="director-panel dr-review">
        <div className="director-head">
          <div>
            <h2>选区导演</h2>
            <p className="director-source">
              {selection?.round ? '第 '+selection.round+(selection.role==='assistant'?' 幕':' 轮') : '未指定幕次'}
              {selection?.text && <>　·　{selection.role==='user'?'玩家输入':'正文选段'}　·　{selection.text.length} 字</>}
              {initialStoryLink&&'　·　已保存分镜'}
            </p>
          </div>
          <button className="op-btn" aria-label="最小化" title="最小化" onClick={onClose}>—</button>
        </div>
        {!result && !busy && !initialStoryLink && <div className="dr-before">
          <h3>核对选段</h3>
          <blockquote>{selection?.text.trim() || '请回到正文选择一段文字。'}</blockquote>
          <p>{tracked?'结果会关联到原幕，回填时再核对段落和已有镜头。':'本次没有可关联的已提交正文，结果只保存在创作任务中。'}</p>
          <p>确认后将调用模型，使用选段和会话上下文生成分镜，可能消耗额度。H3 提示词需另行生成。</p>
        </div>}
        {(result||busy)&&<details className="dr-original"><summary>查看原选段</summary>
          <blockquote>{selection?.text}</blockquote></details>}
        <div className="director-bar">
          {!initialStoryLink&&<>
            <label>镜数 <input type="number" min={1} max={30} value={shots} disabled={busy||vpBusy}
              onChange={e=>setShots(Math.max(1,Math.min(30,Math.trunc(Number(e.target.value))||1)))} style={{width:64}}/></label>
            <select aria-label="导演之声" value={voice} disabled={busy||vpBusy} onChange={e=>setVoice(e.target.value)}>
              <option value="">导演之声（自动选择）</option>
              {voices.map(v=><option key={v} value={v}>{v}</option>)}
            </select>
            <select aria-label="导演工作流" value={workflow} disabled={busy||vpBusy} onChange={e=>setWorkflow(e.target.value)}>
              {!workflow&&<option value="">默认工作流</option>}
              {workflows.map(w=><option key={w} value={w}>{w}</option>)}
            </select>
            <button className={result?'':'dr-primary'} onClick={run} disabled={busy||vpBusy||!sessionId||!selection?.text.trim()}>
              {busy?'分镜生成中…':result?'重新生成分镜':'确认生成分镜'}
            </button>
            {!result&&!busy&&<button onClick={onClose}>返回正文</button>}
          </>}
          {reading&&<span role="status">正在核对原幕和分镜…</span>}
          {initialStoryLink&&!reading&&!result&&<button onClick={()=>reread(n=>n+1)}>重新读取</button>}
          {result&&<>
            <button onClick={runVideoPrompt} disabled={!result.panels.length||vpBusy}>
              {vpBusy?'H3 转写中…':vp?'重新生成 H3 提示词':'生成 H3 视频提示词'}
            </button>
            <button onClick={download} disabled={!result.markdown}>下载 .md</button>
            <span role="status" className={`director-status ${canReviewStory && !passedErrors ? 'ok' : ''}`}>
              {result.panels.length} 镜 · {canReviewStory&&!passedErrors?'通过校验':'待核对'} · {passedWarns} 项提示
            </span>
          </>}
        </div>
        {(storyLink||videoLink)&&onViewScreenplay&&!reading&&<div className="director-bar dr-links">
          {storyLink&&<button className={canReviewStory&&!canReviewVideo?'dr-primary':''}
            onClick={()=>onViewScreenplay(storyLink)}>{canReviewStory?'回填分镜到剧本':'回剧本核对素材'}</button>}
          {videoLink&&canReviewVideo&&<button className="dr-primary" onClick={()=>onViewScreenplay(videoLink)}>去剧本直接定稿 H3</button>}
          <small>{vpBusy||busy?'任务在后台继续，可从创作任务重新打开。':
            canReviewVideo?'使用已有提示词，在剧本中预览并确认定稿。':'回填前可核对段落和替换范围。转写 H3 会额外调用模型。'}</small>
        </div>}
        {(storyLink === null || videoLink === null) && <p className="director-warn" role="status">
          {[storyLink === null && '分镜', videoLink === null && '视频提示词'].filter(Boolean).join('、')}未关联到剧本，可在创作任务中查看。
        </p>}
        {error && <p className="director-error">⚠ {error}</p>}

        {result && (result.errors.length > 0 || passedWarns > 0) && (
          <div className="director-val">
            {result.errors.slice(0, 8).map((e, i) => (
              <p key={`e${i}`} className="director-error">✕ {e}</p>
            ))}
            {result.warnings.slice(0, 5).map((w, i) => (
              <p key={`w${i}`} className="director-warn">△ {w}</p>
            ))}
          </div>
        )}

        {stages.length > 0 && (
          <div className="director-stages">
            {stages.map((s, i) => (
              <span key={i} className="stage-chip">{s.label}{s.detail ? `（${s.detail}）` : ''}</span>
            ))}
          </div>
        )}

        {vpStages.length > 0 && (
          <div className="director-stages">
            <span className="stage-chip vp-chip">🎞 视频提示词</span>
            {vpStages.map((s, i) => (
              <span key={i} className="stage-chip">{s.label}{s.detail ? `（${s.detail}）` : ''}</span>
            ))}
          </div>
        )}

        {vpError && <p className="director-error">⚠ {vpError}</p>}

        {vp && (
          <div className="director-vp">
            {vp.speakers.length > 0 && <p className="vp-speakers">🔊 声源名册：{vp.speakers.join(' ｜ ')}</p>}
            {vp.errors.slice(0, 4).map((e, i) => <p key={`ve${i}`} className="director-error">✕ {e}</p>)}
            {vp.warnings.slice(0, 4).map((w, i) => <p key={`vw${i}`} className="director-warn">△ {w}</p>)}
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
          </div>
        )}

        {sessionId && selection?.messageId && result?.panels.map(panel=><div className="art-line" key={panel.panel}>
          <span>镜头 {panel.panel} · {panel.shot_size}</span>
          <ArtActions url={sessionArtUrl(sessionId)} messageId={selection.messageId!} partition={partition} panel={panel}/>
        </div>)}
        {result?.markdown && (
          <div className="director-markdown">
            <MarkdownMessage text={result.markdown} />
          </div>
        )}
      </div>
    </div>
  );
}

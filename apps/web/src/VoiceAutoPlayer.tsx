import React, { useEffect, useRef, useState } from 'react';
import { authFetch } from './authClient.ts';
import { createVoiceClient, type VoicePartition } from './voiceClient.ts';
import { createVoicePlayback } from './voicePlayback.ts';
import { VoicePlaybackFeedback } from './VoicePlaybackFeedback.tsx';

type AutoJob = { id: string; sessionId: string; partition: VoicePartition; status: string;
  errorCode?:string;externalTts?:boolean;playbackOnly?:boolean; readySegments?:number; automatic: true; automaticPosition: number; assetId?: string; renderVersion?:number };
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
type Playback = { play(assetId: string): Promise<void>; pause(): void; resume(): Promise<void>; stop(): void };
type ReviewTarget={jobId:string;assetId:string;heardSegments?:number};
type PlayerState = { active: boolean; paused: boolean; message: string; retryable: boolean; playing?:boolean;skippable?:number;feedbackJob?:ReviewTarget };

function validateJob(value: unknown, sessionId: string, partition: VoicePartition): AutoJob {
  if (!value || typeof value !== 'object') throw new Error('自动配音任务响应无效');
  const job = value as Record<string, unknown>;
  if (job.automatic !== true || !Number.isSafeInteger(job.automaticPosition) || Number(job.automaticPosition) < 1
    || typeof job.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(job.id) || job.sessionId !== sessionId || job.partition !== partition
    || (job.playbackOnly!==undefined&&typeof job.playbackOnly!=='boolean')
    || (job.externalTts!==undefined&&typeof job.externalTts!=='boolean')
    || (job.readySegments!==undefined&&(!Number.isSafeInteger(job.readySegments)||Number(job.readySegments)<0))
    || !['queued', 'running', 'waiting-source', 'waiting-resource', 'waiting-runtime', 'ready', 'failed', 'obsolete'].includes(String(job.status))
    || (job.assetId !== undefined && typeof job.assetId !== 'string')) throw new Error('自动配音任务响应无效');
  if(job.renderVersion!==undefined&&(!Number.isSafeInteger(job.renderVersion)||Number(job.renderVersion)<1))throw new Error('自动配音任务响应无效');
  return job as AutoJob;
}

/** The host owns the timer and audio element. All asynchronous results are fenced by stop(). */
export function createVoiceAutoQueue(fetcher: Fetcher, playback: Playback, sessionId: string,
  partition: VoicePartition, notify: (state: PlayerState) => void) {
  let generation = 0, enabled = false, busy = false, current: AutoJob | null = null;
  let streamPosition=0,played=0,partial=false;
  let playbackReady = false;
  let paused = false;
  let playbackAction = 0;
  let failed: AutoJob | null = null;
  const pending = new Map<number, AutoJob>();
  let cursor = 0;
  async function request(path: string, init?: RequestInit) {
    const response = await fetcher(path, { ...init, cache: 'no-store' });
    if (!response.ok) throw new Error(`自动配音请求失败（${response.status}）`);
    return response.json();
  }
  async function list(after: number) {
    const query = new URLSearchParams({ sessionId, partition, automatic: 'true', after: String(after), limit: '100' });
    const body = await request(`/api/voice/jobs?${query}`);
    if (!body || !Array.isArray(body.jobs) || body.jobs.length > 100) throw new Error('自动配音任务响应无效');
    const jobs = body.jobs.map((job: unknown) => validateJob(job, sessionId, partition)) as AutoJob[];
    let previous = after;
    for (const job of jobs) {
      if (job.automaticPosition <= previous) throw new Error('自动配音顺序无效');
      previous = job.automaticPosition;
    }
    return jobs;
  }
  function state(message: string, retryable = false, finished?:ReviewTarget) {
    const head=pending.keys().next().value;
    notify({ active: enabled,skippable:enabled&&!current?head:undefined, paused, message: paused && !retryable ? '自动播放已暂停，继续后接着播放' : message, retryable,
    playing:!!current,...(finished?{feedbackJob:finished}:{}),...(playbackReady&&current?.renderVersion===10&&!current.externalTts&&!current.playbackOnly&&current.assetId?{feedbackJob:{jobId:current.id,assetId:current.assetId}}:{}) }); }
  function stop() {
    streamPosition=0;played=0;partial=false;
    generation++; playbackAction++; enabled = false; paused = false; busy = false; current = null; failed = null;playbackReady=false;
    playback.stop(); state('自动播放已停止');
  }
  async function enable(futureOnly=false) {
    stop();
    const token = ++generation;
    enabled = true; busy = true; pending.clear(); cursor = 0; state('正在检查自动配音任务…');
    try {
      let jobs: AutoJob[];
      do {
        jobs = await list(cursor);
        if (generation !== token) return;
        // Do not let historical terminal failures block the next reply.
        for (const job of jobs) {
          cursor = job.automaticPosition;
          if (!futureOnly&&!['ready','obsolete','failed'].includes(job.status)) pending.set(job.automaticPosition, job);
        }
      } while (jobs.length === 100);
      state('自动播放已开启，等待新配音');
    } catch (e) {
      if (generation === token) { enabled = false; state(e instanceof Error ? e.message : '无法读取自动配音任务', true); }
    } finally { if (generation === token) busy = false; }
  }
  async function tick() {
    if (!enabled || paused || busy || current || failed?.status === 'ready') return;
    busy = true;
    const token = generation;
    try {
      const jobs = pending.size?[]:await list(cursor);
      if (generation !== token) return;
      for (const job of jobs) { cursor = job.automaticPosition; if (job.status !== 'obsolete') pending.set(job.automaticPosition, job); }
      if (paused) return;
      const next = [...pending.values()].sort((a, b) => a.automaticPosition - b.automaticPosition)[0];
      if (!next) { state('自动播放已开启，等待新配音'); return; }
      const body = await request(`/api/voice/jobs/${encodeURIComponent(next.id)}`);
      if (generation !== token) return;
      const fresh = validateJob(body?.job, sessionId, partition);
      if (fresh.id !== next.id || fresh.automaticPosition !== next.automaticPosition)
        throw new Error('配音任务已变化，请重试');
      pending.set(fresh.automaticPosition, fresh);
      if (paused) return;
      if(fresh.status==='failed'&&fresh.errorCode==='voice-tts-config-changed'){
        pending.delete(fresh.automaticPosition);failed=null;state('底音设置已变化，跳过旧任务');return;
      }
      if (fresh.status === 'obsolete') { pending.delete(fresh.automaticPosition); failed = null; state('较早的配音已失效，等待下一条'); return; }
      if (fresh.status === 'failed' || fresh.status === 'waiting-resource' || fresh.status === 'waiting-runtime') {
        failed = fresh;
        state(fresh.status === 'failed' ? '较早的配音任务失败，重试后继续' : fresh.status === 'waiting-runtime' ? '语音推理已关闭，请在声音控制窗启用' : '较早的配音正在等待资源，可重试', true);
        return;
      }
      failed = null;
      if(streamPosition!==fresh.automaticPosition){streamPosition=fresh.automaticPosition;played=0;}
      if((fresh.status==='running'||played>0)&&Number.isSafeInteger(fresh.readySegments)&&fresh.readySegments!>played){
        current=fresh;partial=true;playbackReady=false;
        state('正在逐句播放');
        await playback.play('/api/voice/jobs/'+encodeURIComponent(fresh.id)+'/segments/'+played+'/audio');
        return;
      }
      if(played>0&&fresh.status==='ready'){
        if(fresh.readySegments!==played)throw new Error('逐句播放进度不一致，请重试');
        const finished=fresh.renderVersion===10&&!fresh.externalTts&&!fresh.playbackOnly&&fresh.assetId
          ?{jobId:fresh.id,assetId:fresh.assetId,heardSegments:played}:undefined;
        pending.delete(fresh.automaticPosition);state('等待下一条配音',false,finished);return;
      }
      if (fresh.status !== 'ready') { state('等待较早的配音任务完成'); return; }
      if (!fresh.assetId) throw new Error('配音任务已变化，请重试');
      partial=false;current = fresh;playbackReady=false;
      state('正在自动播放');
      await playback.play(fresh.assetId);
      if(generation===token&&current===fresh){playbackReady=true;state('正在自动播放');}
    } catch (e) {
      if (generation === token) { failed = current; current = null; state(e instanceof Error ? e.message : '自动播放失败', true); }
    } finally { if (generation === token) busy = false; }
  }
  async function skip(position:number) {
    if(!enabled||busy||current||position!==pending.keys().next().value)return;
    pending.delete(position);failed=null;partial=false;played=0;streamPosition=0;
    playback.stop();state('已跳过本条，配音仍保留在工坊');
    await tick();
  }
  async function retry() {
    if (!enabled) { await enable(); return; }
    if (busy) return;
    const token = generation;
    busy = true;
    try {
      if (failed?.status === 'failed' || failed?.status === 'waiting-resource' || failed?.status === 'waiting-runtime') {
        const body = await request(`/api/voice/jobs/${encodeURIComponent(failed.id)}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if(generation!==token)return;
        const job = validateJob(body?.job, sessionId, partition);
        if (job.id !== failed.id || job.automaticPosition !== failed.automaticPosition) throw new Error('配音任务响应无效');
        if (generation === token) pending.set(job.automaticPosition, job);
      }
      if (generation === token) { failed = null; state('正在等待自动配音'); }
    } catch (e) { if (generation === token) state(e instanceof Error ? e.message : '重试失败', true); }
    finally { if (generation === token) busy = false; }
    if (generation === token) await tick();
  }
  function ended() { if (!enabled || !current) return; playbackAction++; if(partial){played++;partial=false;}else pending.delete(current.automaticPosition); current = null;playbackReady=false; playback.stop(); state('等待下一条配音'); void tick(); }
  function audioError() { if (!enabled || !current) return; playbackAction++; failed = current; current = null;playbackReady=false; playback.stop(); state('音频播放失败，请重试', true); }
  function pause() { if (!enabled) return; playbackAction++; paused = true; playback.pause(); state('自动播放已暂停'); }
  async function resume() {
    if (!enabled || !paused) return;
    const token = generation, action = ++playbackAction; paused = false;
    try {
      if (current) { await playback.resume(); if (token === generation && action === playbackAction) state('正在自动播放'); }
      else { state('等待下一条配音'); await tick(); }
    } catch (e) { if (token === generation && action === playbackAction) { paused = true; state(e instanceof Error ? e.message : '继续播放失败，请重试', true); } }
  }
  function audioPaused() { if (enabled && current) { playbackAction++; paused = true; playback.pause(); state('自动播放已暂停'); } }
  function audioPlaying() { if (enabled && current) { playbackAction++; paused = false; state('正在自动播放'); } }
  return { enable, tick, retry, skip, stop, pause, resume, ended, audioError, audioPaused, audioPlaying };
}

// A tiny silent WAV unlocks this audio element synchronously inside the user's click gesture.
const SILENCE = 'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';

export function VoiceAutoPlayer({ sessionId, partition, version }: {
  sessionId: string | null; partition: VoicePartition; version?: string | number | null;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const queue = useRef<ReturnType<typeof createVoiceAutoQueue> | null>(null);
  const [state, setState] = useState<PlayerState>({ active: false, paused: false, message: '自动播放未开启', retryable: false });
  const [feedbackTarget,setFeedbackTarget]=useState<ReviewTarget|null>(null);

  useEffect(() => {
    if (!sessionId || !audio.current) { setState({ active: false, paused: false, message: '请选择会话', retryable: false }); return; }
    const element = audio.current;
    const playback = createVoicePlayback(async key=>{
      if(!key.startsWith('/api/voice/jobs/'))return createVoiceClient(authFetch).asset(key);
      const response=await authFetch(key);
      if(!response.ok)throw new Error('朗读片段已过期');
      return response.blob();
    }, element);
    setFeedbackTarget(null);
    const instance = createVoiceAutoQueue(authFetch, playback, sessionId, partition, next=>{setState(next);
      if(next.feedbackJob)setFeedbackTarget(previous=>previous?.jobId===next.feedbackJob!.jobId&&previous.assetId===next.feedbackJob!.assetId?previous:next.feedbackJob!);
      else if(!next.active||next.playing||next.retryable)setFeedbackTarget(null);
    });
    queue.current = instance;
    const onEnded = () => { if(playback.ownsSource()&&element.ended)instance.ended(); };
    const onError = () => { if(playback.ownsSource()&&element.error)instance.audioError(); };
    const onPause = () => { if (playback.ownsSource() && element.paused && !element.ended) instance.audioPaused(); };
    const onPlay = () => { if(playback.ownsSource()&&!element.paused)instance.audioPlaying(); };
    element.addEventListener('ended', onEnded); element.addEventListener('error', onError);
    element.addEventListener('pause', onPause); element.addEventListener('play', onPlay);
    const timer = window.setInterval(() => void instance.tick(), 1500);
    setState({ active: false, paused: false, message: '自动播放未开启', retryable: false });
    return () => { window.clearInterval(timer); element.removeEventListener('ended', onEnded); element.removeEventListener('error', onError); element.removeEventListener('pause', onPause); element.removeEventListener('play', onPlay); instance.stop(); queue.current = null; };
  }, [sessionId, partition, version]);

  async function enable(futureOnly=false) {
    const element = audio.current, instance = queue.current;
    if (!element || !instance) return;
    element.src = SILENCE;
    try { await element.play(); if (queue.current !== instance) return; element.pause(); element.removeAttribute('src'); element.load(); await instance.enable(futureOnly); }
    catch { if(queue.current===instance)setState({ active: false, paused: false, message: '浏览器未允许播放，请再次点击启用', retryable: true }); }
  }
  return <section aria-label="自动配音播放器">
    <audio ref={audio} controls aria-label="自动配音音频" />
    {feedbackTarget&&sessionId&&<VoicePlaybackFeedback key={JSON.stringify([sessionId,partition,feedbackTarget.jobId,feedbackTarget.assetId])} audio={audio} jobId={feedbackTarget.jobId} assetId={feedbackTarget.assetId} heardSegments={feedbackTarget.heardSegments} scopeKey={`${sessionId}:${partition}`} sessionId={sessionId} partition={partition} />}
    {!state.active ? <button type="button" disabled={!sessionId} onClick={() => void enable()}>启用自动播放</button>
      : <button type="button" onClick={() => queue.current?.stop()}>停止自动播放</button>}
    {state.active && <button type="button" onClick={() => state.paused ? void queue.current?.resume() : queue.current?.pause()}>{state.paused ? '继续播放' : '暂停播放'}</button>}
    {state.skippable!==undefined&&<button type="button" onClick={()=>void queue.current?.skip(state.skippable!)}>跳过本条</button>}
    {!state.active&&<button type="button" disabled={!sessionId} onClick={()=>void enable(true)}>只听之后的新回复</button>}
    {state.retryable && state.active && <button type="button" onClick={() => void queue.current?.retry()}>重试</button>}
    <span role="status"> {state.message}</span>
  </section>;
}

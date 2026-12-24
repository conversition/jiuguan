import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ScriptReference, ScriptSourceShot } from '../../packages/core/public/screenplay.ts';
import { creativeDigest } from './director-creative-contract.ts';
import type { DirectorCreativeService } from './director-creative-service.ts';
import { assertSequencePlan, renderDirectorStoryboard, type SequencePlan } from './director-sequence-plan.ts';
import type { StoryboardBackgroundJobs } from './storyboard-background-jobs.ts';

interface ArtifactSource {
  kind: 'storyboard' | 'video-prompt' | 'creative';
  id: string;
  owner: string;
  messageId: number;
  sourceDigest: string;
  partition?: 'nsf' | 'nsfw';
  expectedShots?: number;
}
interface ArtifactCollection {
  state: 'pending' | 'ready' | 'unavailable';
  items: ScriptReference[];
}

// The background service records a resolved job even when the director's own
// validation failed. Read only its validated public fields, never partials or
// the download markdown (which also contains the original selection).
const done = z.object({ type: z.literal('done'), passed: z.literal(true), errors: z.array(z.never()) });
const shotNumber = z.number().int().positive();
const nonblank = z.string().trim().min(1);
const storyboard = done.extend({
  intention: z.string().optional(),
  panels: z.array(z.object({
    panel: shotNumber, time: z.string(), shot_size: nonblank, movement: z.string(),
    start_frame: z.string(), end_frame: z.string(), narrative_prompt: nonblank,
    angle: z.string().optional(), camera: z.string().optional(), subject_relation: z.string().optional(),
  })).min(1).max(30),
});

const video = done.extend({
  prompts: z.array(z.object({
    panel: shotNumber, target_duration: z.number().positive(),
    english_prompt: nonblank, chinese_translation: z.string().optional(),
  })).min(1).max(30),
});

// Read only explicit timing. E.g. "2.5s" and "0–2.5 秒" are equivalent,
// while an unlabelled number or a reversed interval does not define a length.
function panelTime(time: string): number | undefined {
  const m = /^(?:(\d{1,6}(?:\.\d+)?)\s*(ms|毫秒|s|秒)?\s*[-–—~至]\s*)?(\d{1,6}(?:\.\d+)?)\s*(ms|毫秒|s|秒)$/iu.exec(time.trim());
  if (!m) return;
  const factor = (unit: string) => /^(?:ms|毫秒)$/iu.test(unit) ? 1 : 1000;
  const ms = Math.round(Number(m[3]) * factor(m[4]!) - Number(m[1] ?? 0) * factor(m[2] ?? m[4]!));
  return ms > 0 && ms <= 600000 ? ms : undefined;
}

function boardShots(data: z.infer<typeof storyboard>): ScriptSourceShot[] {
  return data.panels.map(p => ({
    panel: p.panel, durationMs: panelTime(p.time),
    summary: [p.start_frame, p.end_frame].filter(Boolean).join(' → ') || p.narrative_prompt,
    action: p.narrative_prompt,
    camera: [p.shot_size, p.angle, p.movement, p.camera].filter(Boolean).join(' · '),
    blocking: p.subject_relation?.trim() || undefined,
  }));
}

// Read the H3 envelope without reformatting the archived prompt itself. VP5
// allows prompts without a [Shot 1] marker and does not require quoted values.
function h3Fields(prompt: string) {
  const fields = [...prompt.matchAll(/["']?\b(integrated_multimodal_description|overall_soundscape|non_diegetic_music)\b["']?\s*[:：]\s*/gu)];
  if (fields.length !== 3 || fields[0]![1] !== 'integrated_multimodal_description' ||
      fields[1]![1] !== 'overall_soundscape' || fields[2]![1] !== 'non_diegetic_music') return;
  const parts = fields.map((f, i) => prompt.slice(f.index + f[0].length, fields[i + 1]?.index)
    .trim().replace(/[,}]\s*$/u, '').trim().replace(/^"([\s\S]*)"$/u, '$1').trim());
  if (parts.every(Boolean)) return { description: parts[0]!, sound: parts[1]!, music: parts[2]! };
}

/** Recheck archived video prompts at the direct-commit boundary. A job's
 * passed flag alone does not prove its public fields survived archival. */
export function validDirectorH3(prompt: string, durationMs: number): boolean {
  if (!Number.isSafeInteger(durationMs) || durationMs < 4000 || durationMs > 15000 ||
      typeof prompt !== 'string' || prompt.length > 7000 || !h3Fields(prompt)) return false;
  let start: number | undefined;
  for (const tag of prompt.matchAll(/<\/?d>/gu)) {
    if (tag[0] === '<d>') {
      if (start !== undefined) return false;
      start = tag.index + 3;
    } else {
      if (start === undefined || !prompt.slice(start, tag.index).includes('[中文]')) return false;
      start = undefined;
    }
  }
  return start === undefined && (!prompt.includes('<d>') || /\(S\d+\)/u.test(prompt));
}

function videoShots(data: z.infer<typeof video>): ScriptSourceShot[] | undefined {
  const shots: ScriptSourceShot[] = [];
  for (const p of data.prompts) {
    const durationMs = Math.round(p.target_duration * 1000);
    if (p.target_duration < 4 || p.target_duration > 15 || !validDirectorH3(p.english_prompt, durationMs)) return;
    const { description, sound, music } = h3Fields(p.english_prompt)!;
    shots.push({panel: p.panel, durationMs, prompt: p.english_prompt,
      summary: p.chinese_translation?.trim() || description,
      sound: /^N\/A$/iu.test(music) ? sound : sound + '\n' + music});
  }
  return shots;
}

function planShots(plan: SequencePlan): ScriptSourceShot[] {
  const actions = new Map(plan.actionUnits.map(a => [a.id, a]));
  const cues = [...plan.audio].sort((a, b) => a.startMs - b.startMs);
  const position = (p: {x: number; y: number}) => '(' + Math.round(p.x * 100) + '%, ' + Math.round(p.y * 100) + '%)';
  return plan.shots.map((shot, i) => {
    const end = shot.startMs + shot.durationMs;
    const blocking = shot.figures.map(f => [
      f.label + ' ' + position(f.from) + ' → ' + position(f.to), '视线 ' + position(f.gaze),
      f.posture && (f.posture === 'standing' ? '站姿' : '坐姿'),
      f.gesture && (f.gesture === 'reach' ? '伸手' : '防护'),
      f.handMotion && '手部 ' + position(f.handMotion.from) + ' → ' + position(f.handMotion.to),
    ].filter(Boolean).join('，'));
    const action = [...new Set(shot.actionRefs)].map(id => {
      const a = actions.get(id)!;
      const participants = shot.figures.filter(f => a.participants.includes(f.id)).map(f => f.label);
      return (participants.length ? participants.join('、') + ' · ' : '') +
        [a.start, a.movement, a.end].join(' → ') + '（' + a.performance + '）';
    });
    // A cue spanning a cut appears in both shots with local, clipped times.
    const sound = cues.filter(c => c.startMs < end && c.startMs + c.durationMs > shot.startMs)
      .map(c => Math.max(0, c.startMs - shot.startMs) + '–' +
        (Math.min(end, c.startMs + c.durationMs) - shot.startMs) + ' ms · ' + c.description);
    return {
      panel: i + 1, durationMs: shot.durationMs, summary: shot.purpose + ' · ' + shot.visible,
      camera: shot.composition + ' · ' + shot.camera,
      blocking: ['姿态 · ' + shot.pose, '出入画 · ' + shot.entryExit, '视线 · ' + shot.gaze, ...blocking].join('\n'),
      action: action.join('\n') || undefined, sound: sound.join('\n') || undefined,
    };
  });
}

function collectPlan(input: ArtifactSource, creative: Pick<DirectorCreativeService, 'read'>): ArtifactCollection {
  // read() checks current source proofs, permissions and parent lineage.
  const { session, version, artifacts, continuityStatus } = creative.read(input.owner, input.id);
  const { source } = version;
  const message = source.messages.find(m => m.messageId === input.messageId && m.role === 'assistant');
  if (session.id !== input.id || session.ownerSessionId !== input.owner || source.sessionId !== input.owner
      || session.partition !== source.partition || (input.partition && input.partition !== source.partition)
      || session.activeRevision !== version.revision || continuityStatus !== 'current' || session.status === 'cancelled'
      || !message || source.firstRound !== message.round || source.lastRound !== message.round
      || message.digest !== creativeDigest(message.content)
      || input.sourceDigest !== 'sha256:' + createHash('sha256').update(message.content).digest('hex'))
    return { state: 'unavailable', items: [] };
  const plans = artifacts.filter(item => item.kind === 'plan');
  // Material review and choosing a treatment precede the plan. The project
  // can be paused during either step and later resumed in another tab.
  if (!plans.length && session.status !== 'failed') return { state: 'pending', items: [] };
  const artifact = plans[0];
  if (plans.length !== 1 || !artifact || artifact.state !== 'current' || artifact.revision !== version.revision
      || artifact.digest !== creativeDigest(artifact.payload)) return { state: 'unavailable', items: [] };
  const plan = assertSequencePlan(artifact.payload, source, session.policy);
  const text = [
    renderDirectorStoryboard(plan),
    ...plan.actionUnits.map(unit => `动作 · ${unit.start} → ${unit.movement} → ${unit.end}（${unit.performance}）`),
    ...plan.audio.map(cue => `声音 · ${cue.startMs}–${cue.startMs + cue.durationMs} ms · ${cue.description}`),
  ].join('\n');
  return { state: 'ready', items: [{
    id: `creative:${session.id}:${version.revision}:${artifact.id}`,
    title: `改编创作 · 第 ${version.revision} 版 · ${plan.shots.length} 镜`, text,
    shots: planShots(plan),
  }] };
}

/** Resolve an existing server-side selection binding. Never infer the message
 * from the currently open act or the most recently completed job. */
export function collectScreenplayArtifacts(
  input: ArtifactSource, jobs: Pick<StoryboardBackgroundJobs, 'get'>,
  creative?: Pick<DirectorCreativeService, 'read'> | null,
): ArtifactCollection {
  try {
    if (input.kind === 'creative') return creative ? collectPlan(input, creative) : { state: 'unavailable', items: [] };
    const job = jobs.get(input.id, input.owner);
    if (!job || job.id !== input.id || job.kind !== input.kind || job.sessionId !== input.owner)
      return { state: 'unavailable', items: [] };
    if (job.status === 'running') return { state: 'pending', items: [] };
    if (job.status !== 'succeeded' || job.error) return { state: 'unavailable', items: [] };
    const result = input.kind === 'storyboard' ? storyboard.parse(job.result) : video.parse(job.result);
    const shots = 'panels' in result ? result.panels : result.prompts;
    shots.sort((a, b) => a.panel - b.panel);
    if ((input.expectedShots !== undefined && input.expectedShots !== shots.length)
        || shots.some((shot, i) => i > 0 && shot.panel === shots[i - 1]!.panel)
        || ('panels' in result && shots.some((shot, i) => shot.panel !== i + 1)))
      return { state: 'unavailable', items: [] };
    const title = ('panels' in result ? '选区导演' : 'MiniMax H3') + ` · ${shots.length} 镜`;
    const lines = 'panels' in result
      ? [result.intention, ...result.panels.map(p => [
          [`镜 ${p.panel}`, p.time, p.shot_size, p.movement].filter(Boolean).join(' · '),
          [p.start_frame, p.end_frame].filter(Boolean).join(' → '), p.narrative_prompt,
        ].filter(Boolean).join('\n'))]
      : result.prompts.map(p => [`镜 ${p.panel} · ${p.target_duration}s`, p.english_prompt, p.chinese_translation]
          .filter(Boolean).join('\n'));
    const structured = 'panels' in result ? boardShots(result) : videoShots(result);
    return { state: 'ready', items: [{ id: `${job.kind}:${job.id}`, title,
      text: lines.filter(Boolean).join('\n\n'), ...(structured ? { shots: structured } : {}) }] };
  } catch {
    // Revoked, stale, missing or corrupt optional work must not block rehearsal.
    return { state: 'unavailable', items: [] };
  }
}

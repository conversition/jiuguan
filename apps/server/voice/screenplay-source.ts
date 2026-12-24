import {interpretCue} from '../../../packages/core/public/voice-performance.ts';
import {createHash} from 'node:crypto';
import {byPerformanceTime, type ScriptBeat, type ScreenplayAct} from '../../../packages/core/public/screenplay.ts';
import type {ExpressionPlanV2, ExpressionEmotionV2, ExpressionDeliveryV2} from './expression-plan-v2.ts';
import {resolveCharacter, type VoiceCharacter, type VoicePauseAfterMs, type VoicePlan} from './planner.ts';
import {extractVoiceText} from './text.ts';

export type VoiceScreenplayRef = Pick<ScreenplayAct, 'sourceDigest' | 'revision'>;
export type VoiceScreenplayScene = VoiceScreenplayRef & { paragraphs: readonly ScriptBeat[] };
type SpokenBeat = {
  id: string; speaker: string | null; text: string; pauseAfterMs: VoicePauseAfterMs;
  emotion: ExpressionEmotionV2 | null; delivery: ExpressionDeliveryV2 | null;
};
export type VoiceScreenplay = VoiceScreenplayRef & { lines: SpokenBeat[] };

/** Only a reference may cross the network. Resolve lines from the saved scene. */
export function voiceScreenplayRequest(input: URLSearchParams | Record<string, unknown>): {screenplay?:VoiceScreenplayRef} {
  let ref: unknown;
  if (input instanceof URLSearchParams) {
    if (input.has('screenplay')) throw new Error('voice-request-invalid');
    if (!input.has('screenplayDigest') && !input.has('screenplayRevision')) return {};
    if (input.getAll('screenplayDigest').length !== 1 || input.getAll('screenplayRevision').length !== 1
      || !/^[1-9]\d*$/u.test(input.get('screenplayRevision')!)) throw new Error('voice-request-invalid');
    ref = {sourceDigest: input.get('screenplayDigest'), revision: Number(input.get('screenplayRevision'))};
  } else {
    if (Object.hasOwn(input,'screenplayDigest') || Object.hasOwn(input,'screenplayRevision')) throw new Error('voice-request-invalid');
    if (!Object.hasOwn(input, 'screenplay')) return {};
    ref = input.screenplay;
  }
  if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).length !== 2
    || !('sourceDigest' in ref) || typeof ref.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(ref.sourceDigest)
    || !('revision' in ref) || typeof ref.revision !== 'number' || !Number.isSafeInteger(ref.revision) || ref.revision < 1)
    throw new Error('voice-request-invalid');
  return {screenplay: {sourceDigest: ref.sourceDigest, revision: ref.revision}};
}

/** Cues are hints for reference selection only. Arbitrary stage directions and
 * speaker labels never enter the spoken stream or any provider prompt. */
function expression(cue: string): Pick<SpokenBeat, 'emotion'|'delivery'> {
  const {emotion,delivery}=interpretCue(cue);
  return {emotion, delivery};
}

export function projectScreenplay(scene: VoiceScreenplayScene) {
  const spoken = scene.paragraphs.filter(beat => beat.kind === 'dialogue' || beat.kind === 'narration')
    .sort(byPerformanceTime);
  if (!spoken.length) throw new Error('voice-text-empty');
  const lines: SpokenBeat[] = spoken.map((beat, index) => {
    const following = spoken[index+1];
    const gap = following ? Math.max(following.startMs - beat.startMs - beat.durationMs,interpretCue(beat.cue).pauseMs) : 0;
    return {
      id: beat.id, speaker: beat.kind === 'dialogue' ? beat.speaker.trim() : null,
      text: extractVoiceText(beat.text).replace(/[\r\n]+/gu, ' '), ...expression(beat.cue),
      // The existing reader supports four pause targets, not exact audio sync.
      pauseAfterMs: gap >= 500 ? 650 : gap >= 265 ? 350 : gap >= 90 ? 180 : 0,
    };
  });
  const text = lines.map(line => line.text).join('\n\n');
  const screenplay = {sourceDigest: scene.sourceDigest, revision: scene.revision, lines};
  const digest = 'screenplay:v1:' + createHash('sha256').update(JSON.stringify(screenplay)).digest('hex');
  return {text, digest, screenplay};
}

/** Reuse the explicit script cast path, without encoding text as markup.
 * Ambiguous aliases resolve to the fallback reader, never a guessed character. */
export function screenplayPlan(screenplay: VoiceScreenplay, characters: readonly VoiceCharacter[], indexes?: readonly number[]) {
  const lines = indexes ? indexes.map(i => screenplay.lines[i]!) : screenplay.lines;
  if (!lines.length || lines.some(line => !line)) throw new Error('voice-selection-invalid');
  const plan: VoicePlan = {mode:'gal', text:'', spans:[]};
  const v2: ExpressionPlanV2 = {version:2, text:'', spans:[]};
  for (const [index, line] of lines.entries()) {
    const characterId = line.speaker ? resolveCharacter(line.speaker, characters) : null;
    const uncertain = line.speaker !== null && !characterId;
    const last = index === lines.length - 1;
    const start = plan.text.length;
    plan.text += line.text + (last ? '' : '\n\n');
    const base = {start, end:plan.text.length, characterId, uncertain, pauseAfterMs:last ? 0 as const : line.pauseAfterMs};
    v2.spans.push({...base, emotion:line.emotion, delivery:line.delivery});
    const delivery = line.delivery === 'whisper' || line.delivery === 'gentle' ? line.delivery
      : line.emotion === 'happy' ? 'excited' : line.emotion ?? undefined;
    plan.spans.push({...base, kind:characterId ? 'character' : 'narrator', ...(delivery ? {delivery} : {})});
  }
  v2.text = plan.text;
  return {plan, v2};
}

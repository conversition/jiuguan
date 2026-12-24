import { parseGalInfaceScene } from '../../../packages/core/public/gal.ts';
import { extractVoiceText } from './text.ts';

/** Offsets are UTF-16 offsets in `text`, the sanitized playable projection, not raw markup. */
export interface VoiceCharacter { id: string; name: string; aliases?: readonly string[] }
export const VOICE_DELIVERIES = ['neutral', 'gentle', 'whisper', 'excited', 'sad', 'angry'] as const;
export type VoiceDelivery = typeof VOICE_DELIVERIES[number];
/** Target gap to the next span, including natural silence already present in audio. */
export const VOICE_PAUSES_MS = [0, 180, 350, 650] as const;
export type VoicePauseAfterMs = typeof VOICE_PAUSES_MS[number];
export interface VoiceSpan { start: number; end: number; characterId: string | null; kind: 'character' | 'narrator'; uncertain: boolean; delivery?: VoiceDelivery; pauseAfterMs?: VoicePauseAfterMs }
export interface VoicePlan { text: string; spans: VoiceSpan[]; mode: 'gal' | 'model' | 'narrator' | 'rules';
  metadata?: { requested: 'model' | 'rules'; used: 'model' | 'rules' | 'gal'; fallbackReason?: string };
}
export type VoicePlannerModel = (input: { text: string; characters: readonly VoiceCharacter[] }) => Promise<unknown>;
export interface VoicePlannerInput { raw: string; characters: readonly VoiceCharacter[]; planner?: VoicePlannerModel; plannerMode?: 'model' | 'rules'; preserveUncertainDelivery?: boolean }

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
function validCharacters(characters: readonly VoiceCharacter[]): void {
  if (!Array.isArray(characters) || characters.length > 256) throw new Error('voice-plan-characters-invalid');
  const ids = new Set<string>();
  for (const c of characters) {
    if (!c || typeof c.id !== 'string' || !idPattern.test(c.id) || ids.has(c.id) || typeof c.name !== 'string' || !c.name.trim() || c.name.length > 200 || (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.length > 32 || c.aliases.some((a: unknown) => typeof a !== 'string' || !a.trim() || a.length > 200)))) throw new Error('voice-plan-characters-invalid');
    ids.add(c.id);
  }
}
function safeBoundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  if (offset === 0 || offset === text.length) return true;
  const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
function normalizeName(name: string) { return name.normalize('NFKC').trim().toLocaleLowerCase(); }
export function resolveCharacter(name: string, chars: readonly VoiceCharacter[]): string | null {
  const target = normalizeName(name);
  const matches = chars.filter(c => [c.name, ...(c.aliases ?? [])].some(candidate => normalizeName(candidate) === target));
  return matches.length === 1 ? matches[0]!.id : null;
}

/** Validate the whole model response; reject gaps, overlaps and surrogate splits. */
export function validateModelVoiceSpans(text: string, value: unknown, chars: readonly VoiceCharacter[], options: { preserveUncertainDelivery?: boolean } = {}): VoiceSpan[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4096) return null;
  const allowed = new Set(chars.map(c => c.id)); let at = 0; const out: VoiceSpan[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const s = item as Record<string, unknown>;
    if (Object.keys(s).some(key => !['start', 'end', 'characterId', 'confidence', 'delivery', 'pauseAfterMs'].includes(key))
      || (s.delivery !== undefined && !VOICE_DELIVERIES.includes(s.delivery as VoiceDelivery))
      || (s.pauseAfterMs !== undefined && !VOICE_PAUSES_MS.includes(s.pauseAfterMs as VoicePauseAfterMs))) return null;
    if (s.start !== at || typeof s.end !== 'number' || s.end <= at || !safeBoundary(text, at) || !safeBoundary(text, s.end) || (s.characterId !== null && (typeof s.characterId !== 'string' || !allowed.has(s.characterId))) || typeof s.confidence !== 'number' || !Number.isFinite(s.confidence) || s.confidence < 0 || s.confidence > 1) return null;
    const characterId = s.confidence >= 0.75 && typeof s.characterId === 'string' ? s.characterId : null;
    out.push({ start: at, end: s.end, characterId, kind: characterId ? 'character' : 'narrator', uncertain: s.confidence < 0.75,
      ...(s.delivery === undefined ? {} : { delivery: s.confidence < 0.75 && !options.preserveUncertainDelivery ? 'neutral' : s.delivery as VoiceDelivery }),
      ...(s.pauseAfterMs === undefined ? {} : { pauseAfterMs: s.pauseAfterMs as VoicePauseAfterMs }) });
    at = s.end;
  }
  return at === text.length ? out : null;
}

function narrator(text: string): VoicePlan { return { text, mode: 'narrator', spans: [{ start: 0, end: text.length, characterId: null, kind: 'narrator', uncertain: true }] }; }

/** Revalidate a persisted host plan against the same playable text and cast snapshot. */
export function validateVoicePlan(value: unknown, expectedText: string, characters: readonly VoiceCharacter[]): VoicePlan | null {
  try { validCharacters(characters); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const plan = value as Record<string, unknown>;
  if (Object.keys(plan).some(key => !['text', 'spans', 'mode', 'metadata'].includes(key))
    || typeof expectedText !== 'string' || !expectedText || plan.text !== expectedText
    || !['gal', 'model', 'narrator', 'rules'].includes(plan.mode as string)
    || !Array.isArray(plan.spans) || !plan.spans.length || plan.spans.length > 4096) return null;
  const ids = new Set(characters.map(c => c.id)); let at = 0;
  for (const item of plan.spans) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const span = item as Record<string, unknown>;
    if (Object.keys(span).some(key => !['start', 'end', 'characterId', 'kind', 'uncertain', 'delivery', 'pauseAfterMs'].includes(key))
      || span.start !== at || typeof span.end !== 'number' || span.end <= at
      || !safeBoundary(expectedText, at) || !safeBoundary(expectedText, span.end)
      || (span.characterId !== null && (typeof span.characterId !== 'string' || !ids.has(span.characterId)))
      || span.kind !== (span.characterId === null ? 'narrator' : 'character') || typeof span.uncertain !== 'boolean'
      || (span.delivery !== undefined && !VOICE_DELIVERIES.includes(span.delivery as VoiceDelivery))
      || (span.pauseAfterMs !== undefined && !VOICE_PAUSES_MS.includes(span.pauseAfterMs as VoicePauseAfterMs))) return null;
    at = span.end;
  }
  if (at !== expectedText.length) return null;
  if (plan.metadata !== undefined) {
    if (!plan.metadata || typeof plan.metadata !== 'object' || Array.isArray(plan.metadata)) return null;
    const meta = plan.metadata as Record<string, unknown>;
    if (Object.keys(meta).some(key => !['requested', 'used', 'fallbackReason'].includes(key))
      || !['model', 'rules'].includes(meta.requested as string) || !['model', 'rules', 'gal'].includes(meta.used as string)
      || (meta.used === 'model' && plan.mode !== 'model') || (meta.used === 'gal' && plan.mode !== 'gal')
      || (meta.used === 'rules' && !['rules', 'narrator'].includes(plan.mode as string))
      || (meta.fallbackReason !== undefined && (meta.used !== 'rules' || typeof meta.fallbackReason !== 'string'
        || !/^voice-director-[a-z-]{1,64}$/u.test(meta.fallbackReason)))) return null;
  }
  return value as VoicePlan;
}

/**
 * For GAL, build a deterministic sanitized projection using the shared parser.
 * Ordinary prose is annotated once by an optional injected planner. Model output
 * contains offsets and stable IDs only; no supplied model text is ever rendered.
 */
export async function planVoicePerformance(input: VoicePlannerInput): Promise<VoicePlan> {
  validCharacters(input.characters);
  if (typeof input.raw !== 'string' || input.raw.length > 100_000) throw new Error('voice-text-invalid');
  const matches = [...input.raw.matchAll(/<gal_inface>[\s\S]*?<\/gal_inface>/giu)];
  if (/<\/?gal_inface\b/iu.test(input.raw)) {
    let cursor = 0; const pieces: { text: string; characterId: string | null; uncertain: boolean }[] = [];
    const addOutside = (text: string) => {
      if (!text.trim()) return;
      if(/<\/?(?!(?:think|thinking|analysis|era_data|updatevariables?|update_variables|style|script)\b)[a-z]/iu.test(text))throw new Error('voice-gal-invalid');
      try { const sanitized = extractVoiceText(text); pieces.push({ text: sanitized, characterId: null, uncertain: false }); }
      catch (error) { if (!(error instanceof Error) || error.message !== 'voice-text-empty') throw error; }
    };
    for (const match of matches) {
      const index = match.index!; addOutside(input.raw.slice(cursor, index));
      // The core line parser skips comment starts, not multi-line comment bodies.
      // Strip complete comments first and reject malformed/nested scene markers.
      const block = match[0].replace(/<!--[\s\S]*?-->/gu, '');
      const inner = block.replace(/^<gal_inface>|<\/gal_inface>$/giu, '');
      if (/<!--|-->|<\/?gal_inface\b/iu.test(inner)) throw new Error('voice-gal-invalid');
      const scene = parseGalInfaceScene(block);
      if (!scene.present || scene.warnings.length) throw new Error('voice-gal-invalid');
      for (const item of scene.instructions) {
        if (item.kind !== 'line') continue;
        const text = extractVoiceText(item.text);
        const characterId = item.role === 'char' ? resolveCharacter(item.speaker, input.characters) : null;
        pieces.push({ text, characterId, uncertain: item.role !== 'narration' && !characterId });
      }
      cursor = index + match[0].length;
    }
    addOutside(input.raw.slice(cursor));
    if (!matches.length || !pieces.length) throw new Error('voice-gal-invalid');
    let text = ''; const spans: VoiceSpan[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!; const start = text.length;
      text += piece.text + (i + 1 < pieces.length ? '\n' : '');
      spans.push({ start, end: text.length, characterId: piece.characterId, kind: piece.characterId ? 'character' : 'narrator', uncertain: piece.uncertain });
    }
    return { text, spans, mode: 'gal' };
  }
  const text = extractVoiceText(input.raw);
  if (!input.planner) return narrator(text);
  try {
    const result = await input.planner({ text, characters: input.characters });
    const spans = validateModelVoiceSpans(text, result, input.characters, { preserveUncertainDelivery: input.preserveUncertainDelivery });
    return spans ? { text, spans, mode: input.plannerMode ?? 'model' } : narrator(text);
  } catch { return narrator(text); }
}

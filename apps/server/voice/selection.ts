import type { VoicePlan } from './planner.ts';

export interface VoiceSelection { digest: string; paragraphs: number[] }

/** Paragraphs refer to the server's playable text, never client-supplied prose. */
export function voiceParagraphs(text: string) {
  return [...text.matchAll(/[^\r\n]+/gu)].flatMap(match => {
    const trimmed = match[0].trim();
    if (!trimmed) return [];
    const start = match.index! + match[0].indexOf(trimmed);
    return [{text:trimmed,start,end:start+trimmed.length}];
  }).map((paragraph,index) => ({index,...paragraph}));
}

export function normalizeVoiceSelection(value: unknown): VoiceSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('voice-selection-invalid');
  const input = value as Record<string,unknown>;
  if (Object.keys(input).some(key => key !== 'digest' && key !== 'paragraphs')
    || typeof input.digest !== 'string' || !input.digest || input.digest.length > 256
    || !Array.isArray(input.paragraphs) || !input.paragraphs.length || input.paragraphs.length > 4096
    || input.paragraphs.some(index => !Number.isSafeInteger(index) || index < 0)
    || new Set(input.paragraphs).size !== input.paragraphs.length) throw new Error('voice-selection-invalid');
  return {digest:input.digest,paragraphs:[...input.paragraphs as number[]].sort((a,b) => a-b)};
}

/** Retain deterministic GAL cast annotations when a user selects only part of it. */
export function selectVoiceParagraphs(plan: VoicePlan, selection: VoiceSelection): VoicePlan {
  const paragraphs = voiceParagraphs(plan.text);
  if (selection.paragraphs.some(index => index >= paragraphs.length)) throw new Error('voice-selection-invalid');
  let text = ''; const spans: VoicePlan['spans'] = [];
  for (const index of selection.paragraphs) {
    const paragraph = paragraphs[index]!;
    if (text) { text += '\n\n'; spans.at(-1)!.end += 2; }
    const offset = text.length;
    text += paragraph.text;
    for (const span of plan.spans) {
      const start = Math.max(span.start,paragraph.start), end = Math.min(span.end,paragraph.end);
      if (end > start) spans.push({...span,start:offset+start-paragraph.start,end:offset+end-paragraph.start});
    }
  }
  if (!text || !spans.length) throw new Error('voice-selection-invalid');
  spans.at(-1)!.pauseAfterMs = 0;
  return {...plan,text,spans};
}

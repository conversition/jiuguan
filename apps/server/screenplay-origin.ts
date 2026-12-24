import { stripNonNarrativeBlocks } from '../../packages/core/public/regex.ts';
import type { ActContent } from '../../packages/core/public/screenplay.ts';
import { draftAct, type ScreenplaySource } from './screenplay.ts';

// A browser selection has no Markdown emphasis and can span several block
// elements. draftAct also removes dialogue delimiters. Keep sentence punctuation
// (e.g. “别走？” and “别走！” are distinct) and check uniqueness *after* folding.
function comparable(text: string): string {
  return text.replace(/\\r\\n|\\n|\*\*|__|[\s“”「」『』"]/gu, '');
}

const meaningful = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

/** The caller has already identified the original assistant message and digest.
 * Return IDs in narrative order. [] leaves the artifact for manual attachment. */
export function locateScreenplayOrigin(
  source: Pick<ScreenplaySource, 'text' | 'cast' | 'preserveCharacterThought'>,
  current: ActContent,
  selectedText: string,
): string[] {
  const selection = comparable(selectedText);
  if (!meaningful.test(selection)) return [];
  const narrative = stripNonNarrativeBlocks(source.text, {
    preserveCharacterThought: source.preserveCharacterThought,
  });
  const text = comparable(narrative.replace(/<\/?[a-zA-Z][^>]*>/gu, ''));
  const start = text.indexOf(selection);
  if (start < 0 || text.indexOf(selection, start + 1) !== -1) return [];
  const end = start + selection.length;

  let original: ActContent;
  try {
    original = draftAct(source);
  } catch {
    return [];
  }

  // Align every original beat in source order, leaving gaps for headings,
  // speaker names and cues. An earliest/latest disagreement means that a
  // selection could be referring to a label instead of the line itself.
  const parts = original.beats.map(beat => comparable(beat.text));
  const earliest: number[] = [];
  let cursor = 0;
  for (const part of parts) {
    if (!part) return [];
    const index = text.indexOf(part, cursor);
    if (index < 0) return [];
    earliest.push(index);
    cursor = index + part.length;
  }

  const live = new Map(current.beats.map(beat => [beat.id, beat]));
  if (live.size !== current.beats.length) return [];
  const ids: string[] = [];
  cursor = text.length;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    const first = earliest[i]!;
    const last = text.lastIndexOf(part, cursor - part.length);
    if (last < first) return [];
    cursor = last;
    if (first >= end || last + part.length <= start) continue;
    if (first !== last) return [];
    if (!meaningful.test(text.slice(Math.max(start, first), Math.min(end, first + part.length)))) continue;

    // Timeline edits are safe. Never use array position or a text search in
    // a rewritten act to substitute a different beat for an edited/split one.
    const before = original.beats[i]!;
    const now = live.get(before.id);
    if (!now || now.text !== before.text || now.kind !== before.kind ||
        now.speaker !== before.speaker || now.cue !== before.cue) return [];
    ids.push(before.id);
  }
  return ids.reverse();
}

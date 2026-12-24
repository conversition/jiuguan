import type { ResolvedSelection } from './beat-selection.ts';
import { byPerformanceTime, type ScreenplayEditMode, type ScriptBeat } from './screenplay.ts';

/** Only reflow needs an exclusive time window. Touching either edge is safe. */
export function reflowConflicts(beats: readonly ScriptBeat[], selection: ResolvedSelection): ScriptBeat[] {
  const selected = new Set(selection.beatIds);
  return beats.filter(beat => !selected.has(beat.id) && beat.startMs < selection.endMs
    && beat.startMs + beat.durationMs > selection.startMs).sort(byPerformanceTime);
}

export const SCREENPLAY_OUTPUT_TOKENS = 10_500;

/** Estimate at the original text length, including JSON fields for each edit.
 * Exact tokenization depends on the provider. The caller must never auto-split
 * or truncate an edit, even when this estimate exceeds one request. */
export function estimateSelectionBatches(selection: ResolvedSelection, mode: ScreenplayEditMode): number {
  let tokens = 0;
  for (const beat of selection.beats) {
    const prose = beat.text + beat.cue + (mode === 'reflow' ? beat.speaker : '');
    const ascii = prose.match(/[\x00-\x7f]/gu)?.length ?? 0;
    tokens += (mode === 'polish' ? 16 : 42) + prose.length - ascii + Math.ceil(ascii / 3);
  }
  return Math.ceil(tokens / SCREENPLAY_OUTPUT_TOKENS);
}

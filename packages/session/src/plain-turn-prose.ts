import { stripNonNarrativeBlocks, type NarrativeFilterOptions } from '../../core/public/regex.ts';

export function readPlainTurnProse(content: string, options?: NarrativeFilterOptions): string {
  // Some compatible adapters wrap plain text in a prose field.
  if (content.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && 'prose' in parsed && typeof parsed.prose === 'string') {
        content = parsed.prose;
      }
    } catch { /* plain text can also begin with a brace */ }
  }
  return stripNonNarrativeBlocks(content, options);
}

export function joinPlainTurnContinuation(prefix: string, next: string): string | undefined {
  if (!next.trim()) return undefined;
  if (!prefix.trim()) return next;
  const ending = prefix.trimEnd();
  let suffix = next;
  const bare = next.trimStart();
  if (bare.startsWith(ending.trimStart())) {
    suffix = bare.slice(ending.trimStart().length);
  } else {
    if (ending.includes(bare.trimEnd())) return undefined;
    // A writer sometimes echoes the cut-off phrase before continuing it.
    for (let length = Math.min(ending.length, bare.length, 512); length >= 12; length--) {
      if (ending.endsWith(bare.slice(0, length))) {
        suffix = bare.slice(length);
        break;
      }
    }
  }
  if (!suffix.trim()) return undefined;
  const separator = ending === prefix && !/^\s/u.test(suffix) && /[。．.!?！？…][”’」』）)]*$/u.test(ending)
    ? '\n\n' : '';
  return prefix + separator + suffix;
}

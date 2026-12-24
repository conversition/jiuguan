import type { VoiceCharacter, VoicePlannerModel } from './planner.ts';

/** Conservative local fallback for prose: only attribute explicitly tagged quotes.
 * It never rewrites the original text and ambiguous names remain narration. */
export const planExplicitDialogue: VoicePlannerModel = async ({ text, characters }) => {
  const names = new Map<string, Set<string>>();
  for (const character of characters) {
    for (const name of [character.name, ...(character.aliases ?? [])]) {
      const normalized = name.trim();
      if (!normalized || normalized.length > 200) continue;
      const ids = names.get(normalized) ?? new Set<string>();
      ids.add(character.id); names.set(normalized, ids);
    }
  }
  const safe = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const verb = '(?:说道|问道|答道|回答|低声说|轻声说|笑道|喊道|叫道|嘀咕道|低语道|说|问|答)';
  const candidates = [...names].flatMap(([name, ids]) => ids.size === 1 ? [{id:[...ids][0]!,
    before:new RegExp(`${safe(name)}\\s*${verb}[：:，,\\s]*$`, 'u'),
    after:new RegExp(`^[，,。.!！?？\\s]*${safe(name)}\\s*${verb}`, 'u')}] : []);
  const attribution = (context: string, direction: 'before' | 'after'): string | null => {
    const matched = new Set<string>();
    for (const candidate of candidates) {
      const match = candidate[direction].exec(context);
      // “A。”B 说：“C。” attributes the tag to the following quote.
      if (match && direction === 'after' && /^[：:，,\s]*[“「"]/u.test(context.slice(match[0].length))) continue;
      if (match) matched.add(candidate.id);
    }
    return matched.size === 1 ? [...matched][0]! : null;
  };
  const spans: Array<{start:number;end:number;characterId:string|null;confidence:number}> = [];
  let cursor = 0, quotes = 0;
  for (const match of text.matchAll(/“[^“”\r\n]+”|「[^「」\r\n]+」|"(?:\\[^\r\n]|[^"\\\r\n])+"/gu)) {
    if (++quotes > 512) return null;
    const start = match.index!, end = start + match[0].length;
    if (match[0][0] === '"') {
      let backslashes = 0;
      for (let i = start - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
      if (backslashes % 2) continue;
    }
    const before = attribution(text.slice(Math.max(cursor, start - 300), start), 'before');
    const after = attribution(text.slice(end, Math.min(text.length, end + 300)), 'after');
    // Conflicting adjacent attributions must never invent a speaker.
    const id = before && after && before !== after ? null : before ?? after;
    if (!id) continue;
    if (start > cursor) spans.push({start:cursor,end:start,characterId:null,confidence:1});
    spans.push({start,end,characterId:id,confidence:1});
    cursor = end;
  }
  if (!spans.length) return null;
  if (cursor < text.length) spans.push({start:cursor,end:text.length,characterId:null,confidence:1});
  return spans;
};

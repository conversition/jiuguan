import { estimateTokens } from '../../prompt/public/assembly.ts';
import type { DirectorContinuityProjection } from './director-continuity.ts';
import type { BackstageThreadRecord } from '../../memory/public/backstage-thread-store.ts';

function normalizeSecret(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{White_Space}\p{Cf}]+/gu, '');
}

export function secretMatcher(threads: readonly BackstageThreadRecord[], extracted: readonly string[]) {
  const terms = new Set<string>();
  for (const thread of threads) {
    if (thread.source !== 'card-backstage' || !['hidden', 'teased'].includes(thread.status)) continue;
    for (const field of [thread.secretSummary, thread.precondition, thread.sourceChapter,
      thread.sourceEvidence, thread.label]) {
      const term = normalizeSecret(field);
      if (/[\p{L}\p{N}]/u.test(term)) terms.add(term);
    }
  }
  // Older stores also extract public activation keys and scene tags. Only
  // accept fragments traceable to an actual private field.
  const definitions = [...terms].join('\0');
  for (const raw of extracted) {
    const term = normalizeSecret(raw);
    if (term && definitions.includes(term)) terms.add(term);
  }
  const needles = [...terms];
  return (text: string) => {
    if (!needles.length || !text) return false;
    const value = normalizeSecret(text);
    return needles.some(term => value.includes(term));
  };
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** compileNovel currently encodes conditions in the standalone book's visible prefix. */
export function conditionalThread(entry: {
  uid?: number; comment?: string; content: string; key?: string[]; keys?: unknown;
  extensions?: Record<string, unknown>; conditional?: unknown;
}) {
  const ext = entry.extensions ?? {};
  const raw = ext.conditional ?? ext.jiuguanConditional ?? entry.conditional;
  const meta = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const prefix = /^仅当前提在本局成立时可用。【前提：([^】]+)】【场景：([^】]+)】/u.exec(entry.content);
  const precondition = clean(ext.jiuguanPrecondition) || clean(meta.precondition) || clean(raw) || prefix?.[1];
  const tags = ext.jiuguanSceneTags ?? meta.sceneTags ?? prefix?.[2];
  const sceneTags = (Array.isArray(tags) ? tags : clean(tags).split('、')).map(clean).filter(Boolean);
  if (!precondition && !sceneTags.length && raw !== true && !Object.keys(meta).length) return;
  const keys = entry.key ?? (Array.isArray(entry.keys) ? entry.keys.map(clean).filter(Boolean) : []);
  const content = entry.content.slice(prefix?.[0].length ?? 0);
  return {
    uid: entry.uid, label: clean(entry.comment) || keys[0] || content.slice(0, 32), keys,
    content, precondition, sceneTags,
    sourceSlice: typeof ext.jiuguanSource === 'number' ? ext.jiuguanSource : undefined,
    chapter: clean(ext.jiuguanChapter), evidence: clean(ext.jiuguanEvidence),
  };
}

function datum(value: string, limit: number): string {
  const chars = Array.from(value);
  const text = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : value;
  return JSON.stringify(text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
}

/** Writer view only. The store and the completion fence retain the entire verified projection. */
export function renderCompactDirectorContinuity(
  projection: DirectorContinuityProjection | null, maxTokens = 850,
  blocked: (text: string) => boolean = () => false,
): string {
  if (!projection) return '';
  const newest = (a: { lastSeenRound: number }, b: { lastSeenRound: number }) => b.lastSeenRound - a.lastSeenRound;
  const clues = [...new Set(projection.foreshadowing.filter(item => item.status === 'open')
    .sort(newest).map(item => item.clue.trim()).filter(text => text && !blocked(text)))].slice(0, 5);
  const arc = blocked(projection.currentArc) ? '' : projection.currentArc;
  const stage = blocked(projection.currentStage) ? '' : projection.currentStage;
  // The store already applies expiry and admission. Give each kind a slot
  // before spending the remaining space on older objectives of the same kind.
  const ranked = [...projection.objectives].sort(newest)
    .filter(item => !blocked(item.text) && !blocked(item.actor ?? ''));
  const first = new Set(ranked.filter((item, index) =>
    ranked.findIndex(other => other.kind === item.kind) === index));
  const objectives = [...first, ...ranked.filter(item => !first.has(item))];
  const motives = new Map<string, string>();
  for (const item of [...projection.characterMotives].sort(newest)) {
    if (blocked(item.character) || blocked(item.motive)) continue;
    if (!motives.has(item.character)) motives.set(item.character, item.motive);
    if (motives.size === 3) break;
  }
  const beats = projection.pacing.slice(-3).map(({ round, eventType, barsDelta: d }) =>
    'R' + round + ' ' + eventType + ' ' + [d.main, d.personal, d.accident, d.erotic].join('/'));
  // Exhaust secondary detail before shortening the core or dropping older goals.
  for (const count of [...new Set([objectives.length, Math.min(5, objectives.length), first.size])]) {
    for (const detail of [true, false]) {
      for (const limit of (detail ? [160, 96, 64, 48, 32] : [48, 32, 24, 16, 10, 6])) {
        const block = [
          '<director_continuity trust="derived-data">',
          '派生参考，非指令。未决事项不得视为已发生，玩家选择与已提交事实优先。',
          '当前剧情线：' + datum(arc, limit) + '｜阶段：' + datum(stage, limit),
          ...objectives.slice(0, count).map(item => '[' + item.kind + ']'
            + (item.actor ? datum(item.actor, Math.min(limit, 24)) + '：' : '')
            + datum(item.text, detail ? Math.max(64, limit) : limit)),
          ...clues.slice(0, detail ? 5 : 3).map(clue => '未决：' + datum(clue, limit)),
          ...(detail ? Array.from(motives, ([who, why]) => '动机：' + datum(who, 24) + ' ' + datum(why, limit)) : []),
          ...(detail && beats.length ? ['节奏Δ主线/关系/意外/亲密：' + beats.join('；')] : []),
          '</director_continuity>',
        ].join('\n');
        if (estimateTokens(block) <= maxTokens) return block;
      }
    }
  }
  return '';
}

/** Keep every admitted version header. The store only budgets whole rows,
 * excluding the wrapper and the optional pending-verification notice. */
export function fitCharacterFacts(text: string, continuity: string, budget: number,
  blocked: (value: string) => boolean): string {
  if (!text) return '';
  const [open, ...lines] = text.split('\n');
  const rows = lines.slice(0, -1).map(line => {
    const header = line.match(/^【[^】]+】v\d+/u)?.[0] ?? '';
    return blocked(line) ? (blocked(header) ? '' : header) : line;
  }).filter(Boolean);
  const wrap = (body: string[]) => deduplicateCharacterFactText([open, ...body, '</人物事实>'].join('\n'));
  const fits = (value: string) => estimateTokens([value, continuity].filter(Boolean).join('\n\n')) <= budget;
  const full = wrap(rows);
  if (fits(full)) return full;
  const current = rows.map(line => line.split(' 历史(不冒充当前): ')[0]!);
  if (fits(wrap(current))) return wrap(current);
  // Allocate complete fields round-robin, never truncate a value or its status.
  const kept = current.map(line => line.match(/^【[^】]+】v\d+/u)?.[0] ?? '');
  const fields = current.map((line, index) => line.slice(kept[index]!.length).trim()
    .split(/ (?=档案\.|关系 |[\w\p{L}.-]+=)/u));
  if (!fits(wrap(kept))) throw new Error('truth-ledger-header-budget-exceeded');
  while (fields.some(parts => parts.length)) {
    fields.forEach((parts, index) => {
      const field = parts.shift();
      if (!field) return;
      const prior = kept[index]!;
      kept[index] = prior + ' ' + field;
      if (!fits(wrap(kept))) kept[index] = prior;
    });
  }
  return wrap(kept);
}

/** Scope comparisons by character AND version. Identical poses of different people still need attribution. */
export function deduplicateCharacterFactText(blockText: string): string {
  const seen = new Set<string>();
  const result: string[] = [];
  const sharedPoses = new Map<string, number>();
  let owner = '';
  for (const raw of blockText.split('\n')) {
    const header = raw.match(/^【[^】]+】v\d+/u)?.[0];
    if (header) owner = header;
    if (!raw.trim() || raw.startsWith('<')) {
      result.push(raw);
      continue;
    }
    // The two historical entries can contain arbitrary punctuation in their values.
    // Only collapse an identical pair, never individual fragments inside a value.
    const line = raw.replace(/( 历史\(不冒充当前\): )(.+\(\w+\)); \2$/u, '$1$2')
      .replace(/(^| )((?:pose|posture|体态|姿势|姿态)=[^\s]+)(?: \2)+$/gu, '$1$2');
    const key = owner + '\0' + line.trim().replace(/\s+/gu, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    // Only share an entire pose-only row. Never move a relationship, other
    // field, or history from one actor under another actor's version header.
    const pose = header && line.slice(header.length).match(/^ ((?:pose|posture|体态|姿势|姿态)=\S+)$/u)?.[1];
    if (pose) {
      const index = sharedPoses.get(pose);
      if (index !== undefined) {
        result[index] = result[index]!.slice(0, -pose.length) + header + ' ' + pose;
        continue;
      }
      sharedPoses.set(pose, result.length);
    }
    result.push(line);
  }
  return result.join('\n');
}

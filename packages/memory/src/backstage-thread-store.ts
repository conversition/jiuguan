import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { runSqliteTransaction } from './db.ts';
import { STORY_BACKSTAGE_THREAD_SQL } from './schema.ts';

export type BackstageThreadStatus = 'hidden' | 'teased' | 'triggered' | 'resolved';
export type BackstageThreadSource = 'card-backstage' | 'card-conditional' | 'manual' | 'card-inferred' | 'dynamic-hook';

export interface BackstageThreadRecord {
  readonly threadId: string;
  readonly uid: number | null;
  readonly label: string;
  readonly keys: readonly string[];
  readonly secretSummary: string;
  readonly precondition: string;
  readonly sceneTags: readonly string[];
  readonly sourceSlice: number | null;
  readonly sourceChapter: string;
  readonly sourceEvidence: string;
  readonly status: BackstageThreadStatus;
  readonly lastNudgedRound: number | null;
  readonly revealedRound: number | null;
  readonly source: BackstageThreadSource;
  readonly updatedAt: string;
}

export interface ConditionalEntry {
  book?: string;
  assetKey?: string;
  uid?: number;
  label: string;
  keys?: readonly string[];
  content: string;
  precondition?: string;
  sceneTags?: readonly string[];
  sourceSlice?: number;
  chapter?: string;
  evidence?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(clean).filter(Boolean) : [];
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function foldSecretText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\p{Cf}+/gu, '');
}

export function normalizeSecretMatchText(text: string): string {
  return foldSecretText(text).replace(/[\s\p{P}]+/gu, '');
}

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function shortSecretCandidates(text: string): Set<string> {
  const candidates = new Set<string>();
  let previous = '';
  for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
    if (!isWordLike) {
      if (/[^\s\p{P}]/u.test(segment)) previous = '';
      continue;
    }
    const length = Array.from(segment).length;
    if (length <= 2) candidates.add(segment);
    if (length === 1 && previous) candidates.add(previous + segment);
    previous = length === 1 ? segment : '';
  }
  return candidates;
}

export function matchesProtectedSecret(text: string, normalizedTerms: readonly string[]): boolean {
  const compact = normalizeSecretMatchText(text);
  let words: Set<string> | undefined;
  return normalizedTerms.some(value => {
    const term = normalizeSecretMatchText(value);
    if (!term || !compact.includes(term)) return false;
    if (compact === term || /^.{3}/u.test(term)) return true;
    if (!words) {
      const original = foldSecretText(text);
      words = shortSecretCandidates(original);
      if (original !== compact) {
        for (const candidate of shortSecretCandidates(compact)) words.add(candidate);
      }
    }
    return words.has(term);
  });
}

function decode(row: Record<string, SQLOutputValue>): BackstageThreadRecord {
  return {
    threadId: String(row.thread_id), uid: integer(row.uid), label: String(row.label),
    keys: strings(JSON.parse(String(row.keys_json))), secretSummary: String(row.secret_summary),
    precondition: String(row.precondition), sceneTags: strings(JSON.parse(String(row.scene_tags_json))),
    sourceSlice: integer(row.source_slice), sourceChapter: String(row.source_chapter),
    sourceEvidence: String(row.source_evidence), status: row.status as BackstageThreadStatus,
    lastNudgedRound: integer(row.last_nudged_round), revealedRound: integer(row.revealed_round),
    source: row.source as BackstageThreadSource, updatedAt: String(row.updated_at),
  };
}

export class BackstageThreadStore {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;

  constructor(db: DatabaseSync, options?: { readonly readOnly?: boolean }) {
    this.db = db;
    this.readOnly = options?.readOnly === true;
    if (!this.readOnly) runSqliteTransaction(db, false, () => {
      db.exec(STORY_BACKSTAGE_THREAD_SQL);
      const ddl = String(db.prepare("SELECT sql FROM sqlite_master WHERE name='story_backstage_thread'").get()?.sql);
      if (ddl.includes('card-inferred') && ddl.includes('dynamic-hook')) return;
      const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='story_backstage_thread' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
      db.exec(STORY_BACKSTAGE_THREAD_SQL.replace('IF NOT EXISTS story_backstage_thread', 'story_backstage_thread_upgrade'));
      db.exec(`INSERT INTO story_backstage_thread_upgrade SELECT * FROM story_backstage_thread;
        DROP TABLE story_backstage_thread;
        ALTER TABLE story_backstage_thread_upgrade RENAME TO story_backstage_thread;`);
      for (const object of objects) db.exec(String(object.sql));
    });
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error('backstage-thread-store-read-only');
  }

  importFromCardExtensions(
    extensions: Record<string, unknown> | null | undefined,
    conditionalEntries: readonly ConditionalEntry[] = [],
    cardKey?: string,
  ): { inserted: number; updated: number } {
    this.assertWritable();
    const backstage = extensions?.jiuguanBackstage;
    const sources = object(extensions?.jiuguanBackstageSources);
    const card = clean(cardKey) || clean(extensions?.cardKey) || clean(extensions?.cardName)
      || clean(extensions?.name) || 'card';
    return runSqliteTransaction(this.db, false, () => {
      // Old IDs lack asset identity. Only move an unambiguous matching description,
      // never assign historical progress to the first book encountered.
      const legacy = this.db.prepare(`
        SELECT thread_id, source, label, secret_summary FROM story_backstage_thread
        WHERE source <> 'manual' AND thread_id NOT LIKE '%:%:%'`).all();
      const migrate = this.db.prepare(`
        UPDATE OR IGNORE story_backstage_thread SET thread_id=? WHERE thread_id=?`);
      const insert = this.db.prepare(`
        INSERT INTO story_backstage_thread (uid, label, keys_json, secret_summary, precondition,
          scene_tags_json, source_slice, source_chapter, source_evidence, updated_at, thread_id, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO NOTHING`);
      // Re-import only owns the description. Never reset progress, even for hidden rows.
      const refresh = this.db.prepare(`
        UPDATE story_backstage_thread SET uid=?, label=?, keys_json=?, secret_summary=?, precondition=?,
          scene_tags_json=?, source_slice=?, source_chapter=?, source_evidence=?, updated_at=?
        WHERE thread_id=?`);
      const updatedAt = new Date().toISOString();
      let inserted = 0;
      let updated = 0;
      const replacements = new Map<string, string | null>();
      const pending = new Map<string, { source: BackstageThreadSource; fields: (string | number | null)[] }>();
      function ingest(raw: unknown, source: 'card-backstage' | 'card-conditional') {
        const entry = object(raw);
        if (!entry) return;
        const label = clean(entry.label);
        const summary = clean(entry.content);
        if (!label || !summary) return;
        const uid = integer(entry.uid);
        const isCard = source === 'card-backstage';
        const withheld = isCard && uid !== null ? object(sources?.[String(uid)]) : undefined;
        const normalized = label.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
        const id = uid ?? hash(normalized);
        const prefix = isCard ? 'backstage' : 'conditional';
        const asset = isCard ? card : clean(entry.assetKey) || clean(entry.book) || 'worldbook';
        const threadId = `${prefix}:${hash(asset).slice(0, 8)}:${id}`;
        const fields = [
          uid, label, JSON.stringify(strings(entry.keys)), summary, clean(entry.precondition),
          JSON.stringify(strings(entry.sceneTags)), integer(entry.sourceSlice) ?? integer(entry.source),
          clean(withheld?.chapter) || clean(entry.chapter), clean(withheld?.evidence) || clean(entry.evidence),
          updatedAt, threadId,
        ];
        if (legacy.length) {
          const signature = JSON.stringify([`${prefix}:${id}`, source, label, summary]);
          const previous = replacements.get(signature);
          replacements.set(signature, previous === undefined || previous === threadId ? threadId : null);
        }
        pending.set(threadId, { source, fields });
      }
      if (Array.isArray(backstage)) for (const entry of backstage) ingest(entry, 'card-backstage');
      for (const entry of conditionalEntries) ingest(entry, 'card-conditional');
      for (const row of legacy) {
        const signature = JSON.stringify([row.thread_id, row.source, row.label, row.secret_summary]);
        const replacement = replacements.get(signature);
        if (replacement) migrate.run(replacement, row.thread_id);
      }
      for (const { fields, source } of pending.values()) {
        if (insert.run(...fields, source).changes) {
          inserted++;
        } else {
          refresh.run(...fields);
          updated++;
        }
      }
      return { inserted, updated };
    });
  }

  seedCardThreads(fields: readonly { topic: string; text: string }[]): void {
    this.assertWritable();
    if (this.db.prepare('SELECT 1 FROM story_backstage_thread LIMIT 1').get()) return;
    const seen = new Set<string>();
    const candidates = fields.flatMap(({ topic, text }) => text.slice(0, 4096)
      .split(/(?:[。！？!?；;\n]+|\.\s+)/u).map(part => part.replace(/<[^>]*>|\{\{(?:char|user)\}\}/giu, '').trim())
      .filter(part => /[\p{L}\p{N}]/u.test(part) && [...part].length >= 2)
      .map((part, i) => ({ topic, part, i, key: normalizeSecretMatchText(part) })));
    // Prefer a mix of independent sources. Keep hypotheses as questions, never canon.
    candidates.sort((a, b) => a.i - b.i);
    if (candidates.length && new Set(candidates.map(c => c.key)).size === 1) {
      candidates.push({ ...candidates[0]!, key: candidates[0]!.key + ':relation', topic: '这项设定会怎样改变与他人的关系？' });
    }
    const insert = this.db.prepare(`INSERT INTO story_backstage_thread
      (thread_id,label,keys_json,secret_summary,precondition,source_evidence,source,updated_at)
      VALUES (?,?,?,?,?,?,'card-inferred',?) ON CONFLICT(thread_id) DO NOTHING`);
    runSqliteTransaction(this.db, false, () => {
      for (const { topic, part, key } of candidates) {
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const excerpt = [...part].slice(0, 100).join('');
        // Keep answers and example dialogue out of the public director handles.
        const context = excerpt.split(/(?:秘密|隐瞒|其实|真相|真实身份|暗号|密码|幕后|secret|password|actually)/iu)[0]!;
        const anchor = [...context.split(/[，,：:]/u)[0]!].slice(0, 24).join('').trim();
        const handle = anchor ? topic + '（' + anchor + '）' : topic;
        const question = topic + '：' + excerpt;
        insert.run('inferred:' + hash(key), handle, JSON.stringify(anchor ? [anchor] : []),
          question, handle, excerpt, new Date().toISOString());
        if (seen.size === 4) break;
      }
    });
  }

  syncDynamicHooks(ledger: readonly { clue: string; status: string; lastRound: number }[], round: number): void {
    this.assertWritable();
    const hooks = this.listThreads({ source: 'dynamic-hook' });
    const known = new Map(hooks.map(t => [normalizeSecretMatchText(t.label), t]));
    let active = hooks.filter(t => t.status !== 'resolved').length;
    for (const item of ledger) {
      const thread = known.get(normalizeSecretMatchText(item.clue));
      if (thread && thread.status !== 'resolved' && item.status === 'resolved') {
        this.updateThreadStatus(thread.threadId, 'resolved', round);
        active--;
      }
    }
    const insert = this.db.prepare(`INSERT INTO story_backstage_thread
      (thread_id,label,keys_json,secret_summary,precondition,source_evidence,source,updated_at)
      VALUES (?,?,?,?,?,?,'dynamic-hook',?) ON CONFLICT(thread_id) DO NOTHING`);
    const seen = new Set(known.keys());
    for (const { clue, status } of [...ledger].sort((a, b) => b.lastRound - a.lastRound)) {
      if (active >= 10) break;
      const key = normalizeSecretMatchText(clue);
      if (!key || status === 'resolved' || seen.has(key)) continue;
      seen.add(key);
      insert.run('hook:' + round + ':' + hash(key), clue, JSON.stringify([clue]), '尚未解明：' + clue,
        '再次涉及' + clue, clue, new Date().toISOString());
      active++;
    }
  }

  rollbackDynamicHooks(round: number): void {
    this.assertWritable();
    this.db.prepare(`DELETE FROM story_backstage_thread WHERE source='dynamic-hook'
      AND CAST(substr(thread_id,6) AS INTEGER)>=?`).run(round);
    this.db.prepare(`UPDATE story_backstage_thread SET status=CASE WHEN last_nudged_round < ? THEN 'teased' ELSE 'hidden' END,
      revealed_round=NULL, last_nudged_round=CASE WHEN last_nudged_round < ? THEN last_nudged_round END
      WHERE source='dynamic-hook' AND (revealed_round>=? OR last_nudged_round>=?)`).run(round, round, round, round);
  }

  listThreads(opts: { readonly includeResolved?: boolean; readonly source?: BackstageThreadSource } = {}): BackstageThreadRecord[] {
    if (this.readOnly && !this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='story_backstage_thread'",
    ).get()) return [];
    return this.db.prepare(`
      SELECT * FROM story_backstage_thread
      WHERE (? OR status <> 'resolved') AND (? IS NULL OR source = ?)
      ORDER BY source, status, thread_id`)
      .all(opts.includeResolved === false ? 0 : 1, opts.source ?? null, opts.source ?? null).map(decode);
  }

  listForDirector(round?: number): BackstageThreadRecord[] {
    const threads = this.listThreads({ includeResolved: false });
    return round === undefined ? threads : threads.filter(t =>
      t.source !== 'dynamic-hook' || Number(t.threadId.split(':')[1]) <= round);
  }

  listForPlayerDrawer(): BackstageThreadRecord[] {
    return this.listThreads({ includeResolved: true });
  }

  updateThreadStatus(threadId: string, status: BackstageThreadStatus, round?: number): BackstageThreadRecord | null {
    this.assertWritable();
    if (round !== undefined && integer(round) === null) throw new RangeError('Invalid round');
    const row = this.db.prepare(`
      UPDATE story_backstage_thread SET status=$status, updated_at=$now,
        last_nudged_round=CASE WHEN $status='teased' THEN coalesce($round,last_nudged_round) ELSE last_nudged_round END,
        revealed_round=CASE WHEN $status='resolved' THEN coalesce($round,revealed_round) ELSE revealed_round END
      WHERE thread_id=$id RETURNING *`).get({
        $status: status, $now: new Date().toISOString(), $round: round ?? null, $id: threadId,
      });
    return row ? decode(row) : null;
  }

  addManualThread(input: {
    label: string; secretSummary: string; precondition?: string; sceneTags?: readonly string[];
  }): BackstageThreadRecord {
    this.assertWritable();
    const label = clean(input.label);
    const summary = clean(input.secretSummary);
    if (!label || !summary) throw new TypeError('label and secretSummary are required');
    if (input.sceneTags !== undefined && (!Array.isArray(input.sceneTags) || input.sceneTags.some(tag => !clean(tag))))
      throw new TypeError('Invalid sceneTags');
    return decode(this.db.prepare(`
      INSERT INTO story_backstage_thread
        (thread_id,label,secret_summary,precondition,scene_tags_json,source,updated_at)
      VALUES (?,?,?,?,?,'manual',?) RETURNING *`).get(
        'manual:' + randomUUID(), label, summary, clean(input.precondition),
        JSON.stringify(strings(input.sceneTags)), new Date().toISOString(),
      )!);
  }

  privateDefinitions(): BackstageThreadRecord[] {
    return this.listThreads({ source: 'card-backstage', includeResolved: false })
      .filter(t => t.status === 'hidden' || t.status === 'teased')
      .map(t => {
        const handles = [...t.keys, ...t.sceneTags].map(normalizeSecretMatchText).filter(Boolean);
        // A condition referring to a public trigger is itself a handle. Private
        // answers in the summary and source evidence remain protected separately.
        const condition = normalizeSecretMatchText(t.precondition);
        return {
          ...t, label: handles.includes(normalizeSecretMatchText(t.label)) ? '' : t.label,
          precondition: handles.some(key => condition.includes(key))
            && !/暗号|密码|口令|秘密|真相|password|secret/iu.test(t.precondition) ? '' : t.precondition,
        };
      });
  }

  extractProtectedSecretTerms(definitions = this.privateDefinitions()): string[] {
    const terms = new Set<string>();
    for (const thread of definitions) {
      const fields = [thread.label, thread.secretSummary, thread.precondition, thread.sourceChapter, thread.sourceEvidence];
      // Activation keys and scene tags are public handles. Incidental overlap
      // with a private sentence is not evidence that a handle is the answer.
      for (const field of fields) {
        if (!/[\p{L}\p{N}]/u.test(field)) continue;
        terms.add(field);
        const text = field.normalize('NFKC').replace(/\p{Cf}+/gu, '');
        for (const part of text.match(/\p{Script=Han}{3,}/gu) ?? []) {
          if (![...thread.keys, ...thread.sceneTags].includes(part)) terms.add(part);
        }
        for (const code of text.match(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*/g) ?? []) {
          if (/[a-z]/i.test(code) && /\d/.test(code)) terms.add(code);
        }
        for (const match of text.matchAll(/[“‘「『《"']([^”’」』》"']+)[”’」』》"']/gu)) {
          if (/[\p{L}\p{N}]/u.test(match[1])) terms.add(match[1].trim());
        }
        for (const match of text.matchAll(/(?:(?:暗号|口令|密码|代号|名为|藏在|是)(?:是|为)?\s*:?|:)\s*([\p{L}\p{N}][\p{L}\p{N}_-]*)/gu))
          terms.add(match[1]);
      }
    }
    return [...terms];
  }
}

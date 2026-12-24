import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Private, input-bound analysis cache. It is not world truth or a consumption receipt. */
export interface PreparationSource {
  readonly assetId: string;
  readonly entryUid: string;
  readonly rawDigest: string;
  readonly activationDigest: string;
}
export interface PreparationBinding {
  readonly sessionId: string;
  readonly branchId: string;
  readonly inputDigest: string;
  readonly lockDigest: string;
  readonly presetDigest: string;
  readonly stateDigest: string;
  readonly protocolDigest: string;
  readonly sources: readonly PreparationSource[];
}
export interface PreparationCandidate {
  readonly text: string;
  /** UTF-16 offsets into this entry's exact source text, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly excerpt: string;
}
export interface PreparationItem {
  readonly status: 'complete' | 'needs-review';
  readonly candidates: readonly PreparationCandidate[];
  /** UTF-16 half-open ranges. Together they must partition the complete raw source. */
  readonly covered: readonly Readonly<{ start: number; end: number }>[];
  readonly uncovered: readonly Readonly<{ start: number; end: number }>[];
}
export type PreparationStatus = 'pending' | 'running' | 'partial' | 'ready' | 'failed' | 'stale';
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,239}$/u;
export function preparationDigest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
function validateBinding(binding: PreparationBinding): string {
  if (!binding || !ID.test(binding.sessionId) || !ID.test(binding.branchId)
    || ![binding.inputDigest, binding.lockDigest, binding.presetDigest, binding.stateDigest, binding.protocolDigest].every(v => DIGEST.test(v))
    || !Array.isArray(binding.sources) || binding.sources.length < 1 || binding.sources.length > 10000) throw new Error('preparation-binding-invalid');
  const keys = new Set<string>();
  const sources = binding.sources.map(source => {
    if (!source || !ID.test(source.assetId) || !ID.test(source.entryUid)
      || !DIGEST.test(source.rawDigest) || !DIGEST.test(source.activationDigest)) throw new Error('preparation-binding-invalid');
    const key = JSON.stringify([source.assetId, source.entryUid]);
    if (keys.has(key)) throw new Error('preparation-source-duplicate');
    keys.add(key);
    return [source.assetId, source.entryUid, source.rawDigest, source.activationDigest];
  });
  return JSON.stringify(['worldbook-preparation-v1', binding.sessionId, binding.branchId, binding.inputDigest,
    binding.lockDigest, binding.presetDigest, binding.stateDigest, binding.protocolDigest, sources]);
}
function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT worldbook_preparation_store');
  try { const result = fn(); db.exec('RELEASE worldbook_preparation_store'); return result; }
  catch (e) { db.exec('ROLLBACK TO worldbook_preparation_store; RELEASE worldbook_preparation_store'); throw e; }
}

function filteredGroupIndexes(value: unknown, sourceCount: number): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > sourceCount) {
    throw new Error('preparation-filtered-group-invalid');
  }
  const indexes = new Set<number>();
  for (const index of value) {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0
      || index >= sourceCount || indexes.has(index)) throw new Error('preparation-filtered-group-invalid');
    indexes.add(index);
  }
  return [...indexes].sort((a, b) => a - b);
}

/** Legacy analysis depends on the complete turn lock, including input and state. */
function entryCacheKey(binding: PreparationBinding, index: number): string {
  const source = binding.sources[index]!;
  return preparationDigest(JSON.stringify(['worldbook-preparation-entry-v1',
    binding.lockDigest, source.assetId, source.entryUid, source.rawDigest]));
}
function sourceCacheKey(scopeDigest: string, source: PreparationSource): string {
  if (typeof scopeDigest !== 'string' || !DIGEST.test(scopeDigest)) {
    throw new Error('preparation-source-cache-scope-invalid');
  }
  if (!source || typeof source.assetId !== 'string' || !ID.test(source.assetId)
    || typeof source.entryUid !== 'string' || !ID.test(source.entryUid)
    || typeof source.rawDigest !== 'string' || !DIGEST.test(source.rawDigest)) {
    throw new Error('preparation-source-cache-identity-invalid');
  }
  return preparationDigest(JSON.stringify(['worldbook-preparation-source-v1',
    scopeDigest, source.assetId, source.entryUid, source.rawDigest]));
}
/** 粗粒度上限：条目缓存是加速手段，不是账本，超过就丢最旧的。 */
const ENTRY_CACHE_LIMIT = 5000;

function validateItem(value: PreparationItem, raw: string): PreparationItem {
  if (!value || typeof value !== 'object' || !['complete', 'needs-review'].includes(value.status)
    || !Array.isArray(value.candidates) || value.candidates.length > 1000
    || !Array.isArray(value.covered) || !Array.isArray(value.uncovered)
    || value.covered.length + value.uncovered.length > 2000
    || (value.status === 'complete' && (value.uncovered.length !== 0 || value.candidates.length === 0))
    || (value.status === 'needs-review' && value.uncovered.length === 0)) throw new Error('preparation-item-invalid');
  const candidates = value.candidates.map(c => {
    if (!c || typeof c.text !== 'string' || !c.text.trim() || c.text.length > 10000
      || !Number.isSafeInteger(c.start) || !Number.isSafeInteger(c.end) || c.start < 0 || c.end <= c.start
      || c.end > raw.length || typeof c.excerpt !== 'string' || raw.slice(c.start, c.end) !== c.excerpt) throw new Error('preparation-evidence-invalid');
    return { text: c.text, start: c.start, end: c.end, excerpt: c.excerpt };
  });
  const validRange = (r: { start: number; end: number }) => {
    if (!r || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end)
      || r.start < 0 || r.end <= r.start || r.end > raw.length) throw new Error('preparation-coverage-invalid');
    return { start: r.start, end: r.end };
  };
  const covered = value.covered.map(validRange), uncovered = value.uncovered.map(validRange);
  const ranges = [...covered, ...uncovered].sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  for (const range of ranges) { if (range.start !== cursor) throw new Error('preparation-coverage-invalid'); cursor = range.end; }
  if (cursor !== raw.length) throw new Error('preparation-coverage-invalid');
  return { status: value.status, candidates, covered, uncovered };
}

/** Owns only derived candidates. Caller must check current source/permissions at each use. */
export class WorldbookPreparationStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS worldbook_preparation_task_v1 (
      task_id TEXT PRIMARY KEY, binding_json TEXT NOT NULL, status TEXT NOT NULL,
      lease_token TEXT, lease_until INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_item_v1 (
      task_id TEXT NOT NULL, item_index INTEGER NOT NULL, source_json TEXT NOT NULL,
      candidates_json TEXT, PRIMARY KEY(task_id,item_index),
      FOREIGN KEY(task_id) REFERENCES worldbook_preparation_task_v1(task_id) ON DELETE CASCADE
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_entry_cache_v1 (
      entry_key TEXT PRIMARY KEY, item_json TEXT NOT NULL, updated_ms INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_filtered_group_v1 (
      task_id TEXT NOT NULL, scope_digest TEXT NOT NULL, indexes_json TEXT NOT NULL, created_ms INTEGER NOT NULL,
      PRIMARY KEY(task_id,scope_digest,indexes_json),
      FOREIGN KEY(task_id) REFERENCES worldbook_preparation_task_v1(task_id) ON DELETE CASCADE
    );`);
  }
  /** A change to input, preset, scope, activation or source bytes creates a distinct task. */
  create(binding: PreparationBinding, now = Date.now()): string {
    const json = validateBinding(binding);
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('preparation-time-invalid');
    const taskId = preparationDigest(json);
    return atomic(this.db, () => {
      const old = this.db.prepare('SELECT binding_json FROM worldbook_preparation_task_v1 WHERE task_id=?').get(taskId) as {binding_json: string} | undefined;
      if (old) { if (old.binding_json !== json) throw new Error('preparation-identity-conflict'); return taskId; }
      this.db.prepare("INSERT INTO worldbook_preparation_task_v1 VALUES(?,?,'pending',NULL,NULL,?,?)").run(taskId, json, now, now);
      const put = this.db.prepare('INSERT INTO worldbook_preparation_item_v1 VALUES(?,?,?,NULL)');
      binding.sources.forEach((source, i) => put.run(taskId, i, JSON.stringify([source.assetId, source.entryUid, source.rawDigest, source.activationDigest])));
      return taskId;
    });
  }
  /** Expired leases may be claimed after the caller reconciles provider billing externally. */
  claim(binding: PreparationBinding, now = Date.now(), durationMs = 60000): string | null {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 3600000 || !Number.isSafeInteger(now + durationMs)) throw new Error('preparation-lease-invalid');
    const token = randomUUID();
    const result = this.db.prepare(`UPDATE worldbook_preparation_task_v1 SET status='running',lease_token=?,lease_until=?,updated_ms=?
      WHERE task_id=? AND binding_json=? AND status IN ('pending','partial','failed','running') AND (lease_token IS NULL OR lease_until<=?)`)
      .run(token, now + durationMs, now, taskId, json, now);
    return result.changes === 1 ? token : null;
  }
  /** Renew only the still-live owner; an expired or replaced claim cannot be revived. */
  renew(binding: PreparationBinding, token: string, now = Date.now(), durationMs = 60000): void {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(durationMs) || durationMs < 1
      || durationMs > 3600000 || !Number.isSafeInteger(now + durationMs)) throw new Error('preparation-lease-invalid');
    const result = this.db.prepare("UPDATE worldbook_preparation_task_v1 SET lease_until=?,updated_ms=? WHERE task_id=? AND binding_json=? AND status='running' AND lease_token=? AND lease_until>?")
      .run(now + durationMs, now, taskId, json, token, now);
    if (result.changes !== 1) throw new Error('preparation-lease-lost');
  }
  /** An upstream-filtered group only excludes its items within this exact task. */
  recordFilteredGroup(binding: PreparationBinding, token: string, scopeDigest: string,
    indexes: readonly number[], now = Date.now()): void {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (typeof scopeDigest !== 'string' || !DIGEST.test(scopeDigest)) throw new Error('preparation-filter-scope-invalid');
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('preparation-time-invalid');
    const group = JSON.stringify(filteredGroupIndexes(indexes, binding.sources.length));
    atomic(this.db, () => {
      const lease = this.db.prepare("SELECT 1 FROM worldbook_preparation_task_v1 WHERE task_id=? AND binding_json=? AND status='running' AND lease_token=? AND lease_until>?")
        .get(taskId, json, token, now);
      if (!lease) throw new Error('preparation-lease-lost');
      this.db.prepare(`INSERT INTO worldbook_preparation_filtered_group_v1 VALUES (?,?,?,?)
        ON CONFLICT(task_id,scope_digest,indexes_json) DO NOTHING`).run(taskId, scopeDigest, group, now);
    });
  }
  /** Return the rejected group members so a resumed task cannot redispatch them in regrouped requests. */
  readFilteredIndexes(binding: PreparationBinding, scopeDigest: string): readonly number[] {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (typeof scopeDigest !== 'string' || !DIGEST.test(scopeDigest)) throw new Error('preparation-filter-scope-invalid');
    const groups = this.db.prepare(`SELECT g.indexes_json FROM worldbook_preparation_filtered_group_v1 g
      JOIN worldbook_preparation_task_v1 t ON t.task_id=g.task_id
      WHERE t.task_id=? AND t.binding_json=? AND g.scope_digest=?`)
      .all(taskId, json, scopeDigest) as { indexes_json: string }[];
    const indexes = new Set<number>();
    for (const group of groups) {
      let members: number[];
      try { members = filteredGroupIndexes(JSON.parse(group.indexes_json), binding.sources.length); }
      catch { throw new Error('preparation-store-corrupt'); }
      for (const index of members) indexes.add(index);
    }
    return [...indexes].sort((a, b) => a - b);
  }
  /** Accepts candidates only when each points to exact source bytes. This does not prove the claim is true. */
  completeItem(binding: PreparationBinding, token: string, index: number, raw: string,
    item: PreparationItem, now = Date.now(), sourceScopeDigest?: string): void {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (!Number.isSafeInteger(index) || index < 0 || index >= binding.sources.length || typeof raw !== 'string'
      || preparationDigest(raw) !== binding.sources[index]!.rawDigest
      || !Number.isSafeInteger(now) || now < 0) throw new Error('preparation-item-invalid');
    const source = binding.sources[index]!;
    const sourceKey = sourceScopeDigest === undefined ? null : sourceCacheKey(sourceScopeDigest, source);
    const validated = validateItem(item, raw);
    const payload = JSON.stringify(validated);
    if (payload.length > 1000000) throw new Error('preparation-item-too-large');
    atomic(this.db, () => {
      const lease = this.db.prepare("SELECT 1 FROM worldbook_preparation_task_v1 WHERE task_id=? AND binding_json=? AND status='running' AND lease_token=? AND lease_until>?").get(taskId, json, token, now);
      if (!lease) throw new Error('preparation-lease-lost');
      const row = this.db.prepare('SELECT source_json,candidates_json FROM worldbook_preparation_item_v1 WHERE task_id=? AND item_index=?').get(taskId, index) as {source_json:string; candidates_json:string|null} | undefined;
      if (!row || row.source_json !== JSON.stringify([source.assetId, source.entryUid, source.rawDigest, source.activationDigest])) throw new Error('preparation-store-corrupt');
      if (row.candidates_json !== null && row.candidates_json !== payload) {
        let prior: PreparationItem;
        try { prior = validateItem(JSON.parse(row.candidates_json), raw); } catch { throw new Error('preparation-store-corrupt'); }
        if (prior.status !== 'needs-review') throw new Error('preparation-item-conflict');
      }
      if (row.candidates_json !== payload) this.db.prepare('UPDATE worldbook_preparation_item_v1 SET candidates_json=? WHERE task_id=? AND item_index=?').run(payload, taskId, index);
      this.db.prepare('INSERT OR REPLACE INTO worldbook_preparation_entry_cache_v1 VALUES(?,?,?)')
        .run(sourceKey ?? entryCacheKey(binding, index), payload, now);
      this.db.prepare(`DELETE FROM worldbook_preparation_entry_cache_v1 WHERE entry_key NOT IN (
        SELECT entry_key FROM worldbook_preparation_entry_cache_v1 ORDER BY updated_ms DESC, rowid DESC LIMIT ${ENTRY_CACHE_LIMIT})`).run();
    });
  }

  /**
   * 读取旧版同锁定范围的结果。锁包含输入与状态，因此仅用于续跑旧任务。
   * 缓存结果必须按当前原文重验。
   */
  readEntryCache(binding: PreparationBinding, index: number, raw: string): PreparationItem | null {
    validateBinding(binding);
    if (!Number.isSafeInteger(index) || index < 0 || index >= binding.sources.length
      || typeof raw !== 'string' || preparationDigest(raw) !== binding.sources[index]!.rawDigest) {
      throw new Error('preparation-item-invalid');
    }
    return this.#readCachedItem(entryCacheKey(binding, index), raw);
  }
  /** Reuse input-independent candidates for the same scoped entry and exact text. */
  readSourceCache(scopeDigest: string, source: PreparationSource, raw: string): PreparationItem | null {
    const key = sourceCacheKey(scopeDigest, source);
    if (typeof raw !== 'string' || preparationDigest(raw) !== source.rawDigest) throw new Error('preparation-item-invalid');
    return this.#readCachedItem(key, raw);
  }
  #readCachedItem(key: string, raw: string): PreparationItem | null {
    const row = this.db.prepare('SELECT item_json FROM worldbook_preparation_entry_cache_v1 WHERE entry_key=?')
      .get(key) as { item_json: string } | undefined;
    if (!row) return null;
    try { return validateItem(JSON.parse(row.item_json), raw); }
    catch { return null; }
  }
  /** Ready denotes stored candidates only, not semantic completeness or a consumption receipt. */
  finish(binding: PreparationBinding, token: string, failed = false, now = Date.now()): PreparationStatus {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    return atomic(this.db, () => {
      const row = this.db.prepare("SELECT count(*) AS total, sum(CASE WHEN json_valid(candidates_json) AND json_type(candidates_json)='object' AND json_extract(candidates_json,'$.status')='complete' THEN 1 ELSE 0 END) AS done FROM worldbook_preparation_item_v1 WHERE task_id=?").get(taskId) as {total:number; done:number};
      const status: PreparationStatus = failed ? 'failed' : row.total > 0 && row.done === row.total ? 'ready' : 'partial';
      const result = this.db.prepare("UPDATE worldbook_preparation_task_v1 SET status=?, lease_token=NULL,lease_until=NULL,updated_ms=? WHERE task_id=? AND binding_json=? AND status='running' AND lease_token=? AND lease_until>?").run(status, now, taskId, json, token, now);
      if (result.changes !== 1) throw new Error('preparation-lease-lost');
      return status;
    });
  }
  /** Binding must be reconstructed from current host-owned evidence, not persisted model output. */
  read(binding: PreparationBinding, raws: readonly string[]): { status: PreparationStatus; items: readonly (PreparationItem | null)[] } | null {
    const json = validateBinding(binding), taskId = preparationDigest(json);
    if (!Array.isArray(raws) || raws.length !== binding.sources.length || raws.some((raw, i) => typeof raw !== 'string' || preparationDigest(raw) !== binding.sources[i]!.rawDigest)) throw new Error('preparation-source-stale');
    const row = this.db.prepare('SELECT status FROM worldbook_preparation_task_v1 WHERE task_id=? AND binding_json=?').get(taskId, json) as {status:PreparationStatus} | undefined;
    if (!row) return null;
    const items = this.db.prepare('SELECT item_index,source_json,candidates_json FROM worldbook_preparation_item_v1 WHERE task_id=? ORDER BY item_index').all(taskId) as unknown as {item_index:number;source_json:string;candidates_json:string|null}[];
    if (!['pending','running','partial','ready','failed','stale'].includes(row.status) || items.length !== binding.sources.length
      || items.some((item, i) => item.item_index !== i || item.source_json !== JSON.stringify([binding.sources[i]!.assetId, binding.sources[i]!.entryUid, binding.sources[i]!.rawDigest, binding.sources[i]!.activationDigest]))) throw new Error('preparation-store-corrupt');
    let decoded: (PreparationItem | null)[];
    try { decoded = items.map((item, i) => item.candidates_json === null ? null : validateItem(JSON.parse(item.candidates_json), raws[i]!)); }
    catch { throw new Error('preparation-store-corrupt'); }
    if (row.status === 'ready' && decoded.some(item => item?.status !== 'complete')) throw new Error('preparation-store-corrupt');
    return { status: row.status, items: decoded };
  }
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Metadata-only identity for the exact input and ordered sources selected by the host. */
export interface InputWorldbookSource {
  readonly rowId: number;
  readonly book: string;
  readonly uid: string;
  readonly raw: string;
  /** Canonical activation metadata captured from the authoritative source. */
  readonly activationRevision: string;
}
export interface InputWorldbookLock {
  readonly version: 'input-worldbook-lock-v1';
  readonly sessionId: string;
  readonly branchId: string;
  readonly stateRevision: string;
  readonly inputDigest: string;
  readonly queryPlanVersion: string;
  readonly sources: readonly Readonly<{ rowId: number; book: string; uid: string; rawDigest: string; activationRevision: string }>[];
  readonly digest: string;
}
const sha = (s: string): string => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
const nonempty = (s: unknown): s is string => typeof s === 'string' && s.length > 0;

/** Freeze the host's selection; this function does not search or expand its scope. */
export function captureInputWorldbookLock(input: {
  readonly sessionId: string; readonly branchId: string; readonly stateRevision: string;
  readonly currentInput: string; readonly queryPlanVersion: string; readonly sources: readonly InputWorldbookSource[];
}): InputWorldbookLock {
  if (![input.sessionId, input.branchId, input.stateRevision, input.queryPlanVersion].every(nonempty)
    || typeof input.currentInput !== 'string' || !Array.isArray(input.sources)) throw new Error('worldbook-lock-invalid');
  const seen = new Set<number>();
  const sources = input.sources.map(source => {
    if (!Number.isSafeInteger(source.rowId) || source.rowId < 1 || seen.has(source.rowId)
      || typeof source.book !== 'string' || typeof source.uid !== 'string' || typeof source.raw !== 'string'
      || !nonempty(source.activationRevision)) throw new Error('worldbook-lock-invalid');
    seen.add(source.rowId);
    return Object.freeze({ rowId: source.rowId, book: source.book, uid: source.uid,
      rawDigest: sha(source.raw), activationRevision: source.activationRevision });
  });
  const body = { version: 'input-worldbook-lock-v1' as const, sessionId: input.sessionId,
    branchId: input.branchId, stateRevision: input.stateRevision, inputDigest: sha(input.currentInput),
    queryPlanVersion: input.queryPlanVersion, sources: Object.freeze(sources) };
  return Object.freeze({ ...body, digest: sha(JSON.stringify(body)) });
}

/** Recompute from the same source authority before consuming a saved lock. */
export function assertInputWorldbookLockCurrent(lock: InputWorldbookLock,
  current: Parameters<typeof captureInputWorldbookLock>[0]): void {
  const expected = captureInputWorldbookLock(current);
  // Compare every canonical field, not only a digest supplied by the caller.
  if (JSON.stringify(lock) !== JSON.stringify(expected)) throw new Error('worldbook-lock-stale');
}

/** Bind a host selection to SQLite authority, including additions and toggles. */
export function captureInputWorldbookAuthority(db: DatabaseSync, input: {
  readonly sessionId: string; readonly branchId: string; readonly stateRevision: string;
  readonly currentInput: string; readonly queryPlanVersion: string;
  readonly selected: readonly { readonly id: number; readonly uid: string; readonly book: string; readonly content: string; readonly constant: boolean }[];
}): { readonly lock: InputWorldbookLock; assertCurrent(): void } {
  const read = () => db.prepare('SELECT * FROM lorebook_entry WHERE active=1 ORDER BY id').all() as Record<string, unknown>[];
  const rows = read();
  const sourceRevision = sha(JSON.stringify(rows));
  const byId = new Map(rows.map(row => [row.id, row]));
  const sources = input.selected.map(entry => {
    const row = byId.get(entry.id);
    if (!row || row.uid !== entry.uid || row.book !== entry.book || row.content !== entry.content
      || (row.constant === 1) !== entry.constant) throw new Error('worldbook-lock-source-stale');
    return { rowId: entry.id, book: entry.book, uid: entry.uid, raw: entry.content,
      activationRevision: sha(JSON.stringify(row)) };
  });
  const lock = captureInputWorldbookLock({ ...input, sources });
  return Object.freeze({ lock, assertCurrent() {
    if (sha(JSON.stringify(read())) !== sourceRevision) throw new Error('worldbook-lock-source-stale');
  } });
}

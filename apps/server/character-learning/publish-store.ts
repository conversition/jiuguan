import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Included by the owner of character-learning.sqlite's versioned migration. */
export const CHARACTER_PUBLICATION_JOURNAL_SQL = `
CREATE TABLE IF NOT EXISTS cl_publication_journal (
 publish_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, asset_id TEXT NOT NULL,
 candidate_digest TEXT NOT NULL, before_revision TEXT NOT NULL, after_revision TEXT NOT NULL,
 before_raw TEXT NOT NULL, after_raw TEXT NOT NULL, before_digest TEXT NOT NULL, after_digest TEXT NOT NULL,
 stage TEXT NOT NULL CHECK(stage IN ('prepared','asset-written','committed','conflict','cancelled')),
 receipt_digest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cl_publication_active_asset ON cl_publication_journal(asset_id)
 WHERE stage IN ('prepared','asset-written');
`;
export const CHARACTER_PUBLICATION_TARGET_SQL = `
CREATE TABLE IF NOT EXISTS cl_publication_target (
 publish_id TEXT NOT NULL REFERENCES cl_publication_journal(publish_id), session_id TEXT NOT NULL,
 before_revision TEXT NOT NULL, after_revision TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','applied')), receipt_digest TEXT,
 PRIMARY KEY(publish_id,session_id)
);
`;
/** Immutable host-owned material required to safely reconstruct target commits after restart. */
export const CHARACTER_PUBLICATION_PAYLOAD_SQL = `
CREATE TABLE IF NOT EXISTS cl_publication_payload (
 publish_id TEXT PRIMARY KEY REFERENCES cl_publication_journal(publish_id), owner_session_id TEXT NOT NULL,
 job_id TEXT NOT NULL, snapshot_digest TEXT NOT NULL, candidate_json TEXT NOT NULL,
 entry_uid TEXT NOT NULL, book_file TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS cl_publication_payload_immutable BEFORE UPDATE ON cl_publication_payload
 BEGIN SELECT RAISE(ABORT, 'character-publication-payload-immutable'); END;
CREATE TABLE IF NOT EXISTS cl_publication_target_binding (
 publish_id TEXT NOT NULL, session_id TEXT NOT NULL, history_epoch INTEGER NOT NULL,
 source_revision TEXT NOT NULL, PRIMARY KEY(publish_id,session_id),
 FOREIGN KEY(publish_id,session_id) REFERENCES cl_publication_target(publish_id,session_id)
);
CREATE TRIGGER IF NOT EXISTS cl_publication_target_binding_immutable BEFORE UPDATE ON cl_publication_target_binding
 BEGIN SELECT RAISE(ABORT, 'character-publication-target-binding-immutable'); END;
`;

export interface PreparedCharacterPublication {
  publishId: string;
  sessionId: string;
  assetId: string;
  candidateDigest: string;
  beforeRevision: string;
  afterRevision: string;
  beforeRaw: string;
  afterRaw: string;
}
export interface PublicationRecord extends PreparedCharacterPublication {
  beforeDigest: string;
  afterDigest: string;
  stage: 'prepared' | 'asset-written' | 'committed' | 'conflict' | 'cancelled';
  receiptDigest: string | null;
  createdAt: string;
  updatedAt: string;
}
export type ReceiptProbe =
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'verified'; publishId: string; candidateDigest: string; assetRevision: string; receiptDigest: string };
export type PublicationRecovery =
  | { status: 'retry-write'; visible: 'before' }
  | { status: 'complete-session'; visible: 'before' }
  | { status: 'commit-journal'; visible: 'after'; receiptDigest: string }
  | { status: 'conflict' | 'reconciliation'; visible: 'unknown' };

const token = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const rawDigest = (raw: string) => `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
function validate(p: PreparedCharacterPublication): void {
  if (!p || !token.test(p.publishId) || !token.test(p.sessionId) || !token.test(p.assetId)
    || !digest.test(p.candidateDigest) || typeof p.beforeRevision !== 'string' || !p.beforeRevision
    || typeof p.afterRevision !== 'string' || !p.afterRevision || p.beforeRevision === p.afterRevision
    || typeof p.beforeRaw !== 'string' || typeof p.afterRaw !== 'string' || p.beforeRaw === p.afterRaw
    || Buffer.byteLength(p.beforeRaw) > 16 * 1024 * 1024 || Buffer.byteLength(p.afterRaw) > 16 * 1024 * 1024)
    throw new Error('character-publication-invalid');
}
function map(row: Record<string, unknown>): PublicationRecord {
  return { publishId: String(row.publish_id), sessionId: String(row.session_id), assetId: String(row.asset_id),
    candidateDigest: String(row.candidate_digest), beforeRevision: String(row.before_revision), afterRevision: String(row.after_revision),
    beforeRaw: String(row.before_raw), afterRaw: String(row.after_raw), beforeDigest: String(row.before_digest), afterDigest: String(row.after_digest),
    stage: row.stage as PublicationRecord['stage'], receiptDigest: row.receipt_digest === null ? null : String(row.receipt_digest),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}

/** No I/O: the caller must probe the physical asset and verify the owner receipt. */
export function decidePublicationRecovery(record: PublicationRecord, physical: { revision: string; raw: string }, receipt: ReceiptProbe): PublicationRecovery {
  validate(record);
  if (rawDigest(record.beforeRaw) !== record.beforeDigest || rawDigest(record.afterRaw) !== record.afterDigest)
    return { status: 'reconciliation', visible: 'unknown' };
  const before = physical.revision === record.beforeRevision && rawDigest(physical.raw) === record.beforeDigest;
  const after = physical.revision === record.afterRevision && rawDigest(physical.raw) === record.afterDigest;
  if (!before && !after) return { status: 'conflict', visible: 'unknown' };
  if (receipt.status === 'invalid') return { status: 'reconciliation', visible: 'unknown' };
  if (receipt.status === 'verified') {
    if (!after || receipt.publishId !== record.publishId || receipt.candidateDigest !== record.candidateDigest
      || receipt.assetRevision !== record.afterRevision || !digest.test(receipt.receiptDigest))
      return { status: 'reconciliation', visible: 'unknown' };
    return { status: 'commit-journal', visible: 'after', receiptDigest: receipt.receiptDigest };
  }
  if (record.stage === 'conflict' || record.stage === 'cancelled') return { status: 'conflict', visible: 'unknown' };
  if (record.stage === 'committed') return { status: 'reconciliation', visible: 'unknown' };
  return before ? { status: 'retry-write', visible: 'before' } : { status: 'complete-session', visible: 'before' };
}

/** Database-owned journal. Construction does not migrate or acquire publication authority. */
export class CharacterPublicationJournal {
  constructor(private readonly db: DatabaseSync) {}
  /** Persist the exact candidate and every target before the physical file can change. */
  prepareBundle(input: { publication: PreparedCharacterPublication; jobId: string; snapshotDigest: string;
    candidateJson: string; entryUid: string; bookFile: string;
    targets: readonly { sessionId: string; historyEpoch: number; sourceRevision: string }[] }): PublicationRecord {
    if (!Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 16
      || !input.targets.some(target => target.sessionId === input.publication.sessionId)
      || new Set(input.targets.map(target => target.sessionId)).size !== input.targets.length)
      throw new Error('character-publication-target-list-invalid');
    this.db.exec('SAVEPOINT character_publication_bundle');
    try {
    const existing = this.get(input.publication.publishId);
    if (existing) {
      const payload = this.readPayload(existing.publishId,existing.sessionId);
      const ids = input.targets.map(target => target.sessionId).sort();
      if (Object.entries(input.publication).some(([key,value]) => existing[key as keyof PreparedCharacterPublication] !== value)
        || !payload || payload.jobId !== input.jobId || payload.snapshotDigest !== input.snapshotDigest
        || payload.candidateJson !== input.candidateJson || payload.entryUid !== input.entryUid || payload.bookFile !== input.bookFile
        || JSON.stringify(this.targetSessions(existing.publishId)) !== JSON.stringify(ids)
        || input.targets.some(target => { const prior = this.targetBinding(existing.publishId,target.sessionId);
          return !prior || prior.historyEpoch !== target.historyEpoch || prior.sourceRevision !== target.sourceRevision; }))
        throw new Error('character-publication-intent-conflict');
      this.db.exec('RELEASE character_publication_bundle');
      return existing;
    }
      const record = this.prepare(input.publication);
      this.bindPayload({ publishId: record.publishId, ownerSessionId: record.sessionId, jobId: input.jobId,
        snapshotDigest: input.snapshotDigest, candidateJson: input.candidateJson, entryUid: input.entryUid, bookFile: input.bookFile });
      for (const target of input.targets) {
        this.registerTarget(record.publishId,target.sessionId,record.beforeRevision,record.afterRevision);
        this.bindTarget({ publishId: record.publishId, ...target });
      }
      this.db.exec('RELEASE character_publication_bundle');
      return record;
    } catch (error) { this.db.exec('ROLLBACK TO character_publication_bundle; RELEASE character_publication_bundle'); throw error; }
  }
  activeForAsset(assetId: string): PublicationRecord | null {
    if (!token.test(assetId)) throw new Error('character-publication-asset-invalid');
    const row = this.db.prepare(`SELECT * FROM cl_publication_journal j WHERE asset_id=? AND
      (stage IN ('prepared','asset-written') OR (stage='committed' AND EXISTS
        (SELECT 1 FROM cl_publication_target t WHERE t.publish_id=j.publish_id AND t.status='pending')))
      ORDER BY created_at DESC LIMIT 1`).get(assetId) as Record<string, unknown> | undefined;
    return row ? map(row) : null;
  }
  registerTarget(publishId: string, sessionId: string, beforeRevision: string, afterRevision: string): void {
    const record = this.get(publishId);
    if (!record || record.stage !== 'prepared' || !token.test(sessionId)
      || beforeRevision !== record.beforeRevision || afterRevision !== record.afterRevision)
      throw new Error('character-publication-target-invalid');
    this.db.prepare(`INSERT OR IGNORE INTO cl_publication_target(publish_id,session_id,before_revision,after_revision,status)
      VALUES(?,?,?,?,'pending')`).run(publishId,sessionId,beforeRevision,afterRevision);
    const row = this.db.prepare('SELECT * FROM cl_publication_target WHERE publish_id=? AND session_id=?').get(publishId,sessionId);
    if (!row || row.before_revision !== beforeRevision || row.after_revision !== afterRevision) throw new Error('character-publication-target-conflict');
  }
  target(publishId: string, sessionId: string): { status: 'pending' | 'applied'; receiptDigest: string | null } | null {
    const row = this.db.prepare('SELECT status,receipt_digest FROM cl_publication_target WHERE publish_id=? AND session_id=?').get(publishId,sessionId);
    return row ? { status: row.status as 'pending' | 'applied', receiptDigest: row.receipt_digest === null ? null : String(row.receipt_digest) } : null;
  }
  targetSessions(publishId: string): string[] {
    if (!token.test(publishId)) throw new Error('character-publication-identity-invalid');
    return this.db.prepare('SELECT session_id FROM cl_publication_target WHERE publish_id=? ORDER BY session_id')
      .all(publishId).map(row => String(row.session_id));
  }
  hasCompleteBundle(publishId: string): boolean {
    const record = this.get(publishId);
    if (!record) return false;
    const payload = this.readPayload(publishId,record.sessionId), ids = this.targetSessions(publishId);
    return !!payload && rawDigest(payload.candidateJson) === record.candidateDigest && digest.test(payload.snapshotDigest)
      && /^\d{1,15}$/u.test(payload.entryUid) && !!payload.bookFile && ids.length > 0 && ids.length <= 16
      && ids.includes(record.sessionId) && ids.every(id => !!this.targetBinding(publishId,id));
  }
  unfinished(limit = 64): PublicationRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new Error('character-publication-limit-invalid');
    return (this.db.prepare("SELECT * FROM cl_publication_journal WHERE stage IN ('prepared','asset-written') ORDER BY created_at,publish_id LIMIT ?")
      .all(limit) as Record<string, unknown>[]).map(map);
  }
  bindPayload(input: { publishId: string; ownerSessionId: string; jobId: string; snapshotDigest: string;
    candidateJson: string; entryUid: string; bookFile: string }): void {
    const record = this.get(input.publishId);
    if (!record || record.stage !== 'prepared' || record.sessionId !== input.ownerSessionId || !token.test(input.jobId)
      || !digest.test(input.snapshotDigest) || typeof input.candidateJson !== 'string' || Buffer.byteLength(input.candidateJson) > 2_000_000
      || rawDigest(input.candidateJson) !== record.candidateDigest || !/^\d{1,15}$/u.test(input.entryUid)
      || !input.bookFile || input.bookFile.length > 200 || /[\\/\x00-\x1f]/u.test(input.bookFile))
      throw new Error('character-publication-payload-invalid');
    this.db.prepare(`INSERT OR IGNORE INTO cl_publication_payload(publish_id,owner_session_id,job_id,snapshot_digest,candidate_json,entry_uid,book_file)
      VALUES(?,?,?,?,?,?,?)`).run(input.publishId,input.ownerSessionId,input.jobId,input.snapshotDigest,input.candidateJson,input.entryUid,input.bookFile);
    const existing = this.readPayload(input.publishId,input.ownerSessionId);
    if (!existing || existing.jobId !== input.jobId || existing.snapshotDigest !== input.snapshotDigest
      || existing.candidateJson !== input.candidateJson || existing.entryUid !== input.entryUid || existing.bookFile !== input.bookFile)
      throw new Error('character-publication-payload-conflict');
  }
  /** Owner-scoped: a target Session cannot read the source Session's private creation input. */
  readPayload(publishId: string, ownerSessionId: string): { jobId: string; snapshotDigest: string; candidateJson: string; entryUid: string; bookFile: string } | null {
    const row = this.db.prepare('SELECT * FROM cl_publication_payload WHERE publish_id=? AND owner_session_id=?').get(publishId,ownerSessionId);
    return row ? { jobId: String(row.job_id), snapshotDigest: String(row.snapshot_digest), candidateJson: String(row.candidate_json),
      entryUid: String(row.entry_uid), bookFile: String(row.book_file) } : null;
  }
  bindTarget(input: { publishId: string; sessionId: string; historyEpoch: number; sourceRevision: string }): void {
    const record = this.get(input.publishId);
    if (!record || record.stage !== 'prepared' || !this.target(input.publishId,input.sessionId)
      || !Number.isSafeInteger(input.historyEpoch) || input.historyEpoch < 0 || !digest.test(input.sourceRevision))
      throw new Error('character-publication-target-binding-invalid');
    this.db.prepare(`INSERT OR IGNORE INTO cl_publication_target_binding(publish_id,session_id,history_epoch,source_revision)
      VALUES(?,?,?,?)`).run(input.publishId,input.sessionId,input.historyEpoch,input.sourceRevision);
    const old = this.targetBinding(input.publishId,input.sessionId);
    if (!old || old.historyEpoch !== input.historyEpoch || old.sourceRevision !== input.sourceRevision)
      throw new Error('character-publication-target-binding-conflict');
  }
  targetBinding(publishId: string, sessionId: string): { historyEpoch: number; sourceRevision: string } | null {
    const row = this.db.prepare('SELECT history_epoch,source_revision FROM cl_publication_target_binding WHERE publish_id=? AND session_id=?').get(publishId,sessionId);
    return row ? { historyEpoch: Number(row.history_epoch), sourceRevision: String(row.source_revision) } : null;
  }
  hasTargets(publishId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM cl_publication_target WHERE publish_id=? LIMIT 1').get(publishId);
  }
  pendingTargets(limit = 64): readonly { publishId: string; sessionId: string }[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new Error('character-publication-target-limit-invalid');
    return (this.db.prepare(`SELECT t.publish_id,t.session_id FROM cl_publication_target t
      JOIN cl_publication_journal j ON j.publish_id=t.publish_id
      WHERE t.status='pending' AND j.stage='committed' ORDER BY j.created_at,t.session_id LIMIT ?`).all(limit) as Record<string, unknown>[])
      .map(row => ({ publishId: String(row.publish_id), sessionId: String(row.session_id) }));
  }
  hasPendingForSession(sessionId: string): boolean {
    if (!token.test(sessionId)) throw new Error('character-publication-session-invalid');
    return !!this.db.prepare(`SELECT 1 FROM cl_publication_journal j WHERE
      (j.session_id=? OR EXISTS(SELECT 1 FROM cl_publication_target t WHERE t.publish_id=j.publish_id AND t.session_id=?))
      AND (j.stage IN ('prepared','asset-written') OR (j.stage='committed' AND EXISTS
        (SELECT 1 FROM cl_publication_target t WHERE t.publish_id=j.publish_id AND t.status='pending'))) LIMIT 1`).get(sessionId,sessionId);
  }
  markTargetApplied(publishId: string, sessionId: string, verified: ReceiptProbe & { sessionId: string }): void {
    const record = this.get(publishId);
    if (!record || verified.sessionId !== sessionId || verified.status !== 'verified' || verified.publishId !== publishId
      || verified.candidateDigest !== record.candidateDigest || verified.assetRevision !== record.afterRevision
      || !digest.test(verified.receiptDigest)) throw new Error('character-publication-target-receipt-invalid');
    const changed = this.db.prepare("UPDATE cl_publication_target SET status='applied',receipt_digest=? WHERE publish_id=? AND session_id=? AND status='pending'")
      .run(verified.receiptDigest,publishId,sessionId).changes;
    const current = this.target(publishId,sessionId);
    if (changed !== 1 && !(current?.status === 'applied' && current.receiptDigest === verified.receiptDigest))
      throw new Error('character-publication-target-conflict');
  }
  get(publishId: string): PublicationRecord | null {
    const row = this.db.prepare('SELECT * FROM cl_publication_journal WHERE publish_id=?').get(publishId) as Record<string, unknown> | undefined;
    return row ? map(row) : null;
  }
  prepare(input: PreparedCharacterPublication): PublicationRecord {
    validate(input);
    const previous = this.get(input.publishId);
    if (previous) {
      if (Object.entries(input).some(([key, value]) => previous[key as keyof PreparedCharacterPublication] !== value))
        throw new Error('character-publication-intent-conflict');
      return previous;
    }
    if (this.activeForAsset(input.assetId)) throw new Error('character-publication-asset-pending');
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO cl_publication_journal
      (publish_id,session_id,asset_id,candidate_digest,before_revision,after_revision,before_raw,after_raw,before_digest,after_digest,stage,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'prepared',?,?)`).run(input.publishId, input.sessionId, input.assetId, input.candidateDigest,
        input.beforeRevision, input.afterRevision, input.beforeRaw, input.afterRaw, rawDigest(input.beforeRaw), rawDigest(input.afterRaw), now, now);
    return this.get(input.publishId)!;
  }
  markAssetWritten(publishId: string): void {
    const changes = this.db.prepare("UPDATE cl_publication_journal SET stage='asset-written',updated_at=? WHERE publish_id=? AND stage='prepared'")
      .run(new Date().toISOString(), publishId).changes;
    if (changes !== 1 && this.get(publishId)?.stage !== 'asset-written') throw new Error('character-publication-transition-invalid');
  }
  /** Caller must supply a previously verified owner receipt, never a model-provided digest. */
  recordCommit(publishId: string, receiptDigest: string): void {
    if (!digest.test(receiptDigest)) throw new Error('character-publication-receipt-invalid');
    const changes = this.db.prepare("UPDATE cl_publication_journal SET stage='committed',receipt_digest=?,updated_at=? WHERE publish_id=? AND stage IN ('prepared','asset-written')")
      .run(receiptDigest, new Date().toISOString(), publishId).changes;
    const current = this.get(publishId);
    if (changes !== 1 && !(current?.stage === 'committed' && current.receiptDigest === receiptDigest))
      throw new Error('character-publication-transition-invalid');
  }
}

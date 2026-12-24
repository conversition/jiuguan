import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sqliteTransaction } from '../sqlite-transaction.ts';
import { validateCharacterLearningCandidateForJob } from './candidate-validator.ts';
import { CHARACTER_PUBLICATION_JOURNAL_SQL, CHARACTER_PUBLICATION_TARGET_SQL, CHARACTER_PUBLICATION_PAYLOAD_SQL, CharacterPublicationJournal } from './publish-store.ts';

/** Durable task metadata only. This store does not grant model or publication authority. */
export const CHARACTER_LEARNING_DB_FILE = 'character-learning.sqlite';
export const CHARACTER_LEARNING_APPLICATION_ID = 0x4a47434c;
export const CHARACTER_LEARNING_SCHEMA_VERSION = 11;
export type LearningKind = 'learn-worldbook' | 'create-character' | 'refresh-character' | 'refresh-introduction';
export type LearningPhase = 'snapshot' | 'learn' | 'retrieve' | 'generate' | 'validate' | 'publish' | 'index' | 'done';
export interface LearningClaim { jobId: string; sessionId: string; owner: string; generation: number; leaseUntil: number }
export interface LearningJob { jobId: string; sessionId: string; partition: 'nsf' | 'nsfw'; kind: LearningKind; status: string;
  phase: LearningPhase; revision: number; generation: number; settingsRevision?: number; createdAt: number; updatedAt: number; retryAt: number | null }
export interface LearningEnqueue { sessionId: string; partition: 'nsf' | 'nsfw'; requestKey: string; requestDigest: string;
  settingsRevision: number; kind: LearningKind }
export interface DurableLearningRequest { readonly instruction: string; readonly sourceAssetIds: readonly string[];
  readonly targetAssetId: string; readonly providerProfileId: string; readonly outputTokens: number; readonly dailyLimit: number; readonly maxInputTokens?: number }

const REQUEST_SCHEMA = `
CREATE TABLE cl_job_request (job_id TEXT PRIMARY KEY REFERENCES cl_job(id), session_id TEXT NOT NULL,
 request_json TEXT NOT NULL, request_digest TEXT NOT NULL);
CREATE TRIGGER cl_job_request_immutable BEFORE UPDATE ON cl_job_request BEGIN SELECT RAISE(ABORT,'request-immutable'); END;
`;
const SNAPSHOT_SCHEMA = `
CREATE TABLE cl_job_snapshot (job_id TEXT PRIMARY KEY REFERENCES cl_job(id), session_id TEXT NOT NULL,
 snapshot_json TEXT NOT NULL, snapshot_digest TEXT NOT NULL);
CREATE TRIGGER cl_job_snapshot_immutable BEFORE UPDATE ON cl_job_snapshot BEGIN SELECT RAISE(ABORT,'snapshot-immutable'); END;
`;
const SETTINGS_SCHEMA = `CREATE TABLE cl_settings (session_id TEXT NOT NULL, partition TEXT NOT NULL,
 revision INTEGER NOT NULL, settings_json TEXT NOT NULL, PRIMARY KEY(session_id,partition));`;
const VALIDATION_SCHEMA = `CREATE TABLE cl_candidate_validation (artifact_id TEXT PRIMARY KEY REFERENCES cl_artifact(id),
 status TEXT NOT NULL CHECK(status IN ('valid','invalid')), reason TEXT);`;
const ERROR_SCHEMA = `CREATE TABLE cl_job_error (job_id TEXT PRIMARY KEY REFERENCES cl_job(id), code TEXT NOT NULL, phase TEXT NOT NULL);`;
const USAGE_TOMBSTONE_SCHEMA = `CREATE TABLE cl_usage_tombstone (attempt_id TEXT PRIMARY KEY, owner_digest TEXT NOT NULL,
 period TEXT NOT NULL, outcome TEXT NOT NULL, usage_state TEXT NOT NULL, reserved_input INTEGER NOT NULL,
 reserved_output INTEGER NOT NULL, actual_input INTEGER, actual_output INTEGER);`;
const CANDIDATE_REVISION_SCHEMA = `CREATE TABLE cl_candidate_revision (
 artifact_id TEXT PRIMARY KEY REFERENCES cl_artifact(id), parent_artifact_id TEXT NOT NULL REFERENCES cl_artifact(id),
 parent_digest TEXT NOT NULL, candidate_digest TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
 source_job_revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(parent_artifact_id,candidate_digest));
CREATE TRIGGER cl_candidate_revision_immutable BEFORE UPDATE ON cl_candidate_revision BEGIN SELECT RAISE(ABORT,'candidate-revision-immutable'); END;`;
export const CHARACTER_LEARNING_ERROR_CODES = ['source-unavailable','source-stale','budget-exhausted','configuration-stale',
  'provider-timeout','provider-rate-limited','provider-rejected','provider-unavailable','provider-outcome-unknown','recovery-required','generation-failed'] as const;
export type CharacterLearningErrorCode = (typeof CHARACTER_LEARNING_ERROR_CODES)[number];

const SCHEMA = `
CREATE TABLE cl_job (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, partition TEXT NOT NULL CHECK(partition IN ('nsf','nsfw')),
  request_key TEXT NOT NULL, request_digest TEXT NOT NULL, settings_revision INTEGER NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  owner TEXT, generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, retry_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0, wait_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(session_id,partition,request_key));
CREATE UNIQUE INDEX cl_one_running ON cl_job(session_id) WHERE status='running';
CREATE TABLE cl_artifact (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES cl_job(id),
  attempt_id TEXT UNIQUE, stage TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TRIGGER cl_artifact_no_update BEFORE UPDATE ON cl_artifact BEGIN SELECT RAISE(ABORT,'artifact-immutable'); END;
CREATE TABLE cl_attempt (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES cl_job(id), generation INTEGER NOT NULL,
  stage TEXT NOT NULL, request_digest TEXT NOT NULL, period TEXT NOT NULL, outcome TEXT NOT NULL, usage_state TEXT NOT NULL,
  reserved_input INTEGER NOT NULL, reserved_output INTEGER NOT NULL, actual_input INTEGER, actual_output INTEGER,
  response_id TEXT REFERENCES cl_artifact(id), UNIQUE(job_id,stage,id));
CREATE TABLE cl_budget (session_id TEXT NOT NULL, partition TEXT NOT NULL, period TEXT NOT NULL,
  reserved INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(session_id,partition,period));`;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const PHASES: readonly LearningPhase[] = ['snapshot','learn','retrieve','generate','validate','publish','index','done'];
const KINDS: readonly LearningKind[] = ['learn-worldbook','create-character','refresh-character','refresh-introduction'];
const validInt = (n: number) => Number.isSafeInteger(n) && n >= 0;
const id = (prefix: string) => prefix + randomUUID().replaceAll('-', '');

export class CharacterLearningStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    const db = new DatabaseSync(path); this.#db = db;
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000;');
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      const app = Number(db.prepare('PRAGMA application_id').get()?.application_id);
      if (version === 0 && app === 0) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) throw new Error('character-learning-database-not-empty');
        sqliteTransaction(db, () => { db.exec(SCHEMA); db.exec(CHARACTER_PUBLICATION_JOURNAL_SQL); db.exec(REQUEST_SCHEMA); db.exec(SNAPSHOT_SCHEMA); db.exec(SETTINGS_SCHEMA); db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec(`PRAGMA application_id=${CHARACTER_LEARNING_APPLICATION_ID}; PRAGMA user_version=7;`); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 1) {
        sqliteTransaction(db, () => { db.exec(CHARACTER_PUBLICATION_JOURNAL_SQL); db.exec(REQUEST_SCHEMA); db.exec(SNAPSHOT_SCHEMA); db.exec(SETTINGS_SCHEMA); db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 2) {
        sqliteTransaction(db, () => { db.exec(REQUEST_SCHEMA); db.exec(SNAPSHOT_SCHEMA); db.exec(SETTINGS_SCHEMA); db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 3) {
        sqliteTransaction(db, () => { db.exec(SNAPSHOT_SCHEMA); db.exec(SETTINGS_SCHEMA); db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 4) {
        sqliteTransaction(db, () => { db.exec(SETTINGS_SCHEMA); db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 5) {
        sqliteTransaction(db, () => { db.exec(CHARACTER_PUBLICATION_TARGET_SQL); db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if (app === CHARACTER_LEARNING_APPLICATION_ID && version === 6) {
        sqliteTransaction(db, () => { db.exec(VALIDATION_SCHEMA); db.exec('PRAGMA user_version=7'); });
      } else if ((version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11) || app !== CHARACTER_LEARNING_APPLICATION_ID) throw new Error('character-learning-schema-unsupported');
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) === 7) {
        sqliteTransaction(db, () => { db.exec(ERROR_SCHEMA); db.exec('PRAGMA user_version=8'); });
      }
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) === 8) {
        sqliteTransaction(db, () => { db.exec(CHARACTER_PUBLICATION_PAYLOAD_SQL); db.exec('PRAGMA user_version=9'); });
      }
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) === 9) {
        sqliteTransaction(db, () => { db.exec(USAGE_TOMBSTONE_SCHEMA); db.exec('PRAGMA user_version=10'); });
      }
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) === 10) {
        sqliteTransaction(db, () => { db.exec(CANDIDATE_REVISION_SCHEMA); db.exec('PRAGMA user_version=11'); });
      }
      db.exec('PRAGMA journal_mode=WAL');
    } catch (e) { db.close(); throw e; }
  }
  close(): void { this.#db.close(); }
  publicationJournal(): CharacterPublicationJournal { return new CharacterPublicationJournal(this.#db); }
  #job(row: Record<string, unknown>): LearningJob { return { jobId: String(row.id), sessionId: String(row.session_id),
    partition: row.partition as LearningJob['partition'], kind: row.kind as LearningKind, status: String(row.status),
    phase: row.phase as LearningPhase, revision: Number(row.revision), generation: Number(row.generation), settingsRevision: Number(row.settings_revision),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), retryAt: row.retry_at === null ? null : Number(row.retry_at) }; }
  get(jobId: string, sessionId: string): LearningJob | null {
    const row = this.#db.prepare('SELECT * FROM cl_job WHERE id=? AND session_id=?').get(jobId, sessionId);
    return row ? this.#job(row) : null;
  }
  /** Bind a physical Provider call to the live job lease and its own attempt. */
  isLiveAttempt(sessionId: string, jobId: string, attemptId: string, now = Date.now()): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM cl_job j JOIN cl_attempt a ON a.job_id=j.id AND a.generation=j.generation
      WHERE j.id=? AND j.session_id=? AND j.status='running' AND j.lease_until>?
        AND a.id=? AND a.stage='generate' AND a.outcome IN ('reserved','dispatching')`).get(jobId,sessionId,now,attemptId);
  }
  list(sessionId: string): LearningJob[] { return this.#db.prepare('SELECT * FROM cl_job WHERE session_id=? ORDER BY created_at DESC,id DESC LIMIT 100').all(sessionId).map(row => this.#job(row)); }
  readSettings(sessionId: string, partition: 'nsf' | 'nsfw'): { revision: number; value: unknown } | null {
    const row = this.#db.prepare('SELECT revision,settings_json FROM cl_settings WHERE session_id=? AND partition=?').get(sessionId, partition);
    return row ? { revision: Number(row.revision), value: JSON.parse(String(row.settings_json)) as unknown } : null;
  }
  /** Host must validate settings and authorization before invoking; expected revision guards concurrent edits. */
  writeSettings(sessionId: string, partition: 'nsf' | 'nsfw', expectedRevision: number, value: unknown): number {
    if (!TOKEN.test(sessionId) || !['nsf','nsfw'].includes(partition) || !validInt(expectedRevision)) throw new Error('character-learning-settings-invalid');
    const raw = JSON.stringify(value);
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32000) throw new Error('character-learning-settings-invalid');
    return sqliteTransaction(this.#db, () => {
      const existing = this.readSettings(sessionId, partition);
      if ((existing?.revision ?? 0) !== expectedRevision) throw new Error('character-learning-settings-conflict');
      const revision = expectedRevision + 1;
      this.#db.prepare(`INSERT INTO cl_settings(session_id,partition,revision,settings_json) VALUES(?,?,?,?)
        ON CONFLICT(session_id,partition) DO UPDATE SET revision=excluded.revision,settings_json=excluded.settings_json`)
        .run(sessionId, partition, revision, raw);
      return revision;
    });
  }
  /** Publication reconciliation must be completed before deleting its owning session. */
  deleteInactiveSession(sessionId: string): void {
    if (!TOKEN.test(sessionId)) throw new Error('character-learning-input-invalid');
    sqliteTransaction(this.#db, () => {
      if (this.#db.prepare("SELECT 1 FROM cl_job WHERE session_id=? AND status='running' LIMIT 1").get(sessionId)
        || this.#db.prepare('SELECT 1 FROM cl_publication_journal WHERE session_id=? LIMIT 1').get(sessionId))
        throw new Error('character-learning-session-reconciliation-required');
      const ownerDigest = 'sha256:' + createHash('sha256').update(sessionId).digest('hex');
      this.#db.prepare(`INSERT OR IGNORE INTO cl_usage_tombstone
        (attempt_id,owner_digest,period,outcome,usage_state,reserved_input,reserved_output,actual_input,actual_output)
        SELECT a.id,?,a.period,a.outcome,a.usage_state,a.reserved_input,a.reserved_output,a.actual_input,a.actual_output
        FROM cl_attempt a JOIN cl_job j ON j.id=a.job_id WHERE j.session_id=?`).run(ownerDigest,sessionId);
      this.#db.prepare('DELETE FROM cl_candidate_revision WHERE artifact_id IN (SELECT a.id FROM cl_artifact a JOIN cl_job j ON j.id=a.job_id WHERE j.session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM cl_candidate_validation WHERE artifact_id IN (SELECT a.id FROM cl_artifact a JOIN cl_job j ON j.id=a.job_id WHERE j.session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM cl_job_error WHERE job_id IN (SELECT id FROM cl_job WHERE session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM cl_attempt WHERE job_id IN (SELECT id FROM cl_job WHERE session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM cl_artifact WHERE job_id IN (SELECT id FROM cl_job WHERE session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM cl_job_request WHERE session_id=?').run(sessionId);
      this.#db.prepare('DELETE FROM cl_job_snapshot WHERE session_id=?').run(sessionId);
      this.#db.prepare('DELETE FROM cl_job WHERE session_id=?').run(sessionId);
      this.#db.prepare('DELETE FROM cl_budget WHERE session_id=?').run(sessionId);
      this.#db.prepare('DELETE FROM cl_settings WHERE session_id=?').run(sessionId);
    });
  }
  /** Atomically bind the actual requested input to the job; never persist credentials. */
  enqueueWithRequest(input: Omit<LearningEnqueue, 'requestDigest'>, request: DurableLearningRequest, now = Date.now()): LearningJob {
    if (!request || typeof request.instruction !== 'string' || request.instruction.length > 12000
      || !Array.isArray(request.sourceAssetIds) || request.sourceAssetIds.length > 128
      || request.sourceAssetIds.some(v => typeof v !== 'string' || !TOKEN.test(v))
      || new Set(request.sourceAssetIds).size !== request.sourceAssetIds.length
      || !TOKEN.test(request.targetAssetId) || !TOKEN.test(request.providerProfileId)
      || (request.maxInputTokens !== undefined && (!Number.isSafeInteger(request.maxInputTokens) || request.maxInputTokens < 1 || request.maxInputTokens > 1_000_000))
      || !Number.isSafeInteger(request.outputTokens) || request.outputTokens < 1 || request.outputTokens > 16000
      || !Number.isSafeInteger(request.dailyLimit) || request.dailyLimit < request.outputTokens)
      throw new Error('character-learning-request-invalid');
    const raw = JSON.stringify({ instruction: request.instruction, sourceAssetIds: [...request.sourceAssetIds],
      targetAssetId: request.targetAssetId, providerProfileId: request.providerProfileId,
      outputTokens: request.outputTokens, dailyLimit: request.dailyLimit, ...(request.maxInputTokens === undefined ? {} : { maxInputTokens:request.maxInputTokens }) });
    const requestDigest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
    return sqliteTransaction(this.#db, () => {
      const job = this.#enqueueInTransaction({ ...input, requestDigest }, now);
      const existing = this.#db.prepare('SELECT request_json,request_digest FROM cl_job_request WHERE job_id=?').get(job.jobId);
      if (existing) {
        if (existing.request_json !== raw || existing.request_digest !== requestDigest) throw new Error('character-learning-idempotency-conflict');
      } else this.#db.prepare('INSERT INTO cl_job_request(job_id,session_id,request_json,request_digest) VALUES(?,?,?,?)')
        .run(job.jobId,input.sessionId,raw,requestDigest);
      return job;
    });
  }
  readRequest(sessionId: string, jobId: string): DurableLearningRequest | null {
    const row = this.#db.prepare(`SELECT r.request_json,r.request_digest FROM cl_job_request r
      JOIN cl_job j ON j.id=r.job_id AND j.session_id=r.session_id WHERE r.job_id=? AND r.session_id=?`).get(jobId,sessionId);
    if (!row) return null;
    const raw = String(row.request_json);
    if ('sha256:' + createHash('sha256').update(raw).digest('hex') !== row.request_digest) throw new Error('character-learning-request-corrupt');
    return JSON.parse(raw) as DurableLearningRequest;
  }
  /** Caller validates scope and snapshot contents before freezing them under a live claim. */
  saveSnapshot(claim: LearningClaim, snapshot: { sessionId: string; revision: string; instruction: string;
    evidence: readonly { ref: string; text: string }[]; inputTokens: number; outputTokens: number; dailyLimit: number }, now = Date.now(), requireSettingsFence = false): void {
    if (!snapshot || snapshot.sessionId !== claim.sessionId || typeof snapshot.revision !== 'string' || !snapshot.revision
      || typeof snapshot.instruction !== 'string' || !Array.isArray(snapshot.evidence)) throw new Error('character-learning-snapshot-invalid');
    const raw = JSON.stringify(snapshot);
    if (Buffer.byteLength(raw) > 240000) throw new Error('character-learning-snapshot-invalid');
    const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
    sqliteTransaction(this.#db, () => {
      this.#assertClaim(claim,now);
      if (requireSettingsFence) this.#assertSettings(claim);
      const existing = this.#db.prepare('SELECT snapshot_json,snapshot_digest FROM cl_job_snapshot WHERE job_id=?').get(claim.jobId);
      if (existing) { if (existing.snapshot_json !== raw || existing.snapshot_digest !== digest) throw new Error('character-learning-snapshot-conflict'); }
      else this.#db.prepare('INSERT INTO cl_job_snapshot(job_id,session_id,snapshot_json,snapshot_digest) VALUES(?,?,?,?)')
        .run(claim.jobId,claim.sessionId,raw,digest);
    });
  }
  readSnapshot(sessionId: string, jobId: string): unknown | null {
    const row = this.#db.prepare('SELECT snapshot_json,snapshot_digest FROM cl_job_snapshot WHERE session_id=? AND job_id=?').get(sessionId,jobId);
    if (!row) return null;
    const raw = String(row.snapshot_json);
    if ('sha256:' + createHash('sha256').update(raw).digest('hex') !== row.snapshot_digest) throw new Error('character-learning-snapshot-corrupt');
    return JSON.parse(raw) as unknown;
  }
  enqueue(input: LearningEnqueue, now = Date.now()): LearningJob {
    return sqliteTransaction(this.#db, () => this.#enqueueInTransaction(input, now));
  }
  #enqueueInTransaction(input: LearningEnqueue, now: number): LearningJob {
    if (!TOKEN.test(input.sessionId) || !TOKEN.test(input.requestKey) || !DIGEST.test(input.requestDigest)
      || !['nsf','nsfw'].includes(input.partition) || !KINDS.includes(input.kind) || !validInt(input.settingsRevision) || !validInt(now)) throw new Error('character-learning-input-invalid');
      const prior = this.#db.prepare('SELECT * FROM cl_job WHERE session_id=? AND partition=? AND request_key=?').get(input.sessionId,input.partition,input.requestKey);
      if (prior) {
        if (prior.request_digest !== input.requestDigest || prior.kind !== input.kind || prior.settings_revision !== input.settingsRevision) throw new Error('character-learning-idempotency-conflict');
        return this.#job(prior);
      }
      const jobId = id('clj_');
      this.#db.prepare("INSERT INTO cl_job(id,session_id,partition,request_key,request_digest,settings_revision,kind,status,phase,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'queued','snapshot',?,?)")
        .run(jobId,input.sessionId,input.partition,input.requestKey,input.requestDigest,input.settingsRevision,input.kind,now,now);
      return this.get(jobId,input.sessionId)!;
  }
  claimNext(owner: string, now = Date.now(), leaseMs = 30000, sessionId?: string): LearningClaim | null {
    if (!TOKEN.test(owner) || (sessionId !== undefined && !TOKEN.test(sessionId)) || !validInt(now) || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000) throw new Error('character-learning-claim-invalid');
    return sqliteTransaction(this.#db, () => {
      const row = this.#db.prepare(`SELECT j.* FROM cl_job j WHERE j.status='queued' AND (j.retry_at IS NULL OR j.retry_at<=?)
        AND (? IS NULL OR j.session_id=?) AND NOT EXISTS (SELECT 1 FROM cl_job x WHERE x.session_id=j.session_id AND x.status='running') ORDER BY j.created_at,j.id LIMIT 1`).get(now,sessionId ?? null,sessionId ?? null);
      if (!row) return null;
      const generation = Number(row.generation)+1, jobId = String(row.id), claimedSessionId = String(row.session_id), leaseUntil = now + leaseMs;
      const result = this.#db.prepare("UPDATE cl_job SET status='running',owner=?,generation=?,lease_until=?,revision=revision+1,updated_at=? WHERE id=? AND status='queued'")
        .run(owner,generation,leaseUntil,now,jobId);
      if (result.changes !== 1) throw new Error('character-learning-claim-conflict');
      return { jobId, sessionId: claimedSessionId, owner, generation, leaseUntil };
    });
  }
  #assertClaim(claim: LearningClaim, now: number): void {
    if (!this.#db.prepare("SELECT 1 FROM cl_job WHERE id=? AND session_id=? AND status='running' AND owner=? AND generation=? AND lease_until>?")
      .get(claim.jobId,claim.sessionId,claim.owner,claim.generation,now)) throw new Error('character-learning-claim-stale');
  }
  #assertSettings(claim: LearningClaim): void {
    const job = this.#db.prepare('SELECT partition,settings_revision FROM cl_job WHERE id=? AND session_id=?').get(claim.jobId,claim.sessionId);
    const settings = job && this.readSettings(claim.sessionId,job.partition as 'nsf' | 'nsfw');
    if (!job || !settings || settings.revision !== Number(job.settings_revision)
      || !settings.value || typeof settings.value !== 'object' || (settings.value as { enabled?: unknown }).enabled !== true)
      throw new Error('character-learning-not-authorized');
  }
  heartbeat(claim: LearningClaim, now = Date.now(), leaseMs = 30000): void {
    if (!validInt(now) || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000) throw new Error('character-learning-claim-invalid');
    this.#assertClaim(claim,now);
    this.#db.prepare('UPDATE cl_job SET lease_until=? WHERE id=? AND owner=? AND generation=?').run(now+leaseMs,claim.jobId,claim.owner,claim.generation);
  }
  advance(claim: LearningClaim, phase: LearningPhase, status: 'running' | 'ready-to-publish' | 'needs-review' | 'succeeded' | 'failed', now = Date.now()): void {
    if (!PHASES.includes(phase) || !['running','ready-to-publish','needs-review','succeeded','failed'].includes(status)) throw new Error('character-learning-transition-invalid');
    sqliteTransaction(this.#db, () => { this.#assertClaim(claim,now);
      this.#db.prepare('UPDATE cl_job SET phase=?,status=?,revision=revision+1,updated_at=? WHERE id=?').run(phase,status,now,claim.jobId); });
  }
  markReconciliation(claim: LearningClaim, now = Date.now()): void {
    sqliteTransaction(this.#db, () => { this.#assertClaim(claim,now);
      this.#db.prepare("UPDATE cl_job SET status='reconciliation',revision=revision+1,updated_at=? WHERE id=?").run(now,claim.jobId); });
  }
  recordFailure(claim: LearningClaim, code: CharacterLearningErrorCode, phase: LearningPhase, unknown: boolean, now = Date.now()): void {
    if (!CHARACTER_LEARNING_ERROR_CODES.includes(code) || !PHASES.includes(phase)) throw new Error('character-learning-error-invalid');
    sqliteTransaction(this.#db, () => { this.#assertClaim(claim,now);
      this.#db.prepare('INSERT OR REPLACE INTO cl_job_error(job_id,code,phase) VALUES(?,?,?)').run(claim.jobId,code,phase);
      this.#db.prepare('UPDATE cl_job SET status=?,phase=?,revision=revision+1,updated_at=? WHERE id=?')
        .run(unknown ? 'reconciliation' : 'failed',phase,now,claim.jobId);
    });
  }
  readJobError(sessionId: string, jobId: string): { code: CharacterLearningErrorCode; retryable: boolean; failedPhase: LearningPhase } | null {
    const row = this.#db.prepare('SELECT e.code,e.phase FROM cl_job_error e JOIN cl_job j ON j.id=e.job_id WHERE j.id=? AND j.session_id=?').get(jobId,sessionId);
    if (!row || !CHARACTER_LEARNING_ERROR_CODES.includes(row.code as CharacterLearningErrorCode) || !PHASES.includes(row.phase as LearningPhase)) return null;
    return { code: row.code as CharacterLearningErrorCode, failedPhase: row.phase as LearningPhase, retryable: false };
  }
  reserve(claim: LearningClaim, input: { stage: LearningPhase; requestDigest: string; inputTokens: number; outputTokens: number; dailyLimit: number; enforceJobCallLimit?: boolean }, now = Date.now()): string {
    if (!PHASES.includes(input.stage) || !DIGEST.test(input.requestDigest) || !validInt(input.inputTokens) || !validInt(input.outputTokens)
      || !validInt(input.dailyLimit) || input.inputTokens+input.outputTokens > input.dailyLimit) throw new Error('character-learning-budget-invalid');
    return sqliteTransaction(this.#db, () => {
      this.#assertClaim(claim,now);
      if (input.enforceJobCallLimit) {
        this.#assertSettings(claim);
        const job=this.get(claim.jobId,claim.sessionId);
        const settings=job && this.readSettings(claim.sessionId,job.partition);
        const limit=(settings?.value as {maxCallsPerJob?:unknown}|undefined)?.maxCallsPerJob;
        const used=Number(this.#db.prepare("SELECT count(*) AS n FROM cl_attempt WHERE job_id=? AND outcome!='cancelled-before-dispatch'").get(claim.jobId)?.n);
        const source=this.#db.prepare("SELECT response_id FROM cl_attempt WHERE job_id=? AND stage='generate' AND outcome='completed'").all(claim.jobId);
        const prior=this.#db.prepare("SELECT 1 FROM cl_attempt WHERE job_id=? AND stage='validate' AND outcome!='cancelled-before-dispatch'").get(claim.jobId);
        if (input.stage!=='validate' || source.length!==1 || !source[0]?.response_id || prior
          || !Number.isSafeInteger(limit) || Number(limit)<1 || used>=Math.min(2,Number(limit))) throw new Error('character-learning-budget-exhausted');
      }
      if (this.#db.prepare("SELECT 1 FROM cl_attempt WHERE job_id=? AND usage_state='unknown'").get(claim.jobId)) throw new Error('character-learning-usage-unknown');
      if (this.#db.prepare("SELECT 1 FROM cl_attempt WHERE job_id=? AND usage_state='settled' AND (actual_input>reserved_input OR actual_output>reserved_output)").get(claim.jobId)) throw new Error('character-learning-budget-overrun');
      if (this.#db.prepare("SELECT 1 FROM cl_attempt WHERE job_id=? AND stage=? AND outcome IN ('reserved','dispatching')").get(claim.jobId,input.stage)) throw new Error('character-learning-attempt-active');
      const row = this.#db.prepare('SELECT partition FROM cl_job WHERE id=?').get(claim.jobId)!;
      const partition = String(row.partition), period = new Date(now).toISOString().slice(0,10), amount = input.inputTokens + input.outputTokens;
      this.#db.prepare('INSERT OR IGNORE INTO cl_budget(session_id,partition,period) VALUES(?,?,?)').run(claim.sessionId,partition,period);
      const result = this.#db.prepare('UPDATE cl_budget SET reserved=reserved+? WHERE session_id=? AND partition=? AND period=? AND reserved+settled+?<=?')
        .run(amount,claim.sessionId,partition,period,amount,input.dailyLimit);
      if (result.changes !== 1) throw new Error('character-learning-budget-exhausted');
      const attemptId=id('cla_');
      this.#db.prepare("INSERT INTO cl_attempt(id,job_id,generation,stage,request_digest,period,outcome,usage_state,reserved_input,reserved_output) VALUES(?,?,?,?,?,?,'reserved','reserved',?,?)")
        .run(attemptId,claim.jobId,claim.generation,input.stage,input.requestDigest,period,input.inputTokens,input.outputTokens);
      return attemptId;
    });
  }
  dispatch(claim: LearningClaim, attemptId: string, now = Date.now(), requireSettingsFence = false): void {
    sqliteTransaction(this.#db, () => { this.#assertClaim(claim,now);
      if (requireSettingsFence) this.#assertSettings(claim);
      const result = this.#db.prepare("UPDATE cl_attempt SET outcome='dispatching' WHERE id=? AND job_id=? AND generation=? AND outcome='reserved'")
        .run(attemptId,claim.jobId,claim.generation);
      if (result.changes !== 1) throw new Error('character-learning-dispatch-conflict'); });
  }
  /** Save a received response even if the worker lease expired; it cannot advance the job. */
  saveResponse(attemptId: string, body: string, now = Date.now()): string {
    if (typeof body !== 'string' || Buffer.byteLength(body) > 2_000_000 || !validInt(now)) throw new Error('character-learning-response-invalid');
    return sqliteTransaction(this.#db, () => {
      const attempt = this.#db.prepare('SELECT * FROM cl_attempt WHERE id=?').get(attemptId);
      if (!attempt) throw new Error('character-learning-attempt-missing');
      if (attempt.response_id) { const previous = this.#db.prepare('SELECT body FROM cl_artifact WHERE id=?').get(attempt.response_id as string);
        if (previous?.body !== body) throw new Error('character-learning-response-conflict'); return String(attempt.response_id); }
      if (!['dispatching','unknown'].includes(String(attempt.outcome))) throw new Error('character-learning-response-conflict');
      const artifactId=id('clar_');
      this.#db.prepare('INSERT INTO cl_artifact(id,job_id,attempt_id,stage,body,created_at) VALUES(?,?,?,?,?,?)')
        .run(artifactId,attempt.job_id as string,attemptId,attempt.stage as string,body,now);
      this.#db.prepare("UPDATE cl_attempt SET outcome='completed',response_id=? WHERE id=?").run(artifactId,attemptId);
      return artifactId;
    });
  }
  readResponse(artifactId: string, sessionId: string): string | null {
    const row = this.#db.prepare('SELECT a.body FROM cl_artifact a JOIN cl_job j ON j.id=a.job_id WHERE a.id=? AND j.session_id=?').get(artifactId,sessionId);
    return row ? String(row.body) : null;
  }
  listResponseRefs(sessionId: string, jobId: string): string[] {
    return this.#db.prepare(`SELECT a.id FROM cl_artifact a JOIN cl_job j ON j.id=a.job_id
      WHERE j.session_id=? AND j.id=? ORDER BY a.created_at,a.id`).all(sessionId,jobId).map(row => String(row.id));
  }
  readJobResponse(sessionId: string, jobId: string, artifactId: string): string | null {
    const row = this.#db.prepare(`SELECT a.body FROM cl_artifact a JOIN cl_job j ON j.id=a.job_id
      WHERE j.session_id=? AND j.id=? AND a.id=?`).get(sessionId,jobId,artifactId);
    return row ? String(row.body) : null;
  }
  /** Append an explicitly reviewed revision without overwriting the model output or validation receipt.
   * HTTP callers must additionally enforce local authority, source freshness and settings admission. */
  saveCandidateRevision(input: {sessionId:string; jobId:string; parentArtifactId:string; expectedJobRevision:number;
    expectedParentDigest:string; candidateJson:string}, now = Date.now()): {artifactId:string;jobRevision:number;candidateDigest:string} {
    if (!input || !TOKEN.test(input.sessionId) || !TOKEN.test(input.jobId) || !/^clar_[a-f0-9]{32}$/u.test(input.parentArtifactId)
      || !Number.isSafeInteger(input.expectedJobRevision) || input.expectedJobRevision < 1 || !DIGEST.test(input.expectedParentDigest)
      || typeof input.candidateJson !== 'string' || Buffer.byteLength(input.candidateJson,'utf8') > 2_000_000 || !validInt(now))
      throw new Error('character-learning-revision-invalid');
    const digest = (value:string) => 'sha256:' + createHash('sha256').update(value,'utf8').digest('hex');
    return sqliteTransaction(this.#db, () => {
      const job = this.get(input.jobId,input.sessionId);
      const parent = this.readJobResponse(input.sessionId,input.jobId,input.parentArtifactId);
      if (!job || !parent || digest(parent) !== input.expectedParentDigest) throw new Error('character-learning-revision-stale');
      const candidateDigest = digest(input.candidateJson);
      const existing = this.#db.prepare('SELECT artifact_id,source_job_revision FROM cl_candidate_revision WHERE parent_artifact_id=? AND candidate_digest=?').get(input.parentArtifactId,candidateDigest);
      const replay = !!existing && Number(existing.source_job_revision) === input.expectedJobRevision;
      if ((!replay && job.revision !== input.expectedJobRevision) || !['needs-review','ready-to-publish'].includes(job.status)
        || this.#db.prepare('SELECT 1 FROM cl_publication_journal WHERE session_id=? AND stage!=? LIMIT 1').get(input.sessionId,'committed'))
        throw new Error('character-learning-revision-stale');
      const request = this.readRequest(input.sessionId,input.jobId);
      const snapshot = this.readSnapshot(input.sessionId,input.jobId) as {sessionId?:unknown;revision?:unknown;instruction?:unknown;sources?:Array<{kind:string;characterId?:string;ref?:string;text?:string}>;evidence?:Array<{ref:string;text:string}>} | null;
      if (!snapshot || snapshot.sessionId !== input.sessionId || !Array.isArray(snapshot.sources) || !Array.isArray(snapshot.evidence)
        || !request || typeof snapshot.instruction !== 'string' || snapshot.instruction !== request.instruction
        || snapshot.sources.some(s => !s || typeof s.kind !== 'string' || typeof s.ref !== 'string' || typeof s.text !== 'string')
        || snapshot.evidence.some(e => !e || typeof e.ref !== 'string' || typeof e.text !== 'string')
        || digest(JSON.stringify(snapshot.sources)) !== snapshot.revision
        || JSON.stringify(snapshot.sources.filter(s=>s.kind!=='asset-watermark').map(({ref,text})=>({ref,text}))) !== JSON.stringify(snapshot.evidence))
        throw new Error('character-learning-snapshot-corrupt');
      const validated = validateCharacterLearningCandidateForJob({text:input.candidateJson,kind:job.kind,instruction:snapshot.instruction,
        sources:snapshot.sources,allowedRefs:snapshot.evidence.map(e=>e.ref),
        allowedCharacterIds:snapshot.sources.flatMap(s=>s.kind==='character'&&s.characterId?[s.characterId]:[])});
      if (validated.status !== 'valid') throw new Error(`character-learning-revision-${validated.reason}`);
      if (replay) return {artifactId:String(existing!.artifact_id),jobRevision:input.expectedJobRevision+1,candidateDigest};
      const artifactId=id('clar_');
      this.#db.prepare('INSERT INTO cl_artifact(id,job_id,attempt_id,stage,body,created_at) VALUES(?,?,NULL,?,?,?)')
        .run(artifactId,input.jobId,'reviewed-revision',input.candidateJson,now);
      this.#db.prepare('INSERT INTO cl_candidate_validation(artifact_id,status,reason) VALUES(?,?,NULL)').run(artifactId,'valid');
      this.#db.prepare('INSERT INTO cl_candidate_revision VALUES(?,?,?,?,?,?,?)').run(artifactId,input.parentArtifactId,input.expectedParentDigest,
        candidateDigest,digest(JSON.stringify(snapshot)),job.revision,now);
      const changed=this.#db.prepare('UPDATE cl_job SET revision=revision+1,updated_at=? WHERE id=? AND session_id=? AND revision=?').run(now,input.jobId,input.sessionId,job.revision);
      if (Number(changed.changes)!==1) throw new Error('character-learning-revision-stale');
      return {artifactId,jobRevision:job.revision+1,candidateDigest};
    });
  }
  recordValidation(claim: LearningClaim, artifactId: string, result: { status: 'valid' | 'invalid'; reason?: string }, now = Date.now()): void {
    if (!['valid','invalid'].includes(result.status) || (result.reason !== undefined && !TOKEN.test(result.reason))) throw new Error('character-learning-validation-invalid');
    sqliteTransaction(this.#db, () => { this.#assertClaim(claim,now);
      if (!this.#db.prepare('SELECT 1 FROM cl_artifact WHERE id=? AND job_id=?').get(artifactId,claim.jobId)) throw new Error('character-learning-artifact-missing');
      const existing = this.#db.prepare('SELECT status,reason FROM cl_candidate_validation WHERE artifact_id=?').get(artifactId);
      if (existing) { if (existing.status !== result.status || existing.reason !== (result.reason ?? null)) throw new Error('character-learning-validation-conflict'); }
      else this.#db.prepare('INSERT INTO cl_candidate_validation(artifact_id,status,reason) VALUES(?,?,?)').run(artifactId,result.status,result.reason ?? null);
    });
  }
  readValidation(sessionId: string, jobId: string, artifactId: string): { status: 'valid' | 'invalid'; reason: string | null } | null {
    const row = this.#db.prepare(`SELECT v.status,v.reason FROM cl_candidate_validation v JOIN cl_artifact a ON a.id=v.artifact_id
      JOIN cl_job j ON j.id=a.job_id WHERE j.session_id=? AND j.id=? AND a.id=?`).get(sessionId,jobId,artifactId);
    return row ? { status: row.status as 'valid' | 'invalid',reason: row.reason === null ? null : String(row.reason) } : null;
  }
  usageForJob(sessionId: string, jobId: string): { inputTokens: number | null; outputTokens: number | null;
    costMicrousd: null; state: 'reserved' | 'settled' | 'unknown' | 'released'; overrun: boolean } {
    const rows = this.#db.prepare(`SELECT a.usage_state,a.reserved_input,a.reserved_output,a.actual_input,a.actual_output
      FROM cl_attempt a JOIN cl_job j ON j.id=a.job_id WHERE j.session_id=? AND j.id=?`).all(sessionId,jobId);
    if (!rows.length) return { inputTokens: null, outputTokens: null, costMicrousd: null, state: 'unknown', overrun: false };
    const states = rows.map(r => String(r.usage_state));
    const state = states.includes('unknown') ? 'unknown' : states.includes('reserved') ? 'reserved'
      : states.every(s => s === 'released') ? 'released' : 'settled';
    const known = rows.filter(r => r.usage_state === 'settled');
    return { inputTokens: state === 'settled' ? known.reduce((n,r) => n + Number(r.actual_input),0) : null,
      outputTokens: state === 'settled' ? known.reduce((n,r) => n + Number(r.actual_output),0) : null,
      costMicrousd: null, state,
      overrun: known.some(r => Number(r.actual_input) > Number(r.reserved_input) || Number(r.actual_output) > Number(r.reserved_output)) };
  }
  releaseUndispatched(claim: LearningClaim, attemptId: string): void {
    sqliteTransaction(this.#db, () => {
      const row = this.#db.prepare('SELECT a.*,j.session_id,j.partition FROM cl_attempt a JOIN cl_job j ON j.id=a.job_id WHERE a.id=? AND a.job_id=? AND a.generation=?').get(attemptId,claim.jobId,claim.generation);
      if (!row || row.outcome !== 'reserved' || row.usage_state !== 'reserved') throw new Error('character-learning-release-conflict');
      this.#db.prepare("UPDATE cl_attempt SET outcome='cancelled-before-dispatch',usage_state='released' WHERE id=?").run(attemptId);
      this.#db.prepare('UPDATE cl_budget SET reserved=reserved-? WHERE session_id=? AND partition=? AND period=?')
        .run(Number(row.reserved_input)+Number(row.reserved_output),row.session_id as string,row.partition as string,row.period as string);
    });
  }
  settle(attemptId: string, usage: { inputTokens: number; outputTokens: number } | null): void {
    if (usage && (!validInt(usage.inputTokens) || !validInt(usage.outputTokens))) throw new Error('character-learning-usage-invalid');
    sqliteTransaction(this.#db, () => {
      const row = this.#db.prepare('SELECT a.*,j.session_id,j.partition FROM cl_attempt a JOIN cl_job j ON j.id=a.job_id WHERE a.id=?').get(attemptId);
      if (!row || !['dispatching','completed','unknown'].includes(String(row.outcome))) throw new Error('character-learning-attempt-invalid');
      if (row.usage_state === 'settled') {
        if (!usage || row.actual_input !== usage.inputTokens || row.actual_output !== usage.outputTokens) throw new Error('character-learning-usage-conflict'); return;
      }
      if (row.usage_state !== 'reserved' && row.usage_state !== 'unknown') throw new Error('character-learning-usage-conflict');
      if (!usage) { this.#db.prepare("UPDATE cl_attempt SET usage_state='unknown' WHERE id=?").run(attemptId); return; }
      const reserved=Number(row.reserved_input)+Number(row.reserved_output), actual=usage.inputTokens+usage.outputTokens;
      this.#db.prepare('UPDATE cl_budget SET reserved=reserved-?,settled=settled+? WHERE session_id=? AND partition=? AND period=?')
        .run(reserved,actual,row.session_id as string,row.partition as string,row.period as string);
      this.#db.prepare("UPDATE cl_attempt SET usage_state='settled',actual_input=?,actual_output=? WHERE id=?").run(usage.inputTokens,usage.outputTokens,attemptId);
    });
  }
  recoverExpired(now = Date.now()): void {
    sqliteTransaction(this.#db, () => {
      const jobs = this.#db.prepare("SELECT * FROM cl_job WHERE status='running' AND lease_until<=?").all(now);
      for (const job of jobs) {
        const attempts = this.#db.prepare("SELECT * FROM cl_attempt WHERE job_id=? AND generation=? AND outcome IN ('reserved','dispatching')").all(job.id as string,job.generation as number);
        const completed = this.#db.prepare("SELECT * FROM cl_attempt WHERE job_id=? AND generation=? AND outcome='completed'").all(job.id as string,job.generation as number);
        // A completed response is durable but needs validation/resumption, never a fresh dispatch.
        let unknown = completed.length > 0;
        for (const a of completed) if (a.usage_state === 'reserved') this.#db.prepare("UPDATE cl_attempt SET usage_state='unknown' WHERE id=?").run(a.id as string);
        for (const a of attempts) {
          if (a.outcome === 'dispatching') { unknown=true; this.#db.prepare("UPDATE cl_attempt SET outcome='unknown',usage_state='unknown' WHERE id=?").run(a.id as string); }
          else {
            this.#db.prepare("UPDATE cl_attempt SET outcome='cancelled-before-dispatch',usage_state='released' WHERE id=?").run(a.id as string);
            this.#db.prepare('UPDATE cl_budget SET reserved=reserved-? WHERE session_id=? AND partition=? AND period=?')
              .run(Number(a.reserved_input)+Number(a.reserved_output),job.session_id as string,job.partition as string,a.period as string);
          }
        }
        this.#db.prepare('UPDATE cl_job SET status=?,owner=NULL,lease_until=NULL,revision=revision+1,updated_at=? WHERE id=?')
          .run(unknown?'reconciliation':'queued',now,job.id as string);
        if (unknown) this.#db.prepare('INSERT OR REPLACE INTO cl_job_error(job_id,code,phase) VALUES(?,?,?)')
          .run(job.id as string, completed.length ? 'recovery-required' : 'provider-outcome-unknown',String(job.phase));
      }
    });
  }
}

/** Strict read-only snapshot/restore schema validation, using this owner's canonical DDL. */
export function inspectCharacterLearningSchema(db: DatabaseSync): void {
  const schemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (Number(db.prepare('PRAGMA application_id').get()?.application_id) !== CHARACTER_LEARNING_APPLICATION_ID
    || (schemaVersion !== 10 && schemaVersion !== CHARACTER_LEARNING_SCHEMA_VERSION))
    throw new Error('character-learning-schema-unsupported');
  const expected = new DatabaseSync(':memory:');
  try {
    expected.exec(SCHEMA); expected.exec(CHARACTER_PUBLICATION_JOURNAL_SQL); expected.exec(REQUEST_SCHEMA);
    expected.exec(SNAPSHOT_SCHEMA); expected.exec(SETTINGS_SCHEMA); expected.exec(CHARACTER_PUBLICATION_TARGET_SQL);
    expected.exec(VALIDATION_SCHEMA); expected.exec(ERROR_SCHEMA); expected.exec(CHARACTER_PUBLICATION_PAYLOAD_SQL);
    expected.exec(USAGE_TOMBSTONE_SCHEMA); if (schemaVersion === 11) expected.exec(CANDIDATE_REVISION_SCHEMA);
    const canonical = (sql: string) => {
      let quoted = false, out = '';
      for (let i=0; i<sql.length; i++) { const ch=sql[i]!;
        if (ch === "'") { out+=ch; if (quoted && sql[i+1] === "'") out+=sql[++i]; else quoted=!quoted; }
        else if (quoted) out+=ch; else if (!/\s/u.test(ch)) out+=ch.toLowerCase(); }
      return out;
    };
    const schema = (value: DatabaseSync) => value.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','index','trigger','view') ORDER BY type,name`).all().map(row => ({
        type: String(row.type), name: String(row.name), table: String(row.tbl_name),
        sql: canonical(String(row.sql ?? '')),
      }));
    if (JSON.stringify(schema(db)) !== JSON.stringify(schema(expected))) throw new Error('character-learning-schema-invalid');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('character-learning-foreign-key-invalid');
  } finally { expected.close(); }
}

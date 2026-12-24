import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Private candidate only: this store neither owns a recovery lease nor authorizes model calls. */
export interface DurableCheckpointBinding {
  readonly runId: string; readonly sessionId: string; readonly branchId: string; readonly round: number;
  readonly sourceRevision: string; readonly promptDigest: string; readonly providerId: string; readonly modelId: string;
}
type Guard = () => void;
const MAX_BYTES = 256 * 1024;
const MAX_TTL = 60 * 60_000;
export const TURN_DURABLE_CHECKPOINT_TRIGGER_SQL = `CREATE TRIGGER turn_private_checkpoint_cleanup_v1
  AFTER UPDATE OF status, cancel_requested_at, commit_fence_at ON turn_job
  WHEN NEW.status IN ('succeeded','failed','cancelled') OR NEW.cancel_requested_at IS NOT NULL OR NEW.commit_fence_at IS NOT NULL
  BEGIN DELETE FROM turn_private_checkpoint_v1 WHERE run_id=NEW.run_id; END`;
export function assertDurableCheckpointSchema(db: DatabaseSync): void {
  const columns = (db.prepare('PRAGMA table_info(turn_private_checkpoint_v1)').all() as Array<{name:string}>).map(row => row.name);
  if (columns.join(',') !== 'run_id,binding_json,sequence,expires_ms,nonce,ciphertext,tag') throw new Error('durable-checkpoint-schema-invalid');
  const refs = db.prepare('PRAGMA foreign_key_list(turn_private_checkpoint_v1)').all() as Array<Record<string,unknown>>;
  if (refs.length !== 1 || refs[0]?.table !== 'turn_job' || refs[0]?.from !== 'run_id'
    || refs[0]?.to !== 'run_id' || String(refs[0]?.on_delete).toUpperCase() !== 'CASCADE') throw new Error('durable-checkpoint-schema-invalid');
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='turn_private_checkpoint_cleanup_v1'").get() as {sql?:string} | undefined;
  const norm = (sql: string) => sql.trim().replace(/\s+/gu, ' ').toLowerCase();
  if (!trigger?.sql || norm(trigger.sql) !== norm(TURN_DURABLE_CHECKPOINT_TRIGGER_SQL)) throw new Error('durable-checkpoint-schema-invalid');
}
const hash = (v: string) => `sha256:${createHash('sha256').update(v).digest('hex')}`;
function binding(value: DurableCheckpointBinding): string {
  if (!value || !Number.isSafeInteger(value.round) || value.round < 1
    || ![value.runId,value.sessionId,value.branchId,value.sourceRevision,value.providerId,value.modelId]
      .every(v => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v))
    || !/^sha256:[a-f0-9]{64}$/u.test(value.promptDigest)) throw new Error('durable-checkpoint-binding-invalid');
  return JSON.stringify([value.runId,value.sessionId,value.branchId,value.round,value.sourceRevision,value.promptDigest,value.providerId,value.modelId]);
}
function synchronously(guard: Guard): void {
  if (typeof guard !== 'function') throw new Error('durable-checkpoint-guard-required');
  const result: unknown = guard();
  if (result !== undefined) { try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch {} throw new Error('durable-checkpoint-guard-invalid'); }
}

/**
 * Explicit opt-in foundation. Key management, snapshots and session deletion must
 * be integrated by the host before use. The injected 32-byte key is never stored.
 * Methods perform their job/lease checks and writes within a single SQLite transaction.
 */
export class DurableTurnCheckpointStore {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;
  readonly #now: () => number;
  #closed = false;
  constructor(db: DatabaseSync, key: Uint8Array, now: () => number = Date.now) {
    if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error('durable-checkpoint-key-invalid');
    this.#db = db; this.#key = Buffer.from(key); this.#now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS turn_private_checkpoint_v1 (
      run_id TEXT PRIMARY KEY REFERENCES turn_job(run_id) ON DELETE CASCADE,
      binding_json TEXT NOT NULL, sequence INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
      nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL
    );`);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='turn_private_checkpoint_cleanup_v1'").get())
      db.exec(TURN_DURABLE_CHECKPOINT_TRIGGER_SQL);
    assertDurableCheckpointSchema(db);
  }
  #tx<T>(work: () => T): T {
    if (this.#closed) throw new Error('durable-checkpoint-closed');
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.#db.exec('COMMIT'); return result; }
    catch (error) { try { this.#db.exec('ROLLBACK'); } catch {} throw error; }
  }
  #eligible(b: DurableCheckpointBinding, owner: string, now: number): boolean {
    if (typeof owner !== 'string' || !owner || owner.length > 256) return false;
    return !!this.#db.prepare(`SELECT 1 FROM turn_job WHERE run_id=? AND session_id=?
      AND (round=? OR (round IS NULL AND action='turn')) AND status='running' AND lease_owner_instance_id=?
      AND lease_expires_at>? AND cancel_requested_at IS NULL AND commit_fence_at IS NULL`)
      .get(b.runId,b.sessionId,b.round,owner,new Date(now).toISOString());
  }
  #decode(row: Record<string, unknown>, aad: string): string {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, row.nonce as Uint8Array);
      decipher.setAAD(Buffer.from(aad)); decipher.setAuthTag(row.tag as Buffer);
      return Buffer.concat([decipher.update(row.ciphertext as Uint8Array),decipher.final()]).toString('utf8');
    } catch { throw new Error('durable-checkpoint-integrity-invalid'); }
  }
  save(b: DurableCheckpointBinding, owner: string, input: { sequence: number; fragment: string; ttlMs: number }, guard: Guard): void {
    const encoded = binding(b);
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 1 || typeof input.fragment !== 'string'
      || !input.fragment || Buffer.byteLength(input.fragment) > MAX_BYTES || !Number.isSafeInteger(input.ttlMs)
      || input.ttlMs < 1 || input.ttlMs > MAX_TTL) throw new Error('durable-checkpoint-invalid');
    this.#tx(() => {
      const now = this.#now();
      if (!Number.isSafeInteger(now) || !this.#eligible(b,owner,now)) throw new Error('durable-checkpoint-lease-unavailable');
      synchronously(guard);
      if (!this.#eligible(b,owner,now)) throw new Error('durable-checkpoint-lease-unavailable');
      const previous = this.#db.prepare('SELECT * FROM turn_private_checkpoint_v1 WHERE run_id=?').get(b.runId) as Record<string, unknown> | undefined;
      if (previous) {
        if (previous.binding_json !== encoded || Number(previous.expires_ms) <= now || Number(previous.sequence) + 1 !== input.sequence)
          throw new Error('durable-checkpoint-conflict');
        const aad = JSON.stringify([encoded,previous.sequence,previous.expires_ms]);
        if (!input.fragment.startsWith(this.#decode(previous,aad))) throw new Error('durable-checkpoint-regression');
      } else {
        if (input.sequence !== 1) throw new Error('durable-checkpoint-conflict');
        const count = this.#db.prepare('SELECT count(*) n FROM turn_private_checkpoint_v1').get() as { n: number };
        if (Number(count.n) >= 16) throw new Error('durable-checkpoint-capacity-exhausted');
      }
      const expires = now + input.ttlMs;
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',this.#key,nonce);
      cipher.setAAD(Buffer.from(JSON.stringify([encoded,input.sequence,expires])));
      const ciphertext = Buffer.concat([cipher.update(input.fragment,'utf8'),cipher.final()]);
      this.#db.prepare(`INSERT INTO turn_private_checkpoint_v1 VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(run_id) DO UPDATE SET binding_json=excluded.binding_json, sequence=excluded.sequence,
        expires_ms=excluded.expires_ms,nonce=excluded.nonce,ciphertext=excluded.ciphertext,tag=excluded.tag`)
        .run(b.runId,encoded,input.sequence,expires,nonce,ciphertext,cipher.getAuthTag());
    });
  }
  read(b: DurableCheckpointBinding, owner: string, guard: Guard): { sequence: number; fragment: string; digest: string; expiresMs: number } | null {
    const encoded = binding(b);
    return this.#tx(() => {
      const now = this.#now();
      if (!Number.isSafeInteger(now) || !this.#eligible(b,owner,now)) return null;
      synchronously(guard);
      if (!this.#eligible(b,owner,now)) return null;
      const row = this.#db.prepare('SELECT * FROM turn_private_checkpoint_v1 WHERE run_id=?').get(b.runId) as Record<string, unknown> | undefined;
      if (!row || row.binding_json !== encoded || Number(row.expires_ms) <= now) return null;
      const fragment = this.#decode(row,JSON.stringify([encoded,row.sequence,row.expires_ms]));
      if (!fragment || Buffer.byteLength(fragment) > MAX_BYTES) throw new Error('durable-checkpoint-integrity-invalid');
      return { sequence: Number(row.sequence), fragment, digest: hash(fragment), expiresMs: Number(row.expires_ms) };
    });
  }
  /** Caller must integrate cleanup with session deletion, terminal status, backup and key lifecycle. */
  cleanup(): number {
    return this.#tx(() => Number(this.#db.prepare(`DELETE FROM turn_private_checkpoint_v1 WHERE expires_ms<=? OR NOT EXISTS
      (SELECT 1 FROM turn_job j WHERE j.run_id=turn_private_checkpoint_v1.run_id AND j.status IN ('running','recovering')
        AND j.cancel_requested_at IS NULL AND j.commit_fence_at IS NULL)`).run(this.#now()).changes));
  }
  close(): void { this.#closed = true; this.#key.fill(0); }
}

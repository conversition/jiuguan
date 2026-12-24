import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DeepseekRmbBudgetError } from './deepseek-rmb-budget.ts';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';

function failureCode(error: unknown): string {
  if (error instanceof DeepseekRmbBudgetError) return error.code;
  if (error instanceof ProviderRegistryError) {
    if (error.diagnosticCode === 'provider-rate-limited') return 'provider-rate-limited';
    if (error.diagnosticCode === 'provider-authentication-failed') return 'provider-authentication-failed';
    if (error.diagnosticCode === 'provider-timeout') return 'provider-timeout';
    if (error.diagnosticCode === 'provider-upstream-unavailable') return 'provider-upstream-unavailable';
  }
  if (error instanceof Error && ['storyboard-source-stale', 'storyboard-input-budget-exceeded',
    'storyboard-output-budget-exceeded', 'deepseek-rmb-budget-exhausted', 'deepseek-rmb-reconciliation-required'].includes(error.message)) return error.message;
  return 'storyboard-generation-failed';
}

export type StoryboardJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export interface StoryboardBackgroundJob {
  id: string;
  sessionId: string | null;
  kind: 'storyboard' | 'video-prompt';
  status: StoryboardJobStatus;
  stages: { label: string; detail?: string }[];
  partial: unknown;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface StoryboardJobContext {
  id: string;
  signal: AbortSignal;
  stage(label: string, detail?: string): void;
  progress(partial: unknown): void;
}

/** Persist completed stages only; never replay a possibly charged model call after restart. */
export class StoryboardBackgroundJobs {
  readonly #db: DatabaseSync;
  readonly #active = new Map<string, AbortController>();
  readonly #pending = new Map<string, Promise<void>>();
  readonly #quiesced = new Set<string>();
  readonly #owner = randomUUID();
  readonly #heartbeat: ReturnType<typeof setInterval>;
  #closing: Promise<void> | undefined;
  constructor(dataDir: string) {
    this.#db = new DatabaseSync(join(dataDir, 'storyboard-jobs.sqlite'));
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS storyboard_job (
        id TEXT PRIMARY KEY, session_id TEXT, status TEXT NOT NULL,
        stages TEXT NOT NULL, partial TEXT, result TEXT, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        request_key TEXT, request_digest TEXT, owner_id TEXT, lease_until INTEGER, kind TEXT NOT NULL DEFAULT 'storyboard'
      );
      CREATE TABLE IF NOT EXISTS storyboard_quiescence(session_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, lease_until INTEGER NOT NULL);`);
    const columns = new Set((this.#db.prepare('PRAGMA table_info(storyboard_job)').all() as {name: string}[]).map(c => c.name));
    for (const [name, type] of [['request_key','TEXT'], ['request_digest','TEXT'], ['owner_id','TEXT'], ['lease_until','INTEGER'], ['kind',"TEXT NOT NULL DEFAULT 'storyboard'"]]) {
      if (!columns.has(name)) this.#db.exec(`ALTER TABLE storyboard_job ADD COLUMN ${name} ${type}`);
    }
    this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS storyboard_job_request_key ON storyboard_job(COALESCE(session_id,''),request_key) WHERE request_key IS NOT NULL");
    this.#recoverExpired();
    this.#heartbeat = setInterval(() => {
      this.#db.prepare("UPDATE storyboard_job SET lease_until=? WHERE status='running' AND owner_id=?").run(Date.now() + 30_000, this.#owner);
      this.#db.prepare('UPDATE storyboard_quiescence SET lease_until=? WHERE owner_id=?').run(Date.now() + 30_000, this.#owner);
    }, 10_000);
    this.#heartbeat.unref();
  }
  #recoverExpired(): void {
    this.#db.prepare("UPDATE storyboard_job SET status='interrupted', error='server-restarted', updated_at=? WHERE status='running' AND COALESCE(lease_until,0) < ?").run(new Date().toISOString(), Date.now());
    this.#db.prepare('DELETE FROM storyboard_quiescence WHERE lease_until < ?').run(Date.now());
  }
  #read(row: Record<string, unknown>): StoryboardBackgroundJob {
    return { id: String(row.id), sessionId: row.session_id === null ? null : String(row.session_id),
      kind: row.kind === 'video-prompt' ? 'video-prompt' : 'storyboard', status: row.status as StoryboardJobStatus, stages: JSON.parse(String(row.stages)),
      partial: row.partial == null ? null : JSON.parse(String(row.partial)), result: row.result == null ? null : JSON.parse(String(row.result)),
      error: row.error == null ? null : String(row.error), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
  }
  get(id: string, sessionId: string | null): StoryboardBackgroundJob | null {
    this.#recoverExpired();
    const row = this.#db.prepare('SELECT * FROM storyboard_job WHERE id=? AND session_id IS ?').get(id, sessionId) as Record<string, unknown> | undefined;
    return row ? this.#read(row) : null;
  }
  list(sessionId: string | null): StoryboardBackgroundJob[] {
    this.#recoverExpired();
    return (this.#db.prepare('SELECT * FROM storyboard_job WHERE session_id IS ? ORDER BY created_at DESC, rowid DESC LIMIT 100').all(sessionId) as Record<string, unknown>[]).map(row => this.#read(row));
  }
  start(sessionId: string | null, execute: (context: StoryboardJobContext) => Promise<unknown>, request: { requestKey: string; requestDigest: string; kind?: 'storyboard' | 'video-prompt'; onCompleted?:(id:string)=>void }): StoryboardBackgroundJob {
    if (this.#closing) throw new Error('storyboard-job-host-closing');
    if (sessionId !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(sessionId)) throw new Error('storyboard-job-session-invalid');
    if (sessionId !== null && this.#quiesced.has(sessionId)) throw new Error('storyboard-job-session-quiescing');
    if (!request || !/^[A-Za-z0-9._:-]{8,200}$/u.test(request.requestKey) || !/^sha256:[a-f0-9]{64}$/u.test(request.requestDigest) || (request.kind !== undefined && request.kind !== 'storyboard' && request.kind !== 'video-prompt')) throw new Error('storyboard-job-request-invalid');
    const prior = this.#db.prepare('SELECT id,request_digest,kind FROM storyboard_job WHERE session_id IS ? AND request_key=?').get(sessionId, request.requestKey) as {id:string;request_digest:string;kind:string} | undefined;
    if (prior) {
      if (prior.request_digest !== request.requestDigest || prior.kind !== (request.kind ?? 'storyboard')) throw new Error('storyboard-job-idempotency-conflict');
      return this.get(prior.id, sessionId)!;
    }
    const id = `sbjob_${randomUUID().replaceAll('-', '')}`, now = new Date().toISOString();
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      if (sessionId !== null && this.#db.prepare('SELECT 1 FROM storyboard_quiescence WHERE session_id=? AND lease_until>=?').get(sessionId, Date.now())) throw new Error('storyboard-job-session-quiescing');
      this.#db.prepare("INSERT INTO storyboard_job(id,session_id,status,stages,created_at,updated_at,request_key,request_digest,owner_id,lease_until,kind) VALUES (?,?,'running','[]',?,?,?,?,?,?,?)").run(id, sessionId, now, now, request.requestKey, request.requestDigest, this.#owner, Date.now() + 30_000, request.kind ?? 'storyboard');
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* no transaction */ }
      const existing = this.#db.prepare('SELECT id,request_digest,kind FROM storyboard_job WHERE session_id IS ? AND request_key=?').get(sessionId, request.requestKey) as {id:string;request_digest:string;kind:string} | undefined;
      if (!existing) throw error;
      if (existing.request_digest !== request.requestDigest || existing.kind !== (request.kind ?? 'storyboard')) throw new Error('storyboard-job-idempotency-conflict');
      return this.get(existing.id, sessionId)!;
    }
    const controller = new AbortController(); this.#active.set(id, controller);
    const update = (field: 'partial' | 'result' | 'stages', value: unknown) => {
      if (controller.signal.aborted) return;
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json, 'utf8') > 4 * 1024 * 1024) throw new Error('storyboard-job-output-too-large');
      this.#db.prepare(`UPDATE storyboard_job SET ${field}=?,updated_at=? WHERE id=? AND status='running'`).run(json, new Date().toISOString(), id);
    };
    const context: StoryboardJobContext = { id, signal: controller.signal,
      stage: (label, detail) => { const job = this.get(id, sessionId); if (!job || job.status !== 'running') return;
        update('stages', [...job.stages, { label: label.slice(0, 160), ...(detail ? { detail: detail.slice(0, 500) } : {}) }].slice(-200)); },
      progress: partial => update('partial', partial) };
    const pending = Promise.resolve().then(() => execute(context)).then(result => {
      if (controller.signal.aborted) return;
      update('result', result);
      this.#db.prepare("UPDATE storyboard_job SET status='succeeded',updated_at=? WHERE id=? AND status='running'").run(new Date().toISOString(), id);
      try { request.onCompleted?.(id); } catch { /* A linked rehearsal can also retrieve the completed job on demand. */ }
    }).catch(error => {
      if (!controller.signal.aborted) this.#db.prepare("UPDATE storyboard_job SET status='failed',error=?,updated_at=? WHERE id=? AND status='running'").run(failureCode(error), new Date().toISOString(), id);
    }).finally(() => { this.#active.delete(id); this.#pending.delete(id); });
    this.#pending.set(id, pending);
    return this.get(id, sessionId)!;
  }
  cancel(id: string, sessionId: string | null): StoryboardBackgroundJob | null {
    const job = this.get(id, sessionId); if (!job) return null;
    if (job.status === 'running') {
      if (!this.#active.has(id)) throw new Error('storyboard-job-remote-owner-active');
      this.#active.get(id)?.abort();
      this.#db.prepare("UPDATE storyboard_job SET status='cancelled',updated_at=? WHERE id=? AND status='running'").run(new Date().toISOString(), id);
    }
    return this.get(id, sessionId);
  }
  /** Deletion removes snapshots and fences late completions before deleting source. */
  deleteSession(sessionId: string): void {
    if (!this.#quiesced.has(sessionId)) throw new Error('storyboard-job-session-not-quiesced');
    if ((this.#db.prepare("SELECT COUNT(*) AS n FROM storyboard_job WHERE session_id=? AND status='running'").get(sessionId) as {n:number}).n > 0) throw new Error('storyboard-job-session-running');
    const active = this.#db.prepare("SELECT id FROM storyboard_job WHERE session_id=? AND status='running'").all(sessionId) as { id: string }[];
    for (const job of active) this.#active.get(job.id)?.abort();
    this.#db.prepare('DELETE FROM storyboard_job WHERE session_id=?').run(sessionId);
  }
  /** A durable session-deletion fence must already deny new work for this owner. */
  async deleteSessionAfterQuiescence(sessionId: string): Promise<void> {
    await this.quiesceSession(sessionId);
    try { this.deleteSession(sessionId); }
    finally { this.releaseSession(sessionId); }
  }
  async quiesceSession(sessionId: string): Promise<void> {
    this.#quiesced.add(sessionId);
    this.#recoverExpired();
    try { this.#db.prepare('INSERT INTO storyboard_quiescence(session_id,owner_id,lease_until) VALUES (?,?,?)').run(sessionId, this.#owner, Date.now()+30_000); }
    catch { this.#quiesced.delete(sessionId); throw new Error('storyboard-job-session-quiescing'); }
    const rows = this.#db.prepare('SELECT id,status FROM storyboard_job WHERE session_id=?').all(sessionId) as {id:string;status:string}[];
    const active = rows.filter(job => job.status === 'running' || this.#pending.has(job.id));
    for (const job of active) {
      if (job.status === 'running' && !this.#active.has(job.id)) { this.releaseSession(sessionId); throw new Error('storyboard-job-remote-owner-active'); }
      this.#active.get(job.id)?.abort();
      this.#db.prepare("UPDATE storyboard_job SET status='cancelled',updated_at=? WHERE id=? AND status='running' AND owner_id=?").run(new Date().toISOString(), job.id, this.#owner);
    }
    await Promise.all(active.map(job => this.#pending.get(job.id)));
  }
  releaseSession(sessionId: string): void { this.#quiesced.delete(sessionId); this.#db.prepare('DELETE FROM storyboard_quiescence WHERE session_id=? AND owner_id=?').run(sessionId, this.#owner); }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    clearInterval(this.#heartbeat);
    this.#db.prepare('DELETE FROM storyboard_quiescence WHERE owner_id=?').run(this.#owner);
    for (const controller of this.#active.values()) controller.abort();
    this.#db.prepare("UPDATE storyboard_job SET status='interrupted',error='server-stopped',updated_at=? WHERE status='running' AND owner_id=?").run(new Date().toISOString(), this.#owner);
    const pending = [...this.#pending.values()];
    this.#closing = (async () => {
      // Keep source sessions and DB alive until the physical provider scopes
      // have actually settled; abort alone is not proof of completion.
      await Promise.all(pending);
      this.#active.clear();
      this.#db.close();
    })();
    return this.#closing;
  }
}

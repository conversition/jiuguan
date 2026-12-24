import type { DatabaseSync } from 'node:sqlite';

/** Persistent task budget. A task id must bind the input lock, preset and source revisions. */
export interface PreparationBudget {
  readonly calls: number; readonly inputTokens: number; readonly outputTokens: number; readonly costMicrousd: number;
}
export interface PreparationReservation {
  readonly inputTokens: number; readonly outputTokens: number; readonly costMicrousd: number;
}
interface PreparationHttpRejection {
  readonly upstreamStatus: 429 | 502;
  readonly retryAfterSeconds?: number;
}

const ATTEMPTS_WITH_REJECTION = `SELECT a.*, r.upstream_status AS rate_limit_status, g.upstream_status AS bad_gateway_status,
  COALESCE(r.retry_after_seconds, g.retry_after_seconds) AS retry_after_seconds
  FROM worldbook_preparation_attempt_v1 a LEFT JOIN worldbook_preparation_rejection_v1 r
    ON r.task_id=a.task_id AND r.attempt_id=a.attempt_id
  LEFT JOIN worldbook_preparation_bad_gateway_v1 g ON g.task_id=a.task_id AND g.attempt_id=a.attempt_id`;

/** A task-wide override leaves the per-ticket admission limits independent. */
export function worldbookPreparationTaskCallLimit(value: string | undefined, defaultLimit: number): number {
  if (value === undefined) return defaultLimit;
  if (!/^[4-8]$/u.test(value)) throw new Error('worldbook-preparation-task-call-limit-invalid');
  return Number(value);
}
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,239}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
function ident(value: string): string { if (typeof value !== 'string' || !ID.test(value)) throw new Error('preparation-budget-id-invalid'); return value; }
function num(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('preparation-budget-number-invalid');
  return value;
}
function amounts(value: PreparationReservation): PreparationReservation {
  if (!value || typeof value !== 'object') throw new Error('preparation-budget-invalid');
  return { inputTokens: num(value.inputTokens), outputTokens: num(value.outputTokens), costMicrousd: num(value.costMicrousd) };
}
function profile(value: PreparationBudget): PreparationBudget {
  return { calls: num(value.calls, 1), ...amounts(value) };
}
function readRejection(row: Record<string, unknown>): PreparationHttpRejection | undefined {
  const rateLimited = row.rate_limit_status !== null;
  const badGateway = row.bad_gateway_status !== null;
  if (!rateLimited && !badGateway) return undefined;
  const upstreamStatus = rateLimited ? 429 : 502;
  const observedStatus = rateLimited ? row.rate_limit_status : row.bad_gateway_status;
  if ((rateLimited && badGateway) || observedStatus !== upstreamStatus || row.status !== 'settled'
    || row.actual_input !== null || row.actual_output !== null || row.actual_cost !== null) {
    throw new Error('preparation-budget-corrupt');
  }
  const retryAfterSeconds = row.retry_after_seconds;
  if (retryAfterSeconds === null) return { upstreamStatus };
  if (typeof retryAfterSeconds !== 'number' || !Number.isSafeInteger(retryAfterSeconds)
    || retryAfterSeconds < 1 || retryAfterSeconds > 300) throw new Error('preparation-budget-corrupt');
  return { upstreamStatus, retryAfterSeconds };
}
function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT worldbook_preparation_budget');
  try { const value = fn(); db.exec('RELEASE worldbook_preparation_budget'); return value; }
  catch (error) { db.exec('ROLLBACK TO worldbook_preparation_budget; RELEASE worldbook_preparation_budget'); throw error; }
}

export class WorldbookPreparationBudgetStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS worldbook_preparation_budget_v1 (
      task_id TEXT PRIMARY KEY, budget_json TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_attempt_v1 (
      task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, request_digest TEXT NOT NULL,
      reserved_input INTEGER NOT NULL, reserved_output INTEGER NOT NULL, reserved_cost INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved','dispatched','unknown','settled','released')),
      actual_input INTEGER, actual_output INTEGER, actual_cost INTEGER,
      PRIMARY KEY(task_id, attempt_id), FOREIGN KEY(task_id) REFERENCES worldbook_preparation_budget_v1(task_id)
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_rejection_v1 (
      task_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
      upstream_status INTEGER NOT NULL CHECK(upstream_status=429),
      retry_after_seconds INTEGER CHECK(retry_after_seconds BETWEEN 1 AND 300),
      PRIMARY KEY(task_id, attempt_id),
      FOREIGN KEY(task_id, attempt_id) REFERENCES worldbook_preparation_attempt_v1(task_id, attempt_id)
    ); CREATE TABLE IF NOT EXISTS worldbook_preparation_bad_gateway_v1 (
      task_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
      upstream_status INTEGER NOT NULL CHECK(upstream_status=502),
      retry_after_seconds INTEGER CHECK(retry_after_seconds BETWEEN 1 AND 300),
      PRIMARY KEY(task_id, attempt_id),
      FOREIGN KEY(task_id, attempt_id) REFERENCES worldbook_preparation_attempt_v1(task_id, attempt_id)
    );`);
  }
  create(taskId: string, budget: PreparationBudget, allowIncrease = false): void {
    const id = ident(taskId), json = JSON.stringify(profile(budget));
    transaction(this.db, () => {
      this.db.prepare('INSERT OR IGNORE INTO worldbook_preparation_budget_v1 VALUES(?,?)').run(id, json);
      const row = this.db.prepare('SELECT budget_json FROM worldbook_preparation_budget_v1 WHERE task_id=?').get(id) as { budget_json: string };
      if (row.budget_json !== json) {
        const previous = profile(JSON.parse(row.budget_json) as PreparationBudget);
        const next = profile(budget);
        if (!allowIncrease || (Object.keys(previous) as (keyof PreparationBudget)[]).some(key => next[key] < previous[key])) {
          throw new Error('preparation-budget-conflict');
        }
        // Never bypass a dispatched call whose usage is still unknown.
        if (this.snapshot(id).pending) throw new Error('preparation-call-pending-reconciliation');
        this.db.prepare('UPDATE worldbook_preparation_budget_v1 SET budget_json=? WHERE task_id=?').run(json, id);
      }
    });
  }
  snapshot(taskId: string): { readonly budget: PreparationBudget; readonly used: PreparationBudget; readonly pending: boolean } {
    const id = ident(taskId);
    const row = this.db.prepare('SELECT budget_json FROM worldbook_preparation_budget_v1 WHERE task_id=?').get(id) as {budget_json:string} | undefined;
    if (!row) throw new Error('preparation-budget-missing');
    const budget = profile(JSON.parse(row.budget_json) as PreparationBudget);
    const rows = this.db.prepare(`${ATTEMPTS_WITH_REJECTION}
      WHERE a.task_id=? AND a.status <> 'released'`).all(id) as Record<string, unknown>[];
    let calls = 0, inputTokens = 0, outputTokens = 0, costMicrousd = 0, pending = false;
    for (const item of rows) {
      if (!['reserved','dispatched','unknown','settled'].includes(String(item.status))) throw new Error('preparation-budget-corrupt');
      const settled = item.status === 'settled'; pending ||= !settled; calls++;
      const measured = !readRejection(item) && settled;
      const read = (value: unknown): number => {
        if (typeof value !== 'number') throw new Error('preparation-budget-corrupt');
        return num(value);
      };
      inputTokens += read(measured ? item.actual_input : item.reserved_input);
      outputTokens += read(measured ? item.actual_output : item.reserved_output);
      costMicrousd += read(measured ? item.actual_cost : item.reserved_cost);
    }
    if (![calls,inputTokens,outputTokens,costMicrousd].every(Number.isSafeInteger)) throw new Error('preparation-budget-corrupt');
    return { budget, used: { calls, inputTokens, outputTokens, costMicrousd }, pending };
  }
  readHttpRejection(taskId: string, attemptId: string): PreparationHttpRejection | undefined {
    const row = this.db.prepare(`${ATTEMPTS_WITH_REJECTION} WHERE a.task_id=? AND a.attempt_id=?`)
      .get(ident(taskId), ident(attemptId));
    return row && readRejection(row);
  }
  reserve(taskId: string, attemptId: string, requestDigest: string, reservation: PreparationReservation): void {
    const id = ident(taskId), attempt = ident(attemptId), r = amounts(reservation);
    if (!DIGEST.test(requestDigest)) throw new Error('preparation-request-digest-invalid');
    transaction(this.db, () => {
      // Acquire the SQLite writer lock before reading counts, including across connections.
      const locked = this.db.prepare('UPDATE worldbook_preparation_budget_v1 SET budget_json=budget_json WHERE task_id=?').run(id);
      if (locked.changes !== 1) throw new Error('preparation-budget-missing');
      const old = this.db.prepare('SELECT * FROM worldbook_preparation_attempt_v1 WHERE task_id=? AND attempt_id=?').get(id, attempt) as Record<string, unknown> | undefined;
      if (old) {
        if (old.status === 'reserved' && old.request_digest === requestDigest && old.reserved_input === r.inputTokens
          && old.reserved_output === r.outputTokens && old.reserved_cost === r.costMicrousd) return;
        throw new Error('preparation-attempt-conflict');
      }
      const { budget, used, pending } = this.snapshot(id);
      if (pending) throw new Error('preparation-call-pending-reconciliation');
      if (used.calls + 1 > budget.calls || used.inputTokens + r.inputTokens > budget.inputTokens
        || used.outputTokens + r.outputTokens > budget.outputTokens || used.costMicrousd + r.costMicrousd > budget.costMicrousd) throw new Error('preparation-budget-exhausted');
      this.db.prepare("INSERT INTO worldbook_preparation_attempt_v1 VALUES(?,?,?,?,?,?,'reserved',NULL,NULL,NULL)")
        .run(id, attempt, requestDigest, r.inputTokens, r.outputTokens, r.costMicrousd);
    });
  }
  dispatch(taskId: string, attemptId: string, requestDigest: string): void {
    if (!DIGEST.test(requestDigest)) throw new Error('preparation-request-digest-invalid');
    const result = this.db.prepare("UPDATE worldbook_preparation_attempt_v1 SET status='dispatched' WHERE task_id=? AND attempt_id=? AND request_digest=? AND status='reserved'")
      .run(ident(taskId), ident(attemptId), requestDigest);
    if (result.changes !== 1) throw new Error('preparation-attempt-conflict');
  }
  /** On restart convert uncertain in-flight attempts to unknown; no call can start until reconciled. */
  recover(taskId: string): void {
    this.db.prepare("UPDATE worldbook_preparation_attempt_v1 SET status='unknown' WHERE task_id=? AND status='dispatched'").run(ident(taskId));
  }
  markUnknown(taskId: string, attemptId: string): void {
    const result = this.db.prepare("UPDATE worldbook_preparation_attempt_v1 SET status='unknown' WHERE task_id=? AND attempt_id=? AND status='dispatched'").run(ident(taskId), ident(attemptId));
    if (result.changes !== 1) throw new Error('preparation-attempt-conflict');
  }
  /** Record a verified HTTP 429 without inventing usage. A reconciled rejection still spends its full reserve. */
  recordRateLimitRejection(taskId: string, attemptId: string, requestDigest: string,
    expectedStatus: 'dispatched' | 'unknown', retryAfterSeconds?: number): void {
    this.#recordHttpRejection(429, taskId, attemptId, requestDigest, expectedStatus, retryAfterSeconds);
  }
  /** An authoritative HTTP 502 ends this attempt; its full reserve still counts against the task. */
  recordUpstreamBadGateway(taskId: string, attemptId: string, requestDigest: string,
    expectedStatus: 'dispatched' | 'unknown', retryAfterSeconds?: number): void {
    this.#recordHttpRejection(502, taskId, attemptId, requestDigest, expectedStatus, retryAfterSeconds);
  }
  #recordHttpRejection(upstreamStatus: 429 | 502, taskId: string, attemptId: string, requestDigest: string,
    expectedStatus: 'dispatched' | 'unknown', retryAfterSeconds?: number): void {
    const id = ident(taskId), attempt = ident(attemptId);
    if (!DIGEST.test(requestDigest)) throw new Error('preparation-request-digest-invalid');
    if (expectedStatus !== 'dispatched' && expectedStatus !== 'unknown') throw new Error('preparation-attempt-conflict');
    if (retryAfterSeconds !== undefined && (num(retryAfterSeconds, 1) > 300)) throw new Error('preparation-retry-after-invalid');
    transaction(this.db, () => {
      const result = this.db.prepare(`UPDATE worldbook_preparation_attempt_v1 SET status='settled'
        WHERE task_id=? AND attempt_id=? AND request_digest=? AND status=?
          AND actual_input IS NULL AND actual_output IS NULL AND actual_cost IS NULL`)
        .run(id, attempt, requestDigest, expectedStatus);
      if (result.changes !== 1) throw new Error('preparation-attempt-conflict');
      const insert = upstreamStatus === 429
        ? 'INSERT INTO worldbook_preparation_rejection_v1 VALUES(?,?,429,?)'
        : 'INSERT INTO worldbook_preparation_bad_gateway_v1 VALUES(?,?,502,?)';
      this.db.prepare(insert).run(id, attempt, retryAfterSeconds ?? null);
    });
  }
  /** Only release a reservation that never reached dispatch. */
  release(taskId: string, attemptId: string): void {
    const result = this.db.prepare("UPDATE worldbook_preparation_attempt_v1 SET status='released' WHERE task_id=? AND attempt_id=? AND status='reserved'").run(ident(taskId), ident(attemptId));
    if (result.changes !== 1) throw new Error('preparation-attempt-conflict');
  }
  /** Use verified usage, including explicit reconciliation of unknown calls. */
  settle(taskId: string, attemptId: string, actual: PreparationReservation): void {
    const a = amounts(actual);
    const result = this.db.prepare("UPDATE worldbook_preparation_attempt_v1 SET status='settled',actual_input=?,actual_output=?,actual_cost=? WHERE task_id=? AND attempt_id=? AND status IN ('dispatched','unknown')")
      .run(a.inputTokens, a.outputTokens, a.costMicrousd, ident(taskId), ident(attemptId));
    if (result.changes !== 1) throw new Error('preparation-attempt-conflict');
  }
}

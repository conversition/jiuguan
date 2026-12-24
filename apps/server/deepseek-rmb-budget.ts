import type { DatabaseSync } from 'node:sqlite';
import { sqliteTransaction } from './sqlite-transaction.ts';

/** 1 yuan = 1,000,000 micro-CNY. These ceilings do not apply to other providers. */
// 2026-11-15 现场：单轮原文输入已达 91k token（世界书 20 条 + Skill 2 个全量装载），
// v4-flash 仅输入即 0.18 元；旧硬上限 0.5 元使长上下文会话在正文调用前必然撞闸
// （deepseek_rmb_budget_exhausted、轮次回退）。用户裁定放开：
// 1.0 元 = 常用目标（aboveNormal 告警线）；2.5 元 = 单轮硬上限，
// 覆盖 v4-pro 一轮约 0.98 元 + 恢复/预处理的重试余量。仍是 fail-closed 费用保险。
export const DEEPSEEK_NORMAL_MICROCNY = 1_000_000;
export const DEEPSEEK_HARD_MICROCNY = 2_500_000;
// Official peak cache-miss prices, checked 2026-11-08. Unknown models are rejected.
export const DEEPSEEK_RATE_VERSION = 'official-cn-peak-2026-11-08';
/** Locally-created, closed diagnostic class; never classify provider messages as budget failures. */
export class DeepseekRmbBudgetError extends Error {
  constructor(readonly code: 'deepseek-rmb-budget-exhausted' | 'deepseek-rmb-reconciliation-required') {
    super(code);
    this.name = 'DeepseekRmbBudgetError';
  }
}
const RATES = Object.freeze({ 'deepseek-flash': [2, 8], 'deepseek-v4-flash': [2, 8],
  'deepseek-v4-flash-vision-exp': [2, 8], 'deepseek-v4-pro': [9, 27] } as const);
type Model = keyof typeof RATES;
export function isPricedDeepseekModel(model: string): model is Model {
  return Object.hasOwn(RATES, model);
}
const RUN_SCHEMA = `CREATE TABLE deepseek_rmb_run_v1 (
      run_id TEXT PRIMARY KEY, hard_microcny INTEGER NOT NULL, rate_version TEXT NOT NULL, status TEXT NOT NULL)`;
const ATTEMPT_SCHEMA = `CREATE TABLE deepseek_rmb_attempt_v1 (
      run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, model TEXT NOT NULL, request_digest TEXT NOT NULL,
      reserved_microcny INTEGER NOT NULL, actual_microcny INTEGER, status TEXT NOT NULL,
      PRIMARY KEY(run_id,attempt_id), FOREIGN KEY(run_id) REFERENCES deepseek_rmb_run_v1(run_id))`;
/** Reject altered constraints and incomplete schemas, including on restored snapshots. */
export function assertDeepseekRmbBudgetSchema(db: DatabaseSync): void {
  const normalize = (sql: string) => sql.toLowerCase().replace(/\s+/gu, '').replace(/;$/u, '');
  for (const [name, expected] of [['deepseek_rmb_run_v1', RUN_SCHEMA], ['deepseek_rmb_attempt_v1', ATTEMPT_SCHEMA]] as const) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql?: string } | undefined;
    if (!row?.sql || normalize(row.sql) !== normalize(expected)) throw new Error('deepseek-rmb-schema-invalid');
  }
  const triggers = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('deepseek_rmb_run_v1','deepseek_rmb_attempt_v1')").get();
  if (Number(triggers?.n) !== 0) throw new Error('deepseek-rmb-schema-invalid');
}
function token(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 200 || /[\u0000-\u001f]/u.test(value)) throw new Error('deepseek-rmb-identity-invalid');
  return value;
}
function integer(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('deepseek-rmb-usage-invalid');
  return value;
}
/** Strictly round up with integer arithmetic, never assume a cache hit. */
export function deepseekPeakMicroCny(model: string, inputTokens: number, outputTokens: number): number {
  if (!isPricedDeepseekModel(model)) throw new Error('deepseek-rmb-model-unsupported');
  const [inputRate, outputRate] = RATES[model];
  const cost = BigInt(integer(inputTokens)) * BigInt(inputRate) + BigInt(integer(outputTokens)) * BigInt(outputRate);
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('deepseek-rmb-cost-invalid');
  return Number(cost);
}

/** Durable reservation store; callers must only use a verified official transport. */
export class DeepseekRmbBudgetStore {
  constructor(private readonly db: DatabaseSync) {
    sqliteTransaction(db, () => {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('deepseek_rmb_run_v1','deepseek_rmb_attempt_v1')").all();
      if (rows.length === 0) db.exec(`${RUN_SCHEMA}; ${ATTEMPT_SCHEMA};`);
      else if (rows.length !== 2) throw new Error('deepseek-rmb-schema-invalid');
      assertDeepseekRmbBudgetSchema(db);
    }, true, 'deepseek-rmb');
  }
  /** Never overwrite the cap or reset earlier attempts on repeated begin. */
  begin(runId: string, hardMicroCny = DEEPSEEK_HARD_MICROCNY): void {
    token(runId); integer(hardMicroCny);
    if (hardMicroCny < 1 || hardMicroCny > DEEPSEEK_HARD_MICROCNY) throw new Error('deepseek-rmb-cap-invalid');
    sqliteTransaction(this.db, () => {
      const old = this.db.prepare('SELECT hard_microcny,rate_version FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      if (old) {
        if (old.hard_microcny !== hardMicroCny || old.rate_version !== DEEPSEEK_RATE_VERSION) throw new Error('deepseek-rmb-binding-conflict');
        return;
      }
      this.db.prepare("INSERT INTO deepseek_rmb_run_v1 VALUES(?,?,?,'active')").run(runId, hardMicroCny, DEEPSEEK_RATE_VERSION);
    }, true, 'deepseek-rmb');
  }
  reserve(input: { runId: string; attemptId: string; model: string; requestDigest: string; inputTokens: number; outputTokens: number }): { reservedMicroCny: number; aboveNormal: boolean } {
    const runId = token(input.runId), attemptId = token(input.attemptId);
    const amount = deepseekPeakMicroCny(input.model, input.inputTokens, input.outputTokens);
    if (!/^sha256:[a-f0-9]{64}$/u.test(input.requestDigest)) throw new Error('deepseek-rmb-digest-invalid');
    if (amount < 1 || input.outputTokens < 1) throw new Error('deepseek-rmb-usage-invalid');
    return sqliteTransaction(this.db, () => {
      const run = this.db.prepare('SELECT hard_microcny,rate_version,status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      if (!run || run.rate_version !== DEEPSEEK_RATE_VERSION || run.status !== 'active') throw new Error('deepseek-rmb-run-unavailable');
      if (this.db.prepare("SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('dispatched','unknown') LIMIT 1").get(runId))
        throw new DeepseekRmbBudgetError('deepseek-rmb-reconciliation-required');
      if (this.db.prepare('SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND attempt_id=?').get(runId, attemptId))
        throw new Error('deepseek-rmb-attempt-reused');
      if (this.db.prepare("SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND request_digest=? AND status<>'released'").get(runId, input.requestDigest))
        throw new Error('deepseek-rmb-request-replayed');
      const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual_microcny
        WHEN status IN ('reserved','dispatched','unknown') THEN reserved_microcny ELSE 0 END),0) AS used
        FROM deepseek_rmb_attempt_v1 WHERE run_id=?`).get(runId);
      const used = Number(row?.used);
      if (!Number.isSafeInteger(used) || used + amount > Number(run.hard_microcny)) throw new DeepseekRmbBudgetError('deepseek-rmb-budget-exhausted');
      this.db.prepare("INSERT INTO deepseek_rmb_attempt_v1 VALUES(?,?,?,?,?,NULL,'reserved')").run(runId, attemptId, input.model, input.requestDigest, amount);
      return { reservedMicroCny: amount, aboveNormal: used + amount > DEEPSEEK_NORMAL_MICROCNY };
    }, true, 'deepseek-rmb');
  }
  /** One host-authorized recovery may reserve separately while one prior call remains unknown. */
  reserveMainRecovery(input: { runId: string; attemptId: string; previousAttemptId: string; model: string;
    requestDigest: string; inputTokens: number; outputTokens: number; identicalRequest: boolean }): { reservedMicroCny: number; aboveNormal: boolean } {
    const runId = token(input.runId), attemptId = token(input.attemptId), previousAttemptId = token(input.previousAttemptId);
    if (!attemptId.startsWith('main-recovery:') || !/^sha256:[a-f0-9]{64}$/u.test(input.requestDigest))
      throw new Error('deepseek-rmb-recovery-invalid');
    const amount = deepseekPeakMicroCny(input.model, input.inputTokens, input.outputTokens);
    if (amount < 1 || input.outputTokens < 1) throw new Error('deepseek-rmb-usage-invalid');
    return sqliteTransaction(this.db, () => {
      const run = this.db.prepare('SELECT hard_microcny,rate_version,status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      if (!run || run.rate_version !== DEEPSEEK_RATE_VERSION || run.status !== 'active') throw new Error('deepseek-rmb-run-unavailable');
      const pending = this.db.prepare("SELECT attempt_id,model,request_digest,status FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('dispatched','unknown','reserved')").all(runId);
      if (pending.length !== 1 || pending[0]!.status !== 'unknown' || pending[0]!.attempt_id !== previousAttemptId
        || pending[0]!.model !== input.model || (input.identicalRequest && pending[0]!.request_digest !== input.requestDigest))
        throw new Error('deepseek-rmb-recovery-invalid');
      if (this.db.prepare("SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND attempt_id LIKE 'main-recovery:%' LIMIT 1").get(runId))
        throw new Error('deepseek-rmb-recovery-exhausted');
      const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual_microcny
        WHEN status IN ('reserved','dispatched','unknown') THEN reserved_microcny ELSE 0 END),0) AS used
        FROM deepseek_rmb_attempt_v1 WHERE run_id=?`).get(runId);
      const used = Number(row?.used);
      if (!Number.isSafeInteger(used) || used + amount > Number(run.hard_microcny)) throw new DeepseekRmbBudgetError('deepseek-rmb-budget-exhausted');
      this.db.prepare("INSERT INTO deepseek_rmb_attempt_v1 VALUES(?,?,?,?,?,NULL,'reserved')").run(runId, attemptId, input.model, input.requestDigest, amount);
      return { reservedMicroCny: amount, aboveNormal: used + amount > DEEPSEEK_NORMAL_MICROCNY };
    }, true, 'deepseek-rmb');
  }
  dispatchMainRecovery(runId: string, attemptId: string, previousAttemptId: string): void {
    token(runId); token(attemptId); token(previousAttemptId);
    sqliteTransaction(this.db, () => {
      const run = this.db.prepare('SELECT status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      const previous = this.db.prepare("SELECT status FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND attempt_id=?").get(runId, previousAttemptId);
      const pending = this.db.prepare("SELECT COUNT(*) n FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('unknown','dispatched')").get(runId);
      if (!run || run.status !== 'active' || previous?.status !== 'unknown' || Number(pending?.n) !== 1
        || !attemptId.startsWith('main-recovery:')) throw new Error('deepseek-rmb-recovery-invalid');
      const result = this.db.prepare("UPDATE deepseek_rmb_attempt_v1 SET status='dispatched' WHERE run_id=? AND attempt_id=? AND status='reserved'").run(runId, attemptId);
      if (Number(result.changes) !== 1) throw new Error('deepseek-rmb-attempt-state');
    }, true, 'deepseek-rmb');
  }
  /** One body attempt after a same-process verified optional-Agent 429. */
  reserveMainAfterAgent429(input: { runId: string; attemptId: string; previousAttemptId: string; model: string;
    requestDigest: string; inputTokens: number; outputTokens: number }): { reservedMicroCny: number; aboveNormal: boolean } {
    const runId = token(input.runId), attemptId = token(input.attemptId), previousAttemptId = token(input.previousAttemptId);
    if (!attemptId.startsWith('main-after-agent-429:') || !previousAttemptId.startsWith('agent:')
      || !/^sha256:[a-f0-9]{64}$/u.test(input.requestDigest)) throw new Error('deepseek-agent-429-invalid');
    const amount = deepseekPeakMicroCny(input.model, input.inputTokens, input.outputTokens);
    if (amount < 1 || input.outputTokens < 1) throw new Error('deepseek-rmb-usage-invalid');
    return sqliteTransaction(this.db, () => {
      const run = this.db.prepare('SELECT hard_microcny,rate_version,status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      if (!run || run.rate_version !== DEEPSEEK_RATE_VERSION || run.status !== 'active') throw new Error('deepseek-rmb-run-unavailable');
      const pending = this.db.prepare("SELECT attempt_id,model,status FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('dispatched','unknown','reserved')").all(runId);
      if (pending.length !== 1 || pending[0]!.status !== 'unknown' || pending[0]!.attempt_id !== previousAttemptId
        || pending[0]!.model !== input.model) throw new Error('deepseek-agent-429-invalid');
      if (this.db.prepare("SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND (attempt_id LIKE 'main:%' OR attempt_id LIKE 'main-after-agent-429:%') LIMIT 1").get(runId))
        throw new Error('deepseek-agent-429-body-already-attempted');
      const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual_microcny
        WHEN status IN ('reserved','dispatched','unknown') THEN reserved_microcny ELSE 0 END),0) AS used
        FROM deepseek_rmb_attempt_v1 WHERE run_id=?`).get(runId);
      const used = Number(row?.used);
      if (!Number.isSafeInteger(used) || used + amount > Number(run.hard_microcny)) throw new DeepseekRmbBudgetError('deepseek-rmb-budget-exhausted');
      this.db.prepare("INSERT INTO deepseek_rmb_attempt_v1 VALUES(?,?,?,?,?,NULL,'reserved')").run(runId, attemptId, input.model, input.requestDigest, amount);
      return { reservedMicroCny: amount, aboveNormal: used + amount > DEEPSEEK_NORMAL_MICROCNY };
    }, true, 'deepseek-rmb');
  }
  dispatchMainAfterAgent429(runId: string, attemptId: string, previousAttemptId: string): void {
    token(runId); token(attemptId); token(previousAttemptId);
    sqliteTransaction(this.db, () => {
      const run = this.db.prepare('SELECT status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
      const previous = this.db.prepare('SELECT status FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND attempt_id=?').get(runId, previousAttemptId);
      const pending = this.db.prepare("SELECT COUNT(*) n FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('unknown','dispatched')").get(runId);
      if (!run || run.status !== 'active' || previous?.status !== 'unknown' || Number(pending?.n) !== 1
        || !attemptId.startsWith('main-after-agent-429:') || !previousAttemptId.startsWith('agent:'))
        throw new Error('deepseek-agent-429-invalid');
      const result = this.db.prepare("UPDATE deepseek_rmb_attempt_v1 SET status='dispatched' WHERE run_id=? AND attempt_id=? AND status='reserved'").run(runId, attemptId);
      if (Number(result.changes) !== 1) throw new Error('deepseek-rmb-attempt-state');
    }, true, 'deepseek-rmb');
  }
  dispatch(runId: string, attemptId: string): void { this.change(runId, attemptId, 'reserved', 'dispatched'); }
  release(runId: string, attemptId: string): void { this.change(runId, attemptId, 'reserved', 'released'); }
  unknown(runId: string, attemptId: string): void { this.change(runId, attemptId, 'dispatched', 'unknown'); }
  settle(runId: string, attemptId: string, inputTokens: number, outputTokens: number): void {
    token(runId); token(attemptId);
    const overrun = sqliteTransaction(this.db, () => {
      const row = this.db.prepare('SELECT model,reserved_microcny,status FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND attempt_id=?').get(runId, attemptId);
      if (!row || row.status !== 'dispatched') throw new Error('deepseek-rmb-attempt-state');
      const cost = deepseekPeakMicroCny(String(row.model), inputTokens, outputTokens);
      this.db.prepare("UPDATE deepseek_rmb_attempt_v1 SET status='settled',actual_microcny=? WHERE run_id=? AND attempt_id=? AND status='dispatched'")
        .run(cost, runId, attemptId);
      if (cost > Number(row.reserved_microcny)) {
        this.db.prepare("UPDATE deepseek_rmb_run_v1 SET status='frozen' WHERE run_id=?").run(runId);
        return true;
      }
      return false;
    }, true, 'deepseek-rmb');
    if (overrun) throw new Error('deepseek-rmb-usage-exceeds-reservation');
  }
  snapshot(runId: string): { hardMicroCny: number; committedMicroCny: number; unknownCalls: number } {
    token(runId);
    const run = this.db.prepare('SELECT hard_microcny FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
    if (!run) throw new Error('deepseek-rmb-run-unavailable');
    const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN actual_microcny
      WHEN status IN ('reserved','dispatched','unknown') THEN reserved_microcny ELSE 0 END),0) used,
      COALESCE(SUM(CASE WHEN status='unknown' THEN 1 ELSE 0 END),0) unknown_calls FROM deepseek_rmb_attempt_v1 WHERE run_id=?`).get(runId)!;
    return { hardMicroCny: Number(run.hard_microcny), committedMicroCny: Number(row.used), unknownCalls: Number(row.unknown_calls) };
  }
  private change(runId: string, attemptId: string, from: string, to: string): void {
    token(runId); token(attemptId);
    sqliteTransaction(this.db, () => {
      if (to === 'dispatched') {
        const run = this.db.prepare('SELECT status FROM deepseek_rmb_run_v1 WHERE run_id=?').get(runId);
        if (!run || run.status !== 'active') throw new Error('deepseek-rmb-run-unavailable');
        if (this.db.prepare("SELECT 1 FROM deepseek_rmb_attempt_v1 WHERE run_id=? AND status IN ('dispatched','unknown') LIMIT 1").get(runId))
          throw new DeepseekRmbBudgetError('deepseek-rmb-reconciliation-required');
      }
      const result = this.db.prepare('UPDATE deepseek_rmb_attempt_v1 SET status=? WHERE run_id=? AND attempt_id=? AND status=?')
        .run(to, runId, attemptId, from);
      if (Number(result.changes) !== 1) throw new Error('deepseek-rmb-attempt-state');
    }, true, 'deepseek-rmb');
  }
}

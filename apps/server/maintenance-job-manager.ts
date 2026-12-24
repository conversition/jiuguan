import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types as nodeTypes } from 'node:util';
import { isSafeOpaqueId } from '../../packages/mobile-contracts/src/index.ts';
import { captureMaintenanceProposalApprovalSource, MAINTENANCE_PROPOSAL_APPROVAL_SOURCE_NAMESPACE }
  from './maintenance-proposal-approval-source.ts';
import type { BudgetSnapshot } from '../../packages/harness/src/types.ts';
import { MaintenanceMemorySkillOutbox, MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE, inspectMaintenanceMemorySkillOutboxSchema,
  type MaintenanceMemorySkillOutboxEntry, type MaintenanceMemorySkillOutboxScan } from './maintenance-memory-skill-outbox.ts';
import { isMaintenanceMemorySkillProposalProof,
  type MaintenanceMemorySkillProposalProof } from './skill-hub/maintenance-memory-proposal-proof.ts';
import {
  createMaintenanceMemoryDirectProposal, inspectMaintenanceMemoryDirectProposalSchema,
  MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE, MaintenanceMemoryDirectProposalStore,
  type MaintenanceMemoryDirectPreparation, type MaintenanceMemoryDirectProposalRecord,
} from './maintenance-memory-direct-proposal.ts';
import type { MaintenanceCommitRequest } from './maintenance-proposal-committer.ts';
import {
  createMaintenanceSummarySkillProposalRecord, inspectMaintenanceSummarySkillSourceSchema,
  MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE, MaintenanceSummarySkillSourceStore,
  type MaintenanceSummaryDirectPreparation, type MaintenanceSummarySkillProposalRecord,
  type MaintenanceSummarySkillSourceEntry, type MaintenanceSummarySkillSourceScan,
} from './maintenance-summary-skill-source.ts';
import {
  isMaintenanceSummarySkillProposalProof, maintenanceSummarySkillDigest, type MaintenanceSummarySkillProposalProof,
} from './skill-hub/maintenance-summary-proposal-proof.ts';
import {
  inspectMaintenanceArcSkillSourceSchema, MAINTENANCE_ARC_SKILL_SOURCE_TABLE,
  MaintenanceArcSkillSourceStore, type MaintenanceArcSkillSourceEntry,
} from './maintenance-arc-skill-source.ts';
import {
  isMaintenanceArcSkillProposalProof, maintenanceArcSkillDigest, type MaintenanceArcSkillProposalProof,
} from './skill-hub/maintenance-arc-proposal-proof.ts';
import { maintenanceArcSkillProviderProposalContext } from './skill-hub/maintenance-arc-context.ts';
import { inspectMaintenanceNpcSkillSourceSchema, MAINTENANCE_NPC_SKILL_SOURCE_TABLE,
  MaintenanceNpcSkillSourceStore, type MaintenanceNpcSkillSourceEntry } from './maintenance-npc-skill-source.ts';
import { isMaintenanceNpcSkillResultProof, maintenanceNpcSkillDigest,
  type MaintenanceNpcSkillResultProof } from './skill-hub/maintenance-npc-result-proof.ts';
import { maintenanceNpcSkillProviderProposalContext } from './skill-hub/maintenance-npc-context.ts';
import {
  MAINTENANCE_POLICY_VERSION,
  normalizeNpcMaintenanceNoopTerminal,
  validateMaintenanceProposal,
  type NpcMaintenanceNoopTerminal,
  isMaintenanceMode,
  isMaintenanceTaskKind,
  isMaintenanceTrigger,
  type MaintenanceMode,
  type MaintenanceProposal,
  type MaintenanceStrictProposalContext,
  type MaintenanceSettings,
  type MaintenanceStatus,
  type MaintenanceTaskKind,
  type MaintenanceTrigger,
  type PublicMaintenanceJob,
} from './maintenance-types.ts';
import {
  MAINTENANCE_JOB_SCHEMA_VERSION,
} from './maintenance-job-contract.ts';

export {
  MAINTENANCE_EXECUTION_CLAIM_VERSION,
  MAINTENANCE_JOB_SCHEMA_VERSION,
} from './maintenance-job-contract.ts';

export const MAINTENANCE_JOB_DB_FILE = 'maintenance-jobs.sqlite';
export const MAINTENANCE_JOB_APPLICATION_ID = 0x4a474d4a; // JGMJ
export const MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE =
  'maintenance_production_route_receipt' as const;
export const MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_VERSION =
  'maintenance-production-route-receipt-v1' as const;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_PROPOSAL_BYTES = 64 * 1024;
const MAX_CONTEXT_BYTES = 128 * 1024;
const MAX_RECEIPT_BYTES = 64 * 1024;
const MAX_PRODUCTION_ROUTE_RECEIPT_BYTES = 16 * 1024;
const ADMISSION_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;

type SqlRow = Record<string, unknown>;

export class MaintenanceDisabledError extends Error {
  readonly name = 'MaintenanceDisabledError';
}

export interface EnqueueMaintenanceInput {
  readonly sessionId: string;
  readonly taskKind: MaintenanceTaskKind;
  readonly sourceRevision: string;
  readonly policyVersion?: string;
  readonly parentRunId?: string;
  readonly trigger: MaintenanceTrigger;
  readonly mode?: MaintenanceMode;
}

export interface MaintenanceExecutionRecord {
  readonly job: PublicMaintenanceJob;
  readonly executorRoute: MaintenanceExecutorRoute;
  readonly leaseOwnerInstanceId: string;
  readonly leaseExpiresAt: string;
  readonly cancelRequestedAt?: string;
}

/** Historical database rows retain their original route. New claims always use the bounded harness. */
export type MaintenanceExecutorRoute = 'legacy' | 'agent-loop';
const MAINTENANCE_JOB_MANAGER_INSTANCES = new WeakSet<MaintenanceJobManager>();
const OPEN_MAINTENANCE_JOB_MANAGER_INSTANCES = new WeakSet<MaintenanceJobManager>();
function exactMaintenanceJobManager(value: unknown): value is MaintenanceJobManager {
  return typeof value === 'object' && value !== null && !nodeTypes.isProxy(value)
    && value instanceof MaintenanceJobManager
    && Object.getPrototypeOf(value) === MaintenanceJobManager.prototype
    && MAINTENANCE_JOB_MANAGER_INSTANCES.has(value);
}

/** Internal exact-instance predicate for authority-bearing cross-module bindings. */
export function isMaintenanceJobManagerInstanceInternal(
  value: unknown,
): value is MaintenanceJobManager {
  return exactMaintenanceJobManager(value);
}

/** Internal lifecycle predicate; exact identity remains true after close. */
export function isOpenMaintenanceJobManagerInstanceInternal(
  value: unknown,
): value is MaintenanceJobManager {
  return exactMaintenanceJobManager(value)
    && OPEN_MAINTENANCE_JOB_MANAGER_INSTANCES.has(value);
}

const PRODUCTION_ROUTE_HASH = /^sha256:[a-f0-9]{64}$/u;
const ROUTE_INTRINSIC_PROMISE = Promise;
const ROUTE_INTRINSIC_PROMISE_THEN = Promise.prototype.then;
const ROUTE_INTRINSIC_PROMISE_SPECIES =
  Object.getOwnPropertyDescriptor(Promise, Symbol.species)?.get;

/**
 * A selector is synchronous. Mark safely observable genuine rejected Promises
 * handled without awaiting them or touching a user then/species hook.
 */
function observeRejectedRoutePromise(value: unknown): void {
  if (!nodeTypes.isPromise(value) || nodeTypes.isProxy(value)) return;
  const originalConstructor = Object.getOwnPropertyDescriptor(value, 'constructor');
  const intrinsicConstructor = Object.getOwnPropertyDescriptor(
    ROUTE_INTRINSIC_PROMISE.prototype,
    'constructor',
  );
  const intrinsicSpecies =
    Object.getOwnPropertyDescriptor(ROUTE_INTRINSIC_PROMISE, Symbol.species);
  if (!intrinsicConstructor || !Object.hasOwn(intrinsicConstructor, 'value')
    || intrinsicConstructor.value !== ROUTE_INTRINSIC_PROMISE
    || !intrinsicSpecies || intrinsicSpecies.get !== ROUTE_INTRINSIC_PROMISE_SPECIES
    || intrinsicSpecies.set !== undefined) return;

  let shadowedConstructor = false;
  try {
    if (!originalConstructor
      && Object.getPrototypeOf(value) === ROUTE_INTRINSIC_PROMISE.prototype) {
      void ROUTE_INTRINSIC_PROMISE_THEN.call(
        value,
        () => undefined,
        () => undefined,
      );
      return;
    }
    if (!originalConstructor || originalConstructor.configurable
      || (Object.hasOwn(originalConstructor, 'value')
        && originalConstructor.writable === true)) {
      Object.defineProperty(value, 'constructor', {
        configurable: originalConstructor?.configurable ?? true,
        enumerable: originalConstructor?.enumerable ?? false,
        value: ROUTE_INTRINSIC_PROMISE,
        writable: originalConstructor && Object.hasOwn(originalConstructor, 'value')
          ? originalConstructor.writable
          : true,
      });
      shadowedConstructor = true;
    } else if (!Object.hasOwn(originalConstructor, 'value')
      || originalConstructor.value !== ROUTE_INTRINSIC_PROMISE) {
      return;
    }
    void ROUTE_INTRINSIC_PROMISE_THEN.call(
      value,
      () => undefined,
      () => undefined,
    );
  } catch {
    // The selector result remains rejected as an invalid synchronous decision.
  } finally {
    if (shadowedConstructor) {
      try {
        if (originalConstructor) Object.defineProperty(value, 'constructor', originalConstructor);
        else Reflect.deleteProperty(value, 'constructor');
      } catch {
        // Genuine non-Proxy Promises have ordinary property semantics.
      }
    }
  }
}

const PRODUCTION_ROUTE_RECEIPT_KEYS = Object.freeze([
  'claimedAt', 'decision', 'receiptDigest', 'runId', 'version',
]);

function canonicalProductionRouteReceiptJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalProductionRouteReceiptJson).join(',')}]`;
  }
  if (typeof value !== 'object' || nodeTypes.isProxy(value)) {
    throw new Error('maintenance production route receipt canonical value invalid');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('maintenance production route receipt canonical object invalid');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some((key) => typeof key !== 'string')) {
    throw new Error('maintenance production route receipt canonical key invalid');
  }
  return `{${(keys as string[]).sort().map((key) => {
    const descriptor = descriptors[key];
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
      || descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new Error('maintenance production route receipt canonical descriptor invalid');
    }
    return `${JSON.stringify(key)}:${canonicalProductionRouteReceiptJson(descriptor.value)}`;
  }).join(',')}}`;
}

function productionRouteReceiptDigest(value: Readonly<{
  version: typeof MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_VERSION;
  runId: string;
  decision: unknown;
  claimedAt: string;
}>): string {
  return `sha256:${createHash('sha256')
    .update(canonicalProductionRouteReceiptJson(value), 'utf8').digest('hex')}`;
}

function parseProductionRouteReceiptRow(row: SqlRow): void {
  try {
    if (typeof row.production_receipt_json !== 'string'
      || Buffer.byteLength(row.production_receipt_json, 'utf8')
        > MAX_PRODUCTION_ROUTE_RECEIPT_BYTES) {
      throw new Error('receipt-json-invalid');
    }
    const parsed = JSON.parse(row.production_receipt_json) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('receipt-invalid');
    }
    const descriptors = Object.getOwnPropertyDescriptors(parsed);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== PRODUCTION_ROUTE_RECEIPT_KEYS.length
      || keys.some((key) => typeof key !== 'string'
        || !PRODUCTION_ROUTE_RECEIPT_KEYS.includes(key))) {
      throw new Error('receipt-keys-invalid');
    }
    const receipt: Record<string, unknown> = {};
    for (const key of PRODUCTION_ROUTE_RECEIPT_KEYS) {
      const descriptor = descriptors[key];
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
        || descriptor.get !== undefined || descriptor.set !== undefined) {
        throw new Error('receipt-descriptor-invalid');
      }
      receipt[key] = descriptor.value;
    }
    const runId = requireOpaque(receipt.runId, 'production receipt runId');
    const claimedAt = typeof receipt.claimedAt === 'string'
      ? canonicalTimestamp(receipt.claimedAt) : (() => { throw new Error('receipt-claimed-at-invalid'); })();
    const decision = receipt.decision as Record<string, unknown>;
    if (!decision || receipt.version !== MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_VERSION
      || runId !== row.run_id
      || row.production_receipt_claimed_at !== claimedAt
      || row.production_receipt_digest !== receipt.receiptDigest
      || row.started_at !== claimedAt
      || row.executor_route !== decision?.executorRoute
      || row.attempt !== 1
      || typeof receipt.receiptDigest !== 'string'
      || !PRODUCTION_ROUTE_HASH.test(receipt.receiptDigest)) {
      throw new Error('receipt-binding-invalid');
    }
    const expectedDigest = productionRouteReceiptDigest(Object.freeze({
      version: MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_VERSION,
      runId,
      decision,
      claimedAt,
    }));
    if (receipt.receiptDigest !== expectedDigest) throw new Error('receipt-digest-invalid');
  } catch {
    throw new Error('maintenance production route receipt corrupt');
  }
}

function executorRoute(value: unknown): MaintenanceExecutorRoute {
  if (value !== 'legacy' && value !== 'agent-loop') throw new Error('maintenance executor route invalid');
  return value;
}

export type MaintenanceProposalStatus = 'pending' | 'applied' | 'rejected' | 'stale' | 'rolled_back';

/** Content-bounded control-plane view. Full proposal/context remain server-side only. */
export interface MaintenancePendingProposalSummary {
  readonly proposalId: string;
  readonly jobRunId: string;
  readonly sessionId: string;
  readonly taskKind: Extract<MaintenanceTaskKind,
    'memory_consolidation' | 'branch_index' | 'rolling_summary' | 'npc_state'>;
  readonly sourceRevision: string;
  readonly proposalDigest: string;
  readonly diff: Readonly<Record<string, unknown>>;
  readonly status: MaintenanceProposalStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly decidedAt?: string;
  readonly decisionReason?: string;
}

export interface MaintenancePendingProposalRecord extends MaintenancePendingProposalSummary {
  readonly proposal: MaintenanceProposal;
  readonly context: MaintenanceStrictProposalContext;
  readonly receipt?: Readonly<Record<string, unknown>>;
  readonly rollbackAnchor?: Readonly<Record<string, unknown>>;
}

export interface MaintenanceJobManagerOptions {
  readonly dataDir: string;
  readonly now?: () => string;
  readonly randomId?: () => string;
  readonly busyTimeoutMs?: number;
  readonly onSkillProvenanceFailure?: () => void;
}

function canonicalTimestamp(value: string): string {
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error('maintenance clock invalid');
  }
  return value;
}

function requireOpaque(value: unknown, field: string, maxLength = 160): string {
  if (!isSafeOpaqueId(value, maxLength)) throw new Error(`${field} invalid`);
  return value;
}

function requireJsonObject(value: unknown, field: string, maxBytes: number): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${field} invalid`);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`${field} too large`);
  return JSON.parse(text) as Record<string, unknown>;
}

function proposalTableSql(version: 5 | 6 | 7 = 5): string {
  const includeAgentLoopPreparation = version >= 6;
  return `
    CREATE TABLE maintenance_pending_proposal (
      proposal_id TEXT PRIMARY KEY,
      job_run_id TEXT NOT NULL UNIQUE REFERENCES maintenance_job(run_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      task_kind TEXT NOT NULL CHECK (task_kind IN (
        'memory_consolidation','branch_index','rolling_summary','npc_state'
      )),
      source_revision TEXT NOT NULL,
      proposal_digest TEXT NOT NULL,
      proposal_json TEXT NOT NULL CHECK (json_valid(proposal_json)),
      context_json TEXT NOT NULL CHECK (json_valid(context_json)),
      diff_json TEXT NOT NULL CHECK (json_valid(diff_json)),
      status TEXT NOT NULL CHECK (status IN ('pending','applied','rejected','stale','rolled_back'${includeAgentLoopPreparation ? ",'prepared'" : ''})),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT,
      decision_reason TEXT,
      receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
      rollback_anchor_json TEXT CHECK (rollback_anchor_json IS NULL OR json_valid(rollback_anchor_json))${includeAgentLoopPreparation ? `,
      agent_loop_preparation_json TEXT CHECK (agent_loop_preparation_json IS NULL OR
        (json_valid(agent_loop_preparation_json) AND length(agent_loop_preparation_json)<=8192)),
      ${version === 7 ? `agent_loop_publication_json TEXT CHECK (agent_loop_publication_json IS NULL OR
        (json_valid(agent_loop_publication_json) AND length(agent_loop_publication_json)<=8192)),
      CHECK ((status='prepared' AND task_kind='rolling_summary' AND agent_loop_preparation_json IS NOT NULL
        AND agent_loop_publication_json IS NULL AND revision=1 AND created_at=updated_at
        AND decided_at IS NULL AND decision_reason IS NULL AND receipt_json IS NULL AND rollback_anchor_json IS NULL)
        OR (status<>'prepared' AND agent_loop_preparation_json IS NULL AND agent_loop_publication_json IS NULL)
        OR (status<>'prepared' AND task_kind='rolling_summary' AND agent_loop_preparation_json IS NOT NULL
          AND agent_loop_publication_json IS NOT NULL AND revision>=2))` : `CHECK ((status='prepared' AND task_kind='rolling_summary' AND agent_loop_preparation_json IS NOT NULL
        AND revision=1 AND created_at=updated_at AND decided_at IS NULL AND decision_reason IS NULL
        AND receipt_json IS NULL AND rollback_anchor_json IS NULL)
        OR (status<>'prepared' AND agent_loop_preparation_json IS NULL))`}` : ''}
    );
    CREATE INDEX maintenance_pending_by_session
      ON maintenance_pending_proposal(session_id,status,created_at);
  `;
}

function agentLoopPreparedGuardSql(): string {
  return `CREATE TRIGGER maintenance_agent_loop_prepared_immutable
    BEFORE UPDATE ON maintenance_pending_proposal
    WHEN OLD.status='prepared' OR NEW.status='prepared'
    BEGIN SELECT RAISE(ABORT,'maintenance-agent-loop-shadow-proposal-immutable'); END;`;
}

/** Frozen authentic v6 fixtures/migration source, never the current v7 DDL. */
export const MAINTENANCE_JOB_V6_PROPOSAL_SCHEMA_SQL = proposalTableSql(6);
export const MAINTENANCE_JOB_V6_PREPARED_GUARD_SQL = agentLoopPreparedGuardSql();

function agentLoopPublicationGuardSql(): string {
  return `CREATE TRIGGER maintenance_agent_loop_publication_immutable
    BEFORE UPDATE ON maintenance_pending_proposal
    WHEN (OLD.agent_loop_preparation_json IS NOT NULL OR NEW.agent_loop_preparation_json IS NOT NULL
      OR OLD.agent_loop_publication_json IS NOT NULL OR NEW.agent_loop_publication_json IS NOT NULL)
      AND NOT (NEW.proposal_id IS OLD.proposal_id AND NEW.job_run_id IS OLD.job_run_id
        AND NEW.session_id IS OLD.session_id AND NEW.task_kind IS OLD.task_kind
        AND NEW.source_revision IS OLD.source_revision AND NEW.proposal_digest IS OLD.proposal_digest
        AND NEW.proposal_json IS OLD.proposal_json AND NEW.context_json IS OLD.context_json
        AND NEW.diff_json IS OLD.diff_json AND NEW.created_at IS OLD.created_at
        AND NEW.agent_loop_preparation_json IS OLD.agent_loop_preparation_json
        AND ((OLD.status='prepared' AND NEW.status='pending' AND OLD.revision=1 AND NEW.revision=2
          AND OLD.agent_loop_publication_json IS NULL AND NEW.agent_loop_publication_json IS NOT NULL
          AND NEW.updated_at>=OLD.updated_at AND NEW.decided_at IS NULL AND NEW.decision_reason IS NULL
          AND NEW.receipt_json IS NULL AND NEW.rollback_anchor_json IS NULL)
        OR (OLD.status<>'prepared' AND NEW.status<>'prepared'
          AND OLD.agent_loop_publication_json IS NOT NULL
          AND NEW.agent_loop_publication_json IS OLD.agent_loop_publication_json)))
    BEGIN SELECT RAISE(ABORT,'maintenance-agent-loop-shadow-publication-immutable'); END;`;
}

function jobTableSql(includeExecutorRoute = true): string {
  return `
    CREATE TABLE maintenance_job (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_kind TEXT NOT NULL CHECK (task_kind IN (
        'memory_consolidation','branch_index','rolling_summary','npc_state','worldbook_repair'
      )),
      source_revision TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      parent_run_id TEXT,
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('post-turn','idle','manual')),
      mode TEXT NOT NULL CHECK (mode IN ('shadow','apply')),
      status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled','stale')),
      attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      cancel_requested_at TEXT,
      lease_owner_instance_id TEXT,
      lease_expires_at TEXT,
      error_code TEXT,
      budget_json TEXT CHECK (budget_json IS NULL OR json_valid(budget_json)),
      proposal_digest TEXT,
      proposal_disposition TEXT CHECK (proposal_disposition IS NULL OR proposal_disposition IN ('shadow','committed','stale')),
      diff_json TEXT CHECK (diff_json IS NULL OR json_valid(diff_json)),
      ${includeExecutorRoute ? "executor_route TEXT NOT NULL DEFAULT 'legacy' CHECK (executor_route IN ('legacy','agent-loop'))," : ''}
      UNIQUE(session_id, task_kind, source_revision, policy_version)
    );
    CREATE UNIQUE INDEX maintenance_one_running_per_session
      ON maintenance_job(session_id) WHERE status = 'running';
    CREATE INDEX maintenance_job_status_created ON maintenance_job(status, created_at);
  `;
}

function outboxTableSql(): string {
  return `
    CREATE TABLE maintenance_outbox (
      outbox_id TEXT PRIMARY KEY,
      job_run_id TEXT NOT NULL UNIQUE REFERENCES maintenance_job(run_id) ON DELETE CASCADE,
      available_at TEXT NOT NULL,
      claimed_at TEXT,
      delivered_at TEXT
    );
    CREATE INDEX maintenance_outbox_pending ON maintenance_outbox(delivered_at, available_at);
  `;
}

function productionRouteReceiptTableDefinitionSql(): string {
  return `
    CREATE TABLE ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE} (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES maintenance_job(run_id) ON DELETE CASCADE,
      claimed_at TEXT NOT NULL,
      receipt_digest TEXT NOT NULL,
      receipt_json TEXT NOT NULL CHECK (
        json_valid(receipt_json) AND length(receipt_json)<=${MAX_PRODUCTION_ROUTE_RECEIPT_BYTES}
      )
    );`;
}

function productionRouteReceiptUpdateGuardSql(): string {
  return `CREATE TRIGGER maintenance_production_route_receipt_update_immutable
    BEFORE UPDATE ON ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE}
    BEGIN SELECT RAISE(ABORT,'maintenance-production-route-receipt-immutable'); END;`;
}

function productionRouteReceiptDeleteGuardSql(): string {
  return `CREATE TRIGGER maintenance_production_route_receipt_delete_immutable
    BEFORE DELETE ON ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE}
    WHEN EXISTS (SELECT 1 FROM maintenance_job WHERE run_id=OLD.run_id)
    BEGIN SELECT RAISE(ABORT,'maintenance-production-route-receipt-immutable'); END;`;
}

function productionRouteReceiptTableSql(): string {
  return `
    ${productionRouteReceiptTableDefinitionSql()}
    CREATE INDEX maintenance_production_route_receipt_claimed
      ON ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE}(claimed_at DESC,run_id DESC);
    ${productionRouteReceiptUpdateGuardSql()}
    ${productionRouteReceiptDeleteGuardSql()}
  `;
}

function readPragma(db: DatabaseSync, name: 'application_id' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  const value = row?.[name];
  if (!Number.isInteger(value)) throw new Error(`maintenance sqlite ${name} invalid`);
  return value as number;
}

function migrateMaintenanceJobV3(db: DatabaseSync): void {
  // task_kind is guarded by a SQLite CHECK, so adding worldbook_repair requires
  // the documented table-rebuild migration. Rebuild dependent tables in the
  // same transaction and verify every foreign key before publishing v3.
  db.exec('PRAGMA foreign_keys=OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(`
      ALTER TABLE maintenance_outbox RENAME TO maintenance_outbox_v2;
      ALTER TABLE maintenance_pending_proposal RENAME TO maintenance_pending_proposal_v2;
      ALTER TABLE maintenance_job RENAME TO maintenance_job_v2;
      DROP INDEX IF EXISTS maintenance_outbox_pending;
      DROP INDEX IF EXISTS maintenance_pending_by_session;
      DROP INDEX IF EXISTS maintenance_one_running_per_session;
      DROP INDEX IF EXISTS maintenance_job_status_created;
      ${jobTableSql(false)}
      ${outboxTableSql()}
      ${proposalTableSql()}
      INSERT INTO maintenance_job(
        run_id,session_id,task_kind,source_revision,policy_version,parent_run_id,
        trigger_kind,mode,status,attempt,created_at,updated_at,started_at,finished_at,
        cancel_requested_at,lease_owner_instance_id,lease_expires_at,error_code,budget_json,
        proposal_digest,proposal_disposition,diff_json
      )
      SELECT
        run_id,session_id,task_kind,source_revision,policy_version,parent_run_id,
        trigger_kind,mode,status,attempt,created_at,updated_at,started_at,finished_at,
        cancel_requested_at,lease_owner_instance_id,lease_expires_at,error_code,budget_json,
        proposal_digest,proposal_disposition,diff_json
      FROM maintenance_job_v2;
      INSERT INTO maintenance_outbox(outbox_id,job_run_id,available_at,claimed_at,delivered_at)
        SELECT outbox_id,job_run_id,available_at,claimed_at,delivered_at FROM maintenance_outbox_v2;
      INSERT INTO maintenance_pending_proposal(
        proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,
        proposal_json,context_json,diff_json,status,revision,created_at,updated_at,
        decided_at,decision_reason,receipt_json,rollback_anchor_json
      )
      SELECT
        proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,
        proposal_json,context_json,diff_json,status,revision,created_at,updated_at,
        decided_at,decision_reason,receipt_json,rollback_anchor_json
      FROM maintenance_pending_proposal_v2;
      DROP TABLE maintenance_pending_proposal_v2;
      DROP TABLE maintenance_outbox_v2;
      DROP TABLE maintenance_job_v2;
      PRAGMA user_version = 3;
    `);
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) throw new Error('maintenance v3 foreign key check failed');
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve */ }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON;');
  }
}

function migrateMaintenanceJobV4(db: DatabaseSync): void {
  // v4 extends the durable approval queue to the two memory domains. Their
  // business writes remain impossible until an exact-session approval invokes
  // the typed committer; this migration only widens the proposal CHECK.
  db.exec('PRAGMA foreign_keys=OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(`
      ALTER TABLE maintenance_pending_proposal RENAME TO maintenance_pending_proposal_v3;
      DROP INDEX IF EXISTS maintenance_pending_by_session;
      ${proposalTableSql()}
      INSERT INTO maintenance_pending_proposal(
        proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,
        proposal_json,context_json,diff_json,status,revision,created_at,updated_at,
        decided_at,decision_reason,receipt_json,rollback_anchor_json
      )
      SELECT
        proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,
        proposal_json,context_json,diff_json,status,revision,created_at,updated_at,
        decided_at,decision_reason,receipt_json,rollback_anchor_json
      FROM maintenance_pending_proposal_v3;
      DROP TABLE maintenance_pending_proposal_v3;
      PRAGMA user_version = 4;
    `);
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) throw new Error('maintenance v4 foreign key check failed');
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve */ }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON;');
  }
}

function inspectMaintenanceSkillSchemas(db: DatabaseSync, inspectMemoryOutbox = false): void {
  // Only migration validates this optional outbox at startup. On current-schema
  // reopen its original recovery scheduler owns degraded-schema isolation, so
  // optional evidence cannot prevent unrelated legacy maintenance from running.
  if (inspectMemoryOutbox && db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE)) {
    inspectMaintenanceMemorySkillOutboxSchema(db);
  }
  if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE)) {
    inspectMaintenanceMemoryDirectProposalSchema(db);
  }
  if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE)) {
    inspectMaintenanceSummarySkillSourceSchema(db);
  }
  if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_ARC_SKILL_SOURCE_TABLE)) {
    inspectMaintenanceArcSkillSourceSchema(db);
  }
  if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_NPC_SKILL_SOURCE_TABLE)) {
    inspectMaintenanceNpcSkillSourceSchema(db);
  }
}

function inspectMaintenanceExecutorSchema(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(maintenance_job)').all() as SqlRow[];
  const route = columns.find((column) => column.name === 'executor_route');
  if (!route || columns.at(-1) !== route || route.type !== 'TEXT' || route.notnull !== 1
    || route.dflt_value !== "'legacy'" || route.pk !== 0
    || db.prepare("SELECT 1 FROM maintenance_job WHERE executor_route IS NULL OR executor_route NOT IN ('legacy','agent-loop') LIMIT 1").get()) {
    throw new Error('maintenance executor schema invalid');
  }
}

function normalizeMaintenanceOwnedSql(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/\s+/gu, ' ').trim().replace(/;$/u, '')
    : '';
}

export function inspectMaintenanceProductionRouteReceiptSchema(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
    .get(MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE) as SqlRow | undefined;
  const columns = db.prepare(
    `PRAGMA table_info(${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE})`,
  ).all() as SqlRow[];
  const foreignKeys = db.prepare(
    `PRAGMA foreign_key_list(${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE})`,
  ).all() as SqlRow[];
  const index = db.prepare(
    'SELECT sql FROM sqlite_master WHERE type=\'index\' AND name=\'maintenance_production_route_receipt_claimed\'',
  ).get() as SqlRow | undefined;
  const indexColumns = db.prepare(
    'PRAGMA index_info(maintenance_production_route_receipt_claimed)',
  ).all() as SqlRow[];
  const updateGuard = db.prepare(
    'SELECT sql FROM sqlite_master WHERE type=\'trigger\' AND name=\'maintenance_production_route_receipt_update_immutable\'',
  ).get() as SqlRow | undefined;
  const deleteGuard = db.prepare(
    'SELECT sql FROM sqlite_master WHERE type=\'trigger\' AND name=\'maintenance_production_route_receipt_delete_immutable\'',
  ).get() as SqlRow | undefined;
  const attached = db.prepare(`SELECT type,name FROM sqlite_master
    WHERE tbl_name=? AND name NOT LIKE 'sqlite_%' ORDER BY type,name`)
    .all(MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE);
  const expectedAttached = [
    { type: 'index', name: 'maintenance_production_route_receipt_claimed' },
    { type: 'table', name: MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE },
    { type: 'trigger', name: 'maintenance_production_route_receipt_delete_immutable' },
    { type: 'trigger', name: 'maintenance_production_route_receipt_update_immutable' },
  ];
  if (JSON.stringify(columns.map(column => column.name))
      !== JSON.stringify(['run_id', 'claimed_at', 'receipt_digest', 'receipt_json'])
    || columns.some((column, position) => column.type !== 'TEXT'
      || column.notnull !== 1 || column.pk !== (position === 0 ? 1 : 0)
      || column.dflt_value !== null)
    || normalizeMaintenanceOwnedSql(table?.sql)
      !== normalizeMaintenanceOwnedSql(productionRouteReceiptTableDefinitionSql())
    || foreignKeys.length !== 1 || foreignKeys[0].table !== 'maintenance_job'
    || foreignKeys[0].from !== 'run_id' || foreignKeys[0].to !== 'run_id'
    || foreignKeys[0].on_delete !== 'CASCADE'
    || normalizeMaintenanceOwnedSql(index?.sql) !== normalizeMaintenanceOwnedSql(
      `CREATE INDEX maintenance_production_route_receipt_claimed
        ON ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE}(claimed_at DESC,run_id DESC)`,
    )
    || JSON.stringify(indexColumns.map(column => column.name))
      !== JSON.stringify(['claimed_at', 'run_id'])
    || normalizeMaintenanceOwnedSql(updateGuard?.sql)
      !== normalizeMaintenanceOwnedSql(productionRouteReceiptUpdateGuardSql())
    || normalizeMaintenanceOwnedSql(deleteGuard?.sql)
      !== normalizeMaintenanceOwnedSql(productionRouteReceiptDeleteGuardSql())
    || JSON.stringify(attached) !== JSON.stringify(expectedAttached)) {
    throw new Error('maintenance production route receipt schema invalid');
  }
  if (db.prepare(`SELECT 1
    FROM ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE} r
    LEFT JOIN maintenance_job j ON j.run_id=r.run_id
    WHERE j.run_id IS NULL LIMIT 1`).get()) {
    throw new Error('maintenance production route receipt orphan invalid');
  }
  const rows = db.prepare(`SELECT
      r.receipt_json AS production_receipt_json,
      r.claimed_at AS production_receipt_claimed_at,
      r.receipt_digest AS production_receipt_digest,
      j.*
    FROM ${MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE} r
    JOIN maintenance_job j ON j.run_id=r.run_id
    ORDER BY r.run_id`).all() as SqlRow[];
  for (const row of rows) parseProductionRouteReceiptRow(row);
}

function migrateMaintenanceJobV5(db: DatabaseSync): void {
  // Append only: preserve all existing job, outbox, proposal and optional Skill rows/FKs.
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec("ALTER TABLE maintenance_job ADD COLUMN executor_route TEXT NOT NULL DEFAULT 'legacy' CHECK (executor_route IN ('legacy','agent-loop')); ");
    inspectMaintenanceExecutorSchema(db);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('maintenance v5 foreign key check failed');
    db.exec('PRAGMA user_version = 5; COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve original migration failure */ }
    throw error;
  }
}

function inspectMaintenanceProposalSchema(db: DatabaseSync, version: 5 | 6 | 7): void {
  const agentLoopPreparation = version >= 6;
  const columns = db.prepare('PRAGMA table_info(maintenance_pending_proposal)').all() as SqlRow[];
  const expectedNames = ['proposal_id', 'job_run_id', 'session_id', 'task_kind', 'source_revision', 'proposal_digest',
    'proposal_json', 'context_json', 'diff_json', 'status', 'revision', 'created_at', 'updated_at',
    'decided_at', 'decision_reason', 'receipt_json', 'rollback_anchor_json',
    ...(agentLoopPreparation ? ['agent_loop_preparation_json'] : []),
    ...(version === 7 ? ['agent_loop_publication_json'] : [])];
  const normalizeSql = (value: unknown) => {
    if (typeof value !== 'string') return '';
    if (agentLoopPreparation) return value.replace(/\s+/gu, ' ').trim().replace(/;$/u, '');
    // Frozen v5 databases may use compact punctuation or quote a renamed table.
    // Normalize SQL tokens, not enum/default string literals or their casing.
    const identifiers = [...expectedNames, 'maintenance_pending_proposal', 'maintenance_job', 'run_id'];
    const unquoted = value.replace(/"([A-Za-z_][A-Za-z0-9_]*)"/gu,
      (quoted, identifier: string) => identifiers.includes(identifier.toLowerCase()) ? identifier : quoted);
    return (unquoted.match(/'(?:''|[^'])*'|[^']+/gu) ?? []).map(token => token.startsWith("'")
      ? token : token.replace(/\s+/gu, '').toLowerCase()).join('').replace(/;$/u, '');
  };
  const expectedSql = proposalTableSql(version).split('CREATE INDEX')[0].trim();
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='maintenance_pending_proposal'").get() as SqlRow | undefined;
  const keys = db.prepare('PRAGMA foreign_key_list(maintenance_pending_proposal)').all() as SqlRow[];
  const index = db.prepare('PRAGMA index_info(maintenance_pending_by_session)').all() as SqlRow[];
  const trigger = db.prepare('SELECT sql FROM sqlite_master WHERE type=\'trigger\' AND name=?')
    .get(version === 7 ? 'maintenance_agent_loop_publication_immutable' : 'maintenance_agent_loop_prepared_immutable') as SqlRow | undefined;
  if (JSON.stringify(columns.map(column => column.name)) !== JSON.stringify(expectedNames)
    || columns.some((column, position) => column.type !== (column.name === 'revision' ? 'INTEGER' : 'TEXT')
      || column.pk !== (position === 0 ? 1 : 0)
      || column.notnull !== (position >= 1 && position <= 12 ? 1 : 0)
      || column.dflt_value !== (column.name === 'revision' ? '1' : null))
    || normalizeSql(table?.sql) !== normalizeSql(expectedSql)
    || keys.length !== 1 || keys[0].table !== 'maintenance_job' || keys[0].from !== 'job_run_id'
    || keys[0].to !== 'run_id' || keys[0].on_delete !== 'CASCADE'
    || JSON.stringify(index.map(row => row.name)) !== JSON.stringify(['session_id', 'status', 'created_at'])
    || agentLoopPreparation && normalizeSql(trigger?.sql) !== normalizeSql(version === 7
      ? agentLoopPublicationGuardSql() : agentLoopPreparedGuardSql())) {
    throw new Error('maintenance proposal schema invalid');
  }
}

function migrateMaintenanceJobV6(db: DatabaseSync): void {
  // Rebuild only the original approval queue. Optional Skill tables still reference
  // the unchanged original maintenance_job, never this renamed queue.
  inspectMaintenanceProposalSchema(db, 5);
  inspectMaintenanceExecutorSchema(db);
  inspectMaintenanceSkillSchemas(db, true);
  // Pin actual optional schema/rows as well as validating their original pure
  // inspectors. The outbox constructor's no-transaction contract stays intact.
  const skillSnapshot = () => JSON.stringify([MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE,
    MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE, MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE,
    MAINTENANCE_ARC_SKILL_SOURCE_TABLE, MAINTENANCE_NPC_SKILL_SOURCE_TABLE].map(table => {
    const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name=? ORDER BY type,name').all(table);
    return { table, schema, columns: db.prepare(`PRAGMA table_info(${table})`).all(),
      keys: db.prepare(`PRAGMA foreign_key_list(${table})`).all(),
      rows: schema.some(row => row.type === 'table') ? db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all() : [] };
  }));
  const originalSkills = skillSnapshot();
  const legacyColumns = 'proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,proposal_json,context_json,diff_json,status,revision,created_at,updated_at,decided_at,decision_reason,receipt_json,rollback_anchor_json';
  db.exec('PRAGMA foreign_keys=OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    if (skillSnapshot() !== originalSkills) throw new Error('maintenance v6 skill preservation failed');
    db.exec(`ALTER TABLE maintenance_pending_proposal RENAME TO maintenance_pending_proposal_v5;
      DROP INDEX maintenance_pending_by_session;
      ${proposalTableSql(6)}
      INSERT INTO maintenance_pending_proposal(${legacyColumns})
        SELECT ${legacyColumns} FROM maintenance_pending_proposal_v5;`);
    if (db.prepare(`SELECT ${legacyColumns} FROM maintenance_pending_proposal_v5
        EXCEPT SELECT ${legacyColumns} FROM maintenance_pending_proposal`).get()
      || db.prepare(`SELECT ${legacyColumns} FROM maintenance_pending_proposal
        EXCEPT SELECT ${legacyColumns} FROM maintenance_pending_proposal_v5`).get()
      || db.prepare('SELECT 1 FROM maintenance_pending_proposal WHERE agent_loop_preparation_json IS NOT NULL').get()) {
      throw new Error('maintenance v6 proposal preservation failed');
    }
    db.exec('DROP TABLE maintenance_pending_proposal_v5;');
    db.exec(agentLoopPreparedGuardSql());
    inspectMaintenanceProposalSchema(db, 6);
    inspectMaintenanceExecutorSchema(db);
    inspectMaintenanceSkillSchemas(db, true);
    if (skillSnapshot() !== originalSkills) throw new Error('maintenance v6 skill preservation failed');
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('maintenance v6 foreign key check failed');
    db.exec('PRAGMA user_version=6; COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve the original migration failure */ }
    throw error;
  } finally { db.exec('PRAGMA foreign_keys=ON;'); }
}

function migrateMaintenanceJobV7(db: DatabaseSync): void {
  // Authentic v6 remains a separate frozen schema. Only the original pending
  // queue is rebuilt; all origin/body JSON bytes and every other table survive.
  inspectMaintenanceProposalSchema(db, 6);
  inspectMaintenanceExecutorSchema(db);
  inspectMaintenanceSkillSchemas(db, true);
  // A rebuild must not silently erase an operator/custom attached constraint.
  // Historical v6 owns exactly this index and its original immutable trigger.
  const attached = () => JSON.stringify(db.prepare(`SELECT type,name FROM sqlite_master
    WHERE tbl_name='maintenance_pending_proposal' AND type<>'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY type,name`).all());
  const expectedAttached = JSON.stringify([
    { type: 'index', name: 'maintenance_pending_by_session' },
    { type: 'trigger', name: 'maintenance_agent_loop_prepared_immutable' },
  ]);
  if (attached() !== expectedAttached) throw new Error('maintenance v7 attached proposal schema unsupported');
  const quote = (value: string) => `"${value.replace(/"/gu, '""')}"`;
  const unchanged = () => {
    const schema = db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' AND tbl_name<>'maintenance_pending_proposal' ORDER BY type,name`).all();
    const tables = schema.filter(row => row.type === 'table').map(row => String(row.name));
    return JSON.stringify({ schema, tables: tables.map(table => ({ table,
      columns: db.prepare(`PRAGMA table_info(${quote(table)})`).all(),
      keys: db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all(),
      rows: db.prepare(`SELECT rowid,* FROM ${quote(table)} ORDER BY rowid`).all() })) });
  };
  const original = unchanged();
  const columns = 'rowid,proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,proposal_json,context_json,diff_json,status,revision,created_at,updated_at,decided_at,decision_reason,receipt_json,rollback_anchor_json,agent_loop_preparation_json';
  db.exec('PRAGMA foreign_keys=OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    inspectMaintenanceProposalSchema(db, 6);
    if (attached() !== expectedAttached) throw new Error('maintenance v7 attached proposal schema unsupported');
    if (unchanged() !== original) throw new Error('maintenance v7 unrelated preservation failed');
    db.exec(`ALTER TABLE maintenance_pending_proposal RENAME TO maintenance_pending_proposal_v6;
      DROP INDEX maintenance_pending_by_session;
      ${proposalTableSql(7)}
      INSERT INTO maintenance_pending_proposal(${columns})
        SELECT ${columns} FROM maintenance_pending_proposal_v6;`);
    if (db.prepare(`SELECT ${columns} FROM maintenance_pending_proposal_v6
        EXCEPT SELECT ${columns} FROM maintenance_pending_proposal`).get()
      || db.prepare(`SELECT ${columns} FROM maintenance_pending_proposal
        EXCEPT SELECT ${columns} FROM maintenance_pending_proposal_v6`).get()
      || db.prepare('SELECT 1 FROM maintenance_pending_proposal WHERE agent_loop_publication_json IS NOT NULL').get()) {
      throw new Error('maintenance v7 proposal preservation failed');
    }
    db.exec('DROP TABLE maintenance_pending_proposal_v6;');
    // A late trigger/index/schema failure still rolls back the whole v6 rebuild.
    db.exec(agentLoopPublicationGuardSql());
    inspectMaintenanceProposalSchema(db, 7);
    inspectMaintenanceExecutorSchema(db);
    inspectMaintenanceSkillSchemas(db, true);
    if (unchanged() !== original) throw new Error('maintenance v7 unrelated preservation failed');
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('maintenance v7 foreign key check failed');
    db.exec('PRAGMA user_version=7; COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve the original migration failure */ }
    throw error;
  } finally { db.exec('PRAGMA foreign_keys=ON;'); }
}

function migrateMaintenanceJobV8(db: DatabaseSync): void {
  // v8 is append-only. Historical jobs receive no synthetic receipt: only a
  // production-v2 claim can insert one inside its winning claim transaction.
  inspectMaintenanceExecutorSchema(db);
  inspectMaintenanceProposalSchema(db, 7);
  inspectMaintenanceSkillSchemas(db, true);
  const reservedNames = [
    MAINTENANCE_PRODUCTION_ROUTE_RECEIPT_TABLE,
    'maintenance_production_route_receipt_claimed',
    'maintenance_production_route_receipt_delete_immutable',
    'maintenance_production_route_receipt_update_immutable',
  ];
  if (db.prepare(`SELECT 1 FROM sqlite_master
    WHERE name IN (${reservedNames.map(() => '?').join(',')}) LIMIT 1`).get(...reservedNames)) {
    throw new Error('maintenance v8 production route receipt schema collision');
  }
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(productionRouteReceiptTableSql());
    inspectMaintenanceProductionRouteReceiptSchema(db);
    inspectMaintenanceExecutorSchema(db);
    inspectMaintenanceProposalSchema(db, 7);
    inspectMaintenanceSkillSchemas(db, true);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('maintenance v8 foreign key check failed');
    }
    db.exec('PRAGMA user_version=8; COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve the original migration failure */ }
    throw error;
  }
}

function initializeSchema(db: DatabaseSync): void {
  let version = readPragma(db, 'user_version');
  const applicationId = readPragma(db, 'application_id');
  if (version > MAINTENANCE_JOB_SCHEMA_VERSION) throw new Error('maintenance database too new');
  if (version < 4 && db.prepare(
    'SELECT 1 FROM sqlite_master WHERE name IN (?,?,?,?,?)',
  ).get(MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE, MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE,
    MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE, MAINTENANCE_ARC_SKILL_SOURCE_TABLE, MAINTENANCE_NPC_SKILL_SOURCE_TABLE)) {
    throw new Error('maintenance legacy skill schema invalid');
  }
  if (version !== 0) {
    if (applicationId !== MAINTENANCE_JOB_APPLICATION_ID) {
      throw new Error('maintenance database metadata mismatch');
    }
    if (version === 1) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(proposalTableSql());
        db.exec('PRAGMA user_version = 2;');
        db.exec('COMMIT;');
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* preserve */ }
        throw error;
      }
      version = 2;
    }
    if (version === 2) {
      migrateMaintenanceJobV3(db);
      version = 3;
    }
    if (version === 3) { migrateMaintenanceJobV4(db); version = 4; }
    if (version === 4) { inspectMaintenanceSkillSchemas(db, true); migrateMaintenanceJobV5(db); version = 5; }
    if (version === 5) { migrateMaintenanceJobV6(db); version = 6; }
    if (version === 6) { migrateMaintenanceJobV7(db); version = 7; }
    if (version === 7) { migrateMaintenanceJobV8(db); version = 8; }
    if (version !== MAINTENANCE_JOB_SCHEMA_VERSION) throw new Error('maintenance database metadata mismatch');
    inspectMaintenanceExecutorSchema(db);
    inspectMaintenanceProposalSchema(db, 7);
    inspectMaintenanceProductionRouteReceiptSchema(db);
    inspectMaintenanceSkillSchemas(db);
    return;
  }
  if (applicationId !== 0) throw new Error('maintenance database application id mismatch');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`
      PRAGMA application_id = ${MAINTENANCE_JOB_APPLICATION_ID};
      CREATE TABLE maintenance_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        global_enabled INTEGER NOT NULL CHECK (global_enabled IN (0,1)),
        default_mode TEXT NOT NULL CHECK (default_mode IN ('shadow','apply')),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE maintenance_session_settings (
        session_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
        updated_at TEXT NOT NULL
      );
      ${jobTableSql()}
      ${outboxTableSql()}
      ${proposalTableSql(7)}
      ${agentLoopPublicationGuardSql()}
      ${productionRouteReceiptTableSql()}
      PRAGMA user_version = ${MAINTENANCE_JOB_SCHEMA_VERSION};
    `);
    inspectMaintenanceExecutorSchema(db);
    inspectMaintenanceProposalSchema(db, 7);
    inspectMaintenanceProductionRouteReceiptSchema(db);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('maintenance schema foreign key check failed');
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* preserve */ }
    throw error;
  }
}

function parseProposalRow(row: SqlRow): MaintenancePendingProposalRecord {
  const taskKind = String(row.task_kind);
  if (taskKind !== 'memory_consolidation' && taskKind !== 'branch_index'
    && taskKind !== 'rolling_summary' && taskKind !== 'npc_state') {
    throw new Error('maintenance proposal task kind corrupt');
  }
  const status = String(row.status);
  if (!['pending', 'applied', 'rejected', 'stale', 'rolled_back'].includes(status)) {
    throw new Error('maintenance proposal status corrupt');
  }
  const proposal = requireJsonObject(
    JSON.parse(String(row.proposal_json)), 'proposal_json', MAX_PROPOSAL_BYTES,
  ) as unknown as MaintenanceProposal;
  if (proposal.taskKind !== row.task_kind || typeof proposal.payload !== 'object' || proposal.payload === null) {
    throw new Error('maintenance proposal payload corrupt');
  }
  const context = requireJsonObject(
    JSON.parse(String(row.context_json)), 'context_json', MAX_CONTEXT_BYTES,
  ) as unknown as MaintenanceStrictProposalContext;
  const diff = requireJsonObject(JSON.parse(String(row.diff_json)), 'diff_json', MAX_DIFF_BYTES);
  const receipt = row.receipt_json == null ? undefined
    : requireJsonObject(JSON.parse(String(row.receipt_json)), 'receipt_json', MAX_RECEIPT_BYTES);
  const rollbackAnchor = row.rollback_anchor_json == null ? undefined
    : requireJsonObject(JSON.parse(String(row.rollback_anchor_json)), 'rollback_anchor_json', MAX_RECEIPT_BYTES);
  return Object.freeze({
    proposalId: requireOpaque(row.proposal_id, 'proposal_id'),
    jobRunId: requireOpaque(row.job_run_id, 'job_run_id'),
    sessionId: requireOpaque(row.session_id, 'session_id'),
    taskKind,
    sourceRevision: requireOpaque(row.source_revision, 'source_revision'),
    proposalDigest: requireOpaque(row.proposal_digest, 'proposal_digest'),
    proposal: structuredClone(proposal),
    context: structuredClone(context),
    diff: Object.freeze(diff),
    status: status as MaintenanceProposalStatus,
    revision: Number(row.revision),
    createdAt: canonicalTimestamp(String(row.created_at)),
    updatedAt: canonicalTimestamp(String(row.updated_at)),
    ...(row.decided_at == null ? {} : { decidedAt: canonicalTimestamp(String(row.decided_at)) }),
    ...(row.decision_reason == null ? {} : {
      decisionReason: requireOpaque(row.decision_reason, 'decision_reason', 120),
    }),
    ...(receipt ? { receipt: Object.freeze(receipt) } : {}),
    ...(rollbackAnchor ? { rollbackAnchor: Object.freeze(rollbackAnchor) } : {}),
  });
}

function proposalSummary(row: MaintenancePendingProposalRecord): MaintenancePendingProposalSummary {
  const { proposal: _proposal, context: _context, receipt: _receipt, rollbackAnchor: _anchor, ...summary } = row;
  return Object.freeze(summary);
}

function parseBudget(value: unknown): BudgetSnapshot | undefined {
  if (value == null) return undefined;
  const parsed = JSON.parse(String(value)) as BudgetSnapshot;
  const keys: Array<keyof BudgetSnapshot> = [
    'stepsUsed', 'modelCallsUsed', 'toolCallsUsed', 'writesUsed', 'tokensUsed',
    'wallMsUsed', 'inputTokens', 'outputTokens', 'costMicrousd',
  ];
  if (keys.some((key) => !Number.isSafeInteger(parsed[key]) || parsed[key] < 0)) {
    throw new Error('maintenance budget row invalid');
  }
  return parsed;
}

function parseJob(row: SqlRow): PublicMaintenanceJob {
  if (!isMaintenanceTaskKind(row.task_kind) || !isMaintenanceTrigger(row.trigger_kind)
    || !isMaintenanceMode(row.mode)) throw new Error('maintenance enum row invalid');
  const status = row.status as MaintenanceStatus;
  if (!['queued', 'running', 'succeeded', 'failed', 'cancelled', 'stale'].includes(status)) {
    throw new Error('maintenance status row invalid');
  }
  const budget = parseBudget(row.budget_json);
  const diff = row.diff_json == null ? undefined
    : requireJsonObject(JSON.parse(String(row.diff_json)), 'diff_json', MAX_DIFF_BYTES);
  const job: PublicMaintenanceJob = {
    runId: requireOpaque(row.run_id, 'run_id'),
    sessionId: requireOpaque(row.session_id, 'session_id'),
    taskKind: row.task_kind,
    sourceRevision: requireOpaque(row.source_revision, 'source_revision'),
    policyVersion: requireOpaque(row.policy_version, 'policy_version'),
    ...(row.parent_run_id == null ? {} : { parentRunId: requireOpaque(row.parent_run_id, 'parent_run_id') }),
    trigger: row.trigger_kind,
    mode: row.mode,
    status,
    attempt: Number(row.attempt),
    createdAt: canonicalTimestamp(String(row.created_at)),
    updatedAt: canonicalTimestamp(String(row.updated_at)),
    ...(row.started_at == null ? {} : { startedAt: canonicalTimestamp(String(row.started_at)) }),
    ...(row.finished_at == null ? {} : { finishedAt: canonicalTimestamp(String(row.finished_at)) }),
    ...(row.error_code == null ? {} : { errorCode: requireOpaque(row.error_code, 'error_code', 80) }),
    ...(budget ? { budget } : {}),
    ...(row.proposal_digest == null || row.proposal_disposition == null || diff === undefined ? {} : {
      proposal: {
        digest: requireOpaque(row.proposal_digest, 'proposal_digest'),
        disposition: row.proposal_disposition as 'shadow' | 'committed' | 'stale',
        diff,
      },
    }),
  };
  // Only this exact durable AL/apply namespace is private. Legacy/shadow diffs
  // retain their original public representation; no receipt IDs leak via get/list.
  if (row.executor_route === 'agent-loop' && row.mode === 'apply' && row.status === 'succeeded'
    && diff && Object.hasOwn(diff, 'agentLoopSummaryApplyCompletion')) {
    return { ...job, proposal: { ...job.proposal!, diff: {} } };
  }
  return job;
}

export class MaintenanceJobManager {
  readonly #db: DatabaseSync;
  readonly #now: () => string;
  readonly #randomId: () => string;
  readonly #onSkillProvenanceFailure: () => void;
  readonly #directPreparations = new WeakMap<object, Readonly<{
    runId: string; owner: string; attempt: number; preparationDigest: string;
  }>>();
  readonly #summaryPreparations = new WeakMap<object, Readonly<{
    runId: string; owner: string; attempt: number; recordDigest: string;
  }>>();
  #closed = false;

  constructor(options: MaintenanceJobManagerOptions) {
    const dataDir = resolve(options.dataDir);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const stats = lstatSync(dataDir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('maintenance dataDir must be a directory');
    const path = join(dataDir, MAINTENANCE_JOB_DB_FILE);
    if (existsSync(path)) {
      const file = lstatSync(path);
      if (!file.isFile() || file.isSymbolicLink()) throw new Error('maintenance database must be a regular file');
    }
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS};`);
      initializeSchema(this.#db);
      this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      try { chmodSync(path, 0o600); } catch { /* Windows ACL handled by dataDir policy. */ }
    } catch (error) {
      this.#db.close();
      throw error;
    }
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#randomId = options.randomId ?? randomUUID;
    this.#onSkillProvenanceFailure = options.onSkillProvenanceFailure ?? (() => {});
    const now = canonicalTimestamp(this.#now());
    this.#db.prepare(`
      INSERT OR IGNORE INTO maintenance_settings(singleton, global_enabled, default_mode, updated_at)
      VALUES(1, 0, 'shadow', ?)
    `).run(now);
    MAINTENANCE_JOB_MANAGER_INSTANCES.add(this);
    OPEN_MAINTENANCE_JOB_MANAGER_INSTANCES.add(this);
  }

  settings(sessionIdValue: string): MaintenanceSettings {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    const global = this.#db.prepare('SELECT * FROM maintenance_settings WHERE singleton=1').get() as SqlRow;
    const local = this.#db.prepare('SELECT enabled FROM maintenance_session_settings WHERE session_id=?')
      .get(sessionId) as SqlRow | undefined;
    const globalEnabled = global.global_enabled === 1;
    const sessionEnabled = local?.enabled !== 0;
    const defaultMode = String(global.default_mode);
    if (!isMaintenanceMode(defaultMode)) throw new Error('maintenance settings corrupt');
    return { globalEnabled, defaultMode, sessionEnabled, effectiveEnabled: globalEnabled && sessionEnabled };
  }

  setGlobalEnabled(enabled: boolean): void {
    this.#assertOpen();
    this.#db.prepare('UPDATE maintenance_settings SET global_enabled=?, updated_at=? WHERE singleton=1')
      .run(enabled ? 1 : 0, canonicalTimestamp(this.#now()));
  }

  globalEnabled(): boolean {
    this.#assertOpen();
    const row = this.#db.prepare(
      'SELECT global_enabled FROM maintenance_settings WHERE singleton=1',
    ).get() as SqlRow;
    return row.global_enabled === 1;
  }

  setDefaultMode(mode: MaintenanceMode): void {
    this.#assertOpen();
    if (!isMaintenanceMode(mode)) throw new Error('mode invalid');
    this.#db.prepare('UPDATE maintenance_settings SET default_mode=?, updated_at=? WHERE singleton=1')
      .run(mode, canonicalTimestamp(this.#now()));
  }

  setSessionEnabled(sessionIdValue: string, enabled: boolean): void {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    this.#db.prepare(`
      INSERT INTO maintenance_session_settings(session_id, enabled, updated_at) VALUES(?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
    `).run(sessionId, enabled ? 1 : 0, canonicalTimestamp(this.#now()));
  }

  enqueue(input: EnqueueMaintenanceInput): { job: PublicMaintenanceJob; replayed: boolean } {
    this.#assertOpen();
    const sessionId = requireOpaque(input.sessionId, 'sessionId');
    if (!isMaintenanceTaskKind(input.taskKind)) throw new Error('taskKind invalid');
    if (!isMaintenanceTrigger(input.trigger)) throw new Error('trigger invalid');
    const sourceRevision = requireOpaque(input.sourceRevision, 'sourceRevision');
    const policyVersion = requireOpaque(input.policyVersion ?? MAINTENANCE_POLICY_VERSION, 'policyVersion');
    const parentRunId = input.parentRunId === undefined ? undefined : requireOpaque(input.parentRunId, 'parentRunId');
    const settings = this.settings(sessionId);
    if (!settings.effectiveEnabled) throw new MaintenanceDisabledError('maintenance disabled');
    const mode = input.mode ?? settings.defaultMode;
    if (!isMaintenanceMode(mode)) throw new Error('mode invalid');
    const now = canonicalTimestamp(this.#now());
    const uuid = this.#randomId().replaceAll('-', '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(uuid)) throw new Error('maintenance random source must return UUID');
    const runId = `mjob_${uuid}`;
    const outboxId = `mout_${uuid}`;
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = this.#db.prepare(`
        SELECT * FROM maintenance_job
        WHERE session_id=? AND task_kind=? AND source_revision=? AND policy_version=?
      `).get(sessionId, input.taskKind, sourceRevision, policyVersion) as SqlRow | undefined;
      if (existing) {
        this.#db.exec('COMMIT;');
        return { job: parseJob(existing), replayed: true };
      }
      this.#db.prepare(`
        INSERT INTO maintenance_job(
          run_id,session_id,task_kind,source_revision,policy_version,parent_run_id,
          trigger_kind,mode,status,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)
      `).run(runId, sessionId, input.taskKind, sourceRevision, policyVersion,
        parentRunId ?? null, input.trigger, mode, now, now);
      this.#db.prepare(`
        INSERT INTO maintenance_outbox(outbox_id,job_run_id,available_at) VALUES(?,?,?)
      `).run(outboxId, runId, now);
      const created = this.#getRow(runId);
      if (!created) throw new Error('maintenance job readback failed');
      this.#db.exec('COMMIT;');
      return { job: parseJob(created), replayed: false };
    } catch (error) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ }
      throw error;
    }
  }

  claimNext(
    ownerValue: string,
    leaseMs = 30_000,
    canClaim: (sessionId: string, taskKind: MaintenanceTaskKind) => boolean = () => true,
  ): MaintenanceExecutionRecord | null {
    this.#assertOpen();
    const owner = requireOpaque(ownerValue, 'owner');
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) throw new Error('leaseMs invalid');
    if (arguments.length > 3) throw new Error('maintenance executor route invalid');
    return this.#claimAvailable(owner, leaseMs, canClaim);
  }
  #commitClaim(
    row: SqlRow,
    owner: string,
    leaseMs: number,
  ): MaintenanceExecutionRecord {
    // No awaited readback or public DTO may choose a route after this claim.
    const claimedAt = canonicalTimestamp(this.#now());
    const expires = new Date(Date.parse(claimedAt) + leaseMs).toISOString();
    const result = this.#db.prepare(`
      UPDATE maintenance_job SET status='running', attempt=attempt+1, started_at=COALESCE(started_at,?),
        updated_at=?, lease_owner_instance_id=?, lease_expires_at=?, executor_route=?
      WHERE run_id=? AND status='queued' AND executor_route='legacy' AND cancel_requested_at IS NULL
    `).run(claimedAt, claimedAt, owner, expires, 'legacy', String(row.run_id));
    if (result.changes !== 1) throw new Error('maintenance claim conflict');
    const outbox = this.#db.prepare(
      'UPDATE maintenance_outbox SET claimed_at=? WHERE job_run_id=?',
    ).run(claimedAt, String(row.run_id));
    if (outbox.changes !== 1) throw new Error('maintenance claim outbox conflict');
    const claimed = this.#getRow(String(row.run_id));
    if (!claimed) throw new Error('maintenance claimed job missing');
    const execution: MaintenanceExecutionRecord = {
      job: parseJob(claimed),
      executorRoute: executorRoute(claimed.executor_route),
      leaseOwnerInstanceId: owner,
      leaseExpiresAt: expires,
      ...(claimed.cancel_requested_at == null ? {} : {
        cancelRequestedAt: canonicalTimestamp(String(claimed.cancel_requested_at)),
      }),
    };
    this.#db.exec('COMMIT;');
    return execution;
  }

  #claimAvailable(owner: string, leaseMs: number, canClaim: (sessionId: string, taskKind: MaintenanceTaskKind) => boolean): MaintenanceExecutionRecord | null {
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const now = canonicalTimestamp(this.#now());
      const candidatePage = this.#db.prepare(`
        SELECT j.* FROM maintenance_job j
        JOIN maintenance_outbox o ON o.job_run_id=j.run_id
        WHERE j.status='queued' AND j.executor_route='legacy' AND j.cancel_requested_at IS NULL
          AND o.delivered_at IS NULL AND o.available_at<=?
          AND NOT EXISTS (
            SELECT 1 FROM maintenance_job active
            WHERE active.session_id=j.session_id AND active.status='running'
          )
          AND (? IS NULL OR j.created_at>? OR (j.created_at=? AND j.run_id>?))
        ORDER BY j.created_at,j.run_id LIMIT 100
      `);
      let cursorCreatedAt: string | null = null;
      let cursorRunId: string | null = null;
      let row: SqlRow | undefined;
      for (;;) {
        const candidates = candidatePage.all(
          now,
          cursorCreatedAt,
          cursorCreatedAt,
          cursorCreatedAt,
          cursorRunId,
        ) as SqlRow[];
        for (const candidate of candidates) {
          try {
            if (!isMaintenanceTaskKind(candidate.task_kind)) continue;
            const allowed: unknown = canClaim(requireOpaque(candidate.session_id, 'session_id'), candidate.task_kind);
            if (nodeTypes.isPromise(allowed)) {
              observeRejectedRoutePromise(allowed);
              continue;
            }
            if (allowed !== true) continue;
            parseJob(candidate);
            row = candidate;
            break;
          } catch { /* Invalid candidates grant no claim. */
          }
        }
        if (row || candidates.length < 100) break;
        const last = candidates[candidates.length - 1]!;
        cursorCreatedAt = canonicalTimestamp(String(last.created_at));
        cursorRunId = requireOpaque(last.run_id, 'run_id');
      }
      if (!row) { this.#db.exec('COMMIT;'); return null; }
      return this.#commitClaim(row, owner, leaseMs);
    } catch (error) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ }
      throw error;
    }
  }

  renewLease(runIdValue: string, ownerValue: string, leaseMs = 30_000,
    expectedExecutorRoute: MaintenanceExecutorRoute = 'legacy'): void {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    const owner = requireOpaque(ownerValue, 'owner');
    const route = executorRoute(expectedExecutorRoute);
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) throw new Error('leaseMs invalid');
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const now = canonicalTimestamp(this.#now());
      const expires = new Date(Date.parse(now) + leaseMs).toISOString();
      const result = this.#db.prepare(`
      UPDATE maintenance_job SET updated_at=?, lease_expires_at=?
      WHERE run_id=? AND status='running' AND lease_owner_instance_id=?
        AND lease_expires_at>? AND cancel_requested_at IS NULL AND executor_route=?
      `).run(now, expires, runId, owner, now, route);
      if (result.changes !== 1) throw new Error('maintenance lease lost');
      this.#db.exec('COMMIT;');
    } catch (error) { try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ } throw error; }
  }

  complete(input: {
    runId: string;
    owner: string;
    expectedExecutorRoute?: MaintenanceExecutorRoute;
    status: Extract<MaintenanceStatus, 'succeeded' | 'failed' | 'cancelled' | 'stale'>;
    errorCode?: string;
    budget?: BudgetSnapshot;
    proposal?: MaintenanceProposal;
    proposalContext?: MaintenanceStrictProposalContext;
    skillProposalProof?: MaintenanceMemorySkillProposalProof;
    summarySkillProof?: MaintenanceSummarySkillProposalProof;
    /** Omit only for the disabled legacy path; an explicitly absent proof is a hard failure. */
    arcSkillProof?: MaintenanceArcSkillProposalProof;
    /** Required live result, including the native no-applicable-evidence terminal. */
    npcSkillProof?: MaintenanceNpcSkillResultProof;
    npcNoop?: NpcMaintenanceNoopTerminal;
    disposition?: 'shadow' | 'committed' | 'stale';
    diff?: Record<string, unknown>;
  }): PublicMaintenanceJob {
    this.#assertOpen();
    const runId = requireOpaque(input.runId, 'runId');
    const owner = requireOpaque(input.owner, 'owner');
    const route = executorRoute(input.expectedExecutorRoute === undefined ? 'legacy' : input.expectedExecutorRoute);
    const arcSkillRequired = Object.hasOwn(input, 'arcSkillProof');
    const npcSkillRequired = Object.hasOwn(input, 'npcSkillProof');
    if (Object.hasOwn(input, 'npcNoop') && !npcSkillRequired) throw new Error('maintenance-npc-skill-provenance-invalid');
    // Route rejection precedes even optional proof/schema side effects. A public
    // job or matching owner string cannot borrow the other executor's lifecycle.
    const initialClaim = this.readExecution(runId);
    if (!initialClaim || initialClaim.executorRoute !== route || initialClaim.leaseOwnerInstanceId !== owner) {
      throw new Error('maintenance completion conflict');
    }
    if (route === 'agent-loop' && input.status === 'succeeded') {
      // Never grant successful completion to a historical claim owned by the retired executor.
      throw new Error('maintenance-agent-loop-completion-unbound');
    }
    if (route !== 'legacy' && (input.skillProposalProof !== undefined || input.summarySkillProof !== undefined
      || arcSkillRequired || npcSkillRequired)) {
      throw new Error('maintenance Skill proof executor route invalid');
    }
    if (input.status === 'failed' && !input.errorCode) throw new Error('failed requires errorCode');
    if (input.status !== 'failed' && input.errorCode) throw new Error('errorCode only valid for failed');
    const errorCode = input.errorCode === undefined ? null : requireOpaque(input.errorCode, 'errorCode', 80);
    const budgetJson = input.budget === undefined ? null : JSON.stringify(input.budget);
    let digest: string | null = null;
    let disposition: string | null = null;
    let diffJson: string | null = null;
    let proposalJson: string | null = null;
    let contextJson: string | null = null;
    if (input.proposal !== undefined) {
      const canonical = JSON.stringify(input.proposal);
      digest = createHash('sha256').update(canonical).digest('hex');
      disposition = input.disposition ?? 'shadow';
      diffJson = JSON.stringify(requireJsonObject(input.diff ?? {}, 'diff', MAX_DIFF_BYTES));
      proposalJson = JSON.stringify(requireJsonObject(input.proposal, 'proposal', MAX_PROPOSAL_BYTES));
      if (input.proposalContext !== undefined) {
        contextJson = JSON.stringify(requireJsonObject(input.proposalContext, 'proposalContext', MAX_CONTEXT_BYTES));
      }
    }
    const now = canonicalTimestamp(this.#now());
    if (npcSkillRequired && (input.status !== 'succeeded' || !isMaintenanceNpcSkillResultProof(input.npcSkillProof)
      || initialClaim.cancelRequestedAt !== undefined || initialClaim.leaseExpiresAt <= now
      || input.npcSkillProof.validatedAt > now
      || !this.#npcProofMatchesClaim(input.npcSkillProof, initialClaim.job, digest, input.proposalContext,
        input.proposal, input.npcNoop, input.disposition)
      || input.npcSkillProof.terminalKind === 'noop' && input.diff !== undefined)) {
      throw new Error('maintenance-npc-skill-provenance-invalid');
    }
    if (arcSkillRequired && (input.status !== 'succeeded' || disposition !== 'shadow'
      || input.proposal?.taskKind !== 'branch_index' || !isMaintenanceArcSkillProposalProof(input.arcSkillProof)
      || initialClaim.job.mode !== 'shadow' || initialClaim.job.taskKind !== 'branch_index'
      || initialClaim.cancelRequestedAt !== undefined || initialClaim.leaseExpiresAt <= now
      || input.arcSkillProof.validatedAt > now
      || !this.#arcProofMatchesClaim(input.arcSkillProof, initialClaim.job, digest, input.proposalContext))) {
      throw new Error('maintenance-arc-skill-provenance-invalid');
    }
    let skillOutbox: MaintenanceMemorySkillOutbox | null = null;
    let summarySource: MaintenanceSummarySkillSourceStore | null = null;
    if (input.summarySkillProof !== undefined) {
      try {
        const claim = this.readExecution(runId);
        if (input.status !== 'succeeded' || !claim || claim.job.taskKind !== 'rolling_summary'
          || claim.job.status !== 'running' || claim.leaseOwnerInstanceId !== owner
          || claim.cancelRequestedAt !== undefined || claim.leaseExpiresAt <= now
          || !isMaintenanceSummarySkillProposalProof(input.summarySkillProof)
          || !this.#summaryProofMatchesClaim(input.summarySkillProof, claim.job, digest, input.proposalContext)) {
          throw new Error('maintenance summary provenance claim invalid');
        }
        summarySource = new MaintenanceSummarySkillSourceStore(this.#db, (id) => this.#readSkillJob(id));
      } catch { this.#reportSkillProvenanceFailure(); }
    }
    if (input.skillProposalProof !== undefined) {
      try {
        const claim = this.readExecution(runId);
        if (input.status !== 'succeeded' || !claim || claim.job.taskKind !== 'memory_consolidation'
          || claim.job.status !== 'running' || claim.leaseOwnerInstanceId !== owner
          || claim.cancelRequestedAt !== undefined || claim.leaseExpiresAt <= now
          || !isMaintenanceMemorySkillProposalProof(input.skillProposalProof)
          || !this.#skillProofMatchesClaim(input.skillProposalProof, claim.job, digest)) {
          throw new Error('maintenance skill provenance claim invalid');
        }
        skillOutbox = new MaintenanceMemorySkillOutbox(this.#db, (id) => this.#readSkillJob(id));
      } catch { this.#reportSkillProvenanceFailure(); }
    }
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const routeClaim = this.readExecution(runId);
      if (!routeClaim || routeClaim.executorRoute !== route || routeClaim.leaseOwnerInstanceId !== owner) {
        throw new Error('maintenance completion conflict');
      }
      if (arcSkillRequired && (!isMaintenanceArcSkillProposalProof(input.arcSkillProof)
        || routeClaim.job.mode !== 'shadow' || routeClaim.job.taskKind !== 'branch_index'
        || routeClaim.cancelRequestedAt !== undefined
        || routeClaim.leaseExpiresAt <= canonicalTimestamp(this.#now())
        || !this.#arcProofMatchesClaim(input.arcSkillProof, routeClaim.job, digest, input.proposalContext))) {
        throw new Error('maintenance-arc-skill-provenance-invalid');
      }
      if (npcSkillRequired && (!isMaintenanceNpcSkillResultProof(input.npcSkillProof)
        || routeClaim.cancelRequestedAt !== undefined || routeClaim.leaseExpiresAt <= canonicalTimestamp(this.#now())
        || !this.#npcProofMatchesClaim(input.npcSkillProof, routeClaim.job, digest, input.proposalContext,
          input.proposal, input.npcNoop, input.disposition))) {
        throw new Error('maintenance-npc-skill-provenance-invalid');
      }
      if (skillOutbox && input.skillProposalProof) {
        const current = this.readExecution(runId);
        if (!current || current.job.status !== 'running' || current.leaseOwnerInstanceId !== owner
          || current.cancelRequestedAt !== undefined || current.leaseExpiresAt <= canonicalTimestamp(this.#now())
          || !this.#skillProofMatchesClaim(input.skillProposalProof, current.job, digest)) {
          skillOutbox = null;
          this.#reportSkillProvenanceFailure();
        }
      }
      if (summarySource && input.summarySkillProof) {
        const current = this.readExecution(runId);
        if (!current || current.job.status !== 'running' || current.leaseOwnerInstanceId !== owner
          || current.cancelRequestedAt !== undefined || current.leaseExpiresAt <= canonicalTimestamp(this.#now())
          || !this.#summaryProofMatchesClaim(input.summarySkillProof, current.job, digest, input.proposalContext)) {
          summarySource = null;
          this.#reportSkillProvenanceFailure();
        }
      }
      const result = this.#db.prepare(`
        UPDATE maintenance_job SET status=?,updated_at=?,finished_at=?,error_code=?,budget_json=?,
          proposal_digest=?,proposal_disposition=?,diff_json=?,
          lease_owner_instance_id=NULL,lease_expires_at=NULL
        WHERE run_id=? AND status='running' AND lease_owner_instance_id=? AND executor_route=?
      `).run(input.status, now, now, errorCode, budgetJson, digest, disposition, diffJson, runId, owner, route);
      if (result.changes !== 1) throw new Error('maintenance completion conflict');
      this.#db.prepare('UPDATE maintenance_outbox SET delivered_at=? WHERE job_run_id=? AND delivered_at IS NULL')
        .run(now, runId);
      const row = this.#getRow(runId);
      if (!row) throw new Error('maintenance completed job missing');
      const pendingProposal = input.proposal;
      if (input.status === 'succeeded' && disposition === 'shadow' && proposalJson && contextJson
        && pendingProposal !== undefined
        && ['memory_consolidation', 'branch_index', 'rolling_summary', 'npc_state']
          .includes(String(pendingProposal.taskKind))) {
        const proposalId = `mprop_${runId.slice('mjob_'.length)}`;
        this.#db.prepare(`
          INSERT INTO maintenance_pending_proposal(
            proposal_id,job_run_id,session_id,task_kind,source_revision,proposal_digest,
            proposal_json,context_json,diff_json,status,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)
          ON CONFLICT(job_run_id) DO NOTHING
        `).run(proposalId, runId, String(row.session_id), pendingProposal.taskKind,
          String(row.source_revision), `sha256:${digest}`, proposalJson, contextJson, diffJson, now, now);
      }
      const completed = parseJob(row);
      if (arcSkillRequired) {
        // Required evidence shares the original completion and pending-proposal transaction.
        // A schema/write/readback failure rolls back all three; there is no optional savepoint.
        const source = new MaintenanceArcSkillSourceStore(this.#db,
          (id) => this.#readArcSkillJob(id), (id) => this.getPendingProposal(id));
        source.insert(completed, input.arcSkillProof!, this.getProposalForJob(runId));
      }
      if (npcSkillRequired) {
        const source = new MaintenanceNpcSkillSourceStore(this.#db,
          (id) => this.#readNpcSkillJob(id), (id) => this.getProposalForJob(id));
        source.insert(completed, input.npcSkillProof!, input.npcNoop);
      }
      if (summarySource && input.summarySkillProof && input.proposal && input.proposalContext) {
        this.#db.exec('SAVEPOINT summary_skill_provenance;');
        try {
          const original = summarySource.read(runId);
          if (original) {
            if (original.record.status !== 'prepared' || original.source.proof.proofDigest
              !== input.summarySkillProof.proofDigest || disposition !== 'committed') {
              throw new Error('maintenance-summary-direct-completion-mismatch');
            }
          } else if (disposition === 'shadow') {
            summarySource.insert(completed, input.summarySkillProof, createMaintenanceSummarySkillProposalRecord(
              completed, input.proposal, input.proposalContext, input.summarySkillProof, 'pending', now,
            ));
          } else {
            throw new Error('maintenance-summary-direct-preparation-missing');
          }
          this.#db.exec('RELEASE summary_skill_provenance;');
        } catch {
          this.#db.exec('ROLLBACK TO summary_skill_provenance; RELEASE summary_skill_provenance;');
          this.#reportSkillProvenanceFailure();
        }
      }
      if (skillOutbox && input.skillProposalProof) {
        this.#db.exec('SAVEPOINT memory_skill_provenance;');
        try {
          skillOutbox.enqueue(completed, input.skillProposalProof, this.getProposalForJob(runId)?.proposalId);
          this.#db.exec('RELEASE memory_skill_provenance;');
        } catch {
          // Ordinary sidecar failures discard only evidence, never the already valid pending proposal.
          this.#db.exec('ROLLBACK TO memory_skill_provenance; RELEASE memory_skill_provenance;');
          this.#reportSkillProvenanceFailure();
        }
      }
      this.#db.exec('COMMIT;');
      return completed;
    } catch (error) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ }
      throw error;
    }
  }

  requestCancel(runIdValue: string): { job: PublicMaintenanceJob; shouldAbort: boolean } {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.#getRow(runId);
      if (!row) throw new Error('maintenance job not found');
      const job = parseJob(row);
      if (!['queued', 'running'].includes(job.status)) {
        this.#db.exec('COMMIT;'); return { job, shouldAbort: false };
      }
      const now = canonicalTimestamp(this.#now());
      if (job.status === 'queued') {
        this.#db.prepare(`
        UPDATE maintenance_job SET status='cancelled',cancel_requested_at=?,updated_at=?,finished_at=?
        WHERE run_id=? AND status='queued'
        `).run(now, now, now, runId);
        this.#db.prepare('UPDATE maintenance_outbox SET delivered_at=? WHERE job_run_id=?').run(now, runId);
      } else {
        this.#db.prepare(`
        UPDATE maintenance_job SET cancel_requested_at=?,updated_at=? WHERE run_id=? AND status='running'
        `).run(now, now, runId);
      }
      const requested = this.get(runId)!;
      this.#db.exec('COMMIT;');
      return { job: requested, shouldAbort: job.status === 'running' };
    } catch (error) { try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ } throw error; }
  }

  /**
   * Recover leases whose executor cannot prove completion.  The job records
   * are returned so non-authoritative observers can repair their own ledgers
   * without querying private tables or guessing which rows changed.
   */
  recoverExpiredJobs(): PublicMaintenanceJob[] {
    this.#assertOpen();
    const now = canonicalTimestamp(this.#now());
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      const candidates = (this.#db.prepare(`
        SELECT run_id FROM maintenance_job
        WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)
        ORDER BY run_id
      `).all(now) as SqlRow[]).map((row) => requireOpaque(row.run_id, 'runId'));
      if (candidates.length === 0) {
        this.#db.exec('COMMIT;');
        return [];
      }
      const update = this.#db.prepare(`
        UPDATE maintenance_job SET status='failed',updated_at=?,finished_at=?,
          error_code='restart-uncertain-no-replay',lease_owner_instance_id=NULL,lease_expires_at=NULL
        WHERE run_id=? AND status='running'
      `);
      const outbox = this.#db.prepare(`
        UPDATE maintenance_outbox SET delivered_at=?
        WHERE job_run_id=? AND delivered_at IS NULL
      `);
      const recovered: PublicMaintenanceJob[] = [];
      for (const runId of candidates) {
        if (update.run(now, now, runId).changes !== 1) {
          throw new Error('maintenance recovery conflict');
        }
        outbox.run(now, runId);
        const row = this.#getRow(runId);
        if (!row) throw new Error('maintenance recovered job missing');
        recovered.push(parseJob(row));
      }
      this.#db.exec('COMMIT;');
      return recovered;
    } catch (error) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* preserve original */ }
      throw error;
    }
  }

  recoverExpired(): number {
    return this.recoverExpiredJobs().length;
  }

  get(runIdValue: string): PublicMaintenanceJob | null {
    this.#assertOpen();
    const row = this.#getRow(requireOpaque(runIdValue, 'runId'));
    return row ? parseJob(row) : null;
  }

  /** Current server-local claim metadata. A public/cached job is not lease ownership. */
  readExecution(runIdValue: string): MaintenanceExecutionRecord | null {
    this.#assertOpen();
    const row = this.#getRow(requireOpaque(runIdValue, 'runId'));
    if (!row || row.status !== 'running' || row.lease_owner_instance_id == null || row.lease_expires_at == null) return null;
    return Object.freeze({ job: Object.freeze(parseJob(row)),
      executorRoute: executorRoute(row.executor_route),
      leaseOwnerInstanceId: requireOpaque(row.lease_owner_instance_id, 'lease_owner_instance_id'),
      leaseExpiresAt: canonicalTimestamp(String(row.lease_expires_at)),
      ...(row.cancel_requested_at == null ? {} : { cancelRequestedAt: canonicalTimestamp(String(row.cancel_requested_at)) }),
    });
  }

  list(sessionIdValue: string, limit = 50): PublicMaintenanceJob[] {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit invalid');
    return (this.#db.prepare(`
      SELECT * FROM maintenance_job WHERE session_id=? ORDER BY created_at DESC,run_id DESC LIMIT ?
    `).all(sessionId, limit) as SqlRow[]).map(parseJob);
  }

  /**
   * Exact input set for rolling admission budgets. This intentionally has no
   * row-count limit: active work plus every job that can affect either the
   * 24-hour attempt cap or the shorter scheduling reservation is selected by
   * time/status predicates instead of an arbitrary newest-N page.
   */
  listAdmissionBudgetWindow(sessionIdValue: string, nowMs: number): PublicMaintenanceJob[] {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('nowMs invalid');
    const windowStart = new Date(nowMs - ADMISSION_BUDGET_WINDOW_MS).toISOString();
    return (this.#db.prepare(`
      SELECT * FROM maintenance_job
      WHERE session_id=? AND (
        status IN ('queued','running')
        OR updated_at>?
      )
      ORDER BY created_at DESC,run_id DESC
    `).all(sessionId, windowStart) as SqlRow[]).map(parseJob);
  }

  listActiveForSession(sessionIdValue: string): PublicMaintenanceJob[] {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    return (this.#db.prepare(
      "SELECT * FROM maintenance_job WHERE session_id=? AND status IN ('queued','running') ORDER BY created_at,run_id",
    ).all(sessionId) as SqlRow[]).map(parseJob);
  }

  deleteSession(sessionIdValue: string): void {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      this.#db.prepare('DELETE FROM maintenance_job WHERE session_id=?').run(sessionId);
      this.#db.prepare('DELETE FROM maintenance_session_settings WHERE session_id=?').run(sessionId);
      this.#db.exec('COMMIT;');
    } catch (error) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ }
      throw error;
    }
  }

  listPendingProposals(sessionIdValue: string, limit = 20): MaintenancePendingProposalSummary[] {
    this.#assertOpen();
    const sessionId = requireOpaque(sessionIdValue, 'sessionId');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit invalid');
    return (this.#db.prepare(`
      SELECT * FROM maintenance_pending_proposal
      WHERE session_id=? AND status<>'prepared' ORDER BY created_at DESC,proposal_id DESC LIMIT ?
    `).all(sessionId, limit) as SqlRow[]).map((row) => proposalSummary(parseProposalRow(row)));
  }

  /** Historical request proof linked to the current original queue state, never a new approval grant. */
  readArcSkillProvenance(runIdValue: string): MaintenanceArcSkillSourceEntry | null {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    const ownsTransaction = !this.#db.isTransaction;
    if (ownsTransaction) this.#db.exec('BEGIN;');
    try {
      const entry = MaintenanceArcSkillSourceStore.openExisting(this.#db,
        (id) => this.#readArcSkillJob(id), (id) => this.getPendingProposal(id))?.read(runId) ?? null;
      if (ownsTransaction) this.#db.exec('COMMIT;');
      return entry;
    } catch (error) {
      if (ownsTransaction) { try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ } }
      throw error;
    }
  }

  /** Committed original Arc source and proposal in one Manager read snapshot. */
  readArcCommitSource(runId: string): Readonly<{
    source: MaintenanceArcSkillSourceEntry; proposal: MaintenancePendingProposalRecord;
  }> | null {
    this.#assertOpen();
    if (this.#db.isTransaction) throw new Error('arc-commit-source-uncommitted-read');
    this.#db.exec('BEGIN;');
    try {
      const source = this.readArcSkillProvenance(runId);
      if (!source) return null;
      const proposal = this.getPendingProposal(source.record.proposalId);
      if (!proposal) throw new Error('arc-commit-source-proposal-missing');
      return Object.freeze({ source, proposal });
    } finally { if (this.#db.isTransaction) this.#db.exec('ROLLBACK;'); }
  }

  /** Source rows also cover commits whose later Manager approval update failed. */
  scanArcCommitSources(sessionIdValue?: string, limit = 8, cursor = 0): Readonly<{
    entries: readonly Readonly<{ runId: string; sessionId: string }>[];
    attempted: number; nextCursor: number; hasMore: boolean;
  }> {
    this.#assertOpen();
    if (this.#db.isTransaction) throw new Error('arc-commit-source-uncommitted-read');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 || !Number.isSafeInteger(cursor) || cursor < 0)
      throw new Error('arc-commit-source-page-invalid');
    const sessionId = sessionIdValue === undefined ? null : requireOpaque(sessionIdValue, 'sessionId');
    if (!this.#db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_ARC_SKILL_SOURCE_TABLE))
      return Object.freeze({ entries: [], attempted: 0, nextCursor: cursor, hasMore: false });
    inspectMaintenanceArcSkillSourceSchema(this.#db);
    const rows = this.#db.prepare(`SELECT rowid AS cursor,run_id,session_id FROM maintenance_arc_skill_source
      WHERE rowid>?${sessionId === null ? '' : ' AND session_id=?'} ORDER BY rowid LIMIT ?`)
      .all(...(sessionId === null ? [cursor, limit + 1] : [cursor, sessionId, limit + 1])) as SqlRow[];
    let nextCursor = cursor;
    const entries = rows.slice(0, limit).map(row => {
      const position = Number(row.cursor);
      if (!Number.isSafeInteger(position) || position <= nextCursor) throw new Error('arc-commit-source-cursor-invalid');
      nextCursor = position;
      return Object.freeze({ runId: requireOpaque(row.run_id, 'runId'), sessionId: requireOpaque(row.session_id, 'sessionId') });
    });
    return Object.freeze({ entries: Object.freeze(entries), attempted: entries.length, nextCursor, hasMore: rows.length > limit });
  }

  /** Committed original Npc source and proposal in one Manager read snapshot. */
  readNpcCommitSource(runId: string): Readonly<{
    source: MaintenanceNpcSkillSourceEntry; proposal: MaintenancePendingProposalRecord | null;
  }> | null {
    this.#assertOpen();
    if (this.#db.isTransaction) throw new Error('npc-commit-source-uncommitted-read');
    this.#db.exec('BEGIN;');
    try {
      const source = this.readNpcSkillProvenance(runId);
      if (!source) return null;
      if (source.record.terminalKind === 'noop') return Object.freeze({ source, proposal: null });
      const proposal = this.getPendingProposal(source.record.proposalId);
      if (!proposal) throw new Error('npc-commit-source-proposal-missing');
      return Object.freeze({ source, proposal });
    } finally { if (this.#db.isTransaction) this.#db.exec('ROLLBACK;'); }
  }

  /** Source rows also cover commits whose later Manager approval update failed. */
  scanNpcCommitSources(sessionIdValue?: string, limit = 8, cursor = 0): Readonly<{
    entries: readonly Readonly<{ runId: string; sessionId: string }>[];
    attempted: number; nextCursor: number; hasMore: boolean;
  }> {
    this.#assertOpen();
    if (this.#db.isTransaction) throw new Error('npc-commit-source-uncommitted-read');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 || !Number.isSafeInteger(cursor) || cursor < 0)
      throw new Error('npc-commit-source-page-invalid');
    const sessionId = sessionIdValue === undefined ? null : requireOpaque(sessionIdValue, 'sessionId');
    if (!this.#db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(MAINTENANCE_NPC_SKILL_SOURCE_TABLE))
      return Object.freeze({ entries: [], attempted: 0, nextCursor: cursor, hasMore: false });
    inspectMaintenanceNpcSkillSourceSchema(this.#db);
    const rows = this.#db.prepare(`SELECT rowid AS cursor,run_id,session_id FROM maintenance_npc_skill_source
      WHERE rowid>?${sessionId === null ? '' : ' AND session_id=?'} ORDER BY rowid LIMIT ?`)
      .all(...(sessionId === null ? [cursor, limit + 1] : [cursor, sessionId, limit + 1])) as SqlRow[];
    let nextCursor = cursor;
    const entries = rows.slice(0, limit).map(row => {
      const position = Number(row.cursor);
      if (!Number.isSafeInteger(position) || position <= nextCursor) throw new Error('npc-commit-source-cursor-invalid');
      nextCursor = position;
      return Object.freeze({ runId: requireOpaque(row.run_id, 'runId'), sessionId: requireOpaque(row.session_id, 'sessionId') });
    });
    return Object.freeze({ entries: Object.freeze(entries), attempted: entries.length, nextCursor, hasMore: rows.length > limit });
  }

  /** Reads historical NPC request proof, including typed no-op, without replaying a job or granting approval. */
  readNpcSkillProvenance(runIdValue: string): MaintenanceNpcSkillSourceEntry | null {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    const ownsTransaction = !this.#db.isTransaction;
    if (ownsTransaction) this.#db.exec('BEGIN;');
    try {
      const entry = MaintenanceNpcSkillSourceStore.openExisting(this.#db,
        (id) => this.#readNpcSkillJob(id), (id) => this.getProposalForJob(id))?.read(runId) ?? null;
      if (ownsTransaction) this.#db.exec('COMMIT;');
      return entry;
    } catch (error) {
      if (ownsTransaction) { try { this.#db.exec('ROLLBACK;'); } catch { /* preserve */ } }
      throw error;
    }
  }

  pendingMemorySkillProvenance(limit = 64): readonly MaintenanceMemorySkillOutboxEntry[] {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('memory-skill-outbox-limit-invalid');
    return MaintenanceMemorySkillOutbox.openExisting(this.#db, (id) => this.#readSkillJob(id))?.pending(limit) ?? [];
  }

  scanMemorySkillProvenance(limit = 64, cursor = 0): MaintenanceMemorySkillOutboxScan {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('memory-skill-outbox-limit-invalid');
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('memory-skill-outbox-cursor-invalid');
    return MaintenanceMemorySkillOutbox.openExisting(this.#db, (id) => this.#readSkillJob(id))?.scan(limit, cursor)
      ?? { entries: [], attempted: 0, failed: 0, nextCursor: 0, hasMore: false };
  }

  readMemorySkillProvenance(runIdValue: string): MaintenanceMemorySkillOutboxEntry | null {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    return MaintenanceMemorySkillOutbox.openExisting(this.#db, (id) => this.#readSkillJob(id))?.read(runId) ?? null;
  }

  scanAllMemorySkillProvenance(limit = 64, cursor = 0): MaintenanceMemorySkillOutboxScan {
    this.#assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('memory-skill-outbox-limit-invalid');
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('memory-skill-outbox-cursor-invalid');
    return MaintenanceMemorySkillOutbox.openExisting(this.#db, (id) => this.#readSkillJob(id))?.scanAll(limit, cursor)
      ?? { entries: [], attempted: 0, failed: 0, nextCursor: 0, hasMore: false };
  }

  acknowledgeMemorySkillProvenance(entry: MaintenanceMemorySkillOutboxEntry): void {
    this.#assertOpen();
    const outbox = MaintenanceMemorySkillOutbox.openExisting(this.#db, (id) => this.#readSkillJob(id));
    if (!outbox) throw new Error('maintenance skill provenance missing');
    outbox.acknowledge(entry, canonicalTimestamp(this.#now()));
  }

  getPendingProposal(proposalIdValue: string): MaintenancePendingProposalRecord | null {
    this.#assertOpen();
    const proposalId = requireOpaque(proposalIdValue, 'proposalId');
    const row = this.#db.prepare("SELECT * FROM maintenance_pending_proposal WHERE proposal_id=? AND status<>'prepared'")
      .get(proposalId) as SqlRow | undefined;
    return row ? parseProposalRow(row) : null;
  }

  /** Original committed rejection history only. Cursor counts examined rows, including corrupt records. */
  scanRejectedProposals(sessionIdValue?: string, limit = 64, cursor = 0): Readonly<{
    entries: readonly MaintenancePendingProposalRecord[];
    attempted: number; failed: number; nextCursor: number; hasMore: boolean;
  }> {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('maintenance-rejection-uncommitted-read');
    const sessionId = sessionIdValue === undefined ? null : requireOpaque(sessionIdValue, 'sessionId');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256
      || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('maintenance-rejection-scan-invalid');
    const rows = this.#db.prepare(`
      SELECT rowid AS rejection_cursor,* FROM maintenance_pending_proposal
      WHERE status='rejected' AND rowid>?${sessionId === null ? '' : ' AND session_id=?'}
      ORDER BY rowid LIMIT ?
    `).all(...(sessionId === null ? [cursor, limit + 1] : [cursor, sessionId, limit + 1])) as SqlRow[];
    const entries: MaintenancePendingProposalRecord[] = [];
    let failed = 0, nextCursor = cursor;
    for (const row of rows.slice(0, limit)) {
      const position = Number(row.rejection_cursor);
      if (!Number.isSafeInteger(position) || position <= nextCursor) throw new Error('maintenance-rejection-cursor-invalid');
      nextCursor = position;
      try { entries.push(parseProposalRow(row)); } catch { failed += 1; }
    }
    return Object.freeze({ entries: Object.freeze(entries), attempted: Math.min(rows.length, limit),
      failed, nextCursor, hasMore: rows.length > limit });
  }

  /** Snapshot of original rejection and producer, never an uncommitted control transition. */
  readRejectedProposalEvidence(proposalIdValue: string): Readonly<{
    proposal: MaintenancePendingProposalRecord; job: PublicMaintenanceJob;
  }> | null {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('maintenance-rejection-uncommitted-read');
    const proposalId = requireOpaque(proposalIdValue, 'proposalId');
    this.#db.exec('BEGIN;');
    try {
      const proposal = this.getPendingProposal(proposalId);
      if (!proposal || proposal.status !== 'rejected') return null;
      const job = this.get(proposal.jobRunId);
      return job ? Object.freeze({ proposal, job }) : null;
    } finally { if (this.#db.isTransaction) this.#db.exec('ROLLBACK;'); }
  }

  getProposalForJob(runIdValue: string): MaintenancePendingProposalRecord | null {
    this.#assertOpen();
    const runId = requireOpaque(runIdValue, 'runId');
    const row = this.#db.prepare("SELECT * FROM maintenance_pending_proposal WHERE job_run_id=? AND status<>'prepared'")
      .get(runId) as SqlRow | undefined;
    return row ? parseProposalRow(row) : null;
  }

  /** Applied approval history and retained original approvals after rollback. Failed rows still advance the cursor. */
  scanApprovedProposals(sessionIdValue?: string, limit = 64, cursor = 0): Readonly<{
    entries: readonly MaintenancePendingProposalRecord[];
    attempted: number; failed: number; nextCursor: number; hasMore: boolean;
  }> {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('maintenance-approval-uncommitted-read');
    const sessionId = sessionIdValue === undefined ? null : requireOpaque(sessionIdValue, 'sessionId');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256
      || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('maintenance-approval-scan-invalid');
    const rows = this.#db.prepare(`
      SELECT rowid AS approval_cursor,* FROM maintenance_pending_proposal
      WHERE status IN ('applied','rolled_back') AND rowid>?${sessionId === null ? '' : ' AND session_id=?'}
      ORDER BY rowid LIMIT ?
    `).all(...(sessionId === null ? [cursor, limit + 1] : [cursor, sessionId, limit + 1])) as SqlRow[];
    const entries: MaintenancePendingProposalRecord[] = [];
    let failed = 0, nextCursor = cursor;
    for (const row of rows.slice(0, limit)) {
      const position = Number(row.approval_cursor);
      if (!Number.isSafeInteger(position) || position <= nextCursor) throw new Error('maintenance-approval-cursor-invalid');
      nextCursor = position;
      try { entries.push(parseProposalRow(row)); } catch { failed += 1; }
    }
    return Object.freeze({ entries: Object.freeze(entries), attempted: Math.min(rows.length, limit),
      failed, nextCursor, hasMore: rows.length > limit });
  }

  /** Original Manager snapshot only; a rollback with no retained approval remains unknown. */
  readApprovedProposalEvidence(proposalIdValue: string): Readonly<{
    proposal: MaintenancePendingProposalRecord; job: PublicMaintenanceJob;
  }> | null {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('maintenance-approval-uncommitted-read');
    const proposalId = requireOpaque(proposalIdValue, 'proposalId');
    this.#db.exec('BEGIN;');
    try {
      const proposal = this.getPendingProposal(proposalId);
      if (!proposal || !['applied', 'rolled_back'].includes(proposal.status)) return null;
      const job = this.get(proposal.jobRunId);
      return job ? Object.freeze({ proposal, job }) : null;
    } finally { if (this.#db.isTransaction) this.#db.exec('ROLLBACK;'); }
  }

  /** Optional evaluation preparation never grants a write or creates an operator approval. */
  prepareMemoryDirectProposal(input: {
    runId: string;
    owner: string;
    proposal: MaintenanceProposal;
    proposalContext: MaintenanceStrictProposalContext;
    skillProposalProof: MaintenanceMemorySkillProposalProof;
  }): MaintenanceMemoryDirectPreparation | null {
    this.#assertOpen();
    const runId = requireOpaque(input.runId, 'runId');
    const owner = requireOpaque(input.owner, 'owner');
    this.#requireMemoryDirectClaim(runId, owner);
    const transactionOpen = (): boolean => this.#db.isTransaction;
    if (transactionOpen() !== false) throw new Error('maintenance-memory-direct-outer-transaction');
    let transactionStarted = false;
    try {
      const proof = input.skillProposalProof;
      const claim = this.#requireMemoryDirectClaim(runId, owner);
      const digest = createHash('sha256').update(JSON.stringify(input.proposal)).digest('hex');
      if (!isMaintenanceMemorySkillProposalProof(proof) || !this.#skillProofMatchesClaim(proof, claim.job, digest)) {
        throw new Error('maintenance-memory-direct-proof-invalid');
      }
      // Reject an ineligible payload before lazy schema creation; the in-transaction record is validated again.
      createMaintenanceMemoryDirectProposal(claim.job, input.proposal, input.proposalContext,
        proof, canonicalTimestamp(this.#now()));
      const store = new MaintenanceMemoryDirectProposalStore(this.#db, (id) => this.#readSkillJob(id));
      const outbox = new MaintenanceMemorySkillOutbox(this.#db, (id) => this.#readSkillJob(id));
      this.#db.exec('BEGIN IMMEDIATE;');
      transactionStarted = true;
      const current = this.#requireMemoryDirectClaim(runId, owner, proof.attempt);
      if (transactionOpen() !== true) throw new Error('maintenance-memory-direct-transaction-required');
      if (!this.#skillProofMatchesClaim(proof, current.job, digest) || this.getProposalForJob(runId)) {
        throw new Error('maintenance-memory-direct-proof-invalid');
      }
      const record = createMaintenanceMemoryDirectProposal(current.job, input.proposal, input.proposalContext,
        proof, canonicalTimestamp(this.#now()));
      store.insert(record);
      outbox.enqueueDirect(current.job, proof, record);
      this.#db.exec('COMMIT;');
      transactionStarted = false;
      if (transactionOpen() !== false) throw new Error('maintenance-memory-direct-outer-transaction');
      const handle = Object.freeze({}) as MaintenanceMemoryDirectPreparation;
      this.#directPreparations.set(handle, Object.freeze({
        runId, owner, attempt: current.job.attempt, preparationDigest: record.preparationDigest,
      }));
      return handle;
    } catch (error) {
      if (transactionStarted && transactionOpen() === true) {
        this.#db.exec('ROLLBACK;');
      }
      if (error instanceof Error && error.message === 'maintenance-memory-direct-claim-invalid') throw error;
      this.#reportSkillProvenanceFailure();
      return null;
    }
  }

  /** Consume once, immediately before the synchronous Session write and after any asynchronous load. */
  authorizeMemoryDirectProposal(handle: MaintenanceMemoryDirectPreparation,
    request: MaintenanceCommitRequest): void {
    this.#assertOpen();
    const binding = typeof handle === 'object' && handle !== null ? this.#directPreparations.get(handle) : undefined;
    if (typeof handle === 'object' && handle !== null) this.#directPreparations.delete(handle);
    if (!binding || request.runId !== binding.runId || this.#db.isTransaction !== false) {
      throw new Error('maintenance-memory-direct-preparation-invalid');
    }
    const claim = this.#requireMemoryDirectClaim(binding.runId, binding.owner, binding.attempt);
    const direct = this.getMemoryDirectProposal(binding.runId);
    const source = this.readMemorySkillProvenance(binding.runId);
    if (!direct || direct.preparationDigest !== binding.preparationDigest
      || source?.payloadVersion !== 'maintenance-memory-skill-outbox-v2'
      || source.preparationDigest !== binding.preparationDigest || source.proof.proofDigest !== direct.proofDigest
      || request.sessionId !== claim.job.sessionId || request.taskKind !== 'memory_consolidation'
      || request.expectedRevision !== direct.sourceRevision
      || JSON.stringify(request.proposal) !== JSON.stringify(direct.proposal)
      || JSON.stringify(request.context) !== JSON.stringify(direct.context)) {
      throw new Error('maintenance-memory-direct-preparation-invalid');
    }
  }

  getMemoryDirectProposal(runIdValue: string): MaintenanceMemoryDirectProposalRecord | null {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('maintenance-memory-direct-uncommitted-read');
    const runId = requireOpaque(runIdValue, 'runId');
    return MaintenanceMemoryDirectProposalStore.openExisting(this.#db,
      (id) => this.#readSkillJob(id))?.read(runId) ?? null;
  }

  getMemoryWriteProposalForJob(runIdValue: string):
    MaintenancePendingProposalRecord | MaintenanceMemoryDirectProposalRecord | null {
    const manual = this.getProposalForJob(runIdValue);
    const direct = this.getMemoryDirectProposal(runIdValue);
    if (manual && direct) throw new Error('maintenance-memory-write-proposal-kind-conflict');
    return manual ?? direct;
  }

  /** Summary's own immutable source; Memory proof/outbox contracts never authorize this task. */
  prepareSummaryDirectProposal(input: {
    runId: string;
    owner: string;
    proposal: MaintenanceProposal;
    proposalContext: MaintenanceStrictProposalContext;
    summarySkillProof: MaintenanceSummarySkillProposalProof;
  }): MaintenanceSummaryDirectPreparation | null {
    this.#assertOpen();
    const runId = requireOpaque(input.runId, 'runId');
    const owner = requireOpaque(input.owner, 'owner');
    this.#requireSummaryDirectClaim(runId, owner);
    const transactionOpen = (): boolean => this.#db.isTransaction;
    if (transactionOpen() !== false) throw new Error('maintenance-summary-direct-outer-transaction');
    let started = false;
    try {
      const proof = input.summarySkillProof;
      const claim = this.#requireSummaryDirectClaim(runId, owner);
      const digest = createHash('sha256').update(JSON.stringify(input.proposal)).digest('hex');
      if (!isMaintenanceSummarySkillProposalProof(proof)
        || !this.#summaryProofMatchesClaim(proof, claim.job, digest, input.proposalContext)) {
        throw new Error('maintenance-summary-direct-proof-invalid');
      }
      createMaintenanceSummarySkillProposalRecord(claim.job, input.proposal, input.proposalContext,
        proof, 'prepared', canonicalTimestamp(this.#now()));
      const store = new MaintenanceSummarySkillSourceStore(this.#db, (id) => this.#readSkillJob(id));
      this.#db.exec('BEGIN IMMEDIATE;');
      started = true;
      const current = this.#requireSummaryDirectClaim(runId, owner, proof.attempt);
      if (this.getProposalForJob(runId) || store.read(runId)
        || !this.#summaryProofMatchesClaim(proof, current.job, digest, input.proposalContext)) {
        throw new Error('maintenance-summary-direct-proof-invalid');
      }
      const record = createMaintenanceSummarySkillProposalRecord(current.job, input.proposal, input.proposalContext,
        proof, 'prepared', canonicalTimestamp(this.#now()));
      store.insert(current.job, proof, record);
      this.#db.exec('COMMIT;');
      started = false;
      if (transactionOpen() !== false) throw new Error('maintenance-summary-direct-outer-transaction');
      const handle = Object.freeze({}) as MaintenanceSummaryDirectPreparation;
      this.#summaryPreparations.set(handle, Object.freeze({
        runId, owner, attempt: current.job.attempt, recordDigest: record.recordDigest,
      }));
      return handle;
    } catch (error) {
      if (started && transactionOpen() === true) this.#db.exec('ROLLBACK;');
      // An optional metadata outage cannot hide a simultaneously revoked execution claim.
      this.#requireSummaryDirectClaim(runId, owner);
      if (error instanceof Error && error.message === 'maintenance-summary-direct-claim-invalid') throw error;
      this.#reportSkillProvenanceFailure();
      return null;
    }
  }

  authorizeSummaryDirectProposal(handle: MaintenanceSummaryDirectPreparation, request: MaintenanceCommitRequest): void {
    this.#assertOpen();
    const binding = typeof handle === 'object' && handle !== null ? this.#summaryPreparations.get(handle) : undefined;
    if (typeof handle === 'object' && handle !== null) this.#summaryPreparations.delete(handle);
    if (!binding || request.runId !== binding.runId || this.#db.isTransaction !== false) {
      throw new Error('maintenance-summary-direct-preparation-invalid');
    }
    const claim = this.#requireSummaryDirectClaim(binding.runId, binding.owner, binding.attempt);
    const record = this.getSummarySkillProposal(binding.runId);
    const source = this.readSummarySkillProvenance(binding.runId);
    if (!record || record.status !== 'prepared' || record.recordDigest !== binding.recordDigest
      || source?.recordDigest !== binding.recordDigest || source.proof.proofDigest !== record.proofDigest
      || request.sessionId !== claim.job.sessionId || request.taskKind !== 'rolling_summary'
      || request.expectedRevision !== record.sourceRevision
      || JSON.stringify(request.proposal) !== JSON.stringify(record.proposal)
      || JSON.stringify(request.context) !== JSON.stringify(record.context)) {
      throw new Error('maintenance-summary-direct-preparation-invalid');
    }
  }

  getSummarySkillProposal(runIdValue: string): MaintenanceSummarySkillProposalRecord | null {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('summary-skill-source-uncommitted-read');
    const runId = requireOpaque(runIdValue, 'runId');
    return MaintenanceSummarySkillSourceStore.openExisting(this.#db, (id) => this.#readSkillJob(id))
      ?.read(runId)?.record ?? null;
  }

  readSummarySkillProvenance(runIdValue: string): MaintenanceSummarySkillSourceEntry | null {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('summary-skill-source-uncommitted-read');
    const runId = requireOpaque(runIdValue, 'runId');
    return MaintenanceSummarySkillSourceStore.openExisting(this.#db, (id) => this.#readSkillJob(id))
      ?.read(runId)?.source ?? null;
  }

  scanAllSummarySkillProvenance(limit = 64, cursor = 0): MaintenanceSummarySkillSourceScan {
    this.#assertOpen();
    if (this.#db.isTransaction !== false) throw new Error('summary-skill-source-uncommitted-read');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('summary-skill-source-limit-invalid');
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('summary-skill-source-cursor-invalid');
    return MaintenanceSummarySkillSourceStore.openExisting(this.#db, (id) => this.#readSkillJob(id))
      ?.scanAll(limit, cursor) ?? { entries: [], attempted: 0, failed: 0, nextCursor: 0, hasMore: false };
  }

  acknowledgeSummarySkillProvenance(entry: MaintenanceSummarySkillSourceEntry): void {
    this.#assertOpen();
    const store = MaintenanceSummarySkillSourceStore.openExisting(this.#db, (id) => this.#readSkillJob(id));
    if (!store) throw new Error('summary-skill-source-missing');
    store.acknowledge(entry, canonicalTimestamp(this.#now()));
  }

  rejectPendingProposal(input: {
    proposalId: string;
    expectedRevision: number;
    reason: string;
  }): MaintenancePendingProposalSummary {
    this.#assertOpen();
    const proposalId = requireOpaque(input.proposalId, 'proposalId');
    const reason = requireOpaque(input.reason, 'reason', 120);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('maintenance-proposal-revision-invalid');
    }
    const now = canonicalTimestamp(this.#now());
    const result = this.#db.prepare(`
      UPDATE maintenance_pending_proposal
      SET status='rejected',revision=revision+1,updated_at=?,decided_at=?,decision_reason=?
      WHERE proposal_id=? AND status='pending' AND revision=?
    `).run(now, now, reason, proposalId, input.expectedRevision);
    if (result.changes !== 1) throw new Error('maintenance-proposal-revision-conflict');
    return proposalSummary(this.getPendingProposal(proposalId)!);
  }

  markProposalApplied(input: {
    proposalId: string;
    expectedRevision: number;
    receipt: Record<string, unknown>;
    rollbackAnchor: Record<string, unknown>;
    decisionReason?: string;
  }): MaintenancePendingProposalSummary {
    return this.#transitionProposal({
      proposalId: input.proposalId,
      expectedRevision: input.expectedRevision,
      from: 'pending',
      to: 'applied',
      reason: input.decisionReason ?? 'operator-approved',
      receipt: input.receipt,
      rollbackAnchor: input.rollbackAnchor,
    });
  }

  markProposalStale(input: {
    proposalId: string;
    expectedRevision: number;
    reason?: string;
  }): MaintenancePendingProposalSummary {
    return this.#transitionProposal({
      proposalId: input.proposalId,
      expectedRevision: input.expectedRevision,
      from: 'pending',
      to: 'stale',
      reason: input.reason ?? 'source-revision-stale',
    });
  }

  markProposalRolledBack(input: {
    proposalId: string;
    expectedRevision: number;
    receipt: Record<string, unknown>;
  }): MaintenancePendingProposalSummary {
    return this.#transitionProposal({
      proposalId: input.proposalId,
      expectedRevision: input.expectedRevision,
      from: 'applied',
      to: 'rolled_back',
      reason: 'operator-rollback',
      receipt: input.receipt,
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    OPEN_MAINTENANCE_JOB_MANAGER_INSTANCES.delete(this);
    this.#db.close();
  }

  #getRow(runId: string): SqlRow | undefined {
    return this.#db.prepare('SELECT * FROM maintenance_job WHERE run_id=?').get(runId) as SqlRow | undefined;
  }

  #readSkillJob(runId: string): PublicMaintenanceJob {
    const row = this.#getRow(runId);
    if (!row) throw new Error('maintenance skill job missing');
    return parseJob(row);
  }

  #readArcSkillJob(runId: string): PublicMaintenanceJob {
    const row = this.#getRow(runId);
    if (!row || row.executor_route !== 'legacy' || row.cancel_requested_at !== null
      || row.lease_owner_instance_id !== null || row.lease_expires_at !== null) {
      throw new Error('arc-skill-source-link-invalid');
    }
    return parseJob(row);
  }

  #arcProofMatchesClaim(proof: MaintenanceArcSkillProposalProof, job: PublicMaintenanceJob,
    proposalDigest: string | null, context: MaintenanceStrictProposalContext | undefined): boolean {
    try {
      return proof.runId === job.runId && proof.sessionId === job.sessionId && proof.attempt === job.attempt
        && proof.parentRunId === (job.parentRunId ?? job.runId) && proof.sourceRevision === job.sourceRevision
        && proof.policyVersion === job.policyVersion && proof.proposalDigest === `sha256:${proposalDigest}`
        && proof.admittedAt >= (job.startedAt ?? job.createdAt)
        && context !== undefined && 'allowedArcIds' in context
        && context.sessionId === job.sessionId && context.sourceRevision === job.sourceRevision
        && proof.proposalContextDigest === maintenanceArcSkillDigest(context)
        && proof.providerProposalContextDigest === maintenanceArcSkillDigest(maintenanceArcSkillProviderProposalContext(context));
    } catch { return false; }
  }

  #readNpcSkillJob(runId: string): PublicMaintenanceJob {
    const row = this.#getRow(runId);
    if (!row || row.executor_route !== 'legacy' || row.cancel_requested_at !== null
      || row.lease_owner_instance_id !== null || row.lease_expires_at !== null) throw new Error('npc-skill-source-link-invalid');
    return parseJob(row);
  }

  #npcProofMatchesClaim(proof: MaintenanceNpcSkillResultProof, job: PublicMaintenanceJob,
    proposalDigest: string | null, context: MaintenanceStrictProposalContext | undefined,
    proposal: MaintenanceProposal | undefined, noop: NpcMaintenanceNoopTerminal | undefined,
    disposition: 'shadow' | 'committed' | 'stale' | undefined): boolean {
    try {
      if (job.taskKind !== 'npc_state' || job.mode !== 'shadow' || job.status !== 'running'
        || proof.runId !== job.runId || proof.sessionId !== job.sessionId || proof.attempt !== job.attempt
        || proof.parentRunId !== (job.parentRunId ?? job.runId) || proof.sourceRevision !== job.sourceRevision
        || proof.policyVersion !== job.policyVersion || proof.admittedAt < (job.startedAt ?? job.createdAt)
        || context === undefined || !('allowedCharacterIds' in context)
        || context.sessionId !== job.sessionId || context.sourceRevision !== job.sourceRevision
        || proof.proposalContextDigest !== maintenanceNpcSkillDigest(context)
        || proof.providerProposalContextDigest !== maintenanceNpcSkillDigest(maintenanceNpcSkillProviderProposalContext(context))) return false;
      if (proof.terminalKind === 'proposal') return noop === undefined && proposal?.taskKind === 'npc_state'
        && (disposition === undefined || disposition === 'shadow') && proof.terminalDigest === `sha256:${proposalDigest}`
        && JSON.stringify(validateMaintenanceProposal('npc_state', proposal.payload, context)) === JSON.stringify(proposal);
      return proof.terminalKind === 'noop' && proposal === undefined && disposition === undefined && proposalDigest === null
        && noop !== undefined && Array.isArray(context.completionTargetIds) && context.completionTargetIds.length > 0
        && maintenanceNpcSkillDigest(noop) === proof.terminalDigest
        && JSON.stringify(normalizeNpcMaintenanceNoopTerminal(noop, context)) === JSON.stringify(noop);
    } catch { return false; }
  }

  #requireMemoryDirectClaim(runId: string, owner: string, attempt?: number): MaintenanceExecutionRecord {
    const claim = this.readExecution(runId);
    if (!claim || claim.job.taskKind !== 'memory_consolidation' || claim.job.mode !== 'apply'
      || claim.executorRoute !== 'legacy'
      || claim.job.status !== 'running' || claim.leaseOwnerInstanceId !== owner
      || claim.cancelRequestedAt !== undefined || claim.leaseExpiresAt <= canonicalTimestamp(this.#now())
      || (attempt !== undefined && claim.job.attempt !== attempt)
      || !this.settings(claim.job.sessionId).effectiveEnabled) {
      throw new Error('maintenance-memory-direct-claim-invalid');
    }
    return claim;
  }

  #skillProofMatchesClaim(proof: MaintenanceMemorySkillProposalProof, job: PublicMaintenanceJob,
    proposalDigest: string | null): boolean {
    return proof.runId === job.runId && proof.sessionId === job.sessionId && proof.attempt === job.attempt
      && proof.parentRunId === (job.parentRunId ?? job.runId) && proof.sourceRevision === job.sourceRevision
      && proof.policyVersion === job.policyVersion && proof.proposalDigest === `sha256:${proposalDigest}`;
  }

  #requireSummaryDirectClaim(runId: string, owner: string, attempt?: number): MaintenanceExecutionRecord {
    const claim = this.readExecution(runId);
    if (!claim || claim.job.taskKind !== 'rolling_summary' || claim.job.mode !== 'apply'
      || claim.executorRoute !== 'legacy'
      || claim.job.status !== 'running' || claim.leaseOwnerInstanceId !== owner
      || claim.cancelRequestedAt !== undefined || claim.leaseExpiresAt <= canonicalTimestamp(this.#now())
      || (attempt !== undefined && claim.job.attempt !== attempt)
      || !this.settings(claim.job.sessionId).effectiveEnabled) {
      throw new Error('maintenance-summary-direct-claim-invalid');
    }
    return claim;
  }

  #summaryProofMatchesClaim(proof: MaintenanceSummarySkillProposalProof, job: PublicMaintenanceJob,
    proposalDigest: string | null, context: MaintenanceStrictProposalContext | undefined): boolean {
    return proof.runId === job.runId && proof.sessionId === job.sessionId && proof.attempt === job.attempt
      && proof.parentRunId === (job.parentRunId ?? job.runId) && proof.sourceRevision === job.sourceRevision
      && proof.policyVersion === job.policyVersion && proof.proposalDigest === `sha256:${proposalDigest}`
      && context !== undefined && proof.proposalContextDigest === maintenanceSummarySkillDigest(context);
  }

  #reportSkillProvenanceFailure(): void {
    try { this.#onSkillProvenanceFailure(); } catch { /* Diagnostics cannot change business completion. */ }
  }

  #transitionProposal(input: {
    proposalId: string;
    expectedRevision: number;
    from: MaintenanceProposalStatus;
    to: MaintenanceProposalStatus;
    reason: string;
    receipt?: Record<string, unknown>;
    rollbackAnchor?: Record<string, unknown>;
  }): MaintenancePendingProposalSummary {
    this.#assertOpen();
    const proposalId = requireOpaque(input.proposalId, 'proposalId');
    const reason = requireOpaque(input.reason, 'reason', 120);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('maintenance-proposal-revision-invalid');
    }
    let receipt = input.receipt === undefined ? null : requireJsonObject(input.receipt, 'receipt', MAX_RECEIPT_BYTES);
    const anchorJson = input.rollbackAnchor === undefined ? null
      : JSON.stringify(requireJsonObject(input.rollbackAnchor, 'rollbackAnchor', MAX_RECEIPT_BYTES));
    const ownsTransaction = input.to === 'rolled_back' && this.#db.isTransaction === false;
    if (ownsTransaction) this.#db.exec('BEGIN IMMEDIATE;');
    try {
      if (input.to === 'rolled_back' && receipt !== null) {
        // No caller may inject the reserved metadata. Capture under the same lock as the original CAS.
        const { [MAINTENANCE_PROPOSAL_APPROVAL_SOURCE_NAMESPACE]: _discarded, ...businessReceipt } = receipt;
        receipt = businessReceipt;
        try {
          const original = this.getPendingProposal(proposalId);
          const job = original ? this.get(original.jobRunId) : null;
          if (original?.status === input.from && original.revision === input.expectedRevision && job) {
            const approval = captureMaintenanceProposalApprovalSource(original, job);
            if (approval) {
              const retained = { ...businessReceipt, [MAINTENANCE_PROPOSAL_APPROVAL_SOURCE_NAMESPACE]: approval };
              receipt = requireJsonObject(retained, 'receipt', MAX_RECEIPT_BYTES);
            }
          }
        } catch { /* Optional evidence cannot reverse a committed domain rollback. Missing history stays unknown. */ }
      }
      const receiptJson = receipt === null ? null : JSON.stringify(receipt);
      const now = canonicalTimestamp(this.#now());
      const result = this.#db.prepare(`
      UPDATE maintenance_pending_proposal
      SET status=?,revision=revision+1,updated_at=?,decided_at=?,decision_reason=?,
        receipt_json=COALESCE(?,receipt_json),
        rollback_anchor_json=COALESCE(?,rollback_anchor_json)
      WHERE proposal_id=? AND status=? AND revision=?
    `).run(input.to, now, now, reason, receiptJson, anchorJson,
      proposalId, input.from, input.expectedRevision);
      if (result.changes !== 1) throw new Error('maintenance-proposal-revision-conflict');
      const summary = proposalSummary(this.getPendingProposal(proposalId)!);
      if (ownsTransaction) this.#db.exec('COMMIT;');
      return summary;
    } catch (error) {
      if (ownsTransaction && this.#db.isTransaction) this.#db.exec('ROLLBACK;');
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('MaintenanceJobManager closed');
  }
}

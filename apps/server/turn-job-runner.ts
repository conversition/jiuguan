import { randomUUID } from 'node:crypto';
import { DeepseekRmbBudgetError } from './deepseek-rmb-budget.ts';
import { ProviderContentFilteredError } from '../../packages/proxy/public/client.ts';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';
import type { PublicTurnJob } from '../../packages/mobile-contracts/src/index.ts';
import {
  DEFAULT_TURN_JOB_HEARTBEAT_MS,
  DEFAULT_TURN_JOB_LEASE_MS,
  TurnJobConflictError,
  TurnJobManager,
  type TurnJobCommittedOutcome,
  type TurnJobExecutionRecord,
} from './turn-job-manager.ts';

export interface TurnJobExecutionResult<T = unknown> {
  value: T;
  /** 必须是与会话最终写环同事务落库后读回的 marker，不能由 executor 临时拼装。 */
  outcome: TurnJobCommittedOutcome;
}

export interface TurnJobExecutionContext {
  runId: string;
  signal: AbortSignal;
  record: TurnJobExecutionRecord;
  emitDelta(delta: string): void;
  /** 最终会话事务前调用；取消先到会抛冲突，栅栏先到后迟到取消不再 abort。 */
  acquireCommitFence(): TurnJobExecutionRecord;
  checkpoint(binding: { round: number; sourceRevision: string; promptDigest: string; providerId: string; modelId: string; branchId?: string }): {
    save(fragment: string): void;
    read(): { sequence: number; fragment: string; digest: string; expiresAt: string } | null;
  };
}

export interface TurnJobRunOutcome<T = unknown> {
  job: PublicTurnJob;
  value?: T;
}

type Executor<T> = (context: TurnJobExecutionContext) => Promise<TurnJobExecutionResult<T>>;
type DeltaSubscriber = (delta: string) => void;

interface ActiveRun<T> {
  controller: AbortController;
  subscribers: Set<DeltaSubscriber>;
  promise: Promise<TurnJobRunOutcome<T>>;
  heartbeat: ReturnType<typeof setInterval>;
}

export interface TurnJobRunnerOptions {
  ownerInstanceId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
}

function abortError(): Error {
  const error = new Error('订阅已取消');
  error.name = 'AbortError';
  return error;
}

/** A closed diagnostic vocabulary; do not inspect upstream messages, causes or stacks. */
function failureDiagnostic(error: unknown): string {
  try {
    if (error instanceof TypeError) return 'runtime-type-error';
    if (error instanceof ReferenceError) return 'runtime-reference-error';
    if (error instanceof SyntaxError) return 'runtime-syntax-error';
    if (error instanceof RangeError) return 'runtime-range-error';
    if (error instanceof Error) return 'runtime-error';
    return 'non-error-thrown';
  } catch { return 'diagnostic-unavailable'; }
}

/**
 * 这些码属于「配置/环境」问题：原样重试会得到完全相同的结果。
 * 用途是让日志与调用方都不要把用户推进「再点一次」的死循环。
 * 与 apps/web/src/App.tsx 的 NON_RETRYABLE_FAILURE_CODES 保持一致。
 */
export const NON_RETRYABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'provider_not_configured',
  'provider_authentication_failed',
  'provider_route_not_found',
  'provider_unavailable',
  'provider_capability_unavailable',
  'provider_content_policy_rejected',
  'learning_event_identity_conflict',
  'provider_request_invalid',
  'context_compiler_provider_request_invalid',
  'full_context_modality_unsupported',
  'model_profile_invalid',
  'context_capsule_invalid',
  'context_capsule_budget_exceeded',
  'context_compiler_repair_budget_unavailable',
  'context_compiler_repair_exhausted',
  'context_compiler_repair_no_progress',
  'preset_snapshot_invalid',
  'preset_invalid',
  'turn_operation_config_invalid',
  'skill_context_conflict',
  'full_context_window_insufficient',
  'schema_repair_reserve_insufficient',
  'worldbook_preparation_lane_closed',
  'worldbook_context_review_required',
  'deepseek_rmb_budget_exhausted',
  'deepseek_rmb_reconciliation_required',
  'game_turn_budget_exhausted',
]);

/**
 * 本地断言的 message 是**代码里写死的受控词表**（不是上游返回），因此例外地允许按前缀归类。
 *
 * 上游 message 永远不看：它可能夹带 prompt / 凭据 / 正文。
 * 需要这一层的理由：这些断言抛的是没有 `code` 的普通 Error，原本一律落到
 * `generation_failed`，界面提示「请重试」——但它们是配置类错误，原样重试必然同样失败。
 * 顺序有意义：先匹配更具体的前缀（预算类），再落到该族的通用码。
 */
const LOCAL_ASSERTION_FAILURE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['context-capsule-output-budget-exceeded', 'context_capsule_budget_exceeded'],
  ['context-capsule-structured-budget-exceeded', 'context_capsule_budget_exceeded'],
  ['context-capsule-rendered-budget-exceeded', 'context_capsule_budget_exceeded'],
  // 循环的三种收尾：都已试到底，原样重试不会改变结果。
  ['context-compiler-repair-budget-unavailable', 'context_compiler_repair_budget_unavailable'],
  ['context-compiler-repair-exhausted', 'context_compiler_repair_exhausted'],
  ['context-compiler-repair-no-progress', 'context_compiler_repair_no_progress'],
  ['model-profile-', 'model_profile_invalid'],
  ['context-capsule-', 'context_capsule_invalid'],
  ['effective-preset-', 'preset_snapshot_invalid'],
  ['preset-', 'preset_invalid'],
];

function localAssertionFailureCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : '';
  if (!message || message.length > 120) return undefined;
  for (const [prefix, code] of LOCAL_ASSERTION_FAILURE_PREFIXES) {
    if (message.startsWith(prefix)) return code;
  }
  return undefined;
}

/**
 * 任务表只能保存可公开、可重试判断的稳定类别。ProviderRegistryError 的 code
 * 可以跨边界，插件/上游 message、响应体和凭据一律不得进入持久任务记录。
 */
function publicFailureCode(error: unknown, leaseLost: boolean): string {
  if (leaseLost) return 'execution_lease_lost';
  if (error instanceof ProviderContentFilteredError) return 'provider_content_policy_rejected';
  if (error instanceof ProviderRegistryError && error.code === 'provider-failed'
    && error.diagnosticCode === 'provider-request-invalid' && error.requestFailureReason === 'content-policy')
    return 'provider_content_policy_rejected';
  if (error instanceof ProviderRegistryError && error.code === 'provider-failed'
    && error.diagnosticCode === 'provider-request-invalid' && error.upstreamStatus === 404) return 'provider_route_not_found';
  if (error instanceof DeepseekRmbBudgetError) {
    if (error.code === 'deepseek-rmb-budget-exhausted') return 'deepseek_rmb_budget_exhausted';
    if (error.code === 'deepseek-rmb-reconciliation-required') return 'deepseek_rmb_reconciliation_required';
  }
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  switch (code) {
    case 'learning-event-identity-conflict': return 'learning_event_identity_conflict';
    case 'provider-failed': {
      // Registry diagnostics are a closed vocabulary. Never stringify an
      // adapter error or inspect its message/cause to determine public output.
      let diagnostic: unknown;
      try { diagnostic = (error as { diagnosticCode?: unknown }).diagnosticCode; } catch { /* unavailable */ }
      switch (diagnostic) {
        case 'provider-timeout': return 'provider_timeout';
        case 'provider-rate-limited': return 'provider_rate_limited';
        case 'provider-upstream-unavailable': return 'provider_upstream_unavailable';
        case 'provider-request-invalid': return 'provider_request_invalid';
        case 'provider-authentication-failed': return 'provider_authentication_failed';
        default: return 'provider_failed';
      }
    }
    case 'provider-stream-empty-terminal':
    case 'provider-reply-empty-terminal': return 'provider_stream_empty_terminal';
    case 'not-configured': return 'provider_not_configured';
    case 'not-found': return 'provider_unavailable';
    case 'capability-disabled':
    case 'method-unavailable': return 'provider_capability_unavailable';
    case 'invocation-forced': return 'provider_reloaded';
    case 'invocation-aborted': return 'provider_interrupted';
    case 'skill-context-conflict': return 'skill_context_conflict';
    case 'full-context-window-insufficient': return 'full_context_window_insufficient';
    case 'full-context-source-stale':
    case 'full-context-preset-source-stale':
    case 'full-context-style-source-stale':
    case 'full-context-skill-source-stale':
    case 'full-context-provider-binding-stale':
    case 'full-context-receipt-stale': return 'full_context_source_stale';
    case 'full-context-modality-unsupported': return 'full_context_modality_unsupported';
    case 'full-context-source-selection-failed': return 'full_context_source_selection_failed';
    case 'worldbook-preparation-incomplete': return 'worldbook_preparation_incomplete';
    case 'worldbook-context-review-required': return 'worldbook_context_review_required';
    case 'worldbook-preparation-rate-limited': return 'worldbook_preparation_rate_limited';
    case 'worldbook-preparation-reconciliation-pending': return 'worldbook_preparation_reconciliation_pending';
    case 'worldbook-preparation-output-length': return 'worldbook_preparation_output_length';
    case 'worldbook-preparation-lane-closed': return 'worldbook_preparation_lane_closed';
    case 'worldbook-preparation-provider-503': return 'worldbook_preparation_provider_503';
    case 'context-compiler-failed': return 'context_compiler_failed';
    case 'context-compiler-wall-budget-exhausted': return 'context_compiler_wall_budget_exhausted';
    case 'context-compiler-provider-request-invalid': return 'context_compiler_provider_request_invalid';
    case 'turn-operation-usage-exceeded': return 'turn_operation_usage_exceeded';
    case 'schema-repair-reserve-insufficient': return 'schema_repair_reserve_insufficient';
    case 'game-turn-output-invalid': {
      // Only the host's closed reason vocabulary may become a public failure.
      // Never stringify a model-supplied field or preserve the raw error message.
      let reason: unknown;
      try { reason = (error as { reason?: unknown }).reason; } catch { /* unknown classification */ }
      switch (reason) {
        case 'missing-tool': return 'game_turn_tool_missing';
        case 'output-limit-no-payload': return 'game_turn_output_limit_no_payload';
        case 'segmented-recovery-failed': return 'game_turn_segmented_recovery_failed';
        case 'parse-rejected': return 'game_turn_json_invalid';
        case 'schema-invalid': return 'game_turn_schema_invalid';
        case 'schema-repair-unavailable': return 'game_turn_schema_repair_unavailable';
        case 'schema-repair-failed': {
          const repairCode = (error as { repairCode?: unknown }).repairCode;
          switch (repairCode) {
            case 'schema-repair-response-empty': return 'game_turn_repair_empty';
            case 'schema-repair-response-truncated': return 'game_turn_repair_truncated';
            case 'schema-repair-response-tool-call': return 'game_turn_repair_tool_call';
            case 'schema-repair-response-json-invalid': return 'game_turn_repair_json_invalid';
            case 'schema-repair-response-shape-invalid': return 'game_turn_repair_shape_invalid';
            case 'schema-repair-model-abstained': return 'game_turn_repair_abstained';
            case 'schema-repair-issue-invalid': return 'game_turn_repair_issue_invalid';
            case 'schema-repair-value-invalid': return 'game_turn_repair_value_invalid';
            case 'schema-repair-schema-invalid': return 'game_turn_repair_schema_invalid';
            case 'schema-repair-evidence-storage-failed': return 'game_turn_repair_evidence_storage_failed';
            case 'schema-repair-source-stale': return 'game_turn_repair_source_stale';
            case 'schema-repair-admission-unavailable': return 'game_turn_repair_admission_unavailable';
            case 'schema-repair-authorization-denied': return 'game_turn_repair_authorization_denied';
            case 'schema-repair-aborted': return 'game_turn_repair_aborted';
            case 'schema-repair-deadline-exceeded': return 'game_turn_repair_deadline_exceeded';
            case 'schema-repair-budget-insufficient': return 'game_turn_repair_budget_insufficient';
            default: return 'game_turn_schema_repair_failed';
          }
        }
        case 'candidate-storage-failed': return 'game_turn_candidate_storage_failed';
        case 'normalization-failed': return 'game_turn_normalization_failed';
        default: return 'game_turn_output_invalid';
      }
    }
    case 'game-turn-budget-exhausted': return 'game_turn_budget_exhausted';
    case 'style-package-canary-output-invalid': return 'skill_package_output_invalid';
    case 'style-package-canary-budget-exhausted': return 'skill_package_budget_exhausted';
    case 'style-package-shadow-output-invalid': return 'skill_package_shadow_output_invalid';
    case 'style-package-shadow-budget-exhausted': return 'skill_package_shadow_budget_exhausted';
    default: return localAssertionFailureCode(error) ?? 'generation_failed';
  }
}

/**
 * 进程内执行器只持有 AbortController、订阅者与 Promise；状态真值始终在 TurnJobManager。
 * subscriber 的 AbortSignal 永不转发给 executor，只有 cancel() 可以中止 job。
 */
export class TurnJobRunner<T = unknown> {
  readonly #active = new Map<string, ActiveRun<T>>();
  readonly #ownerInstanceId: string;
  readonly #leaseDurationMs: number;
  readonly #heartbeatIntervalMs: number;

  constructor(private readonly manager: TurnJobManager, options: TurnJobRunnerOptions = {}) {
    this.#ownerInstanceId = options.ownerInstanceId ?? `runner_${randomUUID()}`;
    this.#leaseDurationMs = options.leaseDurationMs ?? DEFAULT_TURN_JOB_LEASE_MS;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_TURN_JOB_HEARTBEAT_MS;
    if (!Number.isInteger(this.#heartbeatIntervalMs)
      || this.#heartbeatIntervalMs < 250
      || this.#heartbeatIntervalMs >= this.#leaseDurationMs) {
      throw new Error('heartbeatIntervalMs 必须是小于 leaseDurationMs 且不少于 250 的整数');
    }
  }

  start(runId: string, executor: Executor<T>): Promise<TurnJobRunOutcome<T>> {
    const existing = this.#active.get(runId);
    if (existing) return existing.promise;
    const record = this.manager.getExecution(runId);
    if (!record) return Promise.reject(new Error('turn job 不存在'));
    if (record.job.status !== 'queued') {
      return Promise.reject(new TurnJobConflictError(
        'transition-conflict',
        `只有 queued job 可以启动，当前为 ${record.job.status}`,
        runId,
      ));
    }
    const running = this.manager.claimExecution(runId, this.#ownerInstanceId, this.#leaseDurationMs);
    const controller = new AbortController();
    let leaseLost = false;
    const subscribers = new Set<DeltaSubscriber>();
    const active = {} as ActiveRun<T>;
    active.controller = controller;
    active.subscribers = subscribers;
    active.heartbeat = setInterval(() => {
      try {
        this.manager.renewLease(runId, this.#ownerInstanceId, this.#leaseDurationMs);
      } catch {
        // owner/CAS 丢失后旧 executor 必须停止；它也不能再获取 commit fence 或写终态。
        leaseLost = true;
        controller.abort();
      }
    }, this.#heartbeatIntervalMs);
    active.heartbeat.unref();
    active.promise = this.#execute(
      running,
      controller,
      subscribers,
      executor,
      () => leaseLost,
    ).finally(() => {
      clearInterval(active.heartbeat);
      if (this.#active.get(runId) === active) this.#active.delete(runId);
      subscribers.clear();
    });
    this.#active.set(runId, active);
    return active.promise;
  }

  subscribe(runId: string, subscriber: DeltaSubscriber): () => void {
    const active = this.#active.get(runId);
    if (!active) return () => {};
    active.subscribers.add(subscriber);
    return () => { active.subscribers.delete(subscriber); };
  }

  async wait(runId: string, signal?: AbortSignal): Promise<TurnJobRunOutcome<T>> {
    const active = this.#active.get(runId);
    if (!active) {
      const job = this.manager.get(runId);
      if (!job) throw new Error('turn job 不存在');
      return { job };
    }
    if (!signal) return active.promise;
    if (signal.aborted) throw abortError();
    return new Promise<TurnJobRunOutcome<T>>((resolve, reject) => {
      const onAbort = (): void => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      void active.promise.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    });
  }

  cancel(runId: string): PublicTurnJob {
    const requested = this.manager.requestCancel(runId);
    if (requested.shouldAbortExecutor) this.#active.get(runId)?.controller.abort();
    return requested.job;
  }

  isExecuting(runId: string): boolean {
    return this.#active.has(runId);
  }

  async #execute(
    record: TurnJobExecutionRecord,
    controller: AbortController,
    subscribers: Set<DeltaSubscriber>,
    executor: Executor<T>,
    leaseLost: () => boolean,
  ): Promise<TurnJobRunOutcome<T>> {
    const runId = record.job.runId;
    let checkpointCreated = false;
    try {
      const result = await executor({
        runId,
        signal: controller.signal,
        record,
        acquireCommitFence: () => this.manager.acquireCommitFence(runId, this.#ownerInstanceId),
        checkpoint: (source) => {
          if (checkpointCreated) throw new Error('turn-checkpoint-already-bound');
          if (record.job.round !== undefined && source.round !== record.job.round) throw new Error('turn-checkpoint-round-mismatch');
          checkpointCreated = true;
          const binding = Object.freeze({ ...source, runId, sessionId: record.job.sessionId, ownerInstanceId: this.#ownerInstanceId });
          let sequence = 0;
          return Object.freeze({
            save: (fragment: string) => {
              this.manager.saveCheckpoint(binding, { sequence: sequence + 1, fragment, ttlMs: 60 * 60 * 1000 });
              sequence++;
            },
            read: () => this.manager.readCheckpoint(binding),
          });
        },
        emitDelta: (delta) => {
          if (typeof delta !== 'string' || delta.length === 0) return;
          for (const subscriber of [...subscribers]) {
            try { subscriber(delta); } catch { /* 单个订阅者不得破坏任务。 */ }
          }
        },
      });
      const latest = this.manager.getExecution(runId);
      if (!latest) throw new Error('turn job 在执行中消失');
      if (!latest.commitFenceAt) throw new Error('executor 未获取持久提交栅栏');
      const succeeded = this.manager.completeFromOutcome(result.outcome);
      return { job: succeeded, value: result.value };
    } catch (error) {
      const latest = this.manager.get(runId);
      if (!latest) throw error;
      if (latest.status === 'succeeded' || latest.status === 'failed' || latest.status === 'cancelled') {
        return { job: latest };
      }
      const cancelled = latest.cancelRequestedAt !== undefined;
      const failureCode = cancelled ? undefined : publicFailureCode(error, leaseLost());
      // Provider and model exceptions can embed prompts, credentials or response
      // text even when truncated. Log only the closed public classification.
      if (!cancelled) {
        // retryable 直接写进日志：排查时最常问的第一句就是「这个错再点一次有用吗」。
        const retryable = failureCode ? !NON_RETRYABLE_FAILURE_CODES.has(failureCode) : true;
        if (failureCode === 'generation_failed')
          console.error('[turn-failure]', runId, failureCode, `diagnostic=${failureDiagnostic(error)}`, `retryable=${retryable}`);
        else if (error instanceof ProviderRegistryError && error.upstreamStatus !== undefined)
          console.error('[turn-failure]', runId, failureCode, `upstreamStatus=${error.upstreamStatus}`,
            ...(error.requestFailureReason ? [`requestFailureReason=${error.requestFailureReason}`] : []),
            `retryable=${retryable}`);
        else console.error('[turn-failure]', runId, failureCode, `retryable=${retryable}`);
      }
      const terminal = this.manager.transition({
        runId,
        expectedVersion: latest.version,
        leaseOwnerInstanceId: this.#ownerInstanceId,
        to: cancelled ? 'cancelled' : 'failed',
        ...(failureCode === undefined ? {} : { publicErrorCode: failureCode }),
      });
      return { job: terminal };
    }
  }
}

import type { ChatCompletionClient } from '../../packages/proxy/public/client.ts';
import { TURN_OPERATION_BUDGET_VERSION, type TurnBudgetModelBinding }
  from '../../packages/agent-policy/public/turn-operation-budget.ts';
import type { TurnBudgetHold, TurnOperationBudgetStore } from './turn-operation-budget-store.ts';
import { BODY_OUTPUT_ACCOUNTING_HEADROOM, createTurnOperationRuntime, type TurnOperationPhase, type TurnOperationRuntimeBinding }
  from './turn-operation-runtime.ts';
import { isPricedDeepseekModel } from './deepseek-rmb-budget.ts';

export type TurnOperationHostBinding = TurnBudgetModelBinding & TurnOperationRuntimeBinding;
export interface TurnOperationHostSnapshot {
  readonly main: TurnOperationHostBinding;
  readonly agent: TurnOperationHostBinding;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostMicrousd: number;
  readonly maxModelCalls: number;
  readonly maxWallMs: number;
  /** Explicit host opt-in; omission retains the historical 300 second ceiling. */
  readonly wallPolicy?: 'extended-600s-v1';
  /** Preserve the pre-existing dialogue/Agent policy; activate only bounded recovery accounting. */
  readonly executionPolicy?: 'recovery-only-v1' | 'deepseek-official-recovery-v1' | 'dialogue-recovery-v1';
  /** Omitted preserves the existing independent schema/content repair limits. */
  readonly repairPolicy?: 'shared-once';
  readonly contextMode?: 'full-original';
  /** Explicitly permit a text-only body; omission keeps the structured tool contract. */
  readonly plainSse?: true;
  readonly holds: Readonly<Record<'compiler' | 'writer' | 'repair' | 'verifier', Omit<TurnBudgetHold, 'holdId'>>>;
}

function isRecoveryOnlyPolicy(policy: TurnOperationHostSnapshot['executionPolicy']): boolean {
  return policy === 'recovery-only-v1' || policy === 'deepseek-official-recovery-v1' || policy === 'dialogue-recovery-v1';
}

/** The legacy direct client does not invoke the Registry's adapter-dispatch fence. */
export function assertTurnOperationProviderTransport(providerSpiEnabled: boolean): void {
  if (providerSpiEnabled !== true) throw new Error('turn-operation-registry-transport-required');
}

/** Never let a caller supply prices lower than (or different from) the active rate card. */
export function assertTurnOperationRates(binding: TurnOperationRuntimeBinding,
  profile: Readonly<{ inputMicrousdPerMillionTokens?: number; outputMicrousdPerMillionTokens?: number }>,
  env: Readonly<Record<string, string | undefined>>): void {
  const hasProfileRates = profile.inputMicrousdPerMillionTokens !== undefined
    || profile.outputMicrousdPerMillionTokens !== undefined;
  const input = hasProfileRates ? profile.inputMicrousdPerMillionTokens : Number(env.JG_HARNESS_INPUT_MICROUSD_PER_MTOK);
  const output = hasProfileRates ? profile.outputMicrousdPerMillionTokens : Number(env.JG_HARNESS_OUTPUT_MICROUSD_PER_MTOK);
  if (!Number.isSafeInteger(input) || Number(input) < 1 || !Number.isSafeInteger(output) || Number(output) < 1
    || binding.inputMicrousdPerMillionTokens !== input || binding.outputMicrousdPerMillionTokens !== output) {
    throw new Error('turn-operation-rate-card-mismatch');
  }
}

/** The caller supplies an exact session scope and fully resolved configuration, never guessed defaults. */
export function createTurnOperationHost(input: {
  readonly store: TurnOperationBudgetStore;
  readonly sessionId: string;
  readonly readSnapshot: () => TurnOperationHostSnapshot;
  readonly readProviderTokens?: (snapshot: TurnOperationHostSnapshot) => readonly [object | undefined, object | undefined];
  /** Host-owned official endpoint and active RMB budget proof, rechecked for the whole run. */
  readonly authorizeOfficialDeepseekRecovery?: () => boolean;
  /** Confirm that full-context dialogue still uses the bound registry route. */
  readonly authorizeDialogueRecovery?: () => boolean;
  readonly nowMs?: () => number;
}) {
  if (typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId === '*'
    || typeof input.readSnapshot !== 'function') throw new Error('turn-operation-host-scope-invalid');
  const sessionId = input.sessionId;
  const readSnapshot = input.readSnapshot;
  const nowMs = input.nowMs ?? Date.now;
  const runtime = createTurnOperationRuntime({ store: input.store, allowedSessionIds: new Set([sessionId]) });
  const active = new Map<string, { operation: ReturnType<typeof runtime.begin>; snapshot: TurnOperationHostSnapshot; deadlineMs: number }>();
  return Object.freeze({
    begin(request: Readonly<{ runId: string; sessionId: string; round: number }>) {
      if (request.sessionId !== sessionId || !request.runId || !Number.isSafeInteger(request.round) || request.round < 1) {
        throw new Error('turn-operation-host-scope-denied');
      }
      const runId = request.runId;
      // Private copy fixes both budget and rates for this run; rereading only detects drift.
      const snapshot = structuredClone(readSnapshot());
      if (snapshot.repairPolicy !== undefined && snapshot.repairPolicy !== 'shared-once') {
        throw new Error('turn-operation-repair-policy-invalid');
      }
      if (snapshot.contextMode !== undefined && snapshot.contextMode !== 'full-original') throw new Error('turn-operation-context-mode-invalid');
      if (snapshot.plainSse !== undefined && (snapshot.plainSse !== true || snapshot.contextMode === 'full-original' || snapshot.executionPolicy !== undefined))
        throw new Error('turn-operation-plain-sse-invalid');
      if (snapshot.wallPolicy !== undefined && snapshot.wallPolicy !== 'extended-600s-v1') throw new Error('turn-operation-wall-policy-invalid');
      const dialogueRecovery = snapshot.executionPolicy === 'dialogue-recovery-v1';
      const legacyRecovery = snapshot.executionPolicy === 'recovery-only-v1';
      const segmentedRecovery = isRecoveryOnlyPolicy(snapshot.executionPolicy);
      const outputHeadroom = dialogueRecovery ? BODY_OUTPUT_ACCOUNTING_HEADROOM : 0;
      const accountedOutputTokens = snapshot.main.maxRequestOutputTokens + outputHeadroom;
      if (snapshot.executionPolicy !== undefined && !isRecoveryOnlyPolicy(snapshot.executionPolicy))
        throw new Error('turn-operation-execution-policy-invalid');
      if (legacyRecovery && (snapshot.contextMode !== 'full-original' || snapshot.repairPolicy !== 'shared-once'))
        throw new Error('turn-operation-recovery-policy-invalid');
      if (snapshot.executionPolicy === 'deepseek-official-recovery-v1'
        && (snapshot.contextMode !== 'full-original' || snapshot.repairPolicy !== 'shared-once'
          || !['builtin.openai', 'builtin.deepseek'].includes(snapshot.main.providerId) || !isPricedDeepseekModel(snapshot.main.modelId)
          || input.authorizeOfficialDeepseekRecovery?.() !== true)) throw new Error('turn-operation-deepseek-recovery-denied');
      if (dialogueRecovery && input.authorizeDialogueRecovery?.() !== true)
        throw new Error('turn-operation-dialogue-recovery-denied');
      if (segmentedRecovery && !legacyRecovery && (snapshot.contextMode !== 'full-original' || snapshot.repairPolicy !== 'shared-once'
        || snapshot.main.maxRequestOutputTokens > 20_000 || snapshot.holds.writer.calls !== 1
        || snapshot.holds.repair.calls !== 2 || snapshot.holds.verifier.calls !== 1 || snapshot.maxModelCalls !== 4
        || snapshot.main.maxRequestInputTokens + accountedOutputTokens + snapshot.main.requestSafetyMarginTokens > snapshot.main.contextWindowTokens
        || snapshot.holds.writer.outputTokens < accountedOutputTokens || snapshot.holds.repair.outputTokens < accountedOutputTokens * 2))
        throw new Error('turn-operation-recovery-reserve-invalid');
      // Legacy recovery never dispatched its verifier. Reassign one call
      // slot while retaining the repair pool's original token and cost caps.
      const { repair, verifier } = snapshot.holds;
      if (legacyRecovery && ![repair, verifier].every(hold =>
        [hold.calls, hold.inputTokens, hold.outputTokens].every(value => Number.isSafeInteger(value) && value > 0)
        && Number.isSafeInteger(hold.costMicrousd) && hold.costMicrousd >= 0))
        throw new Error('turn-operation-recovery-reserve-invalid');
      const holds = legacyRecovery ? { ...snapshot.holds, repair: { ...repair, calls: 2 },
        verifier: { calls: 0, inputTokens: 0, outputTokens: 0, costMicrousd: 0 } } : snapshot.holds;
      const tokens = input.readProviderTokens?.(snapshot);
      if (input.readProviderTokens && (!tokens || !tokens[0] || !tokens[1]))
        throw new Error('turn-operation-provider-binding-unavailable');
      const maxAllowedWallMs = snapshot.wallPolicy === 'extended-600s-v1' ? 600_000 : 300_000;
      if (!Number.isSafeInteger(snapshot.maxWallMs) || snapshot.maxWallMs < 1 || snapshot.maxWallMs > maxAllowedWallMs
        || !Number.isSafeInteger(snapshot.maxModelCalls) || snapshot.maxModelCalls < 1 || snapshot.maxModelCalls > 12) {
        throw new Error('turn-operation-host-ceiling-invalid');
      }
      const fingerprint = JSON.stringify(snapshot);
      const assertCurrent = () => {
        if (snapshot.executionPolicy === 'deepseek-official-recovery-v1'
          && input.authorizeOfficialDeepseekRecovery?.() !== true) throw new Error('turn-operation-deepseek-recovery-denied');
        if (dialogueRecovery && input.authorizeDialogueRecovery?.() !== true)
          throw new Error('turn-operation-dialogue-recovery-denied');
        if (JSON.stringify(readSnapshot()) !== fingerprint) throw new Error('turn-operation-host-configuration-stale');
        if (tokens) {
          const current = input.readProviderTokens!(snapshot);
          if (current[0] !== tokens[0] || current[1] !== tokens[1])
            throw new Error('turn-operation-provider-binding-stale');
        }
      };
      const modelBinding = ({ providerId, modelId, contextWindowTokens, maxRequestInputTokens,
        maxRequestOutputTokens, requestSafetyMarginTokens }: TurnOperationHostBinding): TurnBudgetModelBinding => ({
        providerId, modelId, contextWindowTokens, maxRequestInputTokens, maxRequestOutputTokens, requestSafetyMarginTokens,
      });
      const mainWireBinding = modelBinding(snapshot.main);
      const models = [{ ...mainWireBinding, maxRequestOutputTokens: accountedOutputTokens }];
      if (snapshot.main.providerId !== snapshot.agent.providerId || snapshot.main.modelId !== snapshot.agent.modelId) {
        models.push(modelBinding(snapshot.agent));
      } else if (JSON.stringify(mainWireBinding) !== JSON.stringify(modelBinding(snapshot.agent))) {
        throw new Error('turn-operation-host-model-profile-conflict');
      }
      const deadlineMs = nowMs() + snapshot.maxWallMs;
      if (!Number.isSafeInteger(deadlineMs)) throw new Error('turn-operation-host-deadline-invalid');
      const operation = runtime.begin({ runId, sessionId, bindings: { main: snapshot.main, agent: snapshot.agent },
        readCurrentBinding: (role) => readSnapshot()[role], assertCurrent, holds,
        ...(segmentedRecovery ? { allowBodySegments: true as const } : {}),
        ...(outputHeadroom ? { bodyOutputAccountingHeadroomTokens: outputHeadroom } : {}),
        ...(snapshot.repairPolicy ? { repairPolicy: snapshot.repairPolicy } : {}),
        ...(snapshot.contextMode ? { contextMode: snapshot.contextMode } : {}),
        profile: { version: TURN_OPERATION_BUDGET_VERSION, operationId: runId, modelId: snapshot.main.modelId,
          deadlineMs, contextWindowTokens: snapshot.main.contextWindowTokens,
          maxRequestInputTokens: snapshot.main.maxRequestInputTokens,
          maxRequestOutputTokens: accountedOutputTokens,
          requestSafetyMarginTokens: snapshot.main.requestSafetyMarginTokens,
          totalInputTokens: snapshot.totalInputTokens, totalOutputTokens: snapshot.totalOutputTokens,
          totalCostMicrousd: snapshot.totalCostMicrousd, maxModelCalls: snapshot.maxModelCalls, modelBindings: models } });
      active.set(runId, { operation, snapshot, deadlineMs });
      return Object.freeze({ modelId: operation.modelId, maxOutputTokens: operation.maxOutputTokens,
        ...(snapshot.plainSse ? { plainSse: true as const } : {}),
        ...(isRecoveryOnlyPolicy(snapshot.executionPolicy) ? { recoveryOnly: true as const } : {}),
        ...(segmentedRecovery ? { segmentedRecovery: true as const } : {}),
        ...(legacyRecovery ? { segmentedOutputLimit: Math.min(operation.maxOutputTokens, Math.floor(holds.repair.outputTokens / 2)) } : {}),
        ...(snapshot.wallPolicy === 'extended-600s-v1'
          ? { interactiveTurnWallMs: snapshot.maxWallMs } : {}),
        assertCurrent: operation.assertCurrent,
        end(result: Readonly<{ committed: boolean; aborted: boolean }>) {
          try { operation.end(result); } finally { active.delete(runId); }
        } });
    },
    wrap(runId: string, phase: TurnOperationPhase, client: ChatCompletionClient): ChatCompletionClient {
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      // Recovery-only does not change the existing independent Agent admission,
      // accounting, or fallback policy. Only main prose and its continuation
      // participate in this limited operation's persistent budget.
      if (isRecoveryOnlyPolicy(entry.snapshot.executionPolicy) && phase !== 'body' && phase !== 'body-continuation'
        && phase !== 'body-rate-limit-retry' && phase !== 'body-segment-prose' && phase !== 'body-segment-structure') return client;
      return entry.operation.wrap(phase, client);
    },
    isRecoveryOnly(runId?: string): boolean {
      if (runId === undefined) return isRecoveryOnlyPolicy(readSnapshot().executionPolicy);
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      return isRecoveryOnlyPolicy(entry.snapshot.executionPolicy);
    },
    assertCurrent(runId: string): void {
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      entry.operation.assertCurrent();
    },
    hasRun(runId: string): boolean { return active.has(runId); },
    hasActiveRuns(): boolean { return active.size > 0; },
    compilerBudget(runId: string) {
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      entry.operation.assertCurrent();
      if (entry.snapshot.contextMode === 'full-original') throw new Error('turn-operation-compiler-disabled');
      return Object.freeze({ hold: Object.freeze({ ...entry.snapshot.holds.compiler }),
        binding: Object.freeze({ ...entry.snapshot.agent }), deadlineMs: entry.deadlineMs });
    },
    schemaRepairBudget(runId: string) {
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      entry.operation.assertCurrent();
      return Object.freeze({ hold: Object.freeze({ ...entry.snapshot.holds.repair }),
        binding: Object.freeze({ ...entry.snapshot.main }), deadlineMs: entry.deadlineMs });
    },
    fulfillmentBudget(runId: string, phase: 'requirements' | 'verifier' | 'rewrite' | 'body-repair') {
      const entry = active.get(runId);
      if (!entry) throw new Error('turn-operation-host-run-unavailable');
      entry.operation.assertCurrent();
      const role = phase === 'body-repair' || phase === 'rewrite' ? 'main' : 'agent';
      return Object.freeze({ binding: Object.freeze({ ...entry.snapshot[role] }), deadlineMs: entry.deadlineMs });
    },
  });
}

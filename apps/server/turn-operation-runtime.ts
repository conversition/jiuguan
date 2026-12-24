import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';
import { hasAccountedTurnUsage } from '../../packages/proxy/public/rejected-response.ts';
import { isEmptyLengthLimitedGameTurn } from '../../packages/harness/segmented-turn-recovery.ts';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse, ChatToolArgumentDelta }
  from '../../packages/proxy/public/client.ts';
import { normalizeTurnOperationBudget, type TurnOperationBudgetV3 }
  from '../../packages/agent-policy/public/turn-operation-budget.ts';
import { createTurnOperationBudgetClient } from './turn-operation-budget-client.ts';
import type { TurnBudgetHold, TurnOperationBudgetStore } from './turn-operation-budget-store.ts';

// Some providers count a few tokens beyond the requested output limit on length stops.
export const BODY_OUTPUT_ACCOUNTING_HEADROOM = 8;

export type TurnOperationPhase = 'requirements' | 'compiler' | 'prelude' | 'summary' | 'body' | 'body-continuation'
  | 'body-rate-limit-retry' | 'body-segment-prose' | 'body-segment-structure' | 'schema-repair' | 'body-repair' | 'critic' | 'verifier';
type BindingRole = 'main' | 'agent';

/** Host-owned provider identity and rates; configurationDigest must not contain credentials. */
export interface TurnOperationRuntimeBinding {
  readonly providerId: string;
  readonly modelId: string;
  readonly configurationDigest: string;
  /** Digest of the exact endpoint supplied by the trusted transport owner. */
  readonly providerEndpointDigest?: string;
  readonly inputMicrousdPerMillionTokens: number;
  readonly outputMicrousdPerMillionTokens: number;
}

export interface TurnOperationRuntimeBegin {
  readonly runId: string;
  readonly sessionId: string;
  readonly profile: TurnOperationBudgetV3;
  readonly bindings: Readonly<Record<BindingRole, TurnOperationRuntimeBinding>>;
  /** Called synchronously at reservation and physical-dispatch boundaries. */
  readonly readCurrentBinding: (role: BindingRole) => TurnOperationRuntimeBinding;
  readonly assertCurrent: () => void;
  /** The host must calculate these pools before performing any model call. */
  readonly holds: Readonly<Record<'compiler' | 'writer' | 'repair' | 'verifier', Omit<TurnBudgetHold, 'holdId'>>>;
  /** Optional stricter policy: schema, body repair and critic share a single attempt. */
  readonly repairPolicy?: 'shared-once';
  /** The body may spend its two-slot repair hold on one ordered body split. */
  readonly allowBodySegments?: true;
  /** Already reserved in the main binding and holds. Never sent to the provider. */
  readonly bodyOutputAccountingHeadroomTokens?: number;
  /** Explicitly excludes compiler dispatch for original-only turns. */
  readonly contextMode?: 'full-original';
}

const phaseBindings: Readonly<Record<TurnOperationPhase, BindingRole>> = Object.freeze({
  requirements: 'agent', compiler: 'agent', prelude: 'agent', summary: 'agent', body: 'main',
  'body-continuation': 'main', 'body-rate-limit-retry': 'main', 'body-segment-prose': 'main', 'body-segment-structure': 'main',
  'schema-repair': 'main', 'body-repair': 'main', critic: 'agent', verifier: 'agent',
});
const phaseHolds: Readonly<Partial<Record<TurnOperationPhase, 'compiler' | 'writer' | 'repair' | 'verifier'>>> = Object.freeze({
  compiler: 'compiler', body: 'writer', 'body-continuation': 'repair', 'body-rate-limit-retry': 'repair',
  'body-segment-prose': 'repair', 'body-segment-structure': 'repair',
  'schema-repair': 'repair', 'body-repair': 'repair', critic: 'repair', verifier: 'verifier',
});

function captureBinding(value: TurnOperationRuntimeBinding): TurnOperationRuntimeBinding {
  if (!value || typeof value !== 'object' || typeof value.providerId !== 'string' || !value.providerId
    || typeof value.modelId !== 'string' || !value.modelId
    || typeof value.configurationDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value.configurationDigest)
    || (value.providerEndpointDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(value.providerEndpointDigest))
    || !Number.isSafeInteger(value.inputMicrousdPerMillionTokens) || value.inputMicrousdPerMillionTokens < 1
    || !Number.isSafeInteger(value.outputMicrousdPerMillionTokens) || value.outputMicrousdPerMillionTokens < 1) {
    throw new Error('turn-operation-runtime-binding-invalid');
  }
  return Object.freeze({ providerId: value.providerId, modelId: value.modelId,
    configurationDigest: value.configurationDigest,
    ...(value.providerEndpointDigest === undefined ? {} : { providerEndpointDigest: value.providerEndpointDigest }),
    inputMicrousdPerMillionTokens: value.inputMicrousdPerMillionTokens,
    outputMicrousdPerMillionTokens: value.outputMicrousdPerMillionTokens });
}

function cost(binding: TurnOperationRuntimeBinding, usage: Readonly<{ inputTokens: number; outputTokens: number }>): number {
  const numerator = BigInt(usage.inputTokens) * BigInt(binding.inputMicrousdPerMillionTokens)
    + BigInt(usage.outputTokens) * BigInt(binding.outputMicrousdPerMillionTokens);
  const rounded = (numerator + 999_999n) / 1_000_000n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('turn-operation-runtime-cost-invalid');
  return Number(rounded);
}

function fence(callback: (() => void) | undefined): void {
  if (!callback) return;
  const result: unknown = callback();
  if (result !== undefined) {
    try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch { /* reject all non-void results */ }
    throw new Error('turn-operation-runtime-fence-invalid');
  }
}

/** A host-owned session scope; no model call is performed by this constructor or begin(). */
export function createTurnOperationRuntime(input: {
  readonly store: TurnOperationBudgetStore;
  readonly allowedSessionIds: ReadonlySet<string>;
}) {
  const allowed = new Set(input.allowedSessionIds);
  if (!allowed.size || [...allowed].some((id) => !id || id === '*')) throw new Error('turn-operation-runtime-scope-invalid');
  const active = new Map<string, object>();
  return Object.freeze({
    begin(options: TurnOperationRuntimeBegin) {
      if (!options.runId || !allowed.has(options.sessionId) || options.profile.operationId !== options.runId
        || typeof options.readCurrentBinding !== 'function' || typeof options.assertCurrent !== 'function') {
        throw new Error('turn-operation-runtime-scope-denied');
      }
      if (options.repairPolicy !== undefined && options.repairPolicy !== 'shared-once') {
        throw new Error('turn-operation-repair-policy-invalid');
      }
      if (options.contextMode !== undefined && options.contextMode !== 'full-original') throw new Error('turn-operation-context-mode-invalid');
      const sharedRepair = options.repairPolicy === 'shared-once';
      const allowBodySegments = options.allowBodySegments === true;
      if (options.allowBodySegments !== undefined && (!allowBodySegments || !sharedRepair || options.contextMode !== 'full-original'
        || options.holds.writer.calls !== 1 || options.holds.repair.calls !== 2)) throw new Error('turn-operation-body-segment-policy-invalid');
      const bodyOutputHeadroom = options.bodyOutputAccountingHeadroomTokens ?? 0;
      if (options.bodyOutputAccountingHeadroomTokens !== undefined
        && (!allowBodySegments || bodyOutputHeadroom !== BODY_OUTPUT_ACCOUNTING_HEADROOM))
        throw new Error('turn-operation-output-accounting-headroom-invalid');
      if (active.has(options.runId)) throw new Error('turn-operation-runtime-already-open');
      const runId = options.runId;
      const readCurrentBinding = options.readCurrentBinding;
      const assertCurrent = options.assertCurrent;
      const profile = normalizeTurnOperationBudget(options.profile);
      const bindings = Object.freeze({ main: captureBinding(options.bindings.main), agent: captureBinding(options.bindings.agent) });
      for (const binding of Object.values(bindings)) {
        if (!profile.modelBindings?.some((entry) => entry.providerId === binding.providerId && entry.modelId === binding.modelId)) {
          throw new Error('turn-operation-runtime-profile-binding-mismatch');
        }
      }
      const main = profile.modelBindings!.find((entry) => entry.providerId === bindings.main.providerId
        && entry.modelId === bindings.main.modelId)!;
      const maxWireOutputTokens = main.maxRequestOutputTokens - bodyOutputHeadroom;
      if (maxWireOutputTokens < 1) throw new Error('turn-operation-output-accounting-headroom-invalid');
      const holdIds = ['compiler', 'writer', 'repair', 'verifier'] as const;
      const omittedCompiler = options.contextMode === 'full-original';
      if (omittedCompiler && (!options.holds.compiler || Object.keys(options.holds.compiler).sort().join(',') !== 'calls,costMicrousd,inputTokens,outputTokens'
        || Object.values(options.holds.compiler).some(value => value !== 0))) throw new Error('turn-operation-original-compiler-hold-invalid');
      const omittedVerifier = allowBodySegments && options.holds.verifier.calls === 0
        && options.holds.verifier.inputTokens === 0 && options.holds.verifier.outputTokens === 0 && options.holds.verifier.costMicrousd === 0;
      const holds = holdIds.filter(holdId => !(omittedCompiler && holdId === 'compiler') && !(omittedVerifier && holdId === 'verifier'))
        .map((holdId) => ({ holdId, ...options.holds[holdId] }));
      fence(assertCurrent);
      for (const role of ['main', 'agent'] as const) {
        if (JSON.stringify(captureBinding(readCurrentBinding(role))) !== JSON.stringify(bindings[role])) {
          throw new Error('turn-operation-runtime-binding-stale');
        }
      }
      input.store.createWithHolds(profile, holds);
      const owner = {};
      active.set(runId, owner);
      let ended = false;
      let repairAttemptUsed = false;
      let schemaRepairAttemptUsed = false;
      let rateLimitReceipt: string | undefined;
      let segmentProgress: 'body' | 'eligible' | 'prose-running' | 'prose-settled' | 'finished' = 'body';
      const assertActive = (role: BindingRole) => {
        if (ended || active.get(runId) !== owner) throw new Error('turn-operation-runtime-closed');
        fence(assertCurrent);
        if (JSON.stringify(captureBinding(readCurrentBinding(role))) !== JSON.stringify(bindings[role])) {
          throw new Error('turn-operation-runtime-binding-stale');
        }
      };
      const wrap = (phase: TurnOperationPhase, client: ChatCompletionClient): ChatCompletionClient => {
        if (phase === 'compiler' && omittedCompiler) throw new Error('turn-operation-compiler-disabled');
        if ((phase === 'body-continuation' || phase === 'body-rate-limit-retry') && !sharedRepair) throw new Error('turn-operation-continuation-policy-required');
        const isSegment = phase === 'body-segment-prose' || phase === 'body-segment-structure';
        const isBody = phase === 'body' || phase === 'body-continuation' || phase === 'body-rate-limit-retry';
        const accountingHeadroom = isBody || isSegment ? bodyOutputHeadroom : 0;
        if (isSegment && !allowBodySegments) throw new Error('turn-operation-body-segment-policy-required');
        const role = phaseBindings[phase];
        if (!role) throw new Error('turn-operation-runtime-phase-invalid');
        const binding = bindings[role];
        const invoke = (request: ChatRequest, signal: AbortSignal | undefined, call: ChatProviderCall | undefined,
          work: (wrapped: ChatCompletionClient, guarded: ChatProviderCall, markOutput: () => void) => Promise<ChatResponse>): Promise<ChatResponse> => {
          assertActive(role);
          if (call?.runId !== undefined && call.runId !== runId) throw new Error('turn-operation-runtime-run-mismatch');
          const wireOutputTokens = request.max_tokens;
          const extraBody = request.extraBody ?? {};
          if (allowBodySegments && (isBody || isSegment) && (wireOutputTokens === undefined || wireOutputTokens > maxWireOutputTokens
            || Object.hasOwn(extraBody, 'max_tokens') || Object.hasOwn(extraBody, 'max_completion_tokens')))
            throw new Error('turn-operation-wire-output-limit-exceeded');
          if (isSegment) {
            if (signal?.aborted || call?.runId !== runId || call.sessionId !== options.sessionId
              || call.lane !== 'turn_final' || call.turnOperationPhase !== phase) throw new Error('turn-operation-body-segment-scope-denied');
            if (phase === 'body-segment-prose' && segmentProgress === 'eligible' && !repairAttemptUsed) {
              repairAttemptUsed = true;
              segmentProgress = 'prose-running';
            } else if (phase === 'body-segment-structure' && segmentProgress === 'prose-settled') {
              segmentProgress = 'finished';
            } else throw new Error('turn-operation-body-segment-unverified');
          }
          if (phase === 'body-rate-limit-retry') {
            const digest = `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
            if (!rateLimitReceipt || rateLimitReceipt !== digest) throw new Error('turn-operation-rate-limit-retry-unverified');
            rateLimitReceipt = undefined;
          }
          if (phase === 'schema-repair') {
            if (sharedRepair && repairAttemptUsed) throw new Error('turn-operation-repair-exhausted');
            if (schemaRepairAttemptUsed) throw new Error('turn-operation-schema-repair-exhausted');
            schemaRepairAttemptUsed = true;
            if (sharedRepair) repairAttemptUsed = true;
          }
          if (phase === 'body-repair' || phase === 'body-continuation' || phase === 'body-rate-limit-retry' || phase === 'critic') {
            if (repairAttemptUsed) throw new Error('turn-operation-repair-exhausted');
            repairAttemptUsed = true;
          }
          const wrapped = createTurnOperationBudgetClient({ client, store: input.store, operationId: runId,
            attemptId: randomUUID(), providerId: binding.providerId, modelId: binding.modelId,
            ...(binding.providerEndpointDigest === undefined ? {} : { providerEndpointDigest: binding.providerEndpointDigest }),
            ...(phase === 'body-continuation' ? { bodyContinuation: true } : {}),
            ...(phase === 'body-rate-limit-retry' ? { bodyRateLimitRetry: true } : {}),
            ...(phase === 'verifier' ? { recoveryVerifier: true } : {}),
            ...(allowBodySegments && (isBody || isSegment) ? { accountReportedTotal: true as const } : {}),
            ...(isBody ? { acceptCompletedBodyOverrun: true } : {}),
            ...(accountingHeadroom ? { outputAccountingHeadroomTokens: accountingHeadroom } : {}),
            ...(phaseHolds[phase] ? { holdId: phaseHolds[phase] } : {}),
            estimateCostMicrousd: (usage) => cost(binding, usage) });
          const requestedDeadline = call?.deadlineAt === undefined ? profile.deadlineMs : Date.parse(call.deadlineAt);
          if (!Number.isFinite(requestedDeadline)) throw new Error('turn-operation-runtime-deadline-invalid');
          let dispatchedBodyDigest: string | undefined;
          let emitted = false;
          const guarded: ChatProviderCall = { ...call, runId,
            deadlineAt: new Date(Math.min(profile.deadlineMs, requestedDeadline)).toISOString(),
            beforeDispatch: () => { assertActive(role); fence(call?.beforeDispatch); },
            beforeAdapterDispatch: () => {
              assertActive(role); fence(call?.beforeAdapterDispatch);
              if (phase === 'body' && sharedRepair) {
                dispatchedBodyDigest = `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
              }
            } };
          return work(wrapped, guarded, () => { emitted = true; }).then(
            response => observeSettledResponse(response, emitted, signal),
            error => {
              if (dispatchedBodyDigest && !emitted && !signal?.aborted && error instanceof ProviderRegistryError
                && error.diagnosticCode === 'provider-rate-limited' && error.upstreamStatus === 429) {
                rateLimitReceipt = dispatchedBodyDigest;
              }
              throw error;
            });
        };
        const observeSettledResponse = (response: ChatResponse, emitted: boolean, signal: AbortSignal | undefined): ChatResponse => {
          if (!allowBodySegments || signal?.aborted) return response;
          const hasOutput = Boolean(response.content) || response.toolCalls.length > 0;
          // Only metered BudgetClient responses reach here after both physical
          // fences and settlement, including any unclassified provider tokens.
          if (phase === 'body' && segmentProgress === 'body' && !emitted && isEmptyLengthLimitedGameTurn(response)) {
            const usage = response.usage;
            if (usage && usage.total_tokens > usage.prompt_tokens && hasAccountedTurnUsage(response))
              segmentProgress = 'eligible';
          }
          if (phase === 'body-segment-prose' && segmentProgress === 'prose-running' && hasOutput
            && ['stop', 'tool_calls'].includes(response.finishReason)) segmentProgress = 'prose-settled';
          return response;
        };
        return {
          complete: (request: ChatRequest, signal?: AbortSignal, call?: ChatProviderCall) =>
            invoke(request, signal, call, (wrapped, guarded) => wrapped.complete(request, signal, guarded)),
          stream: async (request: ChatRequest, onDelta: (delta: string) => void,
            onToolArg?: (name: string, argsDelta: string, delta?: ChatToolArgumentDelta) => void,
            signal?: AbortSignal, call?: ChatProviderCall) =>
            invoke(request, signal, call, (wrapped, guarded, markOutput) => wrapped.stream(request,
              delta => { markOutput(); onDelta(delta); },
              (name, delta, meta) => { markOutput(); onToolArg?.(name, delta, meta); }, signal, guarded)),
          ...(client.capabilities ? { capabilities: client.capabilities.bind(client) } : {}),
          modelName: () => binding.modelId,
          ...(client.listModels ? { listModels: client.listModels.bind(client) } : {}),
        };
      };
      return Object.freeze({
        modelId: bindings.main.modelId,
        maxOutputTokens: maxWireOutputTokens,
        wrap,
        assertCurrent: () => { assertActive('main'); assertActive('agent'); },
        releaseHold(hold: 'compiler' | 'writer' | 'repair' | 'verifier') {
          assertActive('main');
          if (!holdIds.includes(hold)) throw new Error('turn-operation-runtime-hold-invalid');
          if (hold === 'compiler' && omittedCompiler) throw new Error('turn-operation-compiler-disabled');
          input.store.releaseHold(runId, hold);
        },
        end(_result: { readonly committed: boolean; readonly aborted: boolean }) {
          if (ended) throw new Error('turn-operation-runtime-closed');
          try { input.store.end(runId); }
          finally {
            ended = true;
            if (active.get(runId) === owner) active.delete(runId);
          }
        },
      });
    },
  });
}

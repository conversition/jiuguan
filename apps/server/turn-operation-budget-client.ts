import { createHash } from 'node:crypto';
import { ProviderContentFilteredError } from '../../packages/proxy/public/client.ts';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse, ChatToolArgumentDelta }
  from '../../packages/proxy/public/client.ts';
import { estimateAdmittedRequestInputTokens } from './admitted-model-gateway.ts';
import { estimateTokens } from '../../packages/prompt/public/assembly.ts';
import { retainBudgetRejectedResponse, markAcceptedBudgetOverrun, markReconciledTurnUsage } from '../../packages/proxy/public/rejected-response.ts';
import type { TurnOperationBudgetStore, TurnBudgetUsage } from './turn-operation-budget-store.ts';
import { isPricedDeepseekModel } from './deepseek-rmb-budget.ts';

const OFFICIAL_DEEPSEEK_ENDPOINT_DIGESTS: ReadonlySet<string> = new Set(
  ['https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/']
    .map(value => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`),
);

export interface TurnOperationBudgetClientOptions {
  readonly client: ChatCompletionClient;
  readonly store: TurnOperationBudgetStore;
  readonly operationId: string;
  /** Unique for this physical attempt; construct another wrapper for another attempt. */
  readonly attemptId: string;
  readonly modelId: string;
  /** Required when the parent operation freezes multiple provider/model bindings. */
  readonly providerId?: string;
  /** Endpoint fingerprint captured by the trusted transport owner. */
  readonly providerEndpointDigest?: string;
  readonly holdId?: string;
  /** Host-only phase marker; never forwarded to provider payloads. */
  readonly bodyContinuation?: boolean;
  readonly bodyRateLimitRetry?: boolean;
  readonly recoveryVerifier?: boolean;
  /** Debit the full reported total even if the relay omits tokens from its breakdown. */
  readonly accountReportedTotal?: true;
  /** Authorized extra settlement capacity for the same unmodified wire request. */
  readonly outputAccountingHeadroomTokens?: number;
  /** A completed body response is already paid for; keep it available for normal validation. */
  readonly acceptCompletedBodyOverrun?: boolean;
  /** Price both reserved and actual tokens against the same frozen provider rates. */
  readonly estimateCostMicrousd: (usage: Readonly<{ inputTokens: number; outputTokens: number }>) => number;
}

function usageOf(usage: ChatResponse['usage']): { inputTokens: number; outputTokens: number } {
  if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
    || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
    || !Number.isSafeInteger(usage.total_tokens)
    || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
    throw new Error('turn-operation-provider-usage-invalid');
  }
  for (const value of [usage.cached_input_tokens, usage.cache_write_tokens, usage.reasoning_tokens]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error('turn-operation-provider-usage-invalid');
    }
  }
  return { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens };
}

/** One wrapper is bound to one attempt. It never mutates the request or substitutes a model. */
export function createTurnOperationBudgetClient(options: TurnOperationBudgetClientOptions): ChatCompletionClient {
  if (!options.operationId || !options.attemptId || !options.modelId
    || (options.providerId !== undefined && !options.providerId)
    || (options.providerEndpointDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(options.providerEndpointDigest))
    || typeof options.estimateCostMicrousd !== 'function') {
    throw new TypeError('turn-operation-client-binding-invalid');
  }
  const outputHeadroom = options.outputAccountingHeadroomTokens ?? 0;
  if (!Number.isSafeInteger(outputHeadroom) || outputHeadroom < 0)
    throw new TypeError('turn-operation-output-accounting-headroom-invalid');
  let used = false;
  const price = (usage: Readonly<{ inputTokens: number; outputTokens: number }>): TurnBudgetUsage => {
    const costMicrousd = options.estimateCostMicrousd(usage);
    if (!Number.isSafeInteger(costMicrousd) || costMicrousd < 0) throw new Error('turn-operation-cost-invalid');
    return { ...usage, costMicrousd };
  };
  const invoke = async (
    request: ChatRequest, signal: AbortSignal | undefined, call: ChatProviderCall | undefined,
    dispatch: (actual: ChatRequest, effective: ChatProviderCall) => Promise<ChatResponse>,
  ): Promise<ChatResponse> => {
    if (used) throw new Error('turn-operation-attempt-reused');
    used = true;
    if (signal?.aborted) throw new Error('turn-operation-call-aborted');
    if (request.model !== options.modelId) throw new Error('turn-operation-model-mismatch');
    if (!Number.isSafeInteger(request.max_tokens) || request.max_tokens! < 1) throw new Error('turn-operation-output-limit-required');
    const actual = structuredClone(request);
    const requestDigest = `sha256:${createHash('sha256').update(JSON.stringify(actual)).digest('hex')}`;
    // The token estimator counts message bodies but not every provider's framing.
    // Reserve conservative framing headroom because actual input usage must not
    // silently overspend the operation's remaining capacity.
    const estimated = estimateAdmittedRequestInputTokens(actual);
    let inputTokens = estimated + Math.max(64, Math.ceil(estimated * 0.05)) + actual.messages.length * 8;
    if ((options.providerId === 'builtin.deepseek' || options.providerId === 'builtin.openai')
      && isPricedDeepseekModel(options.modelId) && options.providerEndpointDigest !== undefined
      && OFFICIAL_DEEPSEEK_ENDPOINT_DIGESTS.has(options.providerEndpointDigest)) {
      // Official DeepSeek adds model/provider tool framing not represented in
      // message-content estimates. Reserve it before dispatch; do not alter
      // the request or relax post-call usage enforcement. This is deliberately
      // scoped to the host's official DeepSeek provider identity.
      const whole = estimateTokens(JSON.stringify({ messages: actual.messages, tools: actual.tools ?? [],
        tool_choice: actual.tool_choice ?? null }));
      const base = Math.max(estimated, whole);
      inputTokens = base + Math.max(64, Math.ceil(base * 0.10)) + 512
        + actual.messages.length * 32 + (actual.tools?.length ?? 0) * 128;
    }
    const reservation = price({ inputTokens, outputTokens: actual.max_tokens! + outputHeadroom });
    const budgetReservation = { attemptId: options.attemptId, requestDigest, modelId: options.modelId,
      ...(options.providerId === undefined ? {} : { providerId: options.providerId }), ...reservation };
    if (options.bodyRateLimitRetry) {
      if (options.holdId !== 'repair') throw new Error('turn-operation-rate-limit-hold-invalid');
      options.store.reserveRateLimitRetry(options.operationId, budgetReservation);
    } else if (options.bodyContinuation) {
      if (options.holdId !== 'repair') throw new Error('turn-operation-continuation-hold-invalid');
      options.store.reserveContinuation(options.operationId, budgetReservation);
    } else if (options.recoveryVerifier) {
      if (options.holdId !== 'verifier') throw new Error('turn-operation-verifier-hold-invalid');
      options.store.reserveRecoveryVerifier(options.operationId, budgetReservation);
    } else if (options.holdId) options.store.reserveFromHold(options.operationId, options.holdId, budgetReservation);
    else options.store.reserve(options.operationId, budgetReservation);
    if (signal?.aborted) {
      options.store.release(options.operationId, options.attemptId);
      throw new Error('turn-operation-call-aborted');
    }
    let dispatched = false;
    let fenceRejected = false;
    let adapterFenceEntered = false;
    const assertRequestDigest = () => {
      if (`sha256:${createHash('sha256').update(JSON.stringify(actual)).digest('hex')}` !== requestDigest) {
        throw new Error('turn-operation-request-mutated');
      }
    };
    const effective = Object.freeze({ ...call, maxTransportAttempts: 1, beforeDispatch: () => {
      try {
        if (dispatched) throw new Error('turn-operation-duplicate-dispatch');
        if (signal?.aborted) throw new Error('turn-operation-call-aborted');
        const result: unknown = call?.beforeDispatch?.();
        if (result !== undefined) {
          try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch { /* reject non-Promise thenables too */ }
          throw new Error('turn-operation-dispatch-fence-invalid');
        }
        assertRequestDigest();
        options.store.markDispatched(options.operationId, options.attemptId, options.bodyRateLimitRetry ? 'rate-limit-retry' : options.bodyContinuation ? 'continuation' : options.recoveryVerifier ? 'verifier' : undefined);
        dispatched = true;
      } catch (error) {
        if (!dispatched) fenceRejected = true;
        throw error;
      }
    }, beforeAdapterDispatch: () => {
      if (!dispatched || adapterFenceEntered) throw new Error('turn-operation-adapter-fence-invalid');
      adapterFenceEntered = true;
      if (signal?.aborted) throw new Error('turn-operation-call-aborted');
      assertRequestDigest();
      const result: unknown = call?.beforeAdapterDispatch?.();
      if (result !== undefined) {
        try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch { /* reject non-Promise values too */ }
        throw new Error('turn-operation-adapter-fence-invalid');
      }
      // The caller's host fence must not mutate the already-accounted request.
      assertRequestDigest();
    } });
    let response: ChatResponse;
    try { response = await dispatch(actual, effective); }
    catch (error) {
      if (dispatched) options.store.markUnknown(options.operationId, options.attemptId);
      else if (fenceRejected) options.store.release(options.operationId, options.attemptId);
      else options.store.markPossiblyDispatched(options.operationId, options.attemptId);
      throw error;
    }
    if (!dispatched) {
      // A delegate that resolves without invoking the required fence may have
      // sent a request already. Retain its full reservation and reject it.
      options.store.markPossiblyDispatched(options.operationId, options.attemptId);
      throw new Error('turn-operation-dispatch-fence-missing');
    }
    if (!adapterFenceEntered) {
      options.store.markUnknown(options.operationId, options.attemptId);
      throw new Error('turn-operation-adapter-fence-missing');
    }
    const contentFiltered = effective.lane === 'turn_final' && response.finishReason === 'content_filter';
    const completedTurnPayload = ['stop', 'tool_calls'].includes(response.finishReason)
      && response.toolCalls.length === 1 && (response.toolCalls[0]?.name === 'game_turn'
        || (options.bodyContinuation && response.toolCalls[0]?.name === 'continue_game_turn'));
    let usage: TurnBudgetUsage;
    let unclassified = 0;
    try {
      const reported = usageOf(response.usage);
      unclassified = options.accountReportedTotal ? response.usage!.total_tokens - reported.inputTokens - reported.outputTokens : 0;
      usage = price({ inputTokens: reported.inputTokens, outputTokens: reported.outputTokens + unclassified });
      if (unclassified > 0) {
        // Keep the raw provider breakdown intact. Bound the cost even if the input rate is higher.
        const inputPriced = price({ inputTokens: reported.inputTokens + unclassified, outputTokens: reported.outputTokens });
        usage = { ...usage, costMicrousd: Math.max(inputPriced.costMicrousd, usage.costMicrousd) };
        console.info(`[正文用量] 上游未分项=${unclassified} / completion=${reported.outputTokens} / 计入输出预算=${usage.outputTokens}`);
      }
    }
    catch (error) {
      options.store.markUnknown(options.operationId, options.attemptId);
      if (contentFiltered && error instanceof Error && error.message === 'turn-operation-provider-usage-invalid')
        throw new ProviderContentFilteredError();
      if (options.accountReportedTotal && effective.lane === 'turn_final' && response.usage == null && completedTurnPayload) {
        // Local and third-party providers may omit usage. Keep the full reservation;
        // a candidate already returned can still pass the usual turn validation.
        console.info('[正文用量] 服务方未回报用量，保留本次完整预留，继续校验已返回的回合');
        return response;
      }
      throw error;
    }
    try { options.store.settle(options.operationId, options.attemptId, usage); }
    catch (error) {
      if (error instanceof Error && error.message === 'turn-operation-usage-exceeded') {
        // The overrun is already recorded. Do not retain a filtered candidate as a private response.
        if (contentFiltered) throw new ProviderContentFilteredError();
        if (options.acceptCompletedBodyOverrun && completedTurnPayload) {
          // settle() has durably recorded actual usage and exhausted the operation.
          // No additional request can reserve from it; normal response validation still applies.
          markAcceptedBudgetOverrun(response);
          console.warn(`[预算超额] 实际用量 input=${usage.inputTokens} / output=${usage.outputTokens}；已记账，继续校验已完成正文`);
          return response;
        }
        retainBudgetRejectedResponse(error, response);
      }
      throw error;
    }
    if (contentFiltered) throw new ProviderContentFilteredError();
    if (unclassified > 0) markReconciledTurnUsage(response);
    return response;
  };
  return {
    complete: (request, signal, call) => invoke(request, signal, call,
      (actual, effective) => options.client.complete(actual, signal, effective)),
    stream: (request, onDelta, onToolArg, signal, call) => invoke(request, signal, call,
      (actual, effective) => options.client.stream(actual, onDelta,
        onToolArg as ((name: string, argsDelta: string, delta?: ChatToolArgumentDelta) => void) | undefined,
        signal, effective)),
    ...(options.client.capabilities ? { capabilities: options.client.capabilities.bind(options.client) } : {}),
    ...(options.client.modelName ? { modelName: options.client.modelName.bind(options.client) } : {}),
    ...(options.client.listModels ? { listModels: options.client.listModels.bind(options.client) } : {}),
  };
}

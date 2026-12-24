import { createHash, randomUUID } from 'node:crypto';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse, ChatToolArgumentDelta }
  from '../../packages/proxy/public/client.ts';
import { ProviderRegistryError, providerFailureDiagnosticCode } from '../../packages/proxy/public/provider-runtime.ts';
import { isEmptyLengthLimitedGameTurn } from '../../packages/harness/segmented-turn-recovery.ts';
import { readMeteredTurnResponse } from './text-turn-response.ts';
import { DeepseekRmbBudgetError, DeepseekRmbBudgetStore, isPricedDeepseekModel } from './deepseek-rmb-budget.ts';
import type { DeepseekTurnRecoveryCoordinator } from './deepseek-turn-recovery-coordinator.ts';

export interface DeepseekMainBinding {
  readonly providerId: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly generation: number;
  readonly registryToken: object;
}
type Recovery = { readonly attemptId: string; readonly requestDigest: string;
  readonly phase: NonNullable<ChatProviderCall['turnOperationPhase']> };

/**
 * Install inside the TurnOperation wrapper and outside its arbitrated Provider
 * transport. One instance is scoped to one session and shares its durable run
 * ledger with other guarded DeepSeek consumers; it never grants dispatch itself.
 */
export function createDeepseekMainRmbClient(input: {
  readonly sessionId: string;
  readonly client: ChatCompletionClient;
  readonly store: DeepseekRmbBudgetStore;
  readonly readBinding: () => DeepseekMainBinding;
  readonly recoveryCoordinator?: DeepseekTurnRecoveryCoordinator;
  readonly onNormalExceeded?: (amountMicroCny: number) => void;
}): ChatCompletionClient {
  if (!input.sessionId || typeof input.readBinding !== 'function') throw new Error('deepseek-main-rmb-scope-invalid');
  const binding = input.readBinding();
  const assertBinding = () => {
    const current = input.readBinding();
    let url: URL;
    try { url = new URL(current.baseUrl); } catch { throw new Error('deepseek-main-rmb-binding-invalid'); }
    if (url.protocol !== 'https:' || url.hostname !== 'api.deepseek.com' || url.port || url.username || url.password
      || !['/', '/v1', '/v1/'].includes(url.pathname) || url.search || url.hash
      || !isPricedDeepseekModel(current.model) || !['builtin.openai', 'builtin.deepseek'].includes(current.providerId)
      || !current.registryToken || current.providerId !== binding.providerId || current.model !== binding.model
      || current.baseUrl !== binding.baseUrl || current.generation !== binding.generation
      || current.registryToken !== binding.registryToken) throw new Error('deepseek-main-rmb-binding-invalid');
  };
  assertBinding();
  const recovery = new Map<string, Recovery>();
  const invoke = async (transport: 'stream' | 'complete', request: ChatRequest, onDelta: (delta: string) => void,
    onToolArg: ((name: string, argsDelta: string, delta?: ChatToolArgumentDelta) => void) | undefined,
    signal: AbortSignal | undefined, call: ChatProviderCall | undefined): Promise<ChatResponse> => {
    if (signal?.aborted) throw new Error('deepseek-main-rmb-cancelled');
    assertBinding();
    const runId = call?.runId;
    if (!runId || call?.sessionId !== input.sessionId || call.lane !== 'turn_final'
      || request.model !== binding.model || !Number.isSafeInteger(request.max_tokens) || request.max_tokens! < 1)
      throw new Error('deepseek-main-rmb-request-invalid');
    const digest = () => `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    const requestDigest = digest();
    const phase = call.turnOperationPhase;
    const previous = recovery.get(runId);
    if (phase && (previous?.phase !== phase || (phase === 'body-rate-limit-retry' && previous.requestDigest !== requestDigest)))
      throw new Error('deepseek-main-rmb-recovery-unverified');
    if (!phase && previous) throw new Error('deepseek-main-rmb-recovery-required');
    // UTF-8 payload bytes plus provider framing conservatively cover common
    // tokenizers; provider usage remains authoritative and an overrun freezes
    // the run. It is not a mathematical bound on unreported provider framing.
    const inputTokens = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools ?? [],
      tool_choice: request.tool_choice ?? null }), 'utf8') + 2048;
    input.store.begin(runId);
    const agentAttemptId = !phase && input.store.snapshot(runId).unknownCalls > 0
      ? input.recoveryCoordinator?.takeAgent429(runId, input.sessionId, binding) ?? null : null;
    const attemptId = `${phase ? 'main-recovery:' : agentAttemptId ? 'main-after-agent-429:' : 'main:'}${randomUUID()}`;
    const fields = { runId, attemptId, model: binding.model, requestDigest, inputTokens, outputTokens: request.max_tokens! };
    let usedUnknownRecovery = false;
    let reservation;
    if (agentAttemptId) {
      reservation = input.store.reserveMainAfterAgent429({ ...fields, previousAttemptId: agentAttemptId });
    } else if ((phase === 'body-continuation' || phase === 'body-rate-limit-retry') && previous && input.store.snapshot(runId).unknownCalls > 0) {
      reservation = input.store.reserveMainRecovery({ ...fields, previousAttemptId: previous.attemptId,
        identicalRequest: phase === 'body-rate-limit-retry' });
      usedUnknownRecovery = true;
    } else reservation = input.store.reserve(fields);
    if (phase) recovery.delete(runId);
    if (reservation.aboveNormal) { try { input.onNormalExceeded?.(input.store.snapshot(runId).committedMicroCny); } catch { /* logging only */ } }
    let dispatched = false, adapterEntered = false, emitted = false, emittedText = false, validTool = true;
    let localBudgetFailure: DeepseekRmbBudgetError | undefined;
    let toolName = '', toolId: string | undefined;
    const fence = (fn: (() => void) | undefined) => {
      assertBinding();
      if (signal?.aborted || digest() !== requestDigest) throw new Error('deepseek-main-rmb-request-stale');
      const result: unknown = fn?.();
      if (result !== undefined) throw new Error('deepseek-main-rmb-fence-invalid');
      if (digest() !== requestDigest) throw new Error('deepseek-main-rmb-request-stale');
    };
    const guarded: ChatProviderCall = { ...call, maxTransportAttempts: 1,
      beforeDispatch: () => fence(call.beforeDispatch),
      beforeAdapterDispatch: () => {
        if (adapterEntered) throw new Error('deepseek-main-rmb-attempt-reused');
        adapterEntered = true;
        try {
          fence(call.beforeAdapterDispatch);
          if (agentAttemptId) input.store.dispatchMainAfterAgent429(runId, attemptId, agentAttemptId);
          else if (usedUnknownRecovery) input.store.dispatchMainRecovery(runId, attemptId, previous!.attemptId);
          else input.store.dispatch(runId, attemptId);
        } catch (error) { if (error instanceof DeepseekRmbBudgetError) localBudgetFailure = error; throw error; }
        dispatched = true;
      } };
    let response: ChatResponse;
    try {
      response = transport === 'complete' ? await input.client.complete(request, signal, guarded)
        : await input.client.stream(request, delta => { emitted = true; if (delta) emittedText = true; onDelta(delta); },
        (name, delta, metadata) => { emitted = true;
          if (!metadata || metadata.index !== 0 || (metadata.id && toolId && metadata.id !== toolId)
            || (name && !'game_turn'.startsWith(name))) validTool = false;
          if (metadata?.id) toolId = metadata.id; if (name) toolName = name;
          onToolArg?.(name, delta, metadata);
        }, signal, guarded);
    } catch (error) {
      if (dispatched) input.store.unknown(runId, attemptId);
      else if (adapterEntered) input.store.release(runId, attemptId);
      else {
        if (agentAttemptId) input.store.dispatchMainAfterAgent429(runId, attemptId, agentAttemptId);
        else if (usedUnknownRecovery) input.store.dispatchMainRecovery(runId, attemptId, previous!.attemptId);
        else input.store.dispatch(runId, attemptId);
        input.store.unknown(runId, attemptId);
      }
      if (!phase && dispatched && !signal?.aborted) {
        if (!emitted && error instanceof ProviderRegistryError && error.diagnosticCode === 'provider-rate-limited' && error.upstreamStatus === 429)
          recovery.set(runId, { attemptId, requestDigest, phase: 'body-rate-limit-retry' });
        else if (emitted && !emittedText && validTool && toolName === 'game_turn'
          && ['provider-timeout', 'provider-stream-incomplete', 'provider-stream-failed', 'provider-transport-failed'].includes(providerFailureDiagnosticCode(error)))
          recovery.set(runId, { attemptId, requestDigest, phase: 'body-continuation' });
      }
      throw localBudgetFailure ?? error;
    }
    if (!dispatched) {
      input.store.dispatch(runId, attemptId); input.store.unknown(runId, attemptId);
      throw new Error('deepseek-main-rmb-adapter-fence-missing');
    }
    const usage = response.usage;
    if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
      || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
      || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
      input.store.unknown(runId, attemptId); throw new Error('deepseek-main-rmb-usage-unknown');
    }
    // Every registered tariff charges more for output. Count unclassified usage
    // at that rate before granting a new physical call, keeping the raw response intact.
    input.store.settle(runId, attemptId, usage.prompt_tokens, usage.total_tokens - usage.prompt_tokens);
    assertBinding();
    const turn = readMeteredTurnResponse(request, response);
    if (!signal?.aborted && !phase && turn.finishReason === 'length') {
      if (!emitted && isEmptyLengthLimitedGameTurn(turn) && usage.total_tokens > usage.prompt_tokens)
        recovery.set(runId, { attemptId, requestDigest, phase: 'body-segment-prose' });
      else if (!turn.content && turn.toolCalls.length === 1 && turn.toolCalls[0]?.name === 'game_turn'
        && turn.toolCalls[0].arguments.trim())
        recovery.set(runId, { attemptId, requestDigest, phase: 'body-continuation' });
    } else if (!signal?.aborted && phase === 'body-segment-prose' && ['stop', 'tool_calls'].includes(turn.finishReason)
      && !turn.content && turn.toolCalls.length === 1 && turn.toolCalls[0]?.name === 'begin_game_turn_segment') {
      recovery.set(runId, { attemptId, requestDigest, phase: 'body-segment-structure' });
    }
    return response;
  };
  return { stream: (request, onDelta, onToolArg, signal, call) => invoke('stream', request, onDelta, onToolArg, signal, call),
    complete: (request, signal, call) => invoke('complete', request, () => {}, undefined, signal, call),
    ...(input.client.modelName ? { modelName: input.client.modelName.bind(input.client) } : {}),
    ...(input.client.capabilities ? { capabilities: input.client.capabilities.bind(input.client) } : {}),
    ...(input.client.listModels ? { listModels: input.client.listModels.bind(input.client) } : {}) };
}

import { createHash, randomUUID } from 'node:crypto';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse, ChatToolArgumentDelta }
  from '../../packages/proxy/public/client.ts';
import { DeepseekRmbBudgetError, DeepseekRmbBudgetStore, isPricedDeepseekModel } from './deepseek-rmb-budget.ts';
import type { DeepseekMainBinding } from './deepseek-main-rmb-client.ts';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';
import type { DeepseekTurnRecoveryCoordinator } from './deepseek-turn-recovery-coordinator.ts';

/**
 * Agent-side counterpart to the guarded body client. The composition root
 * must resolve an owning, persisted turn for every call and must install this
 * before the Registry adapter fence. No raw content or credentials are stored.
 */
export function createDeepseekAgentTurnRmbClient(input: {
  readonly client: ChatCompletionClient;
  readonly store: DeepseekRmbBudgetStore;
  readonly readBinding: () => DeepseekMainBinding;
  readonly resolveTurn: (call: ChatProviderCall) => Readonly<{ runId: string; sessionId: string }> | null;
  readonly recoveryCoordinator?: DeepseekTurnRecoveryCoordinator;
  readonly onNormalExceeded?: (amountMicroCny: number) => void;
}): ChatCompletionClient {
  if (typeof input.readBinding !== 'function' || typeof input.resolveTurn !== 'function') throw new Error('deepseek-turn-rmb-scope-invalid');
  const invoke = async (request: ChatRequest, signal: AbortSignal | undefined, call: ChatProviderCall | undefined,
    dispatch: (guarded: ChatProviderCall, markOutput: () => void) => Promise<ChatResponse>): Promise<ChatResponse> => {
    if (!call || signal?.aborted) throw new Error('deepseek-turn-rmb-scope-invalid');
    const binding = input.readBinding();
    const owner = input.resolveTurn(call);
    if (!owner?.runId || !owner.sessionId || (call.runId !== owner.runId && call.parentRunId !== owner.runId))
      throw new Error('deepseek-turn-rmb-scope-invalid');
    const assertBinding = () => {
      const current = input.readBinding(); const currentOwner = input.resolveTurn(call);
      let url: URL;
      try { url = new URL(current.baseUrl); } catch { throw new Error('deepseek-turn-rmb-binding-invalid'); }
      if (url.protocol !== 'https:' || url.hostname !== 'api.deepseek.com' || url.port || url.username || url.password
        || !['/', '/v1', '/v1/'].includes(url.pathname) || url.search || url.hash
        || !isPricedDeepseekModel(current.model) || !['builtin.openai', 'builtin.deepseek'].includes(current.providerId)
        || !current.registryToken || current.providerId !== binding.providerId || current.model !== binding.model
        || current.baseUrl !== binding.baseUrl || current.generation !== binding.generation
        || current.registryToken !== binding.registryToken || !currentOwner
        || currentOwner.runId !== owner.runId || currentOwner.sessionId !== owner.sessionId)
        throw new Error('deepseek-turn-rmb-binding-invalid');
    };
    assertBinding();
    if ((request.model !== undefined && request.model !== binding.model)
      || !Number.isSafeInteger(request.max_tokens) || request.max_tokens! < 1) throw new Error('deepseek-turn-rmb-request-invalid');
    const hash = () => `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    const requestDigest = hash(), attemptId = `agent:${randomUUID()}`;
    const inputTokens = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools ?? [],
      tool_choice: request.tool_choice ?? null }), 'utf8') + 2048;
    input.store.begin(owner.runId);
    const reservation = input.store.reserve({ runId: owner.runId, attemptId, model: binding.model,
      requestDigest, inputTokens, outputTokens: request.max_tokens! });
    if (reservation.aboveNormal) { try { input.onNormalExceeded?.(input.store.snapshot(owner.runId).committedMicroCny); } catch { /* diagnostics only */ } }
    let dispatched = false, adapterEntered = false, emitted = false;
    let localBudgetFailure: DeepseekRmbBudgetError | undefined;
    const fence = (callback: (() => void) | undefined) => {
      assertBinding();
      if (signal?.aborted || hash() !== requestDigest) throw new Error('deepseek-turn-rmb-request-stale');
      const result: unknown = callback?.();
      if (result !== undefined || hash() !== requestDigest) throw new Error('deepseek-turn-rmb-fence-invalid');
    };
    const guarded: ChatProviderCall = { ...call, maxTransportAttempts: 1,
      beforeDispatch: () => fence(call.beforeDispatch),
      beforeAdapterDispatch: () => {
        if (adapterEntered) throw new Error('deepseek-turn-rmb-attempt-reused');
        adapterEntered = true;
        try { fence(call.beforeAdapterDispatch); input.store.dispatch(owner.runId, attemptId); }
        catch (error) { if (error instanceof DeepseekRmbBudgetError) localBudgetFailure = error; throw error; }
        dispatched = true;
      } };
    let response: ChatResponse;
    try { response = await dispatch(guarded, () => { emitted = true; }); }
    catch (error) {
      if (dispatched) input.store.unknown(owner.runId, attemptId);
      else if (adapterEntered) input.store.release(owner.runId, attemptId);
      else { input.store.dispatch(owner.runId, attemptId); input.store.unknown(owner.runId, attemptId); }
      if (dispatched && !emitted && !signal?.aborted && error instanceof ProviderRegistryError
        && error.diagnosticCode === 'provider-rate-limited' && error.upstreamStatus === 429 && input.recoveryCoordinator) {
        try { assertBinding(); input.recoveryCoordinator.recordAgent429({ runId: owner.runId,
          sessionId: owner.sessionId, attemptId, binding }); } catch { /* no receipt means fail-closed */ }
      }
      throw localBudgetFailure ?? error;
    }
    if (!dispatched) { input.store.dispatch(owner.runId, attemptId); input.store.unknown(owner.runId, attemptId);
      throw new Error('deepseek-turn-rmb-adapter-fence-missing'); }
    const usage = response.usage;
    if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
      || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
      || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
      input.store.unknown(owner.runId, attemptId); throw new Error('deepseek-turn-rmb-usage-unknown');
    }
    input.store.settle(owner.runId, attemptId, usage.prompt_tokens, usage.total_tokens - usage.prompt_tokens);
    assertBinding();
    return response;
  };
  return {
    complete: (request, signal, call) => invoke(request, signal, call, guarded => input.client.complete(request, signal, guarded)),
    stream: (request, onDelta, onToolArg, signal, call) => invoke(request, signal, call,
      (guarded, markOutput) => input.client.stream(request, delta => { markOutput(); onDelta(delta); },
        (name, delta, meta) => { markOutput(); (onToolArg as ((name: string, delta: string, meta?: ChatToolArgumentDelta) => void) | undefined)?.(name, delta, meta); }, signal, guarded)),
    ...(input.client.modelName ? { modelName: input.client.modelName.bind(input.client) } : {}),
    ...(input.client.capabilities ? { capabilities: input.client.capabilities.bind(input.client) } : {}),
    ...(input.client.listModels ? { listModels: input.client.listModels.bind(input.client) } : {}),
  };
}

import { createHash, randomUUID } from 'node:crypto';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse, ChatToolArgumentDelta } from '../../packages/proxy/public/client.ts';
import { estimateAdmittedRequestInputTokens } from './admitted-model-gateway.ts';
import { DeepseekRmbBudgetError, DeepseekRmbBudgetStore } from './deepseek-rmb-budget.ts';

/** Host must derive these fields from the actual persisted maintenance and turn jobs. */
export interface DeepseekParentAuthority {
  readonly maintenanceRunId: string;
  readonly taskKind: string;
  readonly trigger: string;
  readonly parentRunId: string;
  readonly sessionId: string;
  readonly parentStatus: string;
}

/**
 * Post-turn NPC only: a persistent parent run budget survives the foreground
 * operation. The host must supply a real DB-backed authority reader and a
 * synchronous exact official-provider binding fence at the adapter boundary.
 * This wrapper is deliberately not automatically installed on arbitrary clients.
 */
export function createDeepseekRmbClient(input: {
  readonly client: ChatCompletionClient;
  readonly store: DeepseekRmbBudgetStore;
  readonly parentRunId: string;
  readonly maintenanceRunId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly readAuthority: () => DeepseekParentAuthority;
  readonly assertOfficialBinding: () => void;
  readonly onNormalExceeded?: (reservedMicroCny: number) => void;
}): ChatCompletionClient {
  if (!input.parentRunId || !input.maintenanceRunId || !input.sessionId
    || typeof input.readAuthority !== 'function' || typeof input.assertOfficialBinding !== 'function')
    throw new Error('deepseek-rmb-parent-invalid');
  const assertAuthority = () => {
    const authority = input.readAuthority();
    if (!authority || authority.taskKind !== 'npc_state' || authority.trigger !== 'post-turn' || authority.parentStatus !== 'succeeded'
      || authority.maintenanceRunId !== input.maintenanceRunId || authority.parentRunId !== input.parentRunId
      || authority.sessionId !== input.sessionId) throw new Error('deepseek-rmb-parent-unverified');
    input.assertOfficialBinding();
  };
  const invoke = async (request: ChatRequest, signal: AbortSignal | undefined, call: ChatProviderCall | undefined,
    dispatch: (guarded: ChatProviderCall) => Promise<ChatResponse>): Promise<ChatResponse> => {
    if (signal?.aborted) throw new Error('deepseek-rmb-cancelled');
    assertAuthority();
    if (call?.runId !== input.maintenanceRunId || call.parentRunId !== input.parentRunId || call.sessionId !== input.sessionId
      || call.lane !== 'npc' || request.model !== input.model
      || !Number.isSafeInteger(request.max_tokens) || request.max_tokens! < 1) throw new Error('deepseek-rmb-request-unverified');
    const hash = () => `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    const requestDigest = hash();
    const attemptId = randomUUID();
    const reservation = input.store.reserve({ runId: input.parentRunId, attemptId, model: input.model, requestDigest,
      inputTokens: estimateAdmittedRequestInputTokens(request), outputTokens: request.max_tokens! });
    if (reservation.aboveNormal) { try { input.onNormalExceeded?.(reservation.reservedMicroCny); } catch {} }
    let dispatched = false;
    let attemptedAdapter = false;
    const fence = (callback: (() => void) | undefined) => {
      assertAuthority();
      if (signal?.aborted) throw new Error('deepseek-rmb-cancelled');
      if (input.store.snapshot(input.parentRunId).unknownCalls > 0) throw new DeepseekRmbBudgetError('deepseek-rmb-reconciliation-required');
      if (hash() !== requestDigest) throw new Error('deepseek-rmb-request-stale');
      const result: unknown = callback?.();
      if (result !== undefined) throw new Error('deepseek-rmb-fence-invalid');
      if (hash() !== requestDigest) throw new Error('deepseek-rmb-request-stale');
    };
    const guarded: ChatProviderCall = { ...call, maxTransportAttempts: 1,
      beforeDispatch: () => fence(call?.beforeDispatch),
      beforeAdapterDispatch: () => {
        if (attemptedAdapter) throw new Error('deepseek-rmb-attempt-reused');
        attemptedAdapter = true;
        fence(call?.beforeAdapterDispatch);
        input.store.dispatch(input.parentRunId, attemptId); dispatched = true;
      } };
    let response: ChatResponse;
    try { response = await dispatch(guarded); }
    catch (error) {
      if (dispatched) input.store.unknown(input.parentRunId, attemptId);
      else if (attemptedAdapter) input.store.release(input.parentRunId, attemptId);
      else { input.store.dispatch(input.parentRunId, attemptId); input.store.unknown(input.parentRunId, attemptId); }
      throw error;
    }
    if (!dispatched) {
      input.store.dispatch(input.parentRunId, attemptId); input.store.unknown(input.parentRunId, attemptId);
      throw new Error('deepseek-rmb-adapter-fence-missing');
    }
    const usage = response.usage;
    if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
      || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
      || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
      input.store.unknown(input.parentRunId, attemptId); throw new Error('deepseek-rmb-usage-unknown');
    }
    input.store.settle(input.parentRunId, attemptId, usage.prompt_tokens, usage.completion_tokens);
    assertAuthority();
    return response;
  };
  return {
    complete: (request, signal, call) => invoke(request, signal, call, guarded => input.client.complete(request, signal, guarded)),
    stream: (request, onDelta, onToolArg, signal, call) => invoke(request, signal, call,
      guarded => input.client.stream(request, onDelta, onToolArg as ((name: string, args: string, delta?: ChatToolArgumentDelta) => void) | undefined, signal, guarded)),
    ...(input.client.modelName ? { modelName: input.client.modelName.bind(input.client) } : {}),
    ...(input.client.capabilities ? { capabilities: input.client.capabilities.bind(input.client) } : {}),
  };
}

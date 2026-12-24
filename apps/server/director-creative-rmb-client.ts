import { createHash, randomUUID } from 'node:crypto';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest, ChatResponse } from '../../packages/proxy/public/client.ts';
import { DeepseekRmbBudgetError, DeepseekRmbBudgetStore, isPricedDeepseekModel } from './deepseek-rmb-budget.ts';

/** DeepSeek Vision documents a maximum of 1024 input tokens per image. */
function imageCount(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + imageCount(item), 0);
  const record = value as Record<string, unknown>;
  const own = record.type === 'image_url' || record.type === 'input_image' ? 1 : 0;
  return own + Object.values(record).reduce<number>((sum, item) => sum + imageCount(item), 0);
}

interface IndependentRmbClientOptions {
  client: ChatCompletionClient;
  store: DeepseekRmbBudgetStore;
  textModel: string;
  assertCurrent: (call: ChatProviderCall) => void;
  onNormalExceeded?: (reservedMicroCny: number) => void;
}

/** An independent creative project has its own durable CNY ceiling and live authority. */
export function createDirectorCreativeRmbClient(input: IndependentRmbClientOptions): ChatCompletionClient {
  return createIndependentRmbClient(input, 'director');
}

/** A character workshop job has its own ledger, separate from story and creative jobs. */
export function createCharacterLearningRmbClient(input: IndependentRmbClientOptions): ChatCompletionClient {
  return createIndependentRmbClient(input, 'character-learning');
}

function createIndependentRmbClient(input: IndependentRmbClientOptions, scope: 'director' | 'character-learning'): ChatCompletionClient {
  const invoke = async (request: ChatRequest, signal: AbortSignal | undefined, call: ChatProviderCall | undefined,
    dispatch: (guarded: ChatProviderCall) => Promise<ChatResponse>): Promise<ChatResponse> => {
    if (!call || typeof call.sessionId !== 'string' || typeof call.parentRunId !== 'string'
      || typeof call.runId !== 'string' || (scope === 'director'
        ? call.lane !== 'storyboard' && call.lane !== 'video_prompt'
        : call.lane !== 'character_learning' || !/^clj_[a-f0-9]{32}$/u.test(call.parentRunId) || !/^cla_[a-f0-9]{32}$/u.test(call.runId))
      || !request.model || !isPricedDeepseekModel(request.model)
      || ['model', 'messages', 'max_tokens', 'max_completion_tokens', 'n'].some(key => Object.hasOwn(request.extraBody ?? {}, key))
      || !Number.isSafeInteger(request.max_tokens) || request.max_tokens! < 1 || signal?.aborted)
      throw new Error('director-rmb-scope-invalid');
    const assertCurrent = () => { if (signal?.aborted) throw new Error('director-cancelled'); input.assertCurrent(call); };
    assertCurrent();
    const runId = `${scope === 'director' ? 'creative' : 'character-learning'}:${call.parentRunId}`, attemptId = randomUUID();
    const digest = () => `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    const requestDigest = digest();
    const images = imageCount(request.messages);
    if (!Number.isSafeInteger(images) || images > 600) throw new Error('director-rmb-image-limit');
    const visualObserver = scope === 'director' && images > 0 && request.officialDeepSeekVisionRequired === true;
    if ((images > 0 && request.model !== 'deepseek-flash') || (!visualObserver && request.model !== input.textModel))
      throw new Error('director-rmb-scope-invalid');
    // Count every UTF-8 request byte as a token, plus framing and the
    // documented image allowance; never rely on optimistic text estimates.
    const inputTokens = Buffer.byteLength(JSON.stringify(request), 'utf8') + 2048 + images * 1024;
    if (!Number.isSafeInteger(inputTokens)) throw new Error('director-rmb-input-invalid');
    input.store.begin(runId);
    const reservation = input.store.reserve({ runId, attemptId, model: request.model, requestDigest, inputTokens, outputTokens: request.max_tokens! });
    if (reservation.aboveNormal) { try { input.onNormalExceeded?.(reservation.reservedMicroCny); } catch { /* diagnostic only */ } }
    let entered = false, dispatched = false, localFailure: DeepseekRmbBudgetError | undefined;
    const fence = (callback: (() => void) | undefined) => {
      assertCurrent();
      if (input.store.snapshot(runId).unknownCalls > 0) throw new DeepseekRmbBudgetError('deepseek-rmb-reconciliation-required');
      if (digest() !== requestDigest) throw new Error('director-rmb-request-stale');
      const result: unknown = callback?.();
      if (result !== undefined) throw new Error('director-rmb-fence-invalid');
      if (digest() !== requestDigest) throw new Error('director-rmb-request-stale');
    };
    const guarded: ChatProviderCall = { ...call, maxTransportAttempts: 1,
      beforeDispatch: () => fence(call.beforeDispatch),
      beforeAdapterDispatch: () => {
        if (entered) throw new Error('director-rmb-attempt-reused');
        entered = true;
        try { fence(call.beforeAdapterDispatch); input.store.dispatch(runId, attemptId); dispatched = true; }
        catch (error) { if (error instanceof DeepseekRmbBudgetError) localFailure = error; throw error; }
      } };
    let response: ChatResponse;
    try { response = await dispatch(guarded); }
    catch (error) {
      if (dispatched) input.store.unknown(runId, attemptId);
      else if (entered) input.store.release(runId, attemptId);
      else { input.store.dispatch(runId, attemptId); input.store.unknown(runId, attemptId); }
      throw localFailure ?? error;
    }
    if (!dispatched) { input.store.dispatch(runId, attemptId); input.store.unknown(runId, attemptId); throw new Error('director-rmb-adapter-fence-missing'); }
    const usage = response.usage;
    if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
      || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
      || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
      input.store.unknown(runId, attemptId); throw new Error('director-rmb-usage-unknown');
    }
    input.store.settle(runId, attemptId, usage.prompt_tokens, usage.total_tokens - usage.prompt_tokens);
    assertCurrent();
    return response;
  };
  return {
    complete: (request, signal, call) => invoke(request, signal, call, guarded => input.client.complete(request, signal, guarded)),
    stream: (request, onDelta, onTool, signal, call) => invoke(request, signal, call,
      guarded => input.client.stream(request, onDelta, onTool, signal, guarded)),
    ...(input.client.modelName ? { modelName: input.client.modelName.bind(input.client) } : {}),
    ...(input.client.capabilities ? { capabilities: input.client.capabilities.bind(input.client) } : {}),
  };
}

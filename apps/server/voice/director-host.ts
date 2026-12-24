import { createHash } from 'node:crypto';
import type { ChatCompletionClient, ChatProviderCall, ChatRequest } from '../../../packages/proxy/public/client.ts';
import { DeepseekRmbBudgetError, type DeepseekRmbBudgetStore } from '../deepseek-rmb-budget.ts';
import { createVoiceModelPlanner, type VoiceDirectorFallbackReason, type VoiceModelPlannerHost, type VoiceModelPlannerOptions } from './model-planner.ts';
import { planVoicePerformance, type VoiceCharacter, type VoicePlan } from './planner.ts';
import { planExplicitDialogue } from './heuristic-planner.ts';
import { normalizeVoiceSelection, selectVoiceParagraphs, type VoiceSelection } from './selection.ts';
import {createExpressionPlannerV2,type ExpressionPlanV2} from './expression-plan-v2.ts';

export interface VoiceDirectorInput {
  jobId: string;
  sessionId: string;
  partition: 'nsf' | 'nsfw';
  source: { text: string; digest: string; epoch: number; kind?: 'accepted' | 'manual-legacy' };
  characters: readonly VoiceCharacter[];
  selection?: VoiceSelection;
  renderVersion?: 7 | 8;
}

/** Fallback remains useful for explicit named dialogue and never impersonates an LLM. */
export async function planVoiceWithDirector(input: VoiceDirectorInput, host: VoiceModelPlannerHost | null,
  options: VoiceModelPlannerOptions = {}): Promise<VoicePlan> {
  let fallbackReason: VoiceDirectorFallbackReason = host ? 'voice-director-invalid-output' : 'voice-director-unavailable';
  // Admission compares the immutable complete source. Derive the selected
  // playable text here, without replacing that provenance with a partial copy.
  let raw = input.source.text;
  if (input.selection !== undefined) {
    const selection = normalizeVoiceSelection(input.selection);
    if (selection.digest !== input.source.digest) throw new Error('voice-source-stale');
    const projected = selectVoiceParagraphs(await planVoicePerformance({raw,characters:input.characters}),selection);
    if (projected.mode === 'gal') return {...projected,metadata:{requested:'model',used:'gal'}};
    raw = projected.text;
  }
  const base = { raw, characters: input.characters };
  const model = host ? createVoiceModelPlanner(host, { ...options, onFallback(reason) {
    fallbackReason = reason; options.onFallback?.(reason);
  } }) : undefined;
  const planned = await planVoicePerformance({ ...base, planner: model, preserveUncertainDelivery: input.renderVersion === 8 });
  if (planned.mode === 'gal' || planned.mode === 'model')
    return { ...planned, metadata: { requested: 'model', used: planned.mode } };
  const rules = await planVoicePerformance({ ...base, planner: planExplicitDialogue, plannerMode: 'rules' });
  return { ...rules, mode: 'rules', metadata: { requested: 'model', used: 'rules', fallbackReason } };
}

/** Versioned expression plans are opt-in. Existing GAL parsing remains local;
 * a missing or invalid model response is explicitly unavailable. */
export async function planVoiceWithDirectorV2(input:VoiceDirectorInput,host:VoiceModelPlannerHost|null,options:Parameters<typeof createExpressionPlannerV2>[1]={}):Promise<ExpressionPlanV2|null> {
  let projected=await planVoicePerformance({raw:input.source.text,characters:input.characters});
  if(input.selection!==undefined){const selection=normalizeVoiceSelection(input.selection);if(selection.digest!==input.source.digest)throw new Error('voice-source-stale');projected=selectVoiceParagraphs(projected,selection);}
  if(projected.mode==='gal') {
    const values={neutral:['neutral','normal'],gentle:['neutral','gentle'],whisper:['neutral','whisper'],excited:['happy','normal'],sad:['sad','normal'],angry:['angry','normal']} as const;
    return {version:2,text:projected.text,spans:projected.spans.map((span,index)=>{const expression=span.delivery?values[span.delivery]:null;
      return {start:span.start,end:span.end,characterId:span.characterId,uncertain:span.uncertain,emotion:expression?.[0]??null,delivery:expression?.[1]??null,
        pauseAfterMs:index===projected.spans.length-1?0:span.pauseAfterMs??0};})};
  }
  if(!host){options.onFailure?.('voice-director-unavailable');return null;}
  return createExpressionPlannerV2(host,options)({text:projected.text,characters:input.characters});
}

/**
 * A voice job is its own one-call operation, never a child of the live story turn.
 * The caller supplies the observed, globally arbitrated Registry client. Explicit
 * voice job admission is rechecked at both dispatch fences and after completion.
 * Official DeepSeek uses the existing durable RMB store under a separate identity.
 */
export function createVoiceDirectorModelHost(input: {
  client: ChatCompletionClient;
  model: string;
  jobId: string;
  sessionId: string;
  isCurrent(): boolean;
  rmbStore?: DeepseekRmbBudgetStore;
}): VoiceModelPlannerHost {
  if (!/^vjob_[a-f0-9]{32}$/u.test(input.jobId) || !input.sessionId || !input.model)
    throw new Error('voice-director-binding-stale');
  let called = false;
  return {
    isAdmitted: () => input.isCurrent(),
    async complete(request) {
      if (called) throw new Error('voice-director-request-replayed');
      called = true;
      const assertCurrent = () => {
        if (request.signal.aborted || !input.isCurrent()) throw new Error('voice-director-binding-stale');
      };
      assertCurrent();
      const body: ChatRequest = { model: input.model,
        messages: [{ role: 'system', content: request.system }, { role: 'user', content: request.input }],
        max_tokens: request.maxOutputTokens, temperature: 0, deepseekJsonOutput: true };
      const serialized = JSON.stringify(body), inputTokens = Buffer.byteLength(serialized, 'utf8') + 2048;
      if (inputTokens > 160_000 || !Number.isSafeInteger(request.maxOutputTokens)
        || request.maxOutputTokens < 1 || request.maxOutputTokens > 8_000) throw new Error('voice-director-budget-exhausted');
      const runId = `voice-director:${input.jobId}`, attemptId = 'annotation-v1';
      const requestDigest = `sha256:${createHash('sha256').update(serialized).digest('hex')}`;
      const store = input.rmbStore;
      if (store) {
        try {
          store.begin(runId, 500_000);
          store.reserve({ runId, attemptId, model: input.model, requestDigest, inputTokens, outputTokens: request.maxOutputTokens });
        } catch (error) {
          if (error instanceof DeepseekRmbBudgetError)
            throw new Error(error.code === 'deepseek-rmb-budget-exhausted' ? 'voice-director-budget-exhausted' : 'voice-director-usage-unknown');
          if (error instanceof Error && /replayed|reused/u.test(error.message)) throw new Error('voice-director-request-replayed');
          throw new Error('voice-director-budget-exhausted');
        }
      }
      let adapterEntered = false, dispatched = false, fenceDenied = false, fenceFailure: unknown;
      const fence = () => {
        try {
          assertCurrent();
          if (JSON.stringify(body) !== serialized) throw new Error('voice-director-binding-stale');
          if (store && store.snapshot(runId).unknownCalls) throw new Error('voice-director-usage-unknown');
        } catch (error) { fenceDenied = true; fenceFailure = error; throw error; }
      };
      const call: ChatProviderCall = { sessionId: input.sessionId, parentRunId: input.jobId,
        runId: `${input.jobId}:director`, lane: 'voice_director', callIndex: 1, maxTransportAttempts: 1,
        ...(request.deadlineAt ? {transportTimeoutMs:Math.max(1,Math.min(300_000,Date.parse(request.deadlineAt)-Date.now()))} : {}),
        deadlineAt: request.deadlineAt ?? new Date(Date.now() + 30_000).toISOString(), beforeDispatch: fence,
        beforeAdapterDispatch: () => {
          if (adapterEntered) throw new Error('voice-director-request-replayed');
          adapterEntered = true; fence();
          store?.dispatch(runId, attemptId); dispatched = true;
        } };
      let response;
      try { response = await input.client.complete(body, request.signal, call); }
      catch (error) {
        if (store) {
          if (dispatched) store.unknown(runId, attemptId);
          else if (fenceDenied) store.release(runId, attemptId);
          else { store.dispatch(runId, attemptId); store.unknown(runId, attemptId); }
        }
        // Arbitration intentionally redacts fence exceptions. Retain only this
        // locally created closed error class for an accurate fallback reason.
        throw fenceDenied ? fenceFailure : error;
      }
      if (!dispatched) {
        if (store) { store.dispatch(runId, attemptId); store.unknown(runId, attemptId); }
        throw new Error('voice-director-usage-unknown');
      }
      const usage = response.usage;
      if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0
        || !Number.isSafeInteger(usage.completion_tokens) || usage.completion_tokens < 0
        || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < usage.prompt_tokens + usage.completion_tokens) {
        store?.unknown(runId, attemptId); throw new Error('voice-director-usage-unknown');
      }
      // Settle real usage even if cancellation arrived while the provider was finishing.
      store?.settle(runId, attemptId, usage.prompt_tokens, usage.completion_tokens);
      assertCurrent();
      if(request.deadlineAt && response.finishReason !== 'stop')throw new Error('voice-director-upstream-incomplete');
      if (response.finishReason !== 'stop' || response.toolCalls.length || typeof response.content !== 'string')
        throw new Error('voice-director-call-failed');
      return response.content;
    },
  };
}

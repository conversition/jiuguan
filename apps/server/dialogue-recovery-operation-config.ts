import { contextModelProfileFromRuntime, sharedFullContextInputProfile,
  type ModelRuntimeProfile } from '../../packages/prompt/public/model-runtime-profile.ts';
import type { TurnOperationHostBinding, TurnOperationHostSnapshot } from './turn-operation-host.ts';
import { BODY_OUTPUT_ACCOUNTING_HEADROOM } from './turn-operation-runtime.ts';

type Environment = Readonly<Record<string, string | undefined>>;
type Selection = { readonly providerId: string; readonly model: string };
type OperationConfig = { readonly sessionId: string; readonly snapshot: TurnOperationHostSnapshot };

/** Use the same local input policy and wire output ceiling as full-context dialogue.
 * The shared window is an assembly/ledger budget; the model's Agent profile stays separate. */
export function dialogueRecoveryLimits(profile: ModelRuntimeProfile, env: Environment) {
  const shared = sharedFullContextInputProfile(env);
  const route = contextModelProfileFromRuntime(profile, env);
  const output = !env.JG_FINAL_OUTPUT_RESERVE_TOKENS?.trim() && profile.fullContextOutputTokens !== undefined
    ? profile.fullContextOutputTokens : Math.min(20_000, route.outputReserveTokens);
  return { window: (shared ?? route).modelContextTokens, output, minimumSafety: (shared ?? route).safetyMarginTokens };
}

/** Scheduling weights for a route without a price card are one unit per token.
 * Monetary billing, when available, is handled by the provider's own ledger. */
export function dialogueRecoveryRates(profile: Pick<ModelRuntimeProfile, 'inputMicrousdPerMillionTokens' | 'outputMicrousdPerMillionTokens'>,
  env: Environment) {
  const input = profile.inputMicrousdPerMillionTokens ?? env.JG_HARNESS_INPUT_MICROUSD_PER_MTOK;
  const output = profile.outputMicrousdPerMillionTokens ?? env.JG_HARNESS_OUTPUT_MICROUSD_PER_MTOK;
  if (input === undefined && output === undefined) return { inputRate: 1_000_000, outputRate: 1_000_000 };
  const inputRate = Number(input), outputRate = Number(output);
  if (![inputRate, outputRate].every(rate => Number.isSafeInteger(rate) && rate > 0))
    throw new Error('dialogue-recovery-rate-weights-invalid');
  return { inputRate, outputRate };
}

/** Bind a full-context dialogue operation to the current turn's actual registered clients. */
export function buildDialogueRecoveryOperationConfig(input: {
  readonly sessionId: string;
  readonly main: Selection;
  readonly agent: Selection;
  readonly mainProfile: ModelRuntimeProfile;
  readonly agentProfile: ModelRuntimeProfile;
  readonly env: Environment;
}, executionPolicy: 'dialogue-recovery-v1' | 'deepseek-official-recovery-v1' = 'dialogue-recovery-v1'): OperationConfig {
  const { sessionId, main, agent, mainProfile, agentProfile, env } = input;
  if (!sessionId || sessionId === '*' || env.JG_FULL_CONTEXT_MODE !== '1') throw new Error('dialogue-recovery-scope-invalid');
  if (mainProfile.modelId !== main.model || agentProfile.modelId !== agent.model)
    throw new Error('dialogue-recovery-profile-mismatch');
  const officialDeepseek = executionPolicy === 'deepseek-official-recovery-v1';
  const headroom = officialDeepseek ? 0 : BODY_OUTPUT_ACCOUNTING_HEADROOM;
  const bind = (selection: Selection, profile: ModelRuntimeProfile, mainRole: boolean): TurnOperationHostBinding => {
    const { inputRate, outputRate } = dialogueRecoveryRates(profile, env);
    // The Agent binding is only a same-run identity fence for this policy.
    // Its normal foreground request budget remains independently managed.
    const { window, output, minimumSafety } = mainRole ? dialogueRecoveryLimits(profile, env)
      : { window: profile.contextWindowTokens, output: Math.min(6_554, profile.maxOutputTokens), minimumSafety: 0 };
    const minPercent = profile.tokenizer === 'conservative-estimate' ? 0.05 : 0.02;
    const safety = Math.max(Math.ceil((window - output) * minPercent), minimumSafety);
    return { providerId: selection.providerId, modelId: selection.model, contextWindowTokens: window,
      maxRequestInputTokens: window - output - safety - (mainRole ? headroom : 0),
      maxRequestOutputTokens: output,
      requestSafetyMarginTokens: safety, inputMicrousdPerMillionTokens: inputRate, outputMicrousdPerMillionTokens: outputRate,
      configurationDigest: `sha256:${'0'.repeat(64)}`, providerEndpointDigest: profile.providerEndpointDigest };
  };
  const mainBinding = bind(main, mainProfile, true);
  const sameBinding = agent.providerId === main.providerId && agent.model === main.model;
  if (sameBinding && agentProfile.providerEndpointDigest !== mainProfile.providerEndpointDigest)
    throw new Error('dialogue-recovery-profile-mismatch');
  const agentBinding = sameBinding ? mainBinding : bind(agent, agentProfile, false);
  const cost = (inputTokens: number, outputTokens: number): number => {
    const amount = (BigInt(inputTokens) * BigInt(mainBinding.inputMicrousdPerMillionTokens)
      + BigInt(outputTokens) * BigInt(mainBinding.outputMicrousdPerMillionTokens) + 999_999n) / 1_000_000n;
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('dialogue-recovery-weight-overflow');
    return Number(amount);
  };
  const accountedOutputTokens = mainBinding.maxRequestOutputTokens + headroom;
  const writer = { calls: 1, inputTokens: mainBinding.maxRequestInputTokens, outputTokens: accountedOutputTokens,
    costMicrousd: cost(mainBinding.maxRequestInputTokens, accountedOutputTokens) };
  const repair = { calls: 2, inputTokens: writer.inputTokens * 2, outputTokens: writer.outputTokens * 2,
    costMicrousd: writer.costMicrousd * 2 };
  // The recovery-only host never dispatches this placeholder. The operation schema requires it.
  const verifier = { calls: 1, inputTokens: 1, outputTokens: 1, costMicrousd: cost(1, 1) };
  const totalInputTokens = writer.inputTokens + repair.inputTokens + verifier.inputTokens;
  const totalOutputTokens = writer.outputTokens + repair.outputTokens + verifier.outputTokens;
  const totalCostMicrousd = writer.costMicrousd + repair.costMicrousd + verifier.costMicrousd;
  if (![totalInputTokens, totalOutputTokens, totalCostMicrousd].every(Number.isSafeInteger))
    throw new Error('dialogue-recovery-budget-overflow');
  return { sessionId, snapshot: { contextMode: 'full-original', repairPolicy: 'shared-once',
    executionPolicy, wallPolicy: 'extended-600s-v1', main: mainBinding, agent: agentBinding,
    maxModelCalls: 4, maxWallMs: 600_000, totalInputTokens, totalOutputTokens, totalCostMicrousd,
    holds: { compiler: { calls: 0, inputTokens: 0, outputTokens: 0, costMicrousd: 0 }, writer, repair, verifier } } };
}

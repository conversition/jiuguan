import { resolveModelRuntimeProfile } from '../../packages/prompt/public/model-runtime-profile.ts';
import type { TurnOperationHostSnapshot } from './turn-operation-host.ts';

/**
 * Construct an explicit, bounded operation for one user-declared Argon route.
 * The micro-USD figures are scheduling weights from local configuration, not
 * a verified provider price or a DeepSeek/RMB budget.
 */
export function buildArgonRecoveryOperationConfig(input: {
  readonly sessionId: string;
  readonly main: { readonly providerId: string; readonly model: string; readonly baseUrl?: string };
  readonly agent: { readonly providerId: string; readonly model: string };
  readonly env: Readonly<Record<string, string | undefined>>;
}): { readonly sessionId: string; readonly snapshot: TurnOperationHostSnapshot } {
  const { sessionId, main, agent, env } = input;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(sessionId) || sessionId === '*') throw new Error('argon-recovery-session-invalid');
  if (env.JG_FULL_CONTEXT_MODE !== '1' || env.JG_ARGON_CONTEXT_PROFILE !== 'user-confirmed-1000000-v1'
    || main.providerId !== 'builtin.openai' || main.model !== 'pg-gemini-4-argon'
    || agent.providerId !== main.providerId || agent.model !== main.model) throw new Error('argon-recovery-route-mismatch');
  const profile = resolveModelRuntimeProfile({ providerId: main.providerId, modelId: main.model, providerBaseUrl: main.baseUrl, env,
    supportsTools: true, supportsStreaming: true });
  if (!main.baseUrl || profile.contextWindowTokens !== 1_000_000
    || profile.providerEndpointDigest !== env.JG_ARGON_CONTEXT_ENDPOINT_DIGEST) {
    throw new Error('argon-recovery-endpoint-mismatch');
  }
  const rates = [profile.inputMicrousdPerMillionTokens ?? Number(env.JG_HARNESS_INPUT_MICROUSD_PER_MTOK),
    profile.outputMicrousdPerMillionTokens ?? Number(env.JG_HARNESS_OUTPUT_MICROUSD_PER_MTOK)];
  if (!rates.every(v => Number.isSafeInteger(v) && v > 0)) throw new Error('argon-recovery-rate-weights-invalid');
  const [inputRate, outputRate] = rates as [number, number];
  const window = profile.contextWindowTokens, output = Math.min(6_000, profile.maxOutputTokens);
  const safety = Math.ceil((window - output) * (profile.tokenizer === 'conservative-estimate' ? 0.05 : 0.02));
  const maxInput = window - output - safety;
  if (!Number.isSafeInteger(maxInput) || maxInput < 1 || output < 1) throw new Error('argon-recovery-window-invalid');
  const price = (i: number, o: number) => {
    const n = (BigInt(i) * BigInt(inputRate) + BigInt(o) * BigInt(outputRate) + 999_999n) / 1_000_000n;
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('argon-recovery-weight-overflow');
    return Number(n);
  };
  const mainBinding = { providerId: main.providerId, modelId: main.model, contextWindowTokens: window,
    maxRequestInputTokens: maxInput, maxRequestOutputTokens: output, requestSafetyMarginTokens: safety,
    inputMicrousdPerMillionTokens: inputRate, outputMicrousdPerMillionTokens: outputRate,
    configurationDigest: `sha256:${'0'.repeat(64)}`, providerEndpointDigest: profile.providerEndpointDigest };
  const full = { calls: 1, inputTokens: maxInput, outputTokens: output, costMicrousd: price(maxInput, output) };
  // The current operation schema requires a verifier hold. Recovery-only never
  // runs the operation-specific verifier, so this is a minimal inert placeholder.
  // Existing Agents retain their own admission/budgets and are not in this pool.
  const verifier = { calls: 1, inputTokens: 1, outputTokens: 1, costMicrousd: price(1, 1) };
  const totalInputTokens = full.inputTokens * 2 + verifier.inputTokens;
  const totalOutputTokens = full.outputTokens * 2 + verifier.outputTokens;
  const totalCostMicrousd = full.costMicrousd * 2 + verifier.costMicrousd;
  if (![totalInputTokens, totalOutputTokens, totalCostMicrousd].every(Number.isSafeInteger)) throw new Error('argon-recovery-budget-overflow');
  return { sessionId, snapshot: { contextMode: 'full-original', repairPolicy: 'shared-once', executionPolicy: 'recovery-only-v1',
    wallPolicy: 'extended-600s-v1', main: mainBinding, agent: { ...mainBinding },
    maxModelCalls: 3, maxWallMs: 600_000, totalInputTokens, totalOutputTokens, totalCostMicrousd,
    holds: { compiler: { calls: 0, inputTokens: 0, outputTokens: 0, costMicrousd: 0 },
      writer: { ...full }, repair: { ...full }, verifier } } };
}

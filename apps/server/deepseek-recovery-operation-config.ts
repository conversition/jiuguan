import { resolveModelRuntimeProfile, type ModelRuntimeProfile } from '../../packages/prompt/public/model-runtime-profile.ts';
import type { TurnOperationHostSnapshot } from './turn-operation-host.ts';
import { isPricedDeepseekModel } from './deepseek-rmb-budget.ts';
import { buildDialogueRecoveryOperationConfig } from './dialogue-recovery-operation-config.ts';

/** Match the actual configured API root, not a model alias or a third-party proxy. */
export function isOfficialDeepseekRecoveryEndpoint(baseUrl: unknown): boolean {
  if (typeof baseUrl !== 'string' || baseUrl !== baseUrl.trim()) return false;
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && !url.port
      && !url.username && !url.password && !url.search && !url.hash
      && ['/', '/v1', '/v1/'].includes(url.pathname);
  } catch { return false; }
}

/**
 * Explicit, per-session template only. A host-owned RMB/route authority remains
 * mandatory at runtime. Operation micro-USD weights are scheduling units, not
 * a substitute for a verified per-turn RMB expenditure limit.
 */
export function buildDeepseekRecoveryOperationConfig(input: {
  readonly sessionId: string;
  readonly main: { readonly providerId: string; readonly model: string; readonly baseUrl: string };
  readonly agent: { readonly providerId: string; readonly model: string };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly mainProfile?: ModelRuntimeProfile;
  readonly agentProfile?: ModelRuntimeProfile;
}): { readonly sessionId: string; readonly snapshot: TurnOperationHostSnapshot } {
  const { sessionId, main, agent, env } = input;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(sessionId) || sessionId === '*') throw new Error('deepseek-recovery-session-invalid');
  if (env.JG_FULL_CONTEXT_MODE !== '1' || !['builtin.openai', 'builtin.deepseek'].includes(main.providerId) || !isPricedDeepseekModel(main.model)
    || !isOfficialDeepseekRecoveryEndpoint(main.baseUrl)
    || !agent.providerId || !agent.model)
    throw new Error('deepseek-recovery-route-mismatch');
  const profile = input.mainProfile ?? resolveModelRuntimeProfile({ providerId: main.providerId, modelId: main.model, providerBaseUrl: main.baseUrl, env,
    supportsTools: true, supportsStreaming: true });
  const agentProfile = input.agentProfile ?? resolveModelRuntimeProfile({ providerId: agent.providerId, modelId: agent.model,
    ...(agent.providerId === main.providerId && agent.model === main.model ? { providerBaseUrl: main.baseUrl } : {}), env,
    supportsTools: true, supportsStreaming: true });
  return buildDialogueRecoveryOperationConfig({ sessionId, main, agent, env, mainProfile: profile, agentProfile }, 'deepseek-official-recovery-v1');
}

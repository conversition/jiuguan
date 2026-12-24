import { readFileSync } from 'node:fs';
import { createOpenAIProviderController } from '../../packages/proxy/public/provider-runtime.ts';
import { isPricedDeepseekModel } from './deepseek-rmb-budget.ts';

export const AGENT_DEEPSEEK_PROVIDER_ID = 'builtin.deepseek' as const;

/** Explicit opt-in; never read a secret in credential-lockdown tests. */
export function createDeepSeekAgentProvider(
  env: Readonly<Record<string, string | undefined>>,
  credentialLockdown: boolean,
  read: (path: string) => string = path => readFileSync(path, 'utf8'),
) {
  const path = env.JG_AGENT_DEEPSEEK_PROVIDER_FILE?.trim();
  if (!path || credentialLockdown) return null;
  if (path !== 'data/deepseek-test-provider.json') throw new Error('agent-deepseek-config-invalid');
  let row: unknown;
  try {
    const raw = read(path);
    if (raw.length > 16_384) throw new Error();
    row = JSON.parse(raw);
  } catch { throw new Error('agent-deepseek-config-invalid'); }
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('agent-deepseek-config-invalid');
  const candidate = row as Record<string, unknown>;
  if (candidate.baseUrl !== 'https://api.deepseek.com' || typeof candidate.model !== 'string' || !isPricedDeepseekModel(candidate.model)
    || typeof candidate.apiKey !== 'string' || !candidate.apiKey.trim() || candidate.apiKey.length > 2048)
    throw new Error('agent-deepseek-config-invalid');
  const controller = createOpenAIProviderController({ providerId: AGENT_DEEPSEEK_PROVIDER_ID,
    baseUrl: 'https://api.deepseek.com', apiKey: candidate.apiKey, model: candidate.model,
    kind: 'openai', prefixCacheThreshold: 1024, timeoutMs: 120_000 });
  const adapter = controller.adapter;
  return Object.freeze({ ...adapter, descriptor: Object.freeze({ ...adapter.descriptor,
    id: AGENT_DEEPSEEK_PROVIDER_ID, displayName: 'DeepSeek 官方（Agent）' }) });
}

import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  contextModelProfileFromRuntime,
  parseStaticModelRuntimeProfiles,
  resolveModelRuntimeProfile,
  sharedFullContextInputProfile,
} from '../../packages/prompt/public/model-runtime-profile.ts';
import { promptInputBudgetFromContextProfile } from '../../packages/prompt/public/assembly.ts';

/** Inspect the supplied process environment; never infer another process's runtime settings. */
export function inspectModelBudget(providerId: string, modelId: string,
  env: Readonly<Record<string, string | undefined>>, providerBaseUrl?: string) {
  const endpointDigest = providerBaseUrl === undefined ? undefined
    : `sha256:${createHash('sha256').update(providerBaseUrl, 'utf8').digest('hex')}`;
  const declared = parseStaticModelRuntimeProfiles(env.JG_MODEL_RUNTIME_PROFILES_JSON)
    .find((entry) => entry.providerId === providerId && entry.modelId === modelId
      && entry.providerEndpointDigest === endpointDigest);
  const profile = resolveModelRuntimeProfile({ providerId, modelId, env, providerBaseUrl });
  const argon = env.JG_ARGON_CONTEXT_PROFILE === 'user-confirmed-1000000-v1'
    && providerId === 'builtin.openai' && ['pg-gemini-4-argon', 'build-抗截断-gemini-4-argon'].includes(modelId)
    && endpointDigest !== undefined && endpointDigest === env.JG_ARGON_CONTEXT_ENDPOINT_DIGEST;
  let officialDeepseek = false;
  if (providerBaseUrl) {
    try {
      const url = new URL(providerBaseUrl);
      officialDeepseek = ['builtin.openai', 'builtin.deepseek'].includes(providerId) && modelId === 'deepseek-flash'
        && url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && !url.port
        && ['/', '/v1', '/v1/'].includes(url.pathname) && !url.search && !url.hash && !url.username && !url.password;
    } catch { /* unknown endpoints stay conservative */ }
  }
  const routeContext = contextModelProfileFromRuntime(profile, env);
  const sharedInput = env.JG_FULL_CONTEXT_MODE === '1' ? sharedFullContextInputProfile(env) : undefined;
  const context = sharedInput ?? routeContext;
  const safe = promptInputBudgetFromContextProfile(context, env);
  // Match Session's scaling when a legacy input-only cap is configured.
  const preLegacyCapacity = context.modelContextTokens - context.outputReserveTokens;
  const plannerSafety = Math.ceil(safe.inputBudgetTokens * context.safetyMarginTokens / preLegacyCapacity);
  const overrideNames = ['JG_MODEL_CONTEXT_TOKENS', 'JG_MODEL_MAX_OUTPUT_TOKENS',
    'JG_FINAL_OUTPUT_RESERVE_TOKENS', 'JG_CONTEXT_SAFETY_MARGIN_PERCENT', 'JG_FINAL_PROMPT_BUDGET_TOKENS'] as const;
  return {
    providerId, modelId, profileSource: declared ? 'static-declaration'
      : argon ? 'user-declared-argon' : officialDeepseek ? 'official-deepseek' : 'conservative-fallback',
    capabilityVerifiedByThisCommand: false,
    declarationUpdatedAt: declared?.updatedAt ?? null,
    declaredContextTokens: declared?.contextWindowTokens ?? (argon ? 1_000_000 : officialDeepseek ? 1_048_576 : null),
    declaredMaxOutputTokens: declared?.maxOutputTokens ?? (argon ? 6_554 : officialDeepseek ? 16_384 : null),
    effectiveContextTokens: profile.contextWindowTokens,
    effectiveMaxOutputTokens: profile.maxOutputTokens,
    tokenizer: profile.tokenizer,
    inputWindowTokens: context.modelContextTokens,
    outputReserveTokens: context.outputReserveTokens,
    inputCapTokens: safe.inputBudgetTokens,
    plannerSafetyTokens: plannerSafety,
    plannerInputBudgetTokens: Math.max(0, safe.inputBudgetTokens - plannerSafety),
    overrides: Object.fromEntries(overrideNames.map(name => {
      const value = env[name];
      return [name, value === undefined ? null : /^\d{1,12}$/u.test(value) ? value : '<invalid>'];
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [providerId, modelId, providerBaseUrl, ...extra] = process.argv.slice(2);
  if (!providerId || !modelId || extra.length) {
    console.error('Usage: node --experimental-strip-types --experimental-transform-types tools/cli/inspect-model-budget.ts <provider-id> <model-id> [base-url]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(inspectModelBudget(providerId, modelId, process.env, providerBaseUrl), null, 2)); }
    catch (error) {
      console.error(`Model budget configuration invalid: ${error instanceof Error ? error.message : 'unknown-error'}`);
      process.exitCode = 1;
    }
  }
}

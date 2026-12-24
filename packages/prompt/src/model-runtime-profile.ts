import { createHash } from 'node:crypto';
import type { ContextModelProfile } from './context-plan.ts';

export const MODEL_RUNTIME_PROFILE_VERSION = 'model-runtime-profile-v1' as const;
export const DEFAULT_CONSERVATIVE_CONTEXT_TOKENS = 32_768;
const ARGON_FULL_CONTEXT_INPUT_PROFILE = 'argon-128k-v1';
const ARGON_SHARED_CONTEXT_TOKENS = 128_000;
const ARGON_SHARED_OUTPUT_RESERVE_TOKENS = 6_554;
const MIN_OUTPUT_RESERVE_TOKENS = 4_096;
const MAX_PROFILE_JSON_CHARS = 65_536;
// 模型/提供方 ID 白名单：Unicode 字母或数字开头，随后允许字母、数字与受限标点。
// 必须接受非 ASCII 模型名（如中转站的 `build-抗截断-gemini-4-argon`），
// 同时保持 fail-closed：拒绝空白、控制字符与其它符号。
const ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._:/@-]{0,239}$/u;

export interface ModelRuntimeProfile {
  readonly version: typeof MODEL_RUNTIME_PROFILE_VERSION;
  readonly providerIdDigest: string;
  /** Digest of the bound endpoint only; never the URL or any credential. */
  readonly providerEndpointDigest?: string;
  readonly modelId: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  /** Local request ceiling for full-context dialogue on this exact route. */
  readonly fullContextOutputTokens?: number;
  /** Request one buffered final response on this exact route. */
  readonly fullContextTransport?: 'complete';
  readonly tokenizer: 'provider-exact' | 'local-exact' | 'conservative-estimate';
  readonly supportsTools: boolean;
  readonly supportsStreaming: boolean;
  readonly inputMicrousdPerMillionTokens?: number;
  readonly outputMicrousdPerMillionTokens?: number;
  readonly source: 'static-declaration' | 'provider-verified';
  readonly updatedAt: string;
}

interface StaticProfileDeclaration {
  readonly providerId: string;
  readonly modelId: string;
  readonly providerEndpointDigest?: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly fullContextOutputTokens?: number;
  readonly fullContextTransport?: 'complete';
  readonly tokenizer: ModelRuntimeProfile['tokenizer'];
  readonly supportsTools: boolean;
  readonly supportsStreaming: boolean;
  readonly inputMicrousdPerMillionTokens?: number;
  readonly outputMicrousdPerMillionTokens?: number;
  readonly updatedAt: string;
}

function integer(value: unknown, label: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) throw new Error(`${label}-invalid`);
  return Number(value);
}

function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new Error(`${label}-invalid`);
  return value;
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) throw new Error('model-profile-updated-at-invalid');
  return value;
}

function providerDigest(providerId: string): string {
  return `sha256:${createHash('sha256').update(providerId, 'utf8').digest('hex')}`;
}

function optionalRate(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  return integer(value, label);
}

function parseDeclaration(value: unknown): StaticProfileDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('model-profile-declaration-invalid');
  }
  const row = value as Record<string, unknown>;
  const allowed = new Set([
    'providerId', 'modelId', 'providerEndpointDigest', 'contextWindowTokens', 'maxOutputTokens', 'fullContextOutputTokens', 'tokenizer',
    'supportsTools', 'supportsStreaming', 'fullContextTransport', 'inputMicrousdPerMillionTokens',
    'outputMicrousdPerMillionTokens', 'updatedAt',
  ]);
  if (Object.keys(row).some((key) => !allowed.has(key))
    || (row.tokenizer !== 'provider-exact' && row.tokenizer !== 'local-exact'
      && row.tokenizer !== 'conservative-estimate')
    || typeof row.supportsTools !== 'boolean' || typeof row.supportsStreaming !== 'boolean') {
    throw new Error('model-profile-declaration-invalid');
  }
  const contextWindowTokens = integer(row.contextWindowTokens, 'model-profile-context-window');
  const maxOutputTokens = integer(row.maxOutputTokens, 'model-profile-max-output');
  if (maxOutputTokens >= contextWindowTokens) throw new Error('model-profile-output-exceeds-window');
  const inputRate = optionalRate(row.inputMicrousdPerMillionTokens, 'model-profile-input-rate');
  const outputRate = optionalRate(row.outputMicrousdPerMillionTokens, 'model-profile-output-rate');
  if (row.providerEndpointDigest !== undefined
    && (typeof row.providerEndpointDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(row.providerEndpointDigest))) {
    throw new Error('model-profile-endpoint-digest-invalid');
  }
  if ((inputRate === undefined) !== (outputRate === undefined)) {
    throw new Error('model-profile-rates-must-be-paired');
  }
  const fullContextOutputTokens = row.fullContextOutputTokens === undefined ? undefined
    : integer(row.fullContextOutputTokens, 'model-profile-full-context-output');
  if (fullContextOutputTokens !== undefined && (row.providerEndpointDigest === undefined
    || fullContextOutputTokens > 20_000 || fullContextOutputTokens >= contextWindowTokens)) {
    throw new Error('model-profile-full-context-output-invalid');
  }
  const fullContextTransport = row.fullContextTransport;
  if (fullContextTransport !== undefined
    && (fullContextTransport !== 'complete' || row.providerEndpointDigest === undefined)) {
    throw new Error('model-profile-full-context-transport-invalid');
  }
  return Object.freeze({
    providerId: id(row.providerId, 'model-profile-provider'),
    modelId: id(row.modelId, 'model-profile-model'),
    ...(row.providerEndpointDigest === undefined ? {} : { providerEndpointDigest: row.providerEndpointDigest as string }),
    contextWindowTokens,
    maxOutputTokens,
    ...(fullContextOutputTokens === undefined ? {} : { fullContextOutputTokens }),
    ...(fullContextTransport === undefined ? {} : { fullContextTransport }),
    tokenizer: row.tokenizer,
    supportsTools: row.supportsTools,
    supportsStreaming: row.supportsStreaming,
    ...(inputRate === undefined ? {} : {
      inputMicrousdPerMillionTokens: inputRate,
      outputMicrousdPerMillionTokens: outputRate,
    }),
    updatedAt: timestamp(row.updatedAt),
  });
}

export function parseStaticModelRuntimeProfiles(
  raw: string | undefined,
): readonly StaticProfileDeclaration[] {
  if (!raw?.trim()) return Object.freeze([]);
  if (raw.length > MAX_PROFILE_JSON_CHARS) throw new Error('model-profile-json-too-large');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('model-profile-json-invalid'); }
  if (!Array.isArray(parsed) || parsed.length > 32) throw new Error('model-profile-json-invalid');
  const declarations = parsed.map(parseDeclaration);
  const keys = new Set<string>();
  for (const declaration of declarations) {
    const key = `${declaration.providerId}\0${declaration.modelId}\0${declaration.providerEndpointDigest ?? ''}`;
    if (keys.has(key)) throw new Error('model-profile-duplicate');
    keys.add(key);
  }
  return Object.freeze(declarations);
}

function optionalPositiveEnv(value: string | undefined, label: string): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return integer(parsed, label);
}

export function resolveModelRuntimeProfile(input: {
  readonly providerId: string;
  readonly modelId: string;
  /** Supplied by the trusted transport owner, not inferred from the model name. */
  readonly providerBaseUrl?: string;
  readonly supportsTools?: boolean;
  readonly supportsStreaming?: boolean;
  readonly fullContextDialogue?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ModelRuntimeProfile {
  const env = input.env ?? process.env;
  const providerId = id(input.providerId, 'model-profile-provider');
  const modelId = id(input.modelId, 'model-profile-model');
  const providerBaseUrl = input.providerBaseUrl;
  if (providerBaseUrl !== undefined && (typeof providerBaseUrl !== 'string' || providerBaseUrl.length > 2048
    || /[\u0000-\u001f]/u.test(providerBaseUrl))) throw new Error('model-profile-endpoint-invalid');
  const providerEndpointDigest = providerBaseUrl === undefined ? undefined
    : `sha256:${createHash('sha256').update(providerBaseUrl, 'utf8').digest('hex')}`;
  let officialDeepseek = false;
  if (providerBaseUrl) {
    try {
      const url = new URL(providerBaseUrl);
      officialDeepseek = url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && !url.port
        && ['/', '/v1', '/v1/'].includes(url.pathname) && !url.search && !url.hash && !url.username && !url.password;
    } catch { /* Invalid endpoint is never evidence of official capability. */ }
  }
  const declarations = parseStaticModelRuntimeProfiles(env.JG_MODEL_RUNTIME_PROFILES_JSON);
  const argonProfile = env.JG_ARGON_CONTEXT_PROFILE;
  if (argonProfile !== undefined && argonProfile !== '' && argonProfile !== 'user-confirmed-1000000-v1') {
    throw new Error('argon-context-profile-invalid');
  }
  const argonEndpointDigest = env.JG_ARGON_CONTEXT_ENDPOINT_DIGEST;
  if (argonEndpointDigest !== undefined && argonEndpointDigest !== ''
    && !/^sha256:[a-f0-9]{64}$/u.test(argonEndpointDigest)) throw new Error('argon-context-endpoint-digest-invalid');
  const declared = declarations.find((entry) => (
    entry.providerId === providerId && entry.modelId === modelId
    && (providerEndpointDigest === undefined ? entry.providerEndpointDigest === undefined
      : entry.providerEndpointDigest === providerEndpointDigest)
  ));
  const defaultReserve = Math.max(
    MIN_OUTPUT_RESERVE_TOKENS,
    Math.ceil(DEFAULT_CONSERVATIVE_CONTEXT_TOKENS * 0.2),
  );
  // User-supplied capacity claim, scoped to the exact route. It is a static
  // declaration, not a provider capability probe; explicit profiles win.
  const argonDeclaration = argonProfile === 'user-confirmed-1000000-v1'
    && providerId === 'builtin.openai' && ['pg-gemini-4-argon', 'build-抗截断-gemini-4-argon'].includes(modelId)
    && !!providerEndpointDigest && providerEndpointDigest === argonEndpointDigest
    ? Object.freeze({ providerId, modelId, contextWindowTokens: 1_000_000,
      maxOutputTokens: defaultReserve, tokenizer: 'conservative-estimate' as const,
      supportsTools: input.supportsTools === true, supportsStreaming: input.supportsStreaming === true,
      updatedAt: '2026-11-08T00:00:00.000Z' }) : undefined;
  // Official DeepSeek documentation declares 1M context for this exact route.
  // The application deliberately reserves at most 16K output by default.
  const deepseekDeclaration = officialDeepseek && (providerId === 'builtin.openai' || providerId === 'builtin.deepseek')
    && modelId === 'deepseek-flash'
    ? Object.freeze({ providerId, modelId, contextWindowTokens: 1_048_576,
      maxOutputTokens: 16_384, tokenizer: 'conservative-estimate' as const,
      supportsTools: input.supportsTools === true, supportsStreaming: input.supportsStreaming === true,
      updatedAt: '2026-11-08T00:00:00.000Z' }) : undefined;
  const base = declared ?? argonDeclaration ?? deepseekDeclaration ?? Object.freeze({
    providerId,
    modelId,
    contextWindowTokens: DEFAULT_CONSERVATIVE_CONTEXT_TOKENS,
    maxOutputTokens: defaultReserve,
    tokenizer: 'conservative-estimate' as const,
    supportsTools: input.supportsTools === true,
    supportsStreaming: input.supportsStreaming === true,
    updatedAt: new Date(0).toISOString(),
  });
  const requestedContext = optionalPositiveEnv(
    env.JG_MODEL_CONTEXT_TOKENS,
    'model-profile-context-override',
  );
  if (requestedContext !== undefined && requestedContext > base.contextWindowTokens) {
    throw new Error('unverified-model-context-expansion');
  }
  const contextWindowTokens = Math.min(
    base.contextWindowTokens,
    requestedContext ?? base.contextWindowTokens,
  );
  const requestedOutput = optionalPositiveEnv(
    env.JG_MODEL_MAX_OUTPUT_TOKENS,
    'model-profile-output-override',
  );
  if (requestedOutput !== undefined && requestedOutput > base.maxOutputTokens) {
    throw new Error('unverified-model-output-expansion');
  }
  const maxOutputTokens = Math.min(base.maxOutputTokens, requestedOutput ?? base.maxOutputTokens);
  const fullContextOutputTokens = declared?.fullContextOutputTokens;
  const fullContextTransport = input.fullContextDialogue ? declared?.fullContextTransport : undefined;
  if (maxOutputTokens >= contextWindowTokens) throw new Error('model-profile-output-exceeds-window');
  return Object.freeze({
    version: MODEL_RUNTIME_PROFILE_VERSION,
    providerIdDigest: providerDigest(providerId),
    ...(providerEndpointDigest === undefined ? {} : { providerEndpointDigest }),
    modelId,
    contextWindowTokens,
    maxOutputTokens,
    ...(fullContextOutputTokens === undefined || requestedOutput !== undefined ? {} : { fullContextOutputTokens }),
    ...(fullContextTransport === undefined ? {} : { fullContextTransport }),
    tokenizer: base.tokenizer,
    supportsTools: base.supportsTools,
    supportsStreaming: base.supportsStreaming,
    ...('inputMicrousdPerMillionTokens' in base ? {
      inputMicrousdPerMillionTokens: base.inputMicrousdPerMillionTokens,
      outputMicrousdPerMillionTokens: base.outputMicrousdPerMillionTokens,
    } : {}),
    source: 'static-declaration',
    updatedAt: base.updatedAt,
  });
}

export function modelRuntimeProfileDigest(profile: ModelRuntimeProfile): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(profile), 'utf8').digest('hex')}`;
}

function contextSafetyMargin(
  inputCapacity: number,
  minimumPercent: number,
  env: Readonly<Record<string, string | undefined>>,
): number {
  const requested = optionalPositiveEnv(env.JG_CONTEXT_SAFETY_MARGIN_PERCENT, 'model-profile-safety-percent');
  const percent = Math.max(minimumPercent, requested ?? minimumPercent);
  if (percent > 8) throw new Error('model-profile-safety-percent-invalid');
  return Math.ceil(inputCapacity * percent / 100);
}

export function contextModelProfileFromRuntime(
  profile: ModelRuntimeProfile,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContextModelProfile {
  // A model's context window and maximum completion length are independent.
  // Preserve the historic 20% default when possible, but do not reject large
  // windows whose verified completion limit is smaller than that fraction.
  const defaultReserve = Math.min(profile.maxOutputTokens, Math.max(
    MIN_OUTPUT_RESERVE_TOKENS,
    Math.ceil(profile.contextWindowTokens * 0.2),
  ));
  const requestedReserve = optionalPositiveEnv(
    env.JG_FINAL_OUTPUT_RESERVE_TOKENS,
    'model-profile-output-reserve',
  );
  // Keep the normal dialogue reserve when the model can supply it. Models with
  // a smaller hard ceiling use their declared capacity or a smaller explicit reserve.
  const reserveFloor = profile.maxOutputTokens >= MIN_OUTPUT_RESERVE_TOKENS ? MIN_OUTPUT_RESERVE_TOKENS : 1;
  const outputReserveTokens = Math.max(reserveFloor, requestedReserve ?? defaultReserve);
  if (outputReserveTokens > profile.maxOutputTokens) throw new Error('model-profile-output-reserve-exceeds-capability');
  const minimumSafetyPercent = profile.tokenizer === 'conservative-estimate' ? 5 : 2;
  return Object.freeze({
    modelContextTokens: profile.contextWindowTokens,
    outputReserveTokens,
    safetyMarginTokens: contextSafetyMargin(profile.contextWindowTokens - outputReserveTokens, minimumSafetyPercent, env),
  });
}

/** A local prompt-assembly budget. The selected transport retains its own runtime capabilities. */
export function sharedFullContextInputProfile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContextModelProfile | undefined {
  const policy = env.JG_FULL_CONTEXT_INPUT_PROFILE;
  if (!policy) return undefined;
  if (policy !== ARGON_FULL_CONTEXT_INPUT_PROFILE) throw new Error('model-profile-full-context-input-invalid');
  return Object.freeze({
    modelContextTokens: ARGON_SHARED_CONTEXT_TOKENS,
    outputReserveTokens: ARGON_SHARED_OUTPUT_RESERVE_TOKENS,
    safetyMarginTokens: contextSafetyMargin(ARGON_SHARED_CONTEXT_TOKENS - ARGON_SHARED_OUTPUT_RESERVE_TOKENS, 5, env),
  });
}

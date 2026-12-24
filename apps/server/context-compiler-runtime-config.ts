import {
  CONTEXT_COMPILER_LIMITS,
  CONTEXT_COMPILER_POLICY_VERSION,
} from '../../packages/harness/src/context-compiler.ts';
import {
  normalizeAgentBudgetProfile,
  type AgentBudgetProfileV2,
} from '../../packages/agent-policy/src/budget-profile.ts';
import { interactiveBudgetProfileForAutonomy } from './interactive-runtime-config.ts';
import type { ModelRuntimeProfile } from '../../packages/prompt/src/model-runtime-profile.ts';
import {
  parseRuntimeSessionScope,
  runtimeSessionScopeAllows,
  type RuntimeSessionScope,
} from './managed-local-session-scope.ts';


export interface ContextCompilerRuntimeConfig {
  readonly mode: 'off' | 'test-session';
  readonly enabled: boolean;
  readonly sessionAllowlist: ReadonlySet<string>;
  readonly sessionScope: RuntimeSessionScope;
  readonly budgetProfile?: AgentBudgetProfileV2;
}

/**
 * The compile call is one bounded elastic-context pass, not a second game turn. Its allowance is
 * derived from the frozen ModelRuntimeProfile instead of a flat constant: on a 32K window the old
 * 12K/2K pair could not even hold the elastic blocks it exists to compress, so any over-limit
 * input was partitioned into multiple batches and then abandoned outright (`batches.length !== 1`).
 */
const OUTPUT_SHARE_OF_WINDOW = 0.125;
const MIN_OUTPUT_TOKENS = 2_000;
const DEFAULT_WALL_MS = 30_000;
const MAX_CONFIGURED_WALL_MS = 180_000;
/** 默认修复轮数：1 次生成 + 2 次修复 = 最多 3 次调用。 */
export const DEFAULT_CONTEXT_COMPILER_MAX_REPAIRS = 2;

/**
 * 上下文整理的有界修复轮数（0..4）。
 *
 * 「候选不合法/超预算 → 带着宿主的具体错误重压一次」原本只有 1 轮：第二轮再失败就直接
 * `context-compiler-repair-exhausted`，用户看到的是「上下文整理失败，请重试」而重试必然再失败。
 * 这里把它变成有界循环的轮数，同时预算侧的 `maxModelCalls/maxCostMicrousd/maxWallMs`
 * 必须同步放大 —— 否则循环根本没被预算允许（旧配置写死 1 次调用）。
 * 有界性仍由「同一错误 + 同一候选即停」与这个上限共同保证，不存在无限重试。
 */
export function contextCompilerMaxRepairs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = (env.JG_CONTEXT_COMPILER_MAX_REPAIRS ?? '').trim();
  if (!raw) return DEFAULT_CONTEXT_COMPILER_MAX_REPAIRS;
  if (!/^[0-4]$/u.test(raw)) throw new Error('JG_CONTEXT_COMPILER_MAX_REPAIRS 必须是 0..4 的整数');
  return Number(raw);
}

/** Independent Compiler call ceiling, not an extension of any parent operation. */
function contextCompilerWallMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_WALL_MS;
  const value = raw.trim();
  if (!/^[1-9]\d*$/u.test(value)) throw new Error('JG_CONTEXT_COMPILER_MAX_WALL_MS 必须是整数');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1_000 || parsed > MAX_CONFIGURED_WALL_MS)
    throw new Error('JG_CONTEXT_COMPILER_MAX_WALL_MS 必须在 1000..180000 毫秒范围内');
  return parsed;
}

function positiveRate(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
    throw new Error(`${name} 必须是 1..1000000000 的微美元/百万 token 整数`);
  }
  return parsed;
}

function exactSessionAllowlist(raw: string | undefined): ReadonlySet<string> {
  if (!raw?.trim()) return new Set<string>();
  if (raw.length > 16_384) throw new Error('JG_CONTEXT_COMPILER_SESSION_IDS 过大');
  const values = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (values.length > 256 || values.some((value) => value === '*' || value.length > 240
    || /[\u0000-\u001f]/u.test(value))) {
    throw new Error('JG_CONTEXT_COMPILER_SESSION_IDS 必须是最多 256 个精确会话 ID，禁止通配符');
  }
  return new Set(values);
}

/** Independent host ceiling for the read-only, single-call Context Compiler lane. */
export function contextCompilerBudgetProfile(
  env: Readonly<Record<string, string | undefined>> = process.env,
  runtimeProfile?: ModelRuntimeProfile,
): AgentBudgetProfileV2 {
  const base = interactiveBudgetProfileForAutonomy('quality-beta', env, runtimeProfile);
  const inputRate = positiveRate(
    env.JG_HARNESS_INPUT_MICROUSD_PER_MTOK,
    'JG_HARNESS_INPUT_MICROUSD_PER_MTOK',
  );
  const outputRate = positiveRate(
    env.JG_HARNESS_OUTPUT_MICROUSD_PER_MTOK,
    'JG_HARNESS_OUTPUT_MICROUSD_PER_MTOK',
  );
  // Derived from the same frozen window the final turn uses, bounded only by the structural rails.
  const maxOutputTokens = Math.max(
    MIN_OUTPUT_TOKENS,
    Math.min(
      CONTEXT_COMPILER_LIMITS.maxOutputTokensCeiling,
      Math.floor(base.providerContextWindowTokens * OUTPUT_SHARE_OF_WINDOW),
    ),
  );
  const maxInputTokens = Math.min(
    base.providerContextWindowTokens - maxOutputTokens,
    CONTEXT_COMPILER_LIMITS.maxBatchTokens,
  );
  const pricedMaximum = Math.ceil(
    ((maxInputTokens * inputRate) + (maxOutputTokens * outputRate)) / 1_000_000,
  );
  // 有界循环的额度：一次生成 + N 次修复，每轮都按最坏情况计价与计时。
  // 不放大这三项，循环会被预算直接挡住（表现为「修复耗尽」而不是真的压缩过三次）。
  const callAllowance = 1 + contextCompilerMaxRepairs(env);
  const maxCostMicrousd = Math.ceil(pricedMaximum * 1.25) * callAllowance;
  return normalizeAgentBudgetProfile({
    ...base,
    lane: 'interactive',
    maxSteps: callAllowance,
    maxModelCalls: callAllowance,
    maxToolCalls: 0,
    maxWrites: 0,
    agentInputBudgetTokens: maxInputTokens,
    agentOutputBudgetTokens: maxOutputTokens,
    maxCostMicrousd,
    maxWallMs: Math.min(
      MAX_CONFIGURED_WALL_MS,
      contextCompilerWallMs(env.JG_CONTEXT_COMPILER_MAX_WALL_MS) * callAllowance,
    ),
    maxToolResultChars: 0,
    maxFinalChars: 32_768,
    maxTraceSteps: 8,
  });
}

/**
 * Defaults off. `test-session` requires a policy ACK and exact, wildcard-free sessions.
 * The dedicated kill switch is re-read at every turn boundary and wins over all other fields.
 */
export function parseContextCompilerRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  runtimeProfile?: ModelRuntimeProfile,
): ContextCompilerRuntimeConfig {
  const killSwitch = (env.JG_CONTEXT_COMPILER_KILL_SWITCH ?? '0').trim();
  if (killSwitch !== '0' && killSwitch !== '1') {
    throw new Error('JG_CONTEXT_COMPILER_KILL_SWITCH 只允许 0 或 1');
  }
  if (killSwitch === '1') return Object.freeze({
    mode: 'off', enabled: false, sessionAllowlist: new Set<string>(), sessionScope: 'exact',
  });
  const mode = (env.JG_CONTEXT_COMPILER ?? 'off').trim().toLowerCase();
  if (mode === 'off') return Object.freeze({
    mode: 'off', enabled: false, sessionAllowlist: new Set<string>(), sessionScope: 'exact',
  });
  if (mode !== 'test-session') {
    throw new Error('JG_CONTEXT_COMPILER ??? off ? test-session');
  }
  if (env.JG_CONTEXT_COMPILER_ACK !== CONTEXT_COMPILER_POLICY_VERSION) {
    throw new Error(
      `JG_CONTEXT_COMPILER=${mode} 需要 JG_CONTEXT_COMPILER_ACK=${CONTEXT_COMPILER_POLICY_VERSION}`,
    );
  }
  const sessionAllowlist = exactSessionAllowlist(env.JG_CONTEXT_COMPILER_SESSION_IDS);
  const sessionScope = parseRuntimeSessionScope(env);
  if (sessionAllowlist.size === 0 && sessionScope === 'exact') {
    throw new Error('test-session 需要非空 JG_CONTEXT_COMPILER_SESSION_IDS 或显式 managed-local scope');
  }
  return Object.freeze({
    mode,
    enabled: true,
    sessionAllowlist,
    sessionScope,
    budgetProfile: contextCompilerBudgetProfile(env, runtimeProfile),
  });
}

export function contextCompilerAllowsSession(
  config: ContextCompilerRuntimeConfig,
  sessionId: string,
): boolean {
  if (!config.enabled || !runtimeSessionScopeAllows(config.sessionScope, config.sessionAllowlist, sessionId)) return false;
  return config.mode === 'test-session';
}

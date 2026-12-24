/**
 * proxy 包 - Provider 配置（密钥不入代码）
 * 读取优先级：显式 overrides > data/provider.json（UI 写入，热更） > 环境变量/.env.local > 默认值
 * 启动流程审查 P0-2：ProviderPanel 写 key → data/provider.json（不回显），新会话即时生效。
 */
import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { resolve, dirname } from 'node:path';
import {
  credentialLockdownActive,
  DSH_CREDENTIAL_NAMES,
} from './credential-lockdown.ts';

/**
 * P16 T-1 的凭据封锁开关从这里转出：`apps/server/server.ts` 已经允许 import
 * `packages/proxy/src/config.ts`，转出可以避免新增跨包私有源码边（import 门禁禁止）。
 */
export {
  CREDENTIAL_LOCKDOWN_ENV,
  DSH_CREDENTIAL_NAMES,
  NON_LOOPBACK_FETCH_ERROR,
  credentialLockdownActive,
  installLoopbackNetworkGuard,
  isLoopbackTarget,
} from './credential-lockdown.ts';

export interface ProviderConfig {
  /** 酒馆内部选中的 Provider；仅保存公开 id，不包含任何凭据。 */
  providerId: string;
  /** OpenAI 兼容 base URL（不含 /v1） */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** provider 类型：openai(默认，隐式前缀缓存) | anthropic(cache_control 断点) */
  kind: 'openai' | 'anthropic';
  /** 稳定前缀目标（OpenAI 兼容隐式前缀缓存 ≥1024 tokens 门槛，审查 §4.2） */
  prefixCacheThreshold: number;
  /** 请求超时（ms） */
  timeoutMs: number;
  /** API key 单一来源锚定：provider.json(UI 唯一权威) | env(.env.local) | none
   *  仅 loadProviderConfig 填充，供面板/日志展示；非持久化字段 */
  keySource?: 'provider.json' | 'env' | 'none';
  /** API key 指纹（前 4 + 尾 4，如 sk-N4b…Wxy），不回显完整 key */
  keyFingerprint?: string;
  /**
   * `baseUrl` 的实际来源。baseUrl 与 apiKey 是**逐字段独立回落**的，两者来源不同即
   * 「A 站地址配 B 站 key」，表现为莫名 401。仅 loadProviderConfig 填充，非持久化字段。
   */
  baseUrlSource?: 'provider.json' | 'env' | 'default' | 'override';
  /**
   * 当前组合的可疑提示（空 = 未发现不一致）。只做提示，不阻断：
   * 阻断会改变「换上游」这一正常操作的可达性。
   */
  credentialWarning?: string;
  /**
   * 写入 apiKey 时该 key 所属上游的 host（含端口，小写）。持久化在 provider.json 里，
   * 用于检测「换了 Base URL 但没换 key」。不含 key 本体，也不含路径/query。
   */
  apiKeyHost?: string;
}

/** API key 指纹：仅暴露首 4 与末 4 字符，用于面板/日志识别来源、不泄露完整密钥 */
export function fingerprintKey(key: string): string {
  if (!key) return '';
  const s = key.trim();
  if (s.length <= 8) return s.slice(0, 2) + '…';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/** Base URL 的上游身份：host:port（小写）。非法 URL 返回 null，表示无法判定、不做提示。 */
export function providerHostOf(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl.trim()).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** 运行时配置文件（UI 写入；不入库、不回显 key；可用 JG_PROVIDER_JSON 覆盖路径，测试隔离用） */
export const PROVIDER_JSON_PATH = process.env.JG_PROVIDER_JSON
  ? resolve(process.env.JG_PROVIDER_JSON)
  : process.env.JG_USER_DATA_DIR
    ? resolve(process.env.JG_USER_DATA_DIR, 'provider.json')
    : resolve(process.cwd(), 'data', 'provider.json');

export const DEFAULT_PROVIDER_ID = 'builtin.openai' as const;
/** OpenAI 兼容默认上游（本地代理/中转站缺失时的兜底） */
const DEFAULT_BASE_URL = 'https://opencode.ai/zen/go';
const PROVIDER_ID_RE = /^[a-z][a-z0-9.-]{0,63}$/;
let providerWriteSequence = 0;

/**
 * provider.json 一旦存在就必须是可解析的对象；损坏时禁止静默回退到默认
 * Provider，避免用户以为仍在使用已选择的插件 Provider。
 */
export class ProviderConfigFileError extends Error {
  readonly code = 'PROVIDER_CONFIG_FILE_INVALID';

  constructor() {
    super('Provider 配置文件损坏，已拒绝回退默认 Provider');
    this.name = 'ProviderConfigFileError';
  }
}

export class ProviderConfigWriteError extends Error {
  readonly code = 'PROVIDER_CONFIG_WRITE_FAILED';

  constructor(cause?: unknown) {
    super('Provider 配置写入失败', cause === undefined ? undefined : { cause });
    this.name = 'ProviderConfigWriteError';
  }
}

function providerIdValue(value: unknown): string {
  if (typeof value !== 'string' || !PROVIDER_ID_RE.test(value)) {
    throw new Error('Provider id 非法');
  }
  return value;
}

/**
 * 从 .env.local 加载（KEY=VALUE 每行，忽略 # 注释）。
 * P16 T-1：凭据封锁模式下**完全不读文件**——这是"零 Provider 测试"成立的前提，
 * 因为把环境变量置空并不阻止这里回退到用户的真实凭据文件。
 */
function loadDotEnvLocal(): Record<string, string> {
  if (credentialLockdownActive()) return {};
  const out: Record<string, string> = {};
  const candidates = [resolve(process.cwd(), '.env.local'), resolve(process.cwd(), '.env')];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    } catch { /* 忽略读取失败 */ }
  }
  return out;
}

/**
 * 读取电脑宿主凭据：真实进程环境优先，随后才读取仓库外的 .env.local/.env。
 * 注入参数只用于无文件副作用的边界测试；调用方仍应限制自己允许解析的凭据名。
 */
export function readLocalEnvCredential(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  fileEnv: Readonly<Record<string, string>> = loadDotEnvLocal(),
): { value: string; source: 'env' | '.env.local' } | null {
  // P16 T-1：封锁模式对进程环境与注入参数同时生效，调用方无法通过传入 env/fileEnv 绕过。
  if (credentialLockdownActive() || credentialLockdownActive(env)) return null;
  const direct = env[name];
  if (direct) return { value: direct, source: 'env' };
  const fromFile = fileEnv[name];
  if (fromFile) return { value: fromFile, source: '.env.local' };
  return null;
}

/** 读取 data/provider.json（UI 运行时配置；不存在返回空） */
export function readProviderJson(): Partial<ProviderConfig> {
  // P16 T-1：封锁模式下不读取任何 provider 配置文件（即使它存在于隔离路径）。
  if (credentialLockdownActive()) return {};
  return readProviderJsonUnlocked();
}

/**
 * 未受封锁影响的原始读取。仅供 `writeProviderJson` 做合并使用：
 * 封锁只应影响"测试看到什么"，绝不能让一次测试写入丢掉用户磁盘上的真实配置。
 */
function readProviderJsonUnlocked(): Partial<ProviderConfig> {
  if (!existsSync(PROVIDER_JSON_PATH)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(PROVIDER_JSON_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProviderConfigFileError();
    }
    const raw = parsed as Partial<ProviderConfig>;
    return {
      providerId: raw.providerId,
      baseUrl: raw.baseUrl,
      apiKey: raw.apiKey,
      model: raw.model,
      kind: raw.kind === 'anthropic' ? 'anthropic' : undefined,
      prefixCacheThreshold: raw.prefixCacheThreshold,
      timeoutMs: raw.timeoutMs,
      // 老文件没有这个字段 ⇒ 不参与一致性判定（宁可漏报，不可误报）。
      apiKeyHost: typeof raw.apiKeyHost === 'string' && raw.apiKeyHost ? raw.apiKeyHost : undefined,
    };
  } catch (error) {
    if (error instanceof ProviderConfigFileError) throw error;
    throw new ProviderConfigFileError();
  }
}

/** 写运行时配置（同目录临时文件 + rename，避免半写入；损坏文件不可被静默覆盖） */
export function writeProviderJson(partial: Partial<ProviderConfig>): void {
  // 合并基准使用原始读取：封锁模式下也不允许一次测试写入清空真实配置。
  const prev = readProviderJsonUnlocked();
  const next: Partial<ProviderConfig> = { ...prev, ...partial };
  // apiKey 变更时同步维护「这把 key 属于哪个上游」：能判定就记下，判定不了就清掉，
  // 避免拿旧 host 去比对新 key 而产生误报。
  if (partial.apiKey !== undefined) {
    const host = partial.apiKey ? providerHostOf(next.baseUrl) : null;
    if (host) next.apiKeyHost = host;
    else delete next.apiKeyHost;
  }
  const targetDir = dirname(PROVIDER_JSON_PATH);
  const tempPath = `${PROVIDER_JSON_PATH}.${process.pid}.${++providerWriteSequence}.tmp`;
  try {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(tempPath, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx' });
    renameSync(tempPath, PROVIDER_JSON_PATH);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* 保留原始写入错误 */ }
    throw new ProviderConfigWriteError(error);
  }
}

/**
 * 模块加载时的 env 快照（loadDotEnvLocal 已按封锁模式返回空）。
 * P16 T-1：封锁模式下还要剔除进程环境里的宿主凭据名，否则"置空环境变量"依旧
 * 会被真实的 `JG_API_KEY` / `DEEPSEEK_*` 顶回来。
 */
const env: Record<string, string | undefined> = (() => {
  const merged: Record<string, string | undefined> = { ...loadDotEnvLocal(), ...process.env };
  if (credentialLockdownActive()) {
    for (const name of DSH_CREDENTIAL_NAMES) delete merged[name];
  }
  return merged;
})();

/** 已打印过的 key 指纹（避免每次 loadProviderConfig 刷日志；来源变化时重新打印） */
let printedKeyAnchor = '';
/** 已打印过的凭据一致性告警（文案变化时才重新告警；不重复刷屏） */
let printedCredentialWarning = '';

/**
 * 空字符串 / 纯空白的环境变量视为"未配置"。
 * `??` 不会拦截空字符串，所以 `JG_PROVIDER_ID=''` 会被当成合法 id 送进校验并直接抛
 * `Provider id 非法`（P16 T-1 交接文档 §5.0 的隔离配方就踩到这个坑）。
 */
function envText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 检测「Base URL 与 API Key 不是同一上游」的可疑组合。
 * 只产出提示文案，绝不改变回落顺序、也绝不阻断请求：
 * 换上游是正常操作，此处失败关闭会让用户彻底无法切换。
 */
function credentialMismatchWarning(input: {
  readonly apiKey: string;
  readonly keySource: ProviderConfig['keySource'];
  readonly baseUrl: string;
  readonly baseUrlSource: ProviderConfig['baseUrlSource'];
  readonly savedKeyHost: string | undefined;
}): string | undefined {
  if (!input.apiKey) return undefined;
  const currentHost = providerHostOf(input.baseUrl);
  if (input.keySource === 'provider.json' && input.savedKeyHost && input.baseUrlSource !== 'override') {
    if (currentHost && currentHost !== input.savedKeyHost) {
      return `已保存的 API Key 属于 ${input.savedKeyHost}，当前 Base URL 指向 ${currentHost}；`
        + '换上游后需重新填写 Key，否则大概率 401。';
    }
  }
  if (input.keySource === 'provider.json' && input.baseUrlSource === 'env') {
    return 'Base URL 来自环境变量 JG_API_BASE，API Key 来自 Provider 面板：两者可能不是同一上游，请确认。';
  }
  if (input.keySource === 'env' && input.baseUrlSource === 'provider.json') {
    return 'API Key 来自环境变量 JG_API_KEY，Base URL 来自 Provider 面板：两者可能不是同一上游，请确认。';
  }
  return undefined;
}

export function loadProviderConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  const file = readProviderJson();
  const envApiKey = envText(env.JG_API_KEY);
  const envBaseUrl = envText(env.JG_API_BASE);
  let keySource: ProviderConfig['keySource'];
  let apiKey: string;
  if (overrides.apiKey) {
    keySource = 'provider.json'; // 显式 overrides 视同 UI 锚定
    apiKey = overrides.apiKey;
  } else if (file.apiKey) {
    keySource = 'provider.json'; // UI 面板唯一权威
    apiKey = file.apiKey;
  } else if (envApiKey) {
    keySource = 'env'; // 仅未在面板配置时兜底
    apiKey = envApiKey;
  } else {
    keySource = 'none';
    apiKey = '';
  }
  const baseUrl = overrides.baseUrl ?? file.baseUrl ?? envBaseUrl ?? DEFAULT_BASE_URL;
  const baseUrlSource: ProviderConfig['baseUrlSource'] = overrides.baseUrl !== undefined
    ? 'override'
    : file.baseUrl
      ? 'provider.json'
      : envBaseUrl
        ? 'env'
        : 'default';
  const credentialWarning = credentialMismatchWarning({
    apiKey,
    keySource,
    baseUrl,
    baseUrlSource,
    savedKeyHost: file.apiKeyHost,
  });
  const cfg: ProviderConfig = {
    providerId: providerIdValue(
      overrides.providerId ?? file.providerId ?? envText(env.JG_PROVIDER_ID) ?? DEFAULT_PROVIDER_ID,
    ),
    baseUrl,
    apiKey,
    model: overrides.model ?? file.model ?? envText(env.JG_MODEL) ?? 'deepseek-v4-flash',
    kind: overrides.kind ?? file.kind ?? (env.JG_PROVIDER_KIND === 'anthropic' ? 'anthropic' : 'openai'),
    prefixCacheThreshold: Number(overrides.prefixCacheThreshold ?? file.prefixCacheThreshold ?? envText(env.JG_PREFIX_THRESHOLD) ?? 1024),
    timeoutMs: Number(overrides.timeoutMs ?? file.timeoutMs ?? envText(env.JG_TIMEOUT_MS) ?? 120000),
    keySource,
    keyFingerprint: fingerprintKey(apiKey),
    baseUrlSource,
    ...(credentialWarning === undefined ? {} : { credentialWarning }),
  };
  // 单一锚定日志：仅来源或指纹变化时打印一次
  const anchor = fingerprintKey(apiKey) || (keySource === 'none' ? 'none' : '');
  if (process.env.JG_ACCESS_MODE !== 'secured') {
    if (anchor && anchor !== printedKeyAnchor) {
      printedKeyAnchor = anchor;
      const srcDesc = keySource === 'provider.json'
        ? 'provider.json（UI 面板唯一权威）'
        : keySource === 'env'
          ? 'env（.env.local，未在面板配置时的兜底）'
          : '无';
      console.log(`[Provider] key 来源=${srcDesc}${cfg.apiKey ? ` 指纹=${cfg.keyFingerprint}` : ''}`);
    }
    // 混搭组合是静默 401 的主因，必须让它在日志里可见一次（文案不含密钥）。
    if (credentialWarning !== printedCredentialWarning) {
      printedCredentialWarning = credentialWarning ?? '';
      if (credentialWarning) console.warn(`[Provider] 凭据来源可疑：${credentialWarning}`);
    }
  }
  return cfg;
}

/**
 * 配置指纹的稳定载荷。
 *
 * `baseUrlSource` / `credentialWarning` 是**诊断字段**：它们的出现或消失不代表配置变化。
 * 若把它们算进 `JSON.stringify(loadProviderConfig())`，一次「告警出现」就会被上层当成
 * 「Provider 配置变了」，进而使 canary / 绑定摘要失效。此处排除，其余字段与历史行为一致。
 */
export function providerConfigFingerprintPayload(cfg: ProviderConfig): Record<string, unknown> {
  const { baseUrlSource, credentialWarning, ...stable } = cfg;
  void baseUrlSource;
  void credentialWarning;
  return stable;
}

/** 校验配置，缺 key 时给出明确指引 */
export function assertProviderReady(cfg: ProviderConfig): void {
  if (!cfg.apiKey) {
    throw new Error(
      '缺少 API key。请在 jiuguan/ 下创建 .env.local，或在"Provider"面板填写并保存：\n' +
      'JG_API_BASE=https://opencode.ai/zen/go\n' +
      'JG_API_KEY=sk-...\n' +
      'JG_MODEL=deepseek-v4-flash'
    );
  }
}

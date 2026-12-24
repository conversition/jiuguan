/**
 * proxy 包 - Provider URL 历史记忆（测试成功即记录，供面板下拉快速切换）
 * 存储：data/provider-history.json（不含 API key；key 安全原则同 config.ts）
 * 读取优先级：JG_PROVIDER_HISTORY_JSON（测试隔离）> 默认 data/provider-history.json
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

/** 历史存储路径（env 覆盖供测试隔离；模块级 import 时捕获） */
export const PROVIDER_HISTORY_JSON = process.env.JG_PROVIDER_HISTORY_JSON
  ? resolve(process.env.JG_PROVIDER_HISTORY_JSON)
  : process.env.JG_USER_DATA_DIR
    ? resolve(process.env.JG_USER_DATA_DIR, 'provider-history.json')
    : resolve(process.cwd(), 'data', 'provider-history.json');

export interface ProviderHistoryEntry {
  /** 展示用原文（仅 trim，保留原始大小写/路径） */
  baseUrl: string;
  /** 该 URL 测试成功时用的模型 */
  model: string;
  /** 最近一次测试成功时间（ISO8601） */
  lastSuccessAt: string;
  /**
   * 该 URL 测试成功时所用 Key 的指纹（首 4 + 末 4；**不含 key 本体**）。
   * 用途：切换上游时判断当前 key 是否属于这条上游，避免拿 A 站 key 打 B 站。
   */
  keyFingerprint?: string;
}

/** 历史上限：超出丢弃最旧 */
export const MAX_HISTORY = 30;

/** 归一化 Base URL 作去重键：trim → 剥 query/hash → 去尾部 / → 小写；空串返回 '' */
export function normalizeBaseUrl(url: string): string {
  const s = url.trim().split(/[?#]/)[0].replace(/\/+$/, '');
  return s === '' ? '' : s.toLowerCase();
}

/** 只保留已知字段，并校验 keyFingerprint 类型（老文件没有该字段 → undefined，不参与判定） */
function normalizeEntry(entry: ProviderHistoryEntry): ProviderHistoryEntry {
  const fingerprint = typeof entry.keyFingerprint === 'string' && entry.keyFingerprint
    ? entry.keyFingerprint
    : undefined;
  return {
    baseUrl: entry.baseUrl,
    model: typeof entry.model === 'string' ? entry.model : '',
    lastSuccessAt: typeof entry.lastSuccessAt === 'string' ? entry.lastSuccessAt : '',
    ...(fingerprint === undefined ? {} : { keyFingerprint: fingerprint }),
  };
}

/** 读历史：文件不存在 / 非法 JSON / 非数组 → []（读不截断，截断只在写路径） */
export function readProviderHistory(): ProviderHistoryEntry[] {
  if (!existsSync(PROVIDER_HISTORY_JSON)) return [];
  try {
    const raw = JSON.parse(readFileSync(PROVIDER_HISTORY_JSON, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e): e is ProviderHistoryEntry =>
        !!e && typeof e === 'object' && typeof (e as ProviderHistoryEntry).baseUrl === 'string',
      )
      .map(normalizeEntry);
  } catch {
    return [];
  }
}

/** 写历史（mkdir + writeFile；调用方保证入参合法） */
export function writeProviderHistory(entries: ProviderHistoryEntry[]): void {
  mkdirSync(dirname(PROVIDER_HISTORY_JSON), { recursive: true });
  writeFileSync(PROVIDER_HISTORY_JSON, JSON.stringify(entries, null, 2));
}

/**
 * 记录一次测试成功：去重置顶（已存在则更新 model+指纹+时间）、截断上限、写盘；返回最新列表。
 * keyFingerprint 只存首 4 + 末 4，用于切换上游时判断「当前 key 是不是这条上游的」。
 */
export function recordProviderUrl(
  baseUrl: string,
  model: string,
  keyFingerprint?: string,
): ProviderHistoryEntry[] {
  const raw = baseUrl.trim();
  const key = normalizeBaseUrl(raw);
  if (!key) return readProviderHistory();
  const now = new Date().toISOString();
  const fingerprint = keyFingerprint?.trim() || undefined;
  const next = readProviderHistory().filter((e) => normalizeBaseUrl(e.baseUrl) !== key);
  next.unshift({
    baseUrl: raw,
    model: model?.trim() || '',
    lastSuccessAt: now,
    ...(fingerprint === undefined ? {} : { keyFingerprint: fingerprint }),
  });
  if (next.length > MAX_HISTORY) next.length = MAX_HISTORY;
  writeProviderHistory(next);
  return next;
}

/** 删除单条（按归一化匹配）；返回最新列表 */
export function removeProviderUrl(baseUrl: string): ProviderHistoryEntry[] {
  const key = normalizeBaseUrl(baseUrl);
  if (!key) return readProviderHistory();
  const next = readProviderHistory().filter((e) => normalizeBaseUrl(e.baseUrl) !== key);
  writeProviderHistory(next);
  return next;
}

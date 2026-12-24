/**
 * proxy 包 - 服务端 OpenAI 兼容配置档记忆（URL + 模型 + 独立 API Key）
 * 存储：data/provider-profiles.json（Key 仅留服务端磁盘，绝不通过 HTTP 回传前端）。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PROVIDER_JSON_PATH, fingerprintKey } from './config.ts';
import { credentialLockdownActive } from './credential-lockdown.ts';
import { normalizeBaseUrl } from './history.ts';

export const PROVIDER_PROFILES_JSON = process.env.JG_PROVIDER_PROFILES_JSON
  ? resolve(process.env.JG_PROVIDER_PROFILES_JSON)
  : process.env.JG_PROVIDER_JSON
    ? resolve(dirname(PROVIDER_JSON_PATH), 'provider-profiles.json')
    : process.env.JG_USER_DATA_DIR
      ? resolve(process.env.JG_USER_DATA_DIR, 'provider-profiles.json')
      : resolve(process.cwd(), 'data', 'provider-profiles.json');

export const MAX_PROVIDER_PROFILES = 30;
let profileWriteSequence = 0;

export interface ProviderProfileRecord {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  keyFingerprint?: string;
  kind: 'openai' | 'anthropic';
  prefixCacheThreshold: number;
  lastSuccessAt?: string;
  updatedAt: string;
}

/** 返回给前端/日志的脱敏配置档：严禁包含 apiKey 本体。 */
export interface ProviderProfileSummary {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyFingerprint?: string;
  kind: 'openai' | 'anthropic';
  prefixCacheThreshold: number;
  lastSuccessAt?: string;
  updatedAt: string;
}

export interface UpsertProviderProfileInput {
  id?: string;
  label?: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  kind?: 'openai' | 'anthropic';
  prefixCacheThreshold?: number;
  lastSuccessAt?: string;
}

function normalizeRecord(raw: unknown): ProviderProfileRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const baseUrl = typeof item.baseUrl === 'string' ? item.baseUrl.trim().replace(/\/+$/, '') : '';
  const apiKey = typeof item.apiKey === 'string' ? item.apiKey.trim() : '';
  if (!id || !normalizeBaseUrl(baseUrl) || !apiKey) return null;
  const model = typeof item.model === 'string' ? item.model.trim() : '';
  const label = typeof item.label === 'string' ? item.label.trim() : '';
  const kind = item.kind === 'anthropic' ? 'anthropic' : 'openai';
  const threshold = Number(item.prefixCacheThreshold);
  const prefixCacheThreshold = Number.isFinite(threshold) && threshold > 0 ? threshold : 1024;
  const lastSuccessAt = typeof item.lastSuccessAt === 'string' && item.lastSuccessAt.trim()
    ? item.lastSuccessAt.trim()
    : undefined;
  const updatedAt = typeof item.updatedAt === 'string' && item.updatedAt.trim()
    ? item.updatedAt.trim()
    : lastSuccessAt ?? '';
  return {
    id,
    label,
    baseUrl,
    model,
    apiKey,
    keyFingerprint: fingerprintKey(apiKey),
    kind,
    prefixCacheThreshold,
    ...(lastSuccessAt ? { lastSuccessAt } : {}),
    updatedAt,
  };
}

function readProviderProfilesUnlocked(): ProviderProfileRecord[] {
  if (!existsSync(PROVIDER_PROFILES_JSON)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(PROVIDER_PROFILES_JSON, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const out: ProviderProfileRecord[] = [];
    const seenIds = new Set<string>();
    for (const item of parsed) {
      const normalized = normalizeRecord(item);
      if (!normalized || seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

function writeProviderProfilesUnlocked(records: ProviderProfileRecord[]): void {
  const dir = dirname(PROVIDER_PROFILES_JSON);
  const tempPath = `${PROVIDER_PROFILES_JSON}.${process.pid}.${++profileWriteSequence}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tempPath, JSON.stringify(records, null, 2), { encoding: 'utf8', flag: 'wx' });
    renameSync(tempPath, PROVIDER_PROFILES_JSON);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

export function summarizeProviderProfile(record: ProviderProfileRecord): ProviderProfileSummary {
  return {
    id: record.id,
    label: record.label,
    baseUrl: record.baseUrl,
    model: record.model,
    hasKey: Boolean(record.apiKey),
    ...(record.keyFingerprint ? { keyFingerprint: record.keyFingerprint } : {}),
    kind: record.kind,
    prefixCacheThreshold: record.prefixCacheThreshold,
    ...(record.lastSuccessAt ? { lastSuccessAt: record.lastSuccessAt } : {}),
    updatedAt: record.updatedAt,
  };
}

export function readProviderProfiles(): ProviderProfileRecord[] {
  if (credentialLockdownActive()) return [];
  return readProviderProfilesUnlocked();
}

export function listProviderProfileSummaries(): ProviderProfileSummary[] {
  return readProviderProfiles().map(summarizeProviderProfile);
}

export function findProviderProfile(id: string): ProviderProfileRecord | undefined {
  const target = id.trim();
  if (!target) return undefined;
  return readProviderProfiles().find((entry) => entry.id === target);
}

export function findMatchingActiveProfileId(cfg: {
  baseUrl: string;
  apiKey: string;
  model?: string;
}): string | null {
  const urlKey = normalizeBaseUrl(cfg.baseUrl);
  const key = cfg.apiKey.trim();
  if (!urlKey || !key) return null;
  const profiles = readProviderProfiles();
  const model = cfg.model?.trim() ?? '';
  const exactModel = profiles.find((entry) => (
    normalizeBaseUrl(entry.baseUrl) === urlKey
    && entry.apiKey === key
    && entry.model === model
  ));
  if (exactModel) return exactModel.id;
  const sameCreds = profiles.find((entry) => (
    normalizeBaseUrl(entry.baseUrl) === urlKey
    && entry.apiKey === key
  ));
  return sameCreds?.id ?? null;
}

/**
 * 写入/更新已记忆配置档并置顶；允许同一 Base URL 下保留多套不同 Key 的配置。
 * 若传入 id 且 Base URL 归属一致，则原地更新（支持同配置改模型/轮换 Key）。
 */
export function upsertProviderProfile(input: UpsertProviderProfileInput): {
  profile: ProviderProfileSummary | null;
  profiles: ProviderProfileSummary[];
} {
  if (credentialLockdownActive()) return { profile: null, profiles: [] };
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const urlKey = normalizeBaseUrl(baseUrl);
  const apiKey = input.apiKey.trim();
  if (!urlKey || !apiKey) {
    return { profile: null, profiles: listProviderProfileSummaries() };
  }
  const keyFingerprint = fingerprintKey(apiKey);
  const model = input.model.trim();
  const current = readProviderProfilesUnlocked();
  const requestedId = input.id?.trim() || '';
  const existingById = requestedId
    ? current.find((entry) => entry.id === requestedId && normalizeBaseUrl(entry.baseUrl) === urlKey)
    : undefined;
  const existing = existingById ?? current.find((entry) => (
    normalizeBaseUrl(entry.baseUrl) === urlKey && entry.apiKey === apiKey
  ));
  const now = new Date().toISOString();
  const threshold = Number(input.prefixCacheThreshold);
  const nextRecord: ProviderProfileRecord = {
    id: existing?.id ?? randomUUID(),
    label: input.label !== undefined ? input.label.trim() : (existing?.label ?? ''),
    baseUrl,
    model,
    apiKey,
    keyFingerprint,
    kind: input.kind === 'anthropic' ? 'anthropic' : (input.kind === 'openai' ? 'openai' : (existing?.kind ?? 'openai')),
    prefixCacheThreshold: Number.isFinite(threshold) && threshold > 0
      ? threshold
      : (existing?.prefixCacheThreshold ?? 1024),
    ...((input.lastSuccessAt ?? existing?.lastSuccessAt)
      ? { lastSuccessAt: input.lastSuccessAt ?? existing?.lastSuccessAt }
      : {}),
    updatedAt: now,
  };
  const rest = current.filter((entry) => entry.id !== nextRecord.id);
  const next = [nextRecord, ...rest].slice(0, MAX_PROVIDER_PROFILES);
  writeProviderProfilesUnlocked(next);
  return {
    profile: summarizeProviderProfile(nextRecord),
    profiles: next.map(summarizeProviderProfile),
  };
}

export function removeProviderProfile(id: string): ProviderProfileSummary[] {
  if (credentialLockdownActive()) return [];
  const target = id.trim();
  if (!target) return listProviderProfileSummaries();
  const next = readProviderProfilesUnlocked().filter((entry) => entry.id !== target);
  writeProviderProfilesUnlocked(next);
  return next.map(summarizeProviderProfile);
}

export function clearProviderProfiles(): ProviderProfileSummary[] {
  if (credentialLockdownActive()) return [];
  writeProviderProfilesUnlocked([]);
  return [];
}

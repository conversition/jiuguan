/**
 * Phase 4.4 · 安全按需资源回退（仅 `!AUTH_RUNTIME` + `JG_ASSET_ON_DEMAND_FETCH=1` 生效）
 *
 * 设计约束：
 * - AUTH_RUNTIME 启用时严格关闭（fail-closed，保持 `/api/assets/content/*` 唯一受控出图渠道）
 * - 默认单测无 `JG_ASSET_ON_DEMAND_FETCH=1` 时保持 `409 asset-not-prepared` 契约，不破坏 P5 门禁
 * - 同 URL 单飞并发去重（inFlight map），经由调用方传入的 SSRF 校验 + safeFetchBuffer 抓取后落盘 DiskCache
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AssetOnDemandFetchResult {
  status: number;
  body: Buffer;
}

export interface AssetOnDemandDeps {
  assetId: (url: string) => string;
  normalizeUrl: (url: string) => string;
  validateSafeFetchUrl: (rawUrl: string) => string;
  safeFetch: (safeUrl: string) => Promise<AssetOnDemandFetchResult>;
  cacheGet: (id: string) => Buffer | null;
  cachePut: (id: string, body: Buffer) => void;
  markManifestCached?: (safeUrl: string, bytes: number) => void;
  resolveBuiltinVendor?: (safeUrl: string) => Buffer | null;
}

const BUILTIN_JQUERY_URLS = new Set([
  'https://code.jquery.com/jquery-3.7.1.min.js',
  'https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js',
]);
let cachedJqueryVendor: Buffer | null | undefined;

export function resolveBuiltinVendorAsset(safeUrl: string): Buffer | null {
  if (!BUILTIN_JQUERY_URLS.has(safeUrl)) return null;
  if (cachedJqueryVendor !== undefined) return cachedJqueryVendor;
  const vendorPath = resolve(import.meta.dirname, '../../data/vendor/jquery-3.7.1.min.js');
  if (!existsSync(vendorPath)) {
    cachedJqueryVendor = null;
    return null;
  }
  cachedJqueryVendor = readFileSync(vendorPath);
  return cachedJqueryVendor;
}

export type OnDemandAssetOutcome =
  | { ok: true; hit: 'cache' | 'fetched'; buf: Buffer }
  | { ok: false; reason: 'invalid-url' | 'fetch-failed'; error: string };

const inFlightByKey = new Map<string, Promise<OnDemandAssetOutcome>>();

export function isOnDemandAssetFetchEnabled(
  authRuntimeEnabled: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (authRuntimeEnabled) return false;
  return env.JG_ASSET_ON_DEMAND_FETCH === '1';
}

/**
 * 校验 → 查磁盘缓存 → 同 key 单飞抓取 → 写入缓存并返回 Buffer。
 */
export async function fetchAssetOnDemand(
  rawUrl: string,
  namespaceKey: string,
  deps: AssetOnDemandDeps,
): Promise<OnDemandAssetOutcome> {
  let safeUrl: string;
  try {
    safeUrl = deps.normalizeUrl(deps.validateSafeFetchUrl(rawUrl));
  } catch (err) {
    return { ok: false, reason: 'invalid-url', error: err instanceof Error ? err.message : 'invalid url' };
  }

  const id = deps.assetId(safeUrl);
  const cached = deps.cacheGet(id);
  if (cached) return { ok: true, hit: 'cache', buf: cached };

  const builtin = (deps.resolveBuiltinVendor ?? resolveBuiltinVendorAsset)(safeUrl);
  if (builtin && builtin.length > 0) {
    deps.cachePut(id, builtin);
    deps.markManifestCached?.(safeUrl, builtin.length);
    return { ok: true, hit: 'fetched', buf: builtin };
  }

  const flightKey = `${namespaceKey}::${id}`;
  const existing = inFlightByKey.get(flightKey);
  if (existing) return existing;

  const task = (async (): Promise<OnDemandAssetOutcome> => {
    try {
      const res = await deps.safeFetch(safeUrl);
      if (res.status < 200 || res.status >= 300 || res.body.length === 0) {
        return { ok: false, reason: 'fetch-failed', error: `HTTP ${res.status}` };
      }
      deps.cachePut(id, res.body);
      deps.markManifestCached?.(safeUrl, res.body.length);
      return { ok: true, hit: 'fetched', buf: res.body };
    } catch (err) {
      return { ok: false, reason: 'fetch-failed', error: err instanceof Error ? err.message : 'fetch failed' };
    } finally {
      inFlightByKey.delete(flightKey);
    }
  })();

  inFlightByKey.set(flightKey, task);
  return task;
}

const PAGE_URL_ATTR_RE = /\b(?:src|poster|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))|<link\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;
const PAGE_CSS_URL_RE = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;

/**
 * 从代理抓取的外部页 HTML 中提取并绝对化 http(s) 资源引用（供 manifest 增量入库）。
 */
export function extractAbsoluteUrlsFromPageHtml(html: string, baseUrl: string): string[] {
  const found = new Set<string>();
  const addRef = (raw: string | undefined): void => {
    const t = String(raw ?? '').trim();
    if (!t || t.startsWith('#') || /^(?:data|blob|javascript|mailto|tel|about):/i.test(t)) return;
    try {
      const abs = new URL(t, baseUrl);
      abs.hash = '';
      if (/^https?:$/i.test(abs.protocol)) found.add(abs.toString());
    } catch { /* 忽略畸形相对引用 */ }
  };
  for (const m of html.matchAll(PAGE_URL_ATTR_RE)) addRef(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6]);
  for (const m of html.matchAll(PAGE_CSS_URL_RE)) addRef(m[1] ?? m[2] ?? m[3]);
  return [...found];
}

/**
 * 离线 MVU 远程 import 白名单映射、vendor SHA-256 验真与 ESM->VM 改写器
 * - 只放行显式登记的 MVU kernel / mvu_zod CDN URL
 * - 未授权任何远程 import 一律 fail-closed 抛错，杜绝运行期联网或任意远端代码执行
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export type MvuRemoteTarget = 'mvu-kernel' | 'mvu-zod';

export interface VendorManifestEntry {
  id: string;
  file: string;
  sha256: string;
  bytes: number;
}

export interface VendorManifest {
  version: number;
  generatedAt: string;
  entries: VendorManifestEntry[];
}

export interface VendorVerifyResult {
  ok: boolean;
  entries: VendorManifestEntry[];
  error?: string;
}

export interface PreparedOfflineScript {
  code: string;
  resolvedImports: Array<{ url: string; target: MvuRemoteTarget }>;
  exportsSchema: boolean;
}

const MVU_KERNEL_PATTERNS: readonly RegExp[] = [
  /^https:\/\/(?:testingcf\.)?cdn\.jsdelivr\.net\/gh\/MagicalAstrogy\/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle\.js$/i,
  /^https:\/\/testingcf\.jsdelivr\.net\/gh\/MagicalAstrogy\/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle\.js$/i,
];

const MVU_ZOD_PATTERNS: readonly RegExp[] = [
  /^https:\/\/(?:testingcf\.jsdelivr\.net|cdn\.jsdelivr\.net)\/gh\/StageDog\/tavern_resource(?:@[^/]+)?\/dist\/util\/mvu_zod\.js$/i,
];

const DEFAULT_MANIFEST_PATH = resolve('data', 'vendor', 'manifest.json');

/** 分类远程 import URL：返回可离线代理解析的目标名，未登记返回 null */
export function classifyMvuRemoteUrl(url: string): MvuRemoteTarget | null {
  const clean = url.trim();
  if (MVU_KERNEL_PATTERNS.some((re) => re.test(clean))) return 'mvu-kernel';
  if (MVU_ZOD_PATTERNS.some((re) => re.test(clean))) return 'mvu-zod';
  return null;
}

/** 判定一组远程 import URL 是否可完全离线解析 */
export function isOfflineResolvableScript(remoteImports: readonly string[]): boolean {
  if (remoteImports.length === 0) return false;
  return remoteImports.every((url) => classifyMvuRemoteUrl(url) !== null);
}

/** 读取 vendor manifest.json */
export function loadVendorManifest(manifestPath = DEFAULT_MANIFEST_PATH): VendorManifest {
  if (!existsSync(manifestPath)) {
    throw new Error(`vendor manifest 不存在: ${manifestPath}`);
  }
  const raw = readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw) as VendorManifest;
}

/** 校验 data/vendor/manifest.json 与磁盘产物 SHA-256 及离线纯洁性 */
export function verifyOfflineVendorBundle(manifestPath = DEFAULT_MANIFEST_PATH): VendorVerifyResult {
  if (!existsSync(manifestPath)) {
    return { ok: false, entries: [], error: `manifest 不存在: ${manifestPath}` };
  }
  const manifest = loadVendorManifest(manifestPath);
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    return { ok: false, entries: [], error: 'manifest entries 为空' };
  }
  const baseDir = dirname(manifestPath);
  for (const entry of manifest.entries) {
    const filePath = isAbsolute(entry.file) ? entry.file : resolve(baseDir, entry.file);
    if (!existsSync(filePath)) {
      return { ok: false, entries: manifest.entries, error: `产物缺失: ${entry.file}` };
    }
    const buf = readFileSync(filePath);
    const digest = createHash('sha256').update(buf).digest('hex');
    if (digest !== entry.sha256 || buf.byteLength !== entry.bytes) {
      return { ok: false, entries: manifest.entries, error: `SHA-256 或字节长度校验失败: ${entry.file}` };
    }
  }
  return { ok: true, entries: manifest.entries };
}

function rewriteImportStatements(source: string): {
  stripped: string;
  resolvedImports: Array<{ url: string; target: MvuRemoteTarget }>;
} {
  const resolvedImports: Array<{ url: string; target: MvuRemoteTarget }> = [];
  const importRegex = /^[ \t]*import\s+(?:(?:\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$,\s*]+)\s+from\s+)?['"]([^'"\n]+)['"]\s*;?[ \t]*$/gm;
  const stripped = source.replace(importRegex, (_full, url: string) => {
    const target = classifyMvuRemoteUrl(url);
    if (!target) {
      throw new Error(`拒绝未登记的远程 import（offline fail-closed）: ${url}`);
    }
    resolvedImports.push({ url, target });
    return `/* [offline-resolved:${target}] */`;
  });
  return { stripped, resolvedImports };
}

function rewriteExportStatements(code: string): { code: string; exportsSchema: boolean } {
  const exportsSchema = /\bexport\s+(?:const|let|var|function|default)\b/.test(code);
  const transformed = code
    .replace(/^[ \t]*export\s+(const|let|var|function|class)\b/gm, '$1')
    .replace(/^[ \t]*export\s+default\s+/gm, 'const __mvu_default_export__ = ')
    .replace(/^[ \t]*export\s*\{[^}]*\}\s*;?[ \t]*$/gm, '');
  return { code: transformed, exportsSchema };
}

/** 将角色卡 ESM MVU/Schema 脚本改写为可在沙箱 VM 执行的离线代码 */
export function prepareOfflineMvuScript(source: string): PreparedOfflineScript {
  const { stripped, resolvedImports } = rewriteImportStatements(source);
  const { code, exportsSchema } = rewriteExportStatements(stripped);
  return { code, resolvedImports, exportsSchema };
}

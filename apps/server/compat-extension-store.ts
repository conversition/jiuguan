/**
 * SillyTavern 原生前端扩展发现与本地包加载器（fail-closed）
 * - 扫描 data/st-extensions/<id>/manifest.json
 * - 强制路径逃逸检查（禁止 ..、绝对路径、http(s):// 或 // 远程入口）
 * - 计算扩展包 SHA-256 摘要，仅在逐卡显式授权 allowStExtensions 后下发运行包
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export interface StExtensionManifest {
  display_name?: string;
  js?: string;
  css?: string;
  author?: string;
  version?: string;
  homePage?: string;
  description?: string;
  loading_order?: number;
}

export interface StExtensionSummary {
  id: string;
  displayName: string;
  author: string;
  version: string;
  description: string;
  hasCss: boolean;
  loadingOrder: number;
  contentHash: string;
}

export interface StExtensionBundle extends StExtensionSummary {
  entryJs: string;
  styleCss: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function resolveSafeAssetPath(extDir: string, rawRel: unknown): string | null {
  if (typeof rawRel !== 'string') return null;
  const rel = rawRel.trim();
  if (!rel) return null;
  if (/^(?:https?:)?\/\//i.test(rel) || isAbsolute(rel)) {
    throw new Error(`扩展包含禁止的外部或绝对路径: ${rel}`);
  }
  const abs = resolve(extDir, rel);
  const back = relative(extDir, abs);
  if (!back || back.startsWith('..') || isAbsolute(back)) {
    throw new Error(`扩展路径越界（path traversal）: ${rel}`);
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`扩展声明的文件不存在: ${rel}`);
  }
  return abs;
}

function loadOneExtension(rootDir: string, id: string): StExtensionBundle | null {
  if (!SAFE_ID_RE.test(id)) return null;
  const extDir = resolve(rootDir, id);
  const manifestPath = resolve(extDir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as StExtensionManifest;
  const jsPath = resolveSafeAssetPath(extDir, manifest.js);
  if (!jsPath) return null;
  const cssPath = manifest.css ? resolveSafeAssetPath(extDir, manifest.css) : null;
  const entryJs = readFileSync(jsPath, 'utf8');
  const styleCss = cssPath ? readFileSync(cssPath, 'utf8') : '';
  const contentHash = createHash('sha256').update(entryJs).update('\n/*css*/\n').update(styleCss).digest('hex').slice(0, 24);
  return {
    id,
    displayName: typeof manifest.display_name === 'string' && manifest.display_name.trim() ? manifest.display_name.trim() : id,
    author: typeof manifest.author === 'string' ? manifest.author.trim() : '',
    version: typeof manifest.version === 'string' ? manifest.version.trim() : '1.0.0',
    description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
    hasCss: styleCss.length > 0,
    loadingOrder: Number.isFinite(manifest.loading_order) ? Number(manifest.loading_order) : 100,
    contentHash,
    entryJs,
    styleCss,
  };
}

export class CompatExtensionStore {
  constructor(private rootDir = resolve('data', 'st-extensions')) {}

  listBundles(): StExtensionBundle[] {
    if (!existsSync(this.rootDir)) return [];
    const bundles: StExtensionBundle[] = [];
    for (const name of readdirSync(this.rootDir)) {
      const full = resolve(this.rootDir, name);
      if (!statSync(full).isDirectory()) continue;
      const loaded = loadOneExtension(this.rootDir, name);
      if (loaded) bundles.push(loaded);
    }
    return bundles.sort((a, b) => a.loadingOrder - b.loadingOrder || a.id.localeCompare(b.id));
  }

  listSummaries(): StExtensionSummary[] {
    return this.listBundles().map(({ entryJs: _js, styleCss: _css, ...summary }) => summary);
  }
}

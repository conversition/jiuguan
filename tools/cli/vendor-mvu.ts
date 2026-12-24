/**
 * 离线打包与验证 MVU 无头运行时：
 * - 默认构建：使用本地 esbuild 将 mvu-headless-runtime-entry.ts (+ zod) 打包为 data/vendor/mvu-headless-runtime.js
 *   并生成含 SHA-256 与字节数的 data/vendor/manifest.json（100% 离线构建与运行）
 * - 可选参数 --fetch：额外拉取远程 MagVarUpdate reference bundle 到 data/vendor/mvu-bundle.js（仅作审计参考）
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const URL = 'https://testingcf.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@beta/artifact/bundle.js';
const MIRROR = 'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@beta/artifact/bundle.js';
const OUT_DIR = resolve('data', 'vendor');
const ENTRY_FILE = resolve('packages', 'sandbox', 'src', 'mvu-headless-runtime-entry.ts');
const OUT_RUNTIME_FILE = 'mvu-headless-runtime.js';

interface ManifestEntry {
  id: string;
  file: string;
  sha256: string;
  bytes: number;
}

function loadEsbuild(): { build: (opts: Record<string, unknown>) => Promise<unknown> } {
  const req = createRequire(import.meta.url);
  try {
    return req('esbuild');
  } catch {
    return req(resolve('node_modules', '.pnpm', 'node_modules', 'esbuild', 'lib', 'main.js'));
  }
}

async function buildOfflineRuntime(): Promise<ManifestEntry> {
  mkdirSync(OUT_DIR, { recursive: true });
  const esbuild = loadEsbuild();
  const outfile = resolve(OUT_DIR, OUT_RUNTIME_FILE);
  await esbuild.build({
    entryPoints: [ENTRY_FILE],
    outfile,
    bundle: true,
    platform: 'neutral',
    mainFields: ['module', 'main'],
    format: 'iife',
    target: 'node22',
    minify: false,
    charset: 'utf8',
    legalComments: 'none',
  });
  const buf = readFileSync(outfile);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {
    id: 'mvu-headless-runtime',
    file: OUT_RUNTIME_FILE,
    sha256,
    bytes: buf.byteLength,
  };
}

async function fetchOptionalReferenceBundle(): Promise<void> {
  for (const url of [URL, MIRROR]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const text = await res.text();
      writeFileSync(resolve(OUT_DIR, 'mvu-bundle.js'), text, 'utf8');
      console.log(`下载参考 bundle: ${url} (${text.length} chars)`);
      return;
    } catch (err) {
      console.warn(`跳过 ${url}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

async function main(): Promise<void> {
  const runtimeEntry = await buildOfflineRuntime();
  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: [runtimeEntry],
  };
  writeFileSync(resolve(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`构建离线 MVU 运行时完成: ${runtimeEntry.file} (${runtimeEntry.bytes} bytes, sha256=${runtimeEntry.sha256.slice(0, 12)}...)`);
  if (process.argv.includes('--fetch')) {
    await fetchOptionalReferenceBundle();
  }
}

main().catch((err) => {
  console.error('vendor-mvu 构建失败:', err);
  process.exit(1);
});

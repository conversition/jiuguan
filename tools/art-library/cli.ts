import { randomInt, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { getArtLibrary, renderComfyImage, type ArtStyle } from '../../apps/server/comfy-bridge.ts';
import { getMossLibrary } from '../../apps/server/comfy-moss.ts';
import { stylePolicySchema } from '../../apps/server/art-style-policy.ts';

const base = resolve(import.meta.dirname, '../..');
const library = join(basename(base) === 'dist-runtime' ? dirname(base) : base, 'art-library');
const instructions = '请查看 art-library/README.md。';
const usage = '可用命令为 --verify、list、draw、render。render 通过标准输入读取 UTF-8 JSON。';

function pick(styles: ArtStyle[]) {
  if (!styles.length) throw new Error('当前没有可抽取的画风。' + instructions);
  return styles[randomInt(styles.length)]!;
}

async function readRequest(): Promise<unknown> {
  if (process.stdin.isTTY) throw new Error(usage);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 65536) throw new Error('出图请求超过 64 KiB。');
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Error('出图请求需要有效的 UTF-8 JSON。'); }
}

function outputFolder(root: string) {
  const folder = join(root, 'outputs');
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() || relative(folder, realpathSync.native(folder))) {
    throw new Error('请确认 art-library/outputs 是普通本地目录。');
  }
  return folder;
}

async function renderOne(root: string, style: ArtStyle, value: Record<string, unknown>) {
  const { positive, negative, seed } = value;
  const policy=stylePolicySchema.optional().safeParse(value.stylePolicy);
  if (!policy.success || Object.keys(value).some(k => !['styleId', 'expectedFingerprint', 'positive', 'negative', 'seed', 'stylePolicy'].includes(k))
    || typeof positive !== 'string' || !positive.trim() || (negative !== undefined && typeof negative !== 'string')
    || (seed !== undefined && (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0))) {
    throw new Error('请核对出图字段、提示词和随机种子。' + instructions);
  }
  outputFolder(root); // Check before spending GPU time and again after the remote wait.
  const result = await renderComfyImage(root, { styleId: style.id, expectedFingerprint: style.fingerprint,
    positive: positive.trim(), negative: negative?.trim(), seed, stylePolicy: policy.data });
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[result.mime];
  try {
    const path = join(outputFolder(root), randomUUID() + '.' + extension);
    writeFileSync(path, result.data, { flag: 'wx', mode: 0o600 });
    return { styleId: style.id, workflow: style.workflow, seed: result.seed, path };
  } catch {
    throw new Error('ComfyUI 已出图，本地写入失败。请检查 outputs 目录与 ComfyUI 历史，避免重复生成。');
  }
}

/** The CLI accepts only card selections. No arbitrary URL, graph or output path. */
export async function artCommand(root: string, args: string[], read = readRequest) {
  const [command] = args;
  if (args.length !== 1 || !['--verify', 'list', 'draw', 'render'].includes(command)) throw new Error(usage);
  const lib = getArtLibrary(root);
  if (command === '--verify') {
    outputFolder(root);
    const web=getMossLibrary(root);
    return {enabled:lib.enabled||web.enabled,count:lib.styles.length,webMossCount:web.styles.length,
      reason:web.enabled && !lib.styles.length?undefined:lib.reason,networkChecked:false};
  }
  if (command === 'list') return lib;
  if (!lib.enabled || !lib.styles.length) throw new Error((lib.reason ?? '没有可用画风。') + instructions);
  if (command === 'draw') return pick(lib.styles);
  const data = await read();
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(usage);
  const request = data as Record<string, unknown>;
  const style = lib.styles.find(s => s.id === request.styleId && s.fingerprint === request.expectedFingerprint);
  if (!style) throw new Error('画风卡不可用或已变更，请重新列出或抽取画风。');
  return renderOne(root, style, request);
}

async function menu() {
  const { styles, reason } = getArtLibrary(library);
  console.log('酒馆画风库 · 单张出图');
  const web=getMossLibrary(library);
  if (web.enabled) console.log('酒馆网页另有 '+web.styles.length+' 个 MOSS 三阶段画风，请在右下角「配图」或 MiniMax「本幕配图」使用。');
  if (reason && (!web.enabled || styles.length)) console.log(reason);
  if (!styles.length) {
    if (web.enabled) return;
    console.log(instructions);
    return;
  }
  styles.forEach((s, i) => console.log(i + 1, stripVTControlCharacters(s.name), '·', s.workflow));
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = (await ui.question('输入编号选卡，回车随机抽一张，Q 退出 > ')).trim();
    if (/^q$/i.test(choice)) return;
    const style = choice ? styles[Number(choice) - 1] : pick(styles);
    if (!style) throw new Error('无效的画风编号。');
    console.log('已选', stripVTControlCharacters(style.name), '·', style.id, '· 工作流', style.workflow);
    const positive = (await ui.question('画面描述（留空仅抽卡）> ')).trim();
    if (!positive) return;
    const negative = (await ui.question('反向提示词（可留空）> ')).trim();
    if (!/^y$/i.test((await ui.question('提交本机 ComfyUI 生成一张？[y/N] ')).trim())) return;
    const result = await renderOne(library, style, { positive, negative });
    console.log('种子', result.seed, '· 图片已保存至', result.path);
  } finally { ui.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length === 2) await menu();
    else console.log(JSON.stringify(await artCommand(library, process.argv.slice(2))));
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : '画风任务失败。' }));
    process.exitCode = 1;
  }
}

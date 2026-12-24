/** A standalone reading copy. Only chat_log and its user-uploaded pictures
 * are visible. No card scripts, templates or user-defined regexes run here. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readFile, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaSignature } from './media-assets.ts';
import { visibleProse } from './screenplay.ts';

type Message = { id: number; round: number; role: 'assistant' | 'user'; offset: number; size: number };
const maxLine = 64 * 1024 ** 2;
const title = (round: number) => round ? `第 ${round} 回` : '开场';
const escape = (s: string) => s.replace(/[&<>"']/gu, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// Store byte positions, not the complete conversation. In particular, the
// worldbook and embedding tables that follow chat_log are never materialized.
async function index(file: string, sid: string) {
  let offset = 0, pending = 0;
  let cols: string[] | undefined;
  const rows: Message[] = [], parts: Buffer[] = [];
  const input = createReadStream(file);
  function line(bytes: Buffer) {
    if (offset === 0) {
      const header = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(header) || header[1] !== sid) throw new Error('阅读副本的会话不匹配');
    } else if (bytes[0] !== 32) {
      if (cols) return false;
      const [table, names] = JSON.parse(bytes.toString('utf8'));
      if (table === 'chat_log') {
        if (!Array.isArray(names) || !['id', 'role', 'round', 'content'].every(n => names.includes(n))
          || new Set(names).size !== names.length) throw new Error('阅读副本缺少消息字段');
        cols = names;
      }
    } else if (cols) {
      const data = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(data) || data.length !== cols.length) throw new Error('消息字段不匹配');
      const id = data[cols.indexOf('id')], round = data[cols.indexOf('round')], role = data[cols.indexOf('role')];
      if ((role === 'user' || role === 'assistant') && Number.isSafeInteger(id) && id > 0 &&
        Number.isSafeInteger(round) && round >= 0) rows.push({ id, round, role, offset, size: bytes.length });
    }
    offset += bytes.length + 1;
    return true;
  }
  scan: for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      pending += part.length;
      if (pending > maxLine) throw new Error('消息记录过大');
      parts.push(part);
      if (end < 0) break;
      const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts, pending);
      parts.length = pending = 0;
      if (!line(bytes)) break scan;
      start = end + 1;
    }
  }
  if (pending) line(Buffer.concat(parts));
  if (!cols) throw new Error('阅读副本缺少会话消息');
  return { rows: rows.sort((a, b) => a.round - b.round || a.id - b.id), column: (cols as string[]).indexOf('content') };
}

async function textAt(file: FileHandle, row: Message, column: number) {
  const buffer = Buffer.allocUnsafe(row.size);
  for (let n = 0; n < row.size;) {
    const { bytesRead } = await file.read(buffer, n, row.size - n, row.offset + n);
    if (!bytesRead) throw new Error('消息文件不完整');
    n += bytesRead;
  }
  const text = JSON.parse(buffer.toString('utf8'))[column];
  if (typeof text !== 'string') return '';
  if (row.role === 'user') return text;
  const narrative = visibleProse({ text });
  // When a preset marks a body, only that body belongs in a shareable copy.
  const game = [...narrative.matchAll(/<game(?:\s[^>]*)?>([\s\S]*?)(?:<\/game\s*>|$)/giu)];
  return (game.length ? game.map(m => m[1]).join('\n\n') : narrative).trim();
}

async function attachments(stage: string, id: number): Promise<unknown[]> {
  const dir = join(stage, 'attachments'), path = join(dir, id + '.json');
  try {
    const parent = await lstat(dir);
    if (parent.isSymbolicLink() || !parent.isDirectory()) return [];
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxLine) return [];
    const images = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(images) && images.length <= 32 ? images : [];
  } catch { return []; }
}

async function preview(image: unknown, number: number) {
  if (!image || typeof image !== 'object' || !('dataUrl' in image)) return '';
  const url = image.dataUrl;
  if (typeof url !== 'string' || url.length > 32 * 1024 ** 2) return '';
  const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/u.exec(url);
  if (!match) return '';
  const raw = Buffer.from(match[2]!, 'base64');
  if (match[1] === 'image/gif' ? !/^GIF8[79]a$/.test(raw.toString('ascii', 0, 6)) : !mediaSignature(raw, match[1]!)) return '';
  try {
    // Decode only known raster formats. Re-encoding strips camera metadata,
    // file names and any appended payload. Show a still for animated uploads.
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(raw, { limitInputPixels: 48_000_000, pages: 1 })
      .autoOrient().resize({ width: 1440, height: 1440, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84 }).toBuffer({ resolveWithObject: true });
    return `<img loading="lazy" decoding="async" width="${info.width}" height="${info.height}" alt="随消息上传的图片 ${number}" src="data:image/webp;base64,${data.toString('base64')}">`;
  } catch { return ''; }
}

const css = `
:root{color-scheme:light dark;--paper:#faf8f2;--ink:#302f2a;--mute:#746c60;--rule:#dbd5c8;--accent:#85512e;--wash:#f2eee4}
@media(prefers-color-scheme:dark){:root{--paper:#20201f;--ink:#e9e5db;--mute:#bcb4a7;--rule:#4f4b45;--accent:#f1bc91;--wash:#2a2926}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:50rem;padding:clamp(1.2rem,6vw,4rem);background:var(--paper);color:var(--ink);font:1.125rem/1.95 "Songti SC","Noto Serif CJK SC","SimSun",serif}
header{border-bottom:1px solid var(--rule);padding-bottom:1.5rem}
h1{margin:.2rem 0 .5rem;font-size:clamp(2rem,6vw,2.7rem);letter-spacing:.1em;line-height:1.45}
small,details,a,h3,footer{font:normal .9rem/1.7 system-ui,sans-serif;color:var(--mute)}
small,h3{color:var(--accent);letter-spacing:.08em}
a{color:var(--accent);text-underline-offset:.22em}
header div{display:flex;align-items:baseline;justify-content:space-between;gap:1rem;flex-wrap:wrap}
details{border-bottom:1px solid var(--rule);padding:.8rem 0}
summary{cursor:pointer;color:var(--ink)}
nav{display:grid;grid-template-columns:repeat(auto-fill,minmax(5rem,1fr));gap:.4rem;max-height:45vh;overflow:auto;margin-top:.75rem}
nav a{border-radius:.3rem;text-align:center;background:var(--wash);padding:.4rem;text-decoration:none}
nav a:hover{color:var(--ink);text-decoration:underline}
section{scroll-margin-top:1rem}
h2{display:flex;align-items:center;gap:1rem;font-size:1.25rem;margin:2.5rem 0 1.25rem}
h2:after{content:"";height:1px;flex:1;background:var(--rule)}
section:target h2{color:var(--accent)}
article{margin:1.3rem 0}
article.user{background:var(--wash);border-inline-start:.15rem solid var(--accent);padding:.9rem 1.15rem}
h3{margin:0 0 .4rem;font-weight:600}
p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-break:strict;orphans:3;widows:3}
img{display:block;max-width:100%;height:auto;margin:.75rem auto;break-inside:avoid}
footer{display:flex;justify-content:space-between;margin-top:3rem;padding-top:1.2rem;border-top:1px solid var(--rule)}
@media print{body{background:white;color:black;padding:0;font-size:12pt}details,footer,a{display:none}h2,h3{break-after:avoid}img{max-height:70vh;object-fit:contain}}
`;

export async function writeReader(stage: string, sid: string): Promise<void> {
  const source = join(stage, 'conversation.jsonl');
  const stat = await lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('会话文件无效');
  const { rows, column } = await index(source, sid);
  const rounds = [...new Set(rows.map(row => row.round))];
  const hash = createHash('sha256').update(css).digest('base64');
  const page = join(stage, 'reader.html');
  const out = await open(page, 'wx', 0o600);
  try {
    const input = await open(source, 'r');
    try {
      await out.writeFile(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'sha256-${hash}'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>酒馆 · 会话阅读副本</title><style>${css}</style></head><body id="top">
<header><small>酒馆 · 离线阅读</small><h1>会话记录</h1><div><span>${rounds.filter(r => r > 0).length} 回 · ${rows.length} 条消息</span>
${rounds.length ? `<a href="#r${rounds.at(-1)}">跳至末回 ↓</a>` : ''}</div></header>
<main>`);
      if (rounds.length) {
        await out.writeFile('<details><summary>回合目录</summary><nav aria-label="回合目录">' +
          rounds.map(r => `<a href="#r${r}">${title(r)}</a>`).join('') + '</nav></details>');
      } else await out.writeFile('<p>这段会话还没有正文。</p>');
      let current = -1;
      for (const row of rows) {
        const user = row.role === 'user';
        if (current !== row.round) {
          await out.writeFile(`${current < 0 ? '' : '</section>'}<section id="r${row.round}"><h2>${title(row.round)}</h2>`);
          current = row.round;
        }
        const text = await textAt(input, row, column);
        const hasPictures = user && /(?:^|\n)\[图片\d*[:：]/u.test(text);
        const body = hasPictures ? text.replace(/^\[图片\d*[:：][^\r\n]*\][ \t]*\r?$/gmu, '').trimEnd() : text;
        await out.writeFile(`<article class="${row.role}"><h3>${user ? '我' : '正文'}</h3>${body ? `<p dir="auto">${escape(body)}</p>` : ''}`);
        if (hasPictures) {
          const images = await attachments(stage, row.id);
          if (!images.length) await out.writeFile('<small>图片附件不可用</small>');
          for (let i = 0; i < images.length; i++) {
            await out.writeFile(await preview(images[i], i + 1) || '<small>图片预览不可用</small>');
          }
        } else if (!body) await out.writeFile('<small>本条没有可显示的正文</small>');
        await out.writeFile('</article>');
      }
      await out.writeFile(`${current < 0 ? '' : '</section>'}</main><footer><span>会话记录终</span><a href="#top">返回开头 ↑</a></footer></body></html>`);
    } finally { await input.close(); }
  } catch (error) {
    await out.close();
    await unlink(page).catch(() => {});
    throw error;
  }
  await out.close();
}

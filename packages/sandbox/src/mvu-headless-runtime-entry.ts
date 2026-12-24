/**
 * 离线无头 MVU 内核运行时入口（供 esbuild 打包进 data/vendor/mvu-headless-runtime.js）
 * - 将 Zod v4 (`z`) 打包进沙箱同域，避免宿主 Function 原型链逃逸
 * - 提供 window.Mvu / registerMvuSchema / eventOn / eventEmit / <UpdateVariable> 解析与 Schema 约束
 */
import { z } from 'zod';

type ZodDefLike = {
  type?: string;
  shape?: Record<string, ZodSchemaLike>;
  innerType?: ZodSchemaLike;
  defaultValue?: unknown;
  in?: ZodSchemaLike;
  out?: ZodSchemaLike & { _zod?: { def?: { transform?: (v: unknown, ctx: unknown) => unknown } } };
};

interface ZodSchemaLike {
  safeParse?: (v: unknown) => { success: boolean; data?: unknown };
  _zod?: { def?: ZodDefLike };
}

type EventHandler = (data?: unknown) => void;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cloneSafe<T>(val: T): T {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => cloneSafe(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = cloneSafe((val as Record<string, unknown>)[key]);
  }
  return out as T;
}

function splitPath(path: string): string[] {
  const segs = path.replace(/\[(['"]?)(.*?)\1\]/g, '.$2').split('.').filter(Boolean);
  for (const seg of segs) {
    if (FORBIDDEN_KEYS.has(seg)) throw new Error(`禁止写入危险路径段: ${seg}`);
  }
  return segs;
}

function getByPath(root: Record<string, unknown>, path: string): unknown {
  let cur: unknown = root;
  for (const seg of splitPath(path)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setByPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const segs = splitPath(path);
  if (segs.length === 0) return;
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    const next = cur[seg];
    if (!next || typeof next !== 'object') cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]] = value;
}

function unsetByPath(root: Record<string, unknown>, path: string): void {
  const segs = splitPath(path);
  if (segs.length === 0) return;
  let cur: unknown = root;
  for (let i = 0; i < segs.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return;
    cur = (cur as Record<string, unknown>)[segs[i]];
  }
  if (cur && typeof cur === 'object') delete (cur as Record<string, unknown>)[segs[segs.length - 1]];
}

interface ParseCursor {
  src: string;
  pos: number;
}

function skipWs(c: ParseCursor): void {
  while (c.pos < c.src.length && /\s/.test(c.src[c.pos])) c.pos++;
}

function parseJsString(c: ParseCursor): string {
  const quote = c.src[c.pos++];
  let out = '';
  while (c.pos < c.src.length && c.src[c.pos] !== quote) {
    if (c.src[c.pos] === '\\' && c.pos + 1 < c.src.length) {
      c.pos++;
      const ch = c.src[c.pos++];
      out += ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch;
      continue;
    }
    out += c.src[c.pos++];
  }
  if (c.src[c.pos] === quote) c.pos++;
  return out;
}

function parseJsObject(c: ParseCursor): Record<string, unknown> {
  c.pos++;
  const obj: Record<string, unknown> = {};
  skipWs(c);
  while (c.pos < c.src.length && c.src[c.pos] !== '}') {
    let key = '';
    if (c.src[c.pos] === '"' || c.src[c.pos] === "'") {
      key = parseJsString(c);
    } else {
      const start = c.pos;
      while (c.pos < c.src.length && !/[:,\s}]/.test(c.src[c.pos])) c.pos++;
      key = c.src.slice(start, c.pos);
    }
    skipWs(c);
    if (c.src[c.pos] === ':') c.pos++;
    const val = parseJsValue(c);
    if (key && !FORBIDDEN_KEYS.has(key)) obj[key] = val;
    skipWs(c);
    if (c.src[c.pos] === ',') c.pos++;
    skipWs(c);
  }
  if (c.src[c.pos] === '}') c.pos++;
  return obj;
}

function parseJsArray(c: ParseCursor): unknown[] {
  c.pos++;
  const arr: unknown[] = [];
  skipWs(c);
  while (c.pos < c.src.length && c.src[c.pos] !== ']') {
    arr.push(parseJsValue(c));
    skipWs(c);
    if (c.src[c.pos] === ',') c.pos++;
    skipWs(c);
  }
  if (c.src[c.pos] === ']') c.pos++;
  return arr;
}

function parseJsValue(c: ParseCursor): unknown {
  skipWs(c);
  const ch = c.src[c.pos];
  if (ch === '"' || ch === "'" || ch === '`') return parseJsString(c);
  if (ch === '{') return parseJsObject(c);
  if (ch === '[') return parseJsArray(c);
  const start = c.pos;
  while (c.pos < c.src.length && !/[,)}\]]/.test(c.src[c.pos])) c.pos++;
  const token = c.src.slice(start, c.pos).trim();
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;
  if (token === 'undefined' || token === '') return undefined;
  const num = Number(token);
  return Number.isNaN(num) ? token : num;
}

function parseArgList(rawArgs: string): unknown[] {
  const c: ParseCursor = { src: rawArgs, pos: 0 };
  const args: unknown[] = [];
  skipWs(c);
  while (c.pos < c.src.length) {
    args.push(parseJsValue(c));
    skipWs(c);
    if (c.src[c.pos] === ',') {
      c.pos++;
      skipWs(c);
      continue;
    }
    if (c.pos < c.src.length) c.pos++;
  }
  return args;
}

function applyJsonPatch(target: Record<string, unknown>, patchJson: string): void {
  const ops = JSON.parse(patchJson) as Array<{ op?: string; path?: string; value?: unknown }>;
  if (!Array.isArray(ops)) return;
  for (const op of ops) {
    if (!op || typeof op.path !== 'string') continue;
    const dotPath = op.path.replace(/^\//, '').replace(/\//g, '.');
    if (op.op === 'remove') unsetByPath(target, dotPath);
    if (op.op === 'add' || op.op === 'replace') setByPath(target, dotPath, op.value);
  }
}

function applyUpdateCommand(target: Record<string, unknown>, fnName: string, args: unknown[]): void {
  const path = typeof args[0] === 'string' ? args[0] : '';
  if (!path) return;
  if (fnName === 'unset') {
    unsetByPath(target, path);
    return;
  }
  if (fnName === 'set') {
    const nextVal = args.length >= 3 ? args[2] : args[1];
    setByPath(target, path, nextVal);
    return;
  }
  if (fnName === 'add') {
    const prev = Number(getByPath(target, path) ?? 0);
    const delta = Number(args[1] ?? 0);
    setByPath(target, path, (Number.isNaN(prev) ? 0 : prev) + (Number.isNaN(delta) ? 0 : delta));
  }
}

function applyUpdateVariableBlock(block: string, target: Record<string, unknown>): boolean {
  let touched = false;
  const trimmed = block.trim();
  if (trimmed.startsWith('[')) {
    applyJsonPatch(target, trimmed);
    return true;
  }
  const cmdRegex = /_\.(set|add|unset)\s*\(/g;
  let match: RegExpExecArray | null = null;
  while ((match = cmdRegex.exec(block)) !== null) {
    const startIdx = match.index + match[0].length;
    const endIdx = findClosingParen(block, startIdx);
    if (endIdx < 0) continue;
    const args = parseArgList(block.slice(startIdx, endIdx));
    applyUpdateCommand(target, match[1], args);
    touched = true;
    cmdRegex.lastIndex = endIdx + 1;
  }
  return touched;
}

function findClosingParen(src: string, start: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0) return i;
  }
  return -1;
}

function readDefaultVal(def: ZodDefLike): unknown {
  return typeof def.defaultValue === 'function' ? def.defaultValue() : cloneSafe(def.defaultValue);
}

function reconcileObject(shape: Record<string, ZodSchemaLike>, value: unknown): unknown {
  const isObj = value !== null && typeof value === 'object' && !Array.isArray(value);
  const src = isObj ? (value as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  let hasDefined = isObj;
  for (const key of Object.keys(shape)) {
    const next = reconcileNode(shape[key], src[key]);
    if (next !== undefined) {
      out[key] = next;
      hasDefined = true;
    }
  }
  return hasDefined ? out : undefined;
}

function reconcilePipe(schema: ZodSchemaLike, def: ZodDefLike, value: unknown): unknown {
  if (!def.in) return value;
  const parsedFull = value !== undefined ? schema.safeParse?.(value) : undefined;
  if (parsedFull?.success) return parsedFull.data;
  const innerVal = reconcileNode(def.in, value);
  if (innerVal === undefined) return undefined;
  const afterInner = schema.safeParse?.(innerVal);
  if (afterInner?.success) return afterInner.data;
  const transformFn = def.out?._zod?.def?.transform;
  if (typeof transformFn !== 'function') return innerVal;
  try {
    return transformFn(innerVal, { addIssue: () => undefined, path: [] });
  } catch (err) {
    console.warn('[mvu-headless] transform failed:', err instanceof Error ? err.message : String(err));
    return innerVal;
  }
}

function reconcileNode(schema: ZodSchemaLike | undefined, value: unknown): unknown {
  const def = schema?._zod?.def;
  if (!schema || !def) return value;
  if (value !== undefined) {
    const direct = schema.safeParse?.(value);
    if (direct?.success) return direct.data;
  }
  if (def.type === 'prefault' || def.type === 'default') {
    const seed = value === undefined ? readDefaultVal(def) : value;
    return def.type === 'prefault' && def.innerType ? reconcileNode(def.innerType, seed) : seed;
  }
  if (def.type === 'optional') return value === undefined ? undefined : reconcileNode(def.innerType, value);
  if (def.type === 'nullable') return value === null ? null : reconcileNode(def.innerType, value);
  if (def.type === 'readonly' || def.type === 'catch') return reconcileNode(def.innerType, value);
  if (def.type === 'pipe') return reconcilePipe(schema, def, value);
  if (def.type === 'object' && def.shape) return reconcileObject(def.shape, value);
  return value;
}

function getLastChatMessage(g: Record<string, unknown>): Record<string, unknown> | null {
  const st = g.SillyTavern as { getContext?: () => { chat?: Array<Record<string, unknown>> } } | undefined;
  const chat = st?.getContext?.()?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return null;
  return chat[chat.length - 1] ?? null;
}

function extractUpdateBlocks(content: string): string[] {
  const blocks: string[] = [];
  const regex = /<UpdateVariable>([\s\S]*?)<\/UpdateVariable>/gi;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(content)) !== null) blocks.push(match[1]);
  return blocks;
}

function installMvuHeadlessRuntime(): void {
  const g = globalThis as Record<string, unknown>;
  const listeners = new Map<string, EventHandler[]>();
  const state = {
    stat_data: {} as Record<string, unknown>,
    display_data: {} as Record<string, unknown>,
    delta_data: {} as Record<string, unknown>,
  };
  let activeSchema: ZodSchemaLike | null = null;

  const reconcileState = (): void => {
    if (!activeSchema) return;
    const next = reconcileNode(activeSchema, state.stat_data);
    if (next && typeof next === 'object') state.stat_data = next as Record<string, unknown>;
  };

  const applyMessageText = (text: string): boolean => {
    const blocks = extractUpdateBlocks(text);
    if (blocks.length === 0) return false;
    const draft = cloneSafe(state.stat_data);
    let touched = false;
    for (const block of blocks) {
      if (applyUpdateVariableBlock(block, draft)) touched = true;
    }
    if (!touched) return false;
    state.stat_data = draft;
    reconcileState();
    return true;
  };

  const prevEventOn = typeof g.eventOn === 'function' ? (g.eventOn as (e: string, fn: EventHandler) => void) : null;
  const on = (event: string, fn: EventHandler): void => {
    const list = listeners.get(event) ?? [];
    list.push(fn);
    listeners.set(event, list);
    prevEventOn?.(event, fn);
  };

  const emit = (event: string, data?: unknown): void => {
    if (event === 'VARIABLE_UPDATE_ENDED') {
      const last = getLastChatMessage(g);
      const blockedTurn = Boolean(last && (last.is_user === true || last.is_system === true));
      if (!blockedTurn) {
        const msgText = typeof last?.content === 'string' ? last.content : typeof (data as { messageContent?: unknown })?.messageContent === 'string' ? (data as { messageContent: string }).messageContent : '';
        if (msgText) applyMessageText(msgText);
        reconcileState();
      }
    }
    for (const fn of listeners.get(event) ?? []) {
      try {
        fn(data);
      } catch (err) {
        console.warn('[mvu-headless] listener error:', err instanceof Error ? err.message : String(err));
      }
    }
  };

  const registerMvuSchema = (schema: ZodSchemaLike): ZodSchemaLike => {
    activeSchema = schema;
    reconcileState();
    return schema;
  };

  const mvuApi = {
    events: {
      VARIABLE_UPDATE_STARTED: 'VARIABLE_UPDATE_STARTED',
      VARIABLE_UPDATE_ENDED: 'VARIABLE_UPDATE_ENDED',
      SINGLE_VARIABLE_UPDATED: 'SINGLE_VARIABLE_UPDATED',
    },
    on,
    emit,
    registerMvuSchema,
    getMvuData: () => ({ stat_data: cloneSafe(state.stat_data), display_data: cloneSafe(state.display_data), delta_data: cloneSafe(state.delta_data), schema: activeSchema }),
    replaceMvuData: (next: { stat_data?: Record<string, unknown> }) => {
      if (next?.stat_data && typeof next.stat_data === 'object') state.stat_data = cloneSafe(next.stat_data);
      reconcileState();
    },
    parseMessage: (text: string) => {
      applyMessageText(text);
      return cloneSafe(state.stat_data);
    },
    get: (path: string) => getByPath(state.stat_data, path),
    set: (path: string, value: unknown) => {
      setByPath(state.stat_data, path, value);
      reconcileState();
    },
  };

  g.z = z;
  g.Mvu = mvuApi;
  g.mvu = mvuApi;
  g.registerMvuSchema = registerMvuSchema;
  g.eventOn = on;
  g.eventEmit = emit;
  if (g.window && typeof g.window === 'object') {
    const win = g.window as Record<string, unknown>;
    win.z = z;
    win.Mvu = mvuApi;
    win.mvu = mvuApi;
    win.registerMvuSchema = registerMvuSchema;
  }
}

installMvuHeadlessRuntime();

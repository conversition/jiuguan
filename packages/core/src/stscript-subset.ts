/**
 * core 包 - 受控 SillyTavern STscript 子集解释器
 * 仅开放显式白名单命令：
 *   /echo, /pass, /getvar, /setvar, /addvar, /delvar, /let, /if, /send, /trigger, /sys, /gen
 * 任何未知斜杠命令或危险键名（__proto__/constructor/prototype）一律 fail-closed 拒绝执行。
 */
export type StScriptAction =
  | { type: 'send'; text: string }
  | { type: 'trigger' }
  | { type: 'sys'; content: string };

export interface StScriptExecOptions {
  /** 初始只读可见变量（VMS / 桥接状态 + globals） */
  initialVars?: Record<string, unknown>;
  /** 可选异步文本生成回调（仅 /gen 在已授权旁路生成时调用） */
  onGenerate?: (prompt: string) => Promise<string>;
  /** 可选异步系统消息落库回调（仅 /sys 在已授权扩展写消息时调用） */
  onSysMessage?: (content: string) => Promise<void>;
  /** 每次调用最大命令步数（防死循环） */
  maxCommands?: number;
  /** /if 嵌套最大深度 */
  maxDepth?: number;
}

export interface StScriptExecResult {
  pipe: string;
  setVars: Record<string, unknown>;
  delVars: string[];
  actions: StScriptAction[];
  executedCount: number;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_COMMANDS = new Set([
  'echo', 'pass', 'getvar', 'setvar', 'addvar', 'delvar',
  'let', 'if', 'send', 'trigger', 'sys', 'gen',
]);

function assertSafeVarName(name: string): string {
  const clean = name.trim();
  if (!clean) throw new Error('STscript 变量名为空');
  if (FORBIDDEN_KEYS.has(clean)) throw new Error(`禁止访问危险变量名: ${clean}`);
  return clean;
}

/** 按未加引号的 `|` 拆分管道步骤 */
export function splitStPipeline(script: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote) {
      if (ch === '\\' && i + 1 < script.length) {
        buf += ch + script[++i];
        continue;
      }
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '|') {
      if (buf.trim()) parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function unquote(token: string): string {
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1).replace(/\\(["'\\nrt])/g, (_m, c: string) => (
      c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c
    ));
  }
  return token;
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;
    if (raw[i] === '"' || raw[i] === "'") {
      const q = raw[i++];
      let val = '';
      while (i < raw.length && raw[i] !== q) {
        if (raw[i] === '\\' && i + 1 < raw.length) val += raw[i++] + raw[i++];
        else val += raw[i++];
      }
      if (raw[i] === q) i++;
      tokens.push(unquote(`${q}${val}${q}`));
      continue;
    }
    const start = i;
    while (i < raw.length && !/\s/.test(raw[i])) i++;
    tokens.push(raw.slice(start, i));
  }
  return tokens;
}

function parseNamedAndRest(rawArgs: string): { named: Record<string, string>; positional: string[]; restText: string } {
  const tokens = tokenizeArgs(rawArgs);
  const named: Record<string, string> = {};
  const positional: string[] = [];
  let firstPosIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const eq = tokens[i].indexOf('=');
    if (firstPosIdx < 0 && eq > 0) {
      const k = tokens[i].slice(0, eq).trim();
      if (/^[a-zA-Z_][\w-]*$/.test(k)) {
        named[k] = unquote(tokens[i].slice(eq + 1));
        continue;
      }
    }
    if (firstPosIdx < 0) firstPosIdx = i;
    positional.push(tokens[i]);
  }
  return { named, positional, restText: positional.join(' ') };
}

function resolveMacros(text: string, pipe: string, readVar: (k: string) => unknown): string {
  return text
    .replace(/\{\{pipe\}\}/gi, pipe)
    .replace(/\{\{(?:getvar|var)::([^}]+)\}\}/gi, (_m, k: string) => {
      const v = readVar(assertSafeVarName(k));
      return v === undefined || v === null ? '' : String(v);
    });
}

function evalCondition(left: string, op: string, right: string): boolean {
  const nl = Number(left);
  const nr = Number(right);
  const bothNum = left !== '' && right !== '' && !Number.isNaN(nl) && !Number.isNaN(nr);
  switch (op) {
    case '==':
    case 'eq': return bothNum ? nl === nr : left === right;
    case '!=':
    case 'neq': return bothNum ? nl !== nr : left !== right;
    case '>':
    case 'gt': return bothNum ? nl > nr : left > right;
    case '>=':
    case 'gte': return bothNum ? nl >= nr : left >= right;
    case '<':
    case 'lt': return bothNum ? nl < nr : left < right;
    case '<=':
    case 'lte': return bothNum ? nl <= nr : left <= right;
    case 'contains':
    case 'in': return left.includes(right);
    default: throw new Error(`不支持的条件比较符: ${op}`);
  }
}

interface ExecState {
  pipe: string;
  locals: Map<string, unknown>;
  setVars: Record<string, unknown>;
  delVars: Set<string>;
  actions: StScriptAction[];
  executedCount: number;
  maxCommands: number;
  maxDepth: number;
  initialVars: Record<string, unknown>;
  onGenerate?: (prompt: string) => Promise<string>;
  onSysMessage?: (content: string) => Promise<void>;
}

function readRuntimeVar(st: ExecState, key: string): unknown {
  const safe = assertSafeVarName(key);
  if (st.locals.has(safe)) return st.locals.get(safe);
  if (st.delVars.has(safe)) return undefined;
  if (Object.hasOwn(st.setVars, safe)) return st.setVars[safe];
  return st.initialVars[safe];
}

async function execSingleStep(rawCmd: string, st: ExecState, depth: number): Promise<void> {
  if (depth > st.maxDepth) throw new Error(`STscript 嵌套深度超过上限 (${st.maxDepth})`);
  if (++st.executedCount > st.maxCommands) throw new Error(`STscript 命令步数超过上限 (${st.maxCommands})`);
  const match = rawCmd.trim().match(/^\/([a-zA-Z_][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!match) throw new Error(`非法的 STscript 语句（必须以 /command 开头）: ${rawCmd.slice(0, 60)}`);
  const cmd = match[1].toLowerCase();
  if (!ALLOWED_COMMANDS.has(cmd)) throw new Error(`不支持的 STscript 命令（fail-closed）: /${cmd}`);

  const rawArgs = resolveMacros(match[2] ?? '', st.pipe, (k) => readRuntimeVar(st, k));
  const rawTrimmed = unquote(rawArgs.trim());
  const { named, positional, restText } = parseNamedAndRest(rawArgs);

  if (cmd === 'echo' || cmd === 'pass') { st.pipe = rawTrimmed; return; }
  if (cmd === 'getvar') {
    const k = assertSafeVarName(named.key ?? positional[0] ?? '');
    const v = readRuntimeVar(st, k);
    st.pipe = v === undefined || v === null ? '' : String(v);
    return;
  }
  if (cmd === 'setvar') {
    const key = assertSafeVarName(named.key ?? positional[0] ?? '');
    const val = named.key !== undefined ? restText : positional.slice(1).join(' ');
    st.delVars.delete(key);
    st.setVars[key] = val;
    st.pipe = val;
    return;
  }
  if (cmd === 'addvar') {
    const key = assertSafeVarName(named.key ?? positional[0] ?? '');
    const deltaRaw = named.key !== undefined ? restText : (positional[1] ?? '0');
    const prev = Number(readRuntimeVar(st, key) ?? 0);
    const delta = Number(deltaRaw);
    if (Number.isNaN(delta)) throw new Error(`/addvar 增量非数值: ${deltaRaw}`);
    const next = (Number.isNaN(prev) ? 0 : prev) + delta;
    st.delVars.delete(key);
    st.setVars[key] = next;
    st.pipe = String(next);
    return;
  }
  if (cmd === 'delvar') {
    const key = assertSafeVarName(named.key ?? positional[0] ?? '');
    delete st.setVars[key];
    st.delVars.add(key);
    return;
  }
  if (cmd === 'let') {
    const key = assertSafeVarName(named.key ?? positional[0] ?? '');
    const val = named.key !== undefined ? restText : positional.slice(1).join(' ');
    st.locals.set(key, val);
    return;
  }
  if (cmd === 'send') {
    if (rawTrimmed) st.actions.push({ type: 'send', text: rawTrimmed });
    st.pipe = rawTrimmed;
    return;
  }
  if (cmd === 'trigger') { st.actions.push({ type: 'trigger' }); return; }
  if (cmd === 'sys') {
    if (!st.onSysMessage) throw new Error('/sys 需要角色卡开启扩展写消息授权');
    if (rawTrimmed) {
      await st.onSysMessage(rawTrimmed);
      st.actions.push({ type: 'sys', content: rawTrimmed });
    }
    st.pipe = rawTrimmed;
    return;
  }
  if (cmd === 'gen') {
    if (!st.onGenerate) throw new Error('/gen 需要角色卡开启旁路生成授权 (allowBypassGeneration)');
    st.pipe = await st.onGenerate(rawTrimmed);
    return;
  }
  if (cmd === 'if') {
    const left = named.left ?? positional[0] ?? '';
    const op = named.rule ?? positional[1] ?? '==';
    const right = named.right ?? positional[2] ?? '';
    const subStart = named.left !== undefined ? 0 : 3;
    const subCmd = positional.slice(subStart).join(' ').trim();
    if (!evalCondition(left, op, right) || !subCmd) return;
    for (const subStep of splitStPipeline(subCmd)) {
      await execSingleStep(subStep, st, depth + 1);
    }
  }
}

/** 执行受控 STscript 管道脚本 */
export async function executeStScriptSubset(
  script: string,
  opts: StScriptExecOptions = {},
): Promise<StScriptExecResult> {
  const st: ExecState = {
    pipe: '',
    locals: new Map(),
    setVars: {},
    delVars: new Set(),
    actions: [],
    executedCount: 0,
    maxCommands: opts.maxCommands ?? 32,
    maxDepth: opts.maxDepth ?? 8,
    initialVars: opts.initialVars ?? {},
    onGenerate: opts.onGenerate,
    onSysMessage: opts.onSysMessage,
  };
  for (const step of splitStPipeline(script)) {
    await execSingleStep(step, st, 0);
  }
  return {
    pipe: st.pipe,
    setVars: st.setVars,
    delVars: [...st.delVars],
    actions: st.actions,
    executedCount: st.executedCount,
  };
}

/**
 * core 包 - Skill 系统
 * 公共格式：data/skills/<skill-name>/SKILL.md
 *   ---
 *   name: 技能名
 *   description: 何时使用（触发判断依据）
 *   version: 1.0
 *   enabled: true
 *   ---
 *   <指令正文（markdown，平台读取后注入 <Skill 指令> 块）>
 *
 * 用法：
 *   - listSkills()      扫描文件夹，识别公共格式
 *   - addSkill / setEnabled / deleteSkill   增删改
 *   - matchSkills(query) 并行匹配用户输入 vs 各 skill 描述 → 命中的 skill 正文
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, basename, dirname, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createWholeSkillAdmission,
  planBudgetedSkillAdmission,
  type AdmittedSkill,
  type BudgetedSkillAdmissionPlan,
  type SkillAdmissionCandidate,
  type SkillSelectionReason,
} from '../../agent-policy/src/skill-admission.ts';

/** Keep Skill storage inside the same isolated user-data root as sessions and learning proposals. */
export const DEFAULT_SKILLS_DIR = process.env.JG_USER_DATA_DIR
  ? join(process.env.JG_USER_DATA_DIR, 'skills')
  : join('data', 'skills');

export interface SkillInfo {
  name: string;
  description: string;
  /** 显式触发词（逗号分隔；命中即强相关，补足语义泛化不足） */
  keywords: string[];
  version: string;
  enabled: boolean;
  /** SKILL.md 路径 */
  path: string;
  /** Exact digest of the complete SKILL.md bytes that produced this metadata snapshot. */
  documentIdentityDigest: string;
  /** 文风层(style) / 战术层(tactical)：区分文风指令与战术技能 */
  role?: string;
  /** 会话默认文风底座 */
  default?: boolean;
  /** 可作 nsfw 增强注入的文风 */
  nsfw?: boolean;
  /** 来源追踪：<file>#<uid>（文风库条目 uid / 世界书 entry id） */
  source?: string;
  /** 源内容 sha256，用于「源变化→重生成」判定 */
  sourceHash?: string;
  /** 文风库稳定 id（前端选择器回显） */
  styleId?: string;
  /** 自动战术 Skill 互斥组；同组每轮最多准入一个。 */
  conflictGroup?: string;
  /** 通用 Agent Skill Header。旧 Skill 可省略，由兼容读模型推导。 */
  kind?: 'foundation' | 'policy' | 'procedure' | 'style' | 'validator';
  /** 领域稳定标识，例如 style / story / arc / npc / memory。 */
  domain?: string;
  /** 允许消费该 Skill 的 Agent capability id。 */
  capabilityIds: string[];
  /** 允许消费该 Skill 的 Agent task kind。 */
  taskKinds: string[];
  /** plan / execute / validate / learn。 */
  phases: string[];
  /** nsf / nsfw；空数组表示旧数据尚未声明，而不是允许全部。 */
  contentModes: string[];
  /** 作用域上限。 */
  scopeLevel?: 'session' | 'card' | 'global' | 'world';
  /** 非 global Skill 的精确作用域选择器；不得暴露到公共仓库读模型。 */
  scopeSelector?: string;
  /** Skill 本身的风险标签；不授予写权限。 */
  risk?: 'advisory' | 'proposal' | 'write';
  /** 候选发布状态；legacy 数据缺省由服务端兼容层推导。 */
  lifecycle?: string;
  /** builtin / filesystem / imported / learned；旧值由服务端兼容层归一化。 */
  sourceType?: string;
  /** 领域评估器稳定 id。 */
  evaluatorId?: string;
  /** 不可变候选的父版本摘要。 */
  parentDigest?: string;
  /** 依赖 Skill id，仅作为 DAG 约束，不会隐式装载。 */
  requiresSkills: string[];
  /** Skill 希望使用的工具；最终必须与 Ticket 白名单取交集。 */
  desiredTools: string[];
}

export interface SkillDocumentSnapshot {
  readonly skill: SkillInfo;
  readonly body: string;
  readonly documentIdentityDigest: string;
}

/** Raised when a caller tries to mutate a document that no longer matches its reviewed snapshot. */
export class SkillDocumentRevisionConflictError extends Error {
  readonly code = 'skill-document-revision-stale' as const;

  constructor() {
    super('Skill document changed after it was reviewed');
    this.name = 'SkillDocumentRevisionConflictError';
  }
}

export type SkillScopeDigestKind = 'session' | 'card' | 'world';

/**
 * Domain-separated opaque selector shared by live Sessions and filesystem manifests.
 * Raw session/card/world identifiers must never cross the shadow-observer boundary.
 */
export function skillScopeIdentityDigest(kind: SkillScopeDigestKind, rawSelector: string): string {
  if (kind !== 'session' && kind !== 'card' && kind !== 'world') {
    throw new TypeError('Skill scope digest kind is invalid');
  }
  if (typeof rawSelector !== 'string') throw new TypeError('Skill scope selector must be a string');
  const normalized = rawSelector.normalize('NFC').trim();
  if (normalized.length < 1 || normalized.length > 4_096) {
    throw new TypeError('Skill scope selector must be non-empty and bounded');
  }
  return `sha256:${createHash('sha256')
    .update(`jiuguan.agent-skill.scope.v1\u0000${kind}\u0000${normalized}`, 'utf8')
    .digest('hex')}`;
}

export function skillDocumentIdentityDigest(raw: string): string {
  return `sha256:${createHash('sha256')
    .update('jiuguan.agent-skill.document.v1\u0000', 'utf8')
    .update(raw, 'utf8')
    .digest('hex')}`;
}

function assertSnapshotPathInsideRoot(snapshot: SkillDocumentSnapshot, dir: string): void {
  const root = resolve(dir);
  const documentPath = resolve(snapshot.skill.path);
  const skillDir = dirname(documentPath);
  const relativeSkillDir = relative(root, skillDir);
  if (basename(documentPath).toLocaleLowerCase('en-US') !== 'skill.md'
    || relativeSkillDir.length < 1
    || relativeSkillDir.startsWith('..')
    || relativeSkillDir.includes('/')
    || relativeSkillDir.includes('\\')) {
    throw new TypeError('Skill snapshot path is outside the configured catalog root');
  }
}

function readReviewedSkillDocument(
  snapshot: SkillDocumentSnapshot,
  dir: string,
): { readonly meta: Record<string, string>; readonly body: string } {
  assertSnapshotPathInsideRoot(snapshot, dir);
  let raw: string;
  try {
    raw = readFileSync(snapshot.skill.path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SkillDocumentRevisionConflictError();
    }
    throw error;
  }
  if (skillDocumentIdentityDigest(raw) !== snapshot.documentIdentityDigest) {
    throw new SkillDocumentRevisionConflictError();
  }
  return parseSkillMd(raw);
}

/** 解析 SKILL.md：frontmatter（--- 包裹的 key: value）+ 正文 */
export function parseSkillMd(content: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {};
  let body = content;
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].trim(), value = kv[2].trim();
      if ((key === 'risk' || key === 'riskTier') && key in meta && meta[key] !== value) {
        meta[key] = 'conflicting';
      } else meta[key] = value;
    }
    body = m[2].trim();
  }
  return { meta, body };
}

/** 序列化为 SKILL.md（frontmatter 规范化）；extra 为扩展元数据（role/default/nsfw/source/sourceHash/styleId 等，向前兼容） */
export function renderSkillMd(
  name: string,
  description: string,
  version: string,
  enabled: boolean,
  body: string,
  keywords: string[] = [],
  extra: Record<string, string | boolean> = {},
): string {
  const extraLines = Object.entries(extra).map(([k, v]) => `${k}: ${typeof v === 'boolean' ? v : v}`);
  return `---\nname: ${name}\ndescription: ${description}\nversion: ${version}\nenabled: ${enabled}${keywords.length ? `\nkeywords: ${keywords.join(',')}` : ''}${extraLines.length ? `\n${extraLines.join('\n')}` : ''}\n---\n\n${body.trim()}\n`;
}

/** 解析 keywords 字段（逗号分隔） */
function parseKeywords(meta: Record<string, string>): string[] {
  return (meta.keywords ?? '')
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Flat frontmatter keeps legacy SKILL.md human-editable; list fields use CSV. */
function parseCsv(meta: Record<string, string>, key: string): string[] {
  return (meta[key] ?? '')
    .split(/[,，]/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

/** 解析布尔 frontmatter 字段（缺省 undefined） */
function parseBool(v: string | undefined): boolean | undefined {
  return v === undefined ? undefined : v === 'true';
}

/** 从 frontmatter 提取扩展字段（供 setSkillEnabled 等重写时透传，避免丢失） */
const EXTRA_KEYS = [
  'role', 'default', 'nsfw', 'source', 'sourceHash', 'styleId', 'conflictGroup',
  'kind', 'domain', 'capabilityIds', 'taskKinds', 'phases', 'contentModes',
  'scopeLevel', 'scopeSelector', 'risk', 'lifecycle', 'sourceType', 'evaluatorId', 'parentDigest',
  'requiresSkills', 'desiredTools', 'riskTier', 'tools', 'requiredTools', 'allowedTools',
] as const;
function extraFromMeta(meta: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of EXTRA_KEYS) if (meta[k] !== undefined) out[k] = meta[k];
  return out;
}

// Compatibility applies only to legacy narrative advice. Keep the raw document
// and its identity unchanged, including when the user toggles the Skill.
function legacyNarrativeTechnique(skill: SkillInfo, meta: Record<string, string>): boolean {
  if (skill.contentModes.length !== 1 || skill.contentModes[0] !== 'nsf'
    || skill.risk !== 'advisory' || (meta.riskTier !== undefined && meta.riskTier !== 'advisory')
    || meta.tools || meta.requiredTools || meta.allowedTools || skill.nsfw || skill.desiredTools.length
    || skill.requiresSkills.length || skill.parentDigest || skill.sourceType === 'learned'
    || skill.capabilityIds.some(id => !['story.plan', 'prompt.compose', 'style.compose'].includes(id))
    || skill.taskKinds.some(task => !['conversation-turn', 'story-continuation'].includes(task))
    || skill.phases.some(phase => !['plan', 'execute'].includes(phase))
    || (skill.domain && !['story', 'style', 'narrative'].includes(skill.domain))
    || /NSFW|敏感动作|仅限安全|仅限普通|仅限非成人|禁止跨模式|仅限\s*NSF|NSF[- ]only|禁止成人|全年龄限定/iu
      .test([skill.name, skill.description, skill.role, skill.evaluatorId, ...skill.keywords].join(' '))) return false;
  return (!skill.kind || skill.kind === 'procedure' || skill.kind === 'style')
    && (/分镜|导演|文风控制|叙事技法/u.test(skill.name) || skill.domain === 'narrative');
}

export function skillDocumentSnapshot(entryName: string, mdPath: string, raw: string): SkillDocumentSnapshot {
  const { meta, body } = parseSkillMd(raw);
  const documentIdentityDigest = skillDocumentIdentityDigest(raw);
  const skill: SkillInfo = {
    name: meta.name ?? entryName,
    description: meta.description ?? '',
    keywords: parseKeywords(meta),
    version: meta.version ?? '1.0',
    enabled: meta.enabled !== 'false',
    path: mdPath,
    documentIdentityDigest,
    role: meta.role,
    default: parseBool(meta.default),
    nsfw: parseBool(meta.nsfw),
    source: meta.source,
    sourceHash: meta.sourceHash,
    styleId: meta.styleId,
    conflictGroup: meta.conflictGroup,
    kind: meta.kind as SkillInfo['kind'],
    domain: meta.domain,
    capabilityIds: parseCsv(meta, 'capabilityIds'),
    taskKinds: parseCsv(meta, 'taskKinds'),
    phases: parseCsv(meta, 'phases'),
    contentModes: parseCsv(meta, 'contentModes'),
    scopeLevel: meta.scopeLevel as SkillInfo['scopeLevel'],
    scopeSelector: meta.scopeSelector,
    risk: meta.risk as SkillInfo['risk'],
    lifecycle: meta.lifecycle,
    sourceType: meta.sourceType,
    evaluatorId: meta.evaluatorId,
    parentDigest: meta.parentDigest,
    requiresSkills: parseCsv(meta, 'requiresSkills'),
    desiredTools: parseCsv(meta, 'desiredTools'),
  };
  if (legacyNarrativeTechnique(skill, meta)) skill.contentModes = ['nsf', 'nsfw'];
  return Object.freeze({ skill: Object.freeze(skill), body, documentIdentityDigest });
}

/** Read every SKILL.md exactly once so metadata, body and document identity cannot be mixed. */
export function listSkillDocuments(dir = DEFAULT_SKILLS_DIR): SkillDocumentSnapshot[] {
  if (!existsSync(dir)) return [];
  const out: SkillDocumentSnapshot[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mdPath = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(mdPath)) continue;
    const raw = readFileSync(mdPath, 'utf8');
    out.push(skillDocumentSnapshot(entry.name, mdPath, raw));
  }
  return out.sort((a, b) => a.skill.name.localeCompare(b.skill.name, 'zh'));
}

/** 扫描 data/skills 下的 skill 目录（各含 SKILL.md），返回全部 skill（按名称排序） */
export function listSkills(dir = DEFAULT_SKILLS_DIR): SkillInfo[] {
  return listSkillDocuments(dir).map((snapshot) => snapshot.skill);
}

/** 新增 skill：写 data/skills/<name>/SKILL.md（目录已存在则更新） */
export function addSkill(
  input: {
    name: string; description: string; content: string; keywords?: string[]; version?: string; enabled?: boolean;
    role?: string; default?: boolean; nsfw?: boolean; source?: string; sourceHash?: string; styleId?: string; conflictGroup?: string;
    kind?: SkillInfo['kind']; domain?: string; capabilityIds?: string[]; taskKinds?: string[]; phases?: string[];
    contentModes?: string[]; scopeLevel?: SkillInfo['scopeLevel']; scopeSelector?: string;
    risk?: SkillInfo['risk']; lifecycle?: string;
    sourceType?: string; evaluatorId?: string; parentDigest?: string; requiresSkills?: string[]; desiredTools?: string[];
  },
  dir = DEFAULT_SKILLS_DIR,
): SkillInfo {
  const name = input.name.trim();
  if (!name) throw new Error('技能名不能为空');
  // 防路径穿越：技能名只允许 [\w] 或中文字符（CJK 统一表意 + 扩展）
  if (!/^[\w一-鿿-]+$/.test(name)) throw new Error(`非法技能名: ${name}（仅允许中文/字母/数字/下划线/中划线）`);
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  const mdPath = join(skillDir, 'SKILL.md');
  const body = input.content.trim();
  if (!body) throw new Error('技能指令正文不能为空');
  const keywords = (input.keywords ?? []).map((s) => s.trim()).filter(Boolean);
  const extra: Record<string, string | boolean> = {};
  if (input.role) extra.role = input.role;
  if (input.default !== undefined) extra.default = input.default;
  if (input.nsfw !== undefined) extra.nsfw = input.nsfw;
  if (input.source) extra.source = input.source;
  if (input.sourceHash) extra.sourceHash = input.sourceHash;
  if (input.styleId) extra.styleId = input.styleId;
  if (input.conflictGroup) extra.conflictGroup = input.conflictGroup;
  if (input.kind) extra.kind = input.kind;
  if (input.domain) extra.domain = input.domain;
  if (input.capabilityIds?.length) extra.capabilityIds = input.capabilityIds.join(',');
  if (input.taskKinds?.length) extra.taskKinds = input.taskKinds.join(',');
  if (input.phases?.length) extra.phases = input.phases.join(',');
  if (input.contentModes?.length) extra.contentModes = input.contentModes.join(',');
  if (input.scopeLevel) extra.scopeLevel = input.scopeLevel;
  if (input.scopeSelector) extra.scopeSelector = input.scopeSelector;
  if (input.risk) extra.risk = input.risk;
  if (input.lifecycle) extra.lifecycle = input.lifecycle;
  if (input.sourceType) extra.sourceType = input.sourceType;
  if (input.evaluatorId) extra.evaluatorId = input.evaluatorId;
  if (input.parentDigest) extra.parentDigest = input.parentDigest;
  if (input.requiresSkills?.length) extra.requiresSkills = input.requiresSkills.join(',');
  if (input.desiredTools?.length) extra.desiredTools = input.desiredTools.join(',');
  const raw = renderSkillMd(
    name, input.description.trim(), input.version ?? '1.0', input.enabled ?? true, body, keywords, extra,
  );
  writeFileSync(mdPath, raw, 'utf8');
  return skillDocumentSnapshot(name, mdPath, raw).skill;
}

/** 启停 */
export function setSkillEnabled(name: string, enabled: boolean, dir = DEFAULT_SKILLS_DIR): SkillInfo {
  const skill = findSkill(name, dir);
  if (!skill) throw new Error(`技能不存在: ${name}`);
  const { meta, body } = parseSkillMd(readFileSync(skill.path, 'utf8'));
  // 透传扩展元数据，避免启停重写时丢失 role/default/nsfw/source/sourceHash/styleId
  const raw = renderSkillMd(
    meta.name ?? name, meta.description ?? '', meta.version ?? '1.0', enabled,
    body, parseKeywords(meta), extraFromMeta(meta),
  );
  writeFileSync(skill.path, raw, 'utf8');
  return skillDocumentSnapshot(meta.name ?? name, skill.path, raw).skill;
}

/**
 * Enable or disable exactly the document that a caller reviewed.
 *
 * The full-document digest prevents a permission decision made from one header from being
 * applied to a newer document with different provenance or ownership metadata.
 */
export function setSkillEnabledFromSnapshot(
  snapshot: SkillDocumentSnapshot,
  enabled: boolean,
  dir = DEFAULT_SKILLS_DIR,
): SkillInfo {
  const { meta, body } = readReviewedSkillDocument(snapshot, dir);
  const raw = renderSkillMd(
    meta.name ?? snapshot.skill.name,
    meta.description ?? '',
    meta.version ?? '1.0',
    enabled,
    body,
    parseKeywords(meta),
    extraFromMeta(meta),
  );
  writeFileSync(snapshot.skill.path, raw, 'utf8');
  return skillDocumentSnapshot(meta.name ?? snapshot.skill.name, snapshot.skill.path, raw).skill;
}

/** 删除（仅删用户层目录） */
export function deleteSkill(name: string, dir = DEFAULT_SKILLS_DIR): void {
  const skill = findSkill(name, dir);
  if (!skill) throw new Error(`技能不存在: ${name}`);
  rmSync(skill.dir, { recursive: true, force: true });
}

/** Delete exactly the reviewed Skill document, failing closed when its revision drifted. */
export function deleteSkillFromSnapshot(
  snapshot: SkillDocumentSnapshot,
  dir = DEFAULT_SKILLS_DIR,
): void {
  readReviewedSkillDocument(snapshot, dir);
  rmSync(dirname(snapshot.skill.path), { recursive: true, force: true });
}

export function findSkill(name: string, dir = DEFAULT_SKILLS_DIR): (SkillInfo & { dir: string }) | null {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mdPath = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(mdPath)) continue;
    const snapshot = skillDocumentSnapshot(entry.name, mdPath, readFileSync(mdPath, 'utf8'));
    if (snapshot.skill.name === name) {
      return { ...snapshot.skill, dir: join(dir, entry.name) };
    }
  }
  return null;
}

/** 读取 skill 指令正文 */
export function readSkillBody(name: string, dir = DEFAULT_SKILLS_DIR): string {
  return listSkillDocuments(dir).find((snapshot) => snapshot.skill.name === name)?.body ?? '';
}

/** 语义匹配：字符 n-gram 余弦（零依赖；description 较短时足够区分意图） */
function ngramVec(text: string, n = 2): Map<string, number> {
  const v = new Map<string, number>();
  const t = text.replace(/\s+/g, '').toLowerCase();
  for (let i = 0; i + n <= t.length; i++) {
    const g = t.slice(i, i + n);
    v.set(g, (v.get(g) ?? 0) + 1);
  }
  return v;
}
function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, na = 0, nb = 0;
  for (const [k, v] of a) { na += v * v; if (b.has(k)) dot += v * b.get(k)!; }
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface SkillMatch {
  skill: SkillInfo;
  score: number;
  body: string;
  selectionReason: Exclude<SkillSelectionReason, 'explicit'>;
}

/** 并行匹配用户输入 vs 各启用 skill → 命中的 skill 正文
 *  双通道：① keywords 关键词命中（确定性，强相关，记 1.0）② description 语义（n-gram 余弦）
 *  最终得分 = max(关键词命中 ? 1.0 : 0, 语义分)，阈值过滤 + topK 截断 */
export function matchSkills(
  query: string,
  opts: { dir?: string; threshold?: number; topK?: number; onlyEnabled?: boolean } = {},
): SkillMatch[] {
  const { dir, threshold = 0.18, topK = 3, onlyEnabled = true } = opts;
  const documents = listSkillDocuments(dir).filter((snapshot) => (
    (onlyEnabled ? snapshot.skill.enabled : true) && snapshot.skill.role !== DEFAULT_STYLE_ROLE
  ));
  if (documents.length === 0) return [];
  const qv = ngramVec(query);
  const scored: SkillMatch[] = [];
  for (const document of documents) {
    const { skill, body } = document;
    // 通道①：关键词命中（任一触发词出现在输入中 → 强相关）
    let score = 0;
    let selectionReason: SkillMatch['selectionReason'] = 'semantic';
    if (skill.keywords.length > 0 && skill.keywords.some((k) => query.includes(k))) {
      score = 1.0;
      selectionReason = 'keyword';
    } else {
      // 通道②：description 语义相似度
      score = cosine(qv, ngramVec(skill.description));
    }
    if (score >= threshold) {
      scored.push({ skill, score, body, selectionReason });
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function normalizedSourceHash(match: SkillMatch): string {
  const configured = match.skill.sourceHash;
  if (configured && /^sha256:[a-f0-9]{64}$/u.test(configured)) return configured;
  if (configured && /^[a-f0-9]{64}$/u.test(configured)) return `sha256:${configured}`;
  return sha256(JSON.stringify({
    source: match.skill.source ?? null,
    name: match.skill.name,
    version: match.skill.version,
    body: match.body,
  }));
}

/**
 * Convert runtime matches into immutable whole-skill snapshots. Automatic style matches are rejected;
 * an explicitly selected style can still be snapshotted for the separate style lane.
 */
export function admitSkillMatches(
  matches: readonly SkillMatch[],
  options: { readonly explicitNames?: readonly string[] } = {},
): readonly AdmittedSkill[] {
  const explicitNames = new Set(options.explicitNames ?? []);
  const candidates: SkillAdmissionCandidate[] = [];
  for (const match of matches) {
    const explicit = explicitNames.has(match.skill.name);
    const role = match.skill.role === DEFAULT_STYLE_ROLE ? 'style' : 'tactical';
    if (role === 'style' && !explicit) continue;
    candidates.push({
      skillId: `skill:sha256:${createHash('sha256').update(match.skill.name.normalize('NFC'), 'utf8').digest('hex')}`,
      name: match.skill.name,
      role,
      version: match.skill.version,
      sourceHash: normalizedSourceHash(match),
      body: match.body,
      selectionReason: explicit ? 'explicit' : match.selectionReason,
      explicit,
    });
  }
  return createWholeSkillAdmission(candidates);
}

export interface BudgetedSkillMatchAdmission {
  readonly admitted: readonly AdmittedSkill[];
  readonly plan: BudgetedSkillAdmissionPlan;
}

/**
 * Budget automatic matches before signing whole-skill snapshots. Selected bodies remain byte exact;
 * rejected bodies never enter the protected trace and are represented by digest/reason only.
 */
export function admitSkillMatchesWithinBudget(
  matches: readonly SkillMatch[],
  options: { readonly budgetTokens: number; readonly explicitNames?: readonly string[] },
): BudgetedSkillMatchAdmission {
  const explicitNames = new Set(options.explicitNames ?? []);
  const candidates = matches.flatMap((match) => {
    const explicit = explicitNames.has(match.skill.name);
    const role = match.skill.role === DEFAULT_STYLE_ROLE ? 'style' as const : 'tactical' as const;
    if (role === 'style' && !explicit) return [];
    return [{
      skillId: `skill:sha256:${createHash('sha256').update(match.skill.name.normalize('NFC'), 'utf8').digest('hex')}`,
      name: match.skill.name,
      role,
      version: match.skill.version,
      sourceHash: normalizedSourceHash(match),
      body: match.body,
      selectionReason: explicit ? 'explicit' as const : match.selectionReason,
      explicit,
      relevanceScore: explicit ? 1 : match.score,
      conflictGroup: match.skill.conflictGroup,
    }];
  });
  const plan = planBudgetedSkillAdmission(candidates, options.budgetTokens);
  return Object.freeze({ admitted: createWholeSkillAdmission(plan.selected), plan });
}

/**
 * 注入块渲染：<Skill 指令> 包裹命中技能正文。
 *
 * ── 为什么**不做**截断（2026-09-13 明确结论）──────────────────────
 * 技能正文是有序指令集，截断会破坏"全量才好使"的语义（用户明确要求全量注入）。
 * 因此这里**不设单条上限**：命中即完整注入。
 *
 * 单轮成本由 `skillBlockTokens()` 显式暴露，交由**预算器与观测**处理：
 * 成本优化走"同轮其他块让位 / 把技能块放进稳定前缀吃缓存"，不靠削技能正文。
 */
export function renderSkillBlock(matches: readonly SkillMatch[], _deprecatedBudgetChars?: number): string {
  if (matches.length === 0) return '';
  // The legacy second argument is intentionally ignored. A previously admitted Skill is an
  // indivisible instruction body: later budget handling may evict elastic context, but it must
  // never turn this renderer into an implicit second admission gate.
  const lines = matches.map((m) => `[${m.skill.name}|${m.score.toFixed(2)}]\n${m.body}`);
  return `<Skill 指令>\n${lines.join('\n\n')}\n</Skill 指令>`;
}

/** 粗估 token（与 prompt 层同口径）；供观测与预算核算，不参与截断决策 */
export function estimateSkillTokens(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return Math.ceil(cjk * 1.5 + (text.length - cjk) * 0.4);
}

/** 默认技能目录名（供 UI 展示） */
export const skillDirName = (dir = DEFAULT_SKILLS_DIR) => basename(dir);

/** 文风层 skill 目录名前缀（导入/生成时用于筛选；与角色:style 双保险） */
export const DEFAULT_STYLE_ROLE = 'style';

/** 列出文风层 skill（role=style；用于文风选择器 / 文风指令注入源） */
export function listStyleSkills(dir = DEFAULT_SKILLS_DIR): SkillInfo[] {
  return listSkills(dir).filter((s) => s.role === DEFAULT_STYLE_ROLE);
}

/** 会话默认文风底座（role=style 且 default=true；缺省返回 null） */
export function getDefaultStyleSkill(dir = DEFAULT_SKILLS_DIR): SkillInfo | null {
  return listStyleSkills(dir).find((s) => s.default) ?? null;
}

/** 文风 skill 规格（生成/同步用，与 import-style.ts、世界书词条提升共用） */
export interface StyleSkillSpec {
  name: string;
  description: string;
  body: string;
  keywords?: string[];
  version?: string;
  enabled?: boolean;
  role?: string;
  default?: boolean;
  nsfw?: boolean;
  source?: string;
  sourceHash?: string;
  styleId?: string;
}

/** 依规格同步文风 skill 到磁盘：无 → 创建；有但 sourceHash 变 → 更新；hash 同 → 跳过。
 *  实现「源变化→可更新／可增强」：调用方给同一 spec 反复跑，仅在源内容变化时真实重写。
 *  防御：空正文 spec 无法成为 skill（addSkill 会抛），此处直接跳过并计入 skipped，不抛异常。 */
export function syncStylesFromSource(
  specs: StyleSkillSpec[],
  dir = DEFAULT_SKILLS_DIR,
): { created: string[]; updated: string[]; unchanged: string[]; skipped: string[] } {
  const created: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const skipped: string[] = [];
  for (const spec of specs) {
    if (!spec.body || !spec.body.trim()) { skipped.push(spec.name); continue; }
    const existing = findSkill(spec.name, dir);
    if (!existing) {
      addSkill({ ...spec, content: spec.body, enabled: spec.enabled ?? true }, dir);
      created.push(spec.name);
    } else if (spec.sourceHash !== undefined && existing.sourceHash === spec.sourceHash) {
      unchanged.push(spec.name);
    } else {
      addSkill({ ...spec, content: spec.body, enabled: existing.enabled }, dir);
      updated.push(spec.name);
    }
  }
  return { created, updated, unchanged, skipped };
}

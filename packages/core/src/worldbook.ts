/**
 * core 包 - 世界书解析器
 * 依据审查 §7：处理双层格式（顶层 entries 旧格式字符串 + originalData.entries v1.12 格式），合并去重。
 * 同时提供条目 → 记忆服务 lorebook_entry 表的映射。
 */
import type { WorldbookBookRole } from './scanner.ts';
import { z } from 'zod';
import { WorldInfoEntrySchema } from './chara.ts';
import type { WorldInfoEntry } from './chara.ts';

export interface WorldbookRoleOptions {
  bookRoles?: Readonly<Record<string, WorldbookBookRole>>;
  book_role?: string | null;
  extensions?: { jiuguanRole?: unknown };
  primaryBooks?: readonly string[];
  cardName?: string;
  coreEntities?: readonly string[];
}

export function inferDefaultWorldbookRole(bookName: string, opts: WorldbookRoleOptions = {}): {
  role: WorldbookBookRole;
  reason: 'explicit' | 'card-bound' | 'seasoning-pattern' | 'default-sovereign';
} {
  for (const role of [opts.bookRoles?.[bookName], opts.book_role, opts.extensions?.jiuguanRole]) {
    if (role === 'seasoning' || role === 'story-sovereign') return { role, reason: 'explicit' };
  }
  const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();
  const name = normalize(bookName);
  if (name && (opts.primaryBooks?.some(book => normalize(book) === name)
    || (opts.cardName && normalize(opts.cardName) === name)
    || opts.coreEntities?.some(entity => {
      const key = normalize(entity);
      return key.length >= 2 && name.includes(key);
    }))) return { role: 'story-sovereign', reason: 'card-bound' };
  if (/XP|NSFW|ASMR|性癖|足交|调教|催眠|阿黑颜|献媚|勾引|宝宝语|文风|修辞|分镜|服饰|衣着|体位|发情|玩法|写法|润色/i.test(name)) {
    return { role: 'seasoning', reason: 'seasoning-pattern' };
  }
  return { role: 'story-sovereign', reason: 'default-sovereign' };
}

/** 世界书文件结构（酒馆导出格式） */
export const WorldBookSchema = z.object({
  entries: z.union([z.array(WorldInfoEntrySchema), z.record(z.string(), WorldInfoEntrySchema)]).optional(),
  originalData: z.object({
    entries: z.union([z.array(WorldInfoEntrySchema), z.record(z.string(), WorldInfoEntrySchema)]).optional(),
  }).passthrough().optional(),
}).passthrough();

export type WorldBook = z.infer<typeof WorldBookSchema>;

export interface ParsedWorldBook {
  bookRole?: WorldbookBookRole;
  entries: WorldInfoEntry[];
  /** 去重统计 */
  stats: { total: number; merged: number; duplicates: number };
  warnings: string[];
}

/** 将 entries（数组或数字键对象）规整为数组 */
function normalizeEntries(entries: unknown): WorldInfoEntry[] {
  if (Array.isArray(entries)) return entries as WorldInfoEntry[];
  if (entries && typeof entries === 'object') {
    // 数字键对象（酒馆导出格式：{"0": {...}, "1": {...}}）
    return Object.values(entries as Record<string, unknown>) as WorldInfoEntry[];
  }
  return [];
}

/** 解析世界书 JSON（双层格式合并去重：按 uid + comment 判重） */
export function parseWorldBook(json: string): ParsedWorldBook {
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new Error(`世界书 JSON 解析失败: ${(e as Error).message}`);
  }

  const parsed = WorldBookSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`世界书 schema 校验失败: ${issues.join('; ')}`);
  }

  const role = (parsed.data.extensions as Record<string, unknown> | undefined)?.jiuguanRole;
  const bookRole = role === 'story-sovereign' || role === 'seasoning' ? role : undefined;
  const topEntries = normalizeEntries(parsed.data.entries);
  const originalEntries = normalizeEntries(parsed.data.originalData?.entries);

  // 顶层 entries 若是旧格式字符串数组（无 content），以 originalData 为准
  const topHasRealContent = topEntries.some((e) => typeof e.content === 'string' && e.content.length > 0);
  const merged = new Map<string, WorldInfoEntry>();
  const keyOf = (e: WorldInfoEntry): string => `${e.uid ?? ''}|${e.comment ?? ''}|${e.key?.[0] ?? ''}`;

  const add = (e: WorldInfoEntry, source: string) => {
    const k = keyOf(e);
    if (merged.has(k)) return;
    // 校验单个条目
    const check = WorldInfoEntrySchema.safeParse(e);
    if (!check.success) {
      warnings.push(`条目跳过（校验失败）: ${k} ${check.error.issues[0]?.message}`);
      return;
    }
    const entry = check.data;
    // 书级标记随条目传递，避免调用方逐条映射时丢失。
    if (bookRole) entry.extensions = { ...entry.extensions, jiuguanRole: bookRole };
    else if (entry.extensions && !['story-sovereign', 'seasoning'].includes(String(entry.extensions.jiuguanRole))) {
      delete entry.extensions.jiuguanRole;
    }
    if (entry.extensions && entry.extensions.jiuguanTier !== 'law') delete entry.extensions.jiuguanTier;
    merged.set(k, entry);
  };

  // 顶层有真实内容 → 以顶层为准（ST 语义：顶层是权威编辑层，originalData 是导入快照，避免双层重复入库）；
  // 顶层为旧格式（无 content）→ 以 originalData.entries 为准
  if (topHasRealContent) {
    for (const e of topEntries) add(e, 'top');
  } else {
    for (const e of originalEntries) add(e, 'original');
  }

  const total = merged.size;
  const duplicates = (topHasRealContent ? topEntries.length : 0) + originalEntries.length - total;
  if (!topHasRealContent && originalEntries.length === 0 && topEntries.length === 0) {
    warnings.push('世界书为空（无任何条目）');
  }
  if (!topHasRealContent && originalEntries.length > 0) {
    warnings.push('顶层 entries 为旧格式（无内容），已以 originalData.entries 为准');
  }

  return {
    ...(bookRole && { bookRole }),
    entries: [...merged.values()],
    stats: { total, merged: total, duplicates: Math.max(0, duplicates) },
    warnings,
  };
}

/** 条目 → 记忆服务 lorebook_entry 表行 */
export function entryToLorebookRow(e: WorldInfoEntry): {
  uid: string; book: string; key: string; comment: string;
  content: string; selective: number; depth: number; constant: number;
  use_regex: number; triggers: string; active: number;
  probability: number; useProbability: number;
  book_role: WorldbookBookRole | ''; entry_tier: 'law' | '';
} {
  const role = e.extensions?.jiuguanRole;
  return {
    book_role: role === 'story-sovereign' || role === 'seasoning' ? role : '',
    entry_tier: e.extensions?.jiuguanTier === 'law' ? 'law' : '',
    uid: String(e.uid ?? ''),
    book: String(e.extensions?.book ?? ''),
    key: (e.key ?? []).join('|'),
    comment: e.comment ?? '',
    content: e.content ?? '',
    selective: e.selective ? 1 : 0,
    depth: e.depth ?? 0,
    constant: e.constant ? 1 : 0,
    use_regex: e.use_regex ? 1 : 0,
    triggers: JSON.stringify(e.triggers ?? []),
    // Standalone worldbooks use `disable`; embedded character books may use
    // `enabled`. Respect either explicit opt-out, including conflicting flags.
    active: e.disable === true || e.enabled === false ? 0 : 1,
    // v1.1 审查 §5.1：概率门（酒馆 extensions.probability / useProbability）
    probability: Number(e.extensions?.probability ?? e.probability ?? 100),
    useProbability: Boolean(e.extensions?.useProbability ?? e.useProbability ?? false) ? 1 : 0,
  };
}

/** 卡片内嵌 character_book → lorebook 行数组 */
export function cardBookToLorebookRows(entries: WorldInfoEntry[], bookName: string): ReturnType<typeof entryToLorebookRow>[] {
  return entries.map((e) => ({ ...entryToLorebookRow(e), book: bookName }));
}

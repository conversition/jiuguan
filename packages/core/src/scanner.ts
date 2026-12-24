/**
 * core 包 - 世界书扫描器（激活引擎，复刻酒馆 world-info 语义）
 * 依据 v2 07 §3 ①c / 审查 ADR 8：关键词匹配 + 正则触发器 + 概率门 + 深度扫描 + 常量恒激活。
 * 输入：lorebook_entry 表数据 + 当前文本（+ 历史消息）
 * 输出：激活条目 → L1 静态设定注入块（含预算截断）
 */
import { WorldbookLoreDigestStore } from '../../memory/public/worldbook-lore-digest-store.ts';
import { MemoryDb } from '../../memory/src/db.ts';
import type { EmbeddingProvider } from '../../memory/src/embedding.ts';
import { buildEnrichedSemanticQuery, readableLoreContent, type SemanticContext } from '../../memory/src/retrieval.ts';
import { inferDefaultWorldbookRole } from './worldbook.ts';
export { inferDefaultWorldbookRole };
import { estimateTokens } from '../../prompt/src/assembly.ts';
import { SemanticWorldbookActivator } from './worldbook/semantic-activator.ts';
import type { ActivationContext } from './worldbook/types.ts';

export interface LoreRow {
  book_role?: string | null;
  entry_tier?: string | null;
  id: number;
  uid: string;
  book: string;
  key: string;
  comment: string;
  content: string;
  selective: number;
  depth: number;
  constant: number;
  use_regex: number;
  triggers: string;
  probability: number;
  useProbability: number;
  active: number;
}

export type WorldbookBookRole = 'story-sovereign' | 'seasoning';

export function classifyWorldbookRole(book: string, bookRoles?: Readonly<Record<string, WorldbookBookRole>>): WorldbookBookRole {
  return inferDefaultWorldbookRole(book, { bookRoles }).role;
}

export interface ScanOptions extends SemanticContext {
  cardName?: string;
  coreEntities?: readonly string[];
  primaryBooks?: readonly string[];
  bookRoles?: Readonly<Record<string, WorldbookBookRole>>;
  poolRatios?: { readonly sovereign?: number; readonly seasoning?: number };
  maxEntries?: number;
  /** 当前文本（用户输入 + 最近消息拼接） */
  text: string;
  /** 历史消息（scanDepth 扩展扫描窗口） */
  history?: string[];
  /** 启用概率门（默认 true） */
  useProbability?: boolean;
  /** 注入 Token 预算 */
  budgetTokens?: number;
  /** 确定性种子（测试用，缺省随机） */
  seed?: number;
  /** 递归扫描深度（默认 0 = 不递归） */
  maxRecursion?: number;
}

export interface ActivatedEntry {
  pool?: WorldbookBookRole;
  tier?: 'law';
  /** 仅注入文本允许截短，content 保持完整可读原文。 */
  projectedContent?: string;
  id: number;
  uid: string;
  /** Stable source boundary for downstream typed selectors (never inferred from prose). */
  book: string;
  comment: string;
  content: string;
  constant: boolean;
  matchType: 'constant' | 'keyword' | 'regex' | 'semantic';
  score: number;
  order: number;
  /** 融合激活附加信息（语义激活条目；向后兼容可选） */
  priority?: 'high' | 'medium';
  triggeredBy?: { keyword: number; semantic: number; entity: number; probability: number };
}

export interface ScanResult {
  readonly seasoningBudgetTokens?: number;
  activated: ActivatedEntry[];
  injectedBlock: string;
  stats: {
    scanned: number;
    constant: number;
    keywordMatched: number;
    probabilityDropped: number;
    tokens: number;
    /** 语义补充激活条数（融合召回；0 表示未启用/降级） */
    semanticAdded?: number;
    /** 激活但因预算装不下被跳过的条数（观测口袋够不够） */
    budgetDropped?: number;
  };
}

/** Original selected entries for a future full-context caller, not an injection receipt. */
export interface OriginalLoreSelection {
  readonly entries: readonly Readonly<ActivatedEntry>[];
  readonly matchedCount: number;
  readonly excludedByCount: number;
  readonly requiredCount: number;
  /** Legacy soft limit grows for constants; ranked-hard-limit uses the requested cap. */
  readonly effectiveMaxEntries: number;
}

function hasUnescapedSlashOutsideCharClass(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '[' && !inClass) { inClass = true; continue; }
    if (ch === ']' && inClass) { inClass = false; continue; }
    if (ch === '/' && !inClass) return true;
  }
  return false;
}

/** 解析酒馆正则字符串：/pattern/flags → RegExp | null */
export function parseRegexFromString(input: string): RegExp | null {
  const m = input.match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
  if (!m) return null;
  let [, pattern, flags] = m;
  if (hasUnescapedSlashOutsideCharClass(pattern)) return null;
  pattern = pattern.replaceAll('\\/', '/');
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

/** 关键词/正则匹配（复刻酒馆 matchKeys：正则优先，否则纯文本子串） */
export function matchKey(haystack: string, needle: string): boolean {
  const re = parseRegexFromString(needle);
  if (re) return re.test(haystack);
  return haystack.includes(needle.trim());
}

/** 触发器数组解析（酒馆 triggers: [{key,text}] 或 [string]） */
function triggerTexts(triggersJson: string): string[] {
  try {
    const arr = JSON.parse(triggersJson) as unknown[];
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const t of arr) {
      if (typeof t === 'string') out.push(t);
      else if (t && typeof t === 'object' && 'text' in (t as object)) out.push(String((t as { text: string }).text));
    }
    return out;
  } catch {
    return [];
  }
}

/** 确定性伪随机（mulberry32，测试用） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Candidates = Pick<ScanResult, 'activated' | 'stats'>;
// 原文选择器需要全部命中，之后自行执行软上限或相关性硬上限。
const originalSelection = Symbol('originalSelection');
type InternalOptions = ScanOptions & { [originalSelection]?: boolean };

function seasoningRatio(ratios: ScanOptions['poolRatios']): number {
  if (!ratios) return 0.25;
  const { sovereign, seasoning } = ratios;
  for (const value of [sovereign, seasoning]) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
      throw new RangeError('worldbook-pool-ratio-invalid');
    }
  }
  if (sovereign !== undefined && seasoning !== undefined && Math.abs(sovereign + seasoning - 1) > 1e-10) {
    throw new RangeError('worldbook-pool-ratio-total-invalid');
  }
  return seasoning ?? (sovereign === undefined ? 0.25 : 1 - sovereign);
}

/** 省略号也计入预算，避免混合中英文时按字符比例截断超支。 */
function clippedContent(content: string, budget: number, maxChars: number): string {
  if (content.length <= maxChars && estimateTokens(content) <= budget) return content;
  let low = 0;
  let high = Math.min(content.length, maxChars - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(content.slice(0, mid) + '…') <= budget) low = mid;
    else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(content[low - 1]!)) low--;
  return low ? content.slice(0, low) + '…' : '';
}

function sourceFields(row: LoreRow, opts: ScanOptions) {
  const { role: pool } = inferDefaultWorldbookRole(row.book, { ...opts, book_role: row.book_role });
  return {
    id: row.id, uid: row.uid, book: row.book, comment: row.comment, content: readableLoreContent(row.content),
    pool, ...(row.entry_tier === 'law' ? { tier: 'law' as const } : {}),
  };
}

const projection = (e: ActivatedEntry) => e.projectedContent ?? e.content;
const meaningful = (text: string) => /[^\s.…⋯。]/u.test(text);

function rank(entry: ActivatedEntry, protectedLegacyIds: ReadonlyMap<number, number>): number {
  if (entry.pool === 'story-sovereign' && entry.tier === 'law') return 5;
  if (protectedLegacyIds.has(entry.id)) return 3.5;
  if (entry.constant) return 0;
  if (entry.matchType === 'semantic') return 1 + entry.score;
  if (entry.order === 3) return entry.score; // 仅历史命中，排在当前场景与语义补充之后
  return 2 + entry.score;
}

function protectedConstants(entries: ActivatedEntry[], limit: number, explicitLawBooks: ReadonlySet<string>, primaryBooks: readonly string[] = []): Map<number, number> {
  // 旧库常驻规则保底占主权池不超过一半席位，既避免 BGE/关键词挤出核心规则，也防止大量无 tier 常驻淹没当前场景。
  const protectedLegacyIds = new Map<number, number>();
  const legacyConstantQuota = Math.floor(limit / 2);
  if (legacyConstantQuota > 0) {
    const legacyConstants = entries
      .filter((entry) => entry.pool === 'story-sovereign' && entry.constant && !explicitLawBooks.has(entry.book))
      .sort((a, b) => a.id - b.id);
    // 同组内按每本书的第几条常驻轮转，保留分配顺序以应对 token 先耗尽。
    const primary = new Set(primaryBooks);
    const counts = new Map<string, number>();
    const rounds = legacyConstants.map(entry => {
      const index = counts.get(entry.book) ?? 0;
      counts.set(entry.book, index + 1);
      return { entry, index, preferred: primary.has(entry.book) };
    });
    rounds.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.index - b.index);
    for (const { entry } of rounds.slice(0, legacyConstantQuota)) protectedLegacyIds.set(entry.id, protectedLegacyIds.size);
  }
  return protectedLegacyIds;
}

function selectPool(entries: ActivatedEntry[], budget: number, limit: number, explicitLawBooks: ReadonlySet<string>,
  primaryBooks: readonly string[] = [], reserve = { tokens: 0, count: 0 }): ActivatedEntry[] {
  const protectedLegacyIds = protectedConstants(entries, limit - reserve.count, explicitLawBooks, primaryBooks);
  entries.sort((a, b) => rank(b, protectedLegacyIds) - rank(a, protectedLegacyIds)
    || (protectedLegacyIds.get(a.id) ?? 0) - (protectedLegacyIds.get(b.id) ?? 0) || a.id - b.id);
  const selected: ActivatedEntry[] = [];
  const configured = Number(process.env.JG_WB_ENTRY_MAX_CHARS ?? 1800);
  const maxChars = Number.isSafeInteger(configured) && configured >= 0 ? configured : 1800;
  for (const entry of entries) {
    if (selected.length >= limit || budget <= 0) break;
    const seasoning = entry.pool === 'seasoning';
    // Only ordinary constants yield to the seasoning allowance. Laws and live hits can use it all.
    const ordinary = entry.constant && entry.tier !== 'law' && !protectedLegacyIds.has(entry.id);
    if (ordinary && selected.length >= limit - reserve.count) continue;
    const available = ordinary ? budget - reserve.tokens : budget;
    if (available <= 0) continue;
    const text = projection(entry);
    const cap = seasoning ? Math.min(350, maxChars) : maxChars;
    const projectedContent = clippedContent(text, seasoning || !selected.length || !entry.constant ? available : Infinity, cap);
    if (!meaningful(projectedContent)) continue;
    const cost = estimateTokens(projectedContent);
    if (cost > available) continue;
    selected.push(projectedContent === text ? entry : { ...entry, projectedContent });
    budget -= cost;
  }
  return selected;
}

export class LorebookScanner {
  /** 语义激活器（整条目向量 + 多信号融合；缺省 null = 纯关键词/正则模式） */
  private semantic: SemanticWorldbookActivator | null = null;

  constructor(private mem: MemoryDb) {
    WorldbookLoreDigestStore.ensureLoreColumns(mem.db);
  }

  /** 注入编码 provider 并启用语义激活（缺省则不启用，扫描走纯关键词/正则） */
  setEmbeddingProvider(provider: EmbeddingProvider): void {
    this.semantic = new SemanticWorldbookActivator();
    // The activator concatenates raw input and recentSummary. Clean only at the embedding boundary.
    this.semantic.setEmbeddingProvider({
      name: provider.name, dims: provider.dims,
      embed: async currentInput => {
        const query = buildEnrichedSemanticQuery({ currentInput });
        return query ? provider.embed(query) : [];
      },
      embedBatch: texts => provider.embedBatch(texts),
    });
  }

  /** 预载世界书整条目语义索引（从 vec_memory 读取已编码整条目向量，不重复编码）。
   *  编码/向量缺失时自动降级为纯关键词/正则。 */
  initSemantic(mem: MemoryDb): void {
    if (this.semantic) this.semantic.loadFromVecMemory(mem);
  }

  /** 是否已启用语义激活 */
  isSemanticReady(): boolean {
    return this.semantic?.isReady() ?? false;
  }

  /** 主入口：扫描并激活条目（纯关键词/正则/概率/常驻，同步确定性路径） */
  scan(opts: ScanOptions): ScanResult {
    return this.finishScan(this.runScan(opts), opts);
  }

  /**
   * 语义增强扫描（异步）：在【确定性触发】基础上并入【语义补充召回】。
   * 设计（决策 A）：关键词/正则/常驻命中保证激活、不过模糊阈值；语义融合只在「未被确定性命中」的
   * 条目中做补充（防漏触发：同义词/表述差异/语义相近但字面不同）。融合公式 = 加权线性 + sigmoid。
   */
  async scanAsync(opts: ScanOptions): Promise<ScanResult> {
    const probabilityRejected = new Set<number>();
    const base = this.runScan(opts, probabilityRejected);
    if (!this.semantic || !this.semantic.isReady()) {
      return this.finishScan(base, opts);
    }
    const deterministicIds = new Set(base.activated.map((e) => e.id));
    const fusion = await this.semantic.activate(this.semanticContext(opts));
    const supplements: ActivatedEntry[] = [];
    for (const s of fusion) {
      // A deterministic match rejected by its probability gate must not be
      // reintroduced by the semantic activator's deterministic fallback.
      if (deterministicIds.has(s.entryId) || probabilityRejected.has(s.entryId)) continue;
      // The semantic index can outlive a toggle in the authoritative database.
      // Recheck activation here so stale index hits cannot re-enable a source.
      const row = this.mem.db.prepare('SELECT * FROM lorebook_entry WHERE id = ? AND active = 1').get(s.entryId) as unknown as LoreRow | undefined;
      if (!row) continue;
      // 语义补充不重复应用确定性概率门（概率已作为融合信号计入得分，避免双重过滤）；
      // 注入可读设定（剥 EJS/MVU/{{//}} 代码），模型看到的是设定正文而非代码噪音
      supplements.push({
        ...sourceFields(row, opts),
        constant: false, matchType: 'semantic', score: s.score, order: 2,
        priority: s.priority, triggeredBy: s.triggeredBy,
      });
    }

    base.activated.push(...supplements);
    return this.finishScan(base, opts);
  }

  private finishScan(base: Candidates, opts: InternalOptions): ScanResult {
    const budget = opts.budgetTokens ?? 800;
    const limit = opts.maxEntries ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('worldbook-max-entries-invalid');
    let seasoningBudgetTokens = 0;
    let final: ActivatedEntry[] = [];
    if (opts[originalSelection]) {
      final = base.activated.sort((a, b) => a.order - b.order || a.id - b.id);
    } else if (budget > 0 && limit > 0) {
      const explicitLawBooks = new Set<string>();
      for (const entry of base.activated) {
        if (entry.pool === 'story-sovereign' && entry.tier === 'law') explicitLawBooks.add(entry.book);
      }
      const story: ActivatedEntry[] = [];
      const seasoning: ActivatedEntry[] = [];
      for (const entry of base.activated) {
        if (!meaningful(projection(entry))) continue;
        (entry.pool === 'seasoning' ? seasoning : story).push(entry);
      }
      const ratio = seasoning.length ? seasoningRatio(opts.poolRatios) : 0;
      const share = (total: number) => Math.floor(total * ratio + 1e-10);
      const tokens = Math.min(share(budget), Math.floor(budget * 0.3), 1500);
      const count = Math.min(6, story.length ? share(limit) : limit);
      const core = selectPool(story, budget, limit, explicitLawBooks, opts.primaryBooks, { tokens, count });
      seasoningBudgetTokens = Math.min(tokens, budget - core.reduce((n, e) => n + estimateTokens(projection(e)), 0));
      final = [...core, ...selectPool(seasoning, seasoningBudgetTokens, Math.min(count, limit - core.length), explicitLawBooks)];
    }
    const semanticAdded = final.filter((e) => e.matchType === 'semantic').length;
    const tokens = final.reduce((acc, e) => acc + estimateTokens(projection(e)), 0);
    return {
      activated: final, seasoningBudgetTokens,
      injectedBlock: this.renderBlock(final),
      stats: { ...base.stats, semanticAdded, tokens, budgetDropped: base.activated.length - final.length },
    };
  }

  /**
   * Select complete database text before token budgeting. The explicit count is
   * a soft total selection limit by default; activated constants are retained.
   * The explicit ranked-hard-limit policy ranks all matches under a hard cap.
   * No rendered block is
   * returned: the legacy renderer truncates and transforms source text.
   * Callers still need source binding and a final assembly budget check.
   */
  async selectOriginalEntries(
    opts: Omit<ScanOptions, 'budgetTokens'> & { readonly maxEntries?: number;
      readonly selectionPolicy?: 'ranked-hard-limit' },
  ): Promise<OriginalLoreSelection> {
    if (opts.maxEntries !== undefined && (!Number.isSafeInteger(opts.maxEntries) || opts.maxEntries < 0 || opts.maxEntries > 10_000)) {
      throw new TypeError('original-lore-max-entries-invalid');
    }
    const readRows = () => this.mem.db.prepare('SELECT * FROM lorebook_entry WHERE active = 1 ORDER BY id ASC').all() as unknown as LoreRow[];
    const before = readRows();
    const beforeIdentity = JSON.stringify(before);
    const { maxEntries, selectionPolicy, ...scanOpts } = opts;
    if (selectionPolicy !== undefined && selectionPolicy !== 'ranked-hard-limit') {
      throw new TypeError('original-lore-selection-policy-invalid');
    }
    if (selectionPolicy && maxEntries === undefined) throw new TypeError('original-lore-max-entries-required');
    const unbounded: InternalOptions = { ...scanOpts, budgetTokens: Number.MAX_SAFE_INTEGER, [originalSelection]: true };
    const result = await this.scanAsync(unbounded);
    // Rank constants and optional matches together only for callers explicitly
    // opting into a hard cap. The legacy selector retains
    // the existing constant-first behaviour.
    let ranked = result.activated;
    if (selectionPolicy === 'ranked-hard-limit') {
      const semanticScores = new Map<number, number>();
      if (this.semantic?.isReady()) {
        const semantic = await this.semantic.activate(this.semanticContext(opts));
        for (const entry of semantic) semanticScores.set(entry.entryId, entry.triggeredBy.semantic);
      }
      const rowsById = new Map(before.map(row => [row.id, row]));
      const current = opts.text.toLocaleLowerCase();
      const historyText = (opts.history ?? []).join('\n');
      const history = historyText.toLocaleLowerCase();
      // Character pairs preserve useful signals in Chinese without requiring
      // whitespace tokenisation; limit work for exceptionally long input.
      const chars = Array.from(current.replace(/[\s\p{P}\p{S}]/gu, '')).slice(0, 1500);
      const terms = [...new Set(chars.slice(0, -1).map((c, i) => c + chars[i + 1]))].slice(0, 128);
      const relevance = (entry: ActivatedEntry): number => {
        const row = rowsById.get(entry.id);
        if (!row) throw new Error('original-lore-source-missing');
        const triggers = row.use_regex === 1 ? triggerTexts(row.triggers) : (row.key ?? '').split('|').filter(Boolean);
        const matches = (text: string) => triggers.some(key => key.trim() &&
          (parseRegexFromString(key) ? matchKey(text, key) : text.toLocaleLowerCase().includes(key.trim().toLocaleLowerCase())));
        const name = (row.comment ?? '').trim().toLocaleLowerCase();
        const source = `${row.comment ?? ''}\n${row.content ?? ''}`.toLocaleLowerCase();
        const overlap = terms.length ? terms.filter(term => source.includes(term)).length / terms.length : 0;
        return (matches(opts.text) ? 100 : matches(historyText) ? 50 : 0)
          + (name.length >= 2 && current.includes(name) ? 80 : name.length >= 2 && history.includes(name) ? 40 : 0)
          + overlap * 20 + (semanticScores.get(entry.id) ?? entry.triggeredBy?.semantic ?? 0) * 20;
      };
      const scores = new Map(ranked.map(entry => [entry.id, relevance(entry)]));
      const laws = ranked.filter(entry => entry.pool === 'story-sovereign' && entry.tier === 'law');
      const protectedIds = protectedConstants(ranked.filter(e => meaningful(e.content)), maxEntries!,
        new Set(laws.map(entry => entry.book)), opts.primaryBooks);
      const priority = (entry: ActivatedEntry) => entry.pool === 'story-sovereign' && entry.tier === 'law'
        ? -1 : protectedIds.get(entry.id) ?? (protectedIds.size + Number(entry.pool === 'seasoning'));
      ranked = [...ranked].sort((a, b) => priority(a) - priority(b)
        || scores.get(b.id)! - scores.get(a.id)! || a.id - b.id);
    }
    const after = readRows();
    if (JSON.stringify(after) !== beforeIdentity) throw new Error('original-lore-source-drift');
    const requiredCount = result.activated.filter(entry => entry.constant).length;
    const selectionLimit = maxEntries ?? result.activated.length;
    const effectiveMaxEntries = selectionPolicy ? selectionLimit : Math.max(selectionLimit, requiredCount);
    let optionalSlots = Math.max(0, selectionLimit - requiredCount);
    const originals = new Map(before.map((row) => [row.id, row]));
    const entries = ranked.filter((entry, index) => {
      if (selectionPolicy) return index < selectionLimit;
      if (entry.constant) return true;
      if (optionalSlots === 0) return false;
      optionalSlots--;
      return true;
    }).map((entry) => {
      const original = originals.get(entry.id);
      if (!original) throw new Error('original-lore-source-missing');
      // Replace the scanner's readable projection with the exact stored text.
      return Object.freeze({ ...entry, content: original.content });
    });
    return Object.freeze({ entries: Object.freeze(entries), matchedCount: result.activated.length, requiredCount, effectiveMaxEntries,
      excludedByCount: Math.max(0, result.activated.length - entries.length) });
  }

  /** 收集全部确定性命中，语义合并前不消耗预算。 */
  private runScan(opts: InternalOptions, probabilityRejected?: Set<number>): Candidates {
    const rows = this.mem.db.prepare('SELECT * FROM lorebook_entry WHERE active = 1').all() as unknown as LoreRow[];
    const text = opts.text;
    const scanText = [text, ...(opts.history ?? [])].join('\n');
    const rand = mulberry32(opts.seed ?? Date.now());
    const stats: ScanResult['stats'] = { scanned: rows.length, constant: 0, keywordMatched: 0, probabilityDropped: 0, tokens: 0 };
    const activated: ActivatedEntry[] = [];

    for (const row of rows) {
      // 1. 常量恒激活
      if (row.constant === 1) {
        activated.push({ ...sourceFields(row, opts), constant: true, matchType: 'constant', score: 1.0, order: 0 });
        stats.constant++;
        continue;
      }

      const matchType = row.use_regex === 1 ? 'regex' : 'keyword';
      const keys = matchType === 'regex' ? triggerTexts(row.triggers) : (row.key ?? '').split('|');
      const matches = (input: string) => keys.some(key => key.trim() && matchKey(input, key));
      const current = matches(text);
      if (!current && (scanText === text || !matches(scanText))) continue;
      stats.keywordMatched++;

      // 4. 概率门（v1.1 审查 §5.1 修复：读真实 probability/useProbability，替代硬编码 100）
      if (opts.useProbability !== false && row.constant !== 1 && row.useProbability === 1) {
        const prob = row.probability ?? 100;
        if (prob < 100 && rand() * 100 >= prob) {
          stats.probabilityDropped++;
          probabilityRejected?.add(row.id);
          continue;
        }
      }

      activated.push({
        ...sourceFields(row, opts),
        constant: false, matchType, score: matchType === 'regex' ? 0.9 : 0.8, order: current || opts[originalSelection] ? 1 : 3,
      });
    }

    return { activated, stats };
  }

  private semanticContext(opts: ScanOptions): ActivationContext {
    return {
      currentInput: opts.text,
      activeEntities: this.activeEntitiesOf(opts.text),
      recentSummary: buildEnrichedSemanticQuery({
        currentInput: '', activeEntities: opts.activeEntities, activeClues: opts.activeClues,
        recentSceneSnippet: opts.recentSceneSnippet ?? opts.history?.slice(-2).join(' '),
      }),
    };
  }

  /** 在场实体（2-8 字连续段，去标点，限 6 个），用于语义融合实体重叠信号 */
  private activeEntitiesOf(text: string): Set<string> {
    return new Set(text.split(/[，。！？、,.!?\s]+/).filter((s) => s.length >= 2 && s.length <= 8).slice(0, 6));
  }

  /** L1 注入块渲染（与 session.gatedWorldbookBlock 同口径：单条上限 JG_WB_ENTRY_MAX_CHARS） */
  private renderBlock(entries: ActivatedEntry[]): string {
    if (entries.length === 0) return '';
    const lines = entries.map((e) => {
      const tag = e.constant ? '[恒定]' : `[${e.matchType}]`;
      return `${tag} ${e.comment}: ${projection(e)}`;
    });
    return lines.join('\n');
  }
}

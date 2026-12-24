/**
 * packages/session - 导演分镜编排器（director content_mode）
 * 平行于 prose 主循环的批量工作流引擎：输入具体场景 → 批量 RAG 召回（剧情记忆 ∥ 世界书 ∥ 分镜 Skill）
 * → 按工作流注册表（data/storyboard-workflows/*.yaml）分阶段调模型 → 五级校验 → 落库。
 *
 * 工作流余量：新增分镜工作流 = 在 data/storyboard-workflows/ 丢一个新 yaml（声明阶段顺序 +
 * 各阶段绑定 Skill/schema），orchestrator 代码零改动。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatCompletionClient, ChatProviderCall } from '../../proxy/src/client.ts';
import { RetrievalEngine, renderRecallBlock, type RecallHit } from '../../memory/src/retrieval.ts';
import { LorebookScanner } from '../../core/src/scanner.ts';
import { VariableManager } from '../../variable/src/vms.ts';
import { matchSkills, readSkillBody } from '../../core/src/skills.ts';
import type { SkillMatch } from '../../core/src/skills.ts';
import { MemoryDb } from '../../memory/src/db.ts';
import {
  DirectorsReadSchema, PanelsSchema, SequenceSchema, HumanizeSchema,
  safeParseStage, validatePanels, validateSequence, storyboardStageTools, PanelsSchemaLenient,
} from '../../prompt/src/storyboard.ts';
import type { DirectorsRead, Panel, Sequence, Humanize } from '../../prompt/src/storyboard.ts';

export const STORYBOARD_WORKFLOWS_DIR = join('data', 'storyboard-workflows');
export const DEFAULT_WORKFLOW = 'cinematic-default';
/** 单次模型调用生成镜数上限（规避单 agent 输出截断；超限拆批并行） */
const MAX_PANELS_PER_CALL = 5;

// ── 工作流注册表 ──
export interface StoryboardStageDef {
  key: string;
  label: string;
  skill?: string;
  schemaRef?: string;
  inline?: boolean;
  parallel?: boolean;
}

export interface StoryboardWorkflow {
  name: string;
  label: string;
  version: string;
  stages: StoryboardStageDef[];
  defaultWorldbooks: string[];
  voices: string[];
  slopWords: string[];
}

/** 解析工作流 yaml（固定结构，手写行解析避免引入 js-yaml 依赖） */
export function parseWorkflowYaml(text: string): StoryboardWorkflow {
  const wf: StoryboardWorkflow = {
    name: '', label: '', version: '1.0', stages: [], defaultWorldbooks: [], voices: [], slopWords: [],
  };
  type Section = 'meta' | 'stages' | 'defaultWorldbooks' | 'voices' | 'slopWords';
  let section: Section = 'meta';
  let cur: Partial<StoryboardStageDef> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^[a-zA-Z]+:$/.test(line) && !line.startsWith('-')) {
      const s = line.slice(0, -1) as Section;
      section = (s === 'stages' || s === 'defaultWorldbooks' || s === 'voices' || s === 'slopWords') ? s : 'meta';
      cur = null;
      continue;
    }
    if (section === 'stages') {
      if (line.startsWith('- key:')) {
        cur = { key: line.slice(6).trim() };
        wf.stages.push(cur as StoryboardStageDef);
        continue;
      }
      const m = line.match(/^([a-zA-Z]+):\s*(.*)$/);
      if (m && cur) {
        const v = m[2].trim();
        // 布尔字段（parallel/inline）存真布尔
        (cur as Record<string, unknown>)[m[1]] = (m[1] === 'parallel' || m[1] === 'inline') ? v === 'true' : v;
      }
      continue;
    }
    if (section === 'defaultWorldbooks' || section === 'voices' || section === 'slopWords') {
      const m = line.match(/^-\s*(.*)$/);
      if (m) wf[section].push(m[1].trim());
      continue;
    }
    const m = line.match(/^([a-zA-Z]+):\s*(.*)$/);
    if (m) (wf as unknown as Record<string, string>)[m[1]] = m[2].trim();
  }
  if (!wf.name) throw new Error('工作流 yaml 缺 name');
  return wf;
}

export class StoryboardRegistry {
  constructor(private dir = STORYBOARD_WORKFLOWS_DIR) {}

  list(): string[] {
    if (!readdirSync(this.dir, { withFileTypes: true }).length) return [];
    return readdirSync(this.dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.yaml'))
      .map((e) => e.name.replace(/\.yaml$/, ''))
      .sort();
  }

  get(name: string): StoryboardWorkflow {
    const path = join(this.dir, `${name}.yaml`);
    return parseWorkflowYaml(readFileSync(path, 'utf8'));
  }
}

// ── 编排器 ──
export interface StoryboardDeps {
  guard?: (text: string) => boolean;
  blockedRecallHit?: (hit: RecallHit) => boolean;
  client: ChatCompletionClient;
  /** 仅供宿主 usage 观测；不进入提示词或 Provider 请求体。 */
  modelCall?: Pick<ChatProviderCall, 'runId' | 'parentRunId' | 'sessionId'>;
  ret: RetrievalEngine;
  scanner: LorebookScanner;
  vms: VariableManager;
  mem: MemoryDb;
  cardName: string;
  round: number;
  /** 调用方生命周期；客户端断开、会话注销或设备撤销时中止所有上游模型请求。 */
  signal?: AbortSignal;
  /** 由会话宿主校验固定来源版本；失效时必须终止。 */
  assertCurrentSource?: () => void;
}

export interface StoryboardRunOptions {
  mode: 'batch' | 'shot';
  shotCount: number;
  workflow?: string;
  voice?: string;
  /** 检索 query 覆盖（导演模式：选用会话 buildRecallQuery 增强后的 query，而非 sceneInput 前24字） */
  recallQuery?: string;
  /** 额外上下文（导演模式：选中文本所在消息+前后邻近消息；注入各阶段 sys，对齐"L6 选中文本上下文"） */
  extraContext?: string;
  /** 动态重算额外上下文，避免阶段切换期间暗线状态变更导致旧消息泄漏。 */
  buildExtraContext?: () => string;
  /** PG 命名空间（导演模式：= 会话 DB 基名，与回合检索同命名空间隔离，缺省空=默认库） */
  namespace?: string;
  /** 已完成阶段的快照；由宿主负责持久化，不包含进行中的模型响应。 */
  onProgress?: (partial: StoryboardPartial) => void;
}

export interface StoryboardPartial {
  directorsRead: DirectorsRead | null;
  panels: Panel[];
  sequence: Sequence | null;
  humanized: Humanize | null;
  validation: { stage: string; errors: string[]; warnings: string[] }[];
}

export interface StoryboardResult {
  directorsRead: DirectorsRead | null;
  panels: Panel[];
  sequence: Sequence | null;
  humanized: Humanize | null;
  validation: { stage: string; errors: string[]; warnings: string[] }[];
  passed: boolean;
  errors: string[];
  warnings: string[];
}

export class StoryboardOrchestrator {
  private tools = storyboardStageTools();
  private registry = new StoryboardRegistry();
  /** 模型调用失败收集（429/超时/网络/未调工具 → 并入 result.errors，前端可见，避免静默空结果） */
  private modelFailures: string[] = [];
  private modelCallIndex = 0;

  constructor(private deps: StoryboardDeps) {}

  /** 执行分镜工作流：召回 → 分阶段（导演读本/逐镜/串联/校验/人类化）→ 落库 */
  async run(sceneInput: string, opts: StoryboardRunOptions, onStage?: (label: string, detail?: string) => void): Promise<StoryboardResult> {
    this.throwIfAborted();
    this.modelFailures = [];
    this.modelCallIndex = 0;
    const wf = this.registry.get(opts.workflow ?? DEFAULT_WORKFLOW);

    // ① 批量召回（剧情记忆 ∥ 世界书 ∥ 分镜 Skill 并行；导演模式用会话增强 query 而非 sceneInput 前24字）
    onStage?.('召回', '批量轮次召回（剧情 RAG ∥ 世界书 ∥ 分镜 Skill）');
    const recallQuery = opts.recallQuery ?? sceneInput.slice(0, 24);
    const [recall, scan, skillMatches] = await Promise.all([
      this.deps.ret.recallAsync({ query: recallQuery, round: this.deps.round, budgetTokens: 400, namespace: opts.namespace }),
      Promise.resolve(this.deps.scanner.scan({ text: sceneInput, seed: this.deps.round, budgetTokens: 1200 })),
      Promise.resolve(matchSkills(sceneInput)),
    ]);
    // Never reuse pre-rendered aggregates after removing protected entries; rebuild per stage so mid-run status changes apply immediately.
    const guard = this.deps.guard;
    const buildRecallBlock = () => {
      const filteredHits = recall.hits.filter(hit => !(this.deps.blockedRecallHit?.(hit) ?? guard?.(hit.content)));
      return renderRecallBlock(filteredHits);
    };
    const buildWorldbookBlock = () => scan.activated
      .filter(entry => !guard?.([entry.comment, entry.content, entry.projectedContent].join('\n')))
      .map(entry => `[${entry.constant ? '恒定' : entry.matchType}] ${entry.comment}: ${entry.projectedContent ?? entry.content}`)
      .join('\n');
    const skillBlock = renderMatches(skillMatches);

    // ② 逐阶段执行
    let validation: { stage: string; errors: string[]; warnings: string[] }[] = [];
    let directorsRead: DirectorsRead | null = null;
    let panels: Panel[] = [];
    let sequence: Sequence | null = null;
    let humanized: Humanize | null = null;
    const progress = () => { this.deps.assertCurrentSource?.(); opts.onProgress?.({ directorsRead, panels: [...panels], sequence, humanized, validation: [...validation] }); };

    for (const stage of wf.stages) {
      this.throwIfAborted();
      if (stage.inline) {
        // Stage 3 校验：代码内联（VP0~VP4），不调模型
        onStage?.(stage.label);
        validation = this.runValidation(directorsRead, panels, sequence);
        progress();
        continue;
      }
      const anchors = this.anchorBlock();
      const recallBlock = buildRecallBlock();
      const worldbookBlock = buildWorldbookBlock();
      const rawExtraContext = opts.buildExtraContext ? opts.buildExtraContext() : opts.extraContext;
      const ctxBlock = rawExtraContext ? `【选中文本上下文】\n${rawExtraContext}\n` : '';
      const skillBody = stage.skill ? readSkillBody(stage.skill) : '';
      if (stage.key === 'read') {
        onStage?.(stage.label);
        directorsRead = await this.genDirectorsRead(sceneInput, recallBlock, worldbookBlock, skillBlock, skillBody, opts.voice ?? '', anchors, ctxBlock);
      } else if (stage.key === 'shots') {
        onStage?.(stage.label, `${opts.mode === 'shot' ? '单镜接力' : `批量 ${opts.shotCount} 镜`}`);
        panels = await this.genPanels(sceneInput, opts, directorsRead, recallBlock, worldbookBlock, anchors, skillBlock, skillBody, ctxBlock);
      } else if (stage.key === 'link') {
        onStage?.(stage.label);
        if (panels.length > 0) sequence = await this.genSequence(panels, directorsRead, anchors, skillBlock, skillBody, ctxBlock);
      } else if (stage.key === 'humanize') {
        onStage?.(stage.label);
        if (directorsRead && sequence) humanized = await this.genHumanize(directorsRead, sequence, skillBody, ctxBlock);
      }
      progress();
    }

    const errors = [...validation.flatMap((v) => v.errors), ...this.modelFailures];
    const warnings = validation.flatMap((v) => v.warnings);
    const passed = errors.length === 0;
    onStage?.('完成', `${panels.length} 镜 | VP ${passed ? 'PASS' : 'FAIL'} (${errors.length} errors, ${warnings.length} warns)`);

    const result: StoryboardResult = { directorsRead, panels, sequence, humanized, validation, passed, errors, warnings };
    this.throwIfAborted();
    this.deps.assertCurrentSource?.();
    this.persist(result);
    return result;
  }

  // ── Stage 0 导演读本 ──
  private async genDirectorsRead(
    sceneInput: string, recallBlock: string, worldbookBlock: string, skillBlock: string, skillBody: string,
    voice: string, anchors: string, ctxBlock: string,
  ): Promise<DirectorsRead | null> {
    const sys = `你是一位商用级电影分镜导演。\n\n${skillBody}\n\n【已发生剧情氛围（召回）】\n${recallBlock || '（无历史召回）'}\n\n【场景背景（世界书激活）】\n${worldbookBlock || '（无激活条目）'}\n\n【跨镜锚点 — 读本阶段即锁定，后续各镜禁止漂移】\n${anchors}\n\n${ctxBlock}${skillBlock}`;
    const usr = `场景输入（用户选中的剧本片段）：\n${sceneInput}${voice ? `\n\n调用方已指定导演之声「${voice}」，直接采用并简要说明为何适合。` : '\n\n从 6 种导演之声选一（观察自然主义/古典构图/动态visceral/表现主义/亲密极简/图形形式主义）。'}`;
    const args = await this.callTool('storyboard_read', sys, usr);
    return args ? safeParseStage(args, DirectorsReadSchema) : null;
  }

  // ── Stage 1 逐镜分镜 ──
  private async genPanels(
    sceneInput: string, opts: StoryboardRunOptions, directorsRead: DirectorsRead | null,
    recallBlock: string, worldbookBlock: string, anchors: string, skillBlock: string, skillBody: string, ctxBlock: string,
  ): Promise<Panel[]> {
    if (opts.mode === 'shot') {
      const panels: Panel[] = [];
      for (let shot = 1; shot <= opts.shotCount; shot++) {
        this.throwIfAborted();
        const previous = panels.length ? `\n【前序已完成镜头，保持连续】\n${JSON.stringify(panels)}\n` : '';
        const result = await this.genPanelsRange(sceneInput, directorsRead, recallBlock, worldbookBlock, anchors, skillBlock, skillBody,
          `${ctxBlock}${previous}`, shot, shot, opts.shotCount);
        const panel = result.find(item => item.panel === shot);
        if (!panel) { this.modelFailures.push(`第 ${shot} 镜未生成，已停止后续镜头`); break; }
        panels.push(panel);
        this.deps.assertCurrentSource?.();
        opts.onProgress?.({ directorsRead, panels: [...panels], sequence: null, humanized: null, validation: [] });
      }
      return panels;
    }
    const batchCount = Math.ceil(opts.shotCount / MAX_PANELS_PER_CALL);
    const batches = Array.from({ length: batchCount }, (_, i) => {
      const start = i * MAX_PANELS_PER_CALL + 1;
      const end = Math.min(opts.shotCount, (i + 1) * MAX_PANELS_PER_CALL);
      return this.genPanelsRange(sceneInput, directorsRead, recallBlock, worldbookBlock, anchors, skillBlock, skillBody, ctxBlock, start, end, opts.shotCount);
    });
    const all = (await Promise.all(batches)).flat();
    return all.sort((a, b) => a.panel - b.panel);
  }

  private async genPanelsRange(
    sceneInput: string, directorsRead: DirectorsRead | null, recallBlock: string, worldbookBlock: string,
    anchors: string, skillBlock: string, skillBody: string, ctxBlock: string, start: number, end: number, total: number,
  ): Promise<Panel[]> {
    const sys = `你是一个分镜专家。\n\n${skillBody}\n\n【已发生剧情氛围（召回）】\n${recallBlock || '（无历史召回）'}\n\n【场景背景（世界书激活）】\n${worldbookBlock || '（无激活条目）'}\n\n【跨镜锚点 — 禁止漂移】\n${anchors}\n\n导演意图：${directorsRead?.intention || ''}\n导演之声：${directorsRead?.voice || ''}\n\n${ctxBlock}${skillBlock}`;
    const usr = `场景：\n${sceneInput}\n\n镜头数共 ${total} 镜。本次只生成第 ${start}~${end} 镜，跳过其他镜头，逐条对应。每镜严格满足 Shot Contract 字段；positive_prompt 按八段全面精准结构输出（含 positive_prompt_short 简版），narrative_prompt 写清动态因果链。`;
    const args = await this.callTool('storyboard_shots', sys, usr);
    if (!args) return [];
    const strict = safeParseStage(args, PanelsSchema);
    if (strict) return strict.panels;
    // 严格失败 → 容错降级：辅助字段补默认、关键产出仍必填；再失败才记 error（杜绝"0 镜静默 PASS"空中壳）
    const lenient = safeParseStage(args, PanelsSchemaLenient);
    if (lenient) {
      const missingAux = lenient.panels.filter((p) => !(p as Record<string, unknown>).camera).length;
      console.log(`  [分镜] 严格 schema 失败，容错解析 ${lenient.panels.length} 镜（${missingAux} 镜缺 camera 等辅助字段，已补默认）`);
      return lenient.panels;
    }
    this.modelFailures.push('分镜参数解析失败（严格 + 容错 schema 均未通过）');
    return [];
  }

  // ── Stage 2 串联序列 ──
  private async genSequence(panels: Panel[], directorsRead: DirectorsRead | null, anchors: string, skillBlock: string, skillBody: string, ctxBlock: string): Promise<Sequence | null> {
    const summary = panels.map((p) => ({
      镜: p.panel, 时间: p.time, 景别: p.shot_size, 画布: `${p.canvas.width}x${p.canvas.height}`, 光线: p.lighting, 转场: p.transition_hint,
    }));
    const sys = `你是一个电影剪辑师。\n\n${skillBody}\n\n【跨镜锚点】\n${anchors}\n\n导演意图：${directorsRead?.intention || ''}\n导演之声：${directorsRead?.voice || ''}\n\n${ctxBlock}${skillBlock}`;
    const usr = `${panels.length} 格数据：\n${JSON.stringify(summary, null, 2)}\n\n按六段式输出完整串联序列（master_prompt/rhythm_map/narrative/consistency/sfx/checklist）。`;
    const args = await this.callTool('storyboard_link', sys, usr);
    return args ? safeParseStage(args, SequenceSchema) : null;
  }

  // ── Stage 4 人类化改写 ──
  private async genHumanize(directorsRead: DirectorsRead, sequence: Sequence, skillBody: string, ctxBlock: string): Promise<Humanize | null> {
    const sys = `你是文字编辑。\n\n${skillBody}\n\n${ctxBlock}`;
    const usr = `导演读本：\n${JSON.stringify(directorsRead, null, 2)}\n\n逐镜串联描述：\n${sequence.narrative}\n\n整体分镜概括（前 3000 字符）：\n${sequence.master_prompt.slice(0, 3000)}`;
    const args = await this.callTool('storyboard_humanize', sys, usr);
    return args ? safeParseStage(args, HumanizeSchema) : null;
  }

  // ── Stage 3 五级校验（内联代码，不调模型）──
  private runValidation(
    directorsRead: DirectorsRead | null, panels: Panel[], sequence: Sequence | null,
  ): { stage: string; errors: string[]; warnings: string[] }[] {
    const out: { stage: string; errors: string[]; warnings: string[] }[] = [];
    // VP0 导演读本
    if (directorsRead) {
      const errors: string[] = [];
      for (const q of ['function', 'turn', 'pov', 'power', 'subtext', 'intention']) {
        if (!String((directorsRead as Record<string, unknown>)[q]).trim()) errors.push(`S0-E: 读本缺答 ${q}`);
      }
      out.push({ stage: 'VP0', errors, warnings: [] });
    }
    // VP1 逐镜 + VP2 串联
    if (panels.length) out.push(validatePanels(panels));
    if (sequence) out.push(validateSequence(sequence));
    return out;
  }

  // ── 内部工具 ──
  /** 调模型工具（结构化输出），返回 toolCall.arguments 或 null；调用失败/未调用工具均记入 modelFailures（前端可见）
   *  修复：原用 client.stream()，但部分中转（opencode/deepseek-v4-flash）在「大 system prompt + 流式工具调用」下
   *        静默返回空（finish=空、无内容、无 tool_calls）→ 导演模式真实使用必现 0 镜空壳；
   *        分镜阶段不需要流式增量（只要最终工具参数），改走非流式 complete()，大 sys 亦正常出 tool_calls（已实测）。
   *        另加兜底：模型直接返回 JSON 文本而非工具调用时，把 content 当作结构化结果交给上层 safeParseStage 容错解析。 */
  private async callTool(toolName: string, system: string, user: string): Promise<string | null> {
    this.deps.assertCurrentSource?.();
    if (this.deps.guard?.(system) || this.deps.guard?.(user)) throw new Error('backstage-secret-cross-source-conflict');
    try {
      // 工具注册表键为 stage0/1/2/4，此处按 function.name 解析（storyboard_read 等）
      const tool = Object.values(this.tools).find((t) => (t as { function?: { name?: string } }).function?.name === toolName);
      if (!tool) {
        this.modelFailures.push(`工具定义缺失: ${toolName}`);
        console.warn(`[分镜] 未找到工具定义: ${toolName}`);
        return null;
      }
      const assertSafeDispatch = () => {
        this.deps.assertCurrentSource?.();
        if (this.deps.guard?.(system) || this.deps.guard?.(user)) throw new Error('backstage-secret-cross-source-conflict');
      };
      const res = await this.deps.client.complete(
        { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], tools: [tool], tool_choice: 'auto', temperature: 0.9 },
        this.deps.signal,
        {
          ...this.deps.modelCall,
          round: this.deps.round,
          lane: 'storyboard',
          callIndex: this.modelCallIndex++,
          beforeDispatch: assertSafeDispatch,
          beforeAdapterDispatch: assertSafeDispatch,
        },
      );
      const tc = res.toolCalls.find((t) => t.name === toolName);
      if (!tc) {
        // 模型直接返回 JSON 文本而非工具调用 → 视作结构化结果（上层 safeParseStage 容错），不静默归零
        if (res.content) return res.content;
        // 既无工具调用也无正文 → 必须让用户看见（finish=stop/length 多为额度/模型行为）
        const finish = ['stop', 'length', 'tool_calls', 'content_filter'].includes(res.finishReason ?? '') ? res.finishReason : 'unknown';
        this.modelFailures.push(`模型未调用工具 ${toolName}（finish=${finish}${res.content ? '，返回了文字而非工具结果' : '，无内容'}）`);
        return null;
      }
      return tc.arguments ?? null;
    } catch (e) {
      if (this.deps.signal?.aborted) throw e;
      this.deps.assertCurrentSource?.();
      const code = (e as { code?: unknown; diagnosticCode?: unknown })?.code;
      const diagnostic = (e as { diagnosticCode?: unknown })?.diagnosticCode;
      if (['provider-rate-limited', 'provider-authentication-failed', 'provider-timeout', 'provider-upstream-unavailable'].includes(String(diagnostic))
        || ['storyboard-input-budget-exceeded', 'storyboard-output-budget-exceeded', 'deepseek-rmb-budget-exhausted', 'deepseek-rmb-reconciliation-required'].includes(String(code))
        || e instanceof Error && ['storyboard-input-budget-exceeded', 'storyboard-output-budget-exceeded', 'deepseek-rmb-budget-exhausted', 'deepseek-rmb-reconciliation-required'].includes(e.message)) throw e;
      // 关键：API 失败（429 额度/超时/网络）不得静默吞掉 → 并入 errors 浮到前端
      this.modelFailures.push(`模型调用失败 ${toolName}: 模型服务调用失败`);
      console.warn(`[分镜] ${toolName} 调用失败 detail=redacted`);
      return null;
    }
  }

  private throwIfAborted(): void {
    if (this.deps.signal?.aborted) throw new Error('分镜生成已取消');
  }

  /** 跨镜锚点块：VMS session 级变量（跨会话记忆），渲染为常量表 */
  private anchorBlock(): string {
    const vars = this.deps.vms.list().filter(d => d.scope === 'session'
      && !this.deps.guard?.([d.name, d.value].join('\n')));
    if (vars.length === 0) return '（无跨会话锚点，按场景描述自适应锁定）';
    const lines = vars.map((d) => `${d.name} = ${String(d.value ?? '')}`).sort();
    return lines.join('\n');
  }

  /** 落库：memory_state entity_type='storyboard'（FTS 可检索；复用 memory_state 快照机制） */
  private persist(r: StoryboardResult): void {
    const json = JSON.stringify(r);
    const existing = this.deps.mem.db.prepare("SELECT id FROM memory_state WHERE entity_type = 'storyboard' AND entity_id = ?")
      .get(this.deps.cardName) as { id: number } | undefined;
    if (existing) {
      this.deps.mem.db.prepare('UPDATE memory_state SET state_json = ?, updated_round = ? WHERE id = ?')
        .run(json, this.deps.round, existing.id);
    } else {
      this.deps.mem.db.prepare(
        "INSERT INTO memory_state (entity_type, entity_id, name, state_json, updated_round) VALUES ('storyboard', ?, '导演分镜快照', ?, ?)"
      ).run(this.deps.cardName, json, this.deps.round);
    }
  }
}

/** 命中 Skill 注入块（复用 renderSkillBlock 语义；Skills 面板的 <Skill 指令> 包裹） */
function renderMatches(matches: SkillMatch[]): string {
  if (matches.length === 0) return '';
  const lines = matches.map((m) => `[${m.skill.name}|${m.score.toFixed(2)}]\n${m.body}`);
  return `<Skill 指令>\n${lines.join('\n\n')}\n</Skill 指令>`;
}

/**
 * core 包 - 预设解析器（启动流程审查 P0：资产选择提升为会话入参）
 * 预设 = 提示词块列表（酒馆 spreset 格式：prompts[{role,name,enabled,content}]）。
 * 产出：
 *  - blocks：按 enabled（块自身开关 ∧ override 覆盖）过滤后的正文，供 <预设> 注入
 *  - vars：全块 {{setvar}} 声明 → VMS 注册（来源注册，不随 enabled 过滤——变量便宜且可能被禁用块引用）
 */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { parseModelGenerationParameters, type ModelGenerationParameters } from '../public/model-generation-settings.ts';
import { readPresetBodyRules, type PresetBodyRules } from './preset-body-rules.ts';

const PresetBlockSchema = z.object({
  role: z.string().optional(),
  name: z.string().optional(),
  // 与 server /api/preset 语义一致：非布尔/缺失 → 默认启用
  enabled: z.boolean().catch(true).optional(),
  content: z.string().optional(),
}).passthrough();

export const PresetSchema = z.object({
  name: z.string().optional(),
  prompts: z.array(PresetBlockSchema).optional(),
}).passthrough();

export type Preset = z.infer<typeof PresetSchema>;

const MARKERS = new Set(['personaDescription', 'worldInfoBefore', 'charDescription',
  'charPersonality', 'scenario', 'worldInfoAfter', 'dialogueExamples', 'chatHistory']);

export interface PresetLayoutItem {
  index: number;
  identifier: string;
  marker: boolean;
  role: 'system' | 'user' | 'assistant';
  content: string;
  injectionPosition: 0 | 1;
  injectionDepth: number;
  injectionOrder: number;
}

export interface PresetPromptLayout {
  hasMarkers: boolean;
  wiFormat: string;
  scenarioFormat: string;
  personalityFormat: string;
  items: PresetLayoutItem[];
  disabledMarkers: string[];
}

// Keep the ordered projection separate from the legacy block list and snapshot.
function promptLayout(preset: Preset, overrides: Record<string, boolean>): PresetPromptLayout {
  const prompts = preset.prompts ?? [];
  const indices = new Map<string, number>();
  prompts.forEach((p, i) => {
    if (typeof p.identifier === 'string' && p.identifier && !indices.has(p.identifier)) indices.set(p.identifier, i);
  });
  let order: { identifier: string; enabled?: boolean }[] = [];
  if (Array.isArray(preset.prompt_order)) {
    for (const group of preset.prompt_order) {
      if (!Array.isArray(group?.order)) continue;
      const entries = group.order.filter((item: unknown) =>
        item && typeof item === 'object' && 'identifier' in item && typeof item.identifier === 'string');
      if (entries.length > order.length) order = entries;
    }
  }
  const items: PresetLayoutItem[] = [];
  const disabledMarkers: string[] = [];
  const visited = new Set<number>();
  const integer = (value: unknown, fallback: number) => {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof n === 'number' && Number.isSafeInteger(n) ? n : fallback;
  };
  function add(index: number, enabled?: boolean, omitted = false) {
    if (visited.has(index)) return;
    visited.add(index);
    const p = prompts[index]!;
    const identifier = typeof p.identifier === 'string' ? p.identifier : '';
    const marker = MARKERS.has(identifier);
    const content = p.content?.trim() ?? '';
    if (!(overrides[String(index)] ?? enabled ?? (p.enabled !== false))) {
      if (marker) disabledMarkers.push(identifier);
      return;
    }
    if (marker ? omitted : !content) return;
    items.push({ index, identifier, marker, content,
      role: p.role === 'user' || p.role === 'assistant' ? p.role : 'system',
      injectionPosition: integer(p.injection_position, 0) === 1 ? 1 : 0,
      injectionDepth: Math.max(0, integer(p.injection_depth, 4)),
      injectionOrder: integer(p.injection_order, 100) });
  }
  for (const entry of order) {
    const index = indices.get(entry.identifier);
    if (index !== undefined) add(index, typeof entry.enabled === 'boolean' ? entry.enabled : undefined);
  }
  prompts.forEach((_, index) => add(index, undefined, order.length > 0));
  const format = (value: unknown) => typeof value === 'string' && value.trim() ? value : '{0}';
  return { hasMarkers: items.some(item => item.marker), items, disabledMarkers,
    wiFormat: format(preset.wi_format), scenarioFormat: format(preset.scenario_format),
    personalityFormat: format(preset.personality_format) };
}

export interface ParsedPreset {
  layout?: PresetPromptLayout;
  name: string;
  generation: ModelGenerationParameters;
  bodyRules: PresetBodyRules | null;
  /** 生效块正文（enabled ∧ override，按原始顺序） */
  blocks: string[];
  /** 注入用（每块带来源名，便于提示词可读性） */
  blockEntries: { name: string; content: string }[];
  /** {{setvar::name::value}} 声明（全块收集） */
  vars: { scope: string; source: string; name: string; type: 'literal'; value: string }[];
  /** 统计 */
  stats: { total: number; enabled: number; disabled: number; chars: number };
  warnings: string[];
}

const SETVAR_RE = /\{\{setvar::([^:}]+)::([\s\S]*?)\}\}/g;

/** Exact source and the current runtime projection, kept together for auditing. */
export interface EffectivePresetBlock {
  readonly index: number;
  readonly name: string;
  readonly role: string | null;
  readonly rawContent: string;
  /** Current assembly compatibility: surrounding whitespace is trimmed. */
  readonly effectiveContent: string;
  /** JSON metadata as authored; it is not interpreted as injection ordering. */
  readonly metadataJson: string;
}

export interface EffectivePresetSnapshot {
  readonly version: 'effective-preset-snapshot-v1';
  readonly assetId: string | null;
  readonly sourceDigest: string | null;
  readonly digest: string;
  readonly overrides: Readonly<Record<string, boolean>>;
  readonly blocks: readonly EffectivePresetBlock[];
  /** The current preset assembly does not expand macros inside preset bodies. */
  readonly macroSemantics: 'preset-macros-unexpanded-v1';
  readonly assemblySemantics: 'system-preset-trimmed-v1';
  /** Opaque digest of state evaluated by the host, not state text. */
  readonly dynamicDependencies: string;
}

const presetDigest = (value: string): string => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;

/**
 * Freeze the full effective blocks without the legacy 4,000-character budget.
 * This has no variable side effects; callers continue to register parsePreset.vars
 * exactly once. Unknown preset macros remain raw, matching current assembly.
 */
export function createEffectivePresetSnapshot(input: {
  readonly assetId: string;
  readonly rawPreset: string;
  readonly overrides?: Readonly<Record<string, boolean>>;
  readonly dynamicDependencies?: string;
}): EffectivePresetSnapshot {
  if (!input.assetId || typeof input.rawPreset !== 'string') throw new Error('effective-preset-source-invalid');
  const overrideEntries = Object.entries(input.overrides ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (overrideEntries.some(([key, value]) => !/^(0|[1-9]\d*)$/u.test(key) || typeof value !== 'boolean')) {
    throw new Error('effective-preset-overrides-invalid');
  }
  const overrides = Object.freeze(Object.fromEntries(overrideEntries));
  const dynamicDependencies = input.dynamicDependencies ?? '';
  if (typeof dynamicDependencies !== 'string') throw new Error('effective-preset-dependencies-invalid');
  // parsePreset remains the authority for validation and setvar compatibility.
  parsePreset(input.rawPreset, overrides);
  const parsed = PresetSchema.parse(JSON.parse(input.rawPreset));
  const blocks = (parsed.prompts ?? []).flatMap((block, index): EffectivePresetBlock[] => {
    const rawContent = block.content ?? '';
    const effectiveContent = rawContent.trim();
    if (!effectiveContent || !(overrides[String(index)] ?? (block.enabled !== false))) return [];
    return [Object.freeze({ index, name: block.name || block.role || `块${index + 1}`,
      role: block.role ?? null, rawContent, effectiveContent, metadataJson: JSON.stringify(block) })];
  });
  const state = { version: 'effective-preset-snapshot-v1' as const, assetId: input.assetId,
    sourceDigest: presetDigest(input.rawPreset), overrides, blocks: Object.freeze(blocks),
    macroSemantics: 'preset-macros-unexpanded-v1' as const,
    assemblySemantics: 'system-preset-trimmed-v1' as const, dynamicDependencies };
  return Object.freeze({ ...state, digest: presetDigest(JSON.stringify(state)) });
}

/** Explicitly distinguish no selected preset from a missing/unreadable asset. */
export function createEmptyEffectivePresetSnapshot(dynamicDependencies = ''): EffectivePresetSnapshot {
  if (typeof dynamicDependencies !== 'string') throw new Error('effective-preset-dependencies-invalid');
  const state = { version: 'effective-preset-snapshot-v1' as const, assetId: null, sourceDigest: null,
    overrides: Object.freeze({}), blocks: Object.freeze([]) as readonly EffectivePresetBlock[],
    macroSemantics: 'preset-macros-unexpanded-v1' as const,
    assemblySemantics: 'system-preset-trimmed-v1' as const, dynamicDependencies };
  return Object.freeze({ ...state, digest: presetDigest(JSON.stringify(state)) });
}

/** 解析预设 JSON；overrides: {块索引: 是否启用}（UI 勾选覆盖块自身 enabled） */
export function parsePreset(json: string, overrides: Record<string, boolean> = {}): ParsedPreset {
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new Error(`预设 JSON 解析失败: ${(e as Error).message}`);
  }
  const parsed = PresetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`预设 schema 校验失败: ${issues.join('; ')}`);
  }
  const preset = parsed.data;
  const prompts = preset.prompts ?? [];

  const blockEntries: { name: string; content: string }[] = [];
  const vars: ParsedPreset['vars'] = [];
  let enabled = 0;
  let chars = 0;

  for (let i = 0; i < prompts.length; i++) {
    const p = prompts[i];
    const content = (p.content ?? '').trim();
    if (!content) continue;
    const selfEnabled = p.enabled !== false;
    const finalEnabled = overrides[String(i)] ?? selfEnabled;
    if (finalEnabled) {
      blockEntries.push({ name: p.name || p.role || `块${i + 1}`, content });
      enabled++;
      chars += content.length;
    }
    // setvar 全块收集（禁用块也可能被宏引用）
    for (const m of content.matchAll(SETVAR_RE)) {
      vars.push({ scope: 'preset', source: 'preset', name: m[1], type: 'literal', value: m[2].trim() });
    }
  }

  return {
    name: preset.name ?? '',
    generation: parseModelGenerationParameters(preset),
    bodyRules: readPresetBodyRules(preset),
    layout: promptLayout(preset, overrides),
    blocks: blockEntries.map((b) => b.content),
    blockEntries,
    vars,
    stats: { total: prompts.length, enabled, disabled: prompts.length - enabled, chars },
    warnings,
  };
}

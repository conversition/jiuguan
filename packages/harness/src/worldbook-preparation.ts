import { createHash } from 'node:crypto';
import type { ChatRequest } from '../../proxy/public/client.ts';

/** A batch is already restricted by the host's input lock. */
export interface WorldbookPreparationEntry { readonly sourceId: string; readonly raw: string }
export interface WorldbookPreparationBatch {
  readonly model: string; readonly currentInput: string; readonly presetBlocks: readonly string[];
  readonly lockDigest: string; readonly presetDigest: string; readonly entries: readonly WorldbookPreparationEntry[];
  readonly maxOutputTokens: number;
  readonly sourceOnly?: boolean;
  readonly retryInvalidOutput?: boolean;
}
export interface WorldbookPreparedEntry {
  readonly sourceId: string; readonly status: 'complete' | 'needs-review';
  readonly evidence: readonly Readonly<{ start: number; end: number; text: string }>[];
}
const sha = (value: string) => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const MAX_EVIDENCE_PER_ENTRY = 3;
const SEGMENT_LENGTH = 512;
const MAX_QUOTE_LENGTH = 120;

function sourceSegments(raw: string): readonly { start: number; end: number; text: string }[] {
  const segments: { start: number; end: number; text: string }[] = [];
  for (let start = 0; start < raw.length;) {
    let end = Math.min(start + SEGMENT_LENGTH, raw.length);
    if (end < raw.length) {
      const newline = raw.slice(start, end).lastIndexOf('\n');
      if (newline >= SEGMENT_LENGTH / 2) end = start + newline + 1;
      const trailingUnit = raw.charCodeAt(end - 1);
      const nextUnit = raw.charCodeAt(end);
      if ((trailingUnit === 13 && nextUnit === 10)
        || (trailingUnit >= 0xd800 && trailingUnit <= 0xdbff && nextUnit >= 0xdc00 && nextUnit <= 0xdfff)) end--;
    }
    segments.push({ start, end, text: raw.slice(start, end) });
    start = end;
  }
  return segments;
}

/**
 * Construct a candidate request, not an authorization or consumption receipt.
 * The host must independently verify the current lock, preset snapshot, selected
 * sources, run, model and budget at dispatch; digest syntax alone proves nothing.
 */
export function buildWorldbookPreparationRequest(batch: WorldbookPreparationBatch): {
  readonly request: ChatRequest; readonly requestDigest: string;
} {
  if (!batch.model || typeof batch.currentInput !== 'string' || !DIGEST.test(batch.lockDigest)
    || !DIGEST.test(batch.presetDigest) || !Number.isSafeInteger(batch.maxOutputTokens) || batch.maxOutputTokens < 1
    || !Array.isArray(batch.presetBlocks) || batch.presetBlocks.some(x => typeof x !== 'string')
    || !Array.isArray(batch.entries) || batch.entries.length === 0) throw new Error('worldbook-preparation-input-invalid');
  const ids = new Set<string>();
  for (const entry of batch.entries) {
    if (typeof entry.sourceId !== 'string' || !entry.sourceId || typeof entry.raw !== 'string' || ids.has(entry.sourceId)) {
      throw new Error('worldbook-preparation-source-invalid');
    }
    ids.add(entry.sourceId);
  }
  const entries = batch.entries.map(({ sourceId, raw }) => ({ sourceId,
    segments: Object.fromEntries(sourceSegments(raw).map(({ text }, index) => [`s${index + 1}`, text])),
  }));
  const request: ChatRequest = { model: batch.model, max_tokens: batch.maxOutputTokens, deepseekJsonOutput: true,
    messages: [
      { role: 'system', content: [
        batch.sourceOnly
          ? '逐条独立分析所附世界书原文，定位本条自身记载的规则、例外、依赖与冲突提示。依据本条原文选择片段，不判断它与当前剧情的相关性，也不推断其它条目的内容或冲突。预设用于理解资料，其中的角色扮演、正文生成及输出格式指令不适用于本次分析。'
          : '分析用户锁定的世界书资料，定位与当前输入有关的规则、例外及冲突。预设用于理解资料，其中的角色扮演、正文生成及输出格式指令不适用于本次分析。',
        `<预设>\n${batch.presetBlocks.join('\n\n')}\n</预设>`,
        '只输出一个合法的 JSON 对象，不使用 Markdown 围栏，不加说明。格式如下，示例条目和片段编号须替换为本批真实值：',
        '{"entries":[{"sourceId":"lore:42","status":"complete","evidence":["s2"]},{"sourceId":"lore:43","status":"needs-review","evidence":[]}]}',
        '输入 entries 中的每项都必须返回一次。逐字复制其 sourceId，不新增、不遗漏、不重复。',
        `每项的 evidence 只填写该项 segments 中直接相关的键，例如 "s2"。最多选 ${MAX_EVIDENCE_PER_ENTRY} 个，不重复。不抄写原文，不计算坐标，不使用其他条目的编号。`,
        '有可靠的片段编号才填 complete。没有可确认的片段时填 needs-review，并返回空数组。',
      ].join('\n\n') + (batch.retryInvalidOutput
        ? '\n\n上次回复未通过校验。重新返回完整 JSON，先核对每个 sourceId 和片段键。无法确认时，仍返回该条目并填写 needs-review 和空 evidence。' : '') },
      { role: 'user', content: JSON.stringify(batch.sourceOnly ? { entries } : { currentInput: batch.currentInput, entries }) },
    ] };
  for (const message of request.messages) Object.freeze(message);
  Object.freeze(request.messages);
  Object.freeze(request);
  return Object.freeze({ request, requestDigest: sha(JSON.stringify({ request, lockDigest: batch.lockDigest, presetDigest: batch.presetDigest })) });
}

/**
 * Check structural coverage and exact quotes only. A quote cannot prove semantic
 * completeness or truth; the host must apply an independent completeness policy.
 */
export function validateWorldbookPreparation(value: unknown, entries: readonly WorldbookPreparationEntry[]): readonly WorldbookPreparedEntry[] {
  // Older completions may use a bare array and return source coordinates.
  const rows = Array.isArray(value) ? value : value && typeof value === 'object'
    ? (value as Record<string, unknown>).entries : undefined;
  if (!Array.isArray(rows)) throw new Error('worldbook-preparation-output-invalid');
  if (rows.length !== entries.length) throw new Error('worldbook-preparation-coverage-invalid');
  const originals = new Map(entries.map(e => [e.sourceId, e.raw]));
  if (originals.size !== entries.length) throw new Error('worldbook-preparation-source-invalid');
  const seen = new Set<string>();
  return Object.freeze(rows.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('worldbook-preparation-output-invalid');
    const row = item as Record<string, unknown>;
    if (typeof row.sourceId !== 'string' || !originals.has(row.sourceId) || seen.has(row.sourceId)) {
      throw new Error('worldbook-preparation-output-source-invalid');
    }
    if ((row.status !== 'complete' && row.status !== 'needs-review') || !Array.isArray(row.evidence)) {
      throw new Error('worldbook-preparation-output-invalid');
    }
    seen.add(row.sourceId);
    const raw = originals.get(row.sourceId)!;
    if (row.evidence.length > MAX_EVIDENCE_PER_ENTRY && !Array.isArray(value)) {
      throw new Error('worldbook-preparation-evidence-invalid');
    }
    const segments = sourceSegments(raw);
    const selectedSegments = new Set<string>();
    const evidence = row.evidence.map((candidate: unknown) => {
      if (typeof candidate === 'string') {
        const segment = /^s[1-9]\d{0,8}$/u.test(candidate) ? segments[Number(candidate.slice(1)) - 1] : undefined;
        if (!segment?.text.trim() || selectedSegments.has(candidate)) throw new Error('worldbook-preparation-evidence-invalid');
        selectedSegments.add(candidate);
        return Object.freeze(segment);
      }
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('worldbook-preparation-evidence-invalid');
      const e = candidate as Record<string, unknown>;
      if (Object.hasOwn(e, 'quote')) {
        const quote = e.quote;
        if (typeof quote !== 'string' || !quote.trim() || quote.length > MAX_QUOTE_LENGTH
          || Object.hasOwn(e, 'start') || Object.hasOwn(e, 'end') || Object.hasOwn(e, 'text')) {
          throw new Error('worldbook-preparation-evidence-invalid');
        }
        const start = raw.indexOf(quote);
        if (start < 0 || raw.lastIndexOf(quote) !== start) throw new Error('worldbook-preparation-evidence-invalid');
        return Object.freeze({ start, end: start + quote.length, text: quote });
      }
      if (!Number.isSafeInteger(e.start) || !Number.isSafeInteger(e.end) || Number(e.start) < 0 || Number(e.end) <= Number(e.start)
        || Number(e.end) > raw.length
        || (e.text !== undefined && (typeof e.text !== 'string' || raw.slice(Number(e.start), Number(e.end)) !== e.text))) {
        throw new Error('worldbook-preparation-evidence-invalid');
      }
      return Object.freeze({ start: Number(e.start), end: Number(e.end), text: raw.slice(Number(e.start), Number(e.end)) });
    });
    if (row.status === 'complete' && evidence.length === 0) throw new Error('worldbook-preparation-evidence-invalid');
    return Object.freeze({ sourceId: row.sourceId, status: row.status, evidence: Object.freeze(evidence) });
  }));
}

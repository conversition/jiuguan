import type { FullContextLocation } from '../../harness/full-context-receipt.ts';
import type { FullContextSource } from '../../prompt/public/full-context-snapshot.ts';
import { estimateTokens } from '../../prompt/public/assembly.ts';
import type { ChatRequest } from '../../proxy/public/client.ts';

const SLOTS = new Set(['card', 'lore', 'archive', 'preset', 'style', 'dynamic', 'skill',
  'history', 'context', 'facts', 'recall', 'last-turn', 'user', 'system']);

/** The existing local estimator, before its one final rounding, in tenths. */
function tenths(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk * 15 + (text.length - cjk) * 4;
}

function encodedFragment(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/**
 * Value-free, additive account of the same JSON used by the original-context
 * input estimator. Source ranges are counted once; all other request text,
 * including formatting and tool schema, remains in otherAndWrapperTenths.
 * Not provider tokens or a bill. Receipts validate source bindings separately.
 */
export function fullContextBudgetBreakdown(input: {
  request: ChatRequest;
  sources: readonly FullContextSource[];
  locations: readonly FullContextLocation[];
}): Readonly<{
  totalEstimate: number;
  categories: readonly Readonly<{ slot: string; count: number; estimatedTenths: number }>[];
  otherAndWrapperTenths: number;
  roundingAdjustmentTenths: number;
}> {
  if (input.sources.length !== input.locations.length) throw new Error('full-context-breakdown-invalid');
  const totals = new Map<string, { count: number; estimatedTenths: number }>();
  const byMessage = new Map<number, FullContextLocation[]>();
  for (let i = 0; i < input.sources.length; i++) {
    const source = input.sources[i]!, location = input.locations[i]!;
    const message = input.request.messages[location.messageIndex];
    if (!SLOTS.has(source.slot) || location.occurrenceId !== source.occurrenceId
      || !Number.isSafeInteger(location.messageIndex) || !Number.isSafeInteger(location.start)
      || !Number.isSafeInteger(location.end) || location.partIndex !== undefined
      || !message || typeof message.content !== 'string' || message.role !== source.role
      || location.start < 0 || location.end < location.start || location.end > message.content.length
      || message.content.slice(location.start, location.end) !== source.text) {
      throw new Error('full-context-breakdown-invalid');
    }
    const ranges = byMessage.get(location.messageIndex) ?? [];
    ranges.push(location); byMessage.set(location.messageIndex, ranges);
    const category = totals.get(source.slot) ?? { count: 0, estimatedTenths: 0 };
    category.count++;
    category.estimatedTenths += tenths(encodedFragment(source.text));
    totals.set(source.slot, category);
  }
  for (const [index, ranges] of byMessage) {
    const text = input.request.messages[index]!.content as string;
    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    let position = 0, reconstructed = '';
    for (const range of ranges) {
      if (range.start < position) throw new Error('full-context-breakdown-overlap');
      reconstructed += encodedFragment(text.slice(position, range.start));
      reconstructed += encodedFragment(text.slice(range.start, range.end));
      position = range.end;
    }
    reconstructed += encodedFragment(text.slice(position));
    // A UTF-16 boundary splitting a surrogate pair has a different JSON escape.
    if (reconstructed !== encodedFragment(text)) throw new Error('full-context-breakdown-boundary-invalid');
  }
  const encoded = JSON.stringify({ messages: input.request.messages, tools: input.request.tools ?? [],
    tool_choice: input.request.tool_choice ?? null });
  const totalTenths = tenths(encoded);
  const sourceTenths = [...totals.values()].reduce((sum, item) => sum + item.estimatedTenths, 0);
  if (sourceTenths > totalTenths) throw new Error('full-context-breakdown-invalid');
  const totalEstimate = estimateTokens(encoded);
  return Object.freeze({ totalEstimate,
    categories: Object.freeze([...totals].sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([slot, item]) => Object.freeze({ slot, ...item }))),
    otherAndWrapperTenths: totalTenths - sourceTenths,
    roundingAdjustmentTenths: totalEstimate * 10 - totalTenths });
}

/** Safe for logging: only fixed slot labels, counts and numeric estimates. */
export function formatFullContextBudgetBreakdown(value: ReturnType<typeof fullContextBudgetBreakdown>): string {
  const number = (n: number) => (n / 10).toFixed(1);
  const categories = value.categories.map(row => `${row.slot}=${row.count}/${number(row.estimatedTenths)}t`).join(' ');
  return `[Harness 输入分项] ${categories} / 其他及包装=${number(value.otherAndWrapperTenths)}t / 取整=${number(value.roundingAdjustmentTenths)}t / 输入估算合计=${value.totalEstimate}t（本地粗估）`;
}

import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { parseModelGenerationParameters } from '../../core/public/model-generation-settings.ts';
import { assertFullContextSnapshotCurrent, type FullContextSnapshot, type FullContextSource }
  from '../../prompt/public/full-context-snapshot.ts';
import { estimateTokens } from '../../prompt/public/assembly.ts';
import type { ChatRequest } from '../../proxy/public/client.ts';

export interface FullContextLocation {
  readonly occurrenceId: string;
  readonly messageIndex: number;
  /** Required only for a multimodal message's text part. */
  readonly partIndex?: number;
  /** UTF-16 offsets in the exact outgoing message text. */
  readonly start: number;
  readonly end: number;
}
export interface FullContextRequestBudget {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly safetyMarginTokens: number;
  readonly contextWindowTokens: number;
}
export interface FullContextReceiptInput {
  readonly runId: string;
  readonly sourceRevision: string;
  readonly snapshot: FullContextSnapshot;
  readonly sources: readonly FullContextSource[];
  readonly locations: readonly FullContextLocation[];
  readonly request: ChatRequest;
  readonly budget: FullContextRequestBudget;
}
export interface FullContextReceipt {
  readonly version: 'full-context-receipt-v1';
  readonly requestDigest: string;
  readonly snapshotDigest: string;
  readonly bindingDigest: string;
  readonly sourceCount: number;
  readonly estimatedInputTokens: number;
}
const hash = (value: string) => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
function invalid(): never { throw new Error('full-context-receipt-invalid'); }
function positive(value: unknown, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) invalid();
  return Number(value);
}

/** Clone only ordinary JSON data, without executing getters, toJSON or proxy traps. */
function jsonData(value: unknown, seen = new Set<object>(), depth = 0): unknown {
  if (depth > 64) invalid();
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || types.isProxy(value) || seen.has(value)) invalid();
  const array = Array.isArray(value);
  if (array ? Object.getPrototypeOf(value) !== Array.prototype
    : ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (array && (value.length > 100_000 || keys.length !== value.length + 1)) invalid();
  if (!array && keys.length > 10_000) invalid();
  // Null prototype prevents a JSON `__proto__` key from invoking a setter.
  const output: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
  for (const key of keys) {
    if (array && key === 'length') continue;
    if (typeof key !== 'string' || (array && !/^(0|[1-9]\d*)$/u.test(key))) invalid();
    const field = descriptors[key]!;
    if (!field.enumerable || !Object.hasOwn(field, 'value')) invalid();
    if (field.value === undefined && !array) continue; // JSON object semantics
    (output as Record<string, unknown>)[key] = jsonData(field.value, seen, depth + 1);
  }
  seen.delete(value);
  return output;
}
function freezeEvidence(input: FullContextReceiptInput): FullContextReceipt {
  if (typeof input.runId !== 'string' || !input.runId || input.runId.length > 240
    || typeof input.sourceRevision !== 'string' || !input.sourceRevision || input.sourceRevision.length > 512) invalid();
  assertFullContextSnapshotCurrent(input.snapshot, input.sources);
  const request = jsonData(input.request) as ChatRequest;
  const serialized = JSON.stringify(request);
  if (serialized.length > 4_194_304 || !Array.isArray(request.messages)
    || typeof request.model !== 'string' || !request.model || request.model.length > 240) invalid();
  // The transport spreads extraBody last. Only accept validated generation
  // parameters on the plain JSON copy, with temperature owned by the request.
  // The serialized request above binds these values to the receipt as well.
  if (request.extraBody !== undefined) {
    try { parseModelGenerationParameters(request.extraBody, true); }
    catch { invalid(); }
    if (Object.hasOwn(request.extraBody, 'temperature')) invalid();
  }
  const requestedOutput = positive(request.max_tokens, 1);
  const budget = jsonData(input.budget) as FullContextRequestBudget;
  const inputTokens = positive(budget.inputTokens), outputTokens = positive(budget.outputTokens, 1);
  const safety = positive(budget.safetyMarginTokens), window = positive(budget.contextWindowTokens, 1);
  if (requestedOutput > outputTokens || inputTokens + outputTokens + safety > window
    || !Number.isSafeInteger(inputTokens + outputTokens + safety)) throw new Error('full-context-window-insufficient');
  // This existing estimator is a conservative local heuristic, not a provider
  // tokenizer. The caller must supply an appropriate safety margin and count
  // any non-text modalities separately; do not accept them here yet.
  if (request.messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type !== 'text'))) throw new Error('full-context-modality-unsupported');
  const estimatedInputTokens = estimateTokens(JSON.stringify({ messages: request.messages, tools: request.tools ?? [],
    tool_choice: request.tool_choice ?? null }));
  if (inputTokens < estimatedInputTokens) throw new Error('full-context-input-count-insufficient');
  if (!Array.isArray(input.locations) || input.locations.length === 0
    || input.locations.length !== input.snapshot.entries.length) invalid();
  const locations = jsonData(input.locations) as FullContextLocation[];
  let priorMessage = -1, priorPart = -1, priorEnd = 0;
  locations.forEach((location, index) => {
    const entry = input.snapshot.entries[index]!;
    if (location.occurrenceId !== entry.occurrenceId) throw new Error('full-context-source-location-invalid');
    const messageIndex = positive(location.messageIndex), start = positive(location.start), end = positive(location.end);
    const message = request.messages[messageIndex];
    if (!message || message.role !== entry.role) throw new Error('full-context-source-location-invalid');
    let text: string;
    let partIndex = 0;
    if (typeof message.content === 'string') {
      if (location.partIndex !== undefined) invalid();
      text = message.content;
    } else if (Array.isArray(message.content)) {
      partIndex = positive(location.partIndex);
      const part = message.content[partIndex];
      if (!part || part.type !== 'text') invalid();
      text = part.text;
    } else return invalid();
    if (end < start || end > text.length || text.slice(start, end) !== entry.text
      || messageIndex < priorMessage || (messageIndex === priorMessage && partIndex < priorPart)
      || (messageIndex === priorMessage && partIndex === priorPart && start < priorEnd)) {
      throw new Error('full-context-source-location-invalid');
    }
    priorMessage = messageIndex; priorPart = partIndex; priorEnd = end;
  });
  const requestDigest = hash(serialized);
  const bindingDigest = hash(JSON.stringify({ version: 'full-context-receipt-v1', runId: input.runId,
    sourceRevision: input.sourceRevision, snapshotDigest: input.snapshot.digest, requestDigest, locations, budget }));
  return Object.freeze({ version: 'full-context-receipt-v1', requestDigest, snapshotDigest: input.snapshot.digest,
    bindingDigest, sourceCount: locations.length, estimatedInputTokens });
}
export function createFullContextReceipt(input: FullContextReceiptInput): FullContextReceipt {
  return freezeEvidence(input);
}
export function assertFullContextReceiptCurrent(receipt: FullContextReceipt, input: FullContextReceiptInput): void {
  const current = freezeEvidence(input);
  if (!receipt || receipt.version !== current.version || receipt.bindingDigest !== current.bindingDigest
    || receipt.requestDigest !== current.requestDigest || receipt.snapshotDigest !== current.snapshotDigest
    || receipt.sourceCount !== current.sourceCount || receipt.estimatedInputTokens !== current.estimatedInputTokens) {
    throw new Error('full-context-receipt-stale');
  }
}

import { createHash } from 'node:crypto';
import { assertFullContextSnapshotCurrent, type FullContextSnapshot } from './full-context-snapshot.ts';

/** Offsets are UTF-16 offsets into the actual message text, not byte offsets. */
export interface OriginalTextPlacement {
  readonly occurrenceId: string;
  readonly messageIndex: number;
  readonly start: number;
  readonly end: number;
}
export interface OriginalTextMessage {
  readonly role: string;
  readonly content: string;
}
export interface FullContextConsumptionReceipt {
  readonly version: 'full-context-consumption-v1';
  readonly sourceDigest: string;
  readonly messageDigest: string;
  readonly placementDigest: string;
}
const hash = (text: string): string => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

/**
 * Verify every selected source is present at a caller-specified,
 * non-overlapping location in the actual assembled textual messages. This is
 * an integrity receipt, not authorization or proof of retrieval completeness;
 * gateway integration must additionally bind tools, provider, run and request.
 */
export function createFullContextConsumptionReceipt(snapshot: FullContextSnapshot,
  messages: readonly OriginalTextMessage[], placements: readonly OriginalTextPlacement[]): FullContextConsumptionReceipt {
  assertFullContextSnapshotCurrent(snapshot, snapshot.entries);
  if (!Array.isArray(messages) || !Array.isArray(placements) || placements.length !== snapshot.entries.length) {
    throw new Error('full-context-consumption-shape-invalid');
  }
  const safeMessages = Array.from(messages, (message) => {
    if (!message || typeof message.role !== 'string' || typeof message.content !== 'string') {
      throw new Error('full-context-consumption-message-invalid');
    }
    return { role: message.role, content: message.content };
  });
  let previousIndex = -1, previousEnd = 0;
  const safePlacements = Array.from(placements, (place, i) => {
    const source = snapshot.entries[i]!;
    if (!place || place.occurrenceId !== source.occurrenceId || !Number.isSafeInteger(place.messageIndex)
      || !Number.isSafeInteger(place.start) || !Number.isSafeInteger(place.end)
      || place.messageIndex < 0 || place.messageIndex >= safeMessages.length || place.start < 0 || place.end < place.start) {
      throw new Error('full-context-consumption-placement-invalid');
    }
    const message = safeMessages[place.messageIndex]!;
    if (message.role !== source.role || place.end > message.content.length
      || message.content.slice(place.start, place.end) !== source.text) {
      throw new Error('full-context-consumption-source-mismatch');
    }
    if (place.messageIndex < previousIndex || (place.messageIndex === previousIndex && place.start < previousEnd)) {
      throw new Error('full-context-consumption-order-invalid');
    }
    previousIndex = place.messageIndex;
    previousEnd = place.end;
    return { occurrenceId: place.occurrenceId, messageIndex: place.messageIndex, start: place.start, end: place.end };
  });
  return Object.freeze({ version: 'full-context-consumption-v1', sourceDigest: snapshot.digest,
    messageDigest: hash(JSON.stringify(safeMessages)), placementDigest: hash(JSON.stringify(safePlacements)) });
}

/** Recheck after assembly and immediately before dispatch. */
export function assertFullContextConsumptionCurrent(receipt: FullContextConsumptionReceipt,
  snapshot: FullContextSnapshot, messages: readonly OriginalTextMessage[], placements: readonly OriginalTextPlacement[]): void {
  const actual = createFullContextConsumptionReceipt(snapshot, messages, placements);
  if (!receipt || receipt.version !== actual.version || receipt.sourceDigest !== actual.sourceDigest
    || receipt.messageDigest !== actual.messageDigest || receipt.placementDigest !== actual.placementDigest) {
    throw new Error('full-context-consumption-stale');
  }
}

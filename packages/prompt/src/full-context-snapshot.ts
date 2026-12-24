import { createHash } from 'node:crypto';

/** A selected textual source, before any budget-driven reduction. */
export interface FullContextSource {
  /** Unique within this snapshot, even if the same source occurs twice. */
  readonly occurrenceId: string;
  readonly sourceId: string;
  readonly sourceRevision: string;
  readonly slot: string;
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  readonly text: string;
}

export interface FullContextSnapshot {
  readonly version: 'full-context-snapshot-v1';
  readonly entries: readonly Readonly<FullContextSource & { readonly textDigest: string }>[];
  readonly digest: string;
}

function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function field(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`full-context-${name}-invalid`);
  return value;
}

/**
 * Copies the source strings and freezes the order before budgeting. The digest
 * is an integrity binding, not an authorization token or proof that retrieval
 * included every eligible source. Tool payload metadata and final provider
 * serialization require their own binding by the integrating caller.
 */
export function createFullContextSnapshot(sources: readonly FullContextSource[]): FullContextSnapshot {
  if (!Array.isArray(sources)) throw new TypeError('full-context-sources-invalid');
  const seen = new Set<string>();
  const entries = Array.from(sources, (source) => {
    if (!source || typeof source !== 'object') throw new TypeError('full-context-source-invalid');
    const occurrenceId = field(source.occurrenceId, 'occurrence-id');
    if (seen.has(occurrenceId)) throw new TypeError('full-context-occurrence-id-duplicate');
    seen.add(occurrenceId);
    const sourceId = field(source.sourceId, 'source-id');
    const sourceRevision = field(source.sourceRevision, 'source-revision');
    const slot = field(source.slot, 'slot');
    const role = source.role;
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
      throw new TypeError('full-context-role-invalid');
    }
    if (typeof source.text !== 'string') throw new TypeError('full-context-text-invalid');
    const text = source.text;
    return Object.freeze({ occurrenceId, sourceId, sourceRevision, slot, role, text, textDigest: digest(text) });
  });
  return Object.freeze({ version: 'full-context-snapshot-v1', entries: Object.freeze(entries),
    digest: digest(JSON.stringify(['full-context-snapshot-v1', entries])) });
}

/** Compare against the currently assembled source sequence, without logging it. */
export function assertFullContextSnapshotCurrent(
  snapshot: FullContextSnapshot,
  currentSources: readonly FullContextSource[],
): void {
  if (!snapshot || snapshot.version !== 'full-context-snapshot-v1' || !Array.isArray(snapshot.entries)) {
    throw new Error('full-context-snapshot-invalid');
  }
  const original = createFullContextSnapshot(snapshot.entries);
  if (original.digest !== snapshot.digest || original.entries.some((entry, index) => (
    entry.textDigest !== snapshot.entries[index]?.textDigest
  ))) throw new Error('full-context-snapshot-invalid');
  const current = createFullContextSnapshot(currentSources);
  if (current.digest !== snapshot.digest) throw new Error('full-context-source-drift');
}

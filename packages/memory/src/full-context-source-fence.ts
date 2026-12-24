import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OriginalRecallSelection } from './retrieval.ts';

/** The selection's original stored lore identity and content. */
export interface SelectedLoreFenceEntry {
  readonly id: number;
  readonly uid: string;
  readonly book: string;
  readonly comment: string;
  readonly content: string;
  readonly constant: boolean;
}
export interface FullContextSourceFence {
  readonly sourceDigest: string;
  readonly sourceCount: number;
  /** Synchronously re-read the exact selected rows at each dispatch fence. */
  assertCurrent(): void;
}
type Category = 'arc' | 'summary' | 'event' | 'state' | 'lore';
const definitions: Readonly<Record<Category, { table: string; content: string; fields: readonly string[] }>> = {
  arc: { table: 'memory_arc', content: 'summary', fields: ['code', 'chapter', 'title', 'summary', 'status', 'seq'] },
  summary: { table: 'memory_summary', content: 'delta', fields: ['code', 'round', 'delta', 'scene', 'created_at'] },
  event: { table: 'memory_event', content: 'description', fields: ['code', 'description', 'characters', 'refs', 'resolved'] },
  state: { table: 'memory_state', content: 'state_json', fields: ['entity_type', 'entity_id', 'name', 'state_json', 'updated_round'] },
  lore: { table: 'lorebook_entry', content: 'content', fields: ['uid', 'book', 'key', 'comment', 'content', 'selective',
    'depth', 'constant', 'use_regex', 'triggers', 'probability', 'useProbability', 'active'] },
};
type RowSnapshot = { readonly category: Category; readonly id: number; readonly values: Readonly<Record<string, unknown>> };
const labels: Readonly<Record<Category, readonly string[]>> = {
  arc: ['code', 'chapter', 'title'], summary: ['code', 'scene'], event: ['code'],
  state: ['entity_type', 'entity_id', 'name'], lore: ['uid', 'book', 'comment'],
};
const primaryLabel: Readonly<Record<Category, string>> = {
  arc: 'title', summary: 'scene', event: 'code', state: 'name', lore: 'comment',
};
const digest = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`;

/**
 * Binds the actual selected rows, not the latest-N interactive revision.
 * No source text is returned, logged, or persisted. Caller must still bind
 * history, external providers, model, snapshot selection and actual request.
 */
export function captureFullContextSourceFence(db: DatabaseSync, input: {
  readonly recallHits: OriginalRecallSelection['hits'];
  readonly loreEntries: readonly SelectedLoreFenceEntry[];
  /** Exact, already rendered outline selection; codes are in render order. */
  readonly outline?: Readonly<{ codes: readonly string[]; block: string }>;
}): FullContextSourceFence {
  const read = (category: Category, id: number): RowSnapshot => {
    const definition = definitions[category];
    if (!definition || !Number.isSafeInteger(id) || id < 1) throw new Error('full-context-source-fence-invalid');
    const row = db.prepare(`SELECT ${definition.fields.join(', ')} FROM ${definition.table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row || (category === 'lore' && row.active !== 1)) throw new Error('full-context-source-stale');
    const content = row[definition.content];
    // Empty lore entries can be valid structural/constant entries. Their exact
    // bytes are still bound below; absence of prose is not source drift.
    if (typeof content !== 'string' || (category !== 'lore' && !content.trim())) throw new Error('full-context-source-stale');
    return { category, id, values: row };
  };
  if (!Array.isArray(input.recallHits as unknown) || !Array.isArray(input.loreEntries as unknown)) throw new Error('full-context-source-fence-invalid');
  const snapshots: RowSnapshot[] = [];
  for (const hit of input.recallHits) {
    const row = read(hit.category, hit.rowId);
    const expectedKind = hit.category === 'lore' ? 'original-lore-entry' : 'persisted-derived-memory';
    const expectedLabels = labels[hit.category];
    if (hit.sourceKind !== expectedKind || hit.content !== row.values[definitions[hit.category].content]
      || !hit.sourceLabels || Object.keys(hit.sourceLabels).length !== expectedLabels.length
      || expectedLabels.some(key => !Object.hasOwn(hit.sourceLabels, key) || row.values[key] !== hit.sourceLabels[key])
      || row.values[primaryLabel[hit.category]] !== hit.sourceLabel) {
      throw new Error('full-context-source-stale');
    }
    snapshots.push(row);
  }
  for (const entry of input.loreEntries) {
    const row = read('lore', entry.id);
    if (row.values.uid !== entry.uid || row.values.book !== entry.book || row.values.comment !== entry.comment
      || row.values.content !== entry.content || (row.values.constant === 1) !== entry.constant) {
      throw new Error('full-context-source-stale');
    }
    snapshots.push(row);
  }
  if (input.outline) {
    if (!Array.isArray(input.outline.codes) || typeof input.outline.block !== 'string'
      || (input.outline.codes.length === 0) !== (input.outline.block.length === 0)) {
      throw new Error('full-context-source-fence-invalid');
    }
    const seenCodes = new Set<string>();
    let position = 0;
    for (const code of input.outline.codes) {
      if (typeof code !== 'string' || !code || seenCodes.has(code.toUpperCase())) {
        throw new Error('full-context-source-fence-invalid');
      }
      seenCodes.add(code.toUpperCase());
      const identity = db.prepare('SELECT id FROM memory_arc WHERE code = ?').get(code) as { id?: unknown } | undefined;
      if (!identity || !Number.isSafeInteger(identity.id)) throw new Error('full-context-source-stale');
      const row = read('arc', Number(identity.id));
      const titleValue = row.values.title ?? '';
      const statusValue = row.values.status ?? 'active';
      const seqValue = row.values.seq ?? row.id;
      if (row.values.code !== code || typeof titleValue !== 'string' || typeof statusValue !== 'string'
        || !Number.isSafeInteger(seqValue)) throw new Error('full-context-source-stale');
      const title = /^R\d+$/iu.test(titleValue) ? titleValue.toUpperCase() : titleValue;
      const status = statusValue && statusValue !== 'active' ? `|${statusValue}` : '';
      const tail = `${status}|${title || `seq-${seqValue}`}] ${row.values.summary as string}`;
      const matches = ['AM直引', '语义/全文命中', '词面补召回', '近期脊柱']
        .map(reason => input.outline!.block.indexOf(`[${code}|${reason}${tail}`, position))
        .filter(index => index >= position).sort((a, b) => a - b);
      if (!matches.length) throw new Error('full-context-source-stale');
      // Reasons have different lengths; resume after the exact matched suffix.
      const suffixAt = input.outline.block.indexOf(tail, matches[0]! + code.length + 2);
      if (suffixAt < 0) throw new Error('full-context-source-stale');
      position = suffixAt + tail.length;
      snapshots.push(row);
    }
  }
  const frozenDigest = digest(snapshots);
  const identities = snapshots.map(({ category, id }) => ({ category, id }));
  return Object.freeze({ sourceDigest: frozenDigest, sourceCount: identities.length,
    assertCurrent() {
      const current = identities.map(({ category, id }) => read(category, id));
      if (digest(current) !== frozenDigest) throw new Error('full-context-source-stale');
    },
  });
}

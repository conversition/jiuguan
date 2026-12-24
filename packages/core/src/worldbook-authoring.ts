/** Pure worldbook entry transformation. The caller owns authorization and asset CAS. */
import { parseWorldBook } from './worldbook.ts';

export interface WorldbookAuthoringEntry {
  /** Numeric UID required by the existing WorldInfoEntrySchema. Allocated by the host. */
  uid: number;
  title: string;
  keywords: readonly string[];
  content: string;
  originPublishId: string;
}

export interface WorldbookAuthoringResult {
  raw: string;
  uid: number;
  action: 'created' | 'updated';
}

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const entries = (value: unknown): unknown[] => Array.isArray(value) ? value : object(value) ? Object.values(value) : [];
const validUid = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const MAX_PUBLICATION_UID = 999999999999999;

/** Match authoring's exact raw layer, including id-only and duplicate rows that parsing may merge. */
function authoringOwner(parsed: Obj): Obj {
  const top = entries(parsed.entries);
  const original = object(parsed.originalData) ? parsed.originalData : null;
  const topHasContent = top.some(e => object(e) && typeof e.content === 'string' && e.content.length > 0);
  if (topHasContent) return parsed;
  if (original && entries(original.entries).length) return original;
  if (top.length === 0) return parsed;
  throw new Error('worldbook-authoring-source-unsupported');
}

/** Allocate without missing entries dropped by the read parser or object-map keys. */
export function nextWorldbookAuthoringUid(raw: string): number {
  if (typeof raw !== 'string' || Buffer.byteLength(raw,'utf8') > 16 * 1024 * 1024) throw new Error('worldbook-authoring-size-invalid');
  const parsed: unknown = JSON.parse(raw);
  if (!object(parsed)) throw new Error('worldbook-authoring-format-invalid');
  const container = authoringOwner(parsed).entries;
  if (container !== undefined && !Array.isArray(container) && !object(container)) throw new Error('worldbook-authoring-format-invalid');
  const existing = entries(container);
  if (existing.some(e => !object(e))) throw new Error('worldbook-authoring-source-unsupported');
  let max = 0;
  const add = (value: unknown) => {
    if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return;
    const n = Number(value); if (Number.isSafeInteger(n) && n >= 0) max = Math.max(max,n);
  };
  for (const row of existing as Obj[]) { add(row.uid); add(row.id); }
  if (object(container)) Object.keys(container).forEach(add);
  if (max >= MAX_PUBLICATION_UID) throw new Error('character-publication-uid-exhausted');
  return max + 1;
}

/**
 * Create or update a specifically addressed entry without changing any unrelated fields.
 * Updates require an exact stable UID; unidentifiable and duplicate IDs are never guessed.
 * This function does not read or write files, allocate IDs, authorize callers or perform CAS.
 */
export function applyWorldbookAuthoring(raw: string, input: WorldbookAuthoringEntry,
  action: 'create' | 'update'): WorldbookAuthoringResult {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 16 * 1024 * 1024) throw new Error('worldbook-authoring-size-invalid');
  if (!input || !validUid(input.uid) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 512
    || typeof input.content !== 'string' || !input.content.trim() || input.content.length > 65536
    || !Array.isArray(input.keywords) || input.keywords.length > 32
    || input.keywords.some(k => typeof k !== 'string' || !k.trim() || k.length > 200)
    || typeof input.originPublishId !== 'string' || !/^clp_[A-Za-z0-9_-]{1,160}$/u.test(input.originPublishId)
    || !['create', 'update'].includes(action)) throw new Error('worldbook-authoring-input-invalid');
  const parsed: unknown = JSON.parse(raw);
  if (!object(parsed)) throw new Error('worldbook-authoring-format-invalid');
  // Mirror parseWorldBook's authoritative-layer selection, including legacy originalData.
  const owner = authoringOwner(parsed);
  let container = owner.entries;
  if (container === undefined) { container = []; owner.entries = container; }
  if (!Array.isArray(container) && !object(container)) throw new Error('worldbook-authoring-format-invalid');
  const existing = entries(container);
  if (existing.some(e => !object(e))) throw new Error('worldbook-authoring-source-unsupported');
  const matches = existing.filter((e): e is Obj => object(e) && e.uid !== undefined && Number(e.uid) === input.uid);
  if (matches.length > 1) throw new Error('worldbook-authoring-uid-ambiguous');
  // An id-only entry may be represented by ST without uid; do not silently take its identity.
  const idCollision = existing.some(e => object(e) && e.uid === undefined && e.id !== undefined && String(e.id) === String(input.uid));
  if (idCollision) throw new Error('worldbook-authoring-id-ambiguous');
  if (action === 'create' && matches.length) throw new Error('worldbook-authoring-uid-exists');
  if (action === 'update' && matches.length !== 1) throw new Error('worldbook-authoring-uid-missing');
  const target: Obj = action === 'create' ? { uid: input.uid } : matches[0]!;
  target.comment = input.title;
  target.content = input.content;
  // Existing parsers use key; keep a pre-existing keys mirror coherent if present.
  target.key = [...input.keywords];
  if (Object.hasOwn(target, 'keys')) target.keys = [...input.keywords];
  const extensions = target.extensions === undefined ? {} : target.extensions;
  if (!object(extensions)) throw new Error('worldbook-authoring-extensions-invalid');
  target.extensions = { ...extensions, jiuguanCharacterPublishId: input.originPublishId };
  if (action === 'create') {
    if (Array.isArray(container)) container.push(target);
    else {
      const key = String(input.uid);
      if (Object.hasOwn(container as Obj, key)) throw new Error('worldbook-authoring-key-exists');
      (container as Obj)[key] = target;
    }
  }
  const result = JSON.stringify(parsed, null, 2);
  const reread = parseWorldBook(result);
  const found = reread.entries.filter(e => e.uid === input.uid);
  if (found.length !== 1 || found[0]!.content !== input.content || found[0]!.comment !== input.title)
    throw new Error('worldbook-authoring-readback-failed');
  return { raw: result, uid: input.uid, action: action === 'create' ? 'created' : 'updated' };
}

/**
 * 世界书 ⇄ TavernHelper 形状桥接（FE-02）
 *
 * 卡（WuWa 开场页）按 **TavernHelper 形状**使用世界书：
 *   uid（稳定标识，回写靠它匹配）/ name（= ST 的 comment）/ key（关键词数组）/ content / enabled
 * 磁盘上的世界书文件是 **ST v1.12 原生形状**：
 *   id / comment / keys / enabled / constant / position / extensions ...
 *
 * 两者字段名不同，且文件条目**通常没有 uid**。若不归一化：
 *   - `e.name.includes('[initvar]')` 找不到条目（卡查的是 name，不是 comment）
 *   - uid 全为空串 → updateWorldbookWith 的按 uid 差异比对会把所有条目判为同一行
 * 因此读时归一化、写时按 uid 回填到**原始条目对象**（保留未知字段，不做整体重写）。
 */

import { ChatSession } from '../../packages/session/public/session.ts';
const { projectWorldbookEntry, selectiveMode, selectiveModes } = ChatSession.worldbookFields;

/** TavernHelper 形状的世界书条目（卡可见的最小契约 + 透传字段） */
export interface TavernHelperEntry {
  uid: string;
  name: string;
  key: string[];
  content: string;
  enabled: boolean;
  [k: string]: unknown;
}

/** 仅返回可用于持久化写入的原生 uid/id；没有稳定标识时返回 null。 */
export function stableEntryUid(raw: Record<string, unknown>): string | null {
  const u = raw.uid ?? raw.id;
  return u === undefined || u === null || u === '' ? null : String(u);
}

/** 条目展示 uid：优先原生 uid，其次 id，最后按序退化（只用于只读/前端兼容）。 */
export function entryUid(raw: Record<string, unknown>, index: number): string {
  return stableEntryUid(raw) ?? `idx-${index}`;
}

/** 提取文件里的条目数组（兼容 array / record 两种 entries 形态） */
export function rawEntriesOf(parsed: unknown): { entries: Record<string, unknown>[]; container: Record<string, unknown> | null } {
  if (!parsed || typeof parsed !== 'object') return { entries: [], container: null };
  const obj = parsed as Record<string, unknown>;
  const src = obj.entries;
  if (Array.isArray(src)) return { entries: src.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object'), container: null };
  if (src && typeof src === 'object') {
    const rec = src as Record<string, unknown>;
    return { entries: Object.values(rec).filter((e): e is Record<string, unknown> => !!e && typeof e === 'object'), container: rec };
  }
  // 有些文件把条目直接放在 originalData.entries
  const od = obj.originalData;
  if (od && typeof od === 'object') return rawEntriesOf(od);
  return { entries: [], container: null };
}

export const toTavernHelperEntry = projectWorldbookEntry;

type Raw = Record<string, unknown>;
export type EntryChange = Partial<TavernHelperEntry> & { uid: string };
export interface WorldbookPatch {
  changed?: EntryChange[];
  created?: Partial<TavernHelperEntry>[];
  deletedUids?: string[];
}

function writeFields(row: Raw, input: Raw, index: number, creating = false) {
  const before: Raw = projectWorldbookEntry(row, index);
  const mirrored = Array.isArray(row.triggers) && JSON.stringify(row.triggers) === JSON.stringify(before.key);
  const ext = (row.extensions ?? {}) as Raw;
  const put = (field: string, aliases: string[], extension = false) => {
    const value = input[field] ?? aliases.map(key => input[key]).find(v => v !== undefined);
    if (value === undefined && input[field] !== null) return;
    const next = input[field] === null ? null : value;
    if (field === 'selectiveLogic' && selectiveMode(next) < 0) throw Error('invalid selectiveLogic');
    if (['name','content','precondition'].includes(field) && typeof next !== 'string') throw Error(field);
    if (['key','secondary_keys','sceneTags'].includes(field)
      && (!Array.isArray(next) || next.some(item => typeof item !== 'string'))) throw Error(field);
    if (['enabled','constant','selective','use_regex','case_sensitive','match_whole_words','useProbability'].includes(field)
      && typeof next !== 'boolean') throw Error(field);
    if (['depth','order','probability'].includes(field) && !Number.isFinite(next)) throw Error(field);
    if (field === 'position' && typeof next !== 'string' && !Number.isFinite(next)) throw Error(field);
    if (field === 'poolRole' && next !== null && next !== '' && next !== 'seasoning' && next !== 'story-sovereign') throw Error(field);
    if (!creating && JSON.stringify(before[field]) === JSON.stringify(next)) return;
    // Only ST-defined extension aliases participate. Custom fields called
    // name, key, content etc. must never be treated as editable aliases.
    const nested = ['position','depth','selectiveLogic','case_sensitive','match_whole_words','probability','useProbability'];
    const owners = extension ? [ext] : nested.includes(field) ? [row, ext] : [row];
    const existing = owners.flatMap(owner => aliases.filter(key => Object.hasOwn(owner, key)).map(key => ({ owner, key })));
    if (!existing.length) existing.push({ owner: owners[0]!, key: aliases[0]! });
    for (const { owner, key } of existing) {
      if (owner === ext) row.extensions = ext;
      if (field === 'poolRole' && !next) {
        delete owner[key];
        if (Object.hasOwn(row, 'poolRole')) row.poolRole = null;
      }
      else if (field === 'selectiveLogic') {
        const mode = selectiveMode(next);
        owner[key] = typeof owner[key] === 'string' && !/^\d+$/.test(owner[key]) ? selectiveModes[mode] : mode;
      } else owner[key] = key === 'disable' ? !next : next;
    }
  };
  put('name', ['comment','name']);
  put('content', ['content']);
  put('key', ['keys','key']);
  if (mirrored && (input.key || input.keys)) row.triggers = row.key ?? row.keys;
  put('secondary_keys', ['secondary_keys','keysecondary']);
  if (input.enabled === undefined && typeof input.disable === 'boolean') input = { ...input, enabled: !input.disable };
  put('enabled', ['enabled','disable']);
  for (const key of ['constant','selective','selectiveLogic','use_regex','position','depth','probability','useProbability']) put(key,[key]);
  put('case_sensitive', ['case_sensitive','caseSensitive']);
  put('match_whole_words', ['match_whole_words','matchWholeWords']);
  put('order', ['order','insertion_order']);
  put('sceneTags', ['jiuguanSceneTags'], true);
  put('precondition', ['jiuguanPrecondition'], true);
  put('poolRole', ['jiuguanRole'], true);
}

export function applyChangedEntries(fileObj: Raw, changed: EntryChange[]) {
  const { entries } = rawEntriesOf(fileObj);
  const byUid = new Map(entries.map((row, i) => [entryUid(row, i), i]));
  const missed: string[] = [];
  for (const change of changed) {
    const index = byUid.get(String(change.uid));
    if (index === undefined) missed.push(String(change.uid));
    else writeFields(entries[index]!, change, index);
  }
  return { applied: changed.length - missed.length, missed };
}

export function applyWorldbookPatch(fileObj: Raw, { changed = [], created = [], deletedUids = [] }: WorldbookPatch) {
  const owner = !fileObj.entries && fileObj.originalData ? fileObj.originalData as Raw : fileObj;
  const { entries, container } = rawEntriesOf(owner);
  const ids = new Set(entries.map(entryUid));
  const targets = [...changed.map(c => String(c.uid)), ...deletedUids.map(String)];
  if (changed.some(entry => entry.uid == null || entry.uid === '')) throw Error('missing uid');
  if (ids.size !== entries.length || new Set(targets).size !== targets.length) throw Error('duplicate uid');
  const missed = targets.filter(uid => !ids.has(uid));
  if (missed.length) return { applied: 0, missed, createdUids: [] as string[], deleted: 0 };
  applyChangedEntries(owner, changed);
  const deleted = new Set(deletedUids.map(String));
  const remove = new Set(entries.filter((row,i) => deleted.has(entryUid(row,i))));
  const used = new Set([...ids, ...Object.keys(container ?? {}), ...entries.flatMap(row => [String(row.id), String(row.uid)])]);
  // Freeze synthetic IDs before deleting/reordering array elements.
  if (deleted.size) entries.forEach((row,i) => { if (!stableEntryUid(row)) row.id = entryUid(row,i); });
  if (container) {
    for (const [key, row] of Object.entries(container)) if (remove.has(row as Raw)) delete container[key];
  } else {
    const rows = (owner.entries ??= []) as Raw[];
    for (let i = rows.length - 1; i >= 0; --i) if (remove.has(rows[i]!)) rows.splice(i, 1);
  }
  let id = 0;
  const createdUids = created.map(input => {
    while (used.has(String(id))) id++;
    const uid = id++;
    const exemplar = entries[0];
    const row: Raw = exemplar?.uid !== undefined || (!exemplar && container) ? { uid } : { id: uid };
    if (exemplar?.key !== undefined) row.key = [];
    if (exemplar?.keysecondary !== undefined) row.keysecondary = [];
    if (exemplar?.disable !== undefined) row.disable = false;
    if (exemplar?.name !== undefined && exemplar.comment === undefined) row.name = '';
    writeFields(row, { content: '', ...input }, 0, true);
    if (container) container[String(uid)] = row;
    else (owner.entries as Raw[]).push(row);
    return String(uid);
  });
  return { applied: targets.length + created.length, missed, createdUids, deleted: deleted.size };
}

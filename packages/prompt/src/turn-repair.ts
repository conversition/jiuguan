import { GameTurnSchema, MemoryDeltaSchema, PlanSchema } from './turn.ts';

/** Private repair feedback: messages may contain model data and must not be logged. */
export interface GameTurnRepairIssue {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
}
export interface GameTurnRepairPatch {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const primitive = (value: unknown): boolean => value === null || typeof value === 'string'
  || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
const safePath = (path: readonly (string | number)[]): boolean => path.length > 0
  && path[0] !== 'prose' && path.length <= 32
  && path.every(part => typeof part === 'string' ? part.length > 0 && !forbidden.has(part)
    : Number.isSafeInteger(part) && part >= 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Treat explicit null as omission only for these already-defaulted fields. */
export function normalizeGameTurnRepairCandidate(candidate: unknown): unknown {
  if (!isRecord(candidate) || !isRecord(candidate.plan)) return candidate;
  const plan = candidate.plan;
  const parallelIsNull = plan.parallel === null;
  const lock = plan.nsfw_lock;
  const repairedLock = isRecord(lock) && lock.locked === null
    ? { ...lock, locked: PlanSchema.shape.nsfw_lock.parse(undefined).locked }
    : lock;
  if (!parallelIsNull && repairedLock === lock) return candidate;
  return {
    ...candidate,
    plan: {
      ...plan,
      ...(parallelIsNull ? { parallel: PlanSchema.shape.parallel.parse(undefined) } : {}),
      ...(repairedLock !== lock ? { nsfw_lock: repairedLock } : {}),
    },
  };
}

/** Exact paths and schema diagnostics for a private, bounded repair request. */
export function getGameTurnRepairIssues(candidate: unknown): GameTurnRepairIssue[] {
  const result = GameTurnSchema.safeParse(candidate);
  if (result.success) return [];
  return result.error.issues.map(issue => ({
    path: issue.path.filter((p): p is string | number => typeof p === 'string' || typeof p === 'number'),
    code: issue.code, message: issue.message,
  }));
}

/** True only when every issue can be addressed by the restricted scalar patch contract. */
export function canRepairGameTurn(candidate: unknown): boolean {
  const result = GameTurnSchema.safeParse(candidate);
  if (result.success || !result.error.issues.length) return false;
  return result.error.issues.every(issue => {
    if (issue.path.some(part => typeof part !== 'string' && typeof part !== 'number')) return false;
    const path = issue.path as (string | number)[];
    if (!safePath(path)) return false;
    if (issue.code === 'invalid_type') {
      if (!['string', 'number', 'int', 'boolean'].includes(issue.expected)) return false;
    } else if (issue.code === 'invalid_value') {
      if (!issue.values.length || !issue.values.every(primitive)) return false;
    } else if (issue.code === 'too_small' || issue.code === 'too_big') {
      if (issue.origin !== 'string' && issue.origin !== 'number') return false;
    } else return false;
    let target: unknown = candidate;
    for (const part of path.slice(0, -1)) {
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, part)) return false;
      target = (target as Record<string | number, unknown>)[part];
    }
    if (!target || typeof target !== 'object') return false;
    const last = path[path.length - 1]!;
    if (Array.isArray(target)) {
      if (typeof last !== 'number' || last >= target.length || !Object.hasOwn(target, last)) return false;
    } else if (typeof last !== 'string') return false;
    return !Object.hasOwn(target, last) || primitive((target as Record<string | number, unknown>)[last]);
  });
}

/** Drop only malformed optional structures, never bypass the scalar repair contract. */
export function salvageGameTurnAttachments(candidate: unknown): unknown | null {
  if (!isRecord(candidate) || typeof candidate.prose !== 'string' || !candidate.prose.trim()
    || canRepairGameTurn(candidate)) return null;
  const issues = getGameTurnRepairIssues(candidate);
  const fields = new Set(['state_changes', 'new_events', 'character_deltas']);
  if (!issues.length || !issues.every(({ path }) =>
    (path[0] === 'memory_delta' && typeof path[1] === 'string' && fields.has(path[1])
      && !(path[1] === 'character_deltas' && (path[3] === 'changes' || path[3] === 'newEntity')))
    || (path[0] === 'plan' && path[1] === 'roadmap') || path[0] === 'story_index_seed')) return null;
  const result = structuredClone(candidate);
  for (const field of fields) {
    if (!issues.some(issue => issue.path[0] === 'memory_delta' && issue.path[1] === field)) continue;
    if (!isRecord(result.memory_delta)) return null;
    const raw = result.memory_delta[field];
    const items = Array.isArray(raw) ? raw : isRecord(raw) ? [raw] : [];
    const valid = items.filter(item => MemoryDeltaSchema.safeParse({ delta_summary: '', [field]: [item] }).success);
    let low = 0, high = valid.length;
    while (low < high) {
      const count = Math.ceil((low + high) / 2);
      if (MemoryDeltaSchema.safeParse({ delta_summary: '', [field]: valid.slice(0, count) }).success) low = count;
      else high = count - 1;
    }
    result.memory_delta[field] = valid.slice(0, low);
  }
  if (issues.some(issue => issue.path[0] === 'plan' && issue.path[1] === 'roadmap')) {
    if (!isRecord(result.plan)) return null;
    result.plan.roadmap = {};
  }
  if (issues.some(issue => issue.path[0] === 'story_index_seed')) delete result.story_index_seed;
  return GameTurnSchema.safeParse(result).success ? result : null;
}

/** Apply only direct scalar error fields. The caller binds the candidate to the current run. */
export function applyGameTurnRepairPatch(candidate: unknown, patches: readonly GameTurnRepairPatch[]): unknown {
  const issues = getGameTurnRepairIssues(candidate);
  if (!issues.length || !Array.isArray(patches) || !patches.length || patches.length > issues.length)
    throw new Error('game-turn-repair-patch-invalid');
  const allowed = new Set(issues.filter(issue => safePath(issue.path)).map(issue => JSON.stringify(issue.path)));
  const seen = new Set<string>();
  const result = structuredClone(candidate);
  for (const patch of patches) {
    if (!patch || !Array.isArray(patch.path) || !safePath(patch.path) || !primitive(patch.value))
      throw new Error('game-turn-repair-patch-invalid');
    const key = JSON.stringify(patch.path);
    if (!allowed.has(key) || seen.has(key)) throw new Error('game-turn-repair-patch-path-invalid');
    seen.add(key);
    let target: unknown = result;
    for (const part of patch.path.slice(0, -1)) {
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, part))
        throw new Error('game-turn-repair-patch-path-invalid');
      target = (target as Record<string | number, unknown>)[part];
    }
    if (!target || typeof target !== 'object') throw new Error('game-turn-repair-patch-path-invalid');
    const last = patch.path[patch.path.length - 1]!;
    if (Array.isArray(target) && (typeof last !== 'number' || last >= target.length))
      throw new Error('game-turn-repair-patch-path-invalid');
    if (!Array.isArray(target) && typeof last !== 'string') throw new Error('game-turn-repair-patch-path-invalid');
    if (Object.hasOwn(target, last) && !primitive((target as Record<string | number, unknown>)[last]))
      throw new Error('game-turn-repair-patch-path-invalid');
    (target as Record<string | number, unknown>)[last] = patch.value;
  }
  if (!GameTurnSchema.safeParse(result).success) throw new Error('game-turn-repair-patch-schema-invalid');
  return result;
}

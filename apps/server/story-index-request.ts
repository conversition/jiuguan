import type { ChatSession } from '../../packages/session/public/session.ts';

export type StoryIndexRequestParseResult =
  | { ok: true; round: number; force: boolean }
  | { ok: false; error: string };

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strict POST contract for the model-backed story index endpoint. */
export function parseStoryIndexPostBody(value: unknown): StoryIndexRequestParseResult {
  if (!isJsonRecord(value)) {
    return { ok: false, error: '剧情索引请求体必须是 JSON 对象' };
  }
  if (Object.keys(value).some((key) => key !== 'round' && key !== 'force')) {
    return { ok: false, error: '剧情索引请求包含未知字段' };
  }
  if (typeof value.round !== 'number' || !Number.isSafeInteger(value.round) || value.round < 1) {
    return { ok: false, error: 'round 必须是大于等于 1 的安全整数' };
  }
  if (value.force !== undefined && typeof value.force !== 'boolean') {
    return { ok: false, error: 'force 必须是布尔值' };
  }
  return { ok: true, round: value.round, force: value.force === true };
}
/** Keep the existing response contract while forwarding optional compass data. */
export function storyIndexResponse(r: Awaited<ReturnType<ChatSession['generateStoryIndex']>>) {
  return {
    content: r.content,
    ...(r.pending !== undefined ? { pending: r.pending } : {}),
    ...(r.directorCue ? { directorCue: {
      cameraFocus: r.directorCue.cameraFocus, characterSubtext: r.directorCue.characterSubtext,
      pacingRule: r.directorCue.pacingRule, skillName: r.directorCue.skillName,
    } } : {}),
    branches: r.branches ?? [],
    branchIds: r.branchIds ?? [],
    branchDetails: r.branchDetails ?? [],
    clues: r.clues ?? [],
    round: r.round,
    fromCache: r.fromCache,
    stale: r.stale,
    sourceRound: r.sourceRound,
    ...(r.failureCode ? { failureCode: r.failureCode } : {}),
    ...(r.retryAfterSeconds ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
  };
}

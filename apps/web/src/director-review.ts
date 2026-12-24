import type {ScriptMaterial} from '../../../packages/core/public/screenplay.ts';
import type {ScreenplayLink} from './background-creation-client.ts';

type Reader = (url: string, init?: RequestInit) => Promise<Response>;
type JobKind = 'storyboard' | 'video-prompt';
type Job<T> = {
  id: string; sessionId: string; kind: JobKind; status: string;
  stages?: { label: string; detail?: string }[]; result?: T; error?: string;
};

export class DirectorJobUnavailable extends Error {}

export async function readDirectorJob<T>(read: Reader, sessionId: string, kind: JobKind, id: string, signal: AbortSignal) {
  const url = '/api/storyboard/jobs/' + encodeURIComponent(id) + '?sessionId=' + encodeURIComponent(sessionId);
  const res = await read(url, { signal });
  if ([400,401,403,404,410].includes(res.status)) throw new DirectorJobUnavailable('无法读取原任务，请在创作任务中核对。');
  if (!res.ok) throw new Error('读取任务进度暂时失败。');
  const {job} = await res.json() as {job?: Job<T>};
  signal.throwIfAborted();
  if (!job || job.id !== id || job.sessionId !== sessionId || job.kind !== kind)
    throw new DirectorJobUnavailable('任务来源不匹配，请重新打开创作任务。');
  return job;
}

/** Reopening a job never infers a source from the current round or exported markdown. */
export async function readStorySource(read: Reader, sessionId: string, link: ScreenplayLink, signal: AbortSignal) {
  const url = '/api/session/' + encodeURIComponent(sessionId) + '/screenplay/' + link.messageId + '/materials';
  const res = await read(url, { signal });
  if (!res.ok) throw new Error('无法读取原幕，请核对会话和分区。');
  const data = await res.json() as {sourceDigest: string; materials: ScriptMaterial[]};
  signal.throwIfAborted();
  const row = data.materials.find(item => item.id === link.id && item.kind === 'storyboard');
  if (!data.sourceDigest || !row || row.state !== 'ready' || !row.selection.trim())
    throw new Error('本幕没有可用的分镜结果，请在创作任务中核对原任务。');
  if (row.match !== 'current' || !row.beatIds.length)
    throw new Error('分镜尚未对应当前段落，请先回剧本核对并指定段落。');
  return { text:row.selection, digest:data.sourceDigest };
}

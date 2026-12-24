import { DirectorRequestError, readDirectorResponse } from './directorRequest.ts';
import type { TextSelection } from './hooks/useTextSelectionDirector.ts';

type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
type ScopedJob = { id: string; sessionId: string | null };
export type ScreenplayLink = { id: string; messageId: number };
export type TaskBinding = {
  id:string;
  screenplayLink?: ScreenplayLink | null;
  screenplayPartition?: 'nsf' | 'nsfw';
};
export type TaskOrigin = { serverId?:number; role:string; round:number };

/** Never substitute a client-side row, a round number or a nearby reply. */
export function taskDestination(job:TaskBinding,partition:string|undefined,rounds:ReadonlyMap<number,number>) {
  if(!partition||job.screenplayPartition!==partition)return;
  const link=verifiedScreenplayLink(job.screenplayLink,job.id);
  const round=link&&rounds.get(link.messageId);
  if(!link||!round||!Number.isSafeInteger(round)||round<1)return;
  return {link,round};
}

/** Recheck on explicit navigation. The editor reviews stale/unassigned rows
 * in the original act without applying them to the currently selected line. */
export async function checkTaskBinding(fetcher:Fetcher,sessionId:string,link:ScreenplayLink,
  kind:'storyboard'|'video-prompt'|'creative',signal:AbortSignal) {
  const path='/api/session/'+encodeURIComponent(sessionId)+'/screenplay/'+link.messageId+'/materials';
  const result=await fetcher(path,{signal});
  if(!result.ok)throw new Error('task-source-unavailable');
  const {materials}=await result.json() as {materials?:{id:string;kind:string}[]};
  signal.throwIfAborted();
  return Array.isArray(materials)&&materials.some(m=>m?.id===link.id&&m.kind===kind);
}

export function screenplayOriginFor(selection: TextSelection | null) {
  const messageId = selection?.messageId;
  if (selection?.role !== 'assistant' || !messageId || !Number.isSafeInteger(messageId)
      || messageId < 1 || !selection.text.trim()) return undefined;
  return { messageId, selectedText: selection.text };
}

export function verifiedScreenplayLink(link: ScreenplayLink | null | undefined, id: string, messageId?: number) {
  if (!link || !id || link.id !== id || !Number.isSafeInteger(link.messageId) || link.messageId < 1
      || (messageId !== undefined && messageId !== link.messageId)) return null;
  return { id, messageId: link.messageId };
}

/** Ignore late responses when a task panel unmounts or changes session. */
export function createTaskScope() {
  let active = true;
  return { isActive: () => active, close: () => { active = false; } };
}

/** Keep keys across modal close/reopen until the server acknowledges the command. */
export function createPendingCommandKeys(newKey: () => string = () => `web-${crypto.randomUUID()}`) {
  const pending = new Map<string, string>();
  return async <T>(identity: { sessionId: string; creativeId: string; revision: number; operation: string; payload: Record<string, unknown> },
    send: (operationKey: string) => Promise<T>): Promise<T> => {
    const signature = JSON.stringify(identity);
    let operationKey = pending.get(signature);
    if (!operationKey) { operationKey = newKey(); pending.set(signature, operationKey); }
    const result = await send(operationKey);
    if (pending.get(signature) === operationKey) pending.delete(signature);
    return result;
  };
}

/** Reuse the idempotency key when a request fails or its response is lost. */
export function createStoryboardSubmitter(fetcher: Fetcher, newKey: () => string = () => `web-${crypto.randomUUID()}`) {
  const pending = new Map<string, string>();
  return async (payload: Record<string, unknown>): Promise<{ id: string; screenplayLink?: ScreenplayLink | null }> => {
    const signature = JSON.stringify(payload);
    let key = pending.get(signature);
    if (!key) { key = newKey(); pending.set(signature, key); }
    const response = await fetcher('/api/storyboard/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, requestKey: key }) });
    if (!response.ok) throw new Error(`创建任务失败（${response.status}）`);
    const data = await response.json() as { job?: { id?: unknown }; screenplayLink?: ScreenplayLink | null };
    if (typeof data.job?.id !== 'string' || !data.job.id) throw new Error('任务响应不完整');
    if (pending.get(signature) === key) pending.delete(signature);
    const origin = payload.screenplayOrigin as { messageId: number } | undefined;
    return { id: data.job.id, ...(origin ? {
      screenplayLink: verifiedScreenplayLink(data.screenplayLink, data.job.id, origin.messageId),
    } : {}) };
  };
}

/** Independent and current-session jobs remain in separate server scopes. */
export async function loadStoryboardJobs<T extends ScopedJob>(fetcher: Fetcher, sessionId: string | null): Promise<T[]> {
  const scopes = [null, ...(sessionId ? [sessionId] : [])];
  const responses = await Promise.all(scopes.map(id => fetcher(`/api/storyboard/jobs${id ? `?sessionId=${encodeURIComponent(id)}` : ''}`)));
  if (responses.some(response => !response.ok)) throw new Error('分镜任务暂不可用');
  const data = await Promise.all(responses.map(response => response.json() as Promise<{ jobs?: T[] }>));
  return data.flatMap((value, index) => (value.jobs ?? []).filter(job => job.sessionId === scopes[index]));
}

/** A closed source gate pauses only creation polling; it does not relax server access. */
export async function loadCreativeJobs<T extends { id: string; status: string }>(fetcher: Fetcher, sessionId: string):
  Promise<{ sessions: T[]; unavailable: string | null }> {
  try {
    const value = await readDirectorResponse<{ sessions?: T[] }>(await fetcher(`/api/session/${encodeURIComponent(sessionId)}/creative`));
    if (!Array.isArray(value.sessions) || !value.sessions.every(item => item && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.status === 'string')) throw new Error('创作任务列表响应不完整，请重试。');
    return { sessions: value.sessions, unavailable: null };
  } catch (error) {
    if (error instanceof DirectorRequestError && error.stopPolling) return { sessions: [], unavailable: error.message };
    throw error;
  }
}

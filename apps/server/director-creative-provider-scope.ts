import type { ChatProviderCall } from '../../packages/proxy/public/client.ts';

/** An independent creative job can use its own existing budget only with its live store claim. */
export function isLiveIndependentDirectorCall(
  call: ChatProviderCall | undefined,
  read: (owner: string, id: string) => { session: { ownerSessionId: string; status: string; attemptId: string | null } } | null,
): boolean {
  if (!call || call.lane !== 'storyboard' || typeof call.runId !== 'string'
    || typeof call.parentRunId !== 'string' || typeof call.sessionId !== 'string'
    || !call.runId.startsWith('attempt-') || !call.parentRunId || !call.sessionId
    || /^(?:tjob_|mjob_)/u.test(call.parentRunId) || /^(?:tjob_|mjob_)/u.test(call.runId)) return false;
  try {
    const current = read(call.sessionId, call.parentRunId)?.session;
    return current?.ownerSessionId === call.sessionId && current.status === 'running'
      && current.attemptId === call.runId;
  } catch { return false; }
}

export function bindLiveIndependentDirectorCall(
  call: ChatProviderCall | undefined,
  read: (owner: string, id: string) => { session: { ownerSessionId: string; status: string; attemptId: string | null } } | null,
): ChatProviderCall | null {
  if (!isLiveIndependentDirectorCall(call, read) || !call) return null;
  return { ...call, beforeAdapterDispatch: () => {
    if (!isLiveIndependentDirectorCall(call, read)) throw new Error('director-provider-scope-stale');
    const result: unknown = call.beforeAdapterDispatch?.();
    if (result !== undefined) {
      try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch { /* reject non-Promise thenables too */ }
      throw new Error('director-provider-scope-invalid-fence');
    }
    if (!isLiveIndependentDirectorCall(call, read)) throw new Error('director-provider-scope-stale');
  } };
}

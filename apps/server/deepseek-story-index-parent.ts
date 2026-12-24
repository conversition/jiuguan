import { createHash } from 'node:crypto';
import type { ChatProviderCall } from '../../packages/proxy/public/client.ts';

interface VerifiedMarker {
  readonly runId: string; readonly sessionId: string; readonly action: 'turn' | 'regenerate';
  readonly round: number; readonly assistantMessageId: number; readonly revision: string; readonly committedAt: string;
}
interface StorySession {
  currentVerifiedTurnOutcome(): VerifiedMarker | null;
  getActiveTurnState(): { active: boolean };
  captureStoryIndexProviderFence(runId: string, round: number): (() => void) | null;
}
interface CommittedJob {
  readonly runId: string; readonly sessionId: string; readonly action: 'turn' | 'regenerate';
  readonly status: string; readonly round?: number; readonly cancelRequestedAt?: string;
  readonly result?: { readonly assistantMessageId?: number; readonly revision?: string };
}

/**
 * Attribute only a live current-round Session story request to the uniquely
 * proof-backed committed parent job. The returned fence is rechecked at each
 * physical dispatch boundary; a numeric chat id alone is never authority.
 */
export function captureDeepseekStoryIndexParent(input: {
  readonly sessionId: string;
  readonly call: ChatProviderCall;
  readonly readSession: () => StorySession | undefined;
  readonly readJob: (runId: string) => CommittedJob | undefined | null;
  readonly allowed: () => boolean;
}): Readonly<{ parentRunId: string; assertCurrent(): void }> | null {
  const { call, sessionId } = input;
  if (!sessionId || call.lane !== 'story_index' || call.sessionId !== sessionId || !call.runId
    || !Number.isSafeInteger(call.round) || Number(call.round) < 1) return null;
  const prefix = `story-index:${createHash('sha256').update(sessionId).digest('hex').slice(0, 16)}:${call.round}:`;
  if (!call.runId.startsWith(prefix) || !/^[1-9][0-9]*$/u.test(call.runId.slice(prefix.length))) return null;
  const childRunId = call.runId, requestedRound = call.round, requestedParent = call.parentRunId;
  const session = input.readSession();
  if (!session || !input.allowed() || session.getActiveTurnState().active) return null;
  let sessionFence: (() => void) | null;
  let marker: VerifiedMarker | null;
  try {
    sessionFence = session.captureStoryIndexProviderFence(call.runId, call.round!);
    marker = session.currentVerifiedTurnOutcome();
  } catch { return null; }
  if (!sessionFence || !marker || marker.sessionId !== sessionId || marker.round !== call.round
    || (call.parentRunId !== undefined && call.parentRunId !== marker.runId)) return null;
  const frozen = JSON.stringify(marker);
  const assertCurrent = () => {
    if (!input.allowed() || input.readSession() !== session || session.getActiveTurnState().active
      || call.runId !== childRunId || call.round !== requestedRound || call.sessionId !== sessionId
      || call.parentRunId !== requestedParent || call.lane !== 'story_index')
      throw new Error('deepseek-story-index-parent-stale');
    try {
      sessionFence!();
      const current = session.currentVerifiedTurnOutcome();
      if (!current || JSON.stringify(current) !== frozen) throw new Error();
      const job = input.readJob(current.runId);
      if (!job || job.status !== 'succeeded' || job.cancelRequestedAt !== undefined
        || job.runId !== current.runId || job.sessionId !== sessionId || job.round !== current.round
        || job.action !== current.action || job.result?.assistantMessageId !== current.assistantMessageId
        || job.result?.revision !== current.revision) throw new Error();
      sessionFence!();
      if (!input.allowed() || input.readSession() !== session || session.getActiveTurnState().active) throw new Error();
    } catch { throw new Error('deepseek-story-index-parent-stale'); }
  };
  try { assertCurrent(); } catch { return null; }
  return Object.freeze({ parentRunId: marker.runId, assertCurrent });
}

import type { PublicTurnJob } from '@jiuguan/mobile-contracts';
import type { TurnJobCommittedOutcome } from './turn-job-manager.ts';

/**
 * These values must be read by the host from the authoritative maintenance job,
 * turn-job store and Session outcome store. No Provider metadata grants authority.
 * This resolves identity only; it does not create or consume a budget reservation.
 */
export function requireNpcParentAttribution(input: Readonly<{
  job: Readonly<{ runId: string; sessionId: string; taskKind: string; trigger: string;
    parentRunId?: string; sourceRevision: string }>;
  parent: PublicTurnJob | null;
  outcome: TurnJobCommittedOutcome | null;
}>): Readonly<{ parentRunId: string; sessionId: string; round: number; assistantMessageId: number;
  parentRevision: string; sourceRevision: string }> {
  const fail = (): never => { throw new Error('npc-parent-attribution-unavailable'); };
  const { job, parent, outcome } = input;
  const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0
    && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
  if (!job || job.taskKind !== 'npc_state' || job.trigger !== 'post-turn'
    || !validId(job.runId) || !validId(job.sessionId) || !validId(job.parentRunId)
    || job.parentRunId === job.runId || !validId(job.sourceRevision)) return fail();
  if (!parent || parent.runId !== job.parentRunId || parent.sessionId !== job.sessionId
    || parent.status !== 'succeeded' || !parent.result || !outcome) return fail();
  if (outcome.runId !== parent.runId || outcome.sessionId !== parent.sessionId || outcome.action !== parent.action
    || !Number.isSafeInteger(outcome.round) || outcome.round < 1
    || (parent.round !== undefined && parent.round !== outcome.round)
    || !Number.isSafeInteger(outcome.assistantMessageId) || outcome.assistantMessageId < 1
    || parent.result.assistantMessageId !== outcome.assistantMessageId
    || !validId(outcome.revision) || parent.result.revision !== outcome.revision) return fail();
  return Object.freeze({ parentRunId: parent.runId, sessionId: parent.sessionId, round: outcome.round,
    assistantMessageId: outcome.assistantMessageId, parentRevision: outcome.revision, sourceRevision: job.sourceRevision });
}

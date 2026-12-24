import { createHash } from 'node:crypto';
import type { CharacterLearningSettings } from '@jiuguan/mobile-contracts/character-learning';
import type { CharacterLearningService } from './service.ts';

export interface CommittedTurnNotice {
  readonly sessionId: string;
  readonly runId: string;
  readonly partition: 'nsf' | 'nsfw';
  readonly historyEpoch: number;
  readonly round: number;
}
export interface CommittedTurnTriggerHost {
  /** Must check a durable successful outcome and its completion proof against all notice fields. */
  verifyCommitted(notice: CommittedTurnNotice): boolean;
  readSettings(sessionId: string, partition: 'nsf' | 'nsfw'): CharacterLearningSettings;
  /** Trusted local policy chooses whether the committed turn warrants a candidate. */
  instruction(notice: CommittedTurnNotice): string | null;
  /** Shares the session-deletion admission fence and checks feature authorization inside it. */
  withAdmission<T>(notice: CommittedTurnNotice, work: () => T): T;
  service: Pick<CharacterLearningService, 'submitWithRequest' | 'wake'>;
  onError?(error: unknown): void;
}

/**
 * Nonblocking, best-effort wakeup. The integration must replay committed
 * outcomes from a durable cursor after restart; this queue is not an outbox.
 * It only creates review candidates and has no publication capability.
 */
export function createCommittedTurnTrigger(host: CommittedTurnTriggerHost) {
  let closed = false;
  const pending = new Set<string>();
  const notify = (notice: CommittedTurnNotice): boolean => {
    if (closed || !notice || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(notice.sessionId)
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(notice.runId)
      || !['nsf','nsfw'].includes(notice.partition) || !Number.isSafeInteger(notice.historyEpoch) || notice.historyEpoch < 0
      || !Number.isSafeInteger(notice.round) || notice.round < 1) return false;
    const snapshot = Object.freeze({ sessionId:notice.sessionId, runId:notice.runId, partition:notice.partition,
      historyEpoch:notice.historyEpoch, round:notice.round });
    const key = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    if (pending.has(key)) return true;
    if (pending.size >= 256) return false;
    pending.add(key);
    setImmediate(() => {
      try {
        if (closed) return;
        host.withAdmission(snapshot, () => {
          if (!host.verifyCommitted(snapshot)) return;
          const settings = host.readSettings(snapshot.sessionId,snapshot.partition);
          if (!settings.enabled || !settings.autoLearnCommittedTurns || settings.publicationMode !== 'review-all'
            || settings.maxDailyCostMicrousd !== undefined || settings.maxInputTokensPerCall < 8000) return;
          const instruction = host.instruction(snapshot);
          if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 12000) return;
          if (!host.verifyCommitted(snapshot)) return;
          host.service.submitWithRequest({ sessionId:snapshot.sessionId, partition:snapshot.partition,
            requestKey:`committed:${key}`, settingsRevision:settings.revision, kind:'create-character' }, {
            instruction, sourceAssetIds:settings.sourceAssetIds, targetAssetId:settings.targetAssetId,
            providerProfileId:settings.providerProfileId, outputTokens:settings.maxOutputTokensPerCall,
            maxInputTokens:settings.maxInputTokensPerCall, dailyLimit:settings.maxDailyTokens,
          });
          host.service.wake();
        });
      } catch (error) { try { host.onError?.(error); } catch { /* diagnostic only */ } }
      finally { pending.delete(key); }
    });
    return true;
  };
  return { notify, close() { closed = true; }, get pendingCount() { return pending.size; } };
}

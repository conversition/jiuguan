import { decidePublicationRecovery, type CharacterPublicationJournal, type PublicationRecord, type ReceiptProbe } from './publish-store.ts';

export interface CharacterPublicationSyncHost {
  journal: CharacterPublicationJournal;
  visibilityReady(): boolean;
  authorize(record: PublicationRecord, sessionId: string): boolean;
  withIdle<T>(sessionId: string, work: (permit: object) => T):
    { acquired: true; value: T } | { acquired: false; reason: 'turn-active' | 'lock-busy' };
  readAsset(assetId: string): { revision: string; raw: string } | null;
  readReceipt(publishId: string, sessionId: string): ReceiptProbe;
  /** Must synchronously verify permit and commit source-bound session changes and receipt together. */
  commitTarget(permit: object, record: PublicationRecord, sessionId: string): void;
}
export type CharacterSyncOutcome = { status: 'applied' | 'deferred' | 'conflict' | 'reconciliation' | 'disabled' };

/** One idempotent target. The scheduler must persist and re-drive all pending targets. */
export function syncCharacterPublicationTarget(host: CharacterPublicationSyncHost, publishId: string, sessionId: string): CharacterSyncOutcome {
  const record = host.journal.get(publishId), target = host.journal.target(publishId, sessionId);
  if (!record || !target) return { status: 'conflict' };
  if (host.visibilityReady() !== true || host.authorize(record, sessionId) !== true) return { status: 'disabled' };
  const guarded = host.withIdle(sessionId, permit => {
    if (host.visibilityReady() !== true || host.authorize(record, sessionId) !== true) return { status: 'disabled' } as const;
    const physical = host.readAsset(record.assetId);
    if (!physical) return { status: 'reconciliation' } as const;
    const origin = decidePublicationRecovery(record, physical, host.readReceipt(publishId, record.sessionId));
    if (origin.status !== 'commit-journal') return { status: origin.status === 'conflict' ? 'conflict' : 'reconciliation' } as const;
    let receipt = host.readReceipt(publishId, sessionId);
    if (receipt.status === 'missing' && target.status === 'pending') {
      host.commitTarget(permit, record, sessionId);
      receipt = host.readReceipt(publishId, sessionId);
    }
    const verified = decidePublicationRecovery(record, physical, receipt);
    if (receipt.status !== 'verified' || verified.status !== 'commit-journal') return { status: 'reconciliation' } as const;
    host.journal.markTargetApplied(publishId, sessionId, { ...receipt, sessionId });
    return { status: 'applied' } as const;
  });
  return guarded.acquired ? guarded.value : { status: 'deferred' };
}

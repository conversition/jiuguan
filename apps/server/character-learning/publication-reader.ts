import { decidePublicationRecovery, type CharacterPublicationJournal, type ReceiptProbe } from './publish-store.ts';

export type VisibleWorldbook =
  | { status: 'found'; raw: string; revision: string; pendingPublishId?: string }
  | { status: 'missing' | 'conflict' | 'reconciliation' };

/**
 * Internal read-side adapter. The host must supply authoritative physical reads
 * and a Session-owner receipt verification; the journal alone is not proof.
 */
export function readPublishedWorldbook(input: {
  assetId: string;
  sessionId?: string;
  journal: CharacterPublicationJournal;
  readPhysical(assetId: string): { raw: string; revision: string } | null;
  probeReceipt(publishId: string, sessionId: string): ReceiptProbe;
}): VisibleWorldbook {
  const pending = input.journal.activeForAsset(input.assetId);
  const physical = input.readPhysical(input.assetId);
  if (!physical) return pending ? { status: 'reconciliation' } : { status: 'missing' };
  if (!pending) return { status: 'found', ...physical };
  const result = decidePublicationRecovery(pending, physical, input.probeReceipt(pending.publishId, pending.sessionId));
  if (result.status === 'conflict' || result.status === 'reconciliation') return { status: result.status };
  if (input.sessionId && input.journal.hasTargets(pending.publishId)) {
    const target = input.journal.target(pending.publishId, input.sessionId);
    if (!target) return { status: 'found', raw: pending.beforeRaw, revision: pending.beforeRevision, pendingPublishId: pending.publishId };
    const receipt = input.probeReceipt(pending.publishId, input.sessionId);
    if (receipt.status === 'invalid' || (target.status === 'applied' && receipt.status !== 'verified')) return { status: 'reconciliation' };
    if (receipt.status === 'verified') {
      const targetResult = decidePublicationRecovery(pending, physical, receipt);
      if (targetResult.status !== 'commit-journal' || (target.receiptDigest && target.receiptDigest !== receipt.receiptDigest))
        return { status: 'reconciliation' };
      return { status: 'found', raw: pending.afterRaw, revision: pending.afterRevision, pendingPublishId: pending.publishId };
    }
    return { status: 'found', raw: pending.beforeRaw, revision: pending.beforeRevision, pendingPublishId: pending.publishId };
  }
  return result.visible === 'before'
    ? { status: 'found', raw: pending.beforeRaw, revision: pending.beforeRevision, pendingPublishId: pending.publishId }
    : { status: 'found', raw: pending.afterRaw, revision: pending.afterRevision, pendingPublishId: pending.publishId };
}

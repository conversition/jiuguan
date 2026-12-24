import { decidePublicationRecovery, type CharacterPublicationJournal, type PreparedCharacterPublication,
  type ReceiptProbe } from './publish-store.ts';

/** The host owns authority checks, CAS, Session and the global read-side wiring. */
export interface CharacterPublicationHost {
  journal: CharacterPublicationJournal;
  /** True only after every asset consumer is wired to the version-aware reader. */
  visibilityReady(): boolean;
  authorize(input: PreparedCharacterPublication): boolean;
  withIdle<T>(sessionId: string, work: (permit: object) => T):
    { acquired: true; value: T } | { acquired: false; reason: 'turn-active' | 'lock-busy' };
  withAssetMutation<T>(work: () => T): T;
  readAsset(assetId: string): { revision: string; raw: string } | null;
  /** Atomic physical revision compare-and-swap. */
  writeAsset(assetId: string, expectedRevision: string, afterRaw: string, permit: object, sessionId: string): { revision: string };
  readReceipt(publishId: string, sessionId: string): ReceiptProbe;
  commitSession(permit: object, publication: PreparedCharacterPublication): void;
}
export type CharacterPublicationOutcome =
  | { status: 'committed'; publishId: string }
  | { status: 'deferred'; reason: 'turn-active' | 'lock-busy' }
  | { status: 'reconciliation' | 'conflict' | 'disabled' };

/**
 * Internal coordinator, deliberately not exposed as a route. All I/O is local
 * and synchronous under the idle fence. An interrupted write stays journaled.
 */
export function executeCharacterPublication(host: CharacterPublicationHost, publication: PreparedCharacterPublication): CharacterPublicationOutcome {
  if (host.visibilityReady() !== true || host.authorize(publication) !== true) return { status: 'disabled' };
  const idle = host.withIdle(publication.sessionId, permit => host.withAssetMutation((): CharacterPublicationOutcome => {
    if (host.visibilityReady() !== true || host.authorize(publication) !== true) return { status: 'disabled' };
    const record = host.journal.get(publication.publishId);
    const physical = host.readAsset(publication.assetId);
    if (!record || !physical || !host.journal.hasCompleteBundle(publication.publishId)
      || Object.entries(publication).some(([key,value]) => record[key as keyof PreparedCharacterPublication] !== value))
      return { status: 'reconciliation' };
    const decision = decidePublicationRecovery(record, physical, host.readReceipt(publication.publishId, publication.sessionId));
    if (decision.status === 'conflict' || decision.status === 'reconciliation') return { status: decision.status };
    if (decision.status === 'retry-write') {
      const updated = host.writeAsset(publication.assetId, publication.beforeRevision, publication.afterRaw, permit, publication.sessionId);
      if (updated.revision !== publication.afterRevision) return { status: 'reconciliation' };
      host.journal.markAssetWritten(publication.publishId);
    }
    if (decision.status !== 'commit-journal') {
      // Revocation after the file CAS must not authorize a first Session write.
      if (host.visibilityReady() !== true || host.authorize(publication) !== true) return { status: 'reconciliation' };
      host.commitSession(permit, publication);
    }
    const after = host.readAsset(publication.assetId);
    if (!after) return { status: 'reconciliation' };
    const verified = decidePublicationRecovery(host.journal.get(publication.publishId)!, after,
      host.readReceipt(publication.publishId, publication.sessionId));
    if (verified.status !== 'commit-journal') return { status: verified.status === 'conflict' ? 'conflict' : 'reconciliation' };
    host.journal.recordCommit(publication.publishId, verified.receiptDigest);
    return { status: 'committed', publishId: publication.publishId };
  }));
  return idle.acquired ? idle.value : { status: 'deferred', reason: idle.reason };
}

import { createHash } from 'node:crypto';
import type { CharacterLearningStore, LearningJob } from './store.ts';
import { prepareCharacterPublication } from './publication-prepare.ts';
import { decidePublicationRecovery, type PublicationRecord, type ReceiptProbe } from './publish-store.ts';
import { validateCharacterLearningCandidateForJob } from './candidate-validator.ts';
import type { CharacterLearningSource } from './snapshot-host.ts';

type Target = { sessionId: string; historyEpoch: number; sourceRevision: string };
type Request = { sessionId: string; jobId: string; artifactId: string };
type Snapshot = { sessionId: string; revision: string; instruction:string; sources: CharacterLearningSource[];
  evidence: Array<{ ref: string; text: string }> };
const hash = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const identity = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

/** Implementations are server-owned. All callbacks invoked under a fence must be synchronous. */
export interface CharacterPublicationOrchestratorHost {
  store: CharacterLearningStore;
  /** Must only become true after every consumer and recovery path is wired. */
  visibilityReady(): boolean;
  /** Commit the monotonic publication-required mode before any publication journal write. */
  ensurePublicationMode(): boolean;
  authorize(job: LearningJob, action: 'publish' | 'recover'): boolean;
  /** Must reject writing an asset when the same candidate was already adopted into the owner session. */
  candidateAlreadyAdopted?(job:LearningJob,candidateDigest:string):boolean;
  /** Verify persisted source scope, current mode/settings, accepted messages and asset revisions. */
  snapshotCurrent(job: LearningJob, snapshot: Snapshot, pending: PublicationRecord | null): boolean;
  resolveBook(assetId: string): string | null;
  /** Must scan all open and closed sessions; incomplete scans fail closed. */
  discoverTargets(assetId: string, bookFile: string): readonly Target[];
  withIdle<T>(sessionIds: readonly string[], callback: (permits: ReadonlyMap<string, object>) => T):
    { acquired: true; value: T } | { acquired: false; reason: 'turn-active' | 'lock-busy' };
  withAssetMutation<T>(callback: () => T): T;
  readAsset(assetId: string): { revision: string; raw: string } | null;
  nextEntryUid(assetId: string, beforeRaw: string): number;
  afterRevision(assetId: string, raw: string): string;
  writeAsset(assetId: string, expectedRevision: string, raw: string, permit: object, sessionId: string): { revision: string };
  readReceipt(publishId: string, sessionId: string): ReceiptProbe;
  commitOrigin(permit: object, record: PublicationRecord): void;
}
export type CharacterPublicationApiOutcome =
  | { status: 'committed'; publishId: string; pendingTargets: number }
  | { status: 'deferred'; reason: 'turn-active' | 'lock-busy' }
  | { status: 'disabled' | 'conflict' | 'reconciliation' };

/** Stable per-owner candidate identity; client-provided IDs never directly authorize a write. */
export function characterPublicationId(input: Request): string {
  if (![input.sessionId, input.jobId, input.artifactId].every(x => identity.test(x))) throw new Error('character-publication-request-invalid');
  return `clp_${createHash('sha256').update(JSON.stringify([input.sessionId,input.jobId,input.artifactId])).digest('hex').slice(0,48)}`;
}

/**
 * Owner-scoped publish/recovery entry. No model calls, network I/O or awaits occur
 * in the fenced ring. Production hosts must provide the complete read-side and
 * durable lifecycle fences before enabling this coordinator.
 */
export function publishApprovedCharacter(host: CharacterPublicationOrchestratorHost, request: Request): CharacterPublicationApiOutcome {
  const publishId = characterPublicationId(request), journal = host.store.publicationJournal();
  if (!host.visibilityReady()) return { status: 'disabled' };
  const job = host.store.get(request.jobId, request.sessionId);
  const saved = host.store.readRequest(request.sessionId, request.jobId);
  const candidateJson = host.store.readJobResponse(request.sessionId, request.jobId, request.artifactId);
  const validation = host.store.readValidation(request.sessionId, request.jobId, request.artifactId);
  const snapshot = host.store.readSnapshot(request.sessionId, request.jobId) as Snapshot | null;
  if (!job || !saved || !candidateJson || validation?.status !== 'valid' || !snapshot
    || !['needs-review','ready-to-publish'].includes(job.status) || snapshot.sessionId !== job.sessionId
    || typeof snapshot.instruction !== 'string' || snapshot.instruction !== saved.instruction
    || !Array.isArray(snapshot.sources) || !Array.isArray(snapshot.evidence)
    || snapshot.evidence.some(e => !e || typeof e.ref !== 'string' || typeof e.text !== 'string')
    || snapshot.sources.some(s => !s || typeof s.ref !== 'string' || typeof s.kind !== 'string' || typeof s.text !== 'string')
    || hash(JSON.stringify(snapshot.sources)) !== snapshot.revision
    || JSON.stringify(snapshot.sources.filter(s => s.kind !== 'asset-watermark').map(({ ref,text }) => ({ ref,text })))
      !== JSON.stringify(snapshot.evidence)) return { status: 'conflict' };
  const allowedRefs = snapshot.evidence.map(e => e.ref);
  const allowedCharacterIds = snapshot.sources.flatMap(s => s.kind === 'character' && s.characterId ? [s.characterId] : []);
  if (validateCharacterLearningCandidateForJob({ text:candidateJson,kind:job.kind,instruction:snapshot.instruction,
    sources:snapshot.sources,allowedRefs,allowedCharacterIds }).status !== 'valid') return { status: 'conflict' };
  const snapshotDigest = hash(JSON.stringify(snapshot)), candidateDigest = hash(candidateJson);
  let record = journal.get(publishId);
  if (record) {
    const payload = journal.readPayload(publishId, request.sessionId);
    if (record.sessionId !== request.sessionId || record.assetId !== saved.targetAssetId || record.candidateDigest !== candidateDigest
      || !payload || payload.jobId !== request.jobId || payload.candidateJson !== candidateJson || payload.snapshotDigest !== snapshotDigest)
      return { status: 'conflict' };
  }
  if (!host.authorize(job, record ? 'recover' : 'publish')) return { status: 'disabled' };
  const file = host.resolveBook(saved.targetAssetId);
  if (!file || (record && journal.readPayload(publishId, request.sessionId)?.bookFile !== file)) return { status: 'conflict' };
  const targets = host.discoverTargets(saved.targetAssetId,file);
  const ids = targets.map(t => t.sessionId).sort();
  if (!ids.includes(request.sessionId) || ids.length > 16 || new Set(ids).size !== ids.length) return { status: 'reconciliation' };
  if (record && JSON.stringify(journal.targetSessions(publishId)) !== JSON.stringify(ids)) return { status: 'reconciliation' };
  if (!host.ensurePublicationMode()) return { status: 'disabled' };
  const result = host.withIdle(ids, permits => host.withAssetMutation((): CharacterPublicationApiOutcome => {
    if (!host.visibilityReady() || !host.authorize(job, record ? 'recover' : 'publish')) return { status: 'disabled' };
    const rescanned = host.discoverTargets(saved.targetAssetId,file);
    if (JSON.stringify(rescanned.map(t => t.sessionId).sort()) !== JSON.stringify(ids)) return { status: 'reconciliation' };
    const physical = host.readAsset(saved.targetAssetId);
    if (!physical) return { status: 'reconciliation' };
    const originAlreadyCommitted = !!record && decidePublicationRecovery(record,physical,
      host.readReceipt(publishId,request.sessionId)).status === 'commit-journal';
    if (record && record.stage !== 'committed' && rescanned.some(target => {
      // Once the atomic source receipt proves a commit, its own registry and
      // lore projection necessarily changed; verify the receipt, not its old head.
      if (target.sessionId === request.sessionId && originAlreadyCommitted) return false;
      const binding = journal.targetBinding(publishId,target.sessionId);
      return !binding || binding.historyEpoch !== target.historyEpoch || binding.sourceRevision !== target.sourceRevision;
    })) return { status: 'reconciliation' };
    const permit = permits.get(request.sessionId);
    if (!permit) return { status: 'reconciliation' };
    if (!record) {
      if (host.candidateAlreadyAdopted?.(job,candidateDigest)) return {status:'conflict'};
      if (!host.snapshotCurrent(job,snapshot,null)) return { status: 'conflict' };
      record = prepareCharacterPublication({ journal, publishId, sessionId: request.sessionId, jobId: request.jobId,
        assetId: saved.targetAssetId, bookFile: file, snapshotDigest, candidateJson, allowedRefs, allowedCharacterIds,
        entryUid: host.nextEntryUid(saved.targetAssetId,physical.raw), beforeRaw: physical.raw, beforeRevision: physical.revision,
        targets: rescanned, afterRevision: raw => host.afterRevision(saved.targetAssetId,raw), authorize: () => host.authorize(job,'publish') });
    }
    const decision = decidePublicationRecovery(record,physical,host.readReceipt(publishId,request.sessionId));
    if (decision.status === 'conflict' || decision.status === 'reconciliation') return { status: decision.status };
    if (decision.status !== 'commit-journal') {
      if (!host.authorize(job,'recover') || !host.snapshotCurrent(job,snapshot,record)) return { status: 'reconciliation' };
      if (decision.status === 'retry-write') {
        const written = host.writeAsset(record.assetId,record.beforeRevision,record.afterRaw,permit,request.sessionId);
        if (written.revision !== record.afterRevision) return { status: 'reconciliation' };
        journal.markAssetWritten(publishId);
      }
      if (!host.authorize(job,'recover') || !host.snapshotCurrent(job,snapshot,record)) return { status: 'reconciliation' };
      host.commitOrigin(permit,record);
    }
    const after = host.readAsset(record.assetId), receipt = host.readReceipt(publishId,request.sessionId);
    if (!after) return { status: 'reconciliation' };
    const verified = decidePublicationRecovery(journal.get(publishId)!,after,receipt);
    if (verified.status !== 'commit-journal' || receipt.status !== 'verified') return { status: 'reconciliation' };
    journal.recordCommit(publishId,verified.receiptDigest);
    journal.markTargetApplied(publishId,request.sessionId,{ ...receipt, sessionId: request.sessionId });
    const pendingTargets = journal.targetSessions(publishId).filter(id => journal.target(publishId,id)?.status === 'pending').length;
    return { status: 'committed', publishId, pendingTargets };
  }));
  return result.acquired ? result.value : { status: 'deferred', reason: result.reason };
}

/** Re-drive only frozen owner-bound intents; ambiguous or missing artifacts are never regenerated. */
export function recoverCharacterPublication(host: CharacterPublicationOrchestratorHost, record: PublicationRecord): {
  publishId: string; outcome: CharacterPublicationApiOutcome;
} {
  try {
    const payload = host.store.publicationJournal().readPayload(record.publishId,record.sessionId);
    if (!payload) return { publishId:record.publishId, outcome:{ status:'reconciliation' as const } };
    const ids = host.store.listResponseRefs(record.sessionId,payload.jobId).filter(artifactId =>
      characterPublicationId({ sessionId:record.sessionId,jobId:payload.jobId,artifactId }) === record.publishId);
    if (ids.length !== 1) return { publishId:record.publishId, outcome:{ status:'reconciliation' as const } };
    return { publishId:record.publishId, outcome:publishApprovedCharacter(host,
      { sessionId:record.sessionId,jobId:payload.jobId,artifactId:ids[0]! }) };
  } catch { return { publishId:record.publishId, outcome:{ status:'reconciliation' } }; }
}
export function recoverCharacterPublications(host: CharacterPublicationOrchestratorHost, limit = 64): Array<{
  publishId: string; outcome: CharacterPublicationApiOutcome;
}> {
  return host.store.publicationJournal().unfinished(limit).map(record => recoverCharacterPublication(host,record));
}

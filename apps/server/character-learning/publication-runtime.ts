import { createHash } from 'node:crypto';
import { parseWorldBook, entryToLorebookRow } from '../../../packages/core/public/worldbook-reading.ts';
import { nextWorldbookAuthoringUid } from '../../../packages/core/public/worldbook-authoring.ts';
import type { ChatSession } from '../../../packages/session/public/session.ts';
import type { TurnJobManager } from '../turn-job-manager.ts';
import { CharacterLearningStore, type LearningJob } from './store.ts';
import { createWorldbookAssetAdapter } from './worldbook-asset-adapter.ts';
import { scanWorldbookSessionTargets } from './session-targets.ts';
import { createCharacterLearningSessionSources } from './session-sources.ts';
import { buildCharacterTargetCandidate } from './target-candidate.ts';
import { validateCharacterLearningCandidateForJob } from './candidate-validator.ts';
import { publishApprovedCharacter, recoverCharacterPublication, type CharacterPublicationOrchestratorHost } from './publication-orchestrator.ts';
import { syncCharacterPublicationTarget } from './session-sync.ts';
import type { PublicationRecord } from './publish-store.ts';

const sha = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

/** Server-owned concrete Session/asset adapter. No instance grants its own readiness. */
export function createCharacterPublicationRuntime(input: {
  dataDir: string; instanceId: string; store: CharacterLearningStore; manager: TurnJobManager;
  visibleWorldbook(file: string, sessionId: string): { raw: string; revision: string } | null;
  resolveBook(assetId: string): string | null;
  getSession(sessionId: string): ChatSession | undefined;
  loadSession(sessionId: string): Promise<ChatSession | undefined>;
  allowedSession(sessionId: string): boolean;
  authorized(job: LearningJob, action: 'publish' | 'recover'): boolean;
  /** Must include process-version, every consumer, snapshot and recovery readiness. */
  ready(): boolean;
  initializeMode(): void;
  withAssetMutation<T>(work: () => T): T;
}) {
  const journal = input.store.publicationJournal();
  const asset = createWorldbookAssetAdapter(input.resolveBook);
  const binding = (session: ChatSession) => ({ historyEpoch: session.getHistoryEpoch(),
    sourceRevision: sha({ worldbook: session.getWorldbookSourceManifest(true), registry: session.getCharacterRegistry() }) });
  const scan = (file: string): string[] => {
    const result = scanWorldbookSessionTargets({ dataDir:input.dataDir, worldbookFile:file, allowed:input.allowedSession });
    if (result.status !== 'ready') throw new Error(`character-publication-target-scan-${result.reason}`);
    if (result.sessionIds.length > 16) throw new Error('character-publication-target-limit');
    return result.sessionIds;
  };
  const sources = createCharacterLearningSessionSources({ session: id => input.getSession(id) ?? null,
    readWorldbook: (assetId,id) => { const file=input.resolveBook(assetId); return file ? input.visibleWorldbook(file,id) : null; },
    allowed: (job,ids) => { const request=input.store.readRequest(job.sessionId,job.jobId);
      return input.authorized(job,'recover') && !!request && ids.length === request.sourceAssetIds.length
        && ids.every(id => request.sourceAssetIds.includes(id)); } });
  const receipt = (publishId: string, sessionId: string) => {
    try {
      const session=input.getSession(sessionId); if (!session) return {status:'invalid' as const};
      const r=session.readCharacterPublication(publishId);
      return r ? {status:'verified' as const,publishId:r.publishId,candidateDigest:r.candidateDigest,
        assetRevision:r.assetRevision,receiptDigest:r.receiptDigest} : {status:'missing' as const};
    } catch { return {status:'invalid' as const}; }
  };
  function commit(permit: object, record: PublicationRecord, targetId: string): void {
    const payload=journal.readPayload(record.publishId,record.sessionId), target=input.getSession(targetId);
    const expected=journal.targetBinding(record.publishId,targetId);
    if (!payload || !target || !expected || !input.allowedSession(targetId)) throw new Error('character-publication-target-unavailable');
    const job=input.store.get(payload.jobId,record.sessionId), request=input.store.readRequest(record.sessionId,payload.jobId);
    const snapshot=input.store.readSnapshot(record.sessionId,payload.jobId) as {sessionId?:string;revision?:string;instruction?:string;
      evidence?: Array<{ref:string;text:string}>; sources?: Array<{kind:string;ref:string;text:string;characterId?:string}>} | null;
    const candidateDigest=`sha256:${createHash('sha256').update(payload.candidateJson,'utf8').digest('hex')}`;
    if (!job || !request || !snapshot || snapshot.sessionId!==record.sessionId || snapshot.instruction!==request.instruction
      || !Array.isArray(snapshot.evidence) || !Array.isArray(snapshot.sources) || sha(snapshot)!==payload.snapshotDigest
      || sha(snapshot.sources)!==snapshot.revision || candidateDigest!==record.candidateDigest
      || snapshot.sources.some(s=>!s || typeof s.kind!=='string' || typeof s.ref!=='string' || typeof s.text!=='string')
      || snapshot.evidence.some(e=>!e || typeof e.ref!=='string' || typeof e.text!=='string')
      || JSON.stringify(snapshot.sources.filter(s=>s.kind!=='asset-watermark').map(({ref,text})=>({ref,text})))!==JSON.stringify(snapshot.evidence))
      throw new Error('character-publication-snapshot-unavailable');
    const validated=validateCharacterLearningCandidateForJob({text:payload.candidateJson,kind:job.kind,instruction:snapshot.instruction!,
      sources:snapshot.sources,allowedRefs:snapshot.evidence.map(x=>x.ref),
      allowedCharacterIds:snapshot.sources.flatMap(x=>x.kind==='character' && x.characterId ? [x.characterId] : [])});
    if (validated.status !== 'valid') throw new Error('character-publication-candidate-invalid');
    const projected=buildCharacterTargetCandidate({ candidate:validated.candidate, expected, current:binding(target), registry:target.getCharacterRegistry() });
    if (projected.status !== 'ready') throw new Error(`character-publication-target-${projected.reason}`);
    const matches=parseWorldBook(record.afterRaw).entries.filter(e => String(e.uid) === payload.entryUid);
    if (matches.length !== 1) throw new Error('character-publication-entry-invalid');
    const lore={...entryToLorebookRow(matches[0]!),book:payload.bookFile};
    target.commitCharacterPublication(permit,{publishId:record.publishId,assetId:record.assetId,assetRevision:record.afterRevision,
      candidateDigest:record.candidateDigest,lore,candidate:projected.candidate,
      context:{operationId:`publish:${record.publishId}`,instanceId:input.instanceId,historyEpoch:expected.historyEpoch,
        round:Math.max(1,Number(target.getMeta()?.plot_round ?? 0)+1)} });
  }
  const host: CharacterPublicationOrchestratorHost = {
    store:input.store,visibilityReady:input.ready,
    ensurePublicationMode:() => { if (!input.ready()) return false; input.initializeMode(); input.manager.requireCharacterPublicationMode(); return true; },
    authorize:input.authorized, candidateAlreadyAdopted:(job,digest)=>{
      const session=input.getSession(job.sessionId); if(!session)throw Error('character-publication-target-unavailable');
      return !!session.readCharacterWorldbookAdoption(digest);
    }, snapshotCurrent:(job,snapshot) => sources.isCurrent(job,snapshot.sources),
    resolveBook:input.resolveBook,
    discoverTargets:(_id,file) => scan(file).map(id => { const s=input.getSession(id); if (!s) throw new Error('character-publication-target-not-loaded');
      return {sessionId:id,...binding(s)}; }),
    withIdle:(ids,work) => input.manager.tryWithSessionsIdleMutation(ids,work),withAssetMutation:input.withAssetMutation,
    readAsset:asset.read, nextEntryUid:(_id,raw) => nextWorldbookAuthoringUid(raw),
    afterRevision:asset.afterRevision,writeAsset:asset.write,readReceipt:receipt,
    commitOrigin:(permit,record) => commit(permit,record,record.sessionId),
  };
  async function preload(file: string): Promise<void> {
    for (const id of scan(file)) if (!input.getSession(id) && !await input.loadSession(id)) throw new Error('character-publication-target-unavailable');
  }
  return {
    host,
    async publish(request: {sessionId:string;jobId:string;artifactId:string}) {
      if (!input.ready()) return {status:'disabled' as const};
      const saved=input.store.readRequest(request.sessionId,request.jobId), file=saved && input.resolveBook(saved.targetAssetId);
      if (!file) return {status:'conflict' as const};
      await preload(file);
      return publishApprovedCharacter(host,request);
    },
    async recover() {
      if (!input.ready()) return [];
      const results=[];
      for (const record of journal.unfinished()) {
        try { const payload=journal.readPayload(record.publishId,record.sessionId); if (!payload) throw new Error('payload-missing');
          await preload(payload.bookFile); results.push(recoverCharacterPublication(host,record));
        } catch { results.push({publishId:record.publishId,outcome:{status:'reconciliation' as const}}); }
      }
      return results;
    },
    async sync(publishId: string,sessionId: string) {
      if (!input.ready()) return {status:'disabled' as const};
      const record=journal.get(publishId); if (!record) return {status:'conflict' as const};
      if (!input.getSession(record.sessionId) && !await input.loadSession(record.sessionId)) return {status:'reconciliation' as const};
      if (!input.getSession(sessionId) && !await input.loadSession(sessionId)) return {status:'reconciliation' as const};
      return syncCharacterPublicationTarget({journal,visibilityReady:input.ready,
        authorize:(r,id) => input.allowedSession(id) && !!input.getSession(id) && input.allowedSession(r.sessionId),
        withIdle:(id,work) => input.manager.tryWithSessionIdleMutation(id,work),readAsset:asset.read,readReceipt:receipt,
        commitTarget:(permit,r,id) => commit(permit,r,id)},publishId,sessionId);
    },
  };
}

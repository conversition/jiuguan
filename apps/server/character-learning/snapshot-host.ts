import { createHash } from 'node:crypto';
import { estimateTokens } from '../../../packages/prompt/public/assembly.ts';
import { characterLearningPrompt, type CharacterLearningModelSnapshot } from './model-client.ts';
import { CharacterLearningStore, type LearningClaim, type LearningJob } from './store.ts';

export interface CharacterLearningSource {
  readonly ref: string;
  readonly text: string;
  readonly revision: string;
  readonly kind: 'lore' | 'asset-watermark' | 'accepted-message' | 'character';
  readonly assetId?: string;
  readonly round?: number;
  readonly characterId?: string;
}
export interface CharacterLearningSourceHost {
  /** Must resolve from the session owner, only accepted messages and selected worldbooks. */
  read(job: LearningJob, sourceAssetIds: readonly string[], instruction: string, maxInputTokens: number): Promise<{
    sources: readonly CharacterLearningSource[];
    coverage: { eligible: number; selected: number; omittedLong: number; omittedBudget: number };
  }>;
  /** Verify selected evidence and user-granted scope immediately before physical dispatch. */
  isCurrent(job: LearningJob, sources: readonly CharacterLearningSource[]): boolean;
}
type Frozen = CharacterLearningModelSnapshot & { readonly sources: readonly CharacterLearningSource[];
  readonly coverage: { eligible: number; selected: number; omittedLong: number; omittedBudget: number } };
const digest = (value: unknown) => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Host is responsible for returning only session-owned, already-authorized sources. */
export function createCharacterLearningSnapshotHost(store: CharacterLearningStore, host: CharacterLearningSourceHost) {
  const active = new Map<string,Frozen>();
  return {
    async loadSnapshot(job: LearningJob, claim: LearningClaim): Promise<CharacterLearningModelSnapshot> {
      if (job.jobId !== claim.jobId || job.sessionId !== claim.sessionId) throw new Error('character-learning-snapshot-owner-invalid');
      const request = store.readRequest(job.sessionId,job.jobId);
      if (!request) throw new Error('character-learning-request-missing');
      let frozen = store.readSnapshot(job.sessionId,job.jobId) as Frozen | null;
      if (!frozen) {
        const maxInputTokens = request.maxInputTokens ?? 8000;
        const reserve = estimateTokens(characterLearningPrompt(job.kind)) + 512;
        const batch = await host.read(job,request.sourceAssetIds,request.instruction, Math.max(0,Math.min(maxInputTokens,request.dailyLimit-request.outputTokens)-reserve));
        const { sources, coverage } = batch;
        const refs = new Set<string>();
        if (!Array.isArray(sources) || sources.length > 64 || sources.some(s => !s || !s.ref || !s.revision
          || typeof s.text !== 'string' || s.text.length > 16000 || refs.has(s.ref) || !refs.add(s.ref)
          || (['lore','asset-watermark'].includes(s.kind) && (!s.assetId || !request.sourceAssetIds.includes(s.assetId)))
          || (s.kind === 'character' && !s.characterId)
          || !['lore','asset-watermark','accepted-message','character'].includes(s.kind))) throw new Error('character-learning-source-invalid');
        const evidence = sources.filter(s => s.kind !== 'asset-watermark').map(({ ref,text }) => ({ ref,text }));
        const inputTokens = Math.ceil(estimateTokens(JSON.stringify({ instruction: request.instruction,evidence })) + reserve);
        frozen = { sessionId: job.sessionId, revision: digest(sources), instruction: request.instruction, evidence,
          inputTokens, outputTokens: request.outputTokens, dailyLimit: request.dailyLimit, sources, coverage };
        if (inputTokens > maxInputTokens || inputTokens + request.outputTokens > request.dailyLimit) throw new Error('character-learning-budget-exhausted');
        if (!host.isCurrent(job,sources)) throw new Error('character-learning-snapshot-stale');
        store.saveSnapshot(claim,frozen,Date.now(),true);
      }
      if (frozen.sessionId !== job.sessionId || digest(frozen.sources) !== frozen.revision || !host.isCurrent(job,frozen.sources))
        throw new Error('character-learning-snapshot-stale');
      active.set(job.jobId,frozen);
      return frozen;
    },
    isCurrent(job: LearningJob, revision: string): boolean {
      const value = active.get(job.jobId);
      return !!value && value.sessionId === job.sessionId && value.revision === revision && host.isCurrent(job,value.sources);
    },
    release(jobId: string): void { active.delete(jobId); },
  };
}

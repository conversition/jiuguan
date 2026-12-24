import type { ChatCompletionClient } from '../../../packages/proxy/public/client.ts';
import { CharacterLearningService } from './service.ts';
import { createCharacterLearningModelClient } from './model-client.ts';
import { createCharacterLearningSnapshotHost, type CharacterLearningSourceHost } from './snapshot-host.ts';
import { validateCharacterLearningCandidateForJob } from './candidate-validator.ts';
import { CharacterLearningStore, type LearningJob } from './store.ts';

/** Preview-only composition; host must provide a registry client wrapped by global arbitration/usage. */
export function createCharacterLearningPreviewRuntime(input: {
  store: CharacterLearningStore;
  client: ChatCompletionClient;
  model: string;
  sourceHost: CharacterLearningSourceHost;
  allowedSession(sessionId: string): boolean;
  bindingCurrent(job: LearningJob): boolean;
}): CharacterLearningService {
  const snapshotHost = createCharacterLearningSnapshotHost(input.store,input.sourceHost);
  const model = createCharacterLearningModelClient({ client: input.client, model: input.model,
    maxInputTokens: job => input.store.readRequest(job.sessionId,job.jobId)?.maxInputTokens ?? 8000,
    loadSnapshot: (job,claim) => {
      if (!input.bindingCurrent(job)) throw new Error('character-learning-binding-stale');
      return snapshotHost.loadSnapshot(job,claim);
    },
    isCurrent: (job,revision) => input.bindingCurrent(job) && snapshotHost.isCurrent(job,revision),
    release: jobId => snapshotHost.release(jobId),
  });
  return new CharacterLearningService(input.store,model,{
    async validate({ job,claim,artifactId,text }) {
      const snapshot = input.store.readSnapshot(job.sessionId,job.jobId) as { instruction?:string; evidence?: Array<{ ref: string }>; sources?: Array<{ kind: string; ref?:string; text?:string; characterId?: string }> } | null;
      if (!snapshot || !Array.isArray(snapshot.evidence)) throw new Error('character-learning-snapshot-missing');
      const validated = validateCharacterLearningCandidateForJob({ text,kind:job.kind,instruction:snapshot.instruction,sources:snapshot.sources,
        allowedRefs: snapshot.evidence.map(x => x.ref),
        allowedCharacterIds: (snapshot.sources ?? []).flatMap(x => x.kind === 'character' && x.characterId ? [x.characterId] : []) });
      input.store.recordValidation(claim,artifactId,validated.status === 'valid' ? { status: 'valid' }
        : { status: 'invalid', reason: validated.reason });
      // Both valid and invalid complete outputs remain review-only until safe publication exists.
      return 'needs-review';
    },
  },input.allowedSession,true);
}

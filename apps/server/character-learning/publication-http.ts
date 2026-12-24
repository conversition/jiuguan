import { createHash } from 'node:crypto';
import type { CharacterLearningStore } from './store.ts';
import type { CharacterPublicationApiOutcome, CharacterPublicationOrchestratorHost } from './publication-orchestrator.ts';

/** HTTP layer must enforce local-admin, CSRF and deletion admission before calling this port. */
export async function submitCharacterPublication(input: {
  host: CharacterPublicationOrchestratorHost; sessionId: string; jobId: string; candidateId: string; body: unknown;
  publish(request: {sessionId:string;jobId:string;artifactId:string}): Promise<CharacterPublicationApiOutcome>;
}): Promise<{ status: number; body: CharacterPublicationApiOutcome | { status: 'invalid' | 'stale' } }> {
  const { host,sessionId,jobId,candidateId,body } = input;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status:400,body:{status:'invalid'} };
  const fields = body as Record<string,unknown>;
  if (Object.keys(fields).sort().join(',') !== 'candidateDigest,expectedJobRevision'
    || !Number.isSafeInteger(fields.expectedJobRevision) || Number(fields.expectedJobRevision) < 1
    || typeof fields.candidateDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(fields.candidateDigest)
    || !/^clc_[a-f0-9]{32}$/u.test(candidateId)) return {status:400,body:{status:'invalid'}};
  if (!host.visibilityReady()) return {status:503,body:{status:'disabled'}};
  const store: CharacterLearningStore = host.store, job = store.get(jobId,sessionId);
  const artifactId = `clar_${candidateId.slice(4)}`, raw = store.readJobResponse(sessionId,jobId,artifactId);
  if (!job || job.revision !== fields.expectedJobRevision || raw === null
    || `sha256:${createHash('sha256').update(raw).digest('hex')}` !== fields.candidateDigest)
    return {status:409,body:{status:'stale'}};
  const outcome = await input.publish({sessionId,jobId,artifactId});
  return { status: outcome.status === 'committed' ? 200 : outcome.status === 'disabled' ? 503 : 409, body:outcome };
}

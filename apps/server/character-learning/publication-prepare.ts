import { createHash } from 'node:crypto';
import { applyWorldbookAuthoring } from '../../../packages/core/public/worldbook-authoring.ts';
import { validateCharacterLearningCandidate } from './candidate-validator.ts';
import type { CharacterPublicationJournal, PublicationRecord } from './publish-store.ts';

/** Host resolves the exact persisted artifact/snapshot and authorizes its configured source scope. */
export function prepareCharacterPublication(input: {
  journal: CharacterPublicationJournal; publishId: string; sessionId: string; jobId: string; assetId: string; bookFile: string;
  snapshotDigest: string; candidateJson: string; allowedRefs: readonly string[]; allowedCharacterIds: readonly string[];
  entryUid: number; beforeRaw: string; beforeRevision: string;
  targets: readonly { sessionId: string; historyEpoch: number; sourceRevision: string }[];
  afterRevision(raw: string): string;
  authorize(): boolean;
}): PublicationRecord {
  if (input.authorize() !== true) throw new Error('character-publication-authorization-denied');
  const result = validateCharacterLearningCandidate({ text: input.candidateJson, allowedRefs: input.allowedRefs,
    allowedCharacterIds: input.allowedCharacterIds });
  if (result.status !== 'valid') throw new Error(`character-publication-candidate-${result.reason}`);
  const transformed = applyWorldbookAuthoring(input.beforeRaw, { uid: input.entryUid, title: result.candidate.lore.title,
    keywords: result.candidate.lore.keywords, content: result.candidate.lore.content, originPublishId: input.publishId }, 'create');
  const candidateDigest = `sha256:${createHash('sha256').update(input.candidateJson, 'utf8').digest('hex')}`;
  return input.journal.prepareBundle({ publication: { publishId: input.publishId, sessionId: input.sessionId, assetId: input.assetId,
    candidateDigest, beforeRevision: input.beforeRevision, afterRevision: input.afterRevision(transformed.raw),
    beforeRaw: input.beforeRaw, afterRaw: transformed.raw }, jobId: input.jobId, snapshotDigest: input.snapshotDigest,
    candidateJson: input.candidateJson, entryUid: String(input.entryUid), bookFile: input.bookFile, targets: input.targets });
}

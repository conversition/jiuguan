import { isPlausibleNpcIdentityName } from '../../../packages/memory/public/character-identity.ts';
import type { CharacterLearningCandidate } from './candidate-validator.ts';

export type TargetCandidateResult =
  | { status: 'ready'; candidate: { newEntity: true; name: string; aliases: string[]; changes: { field: 'name'; value: string }[] } }
  | { status: 'needs-review'; reason: 'stale-target' | 'ambiguous-name' | 'not-in-worldbook' | 'invalid-name' };

/**
 * Construct a new target identity using only the explicitly published worldbook
 * projection. Source-session profile, relationships, secrets and plans are not copied.
 * Model output is expected to have passed the owner's candidate validator first.
 */
export function buildCharacterTargetCandidate(input: {
  candidate: CharacterLearningCandidate;
  expected: { historyEpoch: number; sourceRevision: string };
  current: { historyEpoch: number; sourceRevision: string };
  registry: readonly { characterId: string; name: string; aliases: readonly string[] }[];
}): TargetCandidateResult {
  if (!Number.isSafeInteger(input.expected.historyEpoch) || input.expected.historyEpoch < 0
    || !/^sha256:[a-f0-9]{64}$/u.test(input.expected.sourceRevision)
    || input.expected.historyEpoch !== input.current.historyEpoch || input.expected.sourceRevision !== input.current.sourceRevision)
    return { status: 'needs-review', reason: 'stale-target' };
  const name = input.candidate.name.trim();
  if (!isPlausibleNpcIdentityName(name)) return { status: 'needs-review', reason: 'invalid-name' };
  const norm = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('und');
  const published = [input.candidate.lore.title, input.candidate.lore.content, ...input.candidate.lore.keywords].map(norm);
  const normalizedName = norm(name);
  if (!published.some(value => value.includes(normalizedName))) return { status: 'needs-review', reason: 'not-in-worldbook' };
  const keywordSet = new Set(input.candidate.lore.keywords.map(norm));
  const aliases = input.candidate.aliases.filter(alias => isPlausibleNpcIdentityName(alias) && keywordSet.has(norm(alias)));
  const identityKeys = new Set([normalizedName, ...aliases.map(norm)]);
  if (input.registry.some(existing => [existing.name, ...existing.aliases].some(value => identityKeys.has(norm(value)))))
    return { status: 'needs-review', reason: 'ambiguous-name' };
  return { status: 'ready', candidate: { newEntity: true, name, aliases: [...new Set(aliases)], changes: [{ field: 'name', value: name }] } };
}

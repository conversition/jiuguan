import type { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import { CharacterStore, type AdmitContext, type AdmitResult, type CharacterCandidate } from './character.ts';
import { StateStore } from './state-store.ts';

/**
 * Atomic building block only. The Session owner must first authorize the candidate,
 * source versions and publication permit; this function does not grant authority.
 * Callers can write same-connection bindings/receipts in afterAdmit. Both the
 * identity and these writes roll back if any candidate field was rejected.
 */
export function admitCharacterAuthoringAtomic(input: {
  db: DatabaseSync;
  sessionId: string;
  candidate: CharacterCandidate;
  context: AdmitContext;
  afterAdmit?: (result: AdmitResult) => void;
}): AdmitResult {
  if (!input.sessionId || !input.context.operationId || input.context.sourceKind === 'migration'
    || input.context.sourceKind === 'user-correction') throw new Error('character-authoring-context-invalid');
  if (input.afterAdmit && (types.isAsyncFunction(input.afterAdmit) || types.isProxy(input.afterAdmit)))
    throw new Error('character-authoring-callback-not-synchronous');
  const isNew = input.candidate.newEntity === true && !input.candidate.characterId;
  if (isNew && input.context.allowedCharacterIds !== undefined)
    throw new Error('character-authoring-new-identity-policy-invalid');
  if (!isNew && (!input.candidate.characterId || !input.context.allowedCharacterIds?.includes(input.candidate.characterId)
    || input.context.expectedVersion === undefined)) throw new Error('character-authoring-target-policy-invalid');
  input.db.exec('SAVEPOINT character_authoring_atomic');
  try {
    // StateStore must be constructed with transaction awareness; its default
    // assumes that it owns the transaction and would attempt a nested BEGIN.
    const characters = new CharacterStore(input.db, new StateStore(input.db, () => true));
    const result = characters.admit(input.sessionId, input.candidate, input.context);
    if (!result.ok || result.rejected.length || result.unresolved.length || !result.characterId)
      throw new Error(`character-authoring-rejected:${result.error?.name ?? 'partial'}`);
    const extra = input.afterAdmit?.(result) as unknown;
    if (extra !== undefined) {
      if (types.isPromise(extra)) void extra.catch(() => {});
      throw new Error('character-authoring-callback-not-synchronous');
    }
    input.db.exec('RELEASE character_authoring_atomic');
    return result;
  } catch (error) {
    input.db.exec('ROLLBACK TO character_authoring_atomic; RELEASE character_authoring_atomic');
    throw error;
  }
}

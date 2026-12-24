import { isCharacterLearningSettings, type CharacterLearningSettings } from '@jiuguan/mobile-contracts/character-learning';
import { CharacterLearningStore } from './store.ts';

export function defaultCharacterLearningSettings(): CharacterLearningSettings {
  return { schemaVersion: 'character-learning-settings-v1', revision: 0, enabled: false, sourceAssetIds: [],
    targetAssetId: '', publicationMode: 'review-all', autoLearnCommittedTurns: false, providerProfileId: '',
    maxConcurrent: 1, maxCallsPerJob: 2, maxInputTokensPerCall: 8000, maxOutputTokensPerCall: 2000, maxDailyTokens: 20000 };
}

/** Settings API for a feature whose provider and publication paths are not yet available. */
export class CharacterLearningSettingsApi {
  constructor(private readonly store: CharacterLearningStore, private readonly previewAvailable = false) {}
  read(sessionId: string, partition: 'nsf' | 'nsfw'): CharacterLearningSettings {
    const row = this.store.readSettings(sessionId,partition);
    if (!row) return defaultCharacterLearningSettings();
    if (!isCharacterLearningSettings(row.value) || row.value.revision !== row.revision)
      throw new Error('character-learning-settings-corrupt');
    return row.value;
  }
  update(sessionId: string, partition: 'nsf' | 'nsfw', expectedRevision: number, patch: unknown): CharacterLearningSettings {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('character-learning-settings-invalid');
    const base = this.read(sessionId,partition);
    if (base.revision !== expectedRevision) throw new Error('character-learning-settings-conflict');
    const candidate = { ...base, ...patch, schemaVersion: base.schemaVersion, revision: base.revision + 1 };
    if (!isCharacterLearningSettings(candidate) || Object.keys(patch).some(k => k === 'revision' || k === 'schemaVersion'))
      throw new Error('character-learning-settings-invalid');
    if ((candidate.enabled && !this.previewAvailable) || candidate.autoLearnCommittedTurns || candidate.publicationMode !== 'review-all')
      throw new Error('character-learning-runtime-unavailable');
    const revision = this.store.writeSettings(sessionId,partition,expectedRevision,candidate);
    if (revision !== candidate.revision) throw new Error('character-learning-settings-conflict');
    return candidate;
  }
}

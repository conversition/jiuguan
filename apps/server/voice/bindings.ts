import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type BindingPartition = 'nsf' | 'nsfw';
export interface VoiceBinding { sessionId: string; partition: BindingPartition; characterId: string; voiceId: string; revision: number }
const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const character = (id: string) => id === '@narrator' || opaque.test(id);
function validateScope(sessionId: string, partition: string): void {
  if (typeof sessionId !== 'string' || !opaque.test(sessionId) || (partition !== 'nsf' && partition !== 'nsfw')) throw new Error('voice-binding-invalid');
}
/** Separate connection to the voice DB; the host owns identity and deletion admission. */
export class VoiceBindingStore {
  readonly #db: DatabaseSync;
  constructor(dataRoot: string) {
    if (!dataRoot) throw new Error('voice-data-root-required');
    const root = join(dataRoot, 'voice'); mkdirSync(root, {recursive:true});
    this.#db = new DatabaseSync(join(root, 'voice.sqlite'));
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS voice_bindings(session_id TEXT NOT NULL, partition TEXT NOT NULL, character_id TEXT NOT NULL,
        voice_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(session_id,partition,character_id));`);
    if (Number(this.#db.prepare('PRAGMA user_version').get()?.user_version) === 0) this.#db.exec('PRAGMA user_version=1');
  }
  list(sessionId: string, partition: BindingPartition): VoiceBinding[] {
    validateScope(sessionId, partition);
    return this.#db.prepare(`SELECT session_id AS sessionId, partition, character_id AS characterId,
      voice_id AS voiceId, revision FROM voice_bindings WHERE session_id=? AND partition=? ORDER BY character_id`).all(sessionId,partition) as unknown as VoiceBinding[];
  }
  set(input: Omit<VoiceBinding, 'revision'> & { expectedRevision: number }): VoiceBinding {
    validateScope(input.sessionId,input.partition);
    if (typeof input.characterId !== 'string' || !character(input.characterId) || typeof input.voiceId !== 'string' || !opaque.test(input.voiceId)
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error('voice-binding-invalid');
    const next = input.expectedRevision + 1;
    if (!Number.isSafeInteger(next)) throw new Error('voice-binding-invalid');
    if (input.expectedRevision === 0) {
      const result = this.#db.prepare('INSERT OR IGNORE INTO voice_bindings VALUES (?,?,?,?,?)').run(input.sessionId,input.partition,input.characterId,input.voiceId,next);
      if (!result.changes) throw new Error('voice-binding-conflict');
    } else {
      const result = this.#db.prepare('UPDATE voice_bindings SET voice_id=?,revision=? WHERE session_id=? AND partition=? AND character_id=? AND revision=?')
        .run(input.voiceId,next,input.sessionId,input.partition,input.characterId,input.expectedRevision);
      if (!result.changes) throw new Error('voice-binding-conflict');
    }
    return {sessionId:input.sessionId,partition:input.partition,characterId:input.characterId,voiceId:input.voiceId,revision:next};
  }
  remove(sessionId:string,partition:BindingPartition,characterId:string,expectedRevision:number){
    validateScope(sessionId,partition);
    if(!character(characterId)||!Number.isSafeInteger(expectedRevision)||expectedRevision<1)throw Error('voice-binding-invalid');
    const removed=this.#db.prepare('DELETE FROM voice_bindings WHERE session_id=? AND partition=? AND character_id=? AND revision=?')
      .run(sessionId,partition,characterId,expectedRevision);
    if(!removed.changes)throw Error('voice-binding-conflict');
  }
  deleteSession(sessionId: string): void {
    if (typeof sessionId !== 'string' || !opaque.test(sessionId)) throw new Error('voice-binding-invalid');
    this.#db.prepare('DELETE FROM voice_bindings WHERE session_id=?').run(sessionId);
  }
  close(): void { this.#db.close(); }
}

import type { DatabaseSync } from 'node:sqlite';

/** Reference-only delivery journal. This DDL must be installed by a versioned
 * Session migration, never opportunistically recreated on an authoritative DB. */
export const VOICE_INTENT_OUTBOX_SQL = `
CREATE TABLE voice_intent_outbox (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  content_mode TEXT NOT NULL CHECK(content_mode IN ('nsf','nsfw')),
  round INTEGER NOT NULL CHECK(round >= 1),
  assistant_message_id INTEGER NOT NULL CHECK(assistant_message_id >= 1),
  history_epoch INTEGER NOT NULL CHECK(history_epoch >= 0),
  assistant_digest TEXT NOT NULL CHECK(length(assistant_digest) = 71),
  UNIQUE(session_id, run_id)
);
CREATE INDEX idx_voice_intent_owner_position ON voice_intent_outbox(session_id,content_mode,position);
`;

export interface VoiceIntent {
  sessionId: string;
  runId: string;
  contentMode: 'nsf' | 'nsfw';
  round: number;
  assistantMessageId: number;
  historyEpoch: number;
  assistantDigest: string;
}
export interface VoiceIntentEntry extends VoiceIntent { position: number }
const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const digest = /^sha256:[0-9a-f]{64}$/u;
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 1; }
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function validScope(sessionId: string, mode: string): void {
  if (typeof sessionId !== 'string' || !opaque.test(sessionId) || (mode !== 'nsf' && mode !== 'nsfw')) throw new Error('voice-intent-invalid');
}
function validate(value: VoiceIntent): void {
  if (!value || typeof value !== 'object') throw new Error('voice-intent-invalid');
  validScope(value.sessionId, value.contentMode);
  if (typeof value.runId !== 'string' || !opaque.test(value.runId) || !positive(value.round)
    || !positive(value.assistantMessageId) || !nonnegative(value.historyEpoch)
    || typeof value.assistantDigest !== 'string' || !digest.test(value.assistantDigest)) throw new Error('voice-intent-invalid');
}
function readRow(row: Record<string, unknown>): VoiceIntentEntry {
  const result: VoiceIntentEntry = { position: Number(row.position), sessionId: String(row.session_id), runId: String(row.run_id),
    contentMode: row.content_mode as 'nsf' | 'nsfw', round: Number(row.round), assistantMessageId: Number(row.assistant_message_id),
    historyEpoch: Number(row.history_epoch), assistantDigest: String(row.assistant_digest) };
  validate(result); if (!positive(result.position)) throw new Error('voice-intent-storage-invalid');
  return result;
}

export class VoiceIntentOutbox {
  constructor(private readonly db: DatabaseSync) {}
  /** Call after commitBound, inside its still-open outer Session transaction.
   * Caller owns a SAVEPOINT if failure should not abort the main turn. */
  enqueue(intent: VoiceIntent): VoiceIntentEntry {
    validate(intent);
    if (!this.db.isTransaction) throw new Error('voice-intent-transaction-required');
    this.db.prepare(`INSERT OR IGNORE INTO voice_intent_outbox(session_id,run_id,content_mode,round,assistant_message_id,history_epoch,assistant_digest)
      VALUES(?,?,?,?,?,?,?)`).run(intent.sessionId,intent.runId,intent.contentMode,intent.round,intent.assistantMessageId,intent.historyEpoch,intent.assistantDigest);
    const row = this.db.prepare('SELECT * FROM voice_intent_outbox WHERE session_id=? AND run_id=?').get(intent.sessionId,intent.runId);
    if (!row) throw new Error('voice-intent-write-failed');
    const entry = readRow(row);
    if (entry.contentMode !== intent.contentMode || entry.round !== intent.round || entry.assistantMessageId !== intent.assistantMessageId
      || entry.historyEpoch !== intent.historyEpoch || entry.assistantDigest !== intent.assistantDigest) throw new Error('voice-intent-conflict');
    return entry;
  }
  /** Highest retained sequence for this scope; caller must obtain baseline under
   * the same admission fence used to enable automatic narration. */
  head(sessionId: string, mode: 'nsf' | 'nsfw'): number {
    validScope(sessionId, mode);
    const row = this.db.prepare('SELECT COALESCE(MAX(position),0) AS position FROM voice_intent_outbox WHERE session_id=? AND content_mode=?').get(sessionId,mode);
    const position = Number(row?.position); if (!nonnegative(position)) throw new Error('voice-intent-storage-invalid'); return position;
  }
  /** Returns raw references, including superseded ones. Host verifies current
   * committed proof and can advance over obsolete entries without narration. */
  scan(sessionId: string, mode: 'nsf' | 'nsfw', after: number, limit = 64): VoiceIntentEntry[] {
    validScope(sessionId, mode);
    if (!nonnegative(after) || !positive(limit) || limit > 256) throw new Error('voice-intent-invalid');
    return this.db.prepare('SELECT * FROM voice_intent_outbox WHERE session_id=? AND content_mode=? AND position>? ORDER BY position LIMIT ?')
      .all(sessionId,mode,after,limit).map(readRow);
  }
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Read-only evidence. Callers must establish session ownership and an appropriate read snapshot. */
export interface AcceptedCharacterLearningMessage {
  readonly ref: string;
  readonly runId: string;
  readonly messageId: number;
  readonly round: number;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly digest: string;
}

/**
 * A chat_log row alone does not prove a committed turn. Bind the active round ledger
 * to its current assistant outcome before exposing either side of that round.
 * Greetings and legacy turns without an outcome are deliberately omitted.
 */
export function readAcceptedCharacterLearningMessages(db: DatabaseSync, input: {
  sessionId: string; throughRound: number; limit: number;
}): AcceptedCharacterLearningMessage[] {
  if (!/^[A-Za-z0-9._:-]{1,160}$/u.test(input.sessionId)
    || !Number.isSafeInteger(input.throughRound) || input.throughRound < 0
    || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 256) {
    throw new Error('character-learning-source-input-invalid');
  }
  const rows = db.prepare(`SELECT o.run_id, o.round, l.user_msg_id, l.assistant_msg_id,
    u.content AS user_content, a.content AS assistant_content
    FROM turn_job_outcome o
    JOIN round_ledger l ON l.round=o.round AND l.assistant_msg_id=o.assistant_message_id
    JOIN chat_log a ON a.id=l.assistant_msg_id AND a.round=o.round AND a.role='assistant'
    LEFT JOIN chat_log u ON u.id=l.user_msg_id AND u.round=o.round AND u.role='user'
    WHERE o.session_id=? AND o.round<=?
    ORDER BY o.round DESC, o.committed_at DESC, o.run_id DESC LIMIT ?`)
    .all(input.sessionId, input.throughRound, input.limit) as Record<string, unknown>[];
  const seen = new Set<number>();
  const out: AcceptedCharacterLearningMessage[] = [];
  for (const row of rows) {
    const round = Number(row.round);
    if (seen.has(round)) continue;
    seen.add(round);
    for (const [role, messageId, content] of [
      ['user', row.user_msg_id, row.user_content], ['assistant', row.assistant_msg_id, row.assistant_content],
    ] as const) {
      if (!Number.isSafeInteger(messageId) || Number(messageId) < 1 || typeof content !== 'string') continue;
      const text = content;
      out.push(Object.freeze({ ref: `message:${messageId}`, runId: String(row.run_id), messageId: Number(messageId),
        round, role, text, digest: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}` }));
    }
  }
  return out.sort((a, b) => a.round - b.round || (a.role === b.role ? 0 : a.role === 'user' ? -1 : 1));
}

/** A history row before any prompt-specific transformation. */
export interface HistoryWindowRow {
  readonly round: number;
  readonly role: string;
  readonly content: string;
}
export type HistoryWindowMessage = Readonly<{ round: number; role: 'system' | 'user' | 'assistant'; content: string }>;
export interface HistoryWindowSelection {
  readonly messages: readonly HistoryWindowMessage[];
  readonly tokens: number;
  /** Count limit defines the selection range; token limit is a budget loss inside it. */
  readonly stoppedBy: 'count' | 'tokens' | null;
}

/**
 * Pure selection shared by the legacy history window and a future original-text
 * path. Pass no token limit and no transform to keep all selected text intact.
 * The caller must still protect the result through final prompt assembly.
 */
export function selectHistoryWindow(input: {
  readonly rows: readonly HistoryWindowRow[];
  readonly orphanRounds: ReadonlySet<number>;
  readonly maxMessages: number;
  readonly maxTokens: number | null;
  readonly countTokens: (text: string) => number;
  readonly transform?: (text: string, row: HistoryWindowRow, depth: number) => string;
}): HistoryWindowSelection {
  const kept: HistoryWindowMessage[] = [];
  let tokens = 0;
  let depth = 0;
  let stoppedBy: HistoryWindowSelection['stoppedBy'] = null;
  for (let i = input.rows.length - 1; i >= 0; i--) {
    const row = input.rows[i]!;
    // Preserve the legacy window's check ordering for existing callers.
    if (kept.length >= input.maxMessages) { stoppedBy = 'count'; break; }
    if (input.orphanRounds.has(row.round)) continue;
    if (row.role !== 'system' && row.role !== 'user' && row.role !== 'assistant') continue;
    const content = input.transform ? input.transform(row.content, row, depth) : row.content;
    const count = input.countTokens(content);
    if (input.maxTokens !== null && kept.length > 0 && tokens + count > input.maxTokens) {
      stoppedBy = 'tokens';
      break;
    }
    kept.push(Object.freeze({ round: row.round, role: row.role, content }));
    if (row.role !== 'system') depth++;
    tokens += count;
  }
  kept.reverse();
  return Object.freeze({ messages: Object.freeze(kept), tokens, stoppedBy });
}

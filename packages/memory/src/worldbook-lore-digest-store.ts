import type { DatabaseSync } from 'node:sqlite';
import { runSqliteTransaction } from './db.ts';
import { ensureLoreColumns, WORLDBOOK_LORE_DIGEST_SQL } from './schema.ts';

export type WorldbookDigestMode = 'digest' | 'raw_pinned';
export type WorldbookDigestStatus = 'pending' | 'ready' | 'failed';
export interface WorldbookLoreDigest {
  entryId: number;
  rawSha256: string;
  comment: string;
  digestText: string;
  mode: WorldbookDigestMode;
  revision: number;
  disputeNotes: string[];
  status: WorldbookDigestStatus;
  updatedAt: number;
}
export interface WorldbookTurnUsageItem {
  pool?: 'story-sovereign' | 'seasoning';
  entryId: number;
  comment: string;
  rawSha256: string;
  injectedMode: 'digest' | 'raw';
  digestRevision: number;
}
export interface WorldbookTurnUsage extends WorldbookTurnUsageItem {
  round: number;
  createdAt: number;
}
interface WorldbookDispatchEntry {
  readonly entryId: number;
  readonly rawSha256: string;
  readonly renderedSha256: string;
  readonly projection: string;
}
type DigestRow = {
  entry_id: number; raw_sha256: string; comment: string; digest_text: string;
  mode: WorldbookDigestMode; revision: number; dispute_notes: string;
  status: WorldbookDigestStatus; updated_at: number;
};
function digestFromRow(row: DigestRow): WorldbookLoreDigest {
  return { entryId: row.entry_id, rawSha256: row.raw_sha256, comment: row.comment,
    digestText: row.digest_text, mode: row.mode, revision: row.revision,
    disputeNotes: JSON.parse(row.dispute_notes) as string[], status: row.status, updatedAt: row.updated_at };
}

/** Derived data only; never updates lorebook_entry. The caller binds cards to current source hashes. */
export class WorldbookLoreDigestStore {
  static readonly ensureLoreColumns = ensureLoreColumns;

  constructor(private readonly db: DatabaseSync) {
    ensureLoreColumns(db);
    // Existing v18 databases acquire these independent tables on first use.
    db.exec(WORLDBOOK_LORE_DIGEST_SQL);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('worldbook_turn_usage') WHERE name='pool'").get()) {
      db.exec("ALTER TABLE worldbook_turn_usage ADD COLUMN pool TEXT CHECK (pool IN ('story-sovereign', 'seasoning'))");
    }
    db.exec(`CREATE TABLE IF NOT EXISTS worldbook_digest_dispatch (
      run_id TEXT NOT NULL, attempt INTEGER NOT NULL, round INTEGER NOT NULL, nonsexual INTEGER NOT NULL,
      request_digest TEXT NOT NULL, entries_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(run_id, attempt)
    )`);
  }

  getDigest(entryId: number, rawSha256?: string): WorldbookLoreDigest | null {
    const row = this.db.prepare('SELECT * FROM worldbook_lore_digest WHERE entry_id = ?').get(entryId) as DigestRow | undefined;
    return row && (rawSha256 === undefined || row.raw_sha256 === rawSha256) ? digestFromRow(row) : null;
  }

  ensureEntry(source: { entryId: number; rawSha256: string; comment: string }): WorldbookLoreDigest {
    this.db.prepare(`INSERT INTO worldbook_lore_digest(entry_id, raw_sha256, comment, status, updated_at)
      VALUES (?, ?, ?, 'pending', ?)
      ON CONFLICT(entry_id) DO UPDATE SET
        comment=excluded.comment,
        digest_text=CASE WHEN raw_sha256=excluded.raw_sha256 THEN digest_text ELSE '' END,
        mode=CASE WHEN raw_sha256=excluded.raw_sha256 THEN mode ELSE 'digest' END,
        revision=CASE WHEN raw_sha256=excluded.raw_sha256 THEN revision ELSE 1 END,
        dispute_notes=CASE WHEN raw_sha256=excluded.raw_sha256 THEN dispute_notes ELSE '[]' END,
        status=CASE WHEN raw_sha256=excluded.raw_sha256 THEN status ELSE 'pending' END,
        updated_at=CASE WHEN raw_sha256=excluded.raw_sha256 AND comment=excluded.comment THEN updated_at ELSE excluded.updated_at END,
        raw_sha256=excluded.raw_sha256`).run(source.entryId, source.rawSha256, source.comment, Date.now());
    return this.getDigest(source.entryId)!;
  }

  /** A delayed job cannot overwrite a new source, revision or intervening dispute. */
  saveDigest(input: { entryId: number; rawSha256: string; digestText: string; refinement?: boolean;
    expectedRevision?: number; expectedDisputeNotes?: readonly string[] }): boolean {
    if (!input.digestText.trim()) throw new Error('worldbook-digest-empty');
    const result = this.db.prepare(`UPDATE worldbook_lore_digest SET digest_text=?, status='ready',
      revision=revision+?, updated_at=? WHERE entry_id=? AND raw_sha256=?
      AND (? IS NULL OR revision=?) AND (? IS NULL OR dispute_notes=?)`).run(
      input.digestText, input.refinement ? 1 : 0, Date.now(), input.entryId, input.rawSha256,
      input.expectedRevision ?? null, input.expectedRevision ?? null,
      input.expectedDisputeNotes === undefined ? null : JSON.stringify(input.expectedDisputeNotes),
      input.expectedDisputeNotes === undefined ? null : JSON.stringify(input.expectedDisputeNotes));
    return result.changes === 1;
  }

  setStatus(entryId: number, rawSha256: string, status: WorldbookDigestStatus): void {
    this.db.prepare('UPDATE worldbook_lore_digest SET status=?, updated_at=? WHERE entry_id=? AND raw_sha256=?')
      .run(status, Date.now(), entryId, rawSha256);
  }

  pinRawAndRecordDispute(entryIds: readonly number[], note?: string): WorldbookLoreDigest[] {
    return runSqliteTransaction(this.db, false, () => {
      const update = this.db.prepare("UPDATE worldbook_lore_digest SET mode='raw_pinned', dispute_notes=?, updated_at=? WHERE entry_id=?");
      return [...new Set(entryIds)].map(id => {
        const entry = this.getDigest(id);
        if (!entry) throw new Error('worldbook-digest-entry-not-found');
        const notes = note?.trim() ? [...entry.disputeNotes, note.trim()] : entry.disputeNotes;
        update.run(JSON.stringify(notes), Date.now(), id);
        return this.getDigest(id)!;
      });
    });
  }

  unpinToDigest(entryIds: readonly number[]): WorldbookLoreDigest[] {
    return runSqliteTransaction(this.db, false, () => {
      const ids = [...new Set(entryIds)];
      for (const id of ids) {
        const entry = this.getDigest(id);
        if (!entry || entry.status !== 'ready' || !entry.digestText.trim()) throw new Error('worldbook-digest-not-ready');
      }
      const update = this.db.prepare("UPDATE worldbook_lore_digest SET mode='digest', updated_at=? WHERE entry_id=?");
      return ids.map(id => { update.run(Date.now(), id); return this.getDigest(id)!; });
    });
  }

  recordTurnUsage(round: number, items: readonly WorldbookTurnUsageItem[]): void {
    runSqliteTransaction(this.db, false, () => {
      this.db.prepare('DELETE FROM worldbook_turn_usage WHERE round=?').run(round);
      const insert = this.db.prepare(`INSERT INTO worldbook_turn_usage
        (round, entry_id, comment, raw_sha256, injected_mode, digest_revision, created_at, pool)
        VALUES(?,?,?,?,?,?,?,?)`);
      const now = Date.now();
      for (const item of items) insert.run(round, item.entryId, item.comment, item.rawSha256,
        item.injectedMode, item.digestRevision, now, item.pool ?? null);
    });
  }

  listTurnUsage(round: number): WorldbookTurnUsage[] {
    const rows = this.db.prepare('SELECT * FROM worldbook_turn_usage WHERE round=? ORDER BY entry_id').all(round) as Array<{
      round: number; entry_id: number; comment: string; raw_sha256: string;
      injected_mode: 'raw' | 'digest'; digest_revision: number; created_at: number;
      pool: WorldbookTurnUsageItem['pool'] | null;
    }>;
    return rows.map(row => ({ round: row.round, entryId: row.entry_id, comment: row.comment,
      rawSha256: row.raw_sha256, injectedMode: row.injected_mode,
      digestRevision: row.digest_revision, createdAt: row.created_at, ...(row.pool ? { pool: row.pool } : {}) }));
  }

  listDigestEntries(): WorldbookLoreDigest[] {
    return (this.db.prepare('SELECT * FROM worldbook_lore_digest ORDER BY entry_id').all() as DigestRow[]).map(digestFromRow);
  }

  recordDispatch(runId: string, attempt: number, round: number, nonsexual: boolean, requestDigest: string,
    entries: readonly WorldbookDispatchEntry[]): void {
    this.db.prepare('INSERT OR IGNORE INTO worldbook_digest_dispatch VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(runId, attempt, round, Number(nonsexual), requestDigest, JSON.stringify(entries), Date.now());
  }

  latestDispatch() {
    const row = this.db.prepare(`SELECT run_id, attempt, round, nonsexual, request_digest, entries_json, created_at
      FROM worldbook_digest_dispatch ORDER BY created_at DESC, rowid DESC LIMIT 1`).get() as {
      run_id: string; attempt: number; round: number; nonsexual: number; request_digest: string; entries_json: string; created_at: number;
    } | undefined;
    return row ? { runId: row.run_id, attempt: row.attempt, round: row.round, nonsexual: row.nonsexual === 1,
      requestDigest: row.request_digest, entries: JSON.parse(row.entries_json) as WorldbookDispatchEntry[], createdAt: row.created_at } : null;
  }

  deleteTurnUsageFrom(round: number): void {
    this.db.prepare('DELETE FROM worldbook_turn_usage WHERE round>=?').run(round);
  }
}

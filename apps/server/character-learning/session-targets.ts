import { readdirSync, lstatSync } from 'node:fs';
import { resolveSessionDatabase } from '../security.ts';
import { DatabaseSync } from 'node:sqlite';
import type { CharacterPublicationJournal, PreparedCharacterPublication } from './publish-store.ts';

/** Only direct .db files inside the configured private data root are considered, matching session discovery. */
export function scanWorldbookSessionTargets(input: {
  dataDir: string; worldbookFile: string; allowed(sessionId: string): boolean;
}): { status: 'ready'; sessionIds: string[] } | { status: 'incomplete'; reason: string } {
  if (!input.worldbookFile || /[\\/\x00-\x1f]/u.test(input.worldbookFile)) return { status: 'incomplete', reason: 'invalid-worldbook' };
  const files = readdirSync(input.dataDir).filter(name => name.toLowerCase().endsWith('.db')).sort();
  if (files.length > 10000) return { status: 'incomplete', reason: 'session-limit' };
  const matches: string[] = [];
  for (const filename of files) {
    const id = filename.slice(0, -3), path = resolveSessionDatabase(input.dataDir, filename);
    if (!path || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(id) || !input.allowed(id)) return { status: 'incomplete', reason: 'session-not-authorized' };
    let db: DatabaseSync | undefined;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) return { status: 'incomplete', reason: 'invalid-session-file' };
      db = new DatabaseSync(path, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0; BEGIN');
      const row = db.prepare('SELECT config FROM memory_meta WHERE id=1').get();
      if (!row || typeof row.config !== 'string' || row.config.length > 1_000_000) return { status: 'incomplete', reason: 'session-config-unavailable' };
      const config: unknown = JSON.parse(row.config);
      if (!config || typeof config !== 'object' || Array.isArray(config)) return { status: 'incomplete', reason: 'session-config-invalid' };
      const books = (config as Record<string, unknown>).worldbooks;
      if (books !== undefined && (!Array.isArray(books) || !books.every(book => typeof book === 'string'))) return { status: 'incomplete', reason: 'session-config-invalid' };
      const indexed = db.prepare('SELECT 1 FROM lorebook_entry WHERE book=? LIMIT 1').get(input.worldbookFile);
      // Legacy []/missing config represents a mode-default selection, not a proof
      // that no book was loaded. Empty or renamed indexed books cannot establish
      // which default asset supplied them, so fail closed until migrated.
      if ((!Array.isArray(books) || books.length === 0) && !indexed)
        return { status: 'incomplete', reason: 'default-worldbooks-unverifiable' };
      if ((Array.isArray(books) && books.includes(input.worldbookFile)) || indexed) matches.push(id);
      db.exec('COMMIT');
    } catch { return { status: 'incomplete', reason: 'session-read-failed' }; }
    finally { if (db) { try { if (db.isTransaction) db.exec('ROLLBACK'); } finally { db.close(); } } }
  }
  return { status: 'ready', sessionIds: matches };
}

/** Call before asset CAS; caller must re-scan under the publication admission fence. */
export function registerWorldbookSessionTargets(input: { journal: CharacterPublicationJournal;
  publication: PreparedCharacterPublication; sessionIds: readonly string[] }): void {
  if (!input.sessionIds.includes(input.publication.sessionId) || input.sessionIds.length > 16
    || new Set(input.sessionIds).size !== input.sessionIds.length) throw new Error('character-publication-target-list-invalid');
  for (const id of input.sessionIds) input.journal.registerTarget(input.publication.publishId, id,
    input.publication.beforeRevision, input.publication.afterRevision);
}

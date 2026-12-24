import { existsSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CHARACTER_LEARNING_APPLICATION_ID } from './store.ts';

/** Inspect only during first migration, under the owner manager's write fence. */
export function inspectLegacyPublicationMode(path: string): 'preview-only' | 'publication-required' {
  if (!existsSync(path)) return 'preview-only';
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('character-publication-legacy-unverifiable');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (Number(db.prepare('PRAGMA application_id').get()?.application_id) !== CHARACTER_LEARNING_APPLICATION_ID)
      throw new Error('character-publication-legacy-unverifiable');
    const journal = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_publication_journal'").get();
    return journal && db.prepare('SELECT 1 FROM cl_publication_journal LIMIT 1').get() ? 'publication-required' : 'preview-only';
  } finally { db.close(); }
}

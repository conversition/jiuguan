import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Create an isolated temporary directory and ephemeral database for storyboard
 * runs, closing the handle and deleting the directory across all exit paths.
 */
export async function withEphemeralStoryboardDb<T extends { close(): void }, R>(
  baseDir: string,
  openDb: (dbPath: string) => T,
  fn: (mem: T) => Promise<R>,
): Promise<R> {
  const dir = mkdtempSync(join(baseDir, '.storyboard-tmp-'));
  const mem = openDb(join(dir, 'storyboard.db'));
  try {
    return await fn(mem);
  } finally {
    try {
      mem.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup after handle close */
      }
    }
  }
}

import type { DatabaseSync } from 'node:sqlite';

/** Deployment-private derived data, addressed by the source digest and preparation policy. */
export class SharedWorldbookDigests {
  private readonly pending = new Map<string, Promise<string | undefined>>();
  private closed = false;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS shared_worldbook_digest (
      key TEXT PRIMARY KEY, digest_text TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
  }

  async resolve<T extends { key: string }>(sources: readonly T[],
    prepare: (missing: readonly T[]) => Promise<ReadonlyMap<string, string>>): Promise<ReadonlyMap<string, string>> {
    if (this.closed) throw new Error('worldbook-digest-cache-closed');
    const missing = new Map<string, T>();
    const reads = new Map<string, Promise<string | undefined>>();
    for (const source of sources) {
      if (reads.has(source.key) || missing.has(source.key)) continue;
      const cached = this.db.prepare('SELECT digest_text FROM shared_worldbook_digest WHERE key=?')
        .get(source.key) as { digest_text: string } | undefined;
      const previous = this.pending.get(source.key);
      if (cached) reads.set(source.key, Promise.resolve(cached.digest_text));
      else if (previous) reads.set(source.key, previous);
      else missing.set(source.key, source);
    }
    if (missing.size) {
      const batch = Promise.resolve().then(() => prepare([...missing.values()]));
      for (const source of missing.values()) {
        const result = batch.then(cards => {
          const text = cards.get(source.key);
          if (text && !this.closed) this.db.prepare('INSERT OR IGNORE INTO shared_worldbook_digest VALUES(?, ?, ?)')
            .run(source.key, text, Date.now());
          return text;
        }).finally(() => this.pending.delete(source.key));
        this.pending.set(source.key, result);
        reads.set(source.key, result);
      }
    }
    const output = new Map<string, string>();
    await Promise.all([...reads].map(async ([key, value]) => {
      const text = await value;
      if (text) output.set(key, text);
    }));
    return output;
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }
}

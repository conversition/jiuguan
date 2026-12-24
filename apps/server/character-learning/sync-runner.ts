import type { CharacterPublicationJournal } from './publish-store.ts';

/** Owner provides the only authorized target executor; this runner never calls a model. */
export class CharacterPublicationSyncRunner {
  #running: Promise<void> | null = null;
  #closed = false;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(private readonly options: {
    journal: CharacterPublicationJournal;
    enabled(): boolean;
    sync(input: { publishId: string; sessionId: string }): Promise<unknown>;
    onError?(): void;
    intervalMs?: number;
  }) {
    const interval = options.intervalMs ?? 10000;
    if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 300000) throw new Error('character-sync-interval-invalid');
    this.#timer = setInterval(() => { void this.wake(); }, interval);
    this.#timer.unref?.();
  }
  wake(): Promise<void> {
    if (this.#closed || this.options.enabled() !== true) return Promise.resolve();
    if (this.#running) return this.#running;
    const task = (async () => {
      for (const item of this.options.journal.pendingTargets()) {
        if (this.#closed || this.options.enabled() !== true) break;
        try { await this.options.sync(item); } catch { this.options.onError?.(); }
      }
    })();
    this.#running = task;
    void task.finally(() => { if (this.#running === task) this.#running = null; }).catch(() => {});
    return task;
  }
  async close(): Promise<void> {
    this.#closed = true; clearInterval(this.#timer);
    await this.#running;
  }
}

import type { CharacterPublicationJournal } from './publish-store.ts';

/** A background sweep never issues model calls and cannot open a closed publication gate. */
export class CharacterPublicationRecoveryRunner {
  #running: Promise<void> | null=null;
  #closed=false;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(private readonly input: { journal: CharacterPublicationJournal; enabled(): boolean;
    recover(): Promise<unknown>; sync(publishId:string,sessionId:string): Promise<unknown>;
    onError?(): void; intervalMs?:number }) {
    const interval=input.intervalMs ?? 10000;
    if (!Number.isSafeInteger(interval) || interval<1000 || interval>300000) throw new Error('character-publication-sweep-interval-invalid');
    this.#timer=setInterval(()=>{void this.wake();},interval); this.#timer.unref?.();
  }
  wake(): Promise<void> {
    if (this.#closed || !this.input.enabled()) return Promise.resolve();
    if (this.#running) return this.#running;
    const task=(async()=>{
      try { await this.input.recover(); } catch { this.input.onError?.(); }
      if (this.#closed || !this.input.enabled()) return;
      for(const target of this.input.journal.pendingTargets()) {
        if (this.#closed || !this.input.enabled()) break;
        try { await this.input.sync(target.publishId,target.sessionId); } catch { this.input.onError?.(); }
      }
    })();
    this.#running=task;
    void task.finally(()=>{if(this.#running===task)this.#running=null;}).catch(()=>{});
    return task;
  }
  async close():Promise<void> { this.#closed=true; clearInterval(this.#timer); await this.#running; }
}

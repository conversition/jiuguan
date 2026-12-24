/** In-process admission gate for voice writes that span asynchronous work.
 * Every writer must acquire before its first observable side effect and release
 * only after final DB/file publication or cleanup. Capture must acquire before
 * inventory enumeration, hold through the complete synchronous snapshot, and
 * release in finally. This is not a cross-process lock; the host must retain
 * its existing exclusive ServerProcessLock and fence external writers. */
export class VoiceSnapshotGate {
  #writers = new Set<symbol>();
  #capture: symbol | null = null;
  #afterCapture = new Set<()=>void>();

  beginMutation() {
    if (this.#capture !== null) throw new Error('voice-snapshot-in-progress');
    const token=Symbol('voice-mutation'); this.#writers.add(token);
    let active=true;
    return {
      assert: () => {if(!active || !this.#writers.has(token)) throw new Error('voice-mutation-lease-invalid');},
      release: () => {if(!active || !this.#writers.delete(token)) throw new Error('voice-mutation-lease-invalid');active=false;},
    };
  }
  beginCapture() {
    if (this.#capture !== null || this.#writers.size) throw new Error('voice-snapshot-busy');
    const token=Symbol('voice-capture');this.#capture=token;let active=true;
    return {
      assert: () => {if(!active || this.#capture!==token) throw new Error('voice-snapshot-lease-invalid');},
      release: () => {
        if(!active || this.#capture!==token) throw new Error('voice-snapshot-lease-invalid');
        this.#capture=null;active=false;
        // Notify in a microtask so completion cannot run a writer inside the
        // snapshot's release stack. Unsubscribed owners are never restarted.
        for(const listener of this.#afterCapture) queueMicrotask(()=>{if(this.#afterCapture.has(listener)){try{listener();}catch{/* owner handles its own failure */}}});
      },
    };
  }
  /** A long-running writer should keep the lease across every await. */
  async runMutation<T>(work:(lease:{assert():void})=>Promise<T>):Promise<T> {
    const lease=this.beginMutation();
    try {return await work(lease);} finally {lease.release();}
  }
  get activeMutations() {return this.#writers.size;}
  onCaptureReleased(listener:()=>void) {this.#afterCapture.add(listener);return ()=>{this.#afterCapture.delete(listener);};}
}

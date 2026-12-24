/** FIFO GPU admission within this server process. A cancelled waiter never
 * takes a later slot; the lease remains held until work really settles. */
export class VoiceGpuGate {
  private active=false;
  private queue:Array<()=>void>=[];
  constructor(private readonly recover?:(options:{allowRecovery:boolean;visual?:boolean;signal?:AbortSignal})=>Promise<void>) {}
  async run<T>(work:()=>Promise<T>,signal?:AbortSignal,options?:{allowRecovery?:boolean;visual?:boolean}):Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve,reject)=>{
      let queued=true;
      const grant=()=>{if(!queued)return;queued=false;signal?.removeEventListener('abort',abort);this.active=true;resolve();};
      const abort=()=>{if(!queued)return;queued=false;const i=this.queue.indexOf(grant);if(i>=0)this.queue.splice(i,1);reject(signal?.reason);};
      if(!this.active)grant();else {this.queue.push(grant);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();}
    });
    try {signal?.throwIfAborted();await this.recover?.({allowRecovery:options?.allowRecovery===true,...(options?.visual?{visual:true}:{}),signal});signal?.throwIfAborted();return await work();}
    finally {this.active=false;this.queue.shift()?.();}
  }
}

import {readFile} from 'node:fs/promises';
import {connect} from 'node:net';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isVoiceWorkerReply} from './runtime.ts';

async function portClosed(port:number):Promise<boolean> {
  return await new Promise(done=>{
    const socket=connect({host:'127.0.0.1',port});let settled=false;
    const finish=(value:boolean)=>{if(settled)return;settled=true;socket.destroy();done(value);};
    socket.setTimeout(1000,()=>finish(false));socket.once('connect',()=>finish(false));
    socket.once('error',error=>finish((error as NodeJS.ErrnoException).code==='ECONNREFUSED'));
  });
}

/** Capture the backend paired with this worker before work starts. A later
 * overwritten state file cannot turn an unconfirmed old process into idle. */
export async function createManagedBackendStopProbe(config:{backendStateFile:string;workerStateFile:string;backendPort?:number}):Promise<null|(()=>Promise<boolean>)> {
  try {
    const [backendText,workerText]=await Promise.all([readFile(config.backendStateFile,'utf8'),readFile(config.workerStateFile,'utf8')]);
    const backend=JSON.parse(backendText.replace(/^\uFEFF/u,'')),worker=JSON.parse(workerText.replace(/^\uFEFF/u,''));
    if(!Number.isSafeInteger(backend.pid)||backend.pid<=0||typeof backend.startTicks!=='number'||!Number.isFinite(backend.startTicks)||backend.startTicks<=0||typeof backend.nonce!=='string'||!backend.nonce||worker.provider!=='voicestudio'||worker.backendNonce!==backend.nonce)return null;
    const pid:number=backend.pid,port=config.backendPort??3900;
    return async()=>{
      try {process.kill(pid,0);return false;}
      catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH'&&await portClosed(port);}
    };
  } catch {return null;}
}

/** Reconcile a surviving bridge before this Node process uses the shared GPU.
 * Unknown identity/network state is deliberately not treated as idle. */
export function createVoiceGpuRecovery(config:{dataRoot:string;tokenFile:string;stateFile:string;backendStateFile:string;workerPort?:number;backendPort?:number;pollMs?:number}) {
  const workerPort=config.workerPort??17930,backendPort=config.backendPort??3900;
  async function backendStopped():Promise<boolean> {
    try {
      const state=JSON.parse((await readFile(config.backendStateFile,'utf8')).replace(/^\uFEFF/u,''));
      if(!Number.isSafeInteger(state.pid)||state.pid<=0)return false;
      try {process.kill(state.pid,0);return false;}
      catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
    } catch(error) {return (error as NodeJS.ErrnoException).code==='ENOENT';}
  }
  return async ({allowRecovery,signal}:{allowRecovery:boolean;signal?:AbortSignal})=>{
    for(;;){
      signal?.throwIfAborted();
      let noVerifiedBridge=false;
      try {
        const [token,stateText]=await Promise.all([readFile(config.tokenFile,'utf8'),readFile(config.stateFile,'utf8')]);
        const state=JSON.parse(stateText.replace(/^\uFEFF/u,''));const secret=token.replace(/^\uFEFF/u,'').trim();
        if(secret.length<32||typeof state.nonce!=='string'||!Number.isSafeInteger(state.pid))throw new Error('invalid-state');
        const get=async(path:string)=>{
          const response=await fetch(`http://127.0.0.1:${workerPort}${path}`,{headers:{Authorization:`Bearer ${secret}`},signal:AbortSignal.timeout(3000)});
          if(!response.ok)throw new Error('unavailable');
          const reply:unknown=await response.json();
          if(!isVoiceWorkerReply(reply))throw new Error('unavailable');
          return reply;
        };
        const id=await get('/identity');
        if(id.service!=='jiuguan-voice-worker'||id.provider!=='voicestudio'||id.engine!=='omnivoice'||id.nonce!==state.nonce||id.pid!==state.pid||typeof id.userDataRoot!=='string'||resolve(id.userDataRoot).toLowerCase()!==resolve(config.dataRoot).toLowerCase())throw new Error('identity-mismatch');
        const ready=await get('/ready');
        if(ready.provider==='voicestudio'&&ready.engine==='omnivoice'&&ready.busy===false&&ready.loading===false&&ready.physicalLoading===false)return;
      } catch {noVerifiedBridge=true;}
      signal?.throwIfAborted();
      if(noVerifiedBridge){
        // The launcher owns verified stop/restart when the old bridge is gone.
        // Other callers must prove neither local service is listening.
        if(allowRecovery)return;
        if(await backendStopped()&&await portClosed(workerPort)&&await portClosed(backendPort))return;
      }
      await delay(config.pollMs??1000,undefined,{signal});
    }
  };
}

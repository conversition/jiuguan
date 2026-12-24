import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type VoiceRuntimeAction = 'enable' | 'disable' | 'unload';
/** The worker is a separate process. Check the envelope before reading any
 * field, then validate capability and device evidence at the point of use. */
export function isVoiceWorkerReply(value:unknown):value is Record<string,unknown> {
  return typeof value==='object' && value!==null && !Array.isArray(value);
}
function versionAtLeast(value:unknown, minimum:number):boolean {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=minimum;
}
export interface VoiceRuntimeStatus { running:boolean; enabled:boolean; loaded:boolean; busy:boolean; loading:boolean; unloadPending:boolean; idleUnloadSeconds:number; gpuFreeMiB:number|null; error:string|null; provider:'voicestudio'; engine:'omnivoice'|null; engineVersion:string|null; modelLabel:string|null; device:'cuda'|null }
export function createVoiceRuntime(config:{dataRoot:string;tokenFile:string;stateFile:string;start:()=>Promise<void>;stopManaged?:()=>Promise<void>;unloadRvc?:()=>Promise<void>;onEnabled?:()=>void;withGpu?:<T>(work:()=>Promise<T>,signal?:AbortSignal)=>Promise<T>;captureManagedBackendStopProbe?:()=>Promise<null|(()=>Promise<boolean>)>}, fetcher:typeof fetch=fetch) {
  let enabled=false, enableRequested=false, revision=0, operation:Promise<VoiceRuntimeStatus>|null=null, externalBusy=0, synthesisUncertain=0;
  let warmupPoll:ReturnType<typeof setTimeout>|null=null;
  // Launch/enable may outlive the HTTP start response. A release must wait
  // for those writes, never for GPU monitoring that needs the stop to finish.
  let launching:Promise<void>|null=null, enabling:Promise<unknown>|null=null;
  let warmupAdmissions=0,warmupMonitoring=0,warmupAbort:AbortController|null=null,warmupError:string|null=null;
  const waitForWarmup=()=>new Promise<void>(done=>{const timer=setTimeout(done,1000);timer.unref();});
  const captureStopProbe=async()=>{try{return await config.captureManagedBackendStopProbe?.()??null;}catch{return null;}};
  const backendStopped=async(probe:(()=>Promise<boolean>)|null)=>{try{return probe!==null&&await probe()===true;}catch{return false;}};
  const off:VoiceRuntimeStatus={running:false,enabled:false,loaded:false,busy:false,loading:false,unloadPending:false,idleUnloadSeconds:0,gpuFreeMiB:null,error:null,provider:'voicestudio',engine:null,engineVersion:null,modelLabel:null,device:null};
  async function connect() {
    const token=readFileSync(config.tokenFile,'utf8').replace(/^\uFEFF/u,'').trim();
    const state=JSON.parse(readFileSync(config.stateFile,'utf8').replace(/^\uFEFF/u,''));
    if(token.length<32 || typeof state.nonce!=='string' || !Number.isSafeInteger(state.pid)) throw new Error('voice-runtime-unavailable');
    const headers={Authorization:`Bearer ${token}`};
    const request=async(path:string,method='GET')=>{
      const response=await fetcher(`http://127.0.0.1:17930${path}`,{method,headers,signal:AbortSignal.timeout(15000)});
      const detail:unknown=await response.json().catch(()=>null);
      if(!isVoiceWorkerReply(detail))throw new Error(response.ok&&path==='/identity'?'voice-runtime-identity-mismatch':'voice-runtime-unavailable');
      if(!response.ok) {
        const code=detail?.error==='shared-backend-unload-unsupported'?'voice-voicestudio-unload-in-application'
          :typeof detail?.error==='string'&&/^voice-[a-z0-9-]{1,80}$/u.test(detail.error)?detail.error:'voice-runtime-unavailable';
        throw new Error(code);
      }
      return detail;
    };
    const id=await request('/identity');
    if(id.service!=='jiuguan-voice-worker' || id.nonce!==state.nonce || id.pid!==state.pid || typeof id.userDataRoot!=='string'
      || resolve(id.userDataRoot).toLowerCase()!==resolve(config.dataRoot).toLowerCase()) throw new Error('voice-runtime-identity-mismatch');
    const currentSynthesis = id.version === 1 && versionAtLeast(id.lifecycleVersion,2)
      && id.provider === 'voicestudio' && id.engine === 'omnivoice'
      && versionAtLeast(id.synthesisVersion,4)
      && versionAtLeast(id.modelFingerprintVersion,1);
    return {request,currentSynthesis};
  }
  async function status():Promise<VoiceRuntimeStatus> {
    const observedRevision=revision;
    try {
      const connection=await connect(), ready=await connection.request('/ready');
      const needsUpgrade=!connection.currentSynthesis || typeof ready.enabled!=='boolean' || typeof ready.loaded!=='boolean' || !!config.withGpu&&typeof ready.physicalLoading!=='boolean';
      const actualLoading=!!ready.loading||!!ready.physicalLoading||warmupAdmissions>0;
      const engineVersion=typeof ready.engineVersion==='string'?ready.engineVersion:null;
      const modelLabel=typeof ready.modelLabel==='string'?ready.modelLabel:null;
      const verified=!needsUpgrade&&ready.provider==='voicestudio'&&ready.engine==='omnivoice'&&ready.device==='cuda'
        &&!!engineVersion&&!!modelLabel;
      if(observedRevision===revision) {
        const wasEnabled=enabled;
        enabled=verified&&enableRequested&&ready.enabled===true&&!ready.error&&warmupAdmissions===0;
        // Warmup is asynchronous. Keep the user's request pending while it
        // loads, but admit synthesis only after actual CUDA evidence arrives.
        if((needsUpgrade||ready.error||!ready.enabled||!verified)&&!actualLoading)enableRequested=false;
        if(enabled&&!wasEnabled)queueMicrotask(()=>{if(enabled&&revision===observedRevision)config.onEnabled?.();});
        if(enableRequested&&actualLoading&&!warmupPoll) {
          warmupPoll=setTimeout(()=>{warmupPoll=null;if(enableRequested&&revision===observedRevision)void status();},1000);
          warmupPoll.unref();
        }
      }
      const upgradeMessage=ready.busy || ready.loading || externalBusy>0
        ? '旧版声音服务正在处理当前片段，请等待完成后再启用，系统会安全更新。'
        : '声音服务需要更新，点击启用后将安全更新。';
      if(typeof ready.enabled!=='boolean' || typeof ready.loaded!=='boolean') return {...off,running:true,busy:!!ready.busy||externalBusy>0,loading:!!ready.loading,error:upgradeMessage};
      return {provider:'voicestudio',engine:verified?'omnivoice':null,engineVersion:verified?engineVersion:null,modelLabel:verified?modelLabel:null,device:verified?'cuda':null,
        running:true,enabled:verified&&enabled&&ready.enabled,loaded:verified&&ready.loaded,busy:!!ready.busy||externalBusy>0||synthesisUncertain>0,loading:actualLoading,
        unloadPending:!!ready.unloadPending||(!enabled&&externalBusy>0),idleUnloadSeconds:typeof ready.idleUnloadSeconds==='number'&&Number.isFinite(ready.idleUnloadSeconds)&&ready.idleUnloadSeconds>=0?ready.idleUnloadSeconds:0,
        gpuFreeMiB:typeof ready.gpuFreeMiB==='number'&&Number.isFinite(ready.gpuFreeMiB)?ready.gpuFreeMiB:null,error:needsUpgrade?upgradeMessage:synthesisUncertain>0?'配音连接已中断，正在等待 VoiceStudio 确认当前任务结束。':warmupError??(typeof ready.error==='string'?ready.error:!verified&&!actualLoading?'VoiceStudio 的模型与 CUDA 运行状态尚未核实。':null)};
    } catch { if(observedRevision===revision){enabled=false;if(!warmupAdmissions||warmupError)enableRequested=false;}return {...off,busy:externalBusy>0||synthesisUncertain>0,loading:warmupAdmissions>0,unloadPending:!enabled&&externalBusy>0,
      error:synthesisUncertain>0||warmupMonitoring>0?'VoiceStudio 连接中断，GPU 正在等待实际任务状态；请检查并重启受管声音服务。':warmupError}; }
  }
  let yielded=false;
  function control(action:VoiceRuntimeAction,insideLease=false):Promise<VoiceRuntimeStatus> {
    if(action!=='enable' && action!=='disable' && action!=='unload') return Promise.reject(new Error('voice-runtime-action-invalid'));
    // Pause admissions until this explicit operation confirms a compatible worker.
    // Disable still takes effect before any request or process startup completes.
    if(!insideLease)yielded=false;
    revision++;
    enabled=false;enableRequested=false;
    warmupAbort?.abort();
    if(warmupPoll){clearTimeout(warmupPoll);warmupPoll=null;}
    let leaseMonitor:Promise<void>|undefined;
    const requestedRevision=revision;
    const run=async()=>{
      const current=requestedRevision;
      if(action==='enable') {
        if(current!==revision) return status();
        if(config.withGpu){
          // VoiceStudio itself may start preloading during launcher startup,
          // so the GPU lease starts before connecting or launching anything.
          enableRequested=true;warmupAdmissions++;warmupError=null;
          const controller=new AbortController();warmupAbort=controller;
          const warmup=async()=>{
            if(current!==revision||!enableRequested)return;
            let connection:Awaited<ReturnType<typeof connect>>|undefined,started=false,failure:unknown,stopProbe:(()=>Promise<boolean>)|null=null;
            const launch=async()=>{
              // Capture the paired process before unload can remove its state
              // files, even when the newly launched bridge cannot be reached.
              started=true;
              try{await (launching=config.start().finally(async()=>{stopProbe=await captureStopProbe();}));}
              finally{launching=null;}
            };
            try {
              try{connection=await connect();}catch(error){
                if(error instanceof Error&&error.message==='voice-runtime-identity-mismatch')throw error;
                if(current!==revision)return;
                await launch();connection=await connect();
              }
              let ready=await connection.request('/ready');
              if(!connection.currentSynthesis||typeof ready.enabled!=='boolean'||typeof ready.loaded!=='boolean'||typeof ready.physicalLoading!=='boolean'){
                if(ready.busy||ready.loading||externalBusy>0)throw new Error('voice-runtime-upgrade-required');
                if(current!==revision&&!started)return;
                if(current!==revision)throw new Error('voice-runtime-unavailable');
                await launch();connection=await connect();ready=await connection.request('/ready');
                if(!connection.currentSynthesis||typeof ready.enabled!=='boolean'||typeof ready.loaded!=='boolean'||typeof ready.physicalLoading!=='boolean')throw new Error('voice-runtime-upgrade-required');
              }
              stopProbe??=await captureStopProbe();
              if(current===revision&&enableRequested){
                started=true;
                try{await (enabling=connection.request('/enable','POST'));}finally{enabling=null;}
              }
            }catch(error){failure=error;warmupError=error instanceof Error?error.message:'voice-runtime-unavailable';
              // These launcher failures are checked before any managed backend
              // is started; unlike an unknown startup failure they are safe to release.
              if(error instanceof Error&&['voice-voicestudio-model-incomplete','voice-voicestudio-setup-required','voice-voicestudio-cuda-unavailable','voice-voicestudio-port-occupied'].includes(error.message))started=false;
            }
            if(started){
              // If launch may have started a backend but the bridge cannot be
              // reached, its physical GPU state is unknown: keep the lease.
              warmupMonitoring++;try{for(;;){
                try{
                  connection??=await connect();const ready=await connection.request('/ready');if(!failure)warmupError=null;
                  if(ready.physicalLoading===false&&ready.loading===false&&ready.busy===false)break;
                }catch{warmupError='VoiceStudio 连接中断，GPU 正在等待实际加载状态；请检查并重启受管声音服务。';}
                if(await backendStopped(stopProbe)){failure??=new Error('voice-runtime-unavailable');break;}
                await waitForWarmup();
              }}finally{warmupMonitoring--;}
            }
            if(failure)throw failure;
          };
          const admission=insideLease?warmup():config.withGpu(warmup,controller.signal);
          const monitor=admission.catch(error=>{if(current===revision&&enableRequested){enableRequested=false;warmupError=error instanceof Error?error.message:'voice-runtime-unavailable';}})
            .finally(()=>{if(warmupAbort===controller)warmupAbort=null;warmupAdmissions--;if(current===revision)void status();});
          if(insideLease)leaseMonitor=monitor;
          return status();
        }
        let connection:Awaited<ReturnType<typeof connect>>;
        try {connection=await connect();} catch(error) {
          if(error instanceof Error && error.message==='voice-runtime-identity-mismatch') throw error;
          await config.start();connection=await connect();
        }
        let ready=await connection.request('/ready');
        if(!connection.currentSynthesis || typeof ready.enabled!=='boolean' || typeof ready.loaded!=='boolean' || !!config.withGpu&&typeof ready.physicalLoading!=='boolean') {
          if(current!==revision) return status();
          // A verified legacy worker can finish its current fragment. Never ask
          // the launcher to upgrade a busy worker or enable it for a new job.
          if(ready.busy || ready.loading || externalBusy>0) return status();
          try {await config.start();} catch(error) {
            const latest=await status();
            if(latest.busy || latest.loading) return latest;
            throw error;
          }
          connection=await connect();ready=await connection.request('/ready');
          if(!connection.currentSynthesis || typeof ready.enabled!=='boolean' || typeof ready.loaded!=='boolean' || !!config.withGpu&&typeof ready.physicalLoading!=='boolean') throw new Error('voice-runtime-upgrade-required');
        }
        if(current!==revision) return status();
        await connection.request('/enable','POST');
        if(current!==revision) {await connection.request('/disable','POST');return status();}
        enableRequested=true;
      } else {
        if(action==='unload')await launching?.catch(()=>{});
        await enabling?.catch(()=>{});
        const probe=action==='unload'?await captureStopProbe():null;
        let connected=false;
        try{
          const connection=await connect();connected=true;
          await connection.request('/disable','POST');
          if(action==='unload')await connection.request('/unload','POST');
        }catch(error){
          if(error instanceof Error&&error.message==='voice-runtime-identity-mismatch')throw error;
          if(!connected&&action==='disable')return status();
          if(!probe||!config.stopManaged){
            if(!connected&&(error as NodeJS.ErrnoException).code==='ENOENT')return status();
            throw error;
          }
        }
        // The shared backend can survive a disconnected bridge or a successful
        // bridge-only unload. Stop only the managed pair captured above.
        if(probe&&config.stopManaged&&!await backendStopped(probe)){
          await config.stopManaged();
          if(!await backendStopped(probe))throw new Error('voice-runtime-stop-failed');
        }
      }
      return status();
    };
    const next=(operation??Promise.resolve()).catch(()=>{}).then(async()=>{
      if(action==='enable')return run();
      const [rvc,studio]=await Promise.allSettled([Promise.resolve().then(()=>config.unloadRvc?.()),run()]);
      if(studio.status==='rejected')throw studio.reason;
      if(rvc.status==='rejected')throw rvc.reason;
      return studio.value;
    });
    operation=next;void next.finally(()=>{if(operation===next)operation=null;}).catch(()=>{});
    // Explicit unload must still run while a warmup monitor is waiting for
    // physical shutdown. Only the outer lease waits for that monitor.
    return insideLease&&action==='enable'?next.then(async()=>{
      await leaseMonitor;
      return status();
    }):next;
  }
  // Both halves execute under the same public lease. Explicit controls invalidate
  // the saved revision immediately, even while the worker is stopping.
  async function yieldForVisual(register:(restore:()=>Promise<void>)=>void,selected:()=>boolean){
    const observed=revision;
    const before=await status();
    if(observed!==revision||!before.loaded||before.loading)return;
    const restore=enabled&&selected();
    const expected=revision+1;
    yielded=restore;
    register(async()=>{
      if(!yielded||revision!==expected)return;
      try{if(selected())await control('enable',true);}
      finally{yielded=false;}
    });
    await control('unload',true);
  }
  return {status,control:(action:VoiceRuntimeAction)=>control(action),yieldForVisual,isYielded:()=>yielded,assertEnabled(){if(!enabled&&!yielded)throw new Error('voice-waiting-runtime');},
    async trackSynthesis<T>(work:()=>Promise<T>):Promise<T>{
      if(!enabled)throw new Error('voice-waiting-runtime');
      const admitted=revision,stopProbe=await captureStopProbe();
      if(!enabled||admitted!==revision)throw new Error('voice-waiting-runtime');
      try{return await work();}catch(original){
        // A timed-out or disconnected HTTP request does not stop VoiceStudio.
        // The caller owns the GPU lease until an authenticated bridge confirms
        // both the generation and any physical warmup have actually stopped.
        synthesisUncertain++;
        try {for(;;){try{const connection=await connect();if(connection.currentSynthesis){const ready=await connection.request('/ready');
          if(ready.provider==='voicestudio'&&ready.engine==='omnivoice'&&ready.busy===false&&ready.physicalLoading===false&&ready.loading===false)break;}}
          catch{/* an unknown state is not evidence that the GPU is idle */}
          if(await backendStopped(stopProbe))break;await waitForWarmup();}}
        finally{synthesisUncertain--;}
        throw original;
      }
    },
    async trackExternal<T>(work:()=>Promise<T>):Promise<T>{if(!enabled)throw new Error('voice-waiting-runtime');externalBusy++;try{return await work();}finally{externalBusy--;}}};
}

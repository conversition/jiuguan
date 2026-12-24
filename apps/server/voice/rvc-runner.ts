import {createInterface} from 'node:readline';
import { execFile,spawn,type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** All paths below are trusted host configuration, never request fields. */
export interface RvcRunnerConfig {
  dataRoot: string; python: string; bridge: string; rvcRoot: string;
  modelRoot: string; indexRoot: string; ffmpeg: string;
  resident?:boolean; timeoutMs?: number; maxBytes?: number;
}
export interface RvcModelSelection { modelRoot: string; model: string; indexRoot: string; index?: string; modelSha256:string; indexSha256?:string }
export interface RvcRunnerHost {
  /** Resolve opaque model ID to registered paths relative to configured roots. */
  resolveModel(id: string): Promise<RvcModelSelection | null> | RvcModelSelection | null;
  /** Must account for GPU use by all cooperating voice processes. */
  resourceAvailable(): Promise<boolean> | boolean;
}
type RunProcess = (file: string, args: string[], options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv; stdin?: string;signal?:AbortSignal }) => Promise<string>;

const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
async function checkedFile(root: string, input: string, extension: string): Promise<string> {
  if (!input || isAbsolute(input) || input.includes(':') || input.split(/[\\/]/u).some(part => !part || part === '.' || part === '..') || !input.toLowerCase().endsWith(extension)) throw new Error('rvc-model-invalid');
  const realRoot = await realpath(root); const candidate = await realpath(resolve(realRoot,input));
  if ((await lstat(root)).isSymbolicLink() || candidate!==resolve(realRoot,input) || !inside(realRoot,candidate) || !(await stat(candidate)).isFile()) throw new Error('rvc-model-invalid');
  return relative(realRoot,candidate);
}
function validWav(wav: Buffer, limit: number): boolean {
  return wav.length >= 44 && wav.length <= limit && wav.toString('ascii',0,4) === 'RIFF'
    && wav.toString('ascii',8,12) === 'WAVE' && wav.readUInt32LE(4) + 8 === wav.length;
}
function normalizedWav(wav: Buffer): boolean {
  for (let offset=12; offset+8<=wav.length;) {
    const size=wav.readUInt32LE(offset+4), end=offset+8+size;
    if (end>wav.length) return false;
    if (wav.toString('ascii',offset,offset+4)==='fmt ') {
      const start=offset+8;
      return size>=16 && wav.readUInt16LE(start)===3 && wav.readUInt16LE(start+2)===1
        && wav.readUInt32LE(start+4)===24000 && wav.readUInt16LE(start+12)===4 && wav.readUInt16LE(start+14)===32;
    }
    offset=end+(size%2);
  }
  return false;
}

/** FFmpeg commonly emits WAVE_FORMAT_EXTENSIBLE even for mono float32.
 * Reduce its verified IEEE-float subtype to the canonical format used by Cosy. */
function canonicalFloatWav(wav: Buffer): Buffer {
  let format: Buffer | undefined, data: Buffer | undefined;
  for (let offset=12; offset+8<=wav.length;) {
    const size=wav.readUInt32LE(offset+4), start=offset+8, end=start+size;
    if (end>wav.length) throw new Error('rvc-output-invalid');
    const name=wav.toString('ascii',offset,offset+4);
    if (name==='fmt ') format=wav.subarray(start,end);
    if (name==='data') data=wav.subarray(start,end);
    offset=end+(size%2);
  }
  if (!format || !data || format.length<16 || !data.length) throw new Error('rvc-output-invalid');
  const code=format.readUInt16LE(0);
  if (code===65534 && (format.length<40 || format.subarray(24,40).toString('hex')!=='0300000000001000800000aa00389b71')) throw new Error('rvc-output-invalid');
  if (code!==3 && code!==65534) throw new Error('rvc-output-invalid');
  const result=Buffer.alloc(44+data.length); result.write('RIFF',0); result.writeUInt32LE(result.length-8,4);
  result.write('WAVEfmt ',8); result.writeUInt32LE(16,16); format.copy(result,20,0,16); result.writeUInt16LE(3,20);
  result.write('data',36); result.writeUInt32LE(data.length,40); data.copy(result,44);
  if (!normalizedWav(result)) throw new Error('rvc-output-invalid');
  return result;
}
const execute: RunProcess = (file,args,options) => new Promise((ok,fail) => {
  const child = execFile(file,args,{cwd:options.cwd,timeout:options.timeoutMs,signal:options.signal,maxBuffer:256*1024,windowsHide:true,env:options.env,encoding:'utf8'},
    (error,stdout) => error ? fail(new Error('rvc-process-failed')) : ok(stdout));
  child.stdin?.on('error',() => { /* process error is reported by execFile callback */ });
  child.stdin?.end(options.stdin ?? '');
});

/** One converter per runner. The caller must additionally coordinate this GPU lock with TTS/training. */
export function createRvcRunner(config: RvcRunnerConfig, host: RvcRunnerHost, run: RunProcess = execute) {
  const timeoutMs=config.timeoutMs ?? 180_000, maxBytes=config.maxBytes ?? 10*1024*1024;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000 || !Number.isSafeInteger(maxBytes) || maxBytes < 44 || maxBytes > 32*1024*1024) throw new Error('rvc-config-invalid');
  for (const value of [config.dataRoot,config.python,config.bridge,config.rvcRoot,config.modelRoot,config.indexRoot,config.ffmpeg]) {
    if (!isAbsolute(value)) throw new Error('rvc-config-invalid');
  }
  let revision=0;
  let busy=false,worker:ChildProcessWithoutNullStreams|undefined;
  let pending:((line?:string)=>void)|undefined;
  function start(root:string){
    const child=spawn(config.python,['-B',config.bridge,'--resident','--rvc-root',config.rvcRoot,'--model-root',config.modelRoot,'--index-root',config.indexRoot,'--io-root',root],
      {cwd:config.rvcRoot,windowsHide:true,env:{...process.env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',TEMP:root,TMP:root}});
    child.stderr.resume();
    const failure=()=>{if(worker===child&&!child.killed)child.kill();};
    child.once('error',failure);child.stdin.on('error',failure);
    child.once('close',()=>{if(worker===child){worker=undefined;pending?.();}});
    createInterface({input:child.stdout}).on('line',line=>{if(worker===child)pending?.(line);});
    return child;
  }
  function request(root:string,data:unknown,signal?:AbortSignal){
    signal?.throwIfAborted();
    const child=worker??=start(root);
    return new Promise<string>((resolve,reject)=>{
      const kill=()=>{if(worker===child&&!child.killed)child.kill();};
      const timer=setTimeout(kill,timeoutMs);
      signal?.addEventListener('abort',kill,{once:true});
      pending=line=>{signal?.removeEventListener('abort',kill);clearTimeout(timer);pending=undefined;if(line)resolve(line);else reject(new Error('rvc-conversion-failed'));};
      child.stdin.write(JSON.stringify(data)+'\n');
    });
  }
  let releasing:Promise<void>|undefined;
  async function releaseWorker(){
    revision++;
    const child=worker;if(!child)return;
    const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
    child.stdin.end('{"op":"unload"}\n');
    const timer=setTimeout(()=>child.kill(),5000);
    try{await closed;}finally{clearTimeout(timer);}
  }
  function unload(){
    return releasing??=releaseWorker().finally(()=>{releasing=undefined;});
  }
  const convert=async (input: { modelId: string; wav: Buffer; pitch?: number; protect?: number; indexRate?: number;signal?:AbortSignal }): Promise<Buffer> => {
    input?.signal?.throwIfAborted();
    if(releasing)throw new Error('rvc-waiting-resource');
    if (busy) throw new Error('rvc-busy');
    if (!input || typeof input.modelId !== 'string' || !opaque.test(input.modelId) || !Buffer.isBuffer(input.wav) || !validWav(input.wav,maxBytes)) throw new Error('rvc-request-invalid');
    const pitch=input.pitch ?? 0, protect=input.protect ?? 0.33;
    if (!Number.isInteger(pitch) || pitch < -24 || pitch > 24 || !Number.isFinite(protect) || protect < 0 || protect > .5) throw new Error('rvc-request-invalid');
    const admitted=revision;
    busy=true; let temp: string | undefined; let tmpRoot: string | undefined;
    try {
      if (!(await host.resourceAvailable())) throw new Error('rvc-waiting-resource');
      const selected=await host.resolveModel(input.modelId);
      if (!selected) throw new Error('rvc-model-unavailable');
      if (await realpath(selected.modelRoot) !== await realpath(config.modelRoot)
        || await realpath(selected.indexRoot) !== await realpath(config.indexRoot)) throw new Error('rvc-model-invalid');
      const model=await checkedFile(config.modelRoot,selected.model,'.pth');
      const index=selected.index ? await checkedFile(config.indexRoot,selected.index,'.index') : undefined;
      const indexRate=input.indexRate ?? (index ? .7 : 0);
      if (!Number.isFinite(indexRate) || indexRate < 0 || indexRate > 1 || (!index && indexRate !== 0)) throw new Error('rvc-request-invalid');
      const voiceRoot=join(resolve(config.dataRoot),'voice');
      await mkdir(voiceRoot,{recursive:true});
      if ((await lstat(voiceRoot)).isSymbolicLink()) throw new Error('rvc-storage-invalid');
      const realData=await realpath(config.dataRoot), realVoice=await realpath(voiceRoot);
      if (!inside(realData,realVoice)) throw new Error('rvc-storage-invalid');
      // Reject a pre-existing junction/symlink for our scratch root.
      const candidateRoot=join(voiceRoot,'rvc-tmp');
      await mkdir(candidateRoot,{recursive:true});
      if ((await lstat(candidateRoot)).isSymbolicLink()) throw new Error('rvc-storage-invalid');
      tmpRoot=await realpath(candidateRoot);
      if (!inside(realVoice,tmpRoot) || basename(tmpRoot) !== 'rvc-tmp') throw new Error('rvc-storage-invalid');
      temp=await mkdtemp(join(tmpRoot,'job-'));
      await writeFile(join(temp,'input.wav'),input.wav,{flag:'wx'});
      const env={...process.env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',TEMP:temp,TMP:temp,NUMBA_CACHE_DIR:temp};
      if(!/^[a-f0-9]{64}$/.test(selected.modelSha256)||index&&!/^[a-f0-9]{64}$/.test(selected.indexSha256??''))throw new Error('rvc-model-invalid');
      const payload={model,model_sha256:selected.modelSha256,...(index ? {index,index_sha256:selected.indexSha256}:{}),input:'input.wav',output:'converted.wav',pitch,protect,index_rate:indexRate,f0_method:'rmvpe',device:'cuda:0'};
      if(admitted!==revision)throw new Error('rvc-waiting-resource');
      input.signal?.throwIfAborted();
      const output=config.resident?await request(tmpRoot,{...payload,input:basename(temp)+'/input.wav',output:basename(temp)+'/converted.wav'},input.signal):await run(config.python,['-B',config.bridge,'--rvc-root',config.rvcRoot,'--model-root',config.modelRoot,'--index-root',config.indexRoot,'--io-root',temp],{cwd:config.rvcRoot,timeoutMs,env,signal:input.signal,stdin:JSON.stringify(payload)});
      let result: unknown; try { result=JSON.parse(output); } catch { throw new Error('rvc-output-invalid'); }
      if (!result || typeof result !== 'object' || (result as {ok?:unknown}).ok !== true) throw new Error('rvc-conversion-failed');
      const converted=join(temp,'converted.wav'), normalized=join(temp,'normalized.wav');
      const convertedStat=await lstat(converted);
      if (!convertedStat.isFile() || convertedStat.isSymbolicLink() || convertedStat.size > maxBytes) throw new Error('rvc-output-invalid');
      await run(config.ffmpeg,['-nostdin','-v','error','-i',converted,'-ac','1','-ar','24000','-c:a','pcm_f32le','-f','wav','-n',normalized],{cwd:temp,timeoutMs,env,signal:input.signal});
      const normalizedStat=await lstat(normalized);
      if (!normalizedStat.isFile() || normalizedStat.isSymbolicLink() || normalizedStat.size > maxBytes) throw new Error('rvc-output-invalid');
      const wav=await readFile(normalized);
      if (!validWav(wav,maxBytes)) throw new Error('rvc-output-invalid');
      if(admitted!==revision)throw new Error('rvc-waiting-resource');
      return canonicalFloatWav(wav);
    } catch (e) {
      if(admitted!==revision)throw new Error('voice-waiting-runtime');
      const code=e instanceof Error && /^rvc-(?:busy|waiting-resource|model-unavailable|model-invalid|request-invalid|storage-invalid|output-invalid|conversion-failed)$/u.test(e.message) ? e.message : 'rvc-conversion-failed';
      throw new Error(code);
    } finally {
      if (temp && tmpRoot) {
        // Verify the resolved target is our direct, non-symlink child before recursive cleanup.
        try { const realTemp=await realpath(temp); if ((await lstat(temp)).isDirectory() && !(await lstat(temp)).isSymbolicLink() && inside(tmpRoot,realTemp) && relative(tmpRoot,realTemp) === basename(realTemp) && basename(realTemp).startsWith('job-')) await rm(realTemp,{recursive:true,force:true}); } catch { /* orphan scratch is safe to collect later */ }
      }
      busy=false;
    }
  };
  return Object.assign(convert,{unload});
}

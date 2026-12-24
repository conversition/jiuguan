import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile,lstat} from 'node:fs/promises';
import {delimiter,isAbsolute,join} from 'node:path';

export type AudioExpression={version:1;emotion:'neutral'|'happy'|'sad'|'angry'|null;delivery:null;modelDigest:string;sourceDigest:string;startMs:number;endMs:number;device:'cuda';calibrated:false};
export type ExpressionInput={source:string;sourceDigest:string;startMs:number;endMs:number;signal:AbortSignal;pcm?:Buffer};
export function validAudioExpression(value:unknown,input:Pick<ExpressionInput,'sourceDigest'|'startMs'|'endMs'>):value is AudioExpression {
  if(!value||typeof value!=='object')return false;const v=value as AudioExpression;
  return v.version===1&&[null,'neutral','happy','sad','angry'].includes(v.emotion)&&v.delivery===null&&/^[a-f0-9]{64}$/u.test(v.modelDigest)&&v.sourceDigest===input.sourceDigest&&v.startMs===input.startMs&&v.endMs===input.endMs&&v.device==='cuda'&&v.calibrated===false;
}
const modelFiles=['model.pt','config.yaml','configuration.json','am.mvn','chn_jpn_yue_eng_ko_spectok.bpe.model'];
async function modelDigest(directory:string){
  const root=await lstat(directory);if(!root.isDirectory()||root.isSymbolicLink())throw new Error('voice-expression-model-invalid');
  const result=createHash('sha256');
  for(const name of modelFiles){
    const path=join(directory,name),entry=await lstat(path);
    if(!entry.isFile()||entry.isSymbolicLink())throw new Error('voice-expression-model-invalid');
    const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);
    result.update(name).update(Buffer.from([0])).update(hash.digest());
  }
  return result.digest('hex');
}

/** Own both native processes directly, including their close events. A cancelled
 * worker cannot leave an FFmpeg grandchild behind or release the GPU early. */
export function runExpressionChild(command:string,args:string[],input:{signal:AbortSignal;limit:number;timeout:number;stdin?:Buffer;env?:NodeJS.ProcessEnv}):Promise<Buffer>{
  if(input.signal.aborted)return Promise.reject(new Error('voice-expression-cancelled'));
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{windowsHide:true,shell:false,stdio:[input.stdin?'pipe':'ignore','pipe','pipe'],env:input.env});
    const chunks:Buffer[]=[];let size=0,stopping:Error|undefined,done=false;
    const stop=(error:Error)=>{if(stopping)return;stopping=error;child.kill();};
    const cancel=()=>stop(new Error('voice-expression-cancelled'));
    const timer=setTimeout(()=>stop(new Error('voice-expression-timeout')),input.timeout);
    const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);input.signal.removeEventListener('abort',cancel);if(error)reject(error);else resolve(Buffer.concat(chunks));};
    child.stdout!.on('data',(b:Buffer)=>{size+=b.length;if(size>input.limit)stop(new Error('voice-expression-output-invalid'));else chunks.push(b);});child.stderr!.resume();
    child.on('error',()=>{const e=new Error('voice-expression-unavailable');if(child.pid===undefined)finish(e);else stop(e);});
    child.on('close',code=>finish(stopping??(code===0?undefined:new Error('voice-expression-unavailable'))));
    if(child.stdin){child.stdin.on('error',()=>{});child.stdin.end(input.stdin);}
    input.signal.addEventListener('abort',cancel,{once:true});if(input.signal.aborted)cancel();
  });
}
/** Machine labels stay proposals. They cannot mark a recording ready or confirm
 * the speaker, and cannot supply a whisper/gentle label the model doesn't emit. */
export async function createAudioExpressionAnalyzer(config:{python:string;script:string;model:string;dependencies:string;runtimeSitePackages?:string;ffmpeg:string;withGpu:<T>(work:()=>Promise<T>,signal:AbortSignal)=>Promise<T>}) {
  if(![config.python,config.script,config.model,config.dependencies,config.ffmpeg].every(isAbsolute)||config.runtimeSitePackages!==undefined&&!isAbsolute(config.runtimeSitePackages))throw new Error('voice-expression-config-invalid');
  const scriptHash=createHash('sha256').update(await readFile(config.script)).digest('hex');
  const expectedModelDigest=await modelDigest(config.model);
  const identity=createHash('sha256').update(JSON.stringify({version:1,scriptHash,modelDigest:expectedModelDigest,dependencies:config.dependencies})).digest('hex');
  return {identity,async analyze(input:ExpressionInput):Promise<AudioExpression>{
    if(!isAbsolute(input.source)||!/^[a-f0-9]{64}$/u.test(input.sourceDigest)||!Number.isSafeInteger(input.startMs)||!Number.isSafeInteger(input.endMs)||input.startMs<0||input.endMs<=input.startMs||input.endMs-input.startMs>30000)throw new Error('voice-expression-input-invalid');
    const entry=await lstat(input.source);if(!entry.isFile()||entry.isSymbolicLink())throw new Error('voice-expression-source-invalid');
    if(createHash('sha256').update(await readFile(config.script)).digest('hex')!==scriptHash)throw new Error('voice-expression-code-changed');
    const pcm=input.pcm??await runExpressionChild(config.ffmpeg,['-nostdin','-v','error','-ss',String(input.startMs/1000),'-i',input.source,'-t',String((input.endMs-input.startMs)/1000),'-map','0:a:0','-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],{signal:input.signal,limit:963200,timeout:60000});
    if(!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%2||pcm.length>963200||Math.abs(pcm.length/32000-(input.endMs-input.startMs)/1000)>0.15)throw new Error('voice-expression-window-invalid');
    const raw=await config.withGpu(()=>runExpressionChild(config.python,['-B',config.script,'--source',input.source,'--model',config.model,'--ffmpeg',config.ffmpeg,'--start',String(input.startMs/1000),'--end',String(input.endMs/1000),'--pcm-input'],{signal:input.signal,limit:8192,timeout:180000,stdin:pcm,env:{...process.env,PYTHONPATH:[config.dependencies,config.runtimeSitePackages].filter(Boolean).join(delimiter),PYTHONUTF8:'1',HF_HUB_OFFLINE:'1'}}),input.signal);
    let value:unknown;try{value=JSON.parse(raw.toString('utf8'));}catch{throw new Error('voice-expression-response-invalid');}
    if(!validAudioExpression(value,input)||value.modelDigest!==expectedModelDigest)throw new Error('voice-expression-response-invalid');return value;
  }};
}

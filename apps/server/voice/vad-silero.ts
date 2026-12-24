import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {delimiter,isAbsolute,join} from 'node:path';

export type SileroVadConfig={python:string;script:string;model:string;ffmpeg:string;device?:'cpu'|'cuda';ortPythonPath?:string;runtimeSitePackages?:string;withGpu?:<T>(work:()=>Promise<T>)=>Promise<T>};
export type SileroVadResult={schemaVersion:1;method:'silero-vad-6.2.3-onnx'|'silero-vad-6.2.3-onnx-cuda-cpu';onnxRuntimeVersion?:string;modelSha256:string;processorSha256:string;sampleRate:16000;samples:number;threshold:0.5;thresholdCalibrated:false;overlapDetectionPerformed:false;speakerIdentityVerified:false;intervals:Array<[number,number]>};
const fail=(code:string)=>new Error(`voice-vad-${code}`);
export const SILERO_VAD_623_SHA256='1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3';
async function digest(path:string){const hash=createHash('sha256');for await(const block of createReadStream(path))hash.update(block as Buffer);return hash.digest('hex');}

/** Both native processes are owned and reaped by Node, including timeout and
 * error paths. Activity is a proposal, never proof of a speaker or overlap. */
export async function detectSileroActivity(config:SileroVadConfig,source:string,durationMs:number,timeoutMs=900000):Promise<SileroVadResult> {
  if(!config||![config.python,config.script,config.model,config.ffmpeg,source].every(v=>typeof v==='string'&&isAbsolute(v))||config.runtimeSitePackages!==undefined&&!isAbsolute(config.runtimeSitePackages)||!['cpu','cuda'].includes(config.device??'cpu')||config.device==='cuda'&&(typeof config.withGpu!=='function'||typeof config.ortPythonPath!=='string'||!isAbsolute(config.ortPythonPath))||!Number.isSafeInteger(durationMs)||durationMs<1||durationMs>86400000||!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>3600000)throw fail('config-invalid');
  try {const stats=await Promise.all([config.python,config.script,config.model,config.ffmpeg,source].map(p=>lstat(p)));if(stats.some(s=>!s.isFile()||s.isSymbolicLink()))throw fail('config-invalid');}catch{throw fail('unavailable');}
  if(config.device==='cuda'){try{const [dir,entry]=await Promise.all([lstat(config.ortPythonPath!),lstat(join(config.ortPythonPath!,'onnxruntime','__init__.py'))]);if(!dir.isDirectory()||dir.isSymbolicLink()||!entry.isFile()||entry.isSymbolicLink())throw fail('cuda-unavailable');}catch{throw fail('cuda-unavailable');}}
  const [modelDigest,scriptDigest]=await Promise.all([digest(config.model),digest(config.script)]);
  if(modelDigest!==SILERO_VAD_623_SHA256)throw fail('model-invalid');
  const execute=()=>new Promise<Buffer>((resolve,reject)=>{
    const decoder=spawn(config.ffmpeg,['-nostdin','-v','error','-i',source,'-map','0:a:0','-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],{windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
    const args=['-B',config.script,'--model',config.model,'--device',config.device??'cpu',...(config.device==='cuda'?['--ort-root',config.ortPythonPath!]:[])];
    const pythonPath=[config.ortPythonPath,config.runtimeSitePackages].filter((v):v is string=>!!v).join(delimiter);
    const worker=spawn(config.python,args,{windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],...(pythonPath?{env:{...process.env,PYTHONPATH:pythonPath}}:{})});
    let decoderClosed=false,workerClosed=false,decoderCode:number|null=null,workerCode:number|null=null,stopping:Error|undefined,size=0;
    const chunks:Buffer[]=[];let stderr='';
    const stop=(error:Error)=>{if(!stopping)stopping=error;decoder.kill();worker.kill();};
    const timer=setTimeout(()=>stop(fail('timeout')),timeoutMs);
    const finish=()=>{if(!decoderClosed||!workerClosed)return;clearTimeout(timer);if(stopping||decoderCode!==0||workerCode!==0)reject(stderr.includes('voice-vad-cuda-unavailable')?fail('cuda-unavailable'):stopping??fail('process-failed'));else resolve(Buffer.concat(chunks));};
    decoder.stdout!.pipe(worker.stdin!);decoder.stderr!.resume();worker.stderr!.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString('utf8')).slice(-8192);});worker.stdin!.on('error',()=>{stopping??=fail('process-failed');decoder.kill();});
    worker.stdout!.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>2*1024*1024)stop(fail('output-limit'));else chunks.push(chunk);});
    decoder.on('error',()=>stop(fail('unavailable')));worker.on('error',()=>stop(fail('unavailable')));
    decoder.on('close',code=>{decoderClosed=true;decoderCode=code;if(code!==0&&!stopping)stop(fail('process-failed'));finish();});
    worker.on('close',code=>{workerClosed=true;workerCode=code;if(code!==0)stop(fail('process-failed'));finish();});
  });
  const output=await (config.device==='cuda'?config.withGpu!(execute):execute());
  let result:SileroVadResult;try{result=JSON.parse(output.toString('utf8'));}catch{throw fail('response-invalid');}
  if(result?.schemaVersion!==1||result.method!==(config.device==='cuda'?'silero-vad-6.2.3-onnx-cuda-cpu':'silero-vad-6.2.3-onnx')||config.device==='cuda'&&result.onnxRuntimeVersion!=='1.22.0'||result.modelSha256!==modelDigest||result.sampleRate!==16000||!Number.isSafeInteger(result.samples)||Math.abs(result.samples/16-durationMs)>250
    ||result.threshold!==0.5||result.thresholdCalibrated!==false||result.overlapDetectionPerformed!==false||result.speakerIdentityVerified!==false||!Array.isArray(result.intervals)||result.intervals.length>100000
    ||result.intervals.some((entry,index)=>!Array.isArray(entry)||entry.length!==2||!Number.isSafeInteger(entry[0])||!Number.isSafeInteger(entry[1])||entry[0]<0||entry[0]>=entry[1]||entry[1]>durationMs+250||(index>0&&entry[0]<result.intervals[index-1]![1])))throw fail('response-invalid');
  if(await digest(config.model)!==modelDigest||await digest(config.script)!==scriptDigest)throw fail('source-changed');
  return {...result,processorSha256:scriptDigest};
}

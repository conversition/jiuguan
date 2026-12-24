import { spawn } from 'node:child_process';
import { delimiter,isAbsolute } from 'node:path';

export interface SpeakerWindow { id:string; startMs:number; endMs:number }
export interface SpeakerProposal { id:string; startMs:number; endMs:number; clusterProposal:string|null;
  overlap:'unknown'; speakerIdentity:'unknown'; expression:'unknown'; status:'needs-review'; quality:unknown }
export type SpeakerMethod='campplus-cpu-incremental-cosine-v1'|'campplus-cuda-cpu-incremental-cosine-v1';
export interface SpeakerProposalResult { schemaVersion:1; sourceSha256:string; modelSha256:string;
  method:SpeakerMethod; threshold:number; thresholdCalibrated:false;
  speakerIdentityVerified:false; overlapDetectionPerformed:false; transcriptProcessed:false; windows:SpeakerProposal[] }
const fail=(code:string)=>new Error(`voice-speaker-adapter-${code}`);

/** The host admits and pins the file/model, controls CPU admission, and checks
 * the digest again before publishing any results. This is not diarization. */
export async function proposeSpeakerGroups(input:{python:string;script:string;source:string;ffmpeg:string;ffprobe:string;model:string;
  sourceDigest:string; modelDigest:string; windows:readonly SpeakerWindow[]; device?:'cpu'|'cuda'; ortPythonPath?:string;runtimeSitePackages?:string; signal?:AbortSignal; timeoutMs?:number}):Promise<SpeakerProposalResult> {
  if (![input.python,input.script,input.source,input.ffmpeg,input.ffprobe,input.model].every(p=>typeof p==='string'&&isAbsolute(p))
    || !/^[a-f0-9]{64}$/u.test(input.sourceDigest) || !/^[a-f0-9]{64}$/u.test(input.modelDigest)
    || !Array.isArray(input.windows) || input.windows.length<1 || input.windows.length>128
    || input.windows.some(w=>!w || typeof w.id!=='string' || !w.id || w.id.length>128 || !Number.isSafeInteger(w.startMs) || !Number.isSafeInteger(w.endMs) || w.startMs<0 || w.endMs-w.startMs<1000 || w.endMs-w.startMs>15000)
    || new Set(input.windows.map(w=>w.id)).size!==input.windows.length || !['cpu','cuda'].includes(input.device??'cpu') || input.ortPythonPath!==undefined&&!isAbsolute(input.ortPythonPath)||input.runtimeSitePackages!==undefined&&!isAbsolute(input.runtimeSitePackages)) throw fail('invalid');
  const timeout=input.timeoutMs ?? 600_000;
  if (!Number.isSafeInteger(timeout) || timeout<1000 || timeout>3_600_000) throw fail('invalid');
  if (input.signal?.aborted) throw fail('cancelled');
  const body=JSON.stringify({source:input.source,ffmpeg:input.ffmpeg,ffprobe:input.ffprobe,model:input.model,windows:input.windows,device:input.device??'cpu'});
  if (Buffer.byteLength(body)>128*1024) throw fail('invalid');
  const raw=await new Promise<string>((resolve,reject)=>{
    const pythonPath=[input.ortPythonPath,input.runtimeSitePackages].filter((v):v is string=>!!v).join(delimiter);
    const child=spawn(input.python,['-B',input.script,'--stdin'],{windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],...(pythonPath?{env:{...process.env,PYTHONPATH:pythonPath}}:{})});
    let size=0,finished=false,stopping:Error|undefined,stderr='';const pieces:Buffer[]=[];
    const finish=(error?:Error)=>{if(finished)return;finished=true;clearTimeout(timer);input.signal?.removeEventListener('abort',cancel);error?reject(error):resolve(Buffer.concat(pieces).toString('utf8'));};
    // Keep the coordinator busy until the native process has actually closed;
    // otherwise a snapshot or another CPU job could overlap its shutdown.
    const stop=(error:Error)=>{if(stopping)return;stopping=error;child.kill();};
    const cancel=()=>stop(fail('cancelled'));
    const timer=setTimeout(()=>stop(fail('timeout')),timeout);
    input.signal?.addEventListener('abort',cancel,{once:true});
    child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>512*1024)stop(fail('output-limit'));else pieces.push(chunk);});
    child.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString('utf8')).slice(-8192);});child.stdin.on('error',()=>{});
    child.on('error',()=>{if(child.pid===undefined)finish(stopping??fail('unavailable'));else stop(fail('unavailable'));});
    child.on('close',code=>finish(stopping??(code===0?undefined:fail(stderr.includes('voice-speaker-cuda-unavailable')?'cuda-unavailable':'failed'))));
    child.stdin.end(body);
    if(input.signal?.aborted)cancel();
  });
  let result:SpeakerProposalResult;
  try { result=JSON.parse(raw); } catch { throw fail('response-invalid'); }
  if (result?.schemaVersion!==1 || result.sourceSha256!==input.sourceDigest || result.modelSha256!==input.modelDigest
    || result.method!==(input.device==='cuda'?'campplus-cuda-cpu-incremental-cosine-v1':'campplus-cpu-incremental-cosine-v1') || result.threshold!==0.70 || result.thresholdCalibrated!==false
    || result.speakerIdentityVerified!==false || result.overlapDetectionPerformed!==false || result.transcriptProcessed!==false
    || !Array.isArray(result.windows) || result.windows.length!==input.windows.length
    || result.windows.some((w,i)=>!w || w.id!==input.windows[i]!.id || w.startMs!==input.windows[i]!.startMs || w.endMs!==input.windows[i]!.endMs
      || !(w.clusterProposal===null || typeof w.clusterProposal==='string' && /^proposal-\d{4}$/u.test(w.clusterProposal))
      || w.overlap!=='unknown' || w.speakerIdentity!=='unknown' || w.expression!=='unknown' || w.status!=='needs-review')) throw fail('response-invalid');
  return result;
}

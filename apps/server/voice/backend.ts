import {readFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {validateReferenceTrialTarget,type ReferenceTrialTarget} from './reference-trial-contract.ts';
import type {VoiceDelivery} from './planner.ts';
import type {ReferenceTrialRequest,ReferenceTrialResult} from './reference-trial-client.ts';

/** Return mono 24 kHz WAV. Dispatch callbacks fence stale GPU/API requests.
 * Conversion, segment storage and final loudness belong to VoiceService. */
export interface TtsSynthesisBackend {
  synthesize(input: { text: string; referencePath: string; referenceText: string; delivery?: VoiceDelivery; referenceExpression?:boolean; expectedModelDigest?:string }): Promise<Buffer>;
  synthesizeTrial?(input:ReferenceTrialRequest,assertDispatch:()=>void):Promise<ReferenceTrialResult>;
  synthesizeReference?(input:{text:string;referencePath:string;referenceText:string;delivery:VoiceDelivery;referenceExpression:boolean;expectedModelDigest:string},assertDispatch:()=>void):Promise<Buffer>;
}

export const validWav = (data: Buffer) => data.length >= 44 && data.length <= 10 * 1024 * 1024 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE' && data.readUInt32LE(4) + 8 === data.length;

async function limitedBytes(response:Response,limit:number){
  if(!response.body||Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel();throw Error('voice-output-too-large');
  }
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];
  let bytes=0;
  try{
    for(;;){
      const part=await reader.read();
      if(part.done)break;
      bytes+=part.value.length;
      if(bytes>limit){await reader.cancel();throw Error('voice-output-too-large');}
      chunks.push(part.value);
    }
    return Buffer.concat(chunks,bytes);
  }finally{reader.releaseLock();}
}
async function workerJson(response:Response){
  try{return JSON.parse((await limitedBytes(response,64*1024)).toString('utf8'));}catch{return null;}
}
export function createVoiceWorkerClient(baseUrl: string, tokenFile: string) {
  const url = new URL(baseUrl); if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('voice-worker-loopback-required');
  return async (input: { text: string; referencePath: string; referenceText: string; delivery?: VoiceDelivery; referenceExpression?:boolean; expectedModelDigest?:string; referenceTrial?:ReferenceTrialTarget; beforeTrialDispatch?:()=>void;beforeDispatch?:()=>void;signal?:AbortSignal }): Promise<Buffer> => {
    const deadline=(ms:number)=>input.signal?AbortSignal.any([input.signal,AbortSignal.timeout(ms)]):AbortSignal.timeout(ms);
    input.signal?.throwIfAborted();
    const trial=Object.hasOwn(input,'referenceTrial')?validateReferenceTrialTarget(input.referenceTrial):null;
    if(trial && (typeof input.beforeTrialDispatch!=='function'||typeof input.text!=='string'||!input.text.trim()||input.text.length>600||typeof input.referenceText!=='string'||!input.referenceText.trim()||input.referenceText.length>2000
      ||typeof input.referencePath!=='string'||!isAbsolute(input.referencePath)||!input.expectedModelDigest||!/^[a-f0-9]{64}$/u.test(input.expectedModelDigest)
      ||(input.delivery!==undefined&&input.delivery!=='neutral')||input.referenceExpression!==undefined&&input.referenceExpression!==false
      ||[input.text,input.referenceText].some(value=>['<|','|>','\0'].some(marker=>value.includes(marker)))))throw new Error('voice-reference-trial-invalid');
    const expectedDigest=input.expectedModelDigest,trialText=trial?input.text:null,trialRef=trial?input.referenceText.trim():null,trialPath=trial?input.referencePath:null;
    let token:string;
    try {token=readFileSync(tokenFile,'utf8').trim();} catch(e) {if((e as NodeJS.ErrnoException).code==='ENOENT')throw new Error('voice-waiting-runtime');throw e;}
    if (!token) throw new Error('voice-waiting-runtime');
    if(!trial&&input.expectedModelDigest&&!/^[a-f0-9]{64}$/u.test(input.expectedModelDigest))throw new Error('voice-render-v8-unavailable');
    let identity:Response;
    try {identity=await fetch(new URL('/identity',url),{headers:{authorization:`Bearer ${token}`},redirect:'error',signal:deadline(10_000)});}
    catch {throw new Error('voice-waiting-runtime');}
    const details=await workerJson(identity) as {service?:unknown;provider?:unknown;engine?:unknown;modelFingerprintVersion?:unknown;synthesisVersion?:unknown;referenceTrialVersion?:unknown}|null;
    if(!identity.ok||details?.service!=='jiuguan-voice-worker'||details.provider!=='voicestudio'||details.engine!=='omnivoice'||details.modelFingerprintVersion!==1||!Number.isSafeInteger(details.synthesisVersion)||Number(details.synthesisVersion)<4)throw new Error('voice-render-v8-unavailable');
    if(trial&&(Number(details.synthesisVersion)<5||details.referenceTrialVersion!==1))throw new Error('voice-reference-trial-unavailable');
    const referenceText = trialRef??input.referenceText.trim();
    if(!trial&&input.referenceExpression&&!referenceText)throw new Error('voice-render-v8-unavailable');
    const mode = referenceText ? 'zero_shot' : 'cross_lingual';
    let response:Response;
    const request=trial?{text:trialText,reference_path:trialPath,reference_text:trialRef,mode:'zero_shot',delivery:'neutral',expected_model_digest:expectedDigest,
      reference_trial:{version:trial.version,target_emotion:trial.targetEmotion,target_delivery:trial.targetDelivery}}:
      {text:input.text,reference_path:input.referencePath,reference_text:referenceText,mode,...(input.delivery ? {delivery:input.delivery} : {}),...(input.referenceExpression ? {reference_expression:true} : {}),...(input.expectedModelDigest ? {expected_model_digest:input.expectedModelDigest} : {})};
    if(trial)input.beforeTrialDispatch!();else input.beforeDispatch?.();
    try {response = await fetch(new URL('/synthesize',url), { method:'POST', headers:{authorization:`Bearer ${token}`,'content-type':'application/json'}, body:JSON.stringify(request), redirect:'error',signal:deadline(300_000) });}
    catch(e) {if((e as {cause?:{code?:string}})?.cause?.code==='ECONNREFUSED')throw new Error('voice-waiting-runtime');throw e;}
    if (!response.ok) {
      const detail = await workerJson(response) as { error?: unknown } | null;
      if (detail?.error === 'waiting-resource') throw new Error('voice-waiting-resource');
      if (detail?.error === 'disabled') throw new Error('voice-waiting-runtime');
      if (detail?.error === 'model-identity-mismatch') throw new Error('voice-render-v8-unavailable');
      if (detail?.error === 'unsupported-delivery') throw new Error('voice-voicestudio-unsupported-delivery');
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/wav')) {await response.body?.cancel();throw new Error('voice-worker-failed');}
    if(trial&&(response.headers.get('x-jiuguan-model-digest')!==expectedDigest||response.headers.get('x-jiuguan-reference-mode')!=='trial-v1'
      ||response.headers.get('x-jiuguan-expression-result')!=='unverified'||response.headers.get('x-jiuguan-target-emotion')!==trial.targetEmotion
      ||response.headers.get('x-jiuguan-target-delivery')!==trial.targetDelivery)){await response.body?.cancel();throw new Error('voice-reference-trial-unavailable');}
    if(!trial&&input.expectedModelDigest && response.headers.get('x-jiuguan-model-digest')!==input.expectedModelDigest){await response.body?.cancel();throw new Error('voice-render-v8-unavailable');}
    const data=await limitedBytes(response,10*1024*1024);
    if (!validWav(data)) throw new Error('voice-output-invalid'); return data;
  };
}

/** Candidate fingerprint only; child re-verifies it against the actual loaded
 * model before accepting each v8 synthesis request. No GPU model is loaded. */
export function createVoiceWorkerFingerprintClient(baseUrl:string,tokenFile:string) {
  const url=new URL(baseUrl);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1')throw new Error('voice-worker-loopback-required');
  return async ():Promise<string>=>{
    let workerToken:string;try {workerToken=readFileSync(tokenFile,'utf8').trim();}catch{throw new Error('voice-waiting-runtime');}
    if(!workerToken)throw new Error('voice-waiting-runtime');
    let response:Response;
    try {response=await fetch(new URL('/model-fingerprint',url),{headers:{authorization:`Bearer ${workerToken}`},signal:AbortSignal.timeout(200_000)});}
    catch {throw new Error('voice-render-v8-unavailable');}
    if(!response.ok)throw new Error('voice-render-v8-unavailable');
    const length=Number(response.headers.get('content-length')||0);if(length>4096)throw new Error('voice-render-v8-unavailable');
    if(!response.body)throw new Error('voice-render-v8-unavailable');
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];let bytes=0;
    try {for(;;){const next=await reader.read();if(next.done)break;bytes+=next.value.length;if(bytes>4096){await reader.cancel();throw new Error('voice-render-v8-unavailable');}chunks.push(next.value);}}
    finally {reader.releaseLock();}
    const raw=Buffer.concat(chunks).toString('utf8');
    let value:{algorithm?:unknown;digest?:unknown;provider?:unknown;engine?:unknown};try{value=JSON.parse(raw);}catch{throw new Error('voice-render-v8-unavailable');}
    if(value?.algorithm!=='jiuguan-voice-runtime-fingerprint-v1'||value.provider!=='voicestudio'||value.engine!=='omnivoice'||typeof value.digest!=='string'||!/^[a-f0-9]{64}$/u.test(value.digest))throw new Error('voice-render-v8-unavailable');
    return value.digest;
  };
}

import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {lstat, realpath} from 'node:fs/promises';
import {isAbsolute, join, relative, sep} from 'node:path';
import {createVoiceLoudnessNormalizer, type VoiceLoudnessReport} from './loudness.ts';
import {VoiceLibraryAssets} from './library-assets.ts';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';
import type {SampleInput} from './library-store.ts';

export interface ConfirmedCandidateInput {
  jobId:string;fileId:string;candidateIndex:number;expectedSourceDigest:string;
  expectedStartMs:number;expectedEndMs:number;voiceId:string;
  speakerConfirmed:true;overlapClearConfirmed:true;
  emotion:SampleInput['emotion'];delivery:SampleInput['delivery'];referenceText:string;language?:string|null;
}
export interface CandidateSource {
  asmrMode?:(jobId:string)=>boolean;
  analysis(jobId:string,fileId:string):{status:string;result:any};
}
export interface CandidatePreviewInput {jobId:string;fileId:string;candidateIndex:number;expectedSourceDigest:string;expectedStartMs:number;expectedEndMs:number}
export interface CandidatePreviewHost {dataRoot:string;ffmpeg:string;imports:CandidateSource}
export interface CandidateProvenance {key:string;jobId:string;fileId:string;sourceDigest:string;startMs:number;endMs:number;candidateIndex:number;report:VoiceLoudnessReport}
export interface CandidateReferenceHost<T> {
  dataRoot:string;ffmpeg:string;imports:CandidateSource;gate:VoiceSnapshotGate;
  /** Host verifies user authorization, stable role identity and deduplicates
   * this key transactionally. No status is invented from machine analysis. */
  commit(input:SampleInput, provenance:CandidateProvenance):T|Promise<T>;
}
const id=(v:unknown):v is string=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v);
const fail=(code:string):never=>{throw new Error(`voice-candidate-reference-${code}`);};
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r && r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
async function fileDigest(path:string){const h=createHash('sha256');for await(const block of createReadStream(path))h.update(block as Buffer);return h.digest('hex');}
async function extract(ffmpeg:string,path:string,startMs:number,endMs:number):Promise<Buffer>{
  return new Promise((resolve,reject)=>execFile(ffmpeg,['-nostdin','-hide_banner','-v','error','-ss',String(startMs/1000),'-i',path,
    '-t',String((endMs-startMs)/1000),'-map','0:a:0','-vn','-ac','1','-ar','24000','-c:a','pcm_s16le','-f','s16le','pipe:1'],
    {encoding:'buffer',maxBuffer:2*1024*1024,timeout:180_000,windowsHide:true,shell:false},(error,out)=>error?reject(new Error('voice-candidate-reference-extract-failed')):resolve(out)));
}
function wavFromPcm(pcm:Buffer,expectedMs:number,checkQuality=true) {
  if(!pcm.length||pcm.length%2||Math.abs(pcm.length/48-expectedMs)>150)fail('audio-invalid');
  let energy=0,clipped=0;for(let offset=0;offset<pcm.length;offset+=2){const sample=pcm.readInt16LE(offset)/32768;energy+=sample*sample;if(Math.abs(sample)>=.999)clipped++;}
  if(checkQuality&&(Math.sqrt(energy/(pcm.length/2))<.0015||clipped/(pcm.length/2)>.001))fail('quality');
  const wav=Buffer.alloc(44+pcm.length);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(pcm.length,40);pcm.copy(wav,44);return wav;
}

/** Caller must supply a source whose path and digest are fenced for the full
 * batch. This helper does not accept paths from the client and does not claim
 * speaker identity or absence of overlap. */
export async function previewVerifiedBatchCandidate(ffmpeg:string,verifiedSourcePath:string,startMs:number,endMs:number) {
  return previewBatchAudio(ffmpeg,verifiedSourcePath,startMs,endMs,false);
}
export async function previewBatchAudio(ffmpeg:string,verifiedSourcePath:string,startMs:number,endMs:number,asmrMode:boolean) {
  if(!isAbsolute(ffmpeg)||!isAbsolute(verifiedSourcePath)||!Number.isSafeInteger(startMs)||!Number.isSafeInteger(endMs)||startMs<0||endMs-startMs<(asmrMode?3000:6000)||endMs-startMs>15000)fail('input-invalid');
  const pcm=await extract(ffmpeg,verifiedSourcePath,startMs,endMs);
  if(asmrMode)return wavFromPcm(pcm,endMs-startMs,false);
  return (await createVoiceLoudnessNormalizer({ffmpeg})(wavFromPcm(pcm,endMs-startMs))).wav;
}

/** Preview is read-only and accepts only an exact persisted candidate; host owns
 * authorization, limiting concurrent requests, and request lifetime. */
export async function previewVoiceCandidate(host:CandidatePreviewHost,input:CandidatePreviewInput):Promise<Buffer> {
  if(!host||![host.dataRoot,host.ffmpeg].every(v=>typeof v==='string'&&isAbsolute(v))||!input||!id(input.jobId)||!id(input.fileId)
    ||!sha(input.expectedSourceDigest)||!Number.isSafeInteger(input.candidateIndex)||input.candidateIndex<0
    ||!Number.isSafeInteger(input.expectedStartMs)||!Number.isSafeInteger(input.expectedEndMs)||input.expectedStartMs<0
    ||input.expectedEndMs-input.expectedStartMs<(host.imports.asmrMode?.(input.jobId)?3000:6000)||input.expectedEndMs-input.expectedStartMs>15000)fail('input-invalid');
  const result=host.imports.analysis(input.jobId,input.fileId), candidate=result?.result?.candidates?.[input.candidateIndex];
  if(result?.status!=='needs-review'||result.result?.sourceSha256!==input.expectedSourceDigest||!candidate||candidate.status!=='needs-review'
    ||candidate.startMs!==input.expectedStartMs||candidate.endMs!==input.expectedEndMs)fail('stale');
  const root=await realpath(join(host.dataRoot,'voice','originals')),path=join(root,input.expectedSourceDigest),before=await lstat(path),resolved=await realpath(path);
  if(!before.isFile()||before.isSymbolicLink()||!inside(root,resolved)||await fileDigest(resolved)!==input.expectedSourceDigest)fail('source-invalid');
  const pcm=await extract(host.ffmpeg,resolved,input.expectedStartMs,input.expectedEndMs);
  let preview:Buffer;
  if(host.imports.asmrMode?.(input.jobId))preview=wavFromPcm(pcm,input.expectedEndMs-input.expectedStartMs,false);
  else try{const normalized=await createVoiceLoudnessNormalizer({ffmpeg:host.ffmpeg})(wavFromPcm(pcm,input.expectedEndMs-input.expectedStartMs));preview=normalized.wav;}
  catch(error){if(!(error instanceof Error)||error.message!=='voice-candidate-reference-quality')throw error;preview=wavFromPcm(pcm,input.expectedEndMs-input.expectedStartMs,false);}
  const after=await lstat(path),current=host.imports.analysis(input.jobId,input.fileId),now=current?.result?.candidates?.[input.candidateIndex];
  if(!after.isFile()||after.isSymbolicLink()||after.size!==before.size||after.mtimeMs!==before.mtimeMs||await realpath(path)!==resolved||await fileDigest(resolved)!==input.expectedSourceDigest)fail('source-changed');
  if(current?.status!=='needs-review'||current.result?.sourceSha256!==input.expectedSourceDigest||!now||now.status!=='needs-review'||now.startMs!==input.expectedStartMs||now.endMs!==input.expectedEndMs)fail('stale');
  return preview;
}

/** Unknown candidates are admitted only with explicit human confirmation of
 * identity and absence of overlap. Preserves the original and never guesses
 * emotion, transcript, language, or real speaker from acoustic clustering. */
export async function prepareVoiceCandidate<T>(host:CandidateReferenceHost<T>,input:ConfirmedCandidateInput) {
  if(!host||![host.dataRoot,host.ffmpeg].every(v=>typeof v==='string'&&isAbsolute(v))||!host.gate||typeof host.commit!=='function'
    ||!input||!id(input.jobId)||!id(input.fileId)||!id(input.voiceId)||!sha(input.expectedSourceDigest)
    ||!Number.isSafeInteger(input.candidateIndex)||input.candidateIndex<0||!Number.isSafeInteger(input.expectedStartMs)||!Number.isSafeInteger(input.expectedEndMs)
    ||input.expectedStartMs<0||input.expectedEndMs-input.expectedStartMs<(host.imports.asmrMode?.(input.jobId)?3000:6000)||input.expectedEndMs-input.expectedStartMs>15000
    ||input.speakerConfirmed!==true||input.overlapClearConfirmed!==true||typeof input.referenceText!=='string'||input.referenceText.length>2000
    ||!(input.language===undefined||input.language===null||typeof input.language==='string'&&/^[A-Za-z0-9-]{1,35}$/u.test(input.language))
    ||!(input.emotion===null||['neutral','happy','sad','angry'].includes(input.emotion))
    ||!(input.delivery===null||['normal','gentle','whisper'].includes(input.delivery)))fail('input-invalid');
  return host.gate.runMutation(async lease=>{
    const analysis=host.imports.analysis(input.jobId,input.fileId), result=analysis?.result, candidate=result?.candidates?.[input.candidateIndex];
    if(analysis?.status!=='needs-review'||result?.sourceSha256!==input.expectedSourceDigest||!candidate||candidate.status!=='needs-review'
      ||candidate.startMs!==input.expectedStartMs||candidate.endMs!==input.expectedEndMs)fail('stale');
    const root=await realpath(join(host.dataRoot,'voice','originals')),path=join(root,input.expectedSourceDigest),before=await lstat(path),resolved=await realpath(path);
    if(!before.isFile()||before.isSymbolicLink()||!inside(root,resolved)||await fileDigest(resolved)!==input.expectedSourceDigest)fail('source-invalid');
    const pcm=await extract(host.ffmpeg,resolved,input.expectedStartMs,input.expectedEndMs);
    const asmrMode=host.imports.asmrMode?.(input.jobId)===true;
    const normalized=await createVoiceLoudnessNormalizer({ffmpeg:host.ffmpeg,preventBoost:asmrMode})(wavFromPcm(pcm,input.expectedEndMs-input.expectedStartMs,!asmrMode));
    const after=await lstat(path);if(!after.isFile()||after.isSymbolicLink()||after.size!==before.size||after.mtimeMs!==before.mtimeMs||await realpath(path)!==resolved||await fileDigest(resolved)!==input.expectedSourceDigest)fail('source-changed');
    const assets=await VoiceLibraryAssets.open(host.dataRoot),asset=await assets.publishWav(normalized.wav);await assets.verify(asset.digest);
    // Recheck the candidate after all asynchronous work. The source file and
    // current analysis can change while the ffmpeg subprocess is running.
    const current=host.imports.analysis(input.jobId,input.fileId),now=current?.result?.candidates?.[input.candidateIndex];
    if(current?.status!=='needs-review'||current.result?.sourceSha256!==input.expectedSourceDigest||!now||now.status!=='needs-review'||now.startMs!==input.expectedStartMs||now.endMs!==input.expectedEndMs)fail('stale');
    lease.assert();
    const reference:SampleInput={voiceId:input.voiceId,audioDigest:asset.digest,referenceText:input.referenceText.trim(),language:input.language??null,
      emotion:input.emotion,delivery:input.delivery,status:'ready',isDefault:false};
    const key=createHash('sha256').update(JSON.stringify({v:1,jobId:input.jobId,fileId:input.fileId,voiceId:input.voiceId,source:input.expectedSourceDigest,
      start:input.expectedStartMs,end:input.expectedEndMs,audio:asset.digest,emotion:input.emotion,delivery:input.delivery,referenceText:reference.referenceText,...(reference.language===null?{}:{language:reference.language})})).digest('hex');
    const provenance={key,jobId:input.jobId,fileId:input.fileId,sourceDigest:input.expectedSourceDigest,startMs:input.expectedStartMs,endMs:input.expectedEndMs,candidateIndex:input.candidateIndex,report:normalized.report};
    const sample=await host.commit(reference,provenance);lease.assert();
    return {sample,provenance};
  });
}

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {detectSileroActivity,type SileroVadConfig} from './vad-silero.ts';

/** Candidates are proposals; neither VAD nor energy detection identifies a speaker. */
export interface AudioCandidate {
  startMs: number;
  endMs: number;
  speaker: 'unknown';
  overlap: 'unknown';
  expression: 'unknown';
  status: 'needs-review';
}
export interface AudioCandidateScan {
  sourceSha256: string;
  durationMs: number;
  candidates: AudioCandidate[];
  method: 'ffmpeg-silencedetect-v1'|'silero-vad-6.2.3-onnx'|'silero-vad-6.2.3-onnx-cuda-cpu';
  vad?: {modelSha256:string;processorSha256:string;onnxRuntimeVersion?:string;threshold:0.5;thresholdCalibrated:false;overlapDetectionPerformed:false;speakerIdentityVerified:false};
  warnings: string[];
}

const fail = (code: string) => new Error(`voice-candidate-${code}`);
export function isVoiceCandidateMethod(value:unknown):value is AudioCandidateScan['method'] {return value==='ffmpeg-silencedetect-v1'||value==='silero-vad-6.2.3-onnx'||value==='silero-vad-6.2.3-onnx-cuda-cpu';}
async function digest(path: string) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}
export async function runAudioCandidateCommand(command: string, args: string[], timeoutMs: number, maxBytes: number): Promise<{stdout:string; stderr:string}> {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, {shell:false, windowsHide:true, stdio:['ignore','pipe','pipe']});
    let size = 0, settled = false, stopping: Error | undefined;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error);
      else resolve({stdout:Buffer.concat(stdout).toString('utf8'),stderr:Buffer.concat(stderr).toString('utf8')});
    };
    // Keep the caller's task/backup admission until the OS reports that the
    // process is closed, including timeout and output-limit termination.
    const stop = (error: Error) => { if(stopping)return;stopping=error;process.kill(); };
    const timer = setTimeout(() => stop(fail('timeout')), timeoutMs);
    const collect = (list: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) stop(fail('output-limit'));
      else list.push(chunk);
    };
    process.stdout.on('data', collect(stdout));
    process.stderr.on('data', collect(stderr));
    // A spawn failure has no child to wait for. If an already-started process
    // reports an error (for example a failed kill), keep waiting for close so
    // the caller cannot treat an active subprocess as idle.
    process.on('error', () => { if(process.pid===undefined)finish(stopping ?? fail('process-unavailable'));else stopping ??= fail('process-unavailable'); });
    process.on('close', code => finish(stopping ?? (code === 0 ? undefined : fail('process-failed'))));
  });
}

/**
 * Produce bounded reference-window suggestions from pauses. Caller owns path
 * admission and task persistence. No segment is asserted to contain speech,
 * one person, clean audio, or a complete sentence. No source is modified.
 */
export async function scanAudioCandidates(input: {
  asmrMode?:boolean; sourcePath: string; ffmpeg: string; ffprobe: string; timeoutMs?: number; vad?:SileroVadConfig;
}): Promise<AudioCandidateScan> {
  if (![input.sourcePath,input.ffmpeg,input.ffprobe].every(value => typeof value === 'string' && isAbsolute(value))) throw fail('config-invalid');
  const timeout = input.timeoutMs ?? 900_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 3_600_000) throw fail('config-invalid');
  const before = await lstat(input.sourcePath);
  if (!before.isFile() || before.isSymbolicLink() || !before.size) throw fail('source-invalid');
  const path = await realpath(input.sourcePath);
  const sha = await digest(path);
  const probe = await runAudioCandidateCommand(input.ffprobe,['-v','error','-select_streams','a:0','-show_entries','stream=codec_name:format=duration','-of','json',path],30_000,64*1024);
  let seconds = 0;
  try {
    const info = JSON.parse(probe.stdout);
    seconds = Number(info.format?.duration);
    if (!info.streams?.length || !Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) throw new Error();
  } catch { throw fail('audio-invalid'); }
  const warnings = new Set<string>();let method:AudioCandidateScan['method']='ffmpeg-silencedetect-v1';let vad:AudioCandidateScan['vad'];
  let intervals:Array<[number,number]>|undefined;
  if(input.vad){try{
    const proposed=await detectSileroActivity(input.vad,path,Math.round(seconds*1000),timeout);
    const bounded=proposed.intervals.map(([a,b])=>[Math.min(a/1000,seconds),Math.min(b/1000,seconds)] as [number,number]).filter(([a,b])=>b>a);
    if(bounded.length||input.vad.device==='cuda'){method=proposed.method;intervals=bounded;
      vad={modelSha256:proposed.modelSha256,processorSha256:proposed.processorSha256,...(proposed.onnxRuntimeVersion?{onnxRuntimeVersion:proposed.onnxRuntimeVersion}:{}),threshold:proposed.threshold,thresholdCalibrated:false,overlapDetectionPerformed:false,speakerIdentityVerified:false};
      warnings.add('vad-uncalibrated');
    } else warnings.add('vad-empty-fallback');
  }catch(error){const code=error instanceof Error&&/^voice-vad-[a-z-]+$/u.test(error.message)?error.message:'voice-vad-unavailable';if(input.vad.device==='cuda')throw fail(code.slice('voice-'.length));warnings.add(`vad-fallback-${code}`);}}
  if(!intervals){const result = await runAudioCandidateCommand(input.ffmpeg,['-nostdin','-hide_banner','-i',path,'-map','0:a:0','-af','silencedetect=noise=-40dB:d=0.35','-f','null','-'],timeout,4*1024*1024);
  const events: Array<{kind:'start'|'end'; time:number}> = [];
  for (const match of result.stderr.matchAll(/silence_(start|end):\s*(-?\d+(?:\.\d+)?)/gu)) {
    const time = Number(match[2]);
    if (Number.isFinite(time) && time >= 0 && time <= seconds + 0.1) events.push({kind:match[1] as 'start'|'end',time:Math.min(time,seconds)});
  }
  // Group intervals found by the silence filter; these are not speech labels.
  intervals = [];
  let activeStart = 0, silent = false;
  for (const event of events) {
    if (event.kind === 'start' && !silent) {
      if (event.time > activeStart) intervals.push([activeStart,event.time]);
      silent = true;
    } else if (event.kind === 'end' && silent) { activeStart = event.time; silent = false; }
  }
  if (!silent && activeStart < seconds) intervals.push([activeStart,seconds]);
  }
  const candidates: AudioCandidate[] = [];
  let start: number | null = null, end = 0;
  const flush = () => {
    if (start !== null && end-start >= (input.asmrMode?3:6)) candidates.push({startMs:Math.round(start*1000),endMs:Math.round(end*1000),speaker:'unknown',overlap:'unknown',expression:'unknown',status:'needs-review'});
    else if (start !== null) warnings.add('short-active-interval');
    start = null;
  };
  for (const [a,b] of intervals) {
    if (b-a > 15) {
      flush();
      warnings.add('long-active-interval-split');
      // Partition evenly so the last window is not discarded as a <6s tail.
      // Boundaries inside a continuous interval can cut words or speakers.
      const count = Math.ceil((b-a)/15);
      for (let index=0; index<count; index++) {
        start = a + (b-a)*index/count;
        end = a + (b-a)*(index+1)/count;
        flush();
      }
      continue;
    }
    if (start !== null && b-start > 15) flush();
    if (start === null) start = a;
    end = b;
  }
  flush();
  if (!intervals.length) warnings.add('no-active-interval');
  const after = await lstat(input.sourcePath);
  if (!after.isFile() || after.isSymbolicLink() || before.size !== after.size || before.mtimeMs !== after.mtimeMs || await realpath(input.sourcePath) !== path || await digest(path) !== sha) throw fail('source-changed');
  return {sourceSha256:sha,durationMs:Math.round(seconds*1000),candidates,method,...(vad?{vad}:{}),warnings:[...warnings]};
}

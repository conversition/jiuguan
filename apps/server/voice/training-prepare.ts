import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { preflightVoiceTraining, type TrainingResources, type TrainingSource } from './training-preflight.ts';

/** Host-owned paths and attestations, never raw request paths. Not a training job. */
export interface TrainingPrepareConfig { dataRoot: string; sourceRoot: string; ffmpeg: string; ffprobe: string }
export interface TrainingPrepareSource extends TrainingSource { relativePath: string }
const inside = (root: string, path: string) => { const r = relative(root,path); return !!r && r !== '..' && !r.startsWith('..'+sep) && !isAbsolute(r); };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const run = (file: string, args: string[]) => new Promise<string>((ok, fail) => {
  execFile(file,args,{windowsHide:true,timeout:180_000,maxBuffer:1024*1024,encoding:'utf8'},
    (e, stdout) => e ? fail(new Error('training-audio-process-failed')) : ok(stdout));
});
async function duration(file: string, ffprobe: string): Promise<number> {
  let seconds: number;
  try { const value = JSON.parse(await run(ffprobe,['-v','error','-show_entries','format=duration','-of','json',file])); seconds = Number(value?.format?.duration); }
  catch { throw new Error('training-audio-invalid'); }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) throw new Error('training-audio-invalid');
  return Math.round(seconds * 1000);
}

/**
 * Materialize a verified, isolated snapshot. Authorization, speaker and transcript
 * attestations must be established by the host before invoking this function.
 * Originals and event recordings are never modified. No trainer is launched.
 */
export async function prepareVoiceTraining(config: TrainingPrepareConfig, sources: readonly TrainingPrepareSource[], resources: TrainingResources) {
  if (![config.dataRoot,config.sourceRoot,config.ffmpeg,config.ffprobe].every(isAbsolute)) throw new Error('training-config-invalid');
  const plan = preflightVoiceTraining(sources,resources);
  if (plan.status !== 'ready-to-prepare') return { status:'blocked' as const, reasons:plan.reasons };
  const dataRoot=await realpath(config.dataRoot), sourceRoot=await realpath(config.sourceRoot);
  const voice=join(dataRoot,'voice'); await mkdir(voice,{recursive:true});
  if ((await lstat(voice)).isSymbolicLink() || !inside(dataRoot,await realpath(voice))) throw new Error('training-storage-invalid');
  const root=join(voice,'training'); await mkdir(root,{recursive:true});
  if ((await lstat(root)).isSymbolicLink() || !inside(voice,await realpath(root))) throw new Error('training-storage-invalid');
  const temp=await mkdtemp(join(root,'.prepare-')); const jobId=randomUUID();
  try {
    const snapshots=new Map<string,string>();
    for (const s of sources.filter(x => plan.train.some(y => y.sourceId===x.id) || plan.holdout.some(y => y.sourceId===x.id))) {
      if (!s.relativePath || isAbsolute(s.relativePath) || s.relativePath.split(/[\\/]/u).some(x=>x==='..')) throw new Error('training-source-invalid');
      const path=await realpath(resolve(sourceRoot,s.relativePath));
      if (!inside(sourceRoot,path)) throw new Error('training-source-invalid');
      const info=await stat(path); if (!info.isFile() || info.size===0 || info.size>128*1024*1024) throw new Error('training-source-invalid');
      const bytes=await readFile(path);
      if (bytes.length!==info.size || sha(bytes)!==s.digest.replace(/^sha256:/u,'')) throw new Error('training-source-changed');
      const snapshot=join(temp,`source-${snapshots.size}.bin`); await writeFile(snapshot,bytes,{flag:'wx'});
      if (Math.abs(await duration(snapshot,config.ffprobe)-s.durationMs)>200) throw new Error('training-duration-changed');
      snapshots.set(s.id,snapshot);
    }
    const manifest: {set:string;file:string;sourceId:string;startMs:number;endMs:number;sha256:string}[]=[];
    for (const set of ['train','holdout'] as const) {
      await mkdir(join(temp,set));
      for (const [i,part] of plan[set].entries()) {
        const input=snapshots.get(part.sourceId); if (!input) throw new Error('training-source-invalid');
        const name=`${String(i).padStart(5,'0')}.wav`, output=join(temp,set,name);
        await run(config.ffmpeg,['-nostdin','-v','error','-ss',String(part.startMs/1000),'-i',input,'-t',String((part.endMs-part.startMs)/1000),'-map','0:a:0','-map_metadata','-1','-ac','1','-ar','40000','-c:a','pcm_s16le','-n',output]);
        if (Math.abs(await duration(output,config.ffprobe)-(part.endMs-part.startMs))>250) throw new Error('training-output-invalid');
        manifest.push({set,file:`${set}/${name}`,...part,sha256:sha(await readFile(output))});
      }
    }
    // Source snapshots are temporary; published dataset contains only separated slices.
    for (const path of snapshots.values()) await rm(path);
    await writeFile(join(temp,'manifest.json'),JSON.stringify({version:1,jobId,files:manifest,events:plan.events,excludedSpeech:plan.excludedSpeech,gapMs:plan.gapMs},null,2),{flag:'wx'});
    await rename(temp,join(root,jobId));
    return {status:'prepared' as const, jobId, files:manifest.length, events:plan.events, excludedSpeech:plan.excludedSpeech};
  } finally { await rm(temp,{recursive:true,force:true}); }
}

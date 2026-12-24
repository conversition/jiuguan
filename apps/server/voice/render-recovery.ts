import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {validWav} from './backend.ts';
import {joinVoiceWavWithTimeline} from './text.ts';
import {readVoicePlaybackTimeline,validateVoicePlaybackTimeline} from './playback-timeline.ts';
import {deriveRenderV10Groups} from './render-v10.ts';
import {readVoiceWavChunks} from './wav-chunks.ts';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const audioHash=(wav:Buffer)=>hash(wav.toString('base64'));
const maxBytes=128*1024*1024;
const segmentName=(job:string,index:number,key:string)=>`${job}-segment-${index}-${key.slice(0,16)}.wav`;
function regular(path:string,limit:number){
  const file=lstatSync(path);
  return file.isFile()&&!file.isSymbolicLink()&&file.nlink===1&&file.size>=44&&file.size<=limit;
}
export function mixAvailable(root:string,assetId:string){
  if(!/^audio_[a-f0-9]{32}$/.test(assetId))return false;
  try{return regular(join(root,'renders',assetId+'.wav'),maxBytes);}
  catch{return false;}
}
function publish(path:string,bytes:Buffer){
  const tmp=path+'.'+randomUUID()+'.tmp';
  try{writeFileSync(tmp,bytes,{flag:'wx'});renameSync(tmp,path);}
  finally{try{unlinkSync(tmp);}catch{/* already published */}}
}
function readSegment(root:string,job:string,index:number,key:string,row:Record<string,unknown>){
  const name=segmentName(job,index,key);
  if(!/^[a-zA-Z0-9_-]+$/.test(job)||row.filename!==name||!/^[a-f0-9]{64}$/.test(key))return;
  const path=join(root,'renders',name);
  if(!regular(path,10*1024*1024)||realpathSync(path)!==join(realpathSync(root),'renders',name))return;
  const bytes=readFileSync(path);
  if(validWav(bytes)&&row.audio_digest===audioHash(bytes))return bytes;
}

// Use the unfinished segment's slot so normal session deletion and backup rules
// still apply. A separate key prevents a pre-conversion WAV from being played.
export function rvcCheckpoint(db:DatabaseSync,root:string,job:string,index:number,segmentKey:string){
  const key=hash('rvc-input-v1:'+segmentKey),name=segmentName(job,index,key),path=join(root,'renders',name);
  return {
    read(){
      const row=db.prepare('SELECT filename,audio_digest FROM voice_segments WHERE job_id=? AND segment_index=? AND text_digest=?').get(job,index,key);
      try{return row?readSegment(root,job,index,key,row):undefined;}
      catch{return;}
    },
    save(bytes:Buffer){
      if(!/^vjob_[a-zA-Z0-9_-]+$/.test(job)||!validWav(bytes))throw Error('voice-output-invalid');
      publish(path,bytes);
      db.prepare('INSERT OR REPLACE INTO voice_segments(job_id,segment_index,text_digest,audio_digest,filename) VALUES(?,?,?,?,?)')
        .run(job,index,key,audioHash(bytes),name);
    },
    clear(){try{unlinkSync(path);}catch{/* already removed */}},
  };
}

// A lost mix can be recovered offline. Never request synthesis or alter
// segment identity, feedback timing or a newer version's pointer on this path.
export async function restoreVoiceMix(db:DatabaseSync,root:string,job:string,assetId:string,
  finalize:((input:{jobId:string;wav:Buffer})=>Promise<Buffer>)|undefined,stillCurrent:()=>Promise<boolean>){
  if(assetId!=='audio_'+hash(job).slice(0,32)||lstatSync(root).isSymbolicLink()||lstatSync(join(root,'renders')).isSymbolicLink())return false;
  const file=join(root,'renders',assetId+'.wav');
  if(lstatSync(file,{throwIfNoEntry:false}))return false;
  const source=db.prepare("SELECT voice_id,plan_json,plan_digest,cast_json FROM voice_jobs WHERE id=? AND status='ready' AND render_version=10 AND asset_id=?")
    .get(job,assetId);
  if(!source||typeof source.plan_json!=='string'||hash(source.plan_json)!==source.plan_digest)return false;
  const timeline=readVoicePlaybackTimeline(db,job);
  if(!timeline||timeline.assetId!==assetId)return false;
  validateVoicePlaybackTimeline(db,timeline);
  const groups=deriveRenderV10Groups(JSON.parse(source.plan_json),JSON.parse(String(source.cast_json)),String(source.voice_id));
  const pauses=groups.flatMap(g=>g.segments.map(s=>s.pauseAfterMs));
  if(pauses.length!==timeline.segments.length)return false;
  const segment=db.prepare('SELECT filename,text_digest,audio_digest FROM voice_segments WHERE job_id=? AND segment_index=?');
  const buffers:Buffer[]=[];
  let size=0;
  for(const {segmentIndex:i} of timeline.segments){
    const row=segment.get(job,i);
    const bytes=row&&readSegment(root,job,i,String(row.text_digest),row);
    if(!bytes||(size+=bytes.length)>maxBytes)return false;
    buffers.push(bytes);
  }
  const joined=joinVoiceWavWithTimeline(buffers,pauses);
  if(joined.sampleRate!==timeline.sampleRate||joined.segments.some((s,i)=>
    s.startFrame!==timeline.segments[i]!.startFrame||s.endFrame!==timeline.segments[i]!.endFrame))return false;
  const expected=db.prepare("SELECT asset_digest FROM voice_reading_renders WHERE job_id=? AND asset_id=? AND state='ready'").get(job,assetId);
  const wav=finalize?await finalize({jobId:job,wav:joined.wav}):joined.wav;
  if(wav.length>maxBytes||expected&&audioHash(wav)!==expected.asset_digest)return false;
  const chunks=readVoiceWavChunks(wav);
  if(chunks.format.readUInt32LE(4)!==timeline.sampleRate||chunks.data.length!==timeline.totalFrames*chunks.format.readUInt16LE(12))return false;
  if(!await stillCurrent()||!db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND status='ready' AND asset_id=?").get(job,assetId))return false;
  if(lstatSync(file,{throwIfNoEntry:false}))return false;
  publish(file,wav);
  return true;
}

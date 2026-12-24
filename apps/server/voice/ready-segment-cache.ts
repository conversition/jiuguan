import {createHash} from 'node:crypto';
import {closeSync,lstatSync,openSync,readFileSync,readSync,realpathSync,unlinkSync} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';
import type {ServerProcessLock} from '../process-lock.ts';

const token=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const sha=/^[a-f0-9]{64}$/u;
const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};
const invalid=():never=>{throw new Error('voice-cache-unavailable');};
const wav=(data:Buffer,limit:number)=>data.length>=44&&data.length<=limit&&data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WAVE'&&data.readUInt32LE(4)+8===data.length;
type Segment={segment_index:number;text_digest:string;audio_digest:string;filename:string};

/** Operate only under the host's exclusive server process lock; `gate` must be
 * the same gate used for voice backup. These calls are synchronous so a ready
 * job cannot change state between checking it and unlinking its cache files.
 * Never removes segment DB rows, final assets, originals, or reference audio. */
export class ReadySegmentCache {
  constructor(private readonly db:DatabaseSync,private readonly dataRoot:string,private readonly gate:VoiceSnapshotGate,private readonly processLock:ServerProcessLock) {
    if(!isAbsolute(dataRoot))invalid();
  }
  private inspect(jobId:string) {
    this.processLock.assertOwned();
    if(realpathSync(this.processLock.dataDir)!==realpathSync(this.dataRoot))return invalid();
    if(!token.test(jobId))return invalid();
    const job=this.db.prepare('SELECT status,asset_id FROM voice_jobs WHERE id=?').get(jobId) as {status:string;asset_id:string|null}|undefined;
    if(!job||job.status!=='ready'||job.asset_id!==`audio_${digest(jobId).slice(0,32)}`)return invalid();
    const data=realpathSync(this.dataRoot),voicePath=join(data,'voice'),voiceInfo=lstatSync(voicePath),voice=realpathSync(voicePath),rendersPath=join(voice,'renders'),rendersInfo=lstatSync(rendersPath),renders=realpathSync(rendersPath);
    if(!voiceInfo.isDirectory()||voiceInfo.isSymbolicLink()||!inside(data,voice)||!rendersInfo.isDirectory()||rendersInfo.isSymbolicLink()||!inside(voice,renders))return invalid();
    const finalPath=join(renders,`${job.asset_id}.wav`),finalStat=lstatSync(finalPath),finalReal=realpathSync(finalPath);
    if(!finalStat.isFile()||finalStat.isSymbolicLink()||finalStat.size<44||finalStat.size>128*1024*1024||!inside(renders,finalReal))return invalid();
    const header=Buffer.alloc(12),fd=openSync(finalPath,'r');let read=0;
    try{read=readSync(fd,header,0,header.length,0);}finally{closeSync(fd);}
    if(read!==12||header.toString('ascii',0,4)!=='RIFF'||header.toString('ascii',8,12)!=='WAVE'||header.readUInt32LE(4)+8!==finalStat.size)return invalid();
    const rows=this.db.prepare('SELECT segment_index,text_digest,audio_digest,filename FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(jobId) as unknown as Segment[];
    // This synchronous operation cannot monopolize the HTTP event loop for an
    // unbounded recording. Large jobs need a separately fenced paged design.
    if(!rows.length||rows.length>256)return invalid();
    const found:Array<{filename:string;bytes:number;stamp:string}>=[];
    let checkedBytes=0;
    for(const row of rows){
      if(!Number.isSafeInteger(row.segment_index)||row.segment_index<0||!sha.test(row.text_digest)||!sha.test(row.audio_digest)||row.filename!==`${jobId}-segment-${row.segment_index}-${row.text_digest.slice(0,16)}.wav`)return invalid();
      const path=join(renders,row.filename);let st:ReturnType<typeof lstatSync>;
      try{st=lstatSync(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')continue;throw e;}
      if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||!inside(renders,realpathSync(path))||st.size>10*1024*1024)return invalid();
      checkedBytes+=st.size;if(checkedBytes>64*1024*1024)return invalid();
      const data=readFileSync(path);
      if(!wav(data,10*1024*1024)||digest(data.toString('base64'))!==row.audio_digest)return invalid();
      found.push({filename:row.filename,bytes:st.size,stamp:`${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`});
    }
    const bytes=found.reduce((sum,item)=>sum+item.bytes,0);
    if(!Number.isSafeInteger(bytes))return invalid();
    const receipt=digest(JSON.stringify({jobId,asset:job.asset_id,final:`${finalStat.dev}:${finalStat.ino}:${finalStat.size}:${finalStat.mtimeMs}:${finalStat.ctimeMs}`,found}));
    return {jobId,files:found.length,bytes,receipt,renders,found};
  }
  preview(jobId:string){const {files,bytes,receipt}=this.inspect(jobId);return {jobId,files,bytes,receipt,scope:'ready-job-segment-cache' as const};}
  clean(jobId:string,receipt:string){
    if(!sha.test(receipt))return invalid();
    const lease=this.gate.beginMutation();
    try{
      const current=this.inspect(jobId);if(current.receipt!==receipt)throw new Error('voice-cache-changed');
      let files=0,bytes=0;
      for(const item of current.found){lease.assert();unlinkSync(join(current.renders,item.filename));files++;bytes+=item.bytes;}
      return {jobId,files,bytes,scope:'ready-job-segment-cache' as const};
    } finally {lease.release();}
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, realpath, link, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { readVoiceWavChunks } from './wav-chunks.ts';

/** Immutable references only. The caller owns authorization and snapshot
 * coordination; no method removes an already published reference. */
const inside = (root:string,path:string) => {const r=relative(root,path);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
const digestPattern=/^[a-f0-9]{64}$/u;
const fail=(code:string):never=>{throw new Error(`voice-asset-${code}`);};
async function ensureDir(parent:string,name:string) {
  const path=join(parent,name);await mkdir(path,{recursive:true});const info=await lstat(path),actual=await realpath(path);
  if(!info.isDirectory()||info.isSymbolicLink()||!inside(parent,actual))fail('storage-invalid');return actual;
}
async function hashFile(path:string) {const hash=createHash('sha256');let size=0;for await(const chunk of createReadStream(path)){hash.update(chunk as Buffer);size+=(chunk as Buffer).length;}return {digest:hash.digest('hex'),size};}

export class VoiceLibraryAssets {
  private constructor(private readonly root:string) {}
  static async open(dataRoot:string) {
    if(!isAbsolute(dataRoot))fail('storage-invalid');
    const data=await realpath(dataRoot),voice=await ensureDir(data,'voice'),sources=await ensureDir(voice,'sources');
    return new VoiceLibraryAssets(await ensureDir(sources,'library'));
  }
  /** A short engine reference, not a raw long-form upload. Originals remain
   * separate. Fixed content paths make duplicate publication idempotent. */
  async publishWav(bytes:Buffer) {
    if(!Buffer.isBuffer(bytes)||bytes.length<44||bytes.length>10*1024*1024||bytes.toString('ascii',0,4)!=='RIFF'
      ||bytes.toString('ascii',8,12)!=='WAVE'||bytes.readUInt32LE(4)+8!==bytes.length)fail('wav-invalid');
    try {
      const {format,data}=readVoiceWavChunks(bytes);
      const encoding=format.readUInt16LE(0),channels=format.readUInt16LE(2),rate=format.readUInt32LE(4),align=format.readUInt16LE(12),bits=format.readUInt16LE(14);
      if(!((encoding===1&&bits===16)||(encoding===3&&bits===32))||channels<1||channels>8||rate<8000||rate>192000
        ||align!==channels*bits/8||format.readUInt32LE(8)!==rate*align||data.length%align!==0)fail('wav-invalid');
    } catch {fail('wav-invalid');}
    const digest=createHash('sha256').update(bytes).digest('hex'),target=join(this.root,`${digest}.wav`),temp=join(this.root,`.${randomUUID()}.tmp`);
    try {
      const handle=await open(temp,'wx');
      try {await handle.writeFile(bytes);await handle.sync();} finally {await handle.close();}
      try {await link(temp,target);} catch(error) {
        if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
      }
      await this.verify(digest);
      return {digest,bytes:bytes.length};
    } finally {try {await unlink(temp);} catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
  }
  async verify(digest:string) {
    if(!digestPattern.test(digest))fail('digest-invalid');
    const path=join(this.root,`${digest}.wav`),stat=await lstat(path),resolved=await realpath(path);
    if(!stat.isFile()||stat.isSymbolicLink()||!inside(this.root,resolved)||stat.size<44||stat.size>10*1024*1024)fail('storage-invalid');
    const result=await hashFile(resolved);if(result.digest!==digest||result.size!==stat.size)fail('digest-mismatch');
    return {path:resolved,digest,size:result.size};
  }
}

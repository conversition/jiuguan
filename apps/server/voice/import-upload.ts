import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, link, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

/** This module owns staged uploads only. The HTTP host supplies authorization,
 * streaming request limits, job/file counts, per-user quota, concurrency, and
 * import job lifecycle separately. A process crash may leave dot-prefixed temp
 * files; they are never considered received chunks. Host garbage collection
 * may remove them only after fencing all writers for the import generation.
 * Root and ancestors must be controlled by the host: checks reject existing
 * symlinks/junctions but cannot protect against a concurrent local attacker
 * replacing directory ancestors between path checks and file operations. */
export interface UploadFileSpec { jobId: string; fileId: string; relativePath: string; bytes: number; chunkSize: number }
const id = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(s);
const shaPattern = /^[a-f0-9]{64}$/u;
const fail = (suffix:string): never => { throw new Error(`voice-upload-${suffix}`); };
const inside = (root:string,path:string) => {const r=relative(root,path);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
const validateRelative = (value:unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 2048
  && !value.includes('\0') && !isAbsolute(value) && !/^[A-Za-z]:/u.test(value)
  && value.split(/[\\/]/u).every(part => !!part && part !== '.' && part !== '..' && !part.includes(':'));
const existsError = (e:unknown) => !!e && typeof e === 'object' && 'code' in e && (e as NodeJS.ErrnoException).code === 'EEXIST';
async function digestFile(path:string) { const h=createHash('sha256'); let bytes=0; for await (const part of createReadStream(path)) { h.update(part as Buffer); bytes+=(part as Buffer).length; } return {digest:h.digest('hex'),bytes}; }
async function safeDir(parent:string,name:string) {
  const path=join(parent,name); await mkdir(path,{recursive:true});
  const info=await lstat(path); const actual=await realpath(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !inside(parent,actual)) fail('storage-invalid');
  return actual;
}
async function remove(path:string) { try { await unlink(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
async function writeAll(handle:Awaited<ReturnType<typeof open>>, part:Uint8Array) {
  let offset=0; while(offset<part.byteLength) {const result=await handle.write(part,offset,part.byteLength-offset,null);if(!result.bytesWritten) fail('write-failed');offset+=result.bytesWritten;}
}

export class VoiceUploadStore {
  private readonly verifiedOriginals=new Map<string,string>();
  private constructor(private readonly root:string, private readonly originals:string) {}
  private async verifiedOriginal(digest:string,bytes:number) {
    if(!shaPattern.test(digest))fail('digest-invalid');
    const path=join(this.originals,digest),before=await lstat(path);
    if(!before.isFile()||before.isSymbolicLink()||before.size!==bytes)fail('storage-invalid');
    const stamp=(s:typeof before)=>`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    const version=stamp(before);
    if(this.verifiedOriginals.get(digest)!==version){
      const actual=await digestFile(path),after=await lstat(path);
      if(actual.digest!==digest||actual.bytes!==bytes||stamp(after)!==version)fail('storage-invalid');
      this.verifiedOriginals.set(digest,version);
    }
    return path;
  }
  static async open(dataRoot:string) {
    if (!isAbsolute(dataRoot)) fail('storage-invalid');
    const data=await realpath(dataRoot), voice=await safeDir(data,'voice');
    return new VoiceUploadStore(await safeDir(voice,'upload-staging'),await safeDir(voice,'originals'));
  }
  private validate(spec:UploadFileSpec) {
    if (!spec || !id(spec.jobId) || !id(spec.fileId) || !validateRelative(spec.relativePath)
      || !Number.isSafeInteger(spec.bytes) || spec.bytes <= 0 || !Number.isSafeInteger(spec.chunkSize)
      || spec.chunkSize < 1 || spec.chunkSize > 8*1024*1024 || Math.ceil(spec.bytes/spec.chunkSize)>1_000_000) fail('spec-invalid');
  }
  private async folder(spec:Pick<UploadFileSpec,'jobId'|'fileId'>) {
    if (!id(spec.jobId) || !id(spec.fileId)) fail('spec-invalid');
    return safeDir(await safeDir(this.root,spec.jobId),spec.fileId);
  }
  async register(spec:UploadFileSpec) {
    this.validate(spec); const dir=await this.folder(spec), path=join(dir,'spec.json');
    const canonical=JSON.stringify({jobId:spec.jobId,fileId:spec.fileId,relativePath:spec.relativePath.replaceAll('\\','/'),bytes:spec.bytes,chunkSize:spec.chunkSize});
    const temp=join(dir,`.spec-${randomUUID()}`);
    try {
      const handle=await open(temp,'wx'); try {await handle.writeFile(canonical); await handle.sync();} finally {await handle.close();}
      try {await link(temp,path);} catch(e) {if (!existsError(e)) throw e;const existing=await lstat(path);if(!existing.isFile()||existing.isSymbolicLink()||existing.size>4096)fail('storage-invalid');if ((await readFile(path,'utf8'))!==canonical) fail('spec-conflict');}
    } finally {await remove(temp);}
  }
  private async spec(jobId:string,fileId:string) {
    const dir=await this.folder({jobId,fileId}); let parsed:UploadFileSpec;
    try {const stat=await lstat(join(dir,'spec.json'));if (!stat.isFile()||stat.isSymbolicLink()||stat.size>4096) fail('storage-invalid');parsed=JSON.parse(await readFile(join(dir,'spec.json'),'utf8'));} catch {return fail('file-not-registered');}
    this.validate(parsed); if(parsed.jobId!==jobId||parsed.fileId!==fileId) fail('storage-invalid'); return {dir,spec:parsed};
  }
  /** Page over received chunks, verifying contents so an interrupted or
   * tampered staging directory never claims a different digest. */
  async listChunks(jobId:string,fileId:string,start=0,limit=100) {
    const {dir,spec}=await this.spec(jobId,fileId), count=Math.ceil(spec.bytes/spec.chunkSize);
    if(!Number.isSafeInteger(start)||start<0||start>count||!Number.isSafeInteger(limit)||limit<1||limit>200) fail('page-invalid');
    const chunks:Array<{index:number;bytes:number;digest:string}>=[];const end=Math.min(count,start+limit);
    for(let index=start;index<end;index++) {
      const path=join(dir,`chunk-${index}`);let info;
      try {info=await lstat(path);} catch(e) {if ((e as NodeJS.ErrnoException).code==='ENOENT') continue;throw e;}
      if(!info.isFile()||info.isSymbolicLink()||info.size!==Math.min(spec.chunkSize,spec.bytes-index*spec.chunkSize)) fail('storage-invalid');
      chunks.push({index,...await digestFile(path)});
    }
    return {chunks,nextIndex:end<count?end:null,totalChunks:count};
  }
  /** Completed originals can answer resume checks after staged chunks were
   * reclaimed. Read the actual bytes, never trust an unverified digest. */
  async listCompletedChunks(jobId:string,fileId:string,digest:string,start=0,limit=100) {
    if(!shaPattern.test(digest)) fail('digest-invalid');
    const {spec}=await this.spec(jobId,fileId), count=Math.ceil(spec.bytes/spec.chunkSize);
    if(!Number.isSafeInteger(start)||start<0||start>count||!Number.isSafeInteger(limit)||limit<1||limit>200) fail('page-invalid');
    const file=await this.verifiedOriginal(digest,spec.bytes);
    const chunks:Array<{index:number;bytes:number;digest:string}>=[],end=Math.min(count,start+limit);
    for(let index=start;index<end;index++) {
      const offset=index*spec.chunkSize,size=Math.min(spec.chunkSize,spec.bytes-offset),h=createHash('sha256');let bytes=0;
      for await(const part of createReadStream(file,{start:offset,end:offset+size-1})){h.update(part as Buffer);bytes+=(part as Buffer).length;}
      if(bytes!==size)fail('storage-invalid');chunks.push({index,bytes,digest:h.digest('hex')});
    }
    return {chunks,nextIndex:end<count?end:null,totalChunks:count};
  }
  /** Called only after the durable completion receipt has been committed.
   * Never recurse or follow entries; a crash midway is safe to retry. */
  async reclaimChunks(jobId:string,fileId:string,digest:string) {
    const {spec}=await this.spec(jobId,fileId);await this.verifiedOriginal(digest,spec.bytes);
    let start=0,reclaimed=0;
    for(;;){const page=await this.reclaimChunksPage(jobId,fileId,digest,start,64,()=>{});reclaimed+=page.bytes;if(page.nextIndex===null)return reclaimed;start=page.nextIndex;}
  }
  /** Bounded replay of completed-upload cleanup. The caller holds the same
   * data-root process lock and snapshot mutation lease used by uploads. */
  async reclaimChunksPage(jobId:string,fileId:string,digest:string,start:number,limit:number,assertCurrent:()=>void) {
    const {dir,spec}=await this.spec(jobId,fileId),count=Math.ceil(spec.bytes/spec.chunkSize);
    if(!Number.isSafeInteger(start)||start<0||start>count||!Number.isSafeInteger(limit)||limit<1||limit>64||typeof assertCurrent!=='function')fail('page-invalid');
    const end=Math.min(count,start+limit),found:Array<{path:string;size:number}>=[];
    for(let index=start;index<end;index++) {
      const path=join(dir,`chunk-${index}`);let stat;
      try {stat=await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      if(!stat.isFile()||stat.isSymbolicLink())fail('storage-invalid');
      found.push({path,size:stat.size});
    }
    let bytes=0;if(found.length){assertCurrent();await this.verifiedOriginal(digest,spec.bytes);assertCurrent();
      for(const item of found){assertCurrent();const stat=await lstat(item.path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==item.size)fail('storage-invalid');assertCurrent();await unlink(item.path);bytes+=item.size;}}
    return {bytes,files:found.length,nextIndex:end<count?end:null};
  }
  /** Caller must hold the per-file lock and prove no completed original is
   * being modified. Only staged chunk files are unlinked; spec is retained. */
  async discardIncompleteChunks(jobId:string,fileId:string){
    const {dir,spec}=await this.spec(jobId,fileId);
    for(let index=0;index<Math.ceil(spec.bytes/spec.chunkSize);index++){
      const path=join(dir,`chunk-${index}`);let stat;
      try{stat=await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      if(!stat.isFile()||stat.isSymbolicLink())fail('storage-invalid');await unlink(path);
    }
  }
  async putChunk(jobId:string,fileId:string,index:number,expectedDigest:string,source:AsyncIterable<Uint8Array>) {
    const {dir,spec}=await this.spec(jobId,fileId), count=Math.ceil(spec.bytes/spec.chunkSize);
    if (!Number.isSafeInteger(index)||index<0||index>=count||!shaPattern.test(expectedDigest)) fail('chunk-invalid');
    const expectedBytes=Math.min(spec.chunkSize,spec.bytes-index*spec.chunkSize), final=join(dir,`chunk-${index}`), temp=join(dir,`.chunk-${randomUUID()}`);
    const h=createHash('sha256'); let length=0;
    const handle=await open(temp,'wx');
    try {
      for await (const part of source) {
        if (!(part instanceof Uint8Array)) fail('chunk-invalid'); length+=part.byteLength;
        if(length>expectedBytes) fail('chunk-length'); h.update(part);
        await writeAll(handle,part);
      }
      if(length!==expectedBytes || h.digest('hex')!==expectedDigest) fail('chunk-digest');
      await handle.sync(); await handle.close();
      try {await link(temp,final);} catch(e) {
        if(!existsError(e)) throw e;
        const info=await lstat(final); if(!info.isFile()||info.isSymbolicLink()) fail('storage-invalid');
        const prior=await digestFile(final); if(prior.bytes!==length||prior.digest!==expectedDigest) fail('chunk-conflict');
      }
      return {index,bytes:length,digest:expectedDigest};
    } finally {await handle.close();await remove(temp);}
  }
  async complete(jobId:string,fileId:string,expectedDigest?:string,expectedChunkFingerprint?:string) {
    if(expectedDigest !== undefined && !shaPattern.test(expectedDigest)) fail('digest-invalid');
    if(expectedChunkFingerprint !== undefined && !shaPattern.test(expectedChunkFingerprint)) fail('digest-invalid');
    const {dir,spec}=await this.spec(jobId,fileId), temp=join(this.originals,`.upload-${randomUUID()}`);
    const output=await open(temp,'wx');
    const hash=createHash('sha256'),fingerprint=createHash('sha256');let bytes=0;
    try {
      for(let index=0;index<Math.ceil(spec.bytes/spec.chunkSize);index++) {
        const path=join(dir,`chunk-${index}`); let info;
        try {info=await lstat(path);} catch {return fail('chunk-missing');}
        const expectedBytes=Math.min(spec.chunkSize,spec.bytes-index*spec.chunkSize);
        if (!info.isFile()||info.isSymbolicLink()||info.size!==expectedBytes) fail('chunk-invalid');
        const chunkHash=createHash('sha256');for await(const part of createReadStream(path)) {const piece=part as Buffer;bytes+=piece.length;hash.update(piece);chunkHash.update(piece);await writeAll(output,piece);}fingerprint.update(chunkHash.digest());
      }
      const actualDigest=hash.digest('hex');
      if(bytes!==spec.bytes||(expectedDigest !== undefined && actualDigest!==expectedDigest)||(expectedChunkFingerprint!==undefined&&fingerprint.digest('hex')!==expectedChunkFingerprint)) fail('digest-mismatch');
      await output.sync(); await output.close();
      const final=join(this.originals,actualDigest);
      try {await link(temp,final);} catch(e) {if(!existsError(e))throw e;const info=await lstat(final);if(!info.isFile()||info.isSymbolicLink())fail('storage-invalid');const old=await digestFile(final);if(old.bytes!==bytes||old.digest!==actualDigest)fail('storage-invalid');}
      return {digest:actualDigest,bytes,relativePath:spec.relativePath};
    } finally {await output.close();await remove(temp);}
  }
}

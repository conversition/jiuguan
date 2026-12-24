import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { createVoiceLoudnessNormalizer } from './loudness.ts';

export interface VoiceFolderFile { id:string; name:string; bytes:number; durationSeconds:number }
export interface VoiceFolderScan { id:string; sourceRoot:string; status:'scanning'|'ready'|'failed'|'interrupted'; files:VoiceFolderFile[]; createdAt:number; errorCode?:string }
type Source = VoiceFolderFile & { relativePath:string; sha256:string; mtimeMs:number };
type StoredScan = Omit<VoiceFolderScan,'files'> & {files:Source[]};
const audioExtensions = new Set(['.wav','.mp3','.flac','.m4a','.ogg','.opus','.aac','.aif','.aiff','.wma']);
const inside = (root:string,path:string) => {const r=relative(root,path);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
const code = (value:string) => new Error(`voice-folder-${value}`);
const scanIdPattern=/^folder_[a-f0-9]{32}$/u, fileIdPattern=/^file_[a-f0-9]{32}$/u;
const sha = async (path:string) => {const hash=createHash('sha256');for await(const piece of createReadStream(path)) hash.update(piece);return hash.digest('hex');};
const run = (file:string,args:string[],maxBuffer:number,timeout=30_000):Promise<Buffer> => new Promise((resolve,reject)=>{
  execFile(file,args,{encoding:'buffer',maxBuffer,timeout,windowsHide:true,shell:false},(error,out)=>error?reject(code('audio-process-failed')):resolve(out));
});

/** Local operator API only. Scans metadata on CPU; never starts a trainer or GPU model. */
export class VoiceFolderSources {
  readonly #root:string; readonly #statePath:string; readonly #ffmpeg:string; readonly #ffprobe:string;
  readonly #normalize:ReturnType<typeof createVoiceLoudnessNormalizer>;
  #scans:StoredScan[]=[]; #busy=false; #extracting=false;
  constructor(config:{dataRoot:string;ffmpeg:string;ffprobe:string}) {
    if(![config.dataRoot,config.ffmpeg,config.ffprobe].every(isAbsolute)) throw code('config-invalid');
    const data=realpathSync(config.dataRoot),voice=join(data,'voice');mkdirSync(voice,{recursive:true});
    if(lstatSync(voice).isSymbolicLink()||!inside(data,realpathSync(voice)))throw code('storage-invalid');
    this.#root=join(voice,'folder-sources');mkdirSync(this.#root,{recursive:true});
    if(lstatSync(this.#root).isSymbolicLink()||!inside(voice,realpathSync(this.#root)))throw code('storage-invalid');
    this.#statePath=join(this.#root,'state.json');this.#ffmpeg=config.ffmpeg;this.#ffprobe=config.ffprobe;
    this.#normalize=createVoiceLoudnessNormalizer({ffmpeg:config.ffmpeg});
    if(existsSync(this.#statePath)) {
      if(lstatSync(this.#statePath).isSymbolicLink()||lstatSync(this.#statePath).size>4*1024*1024)throw code('storage-invalid');
      const state=JSON.parse(readFileSync(this.#statePath,'utf8')) as {version:number;scans:StoredScan[]};
      if(state?.version!==1||!Array.isArray(state.scans)||state.scans.length>20||state.scans.some(s=>!s||!scanIdPattern.test(s.id)||!isAbsolute(s.sourceRoot)||!['scanning','ready','failed','interrupted'].includes(s.status)||!Number.isFinite(s.createdAt)||!Array.isArray(s.files)||s.files.length>128||s.files.some(f=>!f||!fileIdPattern.test(f.id)||typeof f.name!=='string'||typeof f.relativePath!=='string'||!f.relativePath||isAbsolute(f.relativePath)||f.relativePath.split(/[\\/]/u).includes('..')||!/^[a-f0-9]{64}$/u.test(f.sha256)||!Number.isSafeInteger(f.bytes)||f.bytes<=0||f.bytes>2*1024**3||!Number.isFinite(f.durationSeconds)||f.durationSeconds<=0||f.durationSeconds>4*3600||!Number.isFinite(f.mtimeMs))))throw code('storage-invalid');
      this.#scans=state.scans.map(s=>s.status==='scanning'?{...s,status:'interrupted',errorCode:'voice-folder-interrupted'}:s);
    }
  }
  #save(){const path=join(this.#root,`${randomUUID()}.tmp`);writeFileSync(path,JSON.stringify({version:1,scans:this.#scans}),{flag:'wx'});renameSync(path,this.#statePath);}
  #public(scan:StoredScan):VoiceFolderScan {return {...scan,files:scan.files.map(({relativePath:_,sha256:__,mtimeMs:___,...file})=>({...file}))};}
  list(){return this.#scans.map(scan=>this.#public(scan));}
  start(sourceRoot:string):VoiceFolderScan {
    if(this.#busy||this.#extracting)throw code('busy');
    if(typeof sourceRoot!=='string'||!sourceRoot.trim()||sourceRoot.length>2048||sourceRoot.includes('\0')||!isAbsolute(sourceRoot)||/^[\\/]{2}/u.test(sourceRoot))throw code('path-invalid');
    let canonical:string;
    try{if(lstatSync(sourceRoot).isSymbolicLink()||!lstatSync(sourceRoot).isDirectory())throw code('path-invalid');canonical=realpathSync(sourceRoot);}catch{throw code('path-invalid');}
    if(!relative(canonical,join(canonical,'..')))throw code('path-invalid');
    const scan:StoredScan={id:`folder_${randomUUID().replaceAll('-','')}`,sourceRoot:canonical,status:'scanning',files:[],createdAt:Date.now()};
    this.#scans=[scan,...this.#scans].slice(0,20);this.#save();this.#busy=true;
    void this.#scan(scan).catch(error=>{scan.status='failed';scan.errorCode=error instanceof Error&&/^voice-folder-[a-z-]+$/u.test(error.message)?error.message:'voice-folder-scan-failed';}).finally(()=>{this.#busy=false;try{this.#save();}catch{scan.status='failed';scan.errorCode='voice-folder-storage-invalid';}});
    return this.#public(scan);
  }
  async #scan(scan:StoredScan) {
    const candidates:string[]=[],pending=[scan.sourceRoot],deadline=Date.now()+180_000;let entries=0,totalBytes=0,totalSeconds=0;
    while(pending.length){const directory=pending.pop()!;for(const entry of await readdir(directory,{withFileTypes:true})){
      if(++entries>4096||Date.now()>deadline)throw code('scan-limit');
      const path=join(directory,entry.name),stat=await lstat(path);if(stat.isSymbolicLink())continue;
      const resolved=await realpath(path);if(!inside(scan.sourceRoot,resolved))throw code('path-escaped');
      if(stat.isDirectory()){if(relative(scan.sourceRoot,path).split(sep).length<8)pending.push(path);continue;}
      if(!stat.isFile()||!audioExtensions.has(extname(path).toLowerCase()))continue;
      if(stat.size<=0||stat.size>2*1024**3||(totalBytes+=stat.size)>10*1024**3||candidates.length>=128)throw code('scan-limit');
      candidates.push(path);
    }}
    for(const path of candidates.sort()) {
      if(Date.now()>deadline)throw code('scan-limit');
      const before=await lstat(path),output=await run(this.#ffprobe,['-v','error','-select_streams','a:0','-show_entries','stream=codec_name:format=duration','-of','json',path],64*1024,10_000);
      let duration:number;try{const value=JSON.parse(output.toString('utf8'));duration=Number(value.format?.duration);if(!value.streams?.length)throw Error();}catch{throw code('audio-invalid');}
      if(!Number.isFinite(duration)||duration<=0||duration>4*3600||(totalSeconds+=duration)>24*3600)throw code('scan-limit');
      const digest=await sha(path),after=await lstat(path);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||after.isSymbolicLink())throw code('source-changed');
      const name=relative(scan.sourceRoot,path);scan.files.push({id:`file_${randomUUID().replaceAll('-','')}`,name,relativePath:name,sha256:digest,mtimeMs:after.mtimeMs,bytes:after.size,durationSeconds:duration});
    }
    if(!scan.files.length)throw code('empty');scan.status='ready';
  }
  async reference(input:{scanId:string;fileId:string;startSeconds:number;endSeconds:number}):Promise<Buffer> {
    if(this.#busy||this.#extracting)throw code('busy');
    if(!input||!scanIdPattern.test(input.scanId)||!fileIdPattern.test(input.fileId)||![input.startSeconds,input.endSeconds].every(Number.isFinite)||input.startSeconds<0||input.endSeconds-input.startSeconds<6||input.endSeconds-input.startSeconds>15)throw code('window-invalid');
    const scan=this.#scans.find(s=>s.id===input.scanId&&s.status==='ready'),file=scan?.files.find(f=>f.id===input.fileId);
    if(!scan||!file||input.endSeconds>file.durationSeconds)throw code('window-invalid');
    this.#extracting=true;
    try {
      const path=join(scan.sourceRoot,file.relativePath);
      const verify=async()=>{const stat=await lstat(path);if(stat.isSymbolicLink()||!stat.isFile()||!inside(scan.sourceRoot,await realpath(path))||stat.size!==file.bytes||stat.mtimeMs!==file.mtimeMs||await sha(path)!==file.sha256)throw code('source-changed');};
      await verify();
      const pcm=await run(this.#ffmpeg,['-hide_banner','-v','error','-nostdin','-ss',String(input.startSeconds),'-i',path,'-t',String(input.endSeconds-input.startSeconds),'-map','0:a:0','-vn','-ac','1','-ar','24000','-c:a','pcm_s16le','-f','s16le','pipe:1'],2*1024*1024);
      if(!pcm.length||pcm.length%2||Math.abs(pcm.length/48000-(input.endSeconds-input.startSeconds))>.15)throw code('audio-invalid');
      let energy=0,clipped=0;for(let offset=0;offset<pcm.length;offset+=2){const sample=pcm.readInt16LE(offset)/32768;energy+=sample*sample;if(Math.abs(sample)>=.999)clipped++;}
      if(Math.sqrt(energy/(pcm.length/2))<.0015||clipped/(pcm.length/2)>.001)throw code('reference-quality');
      const wav=Buffer.alloc(44+pcm.length);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(pcm.length,40);pcm.copy(wav,44);
      const normalized=await this.#normalize(wav);await verify();return normalized.wav;
    } finally {this.#extracting=false;}
  }
}

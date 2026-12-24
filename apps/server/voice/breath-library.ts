import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, linkSync, unlinkSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { joinVoiceWav } from './text.ts';
import { readVoiceWavChunks } from './wav-chunks.ts';

const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const idValid=(id:unknown):id is string=>typeof id==='string' && /^breath_[a-f0-9]{64}$/u.test(id);
type Clip = { id:string; digest:string; name:string; bytes:number; version:1 };

/** Private, content-addressed immutable clip library; the host must authenticate
 * and authorize each call. Import requires explicit recording rights attestation.
 * This store is not yet included in the application's snapshot inventory. */
export class VoiceBreathLibrary {
  readonly #root:string;
  constructor(dataRoot:string) {
    if(!isAbsolute(dataRoot)) throw new Error('voice-breath-root-invalid');
    const data=realpathSync(dataRoot), voice=join(data,'voice'); mkdirSync(voice,{recursive:true});
    if(lstatSync(voice).isSymbolicLink() || !inside(data,realpathSync(voice))) throw new Error('voice-breath-root-invalid');
    const root=join(voice,'breath-clips'); mkdirSync(root,{recursive:true});
    if(lstatSync(root).isSymbolicLink() || !inside(voice,realpathSync(root))) throw new Error('voice-breath-root-invalid');
    this.#root=realpathSync(root);
  }
  #read(name:string):Buffer {
    const path=join(this.#root,name), entry=lstatSync(path);
    if(!entry.isFile() || entry.isSymbolicLink() || !inside(this.#root,realpathSync(path))) throw new Error('voice-breath-storage-invalid');
    return readFileSync(path);
  }
  #publish(name:string,bytes:Buffer) {
    const tmp=join(this.#root,`.pending-${randomUUID()}`), dest=join(this.#root,name);
    writeFileSync(tmp,bytes,{flag:'wx'});
    try { try { linkSync(tmp,dest); } catch(e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; } }
    finally { try { unlinkSync(tmp); } catch {} }
    if(!this.#read(name).equals(bytes)) throw new Error('voice-breath-storage-conflict');
  }
  import(input:{name:string;wav:Buffer;rightsConfirmed:boolean}):Clip {
    if(!input || typeof input.name!=='string' || !input.name.trim() || input.name.length>100 || input.rightsConfirmed!==true
      || !Buffer.isBuffer(input.wav) || input.wav.length>8*1024*1024) throw new Error('voice-breath-input-invalid');
    let wav:Buffer; try { wav=joinVoiceWav([input.wav]); } catch { throw new Error('voice-breath-audio-invalid'); }
    const {format:fmt,data}=readVoiceWavChunks(wav), enc=fmt.readUInt16LE(0), ch=fmt.readUInt16LE(2), rate=fmt.readUInt32LE(4), align=fmt.readUInt16LE(12), bits=fmt.readUInt16LE(14);
    if(![1,2].includes(ch) || rate<8000 || rate>192000 || !((enc===1&&bits===16)||(enc===3&&bits===32)) || align!==ch*bits/8
      || fmt.readUInt32LE(8)!==rate*align || data.length/align>rate*3) throw new Error('voice-breath-audio-invalid');
    if(enc===3) for(let i=0;i<data.length;i+=4) if(!Number.isFinite(data.readFloatLE(i))) throw new Error('voice-breath-audio-invalid');
    const digest=sha(wav), id=`breath_${digest}`;
    const item:Clip={id,digest,name:input.name.trim(),bytes:wav.length,version:1};
    this.#publish(`${id}.wav`,wav);
    // The first confirmed name is immutable, so repeated imports cannot mutate an existing job's identity.
    try { return this.get(id).clip; } catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
    this.#publish(`${id}.json`,Buffer.from(JSON.stringify(item),'utf8'));
    return this.get(id).clip;
  }
  get(id:string):{clip:Clip;wav:Buffer} {
    if(!idValid(id)) throw new Error('voice-breath-id-invalid');
    let clip:Clip; try { clip=JSON.parse(this.#read(`${id}.json`).toString('utf8')); } catch(e) { if((e as NodeJS.ErrnoException).code==='ENOENT') throw e; throw new Error('voice-breath-storage-invalid'); }
    if(!clip || clip.id!==id || clip.digest!==id.slice(7) || clip.version!==1 || typeof clip.name!=='string' || !clip.name.trim() || clip.name.length>100 || !Number.isSafeInteger(clip.bytes) || clip.bytes<44 || clip.bytes>8*1024*1024) throw new Error('voice-breath-storage-invalid');
    const wav=this.#read(`${id}.wav`); if(wav.length!==clip.bytes || sha(wav)!==clip.digest) throw new Error('voice-breath-storage-invalid');
    return {clip,wav};
  }
  list():Clip[] {
    return readdirSync(this.#root).filter(name=>/^breath_[a-f0-9]{64}\.json$/u.test(name)).sort().map(name=>this.get(name.slice(0,-5)).clip);
  }
}

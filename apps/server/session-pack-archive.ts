import {createHash,createCipheriv,createDecipheriv,randomBytes,scrypt} from 'node:crypto';
import {crc32} from 'node:zlib';
import {createReadStream,createWriteStream} from 'node:fs';
import {mkdir,open,stat,copyFile,readdir,lstat,statfs} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {z} from 'zod';

// A narrow, deterministic ZIP64 STORE profile. Only a manifest and hash-named
// objects. Validate both directory and local records before publishing any data.
export const packLimit=128*1024**3;
const maxManifest=16*1024**2;
export const sessionKey=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/).refine(s=>!s.includes('..')&&validPart(s));
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const file=z.object({name:z.string().min(1).max(600),size:z.number().int().min(0).max(packLimit),
  hash:hex,crc:z.number().int().nonnegative().max(0xffffffff)}).strict();
const delta=z.object({base:hex,omit:z.array(hex).max(100000),previous:z.array(hex).max(10).optional(),
  sqlite:hex.optional(),pg:hex.optional()}).strict();
export type Delta=z.infer<typeof delta>;
const manifest=z.object({
  delta:delta.optional(),
  format:z.literal('jiuguan-session-v1'),sessionId:sessionKey,created:z.number().int().positive(),
  profiles:z.boolean(),counts:z.record(z.string().regex(/^[a-zA-Z][_a-zA-Z0-9]{0,63}$/),z.number().nonnegative().finite()),
  warnings:z.array(z.string().max(600)).max(2048),files:z.array(file).min(1).max(100000)
}).strict();
export type Entry=z.infer<typeof file>;
export type PackInfo=Omit<z.infer<typeof manifest>,'files'|'format'|'delta'>;
export function check(ok:unknown,msg='会话包格式错误或内容损坏'):asserts ok{
  if(!ok)throw new Error(msg);
}
export function validPart(s:string){
  return s.length>0&&s.length<=240&&!/[<>:"\\|?*\x00-\x1f/]/u.test(s)&&!/[. ]$/.test(s)&&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s);
}
function allowed(path:string){
  return path.split('/').every(validPart)&&(path==='conversation.jsonl'||path==='vectors.bin'||
    /^(cards|worldbooks|presets|media-assets|voice|extras|attachments)\//.test(path));
}
export async function filesOf(root:string,prefix=''):Promise<string[]>{
  const result:string[]=[];
  for(const entry of await readdir(join(root,prefix),{withFileTypes:true})){
    const name=prefix+entry.name;
    check(validPart(entry.name)&&!entry.isSymbolicLink()&&name.length<=600);
    if(entry.isDirectory())result.push(...await filesOf(root,name+'/'));
    else{check(entry.isFile());result.push(name);}
  }
  return result;
}
export async function describe(root:string,name:string){
  const path=join(root,name),s=await lstat(path);
  check(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size<=packLimit);
  const hash=createHash('sha256');
  let crc=0,size=0;
  for await(const b of createReadStream(path,{highWaterMark:1024**2})){
    hash.update(b);crc=crc32(b,crc);size+=b.length;
  }
  check(s.size===size,'素材长度已变化');
  return {name,size,hash:hash.digest('hex'),crc};
}
const u16=(n:number)=>{const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;};
const u32=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
const u64=(n:number)=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;};
const cat=(...parts:Buffer[])=>Buffer.concat(parts);
const max32=0xffffffff;
function header(entry:Entry,offset?:number){
  const local=offset===undefined,name=Buffer.from(entry.name);
  const ext=cat(u16(1),u16(local?16:24),u64(entry.size),u64(entry.size),local?Buffer.alloc(0):u64(offset));
  return cat(local?u32(0x04034b50):cat(u32(0x02014b50),u16(45)),u16(45),u16(0x800),u16(0),u16(0),u16(33),
    u32(entry.crc),u32(max32),u32(max32),u16(name.length),u16(ext.length),local?Buffer.alloc(0):cat(Buffer.alloc(10),u32(max32)),name,ext);
}
function endDirectory(entries:number,size:number,start:number){
  return cat(u32(0x06064b50),u64(44),u16(45),u16(45),u64(0),u64(entries),u64(entries),u64(size),u64(start),
    u32(0x07064b50),u32(0),u64(start+size),u32(1),u32(0x06054b50),u32(0),u32(max32),u32(max32),u32(max32),u16(0));
}
function objects(files:Entry[],data:Buffer){
  return [{name:'manifest.json',size:data.length,hash:'',crc:crc32(data)},
    ...[...new Map(files.map(f=>[f.hash,f])).values()].map(f=>({...f,name:'objects/'+f.hash}))];
}
function byteProgress(stage:string,total:number,show?:(s:string)=>void){
  let done=0,last=-1;
  return (n:number)=>{
    done+=n;
    const percent=Math.min(100,Math.floor(done*100/Math.max(1,total)));
    if(show&&percent!==last){last=percent;show(stage+' · '+percent+'%');}
  };
}
export async function scanPack(root:string){
  const files:Entry[]=[];
  let size=0;
  for(const name of (await filesOf(root)).sort()){
    check(allowed(name),'未登记的导出路径');
    const f=await describe(root,name);
    size+=f.size;check(size<=packLimit,'会话包超过上限');files.push(f);
  }
  return files;
}
export async function writePack(root:string,out:string,info:PackInfo,show?:(s:string)=>void,
  options?:{files:Entry[];delta?:Delta}){
  const files=options?.files??await scanPack(root);
  const data=Buffer.from(JSON.stringify(manifest.parse({...info,files,delta:options?.delta,format:'jiuguan-session-v1'})));
  check(data.length<=maxManifest);
  const sources=new Map(files.map(f=>[f.hash,join(root,f.name)]));
  const skip=new Set(options?.delta?.omit);
  const entries=objects(files.filter(f=>!skip.has(f.hash)),data);
  const tick=byteProgress('写入会话包',entries.reduce((sum,f)=>sum+f.size,0)-data.length,show);
  async function* chunks(){
    let offset=0;
    const directory:Buffer[]=[];
    for(const f of entries){
      directory.push(header(f,offset));
      const h=header(f);yield h;offset+=h.length+f.size;
      if(!f.hash){yield data;continue;}
      const digest=createHash('sha256');
      for await(const b of createReadStream(sources.get(f.hash)!,{highWaterMark:1024**2})){digest.update(b);tick(b.length);yield b;}
      check(digest.digest('hex')===f.hash,'快照发生变化，请重新导出');
    }
    const central=Buffer.concat(directory);yield central;yield endDirectory(directory.length,central.length,offset);
  }
  await pipeline(chunks(),createWriteStream(out,{flags:'wx',mode:0o600}));
  check((await stat(out)).size<=packLimit,'会话包超过上限');
}
type Reuse=(info:PackInfo,delta:Delta,files:Entry[])=>Promise<string>;
export async function readPack(input:string,root:string,show?:(s:string)=>void,reuse?:Reuse):Promise<PackInfo>{
  const fd=await open(input,'r');
  try{
    const {size}=await fd.stat();
    check(size<=packLimit);
    let offset=0;
    async function bytes(n:number){
      check(n>=0&&offset+n<=size);
      const b=Buffer.alloc(n);
      let pos=0;
      while(pos<n){const r=await fd.read(b,pos,n-pos,offset+pos);check(r.bytesRead);pos+=r.bytesRead;}
      offset+=n;return b;
    }
    const first=await bytes(30+13+20);
    check(first.readUInt32LE()===0x04034b50,'请选择酒馆导出的完整会话包');
    const len=Number(first.readBigUInt64LE(47));
    check(len>0&&len<=maxManifest);
    const data=await bytes(len);
    const {files,format,delta,...info}=manifest.parse(JSON.parse(data.toString()));
    let total=0;
    const names=new Set<string>(),groups=new Map<string,Entry[]>();
    for(const f of files){
      const name=f.name.normalize('NFC').toLowerCase();
      check(allowed(f.name)&&!names.has(name));names.add(name);
      const list=groups.get(f.hash)??[];
      check(!list.length||list[0]!.size===f.size&&list[0]!.crc===f.crc);
      list.push(f);groups.set(f.hash,list);
      total+=f.size;check(total<=packLimit);
    }
    check(files.some(f=>f.name==='conversation.jsonl'));
    const fs=await statfs(root);
    check(fs.bavail*fs.bsize>=total,'暂存空间不足');
    const directory:Buffer[]=[];
    const tick=byteProgress('验证并解包',total,show);
    const skip=new Set(delta?.omit);
    if(delta){
      check(reuse,'此文件是更新包，需要本机的共同版本才能还原');
      check(skip.size===delta.omit.length&&delta.omit.every(hash=>groups.has(hash)));
      // Never interpret a path in the package as a path in a live database.
      // Reuse reads only the selected session's freshly captured private stage.
      const base=await reuse(info,delta,files);
      for(const hash of skip){
        const group=groups.get(hash)!;
        for(const f of group){
          const dest=join(root,f.name);
          await mkdir(dirname(dest),{recursive:true});
          await copyFile(join(base,f.name),dest,1);
          const saved=await describe(root,f.name);
          check(saved.hash===f.hash&&saved.crc===f.crc&&saved.size===f.size,'本机素材校验失败，请改用完整包');
          tick(f.size);
        }
      }
    }
    for(const f of objects(files.filter(f=>!skip.has(f.hash)),data)){
      if(!f.hash){check(header(f).equals(first));directory.push(header(f,0));continue;}
      directory.push(header(f,offset));
      const h=header(f);check(h.equals(await bytes(h.length)));
      const group=groups.get(f.hash)!,dest=join(root,group[0]!.name);
      await mkdir(dirname(dest),{recursive:true});
      const hash=createHash('sha256');
      let crc=0;
      async function* payload(){
        let remaining=f.size;
        while(remaining){
          const b=await bytes(Math.min(1024**2,remaining));hash.update(b);
          crc=crc32(b,crc);remaining-=b.length;tick(b.length);yield b;
        }
      }
      await pipeline(payload(),createWriteStream(dest,{flags:'wx',mode:0o600}));
      check(hash.digest('hex')===f.hash&&crc===f.crc,'文件校验失败，请重新传输');
      for(const other of group.slice(1)){
        const path=join(root,other.name);await mkdir(dirname(path),{recursive:true});await copyFile(dest,path,1);tick(f.size);
      }
    }
    const central=Buffer.concat(directory),tail=endDirectory(directory.length,central.length,offset);
    check(central.equals(await bytes(central.length))&&tail.equals(await bytes(tail.length))&&offset===size);
    return info;
  }finally{await fd.close();}
}

// Optional authenticated envelope around the entire ZIP, including private titles.
const magic=Buffer.from('JGSEC01\n');
function derive(password:string,salt:Buffer){
  check(password.length>=8&&password.length<=256,'密码长度需为 8 至 256 个字符');
  return new Promise<Buffer>((ok,fail)=>scrypt(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024**2},
    (err,key)=>err?fail(err):ok(key)));
}
export async function seal(input:string,out:string,password:string){
  const salt=randomBytes(16),iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',await derive(password,salt),iv);
  const dest=createWriteStream(out,{flags:'wx',mode:0o600});
  dest.write(cat(magic,salt,iv));
  await pipeline(createReadStream(input),cipher,dest,{end:false});
  dest.end(cipher.getAuthTag());
  await new Promise<void>((ok,fail)=>{dest.once('close',ok);dest.once('error',fail);});
}
export async function unseal(input:string,out:string,password:string){
  const fd=await open(input,'r');
  const b=Buffer.alloc(36),tag=Buffer.alloc(16);
  let size:number;
  try{
    size=(await fd.stat()).size;check(size>=52&&size<=packLimit+52);
    await fd.read(b,0,36,0);
    if(!b.subarray(0,8).equals(magic))return input;
    await fd.read(tag,0,16,size-16);
  }finally{await fd.close();}
  check(password,'此包已加密，请输入密码');
  const cipher=createDecipheriv('aes-256-gcm',await derive(password,b.subarray(8,24)),b.subarray(24));
  cipher.setAuthTag(tag);
  try{
    await pipeline(createReadStream(input,{start:36,end:size-17}),cipher,createWriteStream(out,{flags:'wx',mode:0o600}));
  }catch{throw new Error('密码错误或加密包已损坏');}
  return out;
}

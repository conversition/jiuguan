import {createHash} from 'node:crypto';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';

const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sha=/^[a-f0-9]{64}$/u;
async function directory(parent:string,name:string){const p=join(parent,name),stat=await lstat(p),actual=await realpath(p);if(!stat.isDirectory()||stat.isSymbolicLink()||!inside(parent,actual))throw new Error('training-storage-invalid');return actual;}
async function jsonFile(parent:string,name:string){const path=join(parent,name),stat=await lstat(path),actual=await realpath(path);if(!stat.isFile()||stat.isSymbolicLink()||!inside(parent,actual)||stat.size>4*1024*1024)throw new Error('training-storage-invalid');return readFile(actual,'utf8');}
/** Only the most recently registered prepared dataset is described. Old
 * unregistered datasets and training inputs are intentionally not scanned. */
export async function trainingStoragePage(dataRoot:string,options:{cursor?:string;limit?:number}={}){
  if(!isAbsolute(dataRoot))throw new Error('training-storage-invalid');const limit=options.limit??50;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('training-storage-page-invalid');
  let requested:string|undefined,requestedDigest:string|undefined,after=0;
  if(options.cursor!==undefined){try{if(typeof options.cursor!=='string'||options.cursor.length>512||!/^[A-Za-z0-9_-]+$/u.test(options.cursor))throw 0;
    const parts=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'));if(!Array.isArray(parts)||parts.length!==3||!uuid.test(parts[0])||!sha.test(parts[1])||!Number.isSafeInteger(parts[2])||parts[2]<0)throw 0;
    [requested,requestedDigest,after]=parts;
  }catch{throw new Error('training-storage-page-invalid');}}
  let voice:string,inputs:string,state:unknown;
  try{const data=await realpath(dataRoot);voice=await directory(data,'voice');inputs=await directory(voice,'training-inputs');state=JSON.parse(await jsonFile(inputs,'state.json'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'&&!options.cursor)return {available:false as const,scope:'latest-registered-preparation' as const};throw new Error('training-storage-unavailable');}
  const job=state&&typeof state==='object'?(state as {version?:unknown;job?:{status?:unknown;jobId?:unknown}}):null;
  if(!job||job.version!==1||!job.job||job.job.status!=='prepared'||typeof job.job.jobId!=='string'||!uuid.test(job.job.jobId)){
    if(options.cursor)throw new Error('training-storage-changed');return {available:false as const,scope:'latest-registered-preparation' as const};
  }
  const jobId=job.job.jobId;let root:string,raw:string;
  try{root=await directory(await directory(voice,'training'),jobId);raw=await jsonFile(root,'manifest.json');}catch{throw new Error('training-storage-unavailable');}
  const digest=createHash('sha256').update(raw).digest('hex');if(requested&&(requested!==jobId||requestedDigest!==digest))throw new Error('training-storage-changed');
  let manifest:any;try{manifest=JSON.parse(raw);}catch{throw new Error('training-storage-invalid');}
  if(!manifest||manifest.version!==1||manifest.jobId!==jobId||!Array.isArray(manifest.files)||manifest.files.length>10000)throw new Error('training-storage-invalid');
  const seenNames=new Set<string>();for(const item of manifest.files){
    if(!item||!['train','holdout'].includes(item.set)||typeof item.file!=='string'||!new RegExp(`^${item.set}/[0-9]{5}\\.wav$`,'u').test(item.file)||!sha.test(item.sha256)||seenNames.has(item.file))throw new Error('training-storage-invalid');seenNames.add(item.file);
  }
  if(after>manifest.files.length)throw new Error('training-storage-page-invalid');
  const page=manifest.files.slice(after,after+limit),files=new Map<string,number>();let missingFiles=0,unknownFiles=0;
  for(const item of page){try{
    const folder=await directory(root,item.set),path=join(folder,item.file.slice(item.set.length+1)),st=await lstat(path,{bigint:true}),actual=await realpath(path);
    if(!st.isFile()||st.isSymbolicLink()||!inside(folder,actual)||st.size>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('training-storage-invalid');
    const key=st.ino===0n?`path:${actual}`:`inode:${st.dev}:${st.ino}`;if(st.ino===0n||st.nlink>1n)unknownFiles++;if(!files.has(key))files.set(key,Number(st.size));
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')missingFiles++;else unknownFiles++;}}
  const bytes=[...files.values()].reduce((sum,size)=>sum+size,0);if(!Number.isSafeInteger(bytes))throw new Error('training-storage-invalid');
  const next=after+page.length,nextCursor=next<manifest.files.length?Buffer.from(JSON.stringify([jobId,digest,next])).toString('base64url'):null;
  return {available:true as const,scope:'latest-registered-preparation' as const,bytes,files:files.size,missingFiles,unknownFiles,nextCursor,pageOnly:true as const,ownership:'unknown' as const,contentVerified:false as const,unit:'file-bytes' as const};
}

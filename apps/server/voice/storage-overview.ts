import {createHash} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';

const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const missing=(e:unknown)=>(e as NodeJS.ErrnoException)?.code==='ENOENT';

/** Read-only, bounded inventory of registered final renders and two configured
 * shared VoiceStudio weight files. Numbers are file lengths, not allocated or
 * reclaimable bytes. A page is not a complete or profile-specific total. */
export async function voiceStorageOverview(db:DatabaseSync,dataRoot:string,modelPath:string|undefined,options:{cursor?:string;limit?:number}={}){
  if(!isAbsolute(dataRoot)||modelPath!==undefined&&!isAbsolute(modelPath))throw new Error('voice-storage-invalid');
  const limit=options.limit??50;if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('voice-storage-page-invalid');
  let after='';if(options.cursor!==undefined){try{
    if(typeof options.cursor!=='string'||options.cursor.length>512||!/^[A-Za-z0-9_-]+$/u.test(options.cursor))throw 0;
    const decoded=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'));if(!Array.isArray(decoded)||decoded.length!==1||!id(decoded[0]))throw 0;after=decoded[0];
  }catch{throw new Error('voice-storage-page-invalid');}}
  const rows=db.prepare('SELECT id,asset_id AS assetId FROM voice_jobs WHERE asset_id IS NOT NULL AND id>? ORDER BY id LIMIT ?').all(after,limit+1) as unknown as Array<{id:string;assetId:string}>;
  const page=rows.slice(0,limit),data=await realpath(dataRoot),voicePath=join(data,'voice'),voiceInfo=await lstat(voicePath),voice=await realpath(voicePath);
  if(!voiceInfo.isDirectory()||voiceInfo.isSymbolicLink()||!inside(data,voice))throw new Error('voice-storage-invalid');
  const renderPath=join(voice,'renders'),renderInfo=await lstat(renderPath),renders=await realpath(renderPath);
  if(!renderInfo.isDirectory()||renderInfo.isSymbolicLink()||!inside(voice,renders))throw new Error('voice-storage-invalid');
  let generatedBytes=0,generatedFiles=0,missingFiles=0,unknownFiles=0;const seen=new Set<string>();
  for(const row of page){
    if(!id(row.id)||row.assetId!==`audio_${hash(row.id).slice(0,32)}`){unknownFiles++;continue;}
    try{
      const path=join(renders,`${row.assetId}.wav`),stat=await lstat(path,{bigint:true}),actual=await realpath(path);
      if(!stat.isFile()||stat.isSymbolicLink()||!inside(renders,actual)||stat.size>BigInt(Number.MAX_SAFE_INTEGER)){unknownFiles++;continue;}
      const key=stat.ino===0n?`path:${actual}`:`inode:${stat.dev}:${stat.ino}`;if(stat.ino===0n||stat.nlink>1n)unknownFiles++;
      if(!seen.has(key)){seen.add(key);generatedBytes+=Number(stat.size);generatedFiles++;}
    }catch(error){if(missing(error)){missingFiles++;continue;}throw error;}
  }
  let modelBytes=0,modelFiles=0,modelMissing=0,modelUnknown=0,modelAvailable=!!modelPath;
  if(modelPath){try{
    const info=await lstat(modelPath),root=await realpath(modelPath);
    if(!info.isDirectory()||info.isSymbolicLink())throw new Error('model-invalid');
    const seenModels=new Set<string>();
    for(const parts of [['model.safetensors'],['audio_tokenizer','model.safetensors']]){
      try{
        let parent=root;
        if(parts.length===2){const dir=join(root,parts[0]!);const st=await lstat(dir);const actual=await realpath(dir);if(!st.isDirectory()||st.isSymbolicLink()||!inside(root,actual))throw new Error('model-invalid');parent=actual;}
        const path=join(parent,parts.at(-1)!),st=await lstat(path,{bigint:true}),actual=await realpath(path);
        if(!st.isFile()||st.isSymbolicLink()||!inside(root,actual)||st.size>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('model-invalid');
        const key=st.ino===0n?`path:${actual}`:`inode:${st.dev}:${st.ino}`;if(st.ino===0n||st.nlink>1n)modelUnknown++;
        if(!seenModels.has(key)){seenModels.add(key);modelFiles++;modelBytes+=Number(st.size);}
      }catch(error){if(missing(error))modelMissing++;else modelUnknown++;}
    }
  }catch{modelAvailable=false;}}
  if(!Number.isSafeInteger(generatedBytes)||!Number.isSafeInteger(modelBytes))throw new Error('voice-storage-invalid');
  const last=page.at(-1),nextCursor=rows.length>limit&&last?Buffer.from(JSON.stringify([last.id])).toString('base64url'):null;
  return {generated:{bytes:generatedBytes,files:generatedFiles,missingFiles,unknownFiles,nextCursor,pageOnly:true as const,ownership:'unknown' as const},
    model:{available:modelAvailable,bytes:modelBytes,files:modelFiles,missingFiles:modelMissing,unknownFiles:modelUnknown,scope:'voicestudio-two-primary-weights' as const},
    unit:'file-bytes' as const};
}

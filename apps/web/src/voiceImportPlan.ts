/** A directory plan fixes file identities before the first chunk is uploaded. */
export interface VoiceImportPlanFile {fileId:string;relativePath:string;bytes:number;chunkSize:number;fingerprintVersion:1;chunkFingerprint:string}
const CHUNK_SIZE=8*1024*1024;
const pathOf=(file:File)=>(file.webkitRelativePath||file.name).replaceAll('\\','/');

export async function voiceImportFileFingerprint(file:File,signal?:AbortSignal,onProgress?:(completed:number,total:number)=>void):Promise<string> {
  const count=Math.ceil(file.size/CHUNK_SIZE),hashes=new Uint8Array(count*32);
  for(let index=0;index<count;index++){
    signal?.throwIfAborted();
    const bytes=await file.slice(index*CHUNK_SIZE,Math.min((index+1)*CHUNK_SIZE,file.size)).arrayBuffer();
    signal?.throwIfAborted();hashes.set(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),index*32);onProgress?.(Math.min((index+1)*CHUNK_SIZE,file.size),file.size);
  }
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',hashes));
  return Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('');
}

export async function createVoiceImportPlan(files:File[],signal?:AbortSignal,onFile?:(index:number,total:number,completed:number,bytes:number)=>void):Promise<VoiceImportPlanFile[]> {
  if(!files.length||files.length>10_000)throw new Error('请选择 1 至 10000 个录音文件。');
  const seen=new Set<string>();
  const specs:Array<Omit<VoiceImportPlanFile,'fingerprintVersion'|'chunkFingerprint'>>=files.map((file,index)=>{
    const relativePath=pathOf(file);
    if(!relativePath||seen.has(relativePath)||!Number.isSafeInteger(file.size)||file.size<=0)throw new Error('录音文件为空或相对路径重复，请检查所选目录。');
    seen.add(relativePath);
    return {fileId:`file_${index.toString(16).padStart(8,'0')}`,relativePath,bytes:file.size,chunkSize:CHUNK_SIZE};
  });
  const result:VoiceImportPlanFile[]=[];
  for(const [index,file] of files.entries()){onFile?.(index+1,files.length,0,file.size);result.push({...specs[index]!,fingerprintVersion:1,chunkFingerprint:await voiceImportFileFingerprint(file,signal,(completed,bytes)=>onFile?.(index+1,files.length,completed,bytes))});}
  return result;
}

/** Require the entire same selection. Existing chunks are additionally checked
 * by digest on upload, so a same-name, same-size replacement cannot overwrite. */
export function matchVoiceImportPlan(files:File[], plan:VoiceImportPlanFile[]):Array<{file:File;spec:VoiceImportPlanFile}> {
  const selected=new Map<string,File>();
  for(const file of files){const path=pathOf(file);if(!path||selected.has(path))throw new Error('所选目录含有重复路径，请重新选择原目录。');selected.set(path,file);}
  if(selected.size!==plan.length)throw new Error('所选文件数量与原目录不同，请重新选择完整的原目录。');
  const seen=new Set<string>(),ids=new Set<string>();
  return plan.map(spec=>{
    const file=selected.get(spec.relativePath);
    if(!file||file.size!==spec.bytes||spec.chunkSize!==CHUNK_SIZE||spec.fingerprintVersion!==1||!/^[a-f0-9]{64}$/u.test(spec.chunkFingerprint)||seen.has(spec.relativePath)||ids.has(spec.fileId))throw new Error('所选目录与原任务不一致，请重新选择完整的原目录。');
    seen.add(spec.relativePath);ids.add(spec.fileId);return {file,spec};
  });
}

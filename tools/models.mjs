// Runs from the source ZIP with Node 22. Downloads require curl.
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,rename,stat,unlink} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
const root=resolve(import.meta.dirname,'..');
const models=JSON.parse(await readFile(resolve(root,'tools/models.json'),'utf8'));
const [command='list',name,...args]=process.argv.slice(2).filter(a=>a!=='--');
async function state(path,file){
  try {
    if((await stat(path)).size!==file.size)return 'invalid';
    const hash=createHash('sha256');
    for await(const chunk of createReadStream(path))hash.update(chunk);
    return hash.digest('hex')===file.sha256?'verified':'invalid';
  } catch(e){if(e.code==='ENOENT')return 'missing';throw e;}
}
async function fetchFile(path,file,m){
  const urls=file.url?[file.url]:m.repo?
    [...new Set([process.env.JG_HF_MIRROR,'https://huggingface.co','https://hf-mirror.com'].filter(Boolean))]
      .map(h=>h.replace(/\/+$/,'')+'/'+m.repo+'/resolve/'+m.revision+'/'+file.path):[];
  if(!urls.length)throw Error('manual-only: provide a verified ONNX file');
  await mkdir(dirname(path),{recursive:true});
  const tmp=path+'.'+randomUUID()+'.part';
  try{
    for(const url of urls){
      console.log('fetch',new URL(url).hostname,file.path);
      try{
        execFileSync(process.platform==='win32'?'curl.exe':'curl',['-q','-fsSL','--proto','=https','--proto-redir','=https','--connect-timeout','12','--max-time',file.size>100000000?'1800':'120','--retry','1','-o',tmp,url],{stdio:'inherit',windowsHide:true});
      }catch(e){if(e.code==='ENOENT')throw Error('Install curl first');continue;}
      if(await state(tmp,file)==='verified'){await rename(tmp,path);return;}
    }
    throw Error('download failed or digest mismatch: '+file.path);
  }finally{await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
async function run(){
  if(command==='list'){
    for(const [id,m] of Object.entries(models))console.log(id, m.files.reduce((n,f)=>n+f.size,0),'bytes',m.folder,m.repo||m.files[0].url?'optional':'manual-only');
    console.log('Chat: configure Provider. Local weights are optional. See docs/MODELS.md');return;
  }
  if(!Object.hasOwn(models,name)||!['check','pull','test'].includes(command)||args.some(x=>x!=='--repair')||command==='test'&&name!=='memory')throw Error('Usage: pnpm models list | check <id> | pull <id> [--repair] | test memory');
  const m=models[name];
  const base=name==='memory'&&process.env.JG_EMBED_MODEL_DIR?resolve(process.env.JG_EMBED_MODEL_DIR,m.repo):resolve(root,m.folder);
  let bad=0;
  for(const f of m.files){
    const path=resolve(base,f.path);
    let status=await state(path,f);
    if(command==='pull'&&status!=='verified'){
      if(status==='invalid'&&!args.includes('--repair'))throw Error('Invalid file preserved: '+f.path+'. Back up before --repair');
      await fetchFile(path,f,m);
      status='verified';
    }
    console.log(status,f.path);if(status!=='verified')bad++;
  }
  if(bad)throw Error('Missing or invalid files: '+bad);
  if(command==='test'){
    const tf=await import('@huggingface/transformers');
    tf.env.allowRemoteModels=false;tf.env.useFSCache=false;
    const {TransformersEmbeddingProvider}=await import('../packages/memory/public/portable-vectors.ts');
    const vector=await new TransformersEmbeddingProvider().embed('本地语义检索验收');
    if(vector.length!==512||!vector.every(Number.isFinite)||!vector.some(x=>x!==0))throw Error('Invalid embedding');
    console.log('BGE offline inference OK: 512');
  }
}
try{await run();}catch(e){console.error(e.message);process.exitCode=1;}

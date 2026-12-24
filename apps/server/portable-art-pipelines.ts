/**
 * A portable Paipi recipe is data for the trusted local compiler. A package
 * cannot supply a graph, template, script, command, URL or model directory.
 */
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readdirSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {crc32} from 'node:zlib';
import {z} from 'zod';
import {assertArtCanvas,type ArtRecord} from '../../packages/core/public/art.ts';

const MiB=1024**2;
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export const multiId=/^(?:moss|pair)-[a-f0-9]{24}$/;
const opaque=z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const dimension=z.int().min(256).max(2048).multipleOf(16);
function validArea(size:{width:number;height:number}){
  try{assertArtCanvas(size);return true;}catch{return false;}
}
const strength=z.number().min(-10).max(10);
const level=z.number().positive().max(1);
const safeText=(max:number)=>z.string().max(max).refine(s=>
  !/[\x00-\x08\x0b\x0c\x0e-\x1f]|[a-z]:[\\/]|(?:^|\s)[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)|:\/\/|<\s*\/?\s*script\b|(?:password|api[_-]?key|authorization|access[_-]?token)\s*[:=]/i.test(s));
const name=safeText(128).refine(s=>!!s.trim()&&!/[\\/\r\n]/.test(s));
const fileName=z.string().min(1).max(320).refine(s=>s.split(/[\\/]/).every(part=>
  !!part&&!/[<>:"|?*\x00-\x1f]|[. ]$/.test(part)&&!/^(?:con|aux|nul|prn|lpt\d|com\d)(?:\.|$)/i.test(part)))
  .refine(s=>/\.safetensors$/i.test(s));
const lora=z.strictObject({file:fileName,slot:z.int().min(0).max(128),model:strength,clip:strength});
const stage=z.strictObject({
  model:fileName,steps:z.int().min(1).max(150),cfg:z.number().min(0).max(50),
  sampler:opaque,scheduler:opaque,denoise:level.optional(),style_trigger:safeText(8192).optional(),
  artist_chain:safeText(8192).nullish().transform(value=>value??undefined),loras:z.array(lora).max(64),
});
const stages=z.strictObject({krea:stage,anima:stage.nullish()});
const definition=z.strictObject({
  format:z.literal('paipi-v1'),id:z.string().regex(multiId),kind:z.enum(['pair','moss']),
  name,rating:z.enum(['sfw','nsfw']),width:dimension,height:dimension,
  source:z.strictObject({id:opaque,version:opaque,route:z.enum(['0822','1028pi'])}),
  moss:z.strictObject({workflow:z.string().regex(/^(?:svg|caption)-moss-[\w-]{1,120}$/),krea:level,anima:level}).optional(),
  stages,triggers:z.array(z.strictObject({file:fileName,words:safeText(131072)})).max(128)
}).refine(validArea);
export type PortableRecipe=z.infer<typeof definition>;
type Base=NonNullable<ArtRecord['base']>;
function check(ok:unknown):asserts ok{if(!ok)throw Error('多阶段画风依赖或数据不完整');}
function local(path:string,limit?:number){
  check(isAbsolute(path)&&!/^[\\/]{2}/.test(path));
  const f=resolve(path),s=lstatSync(f);
  check(!s.isSymbolicLink()&&!relative(f,realpathSync.native(f))&&
    (limit===undefined?s.isDirectory():s.isFile()&&s.nlink===1&&s.size<=limit));
  return f;
}
function text(path:string,limit:number){
  return new TextDecoder('utf8',{fatal:true}).decode(readFileSync(local(path,limit)));
}
function json(path:string,limit:number){return JSON.parse(text(path,limit));}
function files(p:PortableRecipe['stages']){
  return [...new Set([p.krea,...(p.anima?[p.anima]:[])].flatMap(s=>s.loras.map(l=>l.file)))];
}
const key=(kind:'pair'|'moss',value:string)=>kind+'-'+digest(value).slice(0,24);
export function validatePipeline(raw:unknown,id:string){
  const d=definition.parse(raw);
  check(d.id===id&&multiId.test(id));
  if(d.kind==='pair')check(!d.moss&&key('pair',JSON.stringify([d.source.id,d.source.version]))===id);
  else check(d.moss&&d.stages.anima&&key('moss',d.moss.workflow)===id&&
    /^style-[\da-f]{16}$/.test(d.source.id)&&/^[\da-f]{64}$/.test(d.source.version));
  const requested=files(d.stages);
  check(d.triggers.length===requested.length&&d.triggers.every((r,i)=>r.file===requested[i]));
  check(Buffer.byteLength(JSON.stringify(d))<=2*MiB);
  return d;
}
export function readPipeline(archive:string,id:string){
  check(multiId.test(id));
  return validatePipeline(json(join(archive,'pipelines',id+'.json'),2*MiB),id);
}
function config(root:string){
  const c=json(join(local(resolve(root)),'config.json'),16384);
  check(c.enabled===true&&typeof c.comfyRoot==='string');
  const cwd=local(c.comfyRoot);
  return {cwd,agent:join(cwd,'user/default/paipi_agent'),c};
}
function modelPath(cwd:string,dir:string,file:string){
  return join(cwd,'models',dir,...fileName.parse(file).split(/[\\/]/));
}
function triggers(cwd:string,file:string){
  const model=modelPath(cwd,'loras',file);
  const words=new Map<string,string>();
  for(const txt of [model+'.txt',model.slice(0,-'.safetensors'.length)+'.txt']){
    if(!existsSync(txt))continue;
    for(const t of text(txt,65536).split(/[,\r\n]/)){
      const word=t.trim(),k=word.toLowerCase();
      if(word&&!words.has(k))words.set(k,word);
    }
  }
  return {file,words:[...words.values()].join(', ')};
}
function filePresent(file:string){
  try{local(file,Number.MAX_SAFE_INTEGER);return true;}catch{return false;}
}
function dependencies(cwd:string,recipe:PortableRecipe){
  const missing:string[]=[];
  for(const stage of [recipe.stages.krea,recipe.stages.anima]){
    if(!stage)continue;
    if(!['checkpoints','diffusion_models','unet'].some(dir=>filePresent(modelPath(cwd,dir,stage.model))))
      missing.push(stage.model);
  }
  for(const file of files(recipe.stages))if(!filePresent(modelPath(cwd,'loras',file)))missing.push(file);
  return [...new Set(missing)];
}

function database(agent:string){
  const db=new DatabaseSync(local(join(agent,'style-gallery.sqlite3'),2**31),{readOnly:true});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  return db;
}
// Project data fields only. Private trial notes, graphs and image paths stay local.
function projectStages(raw:string){
  const original=JSON.parse(raw);
  const project=(s:any)=>stage.parse({
    model:s.model,steps:s.steps,cfg:s.cfg,sampler:s.sampler,scheduler:s.scheduler,denoise:s.denoise,
    style_trigger:s.style_trigger,artist_chain:s.artist_chain,loras:s.loras.map((l:any)=>
      ({file:l.file,slot:l.slot,model:l.model,clip:l.clip}))
  });
  return {krea:project(original.krea),anima:original.anima?project(original.anima):undefined};
}
type Mapping={name:string;rating?:string;id:string;version:string;width:number;height:number;moss:PortableRecipe['moss']};
function mossRows(agent:string,c:any,wanted:Set<string>){
  const rows=new Map<string,Mapping>();
  const list=json(join(agent,'workflow-library.json'),4*MiB);
  check(Array.isArray(list)&&list.length<=2048);
  for(const row of list){
    if(!/^(?:svg|caption)-moss-[\w-]{1,120}$/.test(row?.id))continue;
    const id=key('moss',row.id);
    if(!wanted.has(id)||!row.recipe)continue;
    check(!rows.has(id));
    const size=/^(\d{3,4})[×x](\d{3,4})$/.exec(row.size);
    const krea=row.preferred_krea?.denoise??(row.route_mode==='A' ? .6 : undefined)??Number(/^Krea2-([01]\.\d\d)\.api\.json$/.exec(row.assets?.krea)?.[1]);
    const anima=row.preferred_anima?.denoise??Number(/^Anima-([01]\.\d\d)-from-Krea2-[01]\.\d\d\.api\.json$/.exec(row.assets?.anima)?.[1]);
    rows.set(id,{name:row.name,rating:row.rating,id:row.recipe.id,version:row.recipe.version,
      width:c.moss?.width??Number(size?.[1]),height:c.moss?.height??Number(size?.[2]),moss:{workflow:row.id,krea,anima}});
  }
  return rows;
}

/** Read only the selected recipe rows, never their previews or trial prompts.
 * The native catalog's hidden/reference/approval rules apply at capture. */
export function capturePipelines(root:string,wanted:Set<string>,warnings:string[]){
  const out=new Map<string,PortableRecipe>();
  if(!wanted.size)return out;
  try{
    const {agent,c,cwd}=config(root);
    const db=database(agent);
    try{
      const rated=db.prepare('PRAGMA table_info(recipes)').all().some(r=>r.name==='rating');
      const approved=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='verdicts'").get();
      const allowed="COALESCE(hidden,0)=0 AND COALESCE(reference_only,0)=0 AND route IN ('0822','1028pi')";
      const pairs=new Map<string,{id:string;version:string}>();
      if(rated&&approved&&[...wanted].some(id=>id.startsWith('pair-'))){
        for(const row of db.prepare('SELECT id,version FROM recipes r WHERE '+allowed+
            " AND EXISTS(SELECT 1 FROM verdicts v WHERE v.id=r.id AND v.version=r.version AND v.verdict IN ('up','approve'))").iterate()){
          const id=key('pair',JSON.stringify([row.id,row.version]));
          if(wanted.has(id))pairs.set(id,{id:String(row.id),version:String(row.version)});
        }
      }
      let mapping=new Map<string,Mapping>();
      if([...wanted].some(id=>id.startsWith('moss-'))){
        try{mapping=mossRows(agent,c,wanted);}catch{/* Optional MOSS catalog; pair captures remain valid. */}
      }
      const read=db.prepare("SELECT name,route,stages,"+(rated?'rating':'NULL AS rating')+
        " FROM recipes WHERE id=? AND version=? AND "+allowed+" AND length(stages)<=524288");
      for(const id of wanted){
        try{
          const m=mapping.get(id),r=m??pairs.get(id);
          if(!r)continue;
          const row=read.get(r.id,r.version);
          check(row&&(!rated||row.rating==='sfw'||row.rating==='nsfw'));
          const spec=projectStages(String(row.stages));
          const d=validatePipeline({format:'paipi-v1',id,kind:m?'moss':'pair',name:m?.name||row.name||id,
            rating:row.rating==='nsfw'||m?.rating==='nsfw'?'nsfw':row.rating??(m?.rating==='sfw'?'sfw':'nsfw'),
            width:m?.width??c.pair?.width??768,height:m?.height??c.pair?.height??1344,moss:m?.moss,
            source:{route:row.route,id:r.id,version:r.version},stages:spec,triggers:files(spec).map(file=>triggers(cwd,file))
          },id);
          out.set(id,d);
        }catch{/* Unsupported or non-portable records are reported by the caller. */}
      }
    }finally{db.close();}
  }catch{warnings.push('无法读取本机 Paipi 配方，仍会保留已有的图片和阶段记录。');}
  return out;
}

export function describeDependencies(root:string,recipes:PortableRecipe[],warnings:string[]){
  if(!recipes.length)return;
  try{
    const {cwd,c}=config(root);
    const missing=[...new Set(recipes.flatMap(row=>dependencies(cwd,row)))];
    if(missing.length)warnings.push('本机还缺少模型或 LoRA · '+missing.slice(0,5).map(s=>s.slice(-80)).join('、')+
      (missing.length>5?' 等 '+missing.length+' 项':''));
    if(c.portable?.enabled!==true||recipes.some(r=>r.kind==='moss'?c.moss?.enabled!==true:c.pair?.enabled===false))
      warnings.push('迁入画风默认停用。请在本机画风库配置中启用 portable 和对应的 MOSS / Pair 路线。');
  }catch{warnings.push('目标机未配置可用的本地 ComfyUI，已保存配方，暂不可重新推理。');}
}

/** Local opt-in AND local route permissions. No gallery writes, no overriding
 * revoked, hidden or conflicting native identities, no global catalog entries. */
export function availablePipelines(root:string,archive:string,wanted?:string){
  const result:PortableRecipe[]=[];
  if(!existsSync(join(archive,'pipelines')))return result;
  try{
    const {cwd,agent,c}=config(root);
    if(c.portable?.enabled!==true)return result;
    const folder=local(join(archive,'pipelines'));
    const db=existsSync(join(agent,'style-gallery.sqlite3'))?database(agent):null;
    try{
      const rated=db?.prepare('PRAGMA table_info(recipes)').all().some(row=>row.name==='rating');
      const existing=db?.prepare("SELECT hidden,reference_only,route,CASE WHEN length(stages)<=524288 THEN stages END AS stages,"+
        (rated?'rating':'NULL AS rating')+" FROM recipes WHERE id=? AND version=?");
      const files=wanted&&multiId.test(wanted)?[wanted+'.json']:readdirSync(folder);
      for(const file of files){
        if(!file.endsWith('.json'))continue;
        try{
          const d=readPipeline(archive,file.slice(0,-5));
          if(d.kind==='moss'?c.moss?.enabled!==true:c.pair?.enabled===false)continue;
          const row=existing?.get(d.source.id,d.source.version);
          // A local Pair can be the base of a MOSS composition which this
          // device has never seen. Only allow that exact, visible version.
          if(row&&(d.kind==='pair'||row.hidden||row.reference_only||row.route!==d.source.route||
            (rated&&row.rating!=='sfw'&&!(row.rating==='nsfw'&&d.rating==='nsfw'))||
            JSON.stringify(projectStages(String(row.stages)))!==JSON.stringify(d.stages)))continue;
          if(!filePresent(join(agent,d.source.route+'.api.json'))||dependencies(cwd,d).length)continue;
          result.push(d);
        }catch{/* One invalid or revoked portable entry cannot affect the native catalog. */}
      }
    }finally{db?.close();}
  }catch{/* No local activation or unresolved dependency. */}
  return result;
}

const sha=z.string().regex(/^[a-f0-9]{64}$/);
export const baseSchema=z.strictObject({
  job:z.string().regex(/^jiuguan-[a-f0-9]{32}$/),sha256:sha,seed:z.int().nonnegative(),width:dimension,height:dimension
}).refine(validArea);
export const baseName=/^([a-f0-9]{64})-([a-f0-9]{64})\.png$/;

// ComfyUI may embed its entire workflow, paths and prompt metadata in PNG
// ancillary chunks. Copy only lossless raster chunks; keep separate hashes for
// the source receipt and portable bytes. Never use a file name sent by a client.
function cleanPng(raw:Buffer,base:Base){
  check(raw.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')));
  const chunks=[raw.subarray(0,8)];
  let pos=8,seenImage=false;
  while(pos+12<=raw.length){
    const size=raw.readUInt32BE(pos),type=raw.toString('latin1',pos+4,pos+8);
    const end=pos+12+size;
    check(end<=raw.length&&crc32(raw.subarray(pos+4,end-4))===raw.readUInt32BE(end-4));
    if(pos===8)check(type==='IHDR'&&size===13&&raw.readUInt32BE(pos+8)===base.width&&raw.readUInt32BE(pos+12)===base.height);
    else check(type!=='IHDR');
    if(type==='IDAT')seenImage=true;
    if(['IHDR','PLTE','tRNS','IDAT','IEND'].includes(type))chunks.push(raw.subarray(pos,end));
    else check(/^[a-z][A-Za-z]{3}$/.test(type));
    if(type==='IEND'){
      check(end===raw.length&&size===0&&seenImage);
      return Buffer.concat(chunks);
    }
    pos=end;
  }
  throw Error('一采底图数据不完整');
}
export function captureBase(root:string,base:Base){
  baseSchema.parse(base);
  const {cwd}=config(root);
  const job=local(join(cwd,'output/PaipiAgent/MOSS-Krea2',base.job));
  const files=readdirSync(job).filter(n=>/^Krea2_[\w.-]+\.png$/.test(n));
  check(files.length===1);
  const raw=readFileSync(local(join(job,files[0]!),64*MiB));
  check(digest(raw)===base.sha256);
  const pixels=cleanPng(raw,base);
  return {name:base.sha256+'-'+digest(pixels)+'.png',pixels};
}
export function archivedBase(archive:string,base:Base,filename:string){
  const match=baseName.exec(filename);
  check(match&&match[1]===baseSchema.parse(base).sha256);
  const path=local(join(archive,'bases',filename),64*MiB);
  const pixels=readFileSync(path);
  check(digest(pixels)===match[2]&&cleanPng(pixels,base).equals(pixels));
  return {name:filename,path,sha256:match[2]!,pixels};
}
export function baseIndex(archive:string){
  const map=new Map<string,string>(),folder=join(archive,'bases');
  if(existsSync(folder))for(const file of readdirSync(local(folder))){
    const match=baseName.exec(file);
    check(match&&!map.has(match[1]!));
    map.set(match[1]!,file);
  }
  return map;
}
export function availableBase(root:string,archive:string,base:Base){
  if(!existsSync(join(archive,'bases')))return;
  if(config(root).c.portable?.enabled!==true)return;
  const filename=baseIndex(archive).get(baseSchema.parse(base).sha256);
  if(!filename)return;
  // Import/export validate PNG chunks. On redraw, the Python worker verifies
  // pixels and the file digest before copying. Don't read up to 64 MiB on
  // the chat server's event loop.
  return {path:local(join(archive,'bases',filename),64*MiB),sha256:baseName.exec(filename)![2]!};
}

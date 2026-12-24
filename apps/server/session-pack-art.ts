/** Only inert, session-scoped copies. Never query ComfyUI, run a loader, open
 * model weights, follow a package-supplied path, or write to the live catalog. */
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {ART_DB_FILE,inspectArtSchema} from './art-history.ts';
import {check,sessionKey,validPart} from './session-pack-archive.ts';
import {screenSecrets} from './session-pack-memory.ts';
import {archivedBase,baseIndex,baseName,baseSchema,captureBase,capturePipelines,describeDependencies,
  multiId,readPipeline,type PortableRecipe} from './portable-art-pipelines.ts';

type Input={source:string;target:string;sessionId:string;warnings:string[];importing:boolean};
const name=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).refine(s=>validPart(s+'.json'));
const node=z.string().regex(/^\d{1,12}$/);
const textLink=z.strictObject({node,input:z.literal('text')});
const style=z.strictObject({
  name:z.string().min(1).max(100),workflow:name,rating:z.enum(['sfw','nsfw']).optional(),
  positive:z.string().max(8192).optional(),negative:z.string().max(8192).optional(),
  bindings:z.strictObject({positive:textLink,negative:textLink.optional(),output:node,
    seed:z.strictObject({node,input:z.enum(['seed','noise_seed'])})}),
});
// Use only the built-in node subset understood by comfy-bridge.ts. Do not
// call its executable discovery path; that also inspects local model files.
const builtIn=z.enum([
  'CheckpointLoaderSimple','UNETLoader','VAELoader','CLIPLoader','DualCLIPLoader','CLIPSetLastLayer',
  'CLIPTextEncode','EmptyLatentImage','EmptySD3LatentImage','KSampler','KSamplerAdvanced',
  'LoraLoader','LoraLoaderModelOnly','VAEDecode','VAEDecodeTiled','PreviewImage','SaveImage',
  'ModelSamplingDiscrete','ModelSamplingSD3','ModelSamplingAuraFlow','ModelSamplingFlux',
]);
const graph=z.record(node,z.strictObject({
  class_type:builtIn,_meta:z.strictObject({title:z.string()}).optional(),
  inputs:z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),z.union([
    z.string(),z.number(),z.boolean(),z.tuple([node,z.int().nonnegative()]),
  ])),
}));
function plain(path:string,directory:boolean){
  const stat=lstatSync(path);
  check(!stat.isSymbolicLink()&&!relative(path,realpathSync.native(path))&&
    (directory?stat.isDirectory():stat.isFile()&&stat.nlink===1),'画风归档路径无效');
  return stat;
}
function read(root:string,folder:'styles'|'workflows',id:string){
  plain(root,true);plain(join(root,folder),true);
  const file=join(root,folder,name.parse(id)+'.json');
  check(plain(file,false).size<=(folder==='styles'?65536:1024*1024),'画风卡或工作流过大');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file));
  screenSecrets(text);
  const result=JSON.parse(text,(k,v)=>{
    check(!/(?:^|[_-])(?:script|password|secret|token|cookie|api[_-]?key|authorization|credential)(?:$|[_-])/i.test(k)
      &&k!=='__proto__'&&k!=='constructor','画风配置含敏感参数');
    if(typeof v==='string')check(!/(?:^[\\/]|[a-z]:[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)|\.(?:bat|cmd|exe|sh|py|js|ps1|vbs)\s*$|\x00)/i.test(v),
      '画风配置含不可移植路径');
    return v;
  });
  screenSecrets(JSON.stringify(result));
  return result;
}
function linked(input:Input){
  const ids=new Map<string,Set<string>>();
  const bases=new Map<string,z.infer<typeof baseSchema>>();
  const file=join(input.importing?input.target:input.source,ART_DB_FILE);
  if(!existsSync(file))return {ids,bases};
  plain(file,false);
  // On import, inspect only the trusted database newly built by transferMedia.
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    inspectArtSchema(db);
    for(const r of db.prepare(`SELECT style,NULL AS workflow FROM art_preferences WHERE session=?
      UNION SELECT json_extract(payload,'$.styleId'),json_extract(payload,'$.workflow') FROM art_renders WHERE session=?`).iterate(input.sessionId,input.sessionId)){
      if(typeof r.style!=='string'||!r.style)continue;
      if(!ids.has(r.style))ids.set(r.style,new Set());
      if(typeof r.workflow==='string'&&r.workflow)ids.get(r.style)!.add(r.workflow);
    }
    for(const row of db.prepare("SELECT payload FROM art_renders WHERE session=? AND json_type(payload,'$.base')='object'").iterate(input.sessionId)){
      const value=JSON.parse(String(row.payload));
      if(typeof value.styleId!=='string'||!/^pair-[a-f0-9]{24}$/.test(value.styleId))continue;
      const parsed=baseSchema.safeParse(value.base);
      if(parsed.success)bases.set(parsed.data.sha256,parsed.data);
    }
  }finally{db.close();}
  return {ids,bases};
}
function inventory(root:string){
  plain(root,true);
  const files=new Set<string>();
  for(const dir of readdirSync(root)){
    check(['styles','workflows','pipelines','bases'].includes(dir),'画风归档包含无关目录');
    plain(join(root,dir),true);
    for(const file of readdirSync(join(root,dir))){
      check(dir==='bases'?baseName.test(file):file.endsWith('.json')&&name.safeParse(file.slice(0,-5)).success,'不支持的画风归档文件');
      files.add(dir+'/'+file);
    }
  }
  return files;
}

export async function transferArtExtras(input:Input):Promise<number>{
  const {source,target,sessionId,importing,warnings}=input;
  sessionKey.parse(sessionId);
  const local=join('portable-extras',sessionId,'art'),stage=join('extras','art');
  const archive=join(source,importing?stage:local);
  if(importing&&!existsSync(archive))return 0;
  const {ids,bases}=linked(input),expected=importing?inventory(archive):undefined;
  const out=join(target,importing?local:stage),written=new Set<string>();
  let skipped=0,count=0;
  const put=(dir:string,file:string,raw:string|Buffer)=>{
    const key=dir+'/'+file+(dir==='bases'?'':'.json');
    if(written.has(key))return;
    mkdirSync(join(out,dir),{recursive:true});
    plain(out,true);plain(join(out,dir),true);
    writeFileSync(join(out,key),raw,{flag:'wx',mode:0o600});
    written.add(key);
  };
  const library=resolve('art-library'),recipes:PortableRecipe[]=[];
  const fresh=importing?new Map<string,PortableRecipe>():capturePipelines(library,
    new Set([...ids.keys()].filter(id=>multiId.test(id)&&!existsSync(join(archive,'pipelines',id+'.json')))),warnings);
  for(const [id,workflows] of ids){
    if(multiId.test(id)){
      if(importing&&!expected!.has('pipelines/'+id+'.json'))continue;
      let recipe:PortableRecipe;
      try{
        recipe=fresh.get(id)??readPipeline(archive,id);
        const workflow=recipe.kind==='moss'?'MOSS → Krea2 → Anima':recipe.stages.anima?'Krea2 → Anima':'Krea2';
        check(!workflows.size||workflows.has(workflow)||recipe.moss?.workflow.startsWith('caption-')&&
          (workflows.has('MOSS → Anima')||workflows.has('MOSS → Anima / Krea2 → Anima')));
        screenSecrets(JSON.stringify(recipe));
      }catch{
        if(importing)throw Error('多阶段配方与原会话不符或含不支持的参数');
        skipped++;continue;
      }
      put('pipelines',id,JSON.stringify(recipe));recipes.push(recipe);count++;
      continue;
    }
    if(importing&&!expected!.has('styles/'+id+'.json'))continue;
    let workflow:string,cardJson:string,graphJson:string;
    try{
      check(name.safeParse(id).success);
      const root=importing||existsSync(join(archive,'styles',id+'.json'))?archive:resolve('art-library');
      const card=style.parse(read(root,'styles',id));
      workflow=card.workflow;
      check(!workflows.size||workflows.has(workflow),'画风与会话记录不符');
      const nodes=graph.parse(read(root,'workflows',workflow));
      const b=card.bindings;
      check(Object.keys(nodes).length<=128&&nodes[b.positive.node]?.class_type==='CLIPTextEncode'&&
        (!b.negative||nodes[b.negative.node]?.class_type==='CLIPTextEncode')&&
        ['KSampler','KSamplerAdvanced'].includes(nodes[b.seed.node]?.class_type??'')&&
        ['PreviewImage','SaveImage'].includes(nodes[b.output]?.class_type??''),'画风与工作流节点不符');
      cardJson=JSON.stringify(card);graphJson=JSON.stringify(nodes);
      const prior='workflows/'+workflow+'.json';
      if(written.has(prior))check(readFileSync(join(out,prior),'utf8')===graphJson,'同名工作流内容不同');
    }catch{
      if(importing)throw Error('画风卡或工作流归属、内容或安全检查未通过');
      skipped++;continue;
    }
    put('workflows',workflow,graphJson);put('styles',id,cardJson);count++;
  }
  const prior=baseIndex(archive);
  let missing=0,carried=0;
  for(const base of bases.values()){
    const file=prior.get(base.sha256);
    if(importing&&!file)continue;
    let value;
    try{
      value=file?archivedBase(archive,base,file):captureBase(library,base);
    }catch{
      if(importing)throw Error('一采底图与回执不符或包含未清理的附加信息');
      missing++;continue;
    }
    put('bases',value.name,value.pixels);carried++;
  }
  if(expected)check(expected.size===written.size&&[...expected].every(file=>written.has(file)),'画风归档含未关联文件');
  if(missing)warnings.push('有 '+missing+' 张 Krea2 一采底图缺失或已更改，保留成图，后续需从一采重新生成。');
  if(recipes.length||carried){
    warnings.push('随包携带 MOSS 三阶段 '+recipes.filter(r=>r.kind==='moss').length+' 份、Pair 配方 '+recipes.filter(r=>r.kind==='pair').length+' 份、Krea2 一采底图 '+carried+' 张。');
    if(importing)describeDependencies(library,recipes,warnings);
  }
  if(skipped)warnings.push('有 '+skipped+' 项画风来自外部库、缺少文件、版本不符或不适合携带，仅保留已有出图记录和提示词。');
  if(count&&!importing)warnings.push('画风卡和工作流是归档时的只读 JSON，不含模型，不会自动启用。');
  return count;
}

import {cleanMossCaption,cleanNarrative,cleanTagLine,promptLimits,stageNegatives,validateAnima,validateMoss} from './art-prompt-validation.ts';
import { spawn,execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { mossOptions, type MossOptions, assertArtCanvas, type ArtCanvasDimensions, type ArtFrame, type ArtRecord, type ArtPose, type StylePolicy } from '../../packages/core/public/art.ts';
import { randomUUID } from 'node:crypto';
import { cancelComfyPrompts, type ComfyImage, type ArtStyle } from './comfy-bridge.ts';
import {availableBase,availablePipelines} from './portable-art-pipelines.ts';

export class ComfyMossError extends Error {}
export type MossBox = NonNullable<ArtFrame['boxes']>[number];
export type MossStage = MossOptions & {
  canvas?:ArtCanvasDimensions;
  stage: 'moss' | 'krea2' | 'anima';
  status: 'prepared' | 'queued' | 'done';
  positive: string; negative: string; seed: number; denoise: number;
  artistChain?: string; promptId?: string;
};
export type MossRequest = MossOptions & {
  stylePolicy?:StylePolicy;
  seed?:number;
  base?:ArtRecord['base'];
  onKreaBase?:(receipt:NonNullable<ArtRecord['base']>)=>void;
  mossBase?:ArtRecord['mossBase'];
  geometryVersion?:number;
  onMossBase?:(receipt:NonNullable<ArtRecord['mossBase']>)=>void;
  pose?:ArtPose;
  canvas?:ArtCanvasDimensions;
  monitorClient?:string;
  /** Server-constructed session path only. Never parsed from an API request. */
  portableDir?:string;
  styleId: string; expectedFingerprint?: string;
  artDirection?:string; controlEnd?:number; noPhotoBg?:boolean;
  moss: string; positive: string; negative?: string; anima: string; boxes: MossBox[];
  onWarnings?: (messages:string[])=>void;
  signal?: AbortSignal; onStage?: (stage: MossStage) => void;
};
type Style = ArtStyle & { kind: 'moss' };
export type PairStyle = ArtStyle & {kind:'pair';rating:'sfw'|'nsfw';stages:string[];denoise?:number};
type PairRequest = Omit<MossRequest,'boxes'|'moss'|'mossBase'|'onMossBase'|'onKreaBase'> & {
  base?:ArtRecord['base']; denoise?:number;vision?:boolean;
  onBase:(base:NonNullable<ArtRecord['base']>,preview?:string)=>Promise<string>;
};
type Recipe = { id: string; version: string; name: string; width: number; height: number; krea: number; anima: number };
type Library = { enabled: boolean; styles: Style[]; reason?: string };
const badConfig = '请核对本机 ComfyUI 目录、Python、端口和画皮鬼工作流库。';
const disabled = '本机 MOSS 三阶段配图未启用。';
const badInput = '请检查 MOSS 分区、Krea2 描述和 Anima 标签。';
const failed = '配图进程异常结束，请检查本机 Python 环境和画皮鬼依赖。';
const maxReply = 16 * 1024 * 1024;
const source = resolve(import.meta.dirname, '../..');
// Both Windows launchers set the project as cwd, even for a versioned runtime.
const runner = join(basename(source) === 'dist-runtime' ? process.cwd() : source, 'tools/art-library/moss_runner.py');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function check(value: unknown, message = badConfig): asserts value {
  if (!value) throw new ComfyMossError(message);
}
function local(path: string, limit?: number) {
  check(typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path));
  const file = resolve(path);
  const stat = lstatSync(file);
  check(!relative(file, realpathSync.native(file))
    && (limit === undefined ? stat.isDirectory() : stat.isFile() && stat.size <= limit));
  return file;
}
function read(path: string, limit: number) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(local(path, limit))));
}
function dimension(n: unknown): n is number {
  return typeof n === 'number' && n >= 256 && n <= 2048 && n % 16 === 0;
}
function denoise(n: unknown): n is number {
  return typeof n === 'number' && n > 0 && n <= 1;
}

function galleryDb(agent:string) {
  return new DatabaseSync(local(join(agent,'style-gallery.sqlite3'),2**31),{readOnly:true});
}

export function optionalArtPreview(root:string,data:Buffer,signal:AbortSignal){
  try{return inspectArtImage(root,data,true,signal);}
  catch{return Promise.resolve({preview:undefined});}
}
export function inspectArtImage(root:string,data:Buffer,preview:boolean,signal:AbortSignal){
  const config=read(join(local(resolve(root)),'config.json'),16384);
  const exe=local(config.python,512*1024*1024);
  check(config.enabled===true&&/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(exe))&&data.length<=32*1024**2);
  const script=local(join(runner,'../image_probe.py'),2**20);
  return new Promise<{probe:import('../../packages/core/public/art.ts').RevisionPreview['probe'];preview?:string}>((accept,reject)=>{
    const child=execFile(exe,['-B','-I',script,...preview?['--preview']:[]],{signal,windowsHide:true,timeout:15000,
        env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP}},
      (error,out)=>{
        try{
          if(error)throw error;
          const result=JSON.parse(out);
          if(preview)check(/^\/9j\/[A-Za-z0-9+/=]+$/.test(result.preview)&&result.preview.length<800000);
          const {grid,gradient,mean,median,dark,bright,nw,sat,lit,shadow,labels}=result.probe;
          check(Array.isArray(grid)&&grid.length===36&&[...grid,gradient,mean,median,dark,bright,nw,sat,lit,shadow]
            .every(v=>typeof v==='number'&&v>=0&&v<=1)&&Array.isArray(labels)
            &&labels.every(v=>['画面偏暗','近白区域较多，注意高光烧白'].includes(v)));
          accept({probe:{grid,gradient,mean,median,dark,bright,nw,sat,lit,shadow,labels},...preview?{preview:result.preview}:{}});
        }catch{reject(new ComfyMossError('无法读取成图，请检查本机 Python 与 Pillow。'));}
      });
    child.stdin?.on('error',()=>{});
    child.stdin?.end(data);
  });
}

function pythonRunner(python:string,agent:string) {
  local(runner, 2 ** 20);
  local(join(agent,'moss_krea.py'), 2 ** 20);
  const exe=local(python,512*1024*1024);
  check(/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(exe)));
  return exe;
}

function mossRatings(agent:string) {
  const ratings=new Map<string,ArtStyle['rating']>();
  const db=galleryDb(agent);
  try {
    // Older MOSS galleries predate ratings. A read error on a rated gallery
    // must not make its restricted recipes available to a normal session.
    const rated=db.prepare('PRAGMA table_info(recipes)').all().some(column=>column.name==='rating');
    for (const row of db.prepare(`SELECT id,version,${rated?'rating':'NULL AS rating'} FROM recipes
      WHERE COALESCE(hidden,0)=0 AND COALESCE(reference_only,0)=0 AND route IN ('0822','1028pi')`).iterate()) {
      if (!rated || row.rating==='sfw'||row.rating==='nsfw') ratings.set(`${row.id}:${row.version}`,rated?row.rating as ArtStyle['rating']:undefined);
    }
  } finally {db.close();}
  return ratings;
}

// Only recipe references and sampling parameters are read. Do not import sample jobs, prompts or artwork.
function catalog(root: string) {
  try {
    const path = join(local(resolve(root)), 'config.json');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    check(stat, disabled);
    check(stat.nlink === 1);
    const { enabled, port = 8188, python, comfyRoot, moss } = read(path, 16384);
    check(enabled === true && moss?.enabled === true, disabled);
    check(Number.isInteger(port) && port >= 1024 && port <= 65535);
    const cwd = local(comfyRoot);
    const agent = local(join(cwd, 'user/default/paipi_agent'));
    const exe=pythonRunner(python,agent);
    const rows = read(join(agent, 'workflow-library.json'), 4 * 1024 * 1024);
    check(Array.isArray(rows) && rows.length <= 2048);
    check((moss.width === undefined && moss.height === undefined) || (dimension(moss.width) && dimension(moss.height)));
    const recipes = new Map<string, Recipe>();
    const ratings=mossRatings(agent);
    const names = new Map<string, number>();
    const styles: Style[] = [];
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !/^(?:svg|caption)-moss-[\w-]{1,120}$/.test(row.id)
        || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 128 || /[\\/\x00-\x1f]/.test(row.name)
        || typeof row.recipe?.id !== 'string' || typeof row.recipe.version !== 'string'
        || !/^style-[\da-f]{16}$/.test(row.recipe.id) || !/^[\da-f]{64}$/.test(row.recipe.version)) continue;
      const isCaption=row.id.startsWith('caption-moss-');
      const sibling=isCaption&&rows.find(b=>b?.route_mode==='B'&&typeof b.id==='string'&&b.id.startsWith('caption-moss-')
        &&Array.isArray(b.stages)&&b.stages.join(',')==='moss,krea2,anima'
        &&b.recipe?.id===row.recipe.id&&b.recipe.version===row.recipe.version);
      if(isCaption&&(row.route_mode!=='A'||!Array.isArray(row.stages)||row.stages.join(',')!=='moss,anima'||!denoise(sibling?.preferred_anima?.denoise)))continue;
      const size = /^(\d{3,4})[×x](\d{3,4})$/.exec(row.size);
      const width = moss.width ?? Number(size?.[1]), height = moss.height ?? Number(size?.[2]);
      const krea = (sibling||row).preferred_krea?.denoise ?? Number(/^Krea2-([01]\.\d\d)\.api\.json$/.exec(row.assets?.krea)?.[1]);
      const anima = row.preferred_anima?.denoise ?? Number(/^Anima-([01]\.\d\d)-from-Krea2-[01]\.\d\d\.api\.json$/.exec(row.assets?.anima)?.[1]);
      if (!dimension(width) || !dimension(height) || !denoise(krea) || !denoise(anima)) continue;
      try { assertArtCanvas({width,height}); } catch { continue; }
      const recipe = { id: row.recipe.id, version: row.recipe.version, name: isCaption?row.name.split(' · ')[0]:row.name, width, height, krea, anima,
        ...(isCaption?{workflowB:sibling.id,animaB:sibling.preferred_anima.denoise,steps:row.moss_steps}:{}) };
      if (!ratings.has(`${recipe.id}:${recipe.version}`)) continue;
      const id = 'moss-' + digest(row.id).slice(0, 24);
      check(!recipes.has(id));
      recipes.set(id, recipe);
      const count = (names.get(row.name) ?? 0) + 1;
      names.set(row.name, count);
      const rating=row.rating==='nsfw'?'nsfw':ratings.get(`${recipe.id}:${recipe.version}`)??(row.rating==='sfw'?'sfw':undefined);
      styles.push({ id, canvas:{width,height}, name: count === 1 ? recipe.name : row.name + ' #' + count, kind: 'moss', workflow: 'MOSS → Krea2 → Anima',
        ...(isCaption?{supportsCaption:true,mossRoute:'A' as const,defaultAnimaDenoise:anima,defaultAnimaDenoiseB:sibling.preferred_anima.denoise,defaultKreaDenoise:krea,mossSteps:row.moss_steps,workflow:'MOSS → Anima / Krea2 → Anima'}:{}),
        ...(rating?{rating}:{}),fingerprint: digest(JSON.stringify({ cwd, exe, port, id, recipe, rating })) });
    }
    check(styles.length, '画皮鬼工作流库没有可用的 MOSS 三阶段配方。');
    return { cwd, exe, port, styles, recipes };
  } catch (error) {
    throw error instanceof ComfyMossError ? error : new ComfyMossError(badConfig);
  }
}

function gallery(root:string) {
  const path=join(local(resolve(root)),'config.json');
  check(lstatSync(path).nlink===1);
  const config=read(path,16384);
  check(config.enabled===true);
  const cwd=local(config.comfyRoot);
  const agent=local(join(cwd,'user/default/paipi_agent'));
  return {agent,cwd,config};
}

// Read the same three JSON indexes as palette.py. Importing its node engines
// would load third-party Python and mutable outfit stores in the server.
export function aestheticHints(root:string,intent='',allowOutfit=false,creativePool=false) {
  try {
    const {agent,cwd}=gallery(root);
    let aspect='';
    try {
      const direction=JSON.parse(intent);
      const {width,height}=direction.canvas??{};
      if(width!==height) aspect=width>height?'landscape':'portrait';
      // Match content, not property names like "camera", or hidden identities.
      intent=[direction.framing,direction.camera,direction.foreground,direction.action,direction.pose,
        direction.focus,direction.lightPath,direction.values,direction.palette,direction.context?.lighting,
        direction.context?.location,direction.style].join(' ');
    } catch { /* Free text is also a valid query. */ }
    const aliases=[
      [/虚焦|景深|失焦|散景/,'shallow depth of field'],
      [/特写|近景/,'tight framing'],
      [/逆光|明暗对比|强反差/,'chiaroscuro'],
      [/幽暗|昏黄|昏暗/,'low-key lighting'],
      [/点色|点缀色/,'spot color'],
      [/室内|台灯|房间/,'interior'],
    ] as const;
    const query=[intent.toLowerCase().slice(0,16384),...aliases.filter(([re])=>re.test(intent)).map(([,hint])=>hint)].join(' ');
    const rows=(file:string,key:string):Record<string,unknown>[]=>{
      try {
        const values=read(file,1024*1024)?.[key];
        return Array.isArray(values)?values.filter(row=>row && typeof row==='object'):[];
      } catch {return [];}
    };
    const rank=(label:string)=>{
      const parts=label.toLowerCase().match(/[a-z]{3,}/g)?.filter(word=>!['the','and','with','for','from'].includes(word))??[];
      const terms=new Set([...parts,...Array.from(label.matchAll(/(?=(\p{Script=Han}{2}))/gu),m=>m[1])]);
      return [...terms].reduce((score,word)=>score+Number(query.includes(word)),0);
    };
    const pool:{group:string;score:number;text:string}[]=[];
    for(const row of rows(join(agent,'aesthetic_terms.json'),'terms')){
      if(typeof row.text!=='string'||typeof row.group!=='string') continue;
      pool.push({group:row.group,score:rank(row.label+' '+row.text),text:'paipi:aesthetic '+row.text.slice(0,88)});
    }
    const nodes=join(cwd,'custom_nodes');
    for(const row of rows(join(nodes,'Comfyui-K2-Editorial/presets/manifest.json'),'motifs')){
      if(aspect && row.aspect && row.aspect!=='both' && aspect!==row.aspect)continue;
      if(!Array.isArray(row.tags))continue;
      const hint=[row.zh,row.title,...row.tags].filter(Boolean).join(' ').slice(0,150);
      pool.push({group:'motif',score:rank(hint),text:'k2:motif '+(creativePool?row.tags.join(', ').slice(0,150):hint)});
    }
    if(allowOutfit){
      for(const row of rows(join(nodes,'Comfyui-Anima-Wardrobe-V6/presets/outfit_library.json'),'outfits')){
        if(!Array.isArray(row.tags)||Number(row.level??0)>1)continue;
        const hint=row.tags.join(', ').slice(0,150);
        pool.push({group:'outfit',score:rank(row.zh+' '+row.cat+' '+hint),text:'v6:outfit 仅补缺，服饰设定优先 '+hint});
      }
    }
    const result=new Map<string,string>();
    // Glossary entries are local data, never paths or markup for the writer.
    const safe=pool.filter(row=>!/[<>\\\x00-\x1f]|[a-z]:\/|(?:^|\s)\/|file:/i.test(row.text));
    if(creativePool){
      const excluded=/futa|penis|skinsuit|nsfw|ccxp|cunnyfunky|looking at viewer|formidable/i;
      // Seed paragraphs describe specific people. Extract only reusable material and lighting phrases.
      const seeds=rows(join(nodes,'Comfyui-K2-Editorial/presets/seeds_motifs.json'),'seeds');
      const phrases=(key:string,pattern:RegExp)=>seeds.flatMap(row=>{
        const text=(row.sections as Record<string,string>|undefined)?.[key];
        return typeof text==='string'&&!excluded.test(text)?text.toLowerCase().match(pattern)??[]:[];
      });
      const motifs=phrases('s04_motif',/\b(?:(?:floating|hanging|colossal|transparent|polished|curved|golden|silver|glass|crystal|silk|metal|paper|water|stone) ){1,3}(?:arches|panels?|columns?|filaments?|curtains?|petals?|ribbons?|frames?|rings?|lanterns?|mirrors?|threads?|shards?|spheres?|droplets?|veil|walls?|beads?|flowers?|lattice|screens?|plates?)\b/g);
      const lights=phrases('s21_light',/\b(?:(?:soft|cool|cold|warm|pale|bright|diffuse|white|blue|golden|amber|broad|narrow|rim|key|fill|side|overhead|pink|cyan) ){1,4}(?:light|lighting|glow|backlight|key|fill|rim|highlights?|reflections?)\b/g);
      if(motifs.length)result.set('motif','k2:motif '+motifs[Math.floor(Math.random()*motifs.length)]);
      if(lights.length)result.set('light','k2:light '+lights[Math.floor(Math.random()*lights.length)]);
      for(const group of ['motif','light','outfit']){
        if(result.has(group))continue;
        const candidates=safe.filter(item=>item.group===group&&!excluded.test(item.text));
        const pick=candidates[Math.floor(Math.random()*candidates.length)];
        if(pick)result.set(group,pick.text);
      }
      return [...result.values()].join('; ');
    }
    for(const row of safe.sort((a,b)=>b.score-a.score)){
      if(row.score>0&&!result.has(row.group))result.set(row.group,row.text);
      if(result.size===3)break;
    }
    // A sparse local glossary may have no exact match. Offer one optional
    // lighting reference only when the scene has no established key light.
    if(!result.size&&!/台灯|烛光|夜|昏暗|low.key|night|moonlight/i.test(intent)){
      const fallback=safe.find(row=>row.group==='light');
      if(fallback)result.set('light',fallback.text);
    }
    return [...result.values()].join('; ');
  } catch {return '';}
}

function validStage(stage:Record<string,unknown> | undefined) {
  return stage && typeof stage.model==='string' && stage.model.trim() && Array.isArray(stage.loras)
    && Number.isInteger(stage.steps) && Number(stage.steps)>0 && Number.isFinite(stage.cfg)
    && typeof stage.sampler==='string' && typeof stage.scheduler==='string';
}

function pairs(root:string) {
  const {agent,cwd,config}=gallery(root);
  const {port=8188,python,pair}=config;
  check(pair?.enabled!==false);
  const width=pair?.width??768,height=pair?.height??1344;
  check(Number.isInteger(port) && port>=1024 && port<=65535 && dimension(width) && dimension(height));
  assertArtCanvas({width,height});
  const exe=pythonRunner(python,agent);
  local(join(agent,'art_trials.py'),2**20);
  const db=galleryDb(agent);
  const styles:PairStyle[]=[];
  const recipes=new Map<string,object>();
  try {
    const rows=db.prepare(`SELECT id,version,name,route,rating,stages FROM recipes r
      WHERE COALESCE(hidden,0)=0 AND COALESCE(reference_only,0)=0 AND route IN ('0822','1028pi')
      AND EXISTS (SELECT 1 FROM verdicts v WHERE v.id=r.id AND v.version=r.version AND v.verdict IN ('up','approve'))
      ORDER BY pinned DESC, trim(coalesce(name,'')) NOT IN ('','未命名画风') DESC,name,id,version`).iterate();
    for (const row of rows) {
      let spec;
      try {spec=JSON.parse(String(row.stages));} catch {continue;}
      if (!validStage(spec?.krea) || (spec.anima!=null && !validStage(spec.anima))
        || !['sfw','nsfw'].includes(String(row.rating))) continue;
      const id='pair-'+digest(JSON.stringify([row.id,row.version])).slice(0,24);
      const recipe={id:row.id,version:row.version,route:row.route,width,height,rating:row.rating,hash:digest(String(row.stages))};
      recipes.set(id,recipe);
      const name=String(row.name||'').trim();
      styles.push({id,canvas:{width,height},name:name && name!=='未命名画风'?name:`${row.route} · ${id.slice(-6)}`,kind:'pair',
        rating:row.rating as PairStyle['rating'],workflow:spec.anima?'Krea2 → Anima':'Krea2',
        stages:spec.anima?['krea','anima']:['krea'],
        ...(spec.anima?{denoise:Math.max(.18,Math.min(.36,Number(spec.anima.denoise)||.27))}:{}),
        fingerprint:digest(JSON.stringify({cwd,exe,port,recipe}))});
    }
  } finally {db.close();}
  return {cwd,exe,port,styles,recipes};
}

export function getPairStyles(root:string):PairStyle[] {
  try {return pairs(root).styles;} catch {return [];}
}

function transferred(root:string,archive:string,id?:string){
  const cards=availablePipelines(root,archive,id);
  if(!cards.length)return [];
  const {agent,cwd,config}=gallery(root);
  const port=config.port??8188;
  check(Number.isInteger(port)&&port>=1024&&port<=65535);
  const exe=pythonRunner(config.python,agent);
  local(join(agent,'style_loras.py'),2**20);
  return cards.flatMap(d=>{
    if(d.kind==='pair'&&!lstatSync(join(agent,'art_trials.py'),{throwIfNoEntry:false}))return [];
    if(d.kind==='pair')local(join(agent,'art_trials.py'),2**20);
    const fingerprint='portable:'+digest(JSON.stringify({cwd,exe,port,d}));
    const canvas={width:d.width,height:d.height};
    try {assertArtCanvas(canvas);} catch {return [];}
    const common={canvas,id:d.id,name:'迁入 · '+d.name,rating:d.rating,fingerprint};
    const style:Style|PairStyle=d.kind==='moss'?
      {...common,kind:'moss',...(d.moss?.workflow.startsWith('caption-')?{supportsCaption:true,mossRoute:'A' as const,defaultAnimaDenoise:d.moss.anima,defaultKreaDenoise:d.moss.krea}:{}),workflow:'MOSS → Krea2 → Anima'}:
      {...common,kind:'pair',workflow:d.stages.anima?'Krea2 → Anima':'Krea2',
        stages:d.stages.anima?['krea','anima']:['krea'],
        ...(d.stages.anima?{denoise:Math.max(.18,Math.min(.36,d.stages.anima.denoise??.27))}:{})};
    const recipe={...d.source,width:d.width,height:d.height,rating:d.rating,name:d.name,
      ...(d.moss?{krea:d.moss.krea,anima:d.moss.anima}:{}),portable:{stages:d.stages,triggers:d.triggers}};
    return [{cwd,exe,port,style,recipe}];
  });
}
export function getTransferredStyles(root:string,archive:string){
  try{return transferred(root,archive).map(r=>r.style);}catch{return [];}
}
function planningSource(root:string,req:MossRequest|PairRequest,kind:'pair'|'moss'){
  if(req.expectedFingerprint?.startsWith('portable:')){
    check(req.portableDir);
    const item=transferred(root,req.portableDir,req.styleId).find(r=>r.style.kind===kind&&r.style.fingerprint===req.expectedFingerprint);
    check(item,'迁入配方已停用、更改或缺少依赖，请核对本机配置。');
    return item;
  }
  const {cwd,exe,port,styles,recipes}=kind==='pair'?pairs(root):catalog(root);
  const style=styles.find(item=>item.id===req.styleId);
  check(style&&(req.expectedFingerprint===undefined||style.fingerprint===req.expectedFingerprint),'画风已更新，请重新选择。');
  return {cwd,exe,port,style,recipe:recipes.get(style.id)};
}
export function renderPairImage(root:string,req:PairRequest) {
  const {cwd,exe,port,style,recipe}=planningSource(root,req,'pair');
  check(style.kind==='pair');
  const dual=style.stages.includes('anima');
  check(!req.base || dual,badInput);
  let portableBase;
  try{if(req.portableDir&&req.base)portableBase=availableBase(root,req.portableDir,req.base);}
  catch{throw new ComfyMossError('迁入的一采底图不可用，请检查本机授权或重绘。');}
  return worker(cwd,exe,{port,recipe,pair:true,base:req.base,portableBase,vision:req.vision,
    positive:narrative(req.positive),...stageNegatives(prompt(req.negative??'',promptLimits.krea,true)),
    anima:dual?tagLine(req.anima,req.positive):'',denoise:req.denoise??style.denoise},req,
    req.base?['anima']:dual?['krea2','anima']:['krea2']);
}

export function getMossLibrary(root: string): Library {
  try { return { enabled: true, styles: catalog(root).styles }; }
  catch (error) { return { enabled: false, styles: [], reason: error instanceof ComfyMossError ? error.message : badConfig }; }
}

function prompt(value: string, limit:number = promptLimits.krea, optional = false) {
  check(typeof value === 'string' && (optional || value.trim()) && value.length <= limit
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f<>]/.test(value), badInput);
  return value.trim();
}
function narrative(value:string) {
  check(typeof value==='string' && value.length<=promptLimits.krea && !value.includes('\0'),badInput);
  const cleaned=cleanNarrative(value);
  check(cleaned,badInput);
  return cleaned;
}
function tagLine(value:string,positive:string) {
  check(typeof value==='string',badInput);
  const issue=validateAnima(value,cleanNarrative(positive)).find(item=>item.severity==='error');
  if (issue) throw new ComfyMossError(issue.message);
  return cleanTagLine(value);
}
function caption(value:string,limit:number,label?:MossBox['label']) {
  check(typeof value==='string' && value.length<=limit && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value),badInput);
  const cleaned=cleanMossCaption(value);
  const issue=validateMoss(cleaned,label).find(item=>item.severity==='error');
  if (issue) throw new ComfyMossError(issue.message);
  return cleaned;
}
function safeBox(box: MossBox) {
  check(box?.label === 'character' || box?.label === 'object', badInput);
  const { bbox,role,depth } = box;
  check(Array.isArray(bbox) && bbox.length === 4 && bbox.every(n => Number.isInteger(n) && n >= 0 && n <= 1000)
    && bbox[2] - bbox[0] >= 4 && bbox[3] - bbox[1] >= 4, badInput);
  check((role===undefined||['primary','secondary','background'].includes(role))&&
    (depth===undefined||Number.isInteger(depth)&&depth>=0&&depth<=255),badInput);
  // Alphabetic field order matches Python's sort_keys. JSON omits absent
  // depth/role, preserving existing receipts for unlayered layouts.
  return {bbox:[...bbox],caption:caption(box.caption,768,box.label),depth,label:box.label,role};
}
const reasons: Record<string, string> = {
  protocol: '本机 MOSS 协议不兼容，请核对控制、像素编译器与五参工作流接口。',
  mossBase:'留存的 MOSS 构图已移除或改变，请全重绘。',
  base: '留存的 Krea2 底图已移除或改变，请重绘。',
  recipe: '请核对画皮鬼的画风版本、LoRA 文件与触发词。',
  layout: 'MOSS 构图失败，请核对分区是否被完全遮挡，以及本机 SVG 依赖。',
  submit: 'ComfyUI 未确认接收本阶段，请检查本机服务和工作流节点。',
  render: 'ComfyUI 本阶段执行失败或未返回对应图片，请检查服务与显存。',
  image: 'Anima 已返回，生成 WebP 预览失败，请检查本机 Pillow。'
};
const sequence = ['moss', 'krea2', 'anima'] as const;
const statuses = ['prepared', 'queued', 'done'] as const;

// One acknowledged event at a time. A persistence failure, cancellation, or child exit must
// stop the chain before another prompt can be posted. Never pipe Python output to API logs.
// Same canonical geometry as pipeline() in moss_runner.py, independent of Krea/Anima edits.
export function mossLayoutHash(layout:{boxes:MossBox[];moss:string},canvas:ArtCanvasDimensions,pose?:ArtPose,geometryVersion=0){
  check(Number.isSafeInteger(geometryVersion)&&geometryVersion>=0&&Array.isArray(layout.boxes)&&layout.boxes.length<=8,reasons.mossBase);
  const boxes=layout.boxes.map(safeBox);
  return digest(JSON.stringify({boxes,canvas:[canvas.width,canvas.height],geometryVersion,
    moss:caption(layout.moss,promptLimits.moss),pose:pose??null}));
}
export async function renderMossImage(root: string, req: MossRequest): Promise<ComfyImage> {
  const {cwd,exe,port,recipe,style}=planningSource(root,req,'moss');
  const route=style.supportsCaption?req.mossRoute??'A':'B';
  const steps=route==='A'?['moss','anima']:sequence;
  const options=style.supportsCaption?{
    promptMode:'caption',mossRoute:route,mossPreset:req.mossBase?.mossPreset??req.mossPreset??'random',
    mossSteps:req.mossBase?.mossSteps??req.mossSteps??style.mossSteps??20,
    mossSeed:req.mossBase?.mossSeed??req.mossSeed,
    animaDenoise:req.animaDenoise??(route==='A'?style.defaultAnimaDenoise??.22:style.defaultAnimaDenoiseB??.18),
    kreaDenoise:route==='B'?req.kreaDenoise??style.defaultKreaDenoise??.60:undefined,
  }:{promptMode:'svg'};
  check(!(route==='A'&&req.base)&&[req.kreaDenoise,req.animaDenoise].every(v=>v===undefined||v>=.05&&v<=.95),badInput);
  check(Array.isArray(req.boxes) && req.boxes.length <= 8, badInput);
  const input = { ...options, port, recipe: {...recipe, rating:style.rating}, pose:req.pose, boxes: req.boxes.map(safeBox),
    artDirection:req.artDirection,controlEnd:req.controlEnd,noPhotoBg:req.noPhotoBg,
    moss:caption(req.moss,promptLimits.moss), positive:narrative(req.positive),
    ...stageNegatives(prompt(req.negative??'',promptLimits.krea,true)), anima:tagLine(req.anima,req.positive) };
  const geometryVersion=req.geometryVersion??0;
  const size:unknown=req.canvas??recipe;
  try{assertArtCanvas(size);}catch{throw new ComfyMossError(badInput);}
  const layoutHash=mossLayoutHash(req,size,req.pose,geometryVersion);
  check(!(req.base&&req.mossBase),badInput);
  const receipt=req.mossBase??req.base;
  if(receipt)check(typeof receipt.job==='string'&&/^jiuguan-[a-f0-9]{32}$/.test(receipt.job)
    &&typeof receipt.sha256==='string'&&/^[a-f0-9]{64}$/.test(receipt.sha256)
    &&receipt.width===size.width&&receipt.height===size.height,req.base?reasons.base:reasons.mossBase);
  if(req.mossBase)check(req.mossBase.layoutHash===layoutHash&&req.mossBase.geometryVersion===geometryVersion,reasons.mossBase);
  return worker(cwd,exe,{...input,geometryVersion,layoutHash,mossBase:req.mossBase,base:req.base},req,
    req.base?['anima']:req.mossBase?steps.slice(1):steps);
}

function worker(cwd:string,exe:string,input:{recipe?:object;[key:string]:unknown},req:MossRequest|PairRequest,steps:readonly string[]) {
  const cancelled = '配图已取消。';
  check(!req.signal?.aborted, cancelled);
  const base = 'base' in req ? req.base : undefined;
  const size: unknown = req.canvas===undefined ? base ?? input.recipe : req.canvas;
  try { assertArtCanvas(size); } catch { throw new ComfyMossError(badInput); }
  const canvas = {width:size.width,height:size.height};
  check(input.recipe && (!base || (base.width===canvas.width && base.height===canvas.height)),badInput);
  const recipe = {...input.recipe,...canvas};
  return new Promise<ComfyImage>((accept, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
      'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramFiles', 'COMSPEC', 'NUMBER_OF_PROCESSORS']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn(exe, ['-B', '-I', '-X', 'utf8', runner],
      { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let ended = false, index = 0, last: MossStage | undefined, image: Buffer | undefined, failure: string | undefined;
    const timeout = setTimeout(() => finish('配图等待超时，请检查 ComfyUI 队列和回执。',true), 30 * 60_000);
    const clientId=req.monitorClient??randomUUID();
    const abort = () => finish(cancelled,true);
    function finish(error: string,stop=false) {
      if (ended) return;
      ended = true;
      failure = error;
      child.kill();
      if(stop&&last?.status!=='done')void cancelComfyPrompts(Number(input.port),last?.promptId?[last.promptId]:[],clientId);
    }
    req.signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => finish(failed));
    child.stdin.on('error', () => finish(failed));
    child.stdout.on('error', () => finish(failed));
    child.on('close', code => {
      // Do not release the service lock while the worker still holds its cwd or native files.
      ended = true;
      clearTimeout(timeout);
      req.signal?.removeEventListener('abort', abort);
      if (failure || code !== 0 || !last || !image) reject(new ComfyMossError(failure || failed));
      else accept({ canvas, data: image, mime: 'image/webp', seed: last.seed });
    });
    // Receipts are barriers after done, not extra stage transitions.
    let awaiting:'base'|'mossBase'|undefined;
    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => { if ((bytes += chunk.length) > maxReply) finish(failed); });
    const output = createInterface({ input: child.stdout });
    output.on('error', () => finish(failed));
    output.on('line', line => {
      if (ended) return;
      try {
        const event = JSON.parse(line);
        if (typeof event.error === 'string') return finish(Object.hasOwn(reasons, event.error) ? reasons[event.error] : failed);
        check(!awaiting||Object.hasOwn(event,awaiting),failed);
        if(event.mossBase){
          check(awaiting==='mossBase'&&'boxes' in req&&!event.base,failed);
          awaiting=undefined;
          const {job,sha256,width,height,geometryVersion,layoutHash}=event.mossBase;
          check(typeof job==='string'&&/^jiuguan-[a-f0-9]{32}$/.test(job)&&typeof sha256==='string'&&/^[a-f0-9]{64}$/.test(sha256)
            &&width===canvas.width&&height===canvas.height&&geometryVersion===input.geometryVersion&&layoutHash===input.layoutHash,failed);
          req.onMossBase?.({...mossOptions(event.mossBase),job,sha256,width,height,geometryVersion,layoutHash});
          child.stdin.write('ok\n');
          return;
        }
        if (event.base) {
          check(awaiting==='base',failed);
          awaiting=undefined;
          const {job,sha256,seed,width,height}=event.base;
          check(typeof job==='string'&&typeof sha256==='string'&&/^jiuguan-[a-f0-9]{32}$/.test(job) && /^[a-f0-9]{64}$/.test(sha256) && seed===last?.seed && width===canvas.width && height===canvas.height,failed);
          if('boxes' in req){
            req.onKreaBase?.({job,sha256,seed,width,height});
            child.stdin.write('ok\n');
            return;
          }
          void req.onBase({job,sha256,seed,width,height},event.preview).then(anima=>{
            if (!ended) child.stdin.write(JSON.stringify({anima:tagLine(anima,req.positive)})+'\n');
          }).catch(()=>finish(failed));
          return;
        }
        if (index === steps.length*3) {
          check(!image && typeof event.webp === 'string', failed);
          image = Buffer.from(event.webp, 'base64');
          check(image.length >= 20 && image.toString('ascii', 0, 4) === 'RIFF'
            && image.toString('ascii', 8, 12) === 'WEBP' && image.readUInt32LE(4) + 8 === image.length, failed);
          return;
        }
        const { stage, status, positive, negative, seed, artistChain, denoise: level, promptId } = event;
        check(stage === steps[Math.floor(index / 3)] && status === statuses[index % 3]
          && typeof positive === 'string' && positive && positive.length <= 65536
          && typeof negative === 'string' && negative.length <= 32768
          && Number.isSafeInteger(seed) && seed >= 0 && denoise(level)
          && (artistChain === undefined || (typeof artistChain === 'string' && artistChain.length <= 32768))
          && (status === 'prepared' ? promptId === undefined : typeof promptId === 'string' && /^[\w-]{1,128}$/.test(promptId))
          && (status !== 'done' || promptId === last?.promptId), failed);
        // Check the compiled caption again after local LoRA sidecars have been merged.
        if (stage==='moss' && status==='prepared') {
          const draft=input.promptMode!=='caption'&&'boxes' in req && req.boxes.length?JSON.parse(positive):undefined;
          if(draft)check(typeof draft.summary?.caption==='string'&&Array.isArray(draft.items),failed);
          const issues=validateMoss(draft?.summary.caption??positive);
          for(const item of draft?.items??[])issues.push(...validateMoss(item.caption,item.label));
          const issue=issues.find(item=>item.severity==='error');
          if (issue) return finish(issue.message);
          if (issues.length) req.onWarnings?.([...new Set(issues.map(item=>item.message))]);
        }
        last = { ...mossOptions(event), canvas, stage, status, positive, negative, seed, denoise: level,
          ...(artistChain ? { artistChain } : {}), ...(promptId ? { promptId } : {}) };
        index++;
        if(status==='done'&&index<steps.length*3)awaiting=stage==='moss'?'mossBase':'base';
        try { req.onStage?.({ ...last }); }
        catch { return finish('配图阶段记录未能保存，已停止后续提交。'); }
        if (!ended) child.stdin.write('ok\n');
      } catch { finish(failed); }
    });
    child.stdin.write(JSON.stringify({...input,recipe,stylePolicy:req.stylePolicy,seed:req.seed,monitorClient:clientId}) + '\n');
  });
}

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

type Kind = 'model' | 'index';
const cues:Record<string,string>={
  wenrou:'温柔',wenrouyu:'温柔御姐',wenyu:'温婉',wenwen:'温婉',saohuli:'魅惑御姐',saholuo:'魅惑御姐',
  yujie:'御姐',edqs:'冷艳骑士',lingmeimei:'邻家妹妹',jiaojiao:'娇蛮少女',guaiguai:'乖巧甜美',
  guaibao:'乖巧甜美',keruan:'软妹',hanpi:'活泼欢脱',qingxin:'清新少女',qingixn:'清新少女',
  qinghan:'清冷少女',suantian:'甜美少女',nuomi:'软糯少女',asmr:'耳语助眠',haoshengyin:'播音悦耳',
  youzhan:'萌音',liziqi:'知性温婉',alto:'男低音',yunxi:'青年男声',zhoujie:'男声',mabaoguo:'趣味男声',
  feibi:'菲比',jinxi:'今汐',soyo:'长崎素世',tomori:'高松灯',anon:'千早爱音',taki:'椎名立希',
  rana:'要乐奈',nina:'井芹仁菜',mmk:'河原木桃香',rintohsaka:'远坂凛',sagiri:'和泉纱雾',
  rem:'蕾姆',seele:'希儿',nanami:'七海',qingque:'青雀',
};
export function inferRvcTraits(name:string){
  const text=name.toLowerCase().replace(/[^a-z一-鿿]/gu,'');
  const tags=Object.entries(cues).filter(([k,v])=>text.includes(k)||text.includes(v)).map(([,v])=>v);
  return {tags,voiceStyle:tags[0]??'未标注',recommendedPitch:0};
}
type Metadata={category:string;traits:ReturnType<typeof inferRvcTraits>;modelPath?:string;indexPath?:string;label?:string};
function metadata(path:string,label=''){
  const traits=inferRvcTraits(path+' '+label);
  traits.tags=[...new Set([...traits.tags,...label.split(/[\s，,、]+/u).filter(word=>word.length>1)])];
  return {category:path.includes('/')?path.split('/')[0]!:'本地',traits};
}
export function autoCastRvcForCharacter(c:{name:string;aliases?:readonly string[];description?:string;tags?:readonly string[]},models:RvcRecord[]){
  const names=[c.name,...c.aliases??[]].map(n=>n.trim().toLowerCase()).filter(Boolean);
  const text=[...names,c.description,...c.tags??[]].join(' ').toLowerCase();
  function score(m:RvcRecord){
    const stem=basename(m.modelPath).replace(/(?:_e\d+(?:_s\d+)?)?\.pth$/i,'').toLowerCase();
    const key=[stem,m.name,m.label,m.category,...m.traits.tags].join(' ').toLowerCase();
    const identity=names.includes(stem)?2:names.some(n=>key.includes(n))?1:0;
    return identity*10000+m.traits.tags.reduce((a,t)=>a+(text.includes(t.toLowerCase())?20:[...t].some((_,i)=>i&&text.includes(t.slice(i-1,i+1).toLowerCase()))?5:0),0);
  }
  // Re-registering a changed file leaves older IDs available for frozen jobs.
  const latest=new Map<string,RvcRecord>();
  for(const model of models){
    const prior=latest.get(model.modelPath);
    if(!prior||model.createdAt>prior.createdAt||model.createdAt===prior.createdAt&&model.id<prior.id)latest.set(model.modelPath,model);
  }
  return [...latest.values()].map(model=>({model,score:score(model)}))
    .sort((a,b)=>b.score-a.score||a.model.id.localeCompare(b.model.id))[0]?.model;
}
export interface Candidate extends Metadata { pairedIndexId?:string; id: string; kind: Kind; name: string; bytes: number; risk: 'unverified-checkpoint' | 'unverified-index' }
interface PrivateCandidate extends Candidate { relativePath: string }
interface Entry { label?:string; id: string; modelId: string; modelPath: string; modelSha256: string; indexId?: string; indexPath?: string; indexSha256?: string; createdAt: number }
interface CatalogFile { schemaVersion: 1; entries: Entry[] }
export interface RvcRecord extends Metadata { name:string;modelPath:string; id: string; modelId: string; indexId?: string; modelSha256: string; indexSha256?: string; createdAt: number; risk: 'unverified-checkpoint'; trustedByUser: true }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const idPattern = /^rvc_[a-f0-9]{64}$/u;

/** Configured roots are host authority, never request-controlled paths. */
export class RvcRegistry {
  readonly #models: string; readonly #indexes: string; readonly #file: string;
  #candidates = new Map<string, PrivateCandidate>();
  #queue: Promise<unknown> = Promise.resolve();
  constructor(options: { modelRoot: string; indexRoot: string; dataRoot: string }) {
    if (!isAbsolute(options.modelRoot) || !isAbsolute(options.indexRoot) || !isAbsolute(options.dataRoot)) throw new Error('rvc-roots-invalid');
    this.#models = resolve(options.modelRoot); this.#indexes = resolve(options.indexRoot);
    this.#file = join(resolve(options.dataRoot), 'voice', 'rvc-registry.json');
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work); this.#queue = next.catch(() => {}); return next;
  }
  async #root(kind: Kind): Promise<string> {
    const root = kind === 'model' ? this.#models : this.#indexes;
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('rvc-root-invalid');
    const canonical=await realpath(root);
    if(relative(root,canonical))throw new Error('rvc-root-invalid');
    return canonical;
  }
  async #checked(kind: Kind, path: string): Promise<string> {
    if (!path || path.length > 1024 || isAbsolute(path) || path.includes('\0') || path.includes(':')) throw new Error('rvc-path-invalid');
    const parts = path.split(/[\\/]/u);
    if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('rvc-path-invalid');
    const root = await this.#root(kind); let current = root;
    for (const part of parts) {
      current = join(current, part); const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error('rvc-path-invalid');
    }
    const actual = await realpath(current); const rel = relative(root, actual);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('rvc-path-invalid');
    const stat = await lstat(actual);
    if (!stat.isFile() || !actual.toLowerCase().endsWith(kind === 'model' ? '.pth' : '.index')) throw new Error('rvc-path-invalid');
    return actual;
  }
  async #digest(path: string): Promise<string> {
    const h = createHash('sha256');
    for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
    return h.digest('hex');
  }
  async #checkedDigest(kind: Kind, path: string): Promise<string> {
    const absolute = await this.#checked(kind,path);
    const before = await lstat(absolute);
    const digest = await this.#digest(absolute);
    const after = await lstat(absolute);
    if (await this.#checked(kind,path) !== absolute || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.dev !== after.dev) throw new Error('rvc-file-changed');
    return digest;
  }
  async #read(): Promise<CatalogFile> {
    let text: string;
    try {
      const info=await lstat(this.#file);
      if(!info.isFile()||info.isSymbolicLink()||info.size>4*1024*1024||(await lstat(dirname(this.#file))).isSymbolicLink())throw new Error('rvc-registry-corrupt');
      text = await readFile(this.#file, 'utf8');
    }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {schemaVersion:1,entries:[]}; throw e; }
    if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) throw new Error('rvc-registry-corrupt');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || (parsed as CatalogFile).schemaVersion !== 1 || !Array.isArray((parsed as CatalogFile).entries)) throw new Error('rvc-registry-corrupt');
    const entries = (parsed as CatalogFile).entries;
    if (entries.length > 5000 || entries.some(e => !e || !idPattern.test(e.id) || !idPattern.test(e.modelId) || typeof e.modelPath !== 'string' || !/^[a-f0-9]{64}$/u.test(e.modelSha256) || !Number.isSafeInteger(e.createdAt) || ((e.indexId !== undefined || e.indexPath !== undefined || e.indexSha256 !== undefined) && (!e.indexId || !idPattern.test(e.indexId) || typeof e.indexPath !== 'string' || !e.indexSha256 || !/^[a-f0-9]{64}$/u.test(e.indexSha256))))) throw new Error('rvc-registry-corrupt');
    if (new Set(entries.map(e => e.id)).size !== entries.length||entries.some(e=>e.label!==undefined&&(typeof e.label!=='string'||e.label.length>180))) throw new Error('rvc-registry-corrupt');
    return {schemaVersion:1,entries};
  }
  #public(e: Entry): RvcRecord { return {...metadata(e.modelPath,e.label),name:e.label||basename(e.modelPath),label:e.label,modelPath:e.modelPath,indexPath:e.indexPath,id:e.id,modelId:e.modelId,...(e.indexId ? {indexId:e.indexId,indexSha256:e.indexSha256} : {}),modelSha256:e.modelSha256,createdAt:e.createdAt,risk:'unverified-checkpoint',trustedByUser:true}; }
  async #write(data: CatalogFile,assertAdmission:()=>void=()=>{}): Promise<void> {
    if(data.entries.length>5000||Buffer.byteLength(JSON.stringify(data))>4*1024*1024)throw new Error('rvc-registry-limit');
    await mkdir(dirname(this.#file), {recursive:true});
    if((await lstat(dirname(this.#file))).isSymbolicLink())throw new Error('rvc-registry-corrupt');
    const tmp = `${this.#file}.${randomUUID()}.tmp`;
    try { await writeFile(tmp, JSON.stringify(data), {encoding:'utf8',flag:'wx',mode:0o600}); assertAdmission(); await rename(tmp,this.#file); }
    finally { await unlink(tmp).catch(() => {}); }
  }
  /** Discovers only names and stable opaque IDs; does not open or execute checkpoints. */
  async scan(): Promise<Candidate[]> {
    const found = new Map<string, PrivateCandidate>();
    for (const kind of ['model','index'] as const) {
      const root = await this.#root(kind); let visited = 0;
      const walk = async (folder: string, depth: number): Promise<void> => {
        if (depth > 16) throw new Error('rvc-scan-depth-limit');
        const entries = await readdir(folder, {withFileTypes:true});
        for (const entry of entries) {
          if (++visited > 100_000) throw new Error('rvc-scan-entry-limit');
          if (entry.isSymbolicLink()) continue;
          const path = join(folder,entry.name);
          if (entry.isDirectory()) { await walk(path,depth+1); continue; }
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith(kind === 'model' ? '.pth' : '.index')) continue;
          const rel = relative(root,path).split(sep).join('/');
          try {
            const verified = await this.#checked(kind,rel); const stat = await lstat(verified);
            const id = `rvc_${hash(`${kind}\0${rel}`)}`;
            found.set(id,{...metadata(rel),...(kind==="model"?{modelPath:rel}:{indexPath:rel}),id,kind,name:basename(verified),bytes:stat.size,risk:kind === 'model' ? 'unverified-checkpoint' : 'unverified-index',relativePath:rel});
          } catch { /* broken or changed files are skipped */ }
        }
      };
      await walk(root,0);
    }
    const best=new Map<string,{id:string;epoch:number}>();
    const indexes=[...found.values()].filter(i=>i.kind==='index'&&!/^trained_/i.test(i.name));
    for(const item of found.values()){
      if(item.kind!=='model')continue;
      const key=item.relativePath.replace(/(?:_e\d+(?:_s\d+)?)?\.pth$/i,'').toLowerCase();
      const epoch=Number(item.name.match(/_e(\d+)(?:_s\d+)?\.pth$/i)?.[1]??0);
      const prior=best.get(key);
      if(prior&&prior.epoch>=epoch){found.delete(item.id);continue;}
      if(prior)found.delete(prior.id);
      best.set(key,{id:item.id,epoch});
      const stem=basename(key);
      const matches=indexes.filter(i=>{
        const name=i.name.toLowerCase().replace(/\.index$/,'');
        // Never treat the IVF/nprobe counts as numeric character names.
        if(!name.startsWith('added_'))return name===stem;
        const trainedName=name.replace(/^added_ivf\d+_flat_nprobe_\d+(?:_|$)/,'').replace(/^added_ivf_/,'').replace(/_v[12]$/,'');
        return trainedName===stem||i.relativePath.toLowerCase().split('/').slice(0,-1).includes(stem);
      });
      const local=matches.filter(i=>i.category===item.category);
      const pair=local.length===1?local[0]:matches.length===1?matches[0]:undefined;
      if(pair){item.indexPath=pair.relativePath;item.pairedIndexId=pair.id;}
    }
    this.#candidates = found;
    return [...found.values()].map(({relativePath: _private,...item}) => item).sort((a,b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  }
  async scanRegister(trust:boolean,assertAdmission:()=>void=()=>{}){
    if(trust!==true)throw new Error('rvc-trust-confirmation-required');
    return this.#serial(async()=>{
      assertAdmission();
      const items=await this.scan(),data=await this.#read(),before=data.entries.length;
      const scanned=new Map(items.map(item=>[item.id,item]));
      for(const item of items){
        if(item.kind!=='model')continue;
        assertAdmission();
        const index=item.pairedIndexId?scanned.get(item.pairedIndexId):undefined;
        await this.#record(data,item,index);
        if(data.entries.length>5000)throw new Error('rvc-registry-limit');
      }
      assertAdmission();
      if(data.entries.length!==before)await this.#write(data,assertAdmission);
      return data.entries.map(e=>this.#public(e));
    });
  }
  async label(id:string,label:string){
    return this.#serial(async()=>{
      const data=await this.#read(),entry=data.entries.find(e=>e.id===id);
      if(!entry||typeof label!=='string'||label.length>180)throw new Error('rvc-label-invalid');
      entry.label=label.trim();await this.#write(data);return this.#public(entry);
    });
  }
  async list(): Promise<RvcRecord[]> { return (await this.#read()).entries.map(e => this.#public(e)); }
  /** Bounded, read-only inventory of registered paths. It never hashes or
   * opens a checkpoint; on-disk content and role ownership remain unverified. */
  async storagePage(options:{cursor?:string;limit?:number}={}) {
    const limit=options.limit??50,after=options.cursor??'';
    if(!Number.isSafeInteger(limit)||limit<1||limit>100||after&&!idPattern.test(after))throw new Error('rvc-storage-page-invalid');
    try {const info=await lstat(this.#file);if(!info.isFile()||info.isSymbolicLink()||info.size>4*1024*1024)throw new Error('rvc-registry-corrupt');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const entries=(await this.#read()).entries.filter(entry=>entry.id>after).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0).slice(0,limit+1);
    const page=entries.slice(0,limit),seen=new Map<string,{bytes:number;kinds:Set<Kind>}>();let missingFiles=0,unknownFiles=0;
    for(const entry of page)for(const item of [{kind:'model' as const,path:entry.modelPath},...(entry.indexPath?[{kind:'index' as const,path:entry.indexPath}]:[])]){
      try{
        const file=await this.#checked(item.kind,item.path),first=await lstat(file,{bigint:true}),again=await this.#checked(item.kind,item.path),last=await lstat(file,{bigint:true});
        if(file!==again||!last.isFile()||last.isSymbolicLink()||last.size>BigInt(Number.MAX_SAFE_INTEGER)||first.dev!==last.dev||first.ino!==last.ino||first.size!==last.size||first.mtimeNs!==last.mtimeNs||first.ctimeNs!==last.ctimeNs)throw new Error('rvc-file-changed');
        const key=last.ino===0n?`path:${file}`:`inode:${last.dev}:${last.ino}`;if(last.ino===0n||last.nlink>1n)unknownFiles++;
        const existing=seen.get(key);if(existing){if(existing.bytes!==Number(last.size))throw new Error('rvc-file-changed');existing.kinds.add(item.kind);}
        else seen.set(key,{bytes:Number(last.size),kinds:new Set([item.kind])});
      }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')missingFiles++;else unknownFiles++;}
    }
    let modelBytes=0,indexBytes=0;for(const entry of seen.values()){if(entry.kinds.has('model'))modelBytes+=entry.bytes;if(entry.kinds.has('index'))indexBytes+=entry.bytes;}
    if(!Number.isSafeInteger(modelBytes)||!Number.isSafeInteger(indexBytes))throw new Error('rvc-storage-invalid');
    return {modelBytes,indexBytes,files:seen.size,missingFiles,unknownFiles,nextCursor:entries.length>limit?page.at(-1)!.id:null,
      pageOnly:true as const,ownership:'unknown' as const,contentVerified:false as const,unit:'file-bytes' as const};
  }
  /** Pairing is explicit. Caller must obtain user's trust decision and enforce admin authorization. */
  register(modelId: string, indexId: string | null, userConfirmedTrust: boolean,assertAdmission:()=>void=()=>{}): Promise<RvcRecord> {
    return this.#serial(async () => {
      if (userConfirmedTrust !== true) throw new Error('rvc-trust-confirmation-required');
      const model = this.#candidates.get(modelId); const index = indexId ? this.#candidates.get(indexId) : undefined;
      if (!model || model.kind !== 'model' || (indexId && (!index || index.kind !== 'index'))) throw new Error('rvc-candidate-invalid');
      assertAdmission();
      const data=await this.#read(),before=data.entries.length;
      const entry=await this.#record(data,model,index);
      if(data.entries.length!==before)await this.#write(data,assertAdmission);
      return this.#public(entry);
    });
  }
  async #record(data:CatalogFile,model:Candidate,index?:Candidate):Promise<Entry>{
      if(!model.modelPath||index&&!index.indexPath)throw new Error('rvc-candidate-invalid');
      const modelId=model.id,indexId=index?.id;
      const modelSha256 = await this.#checkedDigest('model',model.modelPath);
      const indexSha256 = index ? await this.#checkedDigest('index',index.indexPath!) : undefined;
      const id = `rvc_${hash(`${modelId}\0${modelSha256}\0${indexId ?? ''}\0${indexSha256 ?? ''}`)}`;
      const existing = data.entries.find(e => e.id === id); if (existing) return existing;
      const entry: Entry = {id,modelId,modelPath:model.modelPath,modelSha256,...(index ? {indexId:index.id,indexPath:index.indexPath,indexSha256} : {}),createdAt:Date.now()};
      data.entries.push(entry);return entry;
  }
  /** Trusted host only. Verify exact content before handing relative paths to bridge. */
  async resolve(id: string): Promise<{modelRoot:string;model:string;indexRoot:string;index?:string;modelSha256:string;indexSha256?:string}> {
    if (!idPattern.test(id)) throw new Error('rvc-record-invalid');
    const entry = (await this.#read()).entries.find(e => e.id === id); if (!entry) throw new Error('rvc-record-missing');
    if (await this.#checkedDigest('model',entry.modelPath) !== entry.modelSha256) throw new Error('rvc-model-changed');
    if (entry.indexPath) {
      if (await this.#checkedDigest('index',entry.indexPath) !== entry.indexSha256) throw new Error('rvc-index-changed');
    }
    return {modelRoot:this.#models,model:entry.modelPath,indexRoot:this.#indexes,...(entry.indexPath ? {index:entry.indexPath,indexSha256:entry.indexSha256} : {}),modelSha256:entry.modelSha256};
  }
}

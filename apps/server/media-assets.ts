import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {closeSync,createReadStream,createWriteStream,existsSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,readdirSync,renameSync,rmSync} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {basename,dirname,extname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Readable,Transform} from 'node:stream';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {Asset,Category} from '../../packages/core/public/video.ts';
import type {FilmOutput} from '../../packages/core/public/film.ts';
import {z} from 'zod';

const frameSlot=z.discriminatedUnion('mode',[
  z.object({mode:z.literal('auto'),assetId:z.string().uuid().optional()}),
  z.object({mode:z.literal('empty')}),
  z.object({mode:z.literal('pinned'),assetId:z.string().uuid()}),
]);
export const frameStateSchema=z.object({
  cutId:z.string().min(1).max(160),first:frameSlot,last:frameSlot,
  references:z.array(z.object({id:z.string().uuid(),role:z.literal('reference')})).max(8),
});

export class MediaError extends Error {}
export class ArtReferenceError extends MediaError {
  constructor(readonly kind:'portrait'|'referenced',message:string){super(message);}
}
export function ensure(ok:unknown,message='素材参数无效'):asserts ok {if(!ok)throw new MediaError(message);}
const formats=new Map(Object.entries({'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp',
  '.wav':'audio/wav','.mp3':'audio/mpeg','.mp4':'video/mp4','.webm':'video/webm'}));
const max=256*1024*1024;
// Only local FFmpeg output can use this larger ceiling. A film is not a
// general-purpose upload or a reference that can be sent to a provider.
const maxFilm=4*1024**3;
type FilmOwner={messageId:number;identity:string};
type ArchivedFilm={sessionId:string;partition:string;owners:FilmOwner[];output:FilmOutput;size:number};
export function mediaSignature(b:Buffer,mime:string){
  const at=(s:string,n=0)=>b.toString('ascii',n,n+s.length)===s;
  switch(mime){
    case 'image/png':return b.subarray(0,8).toString('hex')==='89504e470d0a1a0a';
    case 'image/jpeg':return b[0]===255&&b[1]===216&&b[2]===255;
    case 'image/webp':return at('RIFF')&&at('WEBP',8);
    case 'audio/wav':return at('RIFF')&&at('WAVE',8);
    case 'audio/mpeg':return at('ID3')||b[0]===255&&(b[1]!&224)===224;
    case 'video/mp4':return at('ftyp',4);
    case 'video/webm':return b.subarray(0,4).toString('hex')==='1a45dfa3';
  }
}
function safe(path:string,dir=false,limit=max){
  const s=lstatSync(path);
  ensure(!s.isSymbolicLink()&&!relative(resolve(path),realpathSync.native(path))&&(dir?s.isDirectory():s.isFile()&&s.nlink===1&&s.size<=limit),'素材路径不安全或文件过大');
  return path;
}
type Meta=Partial<Omit<Asset,'id'|'name'|'category'|'mime'|'size'|'defaults'>>;
export class MediaAssets {
  db:DatabaseSync;
  /** Apply current art coverage only after checking visibility, never on stored fingerprints. */
  projectArt?:(assets:Asset[])=>Asset[];
  constructor(readonly root:string,readonly visible:(a:Asset)=>boolean=()=>true){
    mkdirSync(root,{recursive:true});safe(root,true);
    this.db=new DatabaseSync(join(root,'index.sqlite'));
    this.db.exec('PRAGMA user_version=1; CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE, meta TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS category_idx ON assets(json_extract(meta,\'$.category\'));'+
      "CREATE INDEX IF NOT EXISTS art_idx ON assets(json_extract(meta,'$.artId'));"+
      'CREATE TABLE IF NOT EXISTS voice_score(scope TEXT PRIMARY KEY,data TEXT NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS film_outputs(id TEXT PRIMARY KEY,session TEXT NOT NULL,partition TEXT NOT NULL,data TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS film_output_owner ON film_outputs(session,partition);'+
      'CREATE TABLE IF NOT EXISTS portraits(character TEXT PRIMARY KEY, asset TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS portrait_asset_idx ON portraits(asset);');
  }
  // Participate in the caller's art transaction. Never unlink before both databases commit.
  artExists?:(id:string,session:string,partition:string)=>boolean;
  private artWrites=new Map<string,number>();
  artBusy?:(session:string,partition:string)=>boolean;
  deleteArtAsset(db:DatabaseSync,marker:string|undefined,session:string,partition:string,record:string){
    db.prepare('ATTACH DATABASE ? AS media').run(safe(join(this.root,'index.sqlite'),false,Infinity));
    const rows=db.prepare(`SELECT id,meta FROM media.assets WHERE json_extract(meta,'$.sessionId')=?
      AND json_extract(meta,'$.partition')=? AND json_extract(meta,'$.artId')=?`).all(session,partition,record);
    ensure(marker===undefined||rows.some(row=>row.id===marker),'无法核实配图素材归属，请检查媒体库');
    if(this.artWrites.has(record)||this.artBusy?.(session,partition))throw new ArtReferenceError('referenced','视频或影片正在制作，请等待完成后再删除');
    const tables=new Set(db.prepare("SELECT name FROM media.sqlite_master WHERE type='table'").all().map(r=>r.name));
    const files=rows.map(row=>{
      const id=String(row.id);
      ensure(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
      const asset:Asset=JSON.parse(String(row.meta));
      ensure(asset.id===id&&asset.category==='keyframe'&&asset.mime.startsWith('image/')&&
        formats.get(extname(asset.name).toLowerCase())===asset.mime);
      if(db.prepare('SELECT 1 FROM media.portraits WHERE asset=?').get(id))throw new ArtReferenceError('portrait',
        '该图片已设为默认立绘，请先在媒体库更换或取消后再删除');
      if(tables.has('video_exports')&&db.prepare(`SELECT 1 FROM media.video_exports e,json_each(e.data,'$.frames') f
        WHERE json_extract(f.value,'$.assetId')=?
        UNION ALL SELECT 1 FROM media.video_exports e,json_each(e.data,'$.cuts') c
        WHERE json_extract(c.value,'$.assetId')=? LIMIT 1`).get(id,id))throw new ArtReferenceError('referenced',
        '该图片已被成片导出记录引用，无法删除以保障存档与迁移完整性');
      if(tables.has('video_still')&&db.prepare('SELECT 1 FROM media.video_still WHERE asset=?').get(id))throw new ArtReferenceError('referenced',
        '该图片已设为视频静帧，请先更换或取消后再删除');
      for(const [table,label] of [['video_look','角色造型'],['video_draft','视频草稿'],['takes','视频生成记录'],['film_versions','影片版本']]){
        if(tables.has(table)&&db.prepare(`SELECT 1 FROM media.${table} t,json_tree(t.data) j
          WHERE j.atom=? LIMIT 1`).get(id))throw new ArtReferenceError('referenced','该图片被'+label+'引用，请先解除引用后再删除');
      }
      const file=this.storedPath(asset);
      if(lstatSync(file,{throwIfNoEntry:false}))safe(file);
      db.prepare('DELETE FROM media.assets WHERE id=?').run(id);
      return {file,id};
    });
    return ()=>{
      for(const {file,id} of files){
        try {rmSync(safe(file));}
        catch(error){
          if((error as NodeJS.ErrnoException).code!=='ENOENT')console.warn('art-asset-cleanup-failed',id,error);
        }
      }
    };
  }
  deleteSession(id:string){
    for(const row of this.db.prepare('SELECT id FROM film_outputs WHERE session=?').all(id)){
      const file=this.filmPath(String(row.id));
      if(existsSync(file)){safe(dirname(file),true);rmSync(file,{force:true});}
    }
    this.db.prepare('DELETE FROM film_outputs WHERE session=?').run(id);
    this.db.prepare("DELETE FROM voice_score WHERE json_extract(scope,'$.sessionId')=?").run(id);
    const rows=this.db.prepare("SELECT meta FROM assets WHERE json_extract(meta,'$.sessionId')=?").all(id);
    for(const row of rows){
      const a=JSON.parse(String(row.meta)) as Asset;
      rmSync(join(this.root,a.category,a.id+extname(a.name).toLowerCase()),{force:true});
      this.db.prepare('DELETE FROM portraits WHERE asset=?').run(a.id);
      this.db.prepare('DELETE FROM assets WHERE id=?').run(a.id);
    }
  }
  list(sessionId?:string,partition?:string){
    const query=sessionId?this.db.prepare("SELECT meta FROM assets WHERE json_extract(meta,'$.sessionId') IS NULL OR (json_extract(meta,'$.sessionId')=? AND json_extract(meta,'$.partition')=?) ORDER BY rowid DESC").all(sessionId,partition!):
      this.db.prepare('SELECT meta FROM assets ORDER BY rowid DESC').all();
    const cache=new Map<string,boolean>();
    const rows=query.map(r=>JSON.parse(String(r.meta)) as Asset).filter(a=>{
      if(!a.sessionId)return true;
      const key=JSON.stringify([a.sessionId,a.partition,a.messageId,a.identity]);
      if(!cache.has(key))cache.set(key,this.visible(a));
      return cache.get(key);
    });
    const byId=new Map(rows.map(a=>[a.id,a]));
    for(const r of this.db.prepare('SELECT * FROM portraits').all()){
      const item=byId.get(String(r.asset));if(item)(item.defaults??=[]).push(String(r.character));
    }
    return this.projectArt?.(rows)??rows;
  }
  page(tab:number,search:string,before:number){
    const groups:Record<Category,number>={character:1,outfit:1,scene:2,keyframe:3,video:4,audio:5};
    const assets:Asset[]=[];
    const portraits=this.db.prepare('SELECT character FROM portraits WHERE asset=?');
    const rows=this.db.prepare('SELECT rowid,meta FROM assets WHERE rowid<? ORDER BY rowid DESC');
    let cursor:number|undefined;
    for(const row of rows.iterate(before)){
      const a=JSON.parse(String(row.meta)) as Asset;
      if((tab&&groups[a.category]!==tab)||!this.visible(a))continue;
      a.defaults=portraits.all(a.id).map(p=>String(p.character));
      if(![a.name,a.characterKey,a.scene,...a.defaults].join(' ').toLowerCase().includes(search.toLowerCase()))continue;
      if(assets.length===24)return {assets:this.projectArt?.(assets)??assets,nextBefore:cursor};
      assets.push(a);cursor=Number(row.rowid);
    }
    return {assets:this.projectArt?.(assets)??assets};
  }
  hasArt(id:string){
    return !!this.db.prepare("SELECT 1 FROM assets WHERE json_extract(meta,'$.artId')=?").get(id);
  }
  get(id:string):Asset{
    const row=this.db.prepare('SELECT meta FROM assets WHERE id=?').get(id);
    const a=row&&JSON.parse(String(row.meta));
    ensure(a&&this.visible(a),'素材不存在或分支已失效');return a;
  }
  private storedPath(a:Asset){return join(this.root,a.category,a.id+extname(a.name).toLowerCase());}
  path(a:Asset){return safe(this.storedPath(a));}
  // Check cached probe metadata off the event loop. Reads still go through path().
  async inspect(a:Asset){
    const file=this.storedPath(a);
    const stat=await lstat(file,{bigint:true});
    ensure(stat.isFile()&&stat.nlink===1n&&stat.size<=max&&!relative(resolve(file),await realpath(file)));
    return stat;
  }
  private filmPath(id:string){
    ensure(/^[a-f0-9-]{36}$/.test(id));
    return join(this.root,'video',id+'.mp4');
  }
  private canViewFilm({sessionId,partition,owners,output,size}:ArchivedFilm,cache=new Map<string,boolean>()){
    return !!owners.length&&owners.every(owner=>{
      const key=JSON.stringify([owner.messageId,owner.identity]);
      if(!cache.has(key))cache.set(key,this.visible({
        sessionId,partition,...owner,id:output.id,name:output.name,size,category:'video',mime:'video/mp4'
      }));
      return cache.get(key);
    });
  }
  private filmFile(film:ArchivedFilm){
    const file=safe(this.filmPath(film.output.id),false,maxFilm);
    ensure(lstatSync(file).size===film.size,'成片文件已变化');
    return file;
  }
  filmOutputs(sessionId:string,partition:string){
    const results:FilmOutput[]=[];
    const cache=new Map<string,boolean>();
    for(const row of this.db.prepare('SELECT data FROM film_outputs WHERE session=? AND partition=? ORDER BY rowid DESC').all(sessionId,partition)){
      const film=JSON.parse(String(row.data)) as ArchivedFilm;
      if(!this.canViewFilm(film,cache))continue;
      try{this.filmFile(film);}catch{continue;}
      results.push(film.output);
    }
    return results;
  }
  // No asynchronous work between checking all owners and publishing the file.
  archiveFilm(file:string,record:Omit<ArchivedFilm,'size'>){
    ensure(dirname(dirname(resolve(file)))===resolve(this.root)&&basename(dirname(file)).startsWith('film-')&&basename(file)==='film.mp4');
    safe(file,false,maxFilm);
    const size=lstatSync(file).size;
    const head=Buffer.alloc(32),fd=openSync(file,'r');
    try{readSync(fd,head,0,head.length,0);}finally{closeSync(fd);}
    ensure(mediaSignature(head,'video/mp4'),'多轨成片格式无效');
    const film={...record,size};
    ensure(this.canViewFilm(film),'成片引用的会话素材已失效');
    const {id}=record.output;
    const target=this.filmPath(id);
    mkdirSync(dirname(target),{recursive:true});
    safe(dirname(target),true);
    ensure(!existsSync(target),'成片归档编号重复');
    renameSync(file,target);
    try{
      this.db.prepare('INSERT INTO film_outputs VALUES(?,?,?,?)').run(id,film.sessionId,film.partition,JSON.stringify(film));
    }catch(e){rmSync(target,{force:true});throw e;}
  }
  portrait(id:string,key:string,scope?:'id'|'name'){
    ensure(this.get(id).mime.startsWith('image/')&&key.trim()&&key.length<=100);
    this.db.prepare('INSERT OR REPLACE INTO portraits VALUES(?,?)').run((scope?scope+':':'')+key.trim(),id);
  }
  async put(name:string,category:Category,input:AsyncIterable<Uint8Array>|Buffer,meta:Meta={}){
    const ext=extname(name).toLowerCase(),mime=formats.get(ext);
    ensure(mime&&name.length<=240&&!/[\\/:<>\x00-\x1f]/.test(name)&&basename(name)===name,'文件名或格式不支持');
    if(!mime.startsWith('image/'))category=mime.startsWith('audio/')?'audio':'video';
    else ensure(['scene','character','outfit','keyframe'].includes(category));
    const id=randomUUID(),dir=join(this.root,category);
    mkdirSync(dir,{recursive:true});safe(dir,true);
    const file=join(dir,id+ext),tmp=file+'.part',hash=createHash('sha256');
    let size=0,head:Buffer=Buffer.alloc(0);
    const {artId,sessionId,partition}=meta;
    if(artId)this.artWrites.set(artId,(this.artWrites.get(artId)??0)+1);
    try{
      await pipeline(Buffer.isBuffer(input)?Readable.from([input]):input,new Transform({transform(chunk,_,done){
        size+=chunk.length;
        if(size>max)return done(new MediaError('单个素材上限 256 MiB'));
        if(head.length<32)head=Buffer.concat([head,chunk.subarray(0,32)]);
        hash.update(chunk);done(null,chunk);
      }}),createWriteStream(tmp,{flags:'wx'}));
      ensure(mediaSignature(head,mime),'素材内容与扩展名不符');
      const item:Asset={...meta,id,name,category,mime,size};
      const digest=hash.update(JSON.stringify([category,name,meta])).digest('hex');
      const prior=this.db.prepare('SELECT id FROM assets WHERE fingerprint=?').get(digest);
      if(prior)return this.get(String(prior.id));
      ensure(this.visible(item),'素材所属版本已失效');
      // The render can disappear while the stream drains. Check before publishing the temp file.
      if(artId&&this.artExists)ensure(sessionId&&partition&&this.artExists(artId,sessionId,partition),'配图记录已删除');
      renameSync(tmp,file);
      this.db.prepare('INSERT INTO assets VALUES(?,?,?)').run(id,digest,JSON.stringify(item));return item;
    }catch(e){rmSync(file,{force:true});throw e;}finally{
      if(artId){
        const remaining=this.artWrites.get(artId)!-1;
        if(remaining)this.artWrites.set(artId,remaining);
        else this.artWrites.delete(artId);
      }
      rmSync(tmp,{force:true});
    }
  }
  async scan(path:string,category:Category,roots:string[],characterKey?:string){
    ensure(isAbsolute(path)&&!/^[/\\]{2}/.test(path)&&!path.split(/[\\/]/).includes('..')&&!/[:*?]/.test(path.slice(2)));
    ensure(roots.some(root=>{
      const rel=relative(root,path);return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);
    }),'仅可导入已授权的本机目录，请设置 JG_MEDIA_ROOTS 或使用文件上传');
    const files:string[]=[];let count=0,total=0;
    function visit(dir:string,depth:number){
      ensure(depth<=8);safe(dir,true);
      for(const entry of readdirSync(dir,{withFileTypes:true})){
        ensure(++count<=4000&&!entry.isSymbolicLink(),'目录过大或包含链接');
        const file=join(dir,entry.name);
        if(entry.isDirectory())visit(file,depth+1);
        else if(formats.has(extname(file).toLowerCase())){
          total+=lstatSync(safe(file)).size;
          ensure(files.length<1000&&total<=4*1024**3,'请分批导入');files.push(file);
        }
      }
    }
    visit(path,0);
    for(const f of files){
      const parts=relative(path,f).split(sep);
      const nested=parts.length>1?parts[0]:undefined;
      await this.put(basename(f),category,createReadStream(safe(f)),{
        characterKey:characterKey??(['character','outfit'].includes(category)?nested:undefined),
        scene:category==='scene'?nested:undefined});
    }
    return files.length;
  }
  private playable(id:string){
    const row=this.db.prepare('SELECT data FROM film_outputs WHERE id=?').get(id);
    if(row){
      const film=JSON.parse(String(row.data)) as ArchivedFilm;
      ensure(this.canViewFilm(film),'成片引用的会话素材已失效');
      return {mime:'video/mp4',size:film.size,file:this.filmFile(film)};
    }
    const a=this.get(id);
    return {mime:a.mime,size:a.size,file:this.path(a)};
  }
  stream(id:string,req:IncomingMessage,res:ServerResponse){
    const a=this.playable(id),range=req.headers.range;
    const m=range?.match(/^bytes=(\d+)-(\d*)$/);
    const start=Number(m?.[1]||0),end=Math.min(a.size-1,Number(m?.[2]||a.size-1));
    if(range&&(!m||start>end)){res.writeHead(416,{'Content-Range':'bytes */'+a.size});return res.end();}
    res.writeHead(range?206:200,{'Content-Type':a.mime,'Content-Length':end-start+1,'Accept-Ranges':'bytes',
      'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store',...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+a.size}:{})});
    void pipeline(createReadStream(a.file,{start,end}),res).catch(()=>res.destroy());
  }
}

import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,createReadStream,lstatSync,realpathSync,mkdirSync,linkSync,unlinkSync,copyFileSync,constants,rmSync,
  readFileSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve} from 'node:path';
import {z} from 'zod';
import {check,filesOf,sessionKey,validPart} from './session-pack-archive.ts';
import {initializeVoiceTarget} from './session-pack-voice.ts';
import {initializeMediaTarget} from './session-pack-media.ts';
import {SCREENPLAY_DB_FILE,upgradeScreenplaySchema} from './screenplay.ts';

const media=[SCREENPLAY_DB_FILE,'director-creative.sqlite','art-renders.sqlite','media-assets/index.sqlite'];
const databases=[...media,'voice/voice.sqlite','voice/voice-auto.sqlite'];
const quote=(s:string)=>{check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(s));return '"'+s+'"';};
type Plan={source:string;path:string;file:string};
export type Roots={data:string;voice:string;work?:string};

const modesFile='voice/profile-language-modes.json';
const modesSchema=z.strictObject({version:z.literal(1),profiles:z.array(z.strictObject({
  id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/),mode:z.enum(['ja-to-zh','zh-to-zh'])
})).max(100000)});
function planModes(source:string,path:string){
  const limit=32*1024*1024;
  function read(file:string){
    check(lstatSync(file).size<=limit,'声音参考语言配置过大');
    const raw=readFileSync(file),{profiles}=modesSchema.parse(JSON.parse(raw.toString('utf8')));
    const byId=new Map(profiles.map(p=>[p.id,p.mode]));
    check(byId.size===profiles.length,'声音参考语言配置有重复档案');
    return {raw,byId};
  }
  const {raw:before,byId}=read(path),count=byId.size;
  for(const [id,mode] of read(source).byId){
    check(!byId.has(id)||byId.get(id)===mode,'已有声音档案的参考语言设置冲突，未覆盖');
    byId.set(id,mode);
  }
  if(byId.size===count)return;
  const next=JSON.stringify({version:1,profiles:[...byId].map(([id,mode])=>({id,mode}))});
  check(byId.size<=100000&&Buffer.byteLength(next)<=limit,'合并后的声音参考语言配置过大');
  return {path,before,next};
}

function checkPath(root:string,file:string,twin?:string){
  const parts=file.split('/');
  let path=resolve(root);
  for(const part of parts){
    if(existsSync(path))check(lstatSync(path).isDirectory()&&!relative(path,realpathSync.native(path)),'目标目录包含重定向');
    path=join(path,part);
  }
  if(existsSync(path)){
    const info=lstatSync(path,{bigint:true});
    const temp=twin&&lstatSync(twin,{bigint:true,throwIfNoEntry:false});
    const interrupted=info.nlink===2n&&temp&&temp.isFile()&&info.dev===temp.dev&&info.ino===temp.ino;
    check(info.isFile()&&(info.nlink===1n||interrupted)&&!relative(path,realpathSync.native(path)),'目标文件不可安全读取');
  }
  return path;
}
async function digest(file:string){
  const hash=createHash('sha256');
  for await(const part of createReadStream(file,{highWaterMark:1024**2}))hash.update(part);
  return hash.digest('hex');
}
export function vacant(data:string,sid:string){
  check(sessionKey.safeParse(sid).success&&validPart(sid),'会话编号无效');
  for(const tail of ['','.db-wal','.db-shm','.db-journal']){
    const file=tail?sid+tail:sid+'.db';
    check(!existsSync(join(data,file)),'本机已有同编号会话或残留文件。为保护两边进度，未覆盖。');
  }
}

// A power loss can separate the shared SQLite COMMIT from the final session
// link. Keep a small reservation outside the disposable worker directory. It
// contains no session text or paths and grants no authority to overwrite files.
const digestOf=(s:string)=>createHash('sha256').update(s).digest('hex');
const pendingSchema=z.strictObject({token:z.string().uuid(),identity:z.string().regex(/^[0-9a-f]{64}$/)});
const temporary=(token:string,path:string)=>join(dirname(path),'.jg-'+token+'-'+digestOf(path).slice(0,20)+'.tmp');
function readReservation(marker:string){
  const st=lstatSync(marker);
  check(st.isFile()&&st.nlink===1&&st.size<=256&&!relative(marker,realpathSync.native(marker)));
  return pendingSchema.parse(JSON.parse(readFileSync(marker,'utf8')));
}
async function reservation(roots:Roots,restored:string,sid:string){
  const marker=checkPath(roots.data,'.jg-publish-'+digestOf(sid.toLowerCase())+'.pending');
  // Live session DB bytes include a newly assigned vector owner on each
  // attempt. Bind retry to the verified, immutable portable records instead.
  const root=roots.work?join(roots.work,'records'):restored;
  const keys=roots.work?['conversation.jsonl','media-assets/records.jsonl','voice/session-voice-v1.json']:[sid+'.db'];
  const values=[sid];
  for(const key of keys){
    const path=checkPath(root,key);
    if(existsSync(path))values.push(key,await digest(path));
  }
  const identity=digestOf(JSON.stringify(values));
  const prior=existsSync(marker)?readReservation(marker):undefined;
  check(!prior||prior.identity===identity,'同编号会话有未完成的迁移，请重新导入上次使用的会话包。');
  return {marker,identity,token:prior?.token??randomUUID(),retry:!!prior};
}
export async function planPublication(roots:Roots,restored:string,sid:string){
  vacant(roots.data,sid);
  const ticket=await reservation(roots,restored,sid);
  const files:Plan[]=[],merge:Plan[]=[];
  const stale:string[]=[];
  let modes:ReturnType<typeof planModes>;
  for(const file of await filesOf(restored)){
    const root=file.startsWith('voice/')?roots.voice:roots.data;
    if(file==='publish-txn.sqlite'||file==='publish-txn.sqlite-journal')continue;
    const old=ticket.retry?temporary(ticket.token,join(root,file)):undefined;
    const path=checkPath(root,file,old),source=join(restored,file);
    if(old&&existsSync(old))stale.push(old);
    if(old&&file===modesFile&&existsSync(old+'.bak'))stale.push(old+'.bak');
    if(file===sid+'.db'||file.endsWith('-wal')||file.endsWith('-shm'))continue;
    if(databases.includes(file)&&existsSync(path)){merge.push({source,path,file});continue;}
    if(existsSync(path)){
      if(file===modesFile){modes=planModes(source,path);continue;}
      const before=lstatSync(path);
      check(before.size===lstatSync(source).size&&await digest(path)===await digest(source),
        '目标已有同名但内容不同的资源，未覆盖 · '+file);
      continue;
    }
    files.push({source,path,file});
  }
  files.push({file:sid+'.db',source:join(restored,sid+'.db'),path:join(roots.data,sid+'.db')});
  return {files,merge,modes,ticket,stale};
}

// Sources are freshly created by local adapters, never attached databases from
// a package. Only insert new rows. Conflicting IDs cannot silently retarget a clip.
function insert(db:DatabaseSync,alias:string,plan:Plan,retry:boolean,
  retain?:(table:string,record:Record<string,import('node:sqlite').SQLOutputValue>)=>boolean){
  const src=new DatabaseSync(plan.source,{readOnly:true});
  try{
    for(const {name} of src.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all()){
      const table=quote(String(name));
      if(!src.prepare('SELECT 1 FROM '+table+' LIMIT 1').get())continue;
      const columns=src.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(r=>quote(String(r.name)));
      const to=alias+'.'+table;
      const values=columns.map(()=>'?').join(',');
      const put=db.prepare('INSERT OR IGNORE INTO '+to+'('+columns.join(',')+') VALUES('+values+')');
      const same=db.prepare('SELECT 1 FROM '+to+' WHERE '+columns.map(n=>n+' IS ?').join(' AND '));
      const names=columns.map(n=>n.slice(1,-1));
      // Restoring an interrupted package regenerates a process-local art
      // owner, a disabled voice generation and a director recovery timestamp.
      // Keep the original destination values. All other columns must match.
      const transient=retry&&name==='art_renders'?['owner']:
        retry&&name==='voice_auto_settings'?['generation']:
        retry&&name==='creative_session'?['payload','digest']:[];
      const stable=names.filter(n=>!transient.includes(n));
      const prior=transient.length?db.prepare('SELECT * FROM '+to+' WHERE '+stable.map(n=>quote(n)+' IS ?').join(' AND ')):undefined;
      for(const record of src.prepare('SELECT '+columns.join(',')+' FROM '+table).iterate()){
        if(retain?.(String(name),record))continue;
        const args=names.map(n=>record[n]!);
        if(put.run(...args).changes||name==='portraits')continue;
        if(same.get(...args))continue;
        const old=prior?.get(...stable.map(n=>record[n]!));
        if(old&&(name==='art_renders'||name==='voice_auto_settings'&&record.enabled===0))continue;
        if(old&&name==='creative_session'&&record.status==='failed'){
          const normalized=(payload:string,hash:string)=>{
            check('sha256:'+digestOf(payload)===hash);
            const {updatedAt,...rest}=JSON.parse(payload);
            check(rest.failureCode==='restart-uncertain-no-replay');
            return JSON.stringify(rest);
          };
          if(normalized(String(record.payload),String(record.digest))===normalized(String(old.payload),String(old.digest)))continue;
        }
        throw new Error('目标库存在冲突记录，未覆盖 · '+name);
      }
    }
    check(!db.prepare('PRAGMA '+alias+'.foreign_key_check').get(),'导入引用不完整');
  }finally{src.close();}
}

function discard(path:string){
  try{rmSync(path,{force:true,maxRetries:2});}catch{/* A locked temporary file must not undo a committed session. */}
}
// The update publisher reuses the exact same checks and insert-only policy
// for unowned resources as the initial restore.
export {checkPath,planModes,modesFile,digest,databases,media,quote,insert as insertShared};
export function publish(roots:Roots,restored:string,sid:string,plan:Awaited<ReturnType<typeof planPublication>>){
  vacant(roots.data,sid);
  const {modes,ticket,stale}=plan;
  const {marker,identity,token,retry}=ticket;
  const session=plan.files.at(-1);
  check(session?.file===sid+'.db'&&session.path===join(roots.data,sid+'.db'));
  check(new Set(plan.files.map(item=>item.path)).size===plan.files.length,'导入记录含重复路径。');
  const created:string[]=[],pending:Array<{path:string;temp:string}>=[];
  const modeTemp=modes?temporary(token,modes.path):'';
  const backup=modeTemp+'.bak';
  let reserved=false,backedUp=false,replaced=false,committed=false,visible=false;
  const db=new DatabaseSync(join(restored,'publish-txn.sqlite'));
  try{
    mkdirSync(roots.data,{recursive:true});
    if(retry){
      const current=readReservation(marker);
      check(current.identity===identity&&current.token===token,'导入状态已变化，请重新检查。');
      for(const tmp of stale){
        const info=lstatSync(tmp,{throwIfNoEntry:false});
        if(!info)continue;
        check(info.isFile()&&!relative(tmp,realpathSync.native(tmp)));
        unlinkSync(tmp);
      }
    }else{
      writeFileSync(marker,JSON.stringify({identity,token}),{flag:'wx',mode:0o600,flush:true});
    }
    reserved=true;
    if(modes){
      check(checkPath(roots.voice,modesFile)===modes.path);
      writeFileSync(modeTemp,modes.next,{flag:'wx'});
    }
    // Large copies finish before acquiring write locks. The session file
    // remains private until all of its dependencies have committed.
    for(const {file,path,source} of plan.files){
      const root=file.startsWith('voice/')?roots.voice:roots.data;
      mkdirSync(dirname(path),{recursive:true});
      check(checkPath(root,file)===path&&!existsSync(path),'发布前出现同名文件，请重新检查');
      const temp=temporary(token,path);
      copyFileSync(source,temp,constants.COPYFILE_EXCL);
      pending.push({temp,path});
    }
    db.exec('PRAGMA busy_timeout=750; PRAGMA foreign_keys=ON');
    for(const [i,item] of plan.merge.entries()){
      if(item.file===SCREENPLAY_DB_FILE)check(checkPath(roots.data,item.file)===item.path&&existsSync(item.path));
      else if(media.includes(item.file))initializeMediaTarget(roots.data,item.file);
      else initializeVoiceTarget(roots.voice,item.file);
      db.prepare('ATTACH DATABASE ? AS dest'+i).run(item.path);
    }
    db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
    for(const [i,item] of plan.merge.entries()){
      // An existing v1/v2 library upgrades atomically with the incoming rows.
      const alias='dest'+i;
      if(item.file===SCREENPLAY_DB_FILE)upgradeScreenplaySchema(db,alias);
      insert(db,alias,item,retry);
    }
    vacant(roots.data,sid);
    if(modes){
      const path=checkPath(roots.voice,modesFile);
      check(path===modes.path&&lstatSync(path).size===modes.before.length&&readFileSync(path).equals(modes.before),
        '声音参考语言设置已变化，请重新检查');
      copyFileSync(path,backup,constants.COPYFILE_EXCL);backedUp=true;
      renameSync(modeTemp,path);replaced=true;
    }
    for(const {path,temp} of pending.slice(0,-1)){
      linkSync(temp,path);created.push(path);unlinkSync(temp);
    }
    db.exec('COMMIT');
    committed=true;

    // The final link is atomic and fails if another session appeared in the
    // meantime. A failed link leaves the shared rows intact for an exact retry.
    vacant(roots.data,sid);
    const final=pending.at(-1)!;
    linkSync(final.temp,final.path);
    visible=true;
  }catch(error){
    if(committed)throw new Error('关联素材已提交，会话未发布。请核对本机同编号会话和磁盘状态，再导入同一会话包。',{cause:error});
    if(db.isTransaction)db.exec('ROLLBACK');
    for(const path of created.reverse())discard(path);
    if(modes&&replaced){
      backedUp=false; // Keep a recovery copy if the replacement itself fails.
      renameSync(backup,modes.path);
    }
    throw error;
  }finally{
    try{db.close();}catch{/* No post-commit cleanup may report a false failure. */}
    if(backedUp)discard(backup);
    if(modes&&reserved)discard(modeTemp);
    for(const {temp} of pending)discard(temp);
    if(visible||reserved&&!retry&&!committed)discard(marker);
  }
}

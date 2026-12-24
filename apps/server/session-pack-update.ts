/** Apply a verified portable snapshot to an idle, explicitly selected local
 * session. Only a local restore adapter can produce the input databases.
 * Keep the live session file and authority. Its ordinary DML triggers refresh
 * FTS and invalidate existing read snapshots. No SQL is read from a package. */
import {ART_DB_FILE,upgradeArtSchema} from './art-history.ts';
import {SCREENPLAY_DB_FILE,upgradeScreenplaySchema} from './screenplay.ts';
import {createHash,randomUUID} from 'node:crypto';
import {constants,copyFileSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  renameSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync,type SQLOutputValue} from 'node:sqlite';
import {z} from 'zod';
import {WorldbookPreparationStore} from '../../packages/memory/public/worldbook-preparation-store.ts';
import {WorldbookLoreDigestStore} from '../../packages/memory/public/worldbook-lore-digest-store.ts';
import {check,filesOf,sessionKey,validPart} from './session-pack-archive.ts';
import {ensureCharacterSchema} from './session-pack-character.ts';
import {sessionPackMemoryTables} from './session-pack-memory.ts';
import {initializeMediaTarget} from './session-pack-media.ts';
import {initializeVoiceTarget} from './session-pack-voice.ts';
import {checkPath,planModes,modesFile,digest,databases,media,quote,insertShared,type Roots} from './session-pack-publish.ts';

type Row=Record<string,SQLOutputValue>;
const has=(db:DatabaseSync,alias:string,name:string)=>
  !!db.prepare("SELECT 1 FROM "+alias+".sqlite_schema WHERE type='table' AND name=?").get(name);
const stamp=(file:string)=>{
  const s=lstatSync(file,{bigint:true});
  check(s.isFile()&&s.nlink===1n,'同步路径不是独占普通文件。');
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('.');
};
const resourceRoot=(roots:Roots,file:string)=>file.startsWith('voice/')?roots.voice:roots.data;
const mediaFile='media-assets/index.sqlite';
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const pending=z.object({
  token:z.uuid(),sid:sessionKey,
  added:z.array(z.string().max(600)).max(100000).default([]),
  edits:z.array(z.object({file:z.string().max(600),before:hex.nullable(),after:hex.nullable()}).strict()).max(100000)
}).strict();
type Pending=z.infer<typeof pending>;
type Edit=Pending['edits'][number]&{path:string;source?:string;next?:string};
type Pool={path:string;file:string;source:string;incoming:boolean;existing:boolean;alias:string};

function artFile(sid:string,file:string){
  const prefix='portable-extras/'+sid+'/art/';
  return file.startsWith(prefix)&&file.split('/').every(validPart)&&
    /^(?:(?:styles|workflows|pipelines)\/[^/]+\.json|bases\/[a-f0-9]{64}-[a-f0-9]{64}\.png)$/.test(file.slice(prefix.length));
}
function immutableFile(file:string){
  return /^(?:cards|presets|worldbooks)\/[^/]+\.(?:json|png)$/i.test(file)||
    /^media-assets\/[a-z-]+\/[a-f0-9-]{36}\.(?:webm|mp4|png|jpe?g|webp|wav|mp3)$/i.test(file)||
    /^voice\/(?:renders|sources(?:\/library)?)\/[^/]+\.wav$/.test(file);
}
const pendingFile=(roots:Roots,token:string)=>join(roots.data,'.jg-sync-'+token+'.pending');
function scratch(path:string,token:string){
  return join(dirname(path),'.jg-sync-'+token+'-'+createHash('sha256').update(path).digest('hex').slice(0,16));
}
const digestBytes=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
function discard(path:string){
  try{unlinkSync(path);}catch{/* Cleanup must not turn a committed update into a failure. */}
}

export async function planUpdate(roots:Roots,restored:string,sid:string){
  sessionKey.parse(sid);
  const memory=sid+'.db',path=checkPath(roots.data,memory);
  check(existsSync(path)&&existsSync(checkPath(restored,memory)),'本机或更新包缺少对应会话。');
  const all=await filesOf(restored);
  const pools:Pool[]=[];
  for(const [index,file] of databases.entries()){
    const path=checkPath(resourceRoot(roots,file),file),source=checkPath(restored,file);
    const incoming=existsSync(source),existing=existsSync(path);
    if(incoming||existing)pools.push({file,path,source,incoming,existing,alias:'shared'+index});
  }
  const added:{file:string;source:string;path:string}[]=[],edits:Edit[]=[];
  const reuse:{path:string;stamp:string;file:string}[]=[];
  const incomingArt=new Set(all.filter(file=>artFile(sid,file)));
  for(const file of all){
    if(file===memory||databases.includes(file)||file.endsWith('-wal')||file.endsWith('-shm'))continue;
    check(immutableFile(file)||incomingArt.has(file)||file===modesFile,'更新包包含未登记的目标文件。');
    const source=checkPath(restored,file),path=checkPath(resourceRoot(roots,file),file);
    if(!existsSync(path)){
      if(incomingArt.has(file)||file===modesFile)edits.push({file,source,path,before:null,after:await digest(source)});
      else added.push({file,path,source});
      continue;
    }
    const previous=stamp(path);
    if(file===modesFile){
      const mode=planModes(source,path);
      if(mode){
        edits.push({file,path,before:digestBytes(mode.before),after:digestBytes(mode.next),next:mode.next});
        continue;
      }
    }else{
      const before=await digest(path),after=await digest(source);
      if(before!==after){
        check(incomingArt.has(file),'目标已有同名但内容不同的资源，未覆盖 · '+file);
        edits.push({file,path,source,before,after});continue;
      }
    }
    reuse.push({path,stamp:previous,file});
  }
  // Missing optional extras mean "do not transfer", never "erase my library".
  const art='portable-extras/'+sid+'/art',artRoot=join(roots.data,art);
  if(incomingArt.size&&existsSync(artRoot)){
    checkPath(roots.data,art+'/.check');
    for(const local of await filesOf(artRoot)){
      const file=art+'/'+local;
      if(!artFile(sid,file)||incomingArt.has(file))continue;
      const path=checkPath(roots.data,file);
      edits.push({file,path,before:await digest(path),after:null});
    }
  }
  return {sid,path,restored,pools,edits,added,reuse};
}

function replaceMemory(db:DatabaseSync,sid:string){
  new WorldbookPreparationStore(db);
  new WorldbookLoreDigestStore(db);
  db.exec('CREATE TABLE IF NOT EXISTS session_lore_fields(entry_id INTEGER PRIMARY KEY REFERENCES lorebook_entry(id) ON DELETE CASCADE,fields TEXT NOT NULL)');
  if(has(db,'incoming','portable_images'))
    db.exec('CREATE TABLE IF NOT EXISTS portable_images(message INTEGER PRIMARY KEY REFERENCES chat_log(id) ON DELETE CASCADE,payload TEXT NOT NULL)');
  if(has(db,'incoming','character_modules')||db.prepare(
    "SELECT 1 FROM pragma_table_info('character_registry','incoming') WHERE name IN ('active','visual_traits')").get())
    ensureCharacterSchema(db);
  const names=sessionPackMemoryTables.filter(name=>name!=='sqlite_sequence');
  // Runtime queues are local. They must never replay against replaced history.
  for(const name of ['voice_intent_outbox','learning_outbox','agent_skill_consumption_outbox',
    'worldbook_preparation_item_v1','worldbook_preparation_filtered_group_v1','worldbook_preparation_task_v1',
    'worldbook_digest_dispatch','portable_images',...names.slice().reverse()]){
    // Control rows outside this session key include local storage ownership
    // markers. Erasing those would make the original host refuse to reopen.
    if(name==='session_control')db.prepare('DELETE FROM main.session_control WHERE session_key=?').run(sid);
    else if(has(db,'main',name))db.exec('DELETE FROM main.'+quote(name));
  }
  for(const name of [...names,'portable_images']){
    if(!has(db,'incoming',name))continue;
    const table=quote(name);
    const fields=db.prepare("SELECT name FROM pragma_table_info(?,'incoming')").all(name)
      .map(r=>quote(String(r.name))).join(',');
    check(fields.length>0);
    const copy='INSERT INTO main.'+table+'('+fields+') SELECT '+fields+' FROM incoming.'+table;
    if(name==='session_control')db.prepare(copy+' WHERE session_key=?').run(sid);
    else db.exec(copy);
  }
  // Leave device-only outbox watermarks and authority coordinates intact.
  const portable=JSON.stringify(names);
  db.prepare('DELETE FROM main.sqlite_sequence WHERE name IN (SELECT value FROM json_each(?))').run(portable);
  db.prepare('INSERT INTO main.sqlite_sequence SELECT name,seq FROM incoming.sqlite_sequence WHERE name IN (SELECT value FROM json_each(?))').run(portable);
  check(!db.prepare('PRAGMA main.foreign_key_check').get(),'更新后会话引用不完整。');
}

const voiceJobChildren=['voice_playback_timeline_segments','voice_playback_timelines','voice_render_v10_snapshots',
  'voice_render_v8_bindings','voice_segments'];
function replaceVoice(db:DatabaseSync,pool:Pool,sid:string){
  const prefix=pool.alias+'.';
  const keep=new Set<string>(),remove:string[]=[];
  const present=(table:string)=>has(db,pool.alias,table);
  if(present('voice_jobs')){
    const next=pool.incoming?new DatabaseSync(pool.source,{readOnly:true}):null;
    try{
      const restored=next?.prepare('SELECT * FROM voice_jobs WHERE id=?');
      for(const old of db.prepare('SELECT * FROM '+prefix+'voice_jobs WHERE session_id=?').iterate(sid)){
        check(old.status!=='queued'&&old.status!=='running','本机还有正在处理的声音任务，请等待结束。');
        const incoming=restored?.get(old.id);
        if(!incoming){remove.push(String(old.id));continue;}
        const fields=['session_id','message_id','voice_id','partition','asset_id','epoch','source_digest','source_kind'];
        check(fields.every(k=>incoming[k]===old[k]),'本地与更新包中的声音任务编号冲突。');
        // The native copy retains audition and feedback provenance. Do not turn
        // it into a playback-only record just because another device played it.
        if(old.status===incoming.status)keep.add(String(old.id));
        else remove.push(String(old.id));
      }
    }finally{next?.close();}
    const ids=JSON.stringify(remove);
    for(const table of voiceJobChildren){
      if(present(table))db.prepare('DELETE FROM '+prefix+table+' WHERE job_id IN (SELECT value FROM json_each(?))').run(ids);
    }
    db.prepare('DELETE FROM '+prefix+'voice_jobs WHERE session_id=? AND id IN (SELECT value FROM json_each(?))').run(sid,ids);
  }
  for(const table of ['voice_auto_receipts','voice_bindings','voice_reading_renders','voice_reading_plans']){
    if(present(table))db.prepare('DELETE FROM '+prefix+table+' WHERE session_id=?').run(sid);
  }
  if(present('voice_preferences'))db.prepare('DELETE FROM '+prefix+'voice_preferences WHERE scope IN (?,?)')
    .run('session:nsf:'+sid,'session:nsfw:'+sid);
  return (table:string,row:Row)=>table==='voice_jobs'?keep.has(String(row.id)):
    voiceJobChildren.includes(table)&&keep.has(String(row.job_id));
}

const scoped=['video_draft','video_still','video_look','takes','video_production','video_exports','voice_score'];
// Existing public references remain public and immutable. Retiring a private
// asset must not strand an unrelated production or its portrait selection.
function replaceMedia(db:DatabaseSync,pool:Pool,sid:string){
  const prefix=pool.alias+'.',present=(name:string)=>has(db,pool.alias,name);
  const own="json_extract(scope,'$.sessionId')=?";
  for(const table of ['takes','video_production'])if(present(table)){
    check(!db.prepare("SELECT 1 FROM "+prefix+table+" WHERE "+own+" AND json_extract(data,'$.status') IN ('running','queued','stopping') LIMIT 1")
      .get(sid),'有正在运行的视频任务，请等待制作完成后再同步。');
  }
  if(present('film_jobs'))check(!db.prepare("SELECT 1 FROM "+prefix+"film_jobs WHERE session=? AND json_extract(data,'$.status')='running'").get(sid),
    '合片尚未结束，请稍后同步。');
  for(const table of scoped)if(present(table))db.prepare('DELETE FROM '+prefix+table+' WHERE '+own).run(sid);
  for(const table of ['film_versions','film_outputs','film_jobs'])if(present(table))
    db.prepare('DELETE FROM '+prefix+table+' WHERE session=?').run(sid);
  const retired="SELECT id FROM "+prefix+"assets WHERE json_extract(meta,'$.sessionId')=?";
  // Only inspect dependencies in remaining (foreign) rows. A valid source
  // cannot refer to a foreign private asset, but old libraries can predate that rule.
  if(present('assets')){
    for(const table of [...scoped,'film_versions']){
      if(!present(table))continue;
      const refs=table==='video_still'?'SELECT asset FROM '+prefix+table:
        'SELECT j.atom FROM '+prefix+table+' AS item, json_tree(item.data) AS j WHERE j.type=\'text\'';
      check(!db.prepare('SELECT 1 FROM ('+retired+' INTERSECT '+refs+') LIMIT 1').get(sid),
        '本会话的私有素材仍被其他会话引用，已保留本机版本。');
    }
    for(const table of ['portraits','film_probes'])if(present(table))
      db.prepare('DELETE FROM '+prefix+table+' WHERE asset IN ('+retired+')').run(sid);
    db.prepare("DELETE FROM "+prefix+"assets WHERE json_extract(meta,'$.sessionId')=?").run(sid);
  }
}

function replaceShared(db:DatabaseSync,pool:Pool,sid:string){
  const prefix=pool.alias+'.',present=(name:string)=>has(db,pool.alias,name);
  const clear=(table:string,field='session')=>{
    if(present(table))db.prepare('DELETE FROM '+prefix+table+' WHERE '+field+'=?').run(sid);
  };
  let retain:ReturnType<typeof replaceVoice>|undefined;
  if(pool.file===ART_DB_FILE)upgradeArtSchema(db,pool.alias);
  else if(pool.file===SCREENPLAY_DB_FILE)upgradeScreenplaySchema(db,pool.alias);
  else if(pool.incoming&&pool.existing)ensureSharedLayout(db,pool);
  switch(pool.file){
    case SCREENPLAY_DB_FILE:
      clear('script_shot_map');clear('script_shot_groups');
      clear('script_materials');clear('script_acts');break;
    case 'director-creative.sqlite':
      check(!db.prepare("SELECT 1 FROM "+prefix+"creative_session WHERE owner=? AND status='running'").get(sid),
        '导演创作尚未完成，请稍后同步。');
      for(const table of ['creative_artifact','creative_revision'])
        db.prepare('DELETE FROM '+prefix+table+' WHERE session_id IN (SELECT id FROM '+prefix+'creative_session WHERE owner=?)').run(sid);
      clear('creative_session','owner');break;
    case 'art-renders.sqlite':
      check(!db.prepare("SELECT 1 FROM "+prefix+"art_renders WHERE session=? AND json_extract(payload,'$.status') IN ('queued','planning','rendering') LIMIT 1")
        .get(sid),'配图尚未结束，请稍后同步。');
      clear('art_version_counters');clear('art_bindings');clear('art_renders');clear('art_preferences');clear('art_modules');clear('art_scene_memos');break;
    case mediaFile:replaceMedia(db,pool,sid);break;
    case 'voice/voice-auto.sqlite':clear('voice_auto_settings','session_id');break;
    case 'voice/voice.sqlite':retain=replaceVoice(db,pool,sid);break;
    default:throw new Error('未知的共享库。');
  }
  if(pool.incoming)insertShared(db,pool.alias,pool,false,retain);
  check(!db.prepare('PRAGMA '+prefix+'foreign_key_check').get(),'更新后共享库引用不完整。');
}

// Some editors are initialized on first use. A device with only the asset
// drawer installed still needs the video tables when importing its first cut.
// Generate the missing definitions from *empty local stores*. SQL from the
// package or any staged session database is never interpreted.
function ensureSharedLayout(db:DatabaseSync,pool:Pool){
  const alias=pool.alias+'.';
  const missing=(table:string)=>!has(db,pool.alias,table);
  const lazyMedia=pool.file===mediaFile&&[...scoped,'film_jobs','film_versions','film_probes'].some(missing);
  const lazyBindings=pool.file==='voice/voice.sqlite'&&missing('voice_bindings');
  if(!lazyMedia&&!lazyBindings)return;
  const root=mkdtempSync(join(dirname(pool.source),'.layout-'));
  try{
    if(lazyBindings){
      mkdirSync(join(root,'voice'));
      initializeVoiceTarget(root,pool.file);
    }else initializeMediaTarget(root,pool.file);
    const blank=new DatabaseSync(join(root,pool.file),{readOnly:true});
    try{
      const names=db.prepare("SELECT name FROM "+alias+"sqlite_schema").all().map(r=>r.name);
      for(const row of blank.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('table','index') ORDER BY rowid").iterate()){
        const name=String(row.name);
        if(name.startsWith('sqlite_')||names.includes(name)||lazyBindings&&name!=='voice_bindings')continue;
        const sql=String(row.sql);
        check(/^CREATE (?:TABLE|INDEX) [a-z_]+\b/i.test(sql));
        db.exec(sql.replace(/^CREATE (TABLE|INDEX) /i,(_m,t)=>'CREATE '+t+' '+alias));
      }
    }finally{blank.close();}
  }finally{rmSync(root,{recursive:true,force:true,maxRetries:3});}
}

// Keep the scratch hard link until commit. Its inode proves that a published
// file belongs to this transaction, even after a process interruption.
function settle(roots:Roots,ticket:Pending,committed:boolean){
  for(const file of ticket.added){
    check(immutableFile(file)&&file.split('/').every(validPart));
    const root=resourceRoot(roots,file);
    const tmp=scratch(resolve(root,file),ticket.token);
    const path=checkPath(root,file,tmp);
    const staged=lstatSync(tmp,{throwIfNoEntry:false,bigint:true});
    if(!staged)continue;
    check(staged.isFile());
    const live=lstatSync(path,{throwIfNoEntry:false,bigint:true});
    if(!committed&&live&&staged.dev===live.dev&&staged.ino===live.ino)unlinkSync(path);
    unlinkSync(tmp);
  }
  for(const edit of ticket.edits){
    const {file,before,after}=edit;
    check((file===modesFile||artFile(ticket.sid,file))&&!(file===modesFile&&after===null));
    const path=checkPath(resourceRoot(roots,file),file);
    const tmp=scratch(path,ticket.token),backup=tmp+'.old';
    if(!committed){
      const current=existsSync(path)?digestBytes(readFileSync(path)):null;
      if(current!==before){
        check(current===after,'上次同步中断后本机文件又有变化，请先保留两版。');
        if(before===null)unlinkSync(path);
        else{
          check(lstatSync(backup).isFile()&&digestBytes(readFileSync(backup))===before,'同步回滚的原始文件缺失，已保留恢复标记。');
          renameSync(backup,path);
        }
      }
    }
    discard(tmp);discard(backup);
  }
  discard(pendingFile(roots,ticket.token));
}

export function recoverSessionUpdates(roots:Roots){
  for(const name of readdirSync(roots.data)){
    if(!/^\.jg-sync-[a-f0-9-]{36}\.pending$/.test(name))continue;
    try{
      const path=checkPath(roots.data,name);
      check(lstatSync(path).size<=64*1024*1024);
      const ticket=pending.parse(JSON.parse(readFileSync(path,'utf8')));
      check(pendingFile(roots,ticket.token)===path);
      const session=checkPath(roots.data,ticket.sid+'.db');
      check(existsSync(session),'待恢复的同步会话缺失。');
      const db=new DatabaseSync(session);
      try{
        const committed=has(db,'main','session_sync_local_commit')&&
          !!db.prepare('SELECT 1 FROM session_sync_local_commit WHERE token=?').get(ticket.token);
        settle(roots,ticket,committed);
      }finally{db.close();}
    }catch{
      // A damaged optional file must not prevent chat startup.
      console.warn('[会话包] 同步中断后有本地配套文件待核对，已保留恢复记录。');
    }
  }
}

export function publishUpdate(roots:Roots,restored:string,sid:string,plan:Awaited<ReturnType<typeof planUpdate>>,verify:()=>void){
  const {pools,reuse,edits,added}=plan;
  check(sessionKey.parse(sid)===plan.sid&&plan.restored===restored&&checkPath(roots.data,sid+'.db')===plan.path);
  const ticket:Pending={token:randomUUID(),sid,added:added.map(item=>item.file),
    edits:edits.map(({file,before,after})=>({file,before,after}))};
  const db=new DatabaseSync(plan.path);
  let reserved=false;
  const temps:string[]=[];
  const rootOf=(file:string)=>resourceRoot(roots,file);
  try{
    // Finish slow file copies before taking any database locks.
    for(const item of [...added,...edits]){
      const {path,file,source}=item;
      if('after' in item&&item.after===null)continue;
      check(checkPath(rootOf(file),file)===path);
      mkdirSync(dirname(path),{recursive:true});
      check(checkPath(rootOf(file),file)===path);
      const tmp=scratch(path,ticket.token);
      if(source)copyFileSync(source,tmp,constants.COPYFILE_EXCL);
      else if('next' in item&&item.next)writeFileSync(tmp,item.next,{flag:'wx',mode:0o600});
      else throw new Error('同步缺少来源文件。');
      temps.push(tmp);
    }
    db.exec('PRAGMA busy_timeout=750; PRAGMA foreign_keys=ON');
    const attach=(alias:string,path:string)=>db.prepare('ATTACH DATABASE ? AS '+alias).run(path);
    attach('incoming',checkPath(restored,sid+'.db'));
    for(const pool of pools)if(pool.existing){
      check(checkPath(rootOf(pool.file),pool.file)===pool.path&&existsSync(pool.path));
      attach(pool.alias,pool.path);
    }
    db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
    verify();
    for(const item of reuse)check(checkPath(rootOf(item.file),item.file)===item.path&&stamp(item.path)===item.stamp,
      '共享资源已变化，未更新会话。');
    for(const pool of pools)if(!pool.existing){
      check(checkPath(rootOf(pool.file),pool.file)===pool.path&&!existsSync(pool.path),'目标素材库在预演后发生变化。');
      if(media.includes(pool.file))initializeMediaTarget(roots.data,pool.file);
      else {mkdirSync(dirname(pool.path),{recursive:true});initializeVoiceTarget(roots.voice,pool.file);}
      attach(pool.alias,pool.path);
    }
    replaceMemory(db,sid);
    for(const pool of pools)replaceShared(db,pool,sid);
    if(edits.length||added.length){
      db.exec('CREATE TABLE IF NOT EXISTS session_sync_local_commit(token TEXT PRIMARY KEY); DELETE FROM session_sync_local_commit');
      db.prepare('INSERT INTO session_sync_local_commit(token) VALUES(?)').run(ticket.token);
      const marker=JSON.stringify(ticket);
      check(Buffer.byteLength(marker)<=64*1024*1024,'本次文件清单过大，未更新会话。');
      writeFileSync(pendingFile(roots,ticket.token),marker,{flag:'wx',mode:0o600,flush:true});
      reserved=true;
    }
    for(const {file,path} of added){
      check(checkPath(rootOf(file),file)===path&&!existsSync(path),'本机出现同名素材，已取消同步。');
      const tmp=scratch(path,ticket.token);
      linkSync(tmp,path);
    }
    for(const {file,path,before,after} of edits){
      check(checkPath(rootOf(file),file)===path&&
        (existsSync(path)?digestBytes(readFileSync(path)):null)===before,'画风或声音设置已变化，已取消同步。');
      const tmp=scratch(path,ticket.token);
      if(before!==null)copyFileSync(path,tmp+'.old',constants.COPYFILE_EXCL);
      if(after===null)unlinkSync(path);
      else {
        check(digestBytes(readFileSync(tmp))===after,'同步来源已变化。');
        renameSync(tmp,path);
      }
    }
    db.exec('COMMIT');
  }catch(error){
    if(db.isTransaction)db.exec('ROLLBACK');
    if(reserved)settle(roots,ticket,false);
    throw error;
  }finally{
    try{db.close();}catch{/* No cleanup error may invalidate committed state. */}
    if(!reserved)for(const tmp of temps)discard(tmp);
  }
  if(reserved)try{settle(roots,ticket,true);}catch{/* Resume on the next startup. */}
}

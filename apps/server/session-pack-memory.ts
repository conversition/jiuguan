import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {createReadStream,createWriteStream,existsSync,lstatSync} from 'node:fs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {pipeline} from 'node:stream/promises';
import {join,dirname} from 'node:path';
import {MemoryDb,computeSessionDatabaseSnapshot} from '../../packages/memory/public/session-database.ts';
import {SCHEMA_VERSION} from '../../packages/memory/public/schema.ts';
import {WorldbookLoreDigestStore} from '../../packages/memory/public/worldbook-lore-digest-store.ts';
import {WorldbookPreparationStore} from '../../packages/memory/public/worldbook-preparation-store.ts';
import {sessionTurnCompletionDigest} from '../../packages/agent-policy/public/session-turn-completion.ts';
import {TurnOutcomeStore} from '../../packages/memory/public/turn-outcome.ts';
import {assetDir,isSafeAssetFileName,parseCharaCard,extractCharaFromPng,pngPayloadToJson,readSkillBody} from '../../packages/core/public/revisioned-assets.ts';
import {check,validPart} from './session-pack-archive.ts';
import {checkCharacterRow,ensureCharacterSchema} from './session-pack-character.ts';

// Data only. Rebuild FTS and local authority using MemoryDb. Deliberately omit
// trust grants, outboxes, request credentials, telemetry, and execution leases.
const allowed=[
  'memory_meta','chat_log','round_ledger','turn_job_outcome','session_control','story_index',
  'memory_arc','memory_summary','memory_event','memory_parallel','memory_state','summary_segment',
  'lorebook_entry','session_lore_fields','idx_entity','state_snapshot','state_commit',
  'character_registry','character_alias','character_alias_operation','character_fact_log','character_mention_pool','character_modules',
  'director_continuity_snapshot','director_continuity_invalidation','story_backstage_thread',
  'worldbook_lore_digest','worldbook_turn_usage','worldbook_preparation_entry_cache_v1',
  'vec_index_build','vec_memory','sqlite_sequence'
];
export {allowed as sessionPackMemoryTables};
const stats:Record<string,string>={chat_log:'messages',memory_summary:'summaries',character_registry:'characters',
  lorebook_entry:'entries',state_snapshot:'states',worldbook_lore_digest:'digests',worldbook_preparation_entry_cache_v1:'refined'};
const ids=/^(?:session_id|session_key)$/;
const columns=(db:DatabaseSync,t:string)=>db.prepare('SELECT name FROM pragma_table_info(?)').all(t).map(r=>String(r.name));
const fields=(names:string[])=>names.map(n=>'"'+n+'"').join(',');
const privateMarker=/["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|password|client[_-]?secret|dsn)["']\s*:\s*["'][^"'\s]{4,}|Bearer\s+[a-zA-Z0-9._~-]{24,}|sk-[A-Za-z0-9_-]{28,}/i;
export function screenSecrets(text:string){
  check(!privateMarker.test(text.replaceAll('\\"','"')),'发现疑似凭据。请先检查会话、预设或工作流内嵌的密钥。');
}
function config(db:DatabaseSync){
  const row=db.prepare('SELECT config FROM memory_meta WHERE id=1').get();
  check(row&&typeof row.config==='string','会话缺少可恢复配置');
  const cfg=JSON.parse(row.config);
  check(cfg&&typeof cfg==='object'&&!Array.isArray(cfg));
  for(const name of [cfg.cardFile,cfg.preset,...(cfg.worldbooks??[])]){
    if(name)check(isSafeAssetFileName(name)&&validPart(name),'会话使用非便携资源路径，请先重新绑定资源');
  }
  check(!cfg.mode||cfg.mode==='nsf'||cfg.mode==='nsfw');
  if(cfg.style)check(typeof cfg.style==='string'&&validPart(cfg.style),'文风名称不合法');
  return cfg as {_portableCardV1?:unknown;_portableStyleV1?:unknown;style?:string;cardImport?:{contentHash:string};card?:string;cardFile?:string;preset?:string;worldbooks?:string[];mode?:string};
}
function validate(db:DatabaseSync,sid:string){
  const store=new TurnOutcomeStore(db);
  for(const row of db.prepare('SELECT * FROM turn_job_outcome').iterate()){
    check(row.session_id===sid,'回合不属于当前会话');
    const proof=store.readCompletionProof(String(row.run_id));
    if(proof)check(proof.sessionId===sid&&proof.assistantMessageId===row.assistant_message_id&&proof.round===row.round,'原回合凭据失效');
  }
  const last=db.prepare("SELECT round,role FROM chat_log ORDER BY id DESC LIMIT 1").get();
  check(last?.role!=='user','当前回复尚未提交，请在结束后导出');
  check(!db.prepare('PRAGMA foreign_key_check').get()&&db.prepare('PRAGMA integrity_check').get()?.integrity_check==='ok','会话库校验失败');
}
type Counts=Record<string,number>;
function permitted(table:string,row:Record<string,unknown>,sid:string){
  checkCharacterRow(table,row,sid);
  if(table==='sqlite_sequence')return allowed.includes(String(row.name))&&row.name!=='sqlite_sequence';
  if(table==='session_control'&&/^(portable-pg-owner|card-trust|.*(?:token|api-key|password|credential|lease-id))/i.test(String(row.control_key)))return false;
  if(table==='session_control'&&row.session_key!==sid)return false;
  return true;
}
export async function exportMemory(data:string,stage:string,sid:string,warnings:string[]){
  const memory=new MemoryDb({path:join(data,sid+'.db'),readOnly:true}),db=memory.db;
  const counts:Counts={};
  try{
    db.exec('BEGIN');
    validate(db,sid);
    const cfg=config(db);
    const snapshot=computeSessionDatabaseSnapshot(memory);
    async function* lines(){
      yield JSON.stringify([SCHEMA_VERSION,sid])+'\n';
      for(const table of allowed){
        const names=columns(db,table);
        if(!names.length)continue;
        yield JSON.stringify([table,names])+'\n';
        let count=0;
        for(const row of db.prepare('SELECT '+fields(names)+' FROM '+table).iterate()){
          if(!permitted(table,row,sid))continue;
          const payload=names.map(n=>row[n] instanceof Uint8Array?{blob:Buffer.from(row[n]).toString('base64')}:row[n]);
          const line=JSON.stringify(payload);
          screenSecrets(line);
          check(line.length<=64*1024*1024,'单条记录过大');
          yield ' '+line+'\n';count++;
        }
        if(Object.hasOwn(stats,table))counts[stats[table]!]=count;
      }
    }
    await pipeline(lines(),createWriteStream(join(stage,'conversation.jsonl'),{flags:'wx',mode:0o600}));
    db.exec('COMMIT');
    counts.attachments=await exportPictures(data,stage,db,sid,warnings);
    counts.resources=await resources(data,stage,cfg,warnings,false);
    return {counts,revision:snapshot.databaseRevision};
  }finally{memory.close();}
}
export function confirmRevision(data:string,sid:string,expected:string){
  const mem=new MemoryDb({path:join(data,sid+'.db'),readOnly:true});
  try{mem.db.exec('BEGIN');check(computeSessionDatabaseSnapshot(mem).databaseRevision===expected,'打包过程中会话发生变化，请重新导出');}
  finally{mem.close();}
}
export async function restoreMemory(stage:string,target:string,sid:string,warnings:string[]){
  check(!existsSync(join(target,sid+'.db')));
  const memory=new MemoryDb({path:join(target,sid+'.db')}),db=memory.db;
  const counts:Counts={};
  try{
    new WorldbookPreparationStore(db);new WorldbookLoreDigestStore(db);
    db.exec('CREATE TABLE session_lore_fields(entry_id INTEGER PRIMARY KEY REFERENCES lorebook_entry(id) ON DELETE CASCADE, fields TEXT NOT NULL)');
    db.exec('BEGIN');
    const input=createReadStream(join(stage,'conversation.jsonl'),{encoding:'utf8'});
    let index=-1,first=true,table='',names:string[]=[],stmt:ReturnType<DatabaseSync['prepare']>|undefined;
    const seen=new Set<string>();
    try{
      for await(const line of createInterface({input,crlfDelay:Infinity})){
        check(line.length<=64*1024*1024);
        screenSecrets(line);
        const values:unknown=JSON.parse(line);
        check(Array.isArray(values));
        if(first){first=false;check(values[0]===SCHEMA_VERSION&&values[1]===sid,'会话库版本不兼容，请先更新两端酒馆');continue;}
        if(!line.startsWith(' ')){
          table=values[0];
          check(typeof table==='string'&&allowed.indexOf(table)>index);
          index=allowed.indexOf(table);seen.add(table);
          if(table==='character_modules'||table==='character_registry'&&Array.isArray(values[1])
            &&values[1].some(n=>n==='active'||n==='visual_traits'))ensureCharacterSchema(db);
          const schema=columns(db,table);
          names=values[1];
          check(Array.isArray(names)&&names.length>0&&new Set(names).size===names.length&&names.every(n=>schema.includes(n)),'会话字段不兼容，请更新酒馆');
          if(table==='sqlite_sequence')db.exec('DELETE FROM sqlite_sequence');
          stmt=db.prepare('INSERT INTO '+table+'('+fields(names)+') VALUES ('+names.map(()=>'?').join(',')+')');
          if(Object.hasOwn(stats,table))counts[stats[table]!]=0;
          continue;
        }
        check(stmt&&values.length===names.length);
        const parts=values.map((v,i):SQLInputValue=>{
          if(ids.test(names[i]!))check(v===sid,'导入记录会话归属不一致');
          if(v===null||typeof v==='string'||typeof v==='number'&&Number.isFinite(v))return v;
          check(table==='vec_memory'&&names[i]==='embedding'&&typeof v?.blob==='string'&&v.blob.length<=1024*1024);
          return Buffer.from(v.blob,'base64');
        });
        const record=Object.fromEntries(names.map((n,i)=>[n,parts[i]]));
        check(permitted(table,record,sid));
        if(table==='character_modules')parts[names.indexOf('payload')]=record.payload!;
        stmt.run(...parts);
        if(Object.hasOwn(stats,table))counts[stats[table]!]++;
      }
    }finally{input.destroy();}
    check(['chat_log','memory_meta','round_ledger','session_control','turn_job_outcome'].every(n=>seen.has(n)));
    const cfg=config(db);
    db.exec('COMMIT');
    validate(db,sid);
    delete cfg._portableCardV1;
    delete cfg._portableStyleV1;
    counts.resources=await resources(stage,target,cfg,warnings,true);
    db.prepare('UPDATE memory_meta SET config=? WHERE id=1').run(JSON.stringify(cfg));
    counts.attachments=await restorePictures(stage,target,db,sid);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return counts;
  }finally{memory.close();}
}

async function resources(from:string,to:string,cfg:ReturnType<typeof config>,warnings:string[],importing:boolean){
  const files=new Set<string>();
  const add=async(kind:'card'|'preset'|'worldbook',name:string)=>{
    const dir=kind+'s',rel=dir+'/'+name;
    if(files.has(rel))return;
    check(isSafeAssetFileName(name)&&validPart(name)&&(kind==='card'?/\.(png|json)$/i.test(name):/\.json$/i.test(name)));
    let source=join(from,rel);
    if(!importing&&!existsSync(source))source=join(assetDir(kind,false),name);
    if(!existsSync(source)){
      warnings.push('原文件缺失，保留会话内已存数据 · '+rel);return;
    }
    const stat=lstatSync(source);
    check(!lstatSync(dirname(source)).isSymbolicLink()&&stat.isFile()&&stat.nlink===1&&stat.size<=128*1024**2,'原始资产路径异常或过大');
    const content=await readFile(source);
    if(kind==='card'){
      const png=/\.png$/i.test(name);
      const embedded=png?extractCharaFromPng(content):undefined;
      check(!png||embedded,'角色卡 PNG 缺少卡片信息');
      const text=embedded?pngPayloadToJson(embedded):content.toString('utf8').replace(/^\uFEFF/,'');
      screenSecrets(text);
      const parsed=parseCharaCard(text);
      if(parsed.cardImport.contentHash!==cfg.cardImport?.contentHash){
        warnings.push('原卡版本与会话绑定不一致或无法确认，未替换会话内角色设定。');
        return;
      }
      const {description,personality,scenario,mes_example}=parsed.card.data;
      cfg._portableCardV1={hash:parsed.cardImport.contentHash,description,personality,scenario,examples:mes_example};
      if(parsed.regexScripts.length)warnings.push('原卡含正则规则，已保留原文件。目标机的全局正则和脚本授权不会变更。');
    }else{
      const text=content.toString('utf8').replace(/^\uFEFF/,'');
      screenSecrets(text);JSON.parse(text);
    }
    await mkdir(join(to,dir),{recursive:true});
    await writeFile(join(to,rel),content,{flag:'wx'});
    files.add(rel);
  };
  if(cfg.cardFile)await add('card',cfg.cardFile);
  else if(cfg.card)warnings.push('旧会话只有角色名称，没有原卡文件名，使用会话内已存角色数据。');
  if(cfg.preset)await add('preset',cfg.preset);
  for(const name of cfg.worldbooks??[])await add('worldbook',name);
  // Carry the selected style as plain text, never install a skill on the other machine.
  if(cfg.style){
    const file='extras/style.txt';
    const local=readSkillBody(cfg.style,join(importing?to:from,'skills'));
    const frozen=cfg._portableStyleV1 as {name?:string;body?:string}|undefined;
    if(importing&&existsSync(join(from,file))){
      check(lstatSync(join(from,file)).size<=4*1024**2);
      const body=await readFile(join(from,file),'utf8');
      screenSecrets(body);
      cfg._portableStyleV1={name:cfg.style,body};files.add(file);
      if(local&&local!==body)warnings.push('目标机同名文风有差异。本会话沿用打包时的文本，不修改文风库。');
    }else if(!importing){
      const body=frozen?.name===cfg.style&&typeof frozen.body==='string'?frozen.body:local;
      if(body){
        check(Buffer.byteLength(body)<=4*1024**2,'文风超出可迁移大小');screenSecrets(body);
        await mkdir(join(to,'extras'),{recursive:true});
        await writeFile(join(to,file),body,{flag:'wx'});files.add(file);
      }else if(cfg.style!=='文风-底座-轻小说')warnings.push('当前自定义文风未找到，请在目标机检查文风库。');
    }
  }
  return files.size;
}

// Extract image bytes only from committed turns. Never transfer the request log,
// the original device identity, or a job that could run on the new machine.
function checkImage(data:unknown){
  check(typeof data==='string'&&data.length<=32*1024**2&&/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(data),'图片附件格式异常');
  return data;
}
async function exportPictures(data:string,stage:string,db:DatabaseSync,sid:string,warnings:string[]){
  const path=join(data,'turn-jobs.sqlite');
  const jobs=existsSync(path)?new DatabaseSync(path,{readOnly:true}):null;
  const saved=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='portable_images'").get()?
    db.prepare('SELECT payload FROM portable_images WHERE message=?'):null;
  try{
    let count=0,legacyPhotos=0;
    const outcomes=new TurnOutcomeStore(db);
    const query=jobs?.prepare('SELECT request_json FROM turn_job WHERE session_id=? AND run_id=? AND assistant_message_id=?');
    for(const row of db.prepare("SELECT id,content FROM chat_log WHERE role='user' AND content LIKE '%[图片%'").iterate()){
      const job=db.prepare('SELECT run_id,assistant_message_id FROM turn_job_outcome o JOIN round_ledger r ON r.assistant_msg_id=o.assistant_message_id WHERE r.user_msg_id=? AND o.session_id=?').get(row.id,sid);
      const pin=job?outcomes.readCompletionPin(String(job.run_id)):undefined;
      if(pin&&pin.inputDigest!==sessionTurnCompletionDigest(String(row.content)))legacyPhotos++;
      const request=job?query?.get(sid,job.run_id,job.assistant_message_id):undefined;
      const archived=saved?.get(row.id);
      const payload=archived?JSON.parse(String(archived.payload)):request?JSON.parse(String(request.request_json)).attachments:undefined;
      if(!Array.isArray(payload)||!payload.length){warnings.push('未找到消息 '+row.id+' 的原图，保留文字。');continue;}
      const images=payload.map(a=>({name:String(a.name??'').slice(0,200),dataUrl:checkImage(a.dataUrl)}));
      await mkdir(join(stage,'attachments'),{recursive:true});
      await writeFile(join(stage,'attachments',row.id+'.json'),JSON.stringify(images),{flag:'wx'});
      count+=images.length;
    }
    if(legacyPhotos)warnings.push('有 '+legacyPhotos+' 条旧带图消息的原始提交凭据与显示文本不同。已保留历史，这些回合的剧本和朗读入口可能受限。');
    return count;
  }finally{jobs?.close();}
}
async function restorePictures(stage:string,_target:string,db:DatabaseSync,_sid:string){
  let count=0;
  for(const row of db.prepare("SELECT id FROM chat_log WHERE role='user' AND content LIKE '%[图片%'").all()){
    const file=join(stage,'attachments',row.id+'.json');
    if(!existsSync(file))continue;
    check(lstatSync(file).size<=64*1024**2);
    const list:unknown=JSON.parse(await readFile(file,'utf8'));
    check(Array.isArray(list)&&list.length<=32);
    const payload=list.map(v=>({name:String(v.name??'').slice(0,200),dataUrl:checkImage(v.dataUrl)}));
    db.exec('CREATE TABLE IF NOT EXISTS portable_images(message INTEGER PRIMARY KEY REFERENCES chat_log(id) ON DELETE CASCADE,payload TEXT NOT NULL)');
    db.prepare('INSERT INTO portable_images VALUES(?,?)').run(row.id,JSON.stringify(payload));
    count+=list.length;
  }
  return count;
}

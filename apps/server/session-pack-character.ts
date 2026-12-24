import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {check} from './session-pack-archive.ts';

// The character workshop creates this part of the session schema lazily.
// A destination must obtain its DDL here, never from the imported database.
export function ensureCharacterSchema(db:DatabaseSync){
  db.exec('CREATE TABLE IF NOT EXISTS character_modules (partition TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(partition,id))');
  const cols=db.prepare('PRAGMA table_info(character_registry)').all().map(c=>c.name);
  if(!cols.includes('active'))db.exec('ALTER TABLE character_registry ADD COLUMN active INTEGER DEFAULT 1');
  if(!cols.includes('visual_traits'))db.exec("ALTER TABLE character_registry ADD COLUMN visual_traits TEXT DEFAULT ''");
}

const role=z.enum(['seasoning','story-sovereign']);
const entry=z.strictObject({
  uid:z.string(),comment:z.string(),keys:z.array(z.string()),content:z.string(),constant:z.boolean(),jiuguanRole:role,
  extensions:z.strictObject({jiuguanModuleId:z.uuid(),jiuguanRole:role}),
});
const character=z.strictObject({
  sessionId:z.string(),moduleId:z.uuid(),partition:z.enum(['nsf','nsfw']),revision:z.uuid(),
  name:z.string().min(1),aliases:z.array(z.string()),visualTraits:z.string(),voiceHint:z.string(),voiceId:z.string(),
  entries:z.array(entry).min(1),instruction:z.string(),enabled:z.boolean(),
  status:z.enum(['draft','ready','generating','error']),error:z.string().optional(),
});

/** Validate ownership inside the payload as well as its row key. An interrupted
 * edit keeps the last draft and revision, without recreating a running job. */
export function checkCharacterRow(table:string,row:Record<string,unknown>,sid:string){
  if(table==='character_registry'){
    check(row.session_key===sid&&(!Object.hasOwn(row,'active')||row.active===0||row.active===1)
      &&(!Object.hasOwn(row,'visual_traits')||typeof row.visual_traits==='string'),'人物档案字段或会话归属无效');
    return;
  }
  if(table!=='character_modules')return;
  check(typeof row.payload==='string','角色工坊记录无效');
  const result=character.safeParse(JSON.parse(row.payload));
  check(result.success,'角色工坊字段不完整或版本不兼容');
  const m=result.data;
  check(m.sessionId===sid&&m.partition===row.partition&&m.moduleId===row.id,'角色工坊记录归属不一致');
  check(m.entries.every((e,i)=>e.uid==='mod_'+m.moduleId+'_'+i&&e.extensions.jiuguanModuleId===m.moduleId
    &&e.extensions.jiuguanRole===e.jiuguanRole)&&(!m.enabled||m.entries.some(e=>e.content.trim())),'角色工坊词条归属无效');
  if(m.status==='generating')row.payload=JSON.stringify({...m,status:'error',error:'生成已中断，可继续修改'});
}

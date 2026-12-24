import {globalLabel,memoInput,memoPatch,readMemo,visionId} from './art-vision-schema.ts';
import {visionLimits} from '../../packages/core/public/art.ts';
import type {MediaAssets} from './media-assets.ts';
import type {ArtCharacterSessionState,ArtSceneLock} from '../../packages/core/public/art.ts';
import {parseModules,sceneLockSchema} from './art-character-modules.ts';
import { createHash, randomUUID } from 'node:crypto';
import {dirname,join} from 'node:path';
import { existsSync, lstatSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {z} from 'zod';
import {mossOptions,type MossOptions} from '../../packages/core/public/art.ts';
import type { ArtBinding, ArtBindingUpdate, ArtRecord, ArtState } from '../../packages/core/public/art.ts';
import {ART_CANVAS_PRESETS} from '../../packages/core/public/art.ts';
import {isArtSequenceSlot} from '../../packages/core/public/art.ts';
import {projectBinding,withinSelection} from '../../packages/core/public/art-coverage.ts';
import {byPerformanceTime, type ScreenplayAct} from '../../packages/core/public/screenplay.ts';
import {absoluteSpans,intersectSpans,spansForWindow,subtractSpans,type BeatSpan} from '../../packages/core/public/shot-groups.ts';
import type {ShotArtRecord} from '../../packages/core/public/shot-projection.ts';
import type {Asset} from '../../packages/core/public/video.ts';
import type { ComfyImage } from './comfy-bridge.ts';

export const ART_DB_FILE = 'art-renders.sqlite';
export const ART_APPLICATION_ID = 0x4a474152;
const legacyPreferences='CREATE TABLE art_preferences(session TEXT,partition TEXT,enabled INTEGER NOT NULL,style TEXT NOT NULL,PRIMARY KEY(session,partition)) STRICT';
// digest is the committed illustration identity, source_digest the editable script source.
// Neither can be substituted for the other. One immutable render has at most one override.
const bindingsTable='CREATE TABLE art_bindings(record_id TEXT PRIMARY KEY REFERENCES art_renders(id) ON DELETE CASCADE,'+
  'session TEXT NOT NULL,partition TEXT NOT NULL,message INTEGER NOT NULL,digest TEXT NOT NULL,source_digest TEXT NOT NULL,'+
  'revision INTEGER NOT NULL,beat_ids TEXT NOT NULL,at_ms INTEGER NOT NULL,version INTEGER NOT NULL,preferred INTEGER NOT NULL,'+
  'UNIQUE(session,partition,message,digest,source_digest,revision,record_id)) STRICT';
const countersTable='CREATE TABLE art_version_counters(session TEXT,partition TEXT,message INTEGER,kind TEXT,digest TEXT,version INTEGER NOT NULL,'+
  'PRIMARY KEY(session,partition,message,kind,digest)) STRICT';
const modulesTable='CREATE TABLE art_modules(session TEXT,partition TEXT,payload TEXT NOT NULL,PRIMARY KEY(session,partition)) STRICT';
const memoTable='CREATE TABLE art_scene_memos(id TEXT PRIMARY KEY,session TEXT NOT NULL,partition TEXT NOT NULL,art_id TEXT,message_id INTEGER,scene_label TEXT NOT NULL,content TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,promoted_lore_uid TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL) STRICT';
const memoIndex='CREATE INDEX art_scene_memos_active ON art_scene_memos(session,partition,active,updated)';
const tables = [
  'CREATE TABLE art_preferences(session TEXT,partition TEXT,enabled INTEGER NOT NULL,style TEXT NOT NULL,vision INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session,partition)) STRICT',
  'CREATE TABLE art_renders(id TEXT PRIMARY KEY,session TEXT NOT NULL,partition TEXT NOT NULL,message INTEGER NOT NULL,digest TEXT NOT NULL,'+
    'once_key TEXT,created INTEGER NOT NULL,owner TEXT NOT NULL,payload TEXT NOT NULL,mime TEXT,image BLOB,'+
    'UNIQUE(session,partition,created),UNIQUE(session,partition,message,once_key)) STRICT',
];
const preferencesV4=tables[0]!.replace(',PRIMARY KEY',",aspect_preset TEXT NOT NULL DEFAULT 'recipe',PRIMARY KEY");
const preferencesV8=preferencesV4.replace(',PRIMARY KEY',", moss TEXT NOT NULL DEFAULT '{}',PRIMARY KEY");
const preset=z.enum(ART_CANVAS_PRESETS);
export function inspectArtSchema(db:DatabaseSync, schema='main') {
  if(!/^(?:main|shared[0-9]+)$/.test(schema))throw new Error('art-store-unavailable');
  const version=db.prepare('PRAGMA '+schema+'.user_version').get()?.user_version;
  const expected=version===1?[legacyPreferences,tables[1]]:version===2?tables:version===3?[bindingsTable,...tables]:
    version===4?[bindingsTable,preferencesV4,tables[1]]:[bindingsTable,modulesTable,version===8?preferencesV8:preferencesV4,tables[1],...(version===7||version===8?[memoTable,memoIndex,countersTable]:version===6?[countersTable]:[])];
  const objects=db.prepare("SELECT sql FROM "+schema+".sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
  if (db.prepare('PRAGMA '+schema+'.application_id').get()?.application_id!==ART_APPLICATION_ID ||
      (version!==1 && version!==2 && version!==3 && version!==4 && version!==5 && version!==6 && version!==7 && version!==8) || objects.length!==expected.length ||
      expected.some((sql,i)=>sql!==objects[i]?.sql)) throw new Error('art-store-unavailable');
  return version;
}
// The caller holds BEGIN IMMEDIATE, including when this is an attached sync target.
export function upgradeArtSchema(db:DatabaseSync,schema='main'){
  const version=inspectArtSchema(db,schema);
  if(version===8)return;
  const prefix=schema+'.';
  const create=(sql:string)=>sql.replace('CREATE TABLE ','CREATE TABLE '+prefix);
  const fields='session,partition,enabled,style'+(version===1?'':',vision');
  if(version<4)db.exec('ALTER TABLE '+prefix+'art_preferences RENAME TO jg_old_preferences;'+
    create(preferencesV4)+'; INSERT INTO '+prefix+'art_preferences('+fields+') SELECT '+fields+
    ' FROM '+prefix+'jg_old_preferences; DROP TABLE '+prefix+'jg_old_preferences');
  if(version<3)db.exec(create(bindingsTable));
  if(version<5)db.exec(create(modulesTable));
  if(version<6)db.exec(create(countersTable));
  if(version<7)db.exec(create(memoTable));
  if(version<7)db.exec(memoIndex.replace('CREATE INDEX ','CREATE INDEX '+prefix));
  db.exec("ALTER TABLE "+prefix+"art_preferences ADD COLUMN moss TEXT NOT NULL DEFAULT '{}'");
  db.exec('PRAGMA '+prefix+'user_version=8');
  inspectArtSchema(db,schema);
}
export type ArtScope={sessionId:string;partition:string};
export type ArtSource=ArtScope & {messageId:number;sourceDigest:string;round:number};
type BindingScope=ArtScope & {identity:string;act:ScreenplayAct};
type ShotAssociation={spans:BeatSpan[];preferred?:boolean;detach?:boolean};
const bindingInput=z.strictObject({
  adoptSequence:z.boolean().optional(),reassign:z.boolean().optional(),
  recordId:z.string().uuid(),sourceDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  revision:z.number().int().positive().safe(),expectedVersion:z.number().int().nonnegative().safe(),
  beatIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).min(1).max(512),
  preferred:z.boolean().optional(),expectedAdoptionVersion:z.number().int().nonnegative().safe().optional(),
});
export class ArtBindingFailure extends Error {
  constructor(readonly kind:'invalid'|'stale'|'conflict'){
    super(kind==='invalid'?'请检查配图与覆盖段落。':kind==='conflict'?'配图关联已被修改，请刷新后重新调整。':'图片或剧本版本已失效，请刷新后重新选择。');
  }
}
type Row=Record<string,SQLOutputValue>;
// v7 stores the association as JSON. Keep the old string[] representation for
// beat-only bindings and extend it in place when there is sub-beat information.
// The portable archive and SQLite use the same representation.
type Association=Pick<ArtBinding,'beatIds'|'spans'|'preferredSpans'|'clipKey'|'sequence'|'adopted'>;
function encodeAssociation(binding:Association,receipt:ArtRecord){
  const {beatIds,spans,preferredSpans,clipKey,sequence,adopted}=binding;
  return JSON.stringify(spans||preferredSpans||clipKey||receipt.sequence||adopted!==undefined?
    {beatIds,spans,preferredSpans,clipKey,sequence,adopted}:beatIds);
}
function association(row:Row,record:ArtRecord):Association{
  const value:Association|string[]=JSON.parse(String(row.beat_ids));
  // Older overrides (including bare beat arrays) predate the detach flag.
  // Losing preference never revokes an explicit adoption.
  const adoption=record.candidate&&Number(row.version)>0?{adopted:true}:{};
  if(!Array.isArray(value))return {...adoption,...value};
  // Existing v7 overrides may carry a slot only when its original interval is
  // intact. A missing clip key is never filled from a render receipt.
  const slot=record.sequence;
  const keep=slot&&row.at_ms===slot.startMs&&record.beatIds?.length===value.length&&record.beatIds.every(id=>value.includes(id));
  return {...adoption,beatIds:value,...keep?{sequence:slot}:{}};
}
function bindingSpans(act:ScreenplayAct,binding:Association){
  const {beatIds,spans,sequence}=binding;
  return spans??(sequence?spansForWindow(act.content.beats,sequence,beatIds):
    act.content.beats.filter(b=>beatIds.includes(b.id)).map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs})));
}
function projectedRecord(row:Row):ArtRecord{
  const record:ArtRecord=JSON.parse(String(row.payload));
  if(!row.record_id)return row.invalid_binding?{...record,bindingVersion:-1}:record;
  const projected=projectBinding(record,{recordId:String(row.record_id),revision:Number(row.revision),
    ...association(row,record),atMs:Number(row.at_ms),preferred:row.preferred===1,version:Number(row.version)});
  return projected?{...projected,sourceDigest:String(row.source_digest)}:{...record,bindingVersion:-1};
}
const effectiveQuery=(inspectFile=false)=>`SELECT r.id,r.session,r.partition,r.message,r.digest,r.owner,r.payload,
  b.record_id,b.revision,b.beat_ids,b.at_ms,b.source_digest,b.preferred,b.version,
  b.record_id IS NULL AND EXISTS(SELECT 1 FROM art_bindings x WHERE x.record_id=r.id) AS invalid_binding
  ${inspectFile?',r.mime,CASE WHEN length(r.image)=42 THEN r.image END AS marker':''}
  FROM art_renders r LEFT JOIN art_bindings b ON b.record_id=r.id AND b.session=r.session AND b.partition=r.partition
  AND b.message=r.message AND b.digest=r.digest AND b.revision=json_extract(r.payload,'$.revision')
  AND b.source_digest=coalesce(json_extract(r.payload,'$.sourceDigest'),b.source_digest)`;
const effective=effectiveQuery();
function feedVersion(db:DatabaseSync,key:ArtScope,messageId?:number,includeBody=false){
  // Retain removed binding contributions plus one tick for each deletion.
  // SQLite total returns REAL even for corrupt legacy sums beyond signed int64.
  return Math.min(Number.MAX_SAFE_INTEGER,Number(db.prepare(`SELECT total(version) AS n FROM (
    SELECT session,partition,message,version FROM art_bindings UNION ALL
    SELECT session,partition,message,version FROM art_version_counters ${includeBody?'':"WHERE kind='script'"}
  ) WHERE session=? AND partition=?`+
    (messageId?' AND message=?':'')).get(key.sessionId,key.partition,...(messageId?[messageId]:[]))?.n??0));
}
function bodyVersion(db:DatabaseSync,key:ArtScope,messageId:number,digest:string){
  const floor=db.prepare(`SELECT CAST(version AS REAL) AS version FROM art_version_counters WHERE session=? AND partition=? AND message=?
    AND kind='body' AND digest=?`).get(key.sessionId,key.partition,messageId,digest);
  return Math.min(Number.MAX_SAFE_INTEGER,Math.max(Number(floor?.version??0),Number(db.prepare(`SELECT max(CAST(json_extract(payload,'$.preferenceVersion') AS REAL)) AS n FROM art_renders
    WHERE session=? AND partition=? AND message=? AND digest=? AND json_extract(payload,'$.kind')='body'
    AND json_extract(payload,'$.preferred')=1`).get(key.sessionId,key.partition,messageId,digest)?.n??0)));
}
function eligible(record:ArtRecord,act:ScreenplayAct){
  return (record.bindingVersion??0)>=0&&record.kind==='script'&&record.hasImage&&record.status==='succeeded'&&record.messageId===act.messageId&&
    record.revision===act.revision&&(!record.sourceDigest||record.sourceDigest===act.sourceDigest);
}
type Settings=MossOptions & Pick<ArtState,'enabled'|'styleId'|'visionRefinement'|'aspectPreset'>;
type Current=(id:number)=>string|undefined;
const defaults=():Settings=>({enabled:false,styleId:''});
export const imageUrl=(image:Pick<ComfyImage,'mime'|'data'>)=>'data:'+image.mime+';base64,'+image.data.toString('base64');

export const moduleVersion=(state:ArtCharacterSessionState)=>createHash('sha256').update(JSON.stringify(state)).digest('hex');
function readModules(db:DatabaseSync,key:ArtScope):ArtCharacterSessionState{
  const row=db.prepare('SELECT payload FROM art_modules WHERE session=? AND partition=?').get(key.sessionId,key.partition);
  return row?parseModules(JSON.parse(String(row.payload))):{compositionMode:'auto',modules:[],regexRules:[]};
}

// No locks across model/network calls. Store the rendered bytes separately from
// the list projection so polling never loads a gallery of base64 images.
export class ArtHistory {
  // New server renders keep only an opaque file reference. Legacy rows remain readable.
  readAsset?:(id:string,owner?:ArtScope&{recordId:string;messageId:number;digest:string;linkedAssetId?:string})=>Buffer;
  checkAsset?:(id:string,scope:BindingScope,record:ArtRecord)=>boolean;
  private readonly owner=randomUUID();
  constructor(private readonly path:string) {}
  portableDirectory(sessionId?:string){
    if(!sessionId||!/^[a-zA-Z0-9][\w.-]{0,159}$/.test(sessionId)||sessionId.includes('..')||sessionId.endsWith('.'))return;
    return join(dirname(this.path),'portable-extras',sessionId,'art');
  }
  initialize(){this.use(()=>{});}
  private use<T>(work:(db:DatabaseSync)=>T) {
    const stat=lstatSync(this.path,{throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('art-store-unavailable');
    const db=new DatabaseSync(this.path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON');
      // Serialize first-open and legacy upgrades before reading the schema. Another
      // process may have finished either operation while we waited for the lock.
      if (db.prepare('PRAGMA user_version').get()?.user_version!==8) {
        db.exec('BEGIN IMMEDIATE');
        if (!db.prepare('PRAGMA user_version').get()?.user_version && !db.prepare('PRAGMA application_id').get()?.application_id
          && !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
          db.exec([preferencesV8,tables[1],bindingsTable,modulesTable,countersTable,memoTable,memoIndex].join(';')+'; PRAGMA application_id='+ART_APPLICATION_ID+'; PRAGMA user_version=8');
        }
        upgradeArtSchema(db);
        db.exec('COMMIT');
      } else inspectArtSchema(db);
      return work(db);
    } finally {db.close();}
  }
  sceneMemos(key:ArtScope,activeOnly=false){
    return !existsSync(this.path)?[]:this.use(db=>db.prepare('SELECT * FROM art_scene_memos WHERE session=? AND partition=?'+
      (activeOnly?' AND active=1':'')+' ORDER BY updated DESC,rowid DESC LIMIT 64').all(key.sessionId,key.partition).map(readMemo));
  }
  selectedSceneMemos(key:ArtScope,ids:string[]){
    if(!ids.length||!existsSync(this.path))return [];
    return this.use(db=>{
      const get=db.prepare('SELECT id,content FROM art_scene_memos WHERE session=? AND partition=? AND id=?');
      return [...new Set(ids)].flatMap(id=>get.all(key.sessionId,key.partition,id));
    });
  }
  activeSceneMemos(key:ArtScope){return this.sceneMemos(key,true);}
  upsertSceneMemo(key:ArtScope,input:unknown){
    const m=memoInput.extend({id:visionId.optional()}).parse(input);
    if(m.id){
      const saved=this.patchSceneMemo(key,m.id,{isGlobal:m.isGlobal,sceneLabel:m.sceneLabel,content:m.content,active:m.active});
      if(!saved)throw Error('memo-not-found');
      return saved;
    }
    return this.use(db=>{
      const id=randomUUID(),now=Date.now();
      const row=db.prepare(`INSERT INTO art_scene_memos SELECT ?,?,?,?,?,?,?,?,NULL,?,?
        WHERE (SELECT count(*) FROM art_scene_memos WHERE session=? AND partition=?)<? RETURNING *`)
        .get(id,key.sessionId,key.partition,m.artId??null,m.messageId??null,m.isGlobal?globalLabel:m.sceneLabel,m.content,Number(m.active??true),
          now,now,key.sessionId,key.partition,visionLimits.count);
      if(!row)throw Error('memo-limit');
      return readMemo(row);
    });
  }
  patchSceneMemo(key:ArtScope,id:string,patch:unknown,expected?:number){
    const m=memoPatch.parse(patch);
    return this.changeMemo(key,id,'scene_label=coalesce(?,scene_label),content=coalesce(?,content),active=coalesce(?,active)',
      [m.isGlobal?globalLabel:m.sceneLabel??(m.isGlobal===false?'':null),m.content??null,m.active===undefined?null:Number(m.active)],expected);
  }
  markSceneMemoPromoted(key:ArtScope,id:string,uid:string,expected?:number,attached?:DatabaseSync){
    if(uid!=='vis_memo_'+id)throw Error('invalid memo');
    return this.changeMemo(key,id,'promoted_lore_uid=?',[uid],expected,attached);
  }
  private changeMemo(key:ArtScope,id:string,set:string,args:(string|number|null)[],expected?:number,attached?:DatabaseSync){
    const update=(db:DatabaseSync)=>{
      const row=db.prepare('UPDATE '+(attached?'vision_art.':'')+'art_scene_memos SET '+set+
        ',updated=max(updated+1,?) WHERE session=? AND partition=? AND id=? AND (? IS NULL OR updated=?) RETURNING *')
        .get(...args,Date.now(),key.sessionId,key.partition,visionId.parse(id),expected??null,expected??null);
      if(!row&&expected!==undefined)throw Error('vision-conflict');
      return row&&readMemo(row);
    };
    return attached?update(attached):this.use(update);
  }
  detachSceneMessages(sessionId:string,ids:number[]){
    if(!ids.length||!existsSync(this.path))return;
    this.use(db=>db.prepare(`UPDATE art_scene_memos SET message_id=NULL,art_id=NULL,updated=max(updated+1,?)
      WHERE session=? AND message_id IN (SELECT value FROM json_each(?))`).run(Date.now(),sessionId,JSON.stringify(ids)));
  }
  withAttached<T>(db:DatabaseSync,work:()=>T):T{
    this.initialize();
    db.prepare('ATTACH DATABASE ? AS vision_art').run(this.path);
    try{return work();}finally{db.exec('DETACH DATABASE vision_art');}
  }
  saveAndSync<T>(db:DatabaseSync,key:ArtScope,state:ArtCharacterSessionState,expected:string,sync:()=>T){
    return this.withAttached(db,()=>{
      db.exec('BEGIN IMMEDIATE');
      try{
        const row=db.prepare('SELECT payload FROM vision_art.art_modules WHERE session=? AND partition=?').get(key.sessionId,key.partition);
        const current=row?parseModules(JSON.parse(String(row.payload))):{compositionMode:'auto' as const,modules:[],regexRules:[]};
        if(moduleVersion(current)!==expected)throw Error('art-modules-conflict');
        if(current.sceneLock&&!state.sceneLock)state.sceneLock=current.sceneLock;
        const result=sync();
        db.prepare('INSERT OR REPLACE INTO vision_art.art_modules VALUES(?,?,?)').run(key.sessionId,key.partition,JSON.stringify(state));
        db.exec('COMMIT');
        return result;
      }catch(e){db.exec('ROLLBACK');throw e;}
    });
  }
  deleteSceneMemo(key:ArtScope,id:string){
    return this.use(db=>!!db.prepare('DELETE FROM art_scene_memos WHERE session=? AND partition=? AND id=?')
      .run(key.sessionId,key.partition,visionId.parse(id)).changes);
  }
  modules(key:ArtScope):ArtCharacterSessionState {
    return existsSync(this.path)?this.use(db=>readModules(db,key)):{compositionMode:'auto',modules:[],regexRules:[]};
  }
  sceneLock(key:ArtScope){return this.modules(key).sceneLock;}
  saveSceneLock(key:ArtScope,input:unknown){
    const lock=sceneLockSchema.parse(input);
    this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const state=parseModules({...readModules(db,key),sceneLock:lock});
      db.prepare('INSERT OR REPLACE INTO art_modules VALUES(?,?,?)').run(key.sessionId,key.partition,JSON.stringify(state));
      db.exec('COMMIT');
    });
    return lock;
  }
  saveModules(key:ArtScope,input:unknown,expected?:string){
    const state=parseModules(input);
    this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const previous=readModules(db,key);
      if(previous.sceneLock&&!state.sceneLock)state.sceneLock=previous.sceneLock;
      if(expected!==undefined&&expected!==moduleVersion(previous))throw Error('art-modules-conflict');
      db.prepare('INSERT OR REPLACE INTO art_modules(session,partition,payload) VALUES (?,?,?)')
        .run(key.sessionId,key.partition,JSON.stringify(state));
      db.exec('COMMIT');
    });
    return state;
  }
  hasEnabled(sessionId:string) {
    return existsSync(this.path) && this.use(db=>!!db.prepare('SELECT 1 FROM art_preferences WHERE session=? AND enabled=1 LIMIT 1').get(sessionId));
  }
  settings(key:ArtScope):Settings {
    if (!existsSync(this.path)) return defaults();
    return this.use(db=>{
      const row=db.prepare('SELECT enabled,style,vision,aspect_preset,moss FROM art_preferences WHERE session=? AND partition=?').get(key.sessionId,key.partition);
      if (!row) return defaults();
      return {...mossOptions(JSON.parse(String(row.moss))),enabled:row.enabled===1,styleId:String(row.style),...(row.aspect_preset==='recipe'?{}:{aspectPreset:preset.parse(row.aspect_preset)}),...(row.vision===1?{visionRefinement:true}:{})};
    });
  }
  configure(key:ArtScope,settings:Settings) {
    this.use(db=>db.prepare('INSERT OR REPLACE INTO art_preferences VALUES (?,?,?,?,?,?,?)')
      .run(key.sessionId,key.partition,Number(settings.enabled),settings.styleId,Number(!!settings.visionRefinement),preset.parse(settings.aspectPreset??'recipe'),JSON.stringify(mossOptions(settings))));
  }
  previous(key:ArtScope,current:Current) {
    if (!existsSync(this.path)) return;
    return this.use(db=>{
      const query=db.prepare(effective+' WHERE r.session=? AND r.partition=? AND r.image IS NOT NULL ORDER BY r.created DESC');
      for (const row of query.iterate(key.sessionId,key.partition)) {
        if (current(Number(row.message))!==row.digest) continue;
        const record=projectedRecord(row);
        if (!record.candidate&&record.status==='succeeded') return {title:record.title,style:record.styleName,seed:record.stages.at(-1)?.seed};
      }
    });
  }
  record(key:ArtSource,id:string,project=false):ArtRecord|undefined {
    return this.use(db=>{
      const row=db.prepare((project?effective:'SELECT r.payload FROM art_renders r')+
        ' WHERE r.session=? AND r.partition=? AND r.message=? AND r.digest=? AND r.id=?')
        .get(key.sessionId,key.partition,key.messageId,key.sourceDigest,id);
      return row && projectedRecord(row);
    });
  }
  begin(key:ArtSource,info:Pick<ArtRecord,'spans'|'sourceShot'|'sequence'|'direction'|'candidate'|'parentRecordId'|'warnings'|'canvas'|'aspectPreset'|'kind'|'title'|'styleId'|'styleName'|'workflow'|'atMs'|'revision'|'beatIds'|'prompts'|'clipKey'|'frameRole'|'origin'|'sourceDigest'|'shotIndex'>,manual=false,scriptKey?:string) {
    return this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const once=info.kind==='body'&&!manual?key.sourceDigest:scriptKey??null;
      if (once) db.prepare(`UPDATE art_renders SET once_key=NULL
        WHERE session=? AND partition=? AND message=? AND once_key=? AND json_extract(payload,'$.status') IN ('failed','cancelled')`)
        .run(key.sessionId,key.partition,key.messageId,once);
      const last=db.prepare('SELECT MAX(created) AS last FROM art_renders WHERE session=? AND partition=?').get(key.sessionId,key.partition);
      const record:ArtRecord={...info,id:randomUUID(),messageId:key.messageId,round:key.round,created:Math.max(Date.now(),Number(last?.last)+1),
        stages:[],hasImage:false,status:'queued'};
      const result=db.prepare('INSERT INTO art_renders VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL) ON CONFLICT(session,partition,message,once_key) DO NOTHING')
        .run(record.id,key.sessionId,key.partition,key.messageId,key.sourceDigest,once,
          record.created,this.owner,JSON.stringify(record));
      db.exec('COMMIT');
      return result.changes?record:null;
    });
  }
  save(record:ArtRecord,image?:ComfyImage,assetId?:string,handoff?:{scope:ArtScope;value:NonNullable<ArtSceneLock['lastHandoff']>}) {
    // Update only. Never resurrect a deleted session, even for a late callback.
    this.use(db=>{
      const updateHandoff=handoff&&sceneLockSchema.shape.lastHandoff.safeParse(handoff.value).success;
      if(updateHandoff)db.exec('BEGIN IMMEDIATE');
      const result=db.prepare('UPDATE art_renders SET payload=?,mime=?,image=? WHERE id=? AND owner=? AND image IS NULL')
        .run(JSON.stringify(record),image?.mime??null,assetId?Buffer.from('asset:'+assetId):image?.data??null,record.id,this.owner);
      if (!result.changes) throw new Error('art-record-expired');
      if(handoff&&updateHandoff){
        db.prepare("UPDATE art_modules SET payload=json_set(payload,'$.sceneLock.lastHandoff',json(?)) WHERE session=? AND partition=? AND json_type(payload,'$.sceneLock')='object'")
          .run(JSON.stringify(handoff.value),handoff.scope.sessionId,handoff.scope.partition);
        db.exec('COMMIT');
      }
    });
  }
  adoptBody(key:ArtSource,id:string,expectedVersion:number){
    this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const scope=[key.sessionId,key.partition,key.messageId,key.sourceDigest] as const;
      const where=`session=? AND partition=? AND message=? AND digest=? AND length(image)>0
        AND json_extract(payload,'$.kind')='body' AND json_extract(payload,'$.status')='succeeded'`;
      if(bodyVersion(db,key,key.messageId,key.sourceDigest)!==expectedVersion)throw new ArtBindingFailure('conflict');
      db.prepare(`UPDATE art_renders SET payload=json_remove(payload,'$.preferred','$.preferenceVersion')
        WHERE ${where} AND json_extract(payload,'$.preferred')=1`).run(...scope);
      const result=db.prepare(`UPDATE art_renders SET payload=json_set(json_remove(payload,'$.candidate'),'$.preferred',json('true'),'$.preferenceVersion',?)
        WHERE ${where} AND id=?`).run(expectedVersion+1,...scope,id);
      if(!result.changes)throw new ArtBindingFailure('stale');
      db.exec('COMMIT');
    });
  }
  /** Effective associations for a single saved act, including unedited defaults. */
  bindings(key:BindingScope){
    const {act,identity}=key,{messageId,sourceDigest,revision}=act;
    const bindings:ArtBinding[]=[];
    if(!existsSync(this.path))return {sourceDigest,revision,bindings,bindingVersion:0};
    return this.use(db=>{
      db.exec('BEGIN');
      const query=db.prepare(effective+' WHERE r.session=? AND r.partition=? AND r.message=? AND r.digest=? AND r.image IS NOT NULL ORDER BY r.created');
      for(const row of query.iterate(key.sessionId,key.partition,messageId,identity)){
        const record=projectedRecord(row);
        if(record.candidate||!eligible(record,act)||!record.beatIds?.length)continue;
        const atMs=record.atMs??act.content.beats.find(b=>b.id===record.beatIds![0])?.startMs;
        if(atMs===undefined)continue;
        bindings.push({...(record.sequence?{sequence:record.sequence}:{}),...(record.clipKey?{clipKey:record.clipKey}:{}),
          ...(record.spans?{spans:record.spans}:{}),...(record.preferredSpans?{preferredSpans:record.preferredSpans}:{}),
          recordId:record.id,revision,beatIds:record.beatIds,atMs,
          version:record.bindingVersion??0,preferred:!!record.preferred});
      }
      return {sourceDigest,revision,bindings,bindingVersion:feedVersion(db,key,messageId)};
    });
  }
  private readable(row:Row,key:BindingScope,record:ArtRecord){
    if(!['image/webp','image/png','image/jpeg'].includes(String(row.mime)))return false;
    if(!(row.marker instanceof Uint8Array)||Buffer.from(row.marker.subarray(0,6)).toString()!=='asset:')return true;
    const assetId=Buffer.from(row.marker.subarray(6)).toString();
    try{return this.checkAsset?this.checkAsset(assetId,key,record):!!this.readAsset?.(assetId).length;}
    catch{return false;}
  }
  /** A whole-act read must include older pages and must not upgrade a legacy library. */
  shotRecords(key:BindingScope):ShotArtRecord[]{
    const stat=lstatSync(this.path,{throwIfNoEntry:false});
    if(!stat)return [];
    if(!stat.isFile()||stat.isSymbolicLink())throw Error('art-store-unavailable');
    const db=new DatabaseSync(this.path,{readOnly:true});
    try{
      db.exec('BEGIN');
      const query=inspectArtSchema(db)>=3?effectiveQuery(true):
        'SELECT r.id,r.payload,r.mime,CASE WHEN length(r.image)=42 THEN r.image END AS marker FROM art_renders r';
      const rows=db.prepare(query+' WHERE r.session=? AND r.partition=? AND r.message=? AND r.digest=? AND length(r.image)>0 ORDER BY r.created')
        .all(key.sessionId,key.partition,key.act.messageId,key.identity);
      return rows.flatMap(row=>{
        const record:ShotArtRecord=projectedRecord(row);
        if(row.id!==record.id||!eligible(record,key.act)||!this.readable(row,key,record))return [];
        return [record];
      });
    }finally{db.close();}
  }
  /** Resolve only the requested scoped images, without loading their pixel data. */
  references(key:BindingScope,ids:readonly string[]):ArtRecord[]{
    if(!ids.length||!existsSync(this.path))return [];
    return this.use(db=>{
      const rows=db.prepare(effectiveQuery(true)+` WHERE r.session=? AND r.partition=? AND r.message=? AND r.digest=?
        AND length(r.image)>0 AND r.id IN (SELECT value FROM json_each(?))`)
        .all(key.sessionId,key.partition,key.act.messageId,key.identity,JSON.stringify(ids));
      return rows.flatMap(row=>{
        const record=projectedRecord(row);
        return row.id===record.id&&!record.candidate&&eligible(record,key.act)&&this.readable(row,key,record)?[record]:[];
      });
    });
  }
  bindShot(key:BindingScope,choice:ShotAssociation&{recordId:string}){
    return this.assignShot(key,choice,()=>choice.recordId);
  }
  /** Existing artwork keeps its receipt. A standalone still is a reference,
   * never an extra file or a change to the asset's fingerprint or ownership. */
  promoteAsset(key:BindingScope,asset:Asset,choice:ShotAssociation&{round?:number}){
    if(asset.sessionId&&(asset.sessionId!==key.sessionId||asset.partition!==key.partition)||
      !asset.mime.startsWith('image/')||!asset.size)throw new ArtBindingFailure('stale');
    if(asset.artId)return this.bindShot(key,{...choice,recordId:asset.artId});
    return this.assignShot(key,choice,db=>this.linkedReceipt(db,key,asset,choice));
  }
  /** A video-only asset needs an addressable receipt for the shot map and
   * session export. It does not become an ordinary illustration by itself. */
  frameRecord(key:BindingScope,asset:Asset,choice:ShotAssociation&{round?:number}){
    if(asset.artId)return asset.artId;
    return this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const id=this.linkedReceipt(db,key,asset,choice,true);
      db.exec('COMMIT');
      return id;
    });
  }
  private linkedReceipt(db:DatabaseSync,key:BindingScope,asset:Asset,choice:ShotAssociation&{round?:number},candidate=false){
    const {sessionId,partition,act,identity}=key;
    const existing=db.prepare(`SELECT id FROM art_renders WHERE session=? AND partition=? AND message=? AND digest=?
      AND json_extract(payload,'$.linkedAssetId')=? AND json_extract(payload,'$.revision')=?
      AND json_extract(payload,'$.sourceDigest')=?`).get(sessionId,partition,act.messageId,identity,asset.id,act.revision,act.sourceDigest);
    if(existing)return String(existing.id);
    const last=db.prepare('SELECT MAX(created) AS last FROM art_renders WHERE session=? AND partition=?').get(sessionId,partition);
    const record:ArtRecord={id:randomUUID(),linkedAssetId:asset.id,messageId:act.messageId,revision:act.revision,
      round:choice.round??0,created:Math.max(Date.now(),Number(last?.last)+1),kind:'script',origin:'beats',
      title:asset.name,styleName:'视频静帧',workflow:'video-still',stages:[],hasImage:true,status:'succeeded',
      ...(candidate?{candidate:true}:{}),sourceDigest:act.sourceDigest,beatIds:[...new Set(choice.spans.map(s=>s.beatId))],
      atMs:absoluteSpans(act.content.beats,choice.spans)[0]?.startMs};
    db.prepare('INSERT INTO art_renders VALUES (?,?,?,?,?,NULL,?,?,?,?,?)').run(record.id,sessionId,partition,
      act.messageId,identity,record.created,this.owner,JSON.stringify(record),asset.mime,Buffer.from('asset:'+asset.id));
    return record.id;
  }
  private assignShot(key:BindingScope,choice:ShotAssociation,find:(db:DatabaseSync)=>string){
    return this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      const recordId=find(db);
      const version=db.prepare('SELECT version FROM art_bindings WHERE record_id=?').get(recordId);
      return this.applyBinding(db,key,{recordId,sourceDigest:key.act.sourceDigest,revision:key.act.revision,
        expectedVersion:Number(version?.version??0),preferred:choice.preferred??false,reassign:true,
        beatIds:[...new Set(choice.spans.map(s=>s.beatId))]},choice.spans,choice.detach);
    });
  }
  /** The source, original receipt and optimistic version are checked under one write lock. */
  bind(key:BindingScope,body:unknown,spans?:BeatSpan[]){
    const parsed=bindingInput.safeParse(body);
    if(!parsed.success)throw new ArtBindingFailure('invalid');
    return this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      return this.applyBinding(db,key,parsed.data,spans);
    });
  }
  private applyBinding(db:DatabaseSync,key:BindingScope,update:ArtBindingUpdate,spans?:BeatSpan[],detach=false){
    const {act,identity,sessionId,partition}=key;
    const {recordId,sourceDigest,revision,expectedVersion}=update;
    if(!identity||revision!==act.revision||sourceDigest!==act.sourceDigest)throw new ArtBindingFailure('stale');
    const ids=new Set(update.beatIds);
    const beats=act.content.beats.filter(b=>ids.has(b.id)).sort(byPerformanceTime);
    if(!ids.size||ids.size!==update.beatIds.length||beats.length!==ids.size||
      spans&&(!spans.length||spans.some(s=>!Number.isSafeInteger(s.fromMs)||!Number.isSafeInteger(s.toMs)||
        s.fromMs<0||s.fromMs>=s.toMs||!beats.some(b=>s.beatId===b.id&&s.toMs<=b.durationMs))))throw new ArtBindingFailure('invalid');
    const scope=[sessionId,partition,act.messageId,identity,sourceDigest,revision] as const;
    const apply=(recordId:string,expectedVersion:number,checkFeed:boolean)=>{
      const row=db.prepare(`SELECT r.payload,r.mime,CASE WHEN length(r.image)=42 THEN r.image END AS marker,
        b.source_digest,b.revision,b.version,b.preferred,b.at_ms,b.beat_ids,b.session,b.partition,b.message,b.digest
        FROM art_renders r LEFT JOIN art_bindings b ON b.record_id=r.id
        WHERE r.id=? AND r.session=? AND r.partition=? AND r.message=? AND r.digest=? AND length(r.image)>0`)
        .get(recordId,sessionId,partition,act.messageId,identity);
      if(!row)throw new ArtBindingFailure('stale');
      const original:ArtRecord=JSON.parse(String(row.payload));
      if(original.id!==recordId||!eligible(original,act)||row.version!==null&&(row.source_digest!==sourceDigest||row.revision!==revision))
        throw new ArtBindingFailure('stale');
      if(row.version!==null&&(row.session!==sessionId||row.partition!==partition||row.message!==act.messageId||row.digest!==identity))
        throw new ArtBindingFailure('stale');
      if((row.version??0)!==expectedVersion)throw new ArtBindingFailure('conflict');
      // A file-backed receipt alone is not proof that its asset can still be read.
      if(!this.readable(row,key,original))throw new ArtBindingFailure('stale');
      const preferred=update.preferred??row.preferred===1;
      if(original.candidate&&row.version===null&&!update.reassign&&
        (!preferred||original.beatIds?.length!==ids.size||original.beatIds.some(id=>!ids.has(id))))
        throw new ArtBindingFailure('invalid');
      if(checkFeed&&update.expectedAdoptionVersion!==undefined&&
        feedVersion(db,key,act.messageId)!==update.expectedAdoptionVersion)throw new ArtBindingFailure('conflict');
      const beatIds=beats.map(b=>b.id);
      const active=row.version===null?original:association(row,original);
      const sameBeats=active.beatIds?.length===ids.size&&!active.beatIds.some(id=>!ids.has(id));
      const rawSequence=active.sequence;
      const keepSlot=rawSequence&&isArtSequenceSlot(rawSequence)&&original.origin==='beats'&&!original.clipKey&&
        original.atMs===rawSequence.startMs&&sameBeats&&withinSelection(rawSequence,original.beatIds!,act.content.beats);
      const sequence=rawSequence&&(update.adoptSequence||!update.reassign&&sameBeats)?rawSequence:undefined;
      if(sequence){
        if(!keepSlot)throw new ArtBindingFailure('invalid');
        if(original.candidate&&original.parentRecordId){
          const parent=db.prepare('SELECT payload FROM art_renders WHERE id=? AND session=? AND partition=? AND message=? AND digest=?')
            .get(original.parentRecordId??'',sessionId,partition,act.messageId,identity);
          if(!parent||!projectBinding(JSON.parse(String(parent.payload)) as ArtRecord,{
            recordId:original.parentRecordId!,revision,sequence,beatIds,atMs:sequence.startMs,version:0}))
            throw new ArtBindingFailure('stale');
        }
      }
      const prior=Number(row.at_ms??original.atMs);
      const same=!update.reassign&&sameBeats;
      const parts=sequence?undefined:spans??(same?active.spans??(row.version===null?original.sourceShot?.spans:undefined):undefined);
      const clipKey=!parts&&same&&!original.frameRole?active.clipKey:undefined;
      const atMs=sequence?.startMs??(parts&&absoluteSpans(beats,parts)[0]?.startMs)??
        (beats.some(b=>b.startMs<=prior&&prior<b.startMs+b.durationMs)?prior:beats[0]!.startMs);
      const binding:ArtBinding={...(sequence?{sequence}:{}),...(clipKey?{clipKey}:{}),...(parts?{spans:parts}:{}),
        ...(detach?{adopted:false}:original.candidate&&update.reassign&&!preferred?{adopted:true}:{}),
        recordId,revision,beatIds,atMs,version:expectedVersion+1,preferred};
      if(preferred){
        const selected=bindingSpans(act,binding);
        const priorRows=db.prepare(effective+` WHERE b.session=? AND b.partition=? AND b.message=? AND b.digest=?
          AND b.source_digest=? AND b.revision=? AND b.record_id<>? AND b.preferred=1`).all(...scope,recordId);
        const replace=db.prepare('UPDATE art_bindings SET beat_ids=?,preferred=?,version=version+1 WHERE record_id=?');
        for(const prior of priorRows){
          const receipt:ArtRecord=JSON.parse(String(prior.payload));
          const binding=association(prior,receipt);
          const preferred=binding.preferredSpans??bindingSpans(act,binding);
          if(!intersectSpans(preferred,selected).length)continue;
          const remaining=subtractSpans(preferred,selected);
          binding.preferredSpans=remaining.length?remaining:undefined;
          replace.run(encodeAssociation(binding,receipt),Number(!!remaining.length),receipt.id);
        }
      }
      db.prepare(`INSERT INTO art_bindings(record_id,session,partition,message,digest,source_digest,revision,beat_ids,at_ms,version,preferred)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET
        beat_ids=excluded.beat_ids,at_ms=excluded.at_ms,version=excluded.version,preferred=excluded.preferred`)
        .run(recordId,...scope,encodeAssociation(binding,original),atMs,binding.version,Number(preferred));
      return binding;
    };
    const binding=apply(recordId,expectedVersion,true);
    if(update.adoptSequence){
      const slot=binding.sequence;
      if(!slot||!update.preferred)throw new ArtBindingFailure('invalid');
      // Include records beyond the history page. Keep adopted revisions in the other
      // slots and never promote a pending candidate just because it is newer.
      const rows=db.prepare(effective+` WHERE r.session=? AND r.partition=? AND r.message=? AND r.digest=?
        AND length(r.image)>0 AND json_extract(r.payload,'$.sequence.sequenceId')=?
        ORDER BY coalesce(b.preferred,0) DESC,coalesce(b.version,0) DESC,r.created DESC,r.id`)
        .iterate(sessionId,partition,act.messageId,identity,slot.sequenceId);
      const group=new Map<number,ArtRecord>();
      for(const row of rows){
        const item=projectedRecord(row);
        if(item.candidate)continue;
        if(!eligible(item,act)||!isArtSequenceSlot(item.sequence)||item.sequence.slotCount!==slot.slotCount)
          throw new ArtBindingFailure('stale');
        if(item.sequence.slotIndex===slot.slotIndex&&item.id!==recordId)continue;
        if(!group.has(item.sequence.slotIndex))group.set(item.sequence.slotIndex,item);
      }
      let end=beats[0]!.startMs;
      for(let i=0;i<slot.slotCount;i++){
        const item=group.get(i);
        if(!item?.sequence||item.sequence.startMs!==end)
          throw new ArtBindingFailure('stale');
        if(i!==slot.slotIndex)apply(item.id,item.bindingVersion??0,false);
        end=item.sequence.endMs;
      }
      if(end!==Math.max(...beats.map(b=>b.startMs+b.durationMs)))throw new ArtBindingFailure('stale');
    }
    const bindingVersion=feedVersion(db,key,act.messageId);
    db.exec('COMMIT');
    return {binding,bindingVersion};
  }
  /** Project onto visible copies only. MediaAssets fingerprints retain the generation metadata. */
  projectAssets(assets:Asset[],requireReceipt=false){
    const candidates=assets.filter(a=>a.artId&&a.sessionId&&a.revision);
    if(!candidates.length)return assets;
    const unverified=(asset:Asset)=>requireReceipt?{...asset,bindingVersion:-1}:asset;
    if(!existsSync(this.path))return assets.map(a=>a.artId&&a.revision?unverified(a):a);
    return this.use(db=>{
      const rows=db.prepare(effective+' WHERE r.id IN (SELECT value FROM json_each(?)) AND length(r.image)>0')
        .all(JSON.stringify(candidates.map(a=>a.artId)));
      const byId=new Map(rows.map(row=>[String(row.id),row]));
      return assets.map(asset=>{
        if(!asset.artId||!asset.revision)return asset;
        const row=byId.get(asset.artId);
        if(!row)return {...asset,bindingVersion:-1};
        if(row.session!==asset.sessionId||row.partition!==asset.partition||row.digest!==asset.identity||
          row.message!==asset.messageId)return unverified(asset);
        const record=projectedRecord(row);
        if(record.id!==asset.artId||!record.hasImage||record.status!=='succeeded'||record.revision!==asset.revision||
          asset.sourceDigest&&record.sourceDigest&&asset.sourceDigest!==record.sourceDigest)return {...asset,bindingVersion:-1};
        return {...asset,sequence:record.sequence,created:record.created,clipKey:record.clipKey,frameRole:record.frameRole,origin:record.origin,
          originalClipKey:record.originalClipKey,originalSequence:record.originalSequence,originalFrameRole:record.originalFrameRole,
          shotIndex:record.shotIndex,spans:record.spans??record.sourceShot?.spans,preferredSpans:record.preferredSpans,
          bindingVersion:record.candidate?-1:record.bindingVersion,preferred:record.preferred,
          beatIds:record.beatIds,atMs:record.atMs,sourceDigest:record.sourceDigest??asset.sourceDigest};
      });
    });
  }
  state(key:ArtScope,current:Current,messageId?:number,before=Number.MAX_SAFE_INTEGER):ArtState {
    const preferences=this.settings(key);
    if (!existsSync(this.path)) return {...preferences,records:[]};
    return this.use(db=>{
      const records:ArtRecord[]=[];
      const versions=new Map<string,number>();
      db.exec('BEGIN');
      const bindingVersion=feedVersion(db,key,messageId,true);
      const feed={...preferences,records,...(bindingVersion?{bindingVersion}:{})};
      const query=db.prepare(effective+' WHERE r.session=? AND r.partition=? AND r.created<?'+
        (messageId?' AND r.message=?':'')+' ORDER BY r.created DESC');
      for (const row of query.iterate(key.sessionId,key.partition,before,...(messageId?[messageId]:[]))) {
        if (current(Number(row.message))!==row.digest) continue;
        if (records.length===40) return {...feed,nextBefore:records[39]!.created};
        const record=projectedRecord(row);
        if (row.owner!==this.owner && ['queued','planning','rendering'].includes(record.status)) {
          record.status='failed';
          record.error='酒馆已重启，请核对 ComfyUI 队列，任务不会自动重发。';
        }
        const slot=record.kind+':'+record.messageId;
        const version=versions.get(slot)??(record.kind==='script'?feedVersion(db,key,record.messageId):
          bodyVersion(db,key,record.messageId,String(row.digest)));
        versions.set(slot,version);
        if(version)record.adoptionVersion=version;
        records.push(record);
      }
      return feed;
    });
  }
  image(key:ArtScope,id:string,current:Current) {
    const image=this.imageBytes(key,id,current);
    return image&&imageUrl(image);
  }
  imageBytes(key:ArtScope,id:string,current:Current,succeededOnly=false) {
    if (!existsSync(this.path)) return;
    return this.use(db=>{
      const row=db.prepare(`SELECT message,digest,mime,image,json_extract(payload,'$.status') AS status,
        json_extract(payload,'$.linkedAssetId') AS linked FROM art_renders WHERE session=? AND partition=? AND id=? AND length(image)<=33554432`)
        .get(key.sessionId,key.partition,id);
      if (!row || (succeededOnly&&row.status!=='succeeded') || !(row.image instanceof Uint8Array) || current(Number(row.message))!==row.digest ||
          !['image/webp','image/jpeg','image/png'].includes(String(row.mime))) return;
      let data:Buffer=Buffer.from(row.image);
      if(data.length===42&&data.subarray(0,6).toString()==='asset:'){
        if(!this.readAsset)return;
        data=this.readAsset(data.subarray(6).toString(),{...key,recordId:id,messageId:Number(row.message),digest:String(row.digest),
          ...(row.linked?{linkedAssetId:String(row.linked)}:{})});
      }
      return {mime:row.mime as ComfyImage['mime'],data,messageId:Number(row.message)};
    });
  }
  savedPrompts(key:ArtScope,id:string){
    if(!existsSync(this.path))return;
    return this.use(db=>{
      const row=db.prepare('SELECT payload FROM art_renders WHERE session=? AND partition=? AND id=?')
        .get(key.sessionId,key.partition,id);
      const record=row&&projectedRecord(row);
      return record?.status==='succeeded'?record.prompts:undefined;
    });
  }
  artExists(key:ArtScope,id:string){
    return existsSync(this.path)&&this.use(db=>!!db.prepare('SELECT 1 FROM art_renders WHERE id=? AND session=? AND partition=?')
      .get(id,key.sessionId,key.partition));
  }
  deleteRecord(key:ArtScope,id:string,assets:()=>MediaAssets,tracked=false){
    if(!existsSync(this.path))return 'missing';
    return this.use(db=>{
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      const row=db.prepare(`SELECT owner,message,digest,json_extract(payload,'$.status') AS status,
        json_extract(payload,'$.kind') AS kind,json_extract(payload,'$.linkedAssetId') AS linked,
        (SELECT version FROM art_bindings WHERE record_id=art_renders.id) AS binding,
        CASE WHEN length(image)=42 THEN image END AS image FROM art_renders WHERE id=? AND session=? AND partition=?`)
        .get(id,key.sessionId,key.partition);
      if(!row)return 'missing';
      if(tracked||row.owner===this.owner&&['queued','planning','rendering'].includes(String(row.status)))return 'busy';
      const marker=row.image instanceof Uint8Array?Buffer.from(row.image):undefined;
      const assetId=marker?.subarray(0,6).toString()==='asset:'?marker.subarray(6).toString():undefined;
      db.prepare('UPDATE art_scene_memos SET art_id=NULL,updated=max(updated+1,?) WHERE session=? AND partition=? AND art_id=?')
        .run(Date.now(),key.sessionId,key.partition,id);
      const cleanup=row.linked?undefined:assets().deleteArtAsset(db,assetId,key.sessionId,key.partition,id);
      if(row.kind==='script'||row.binding!=null)db.prepare(`INSERT INTO art_version_counters VALUES(?,?,?,'script','',?)
        ON CONFLICT DO UPDATE SET version=min(${Number.MAX_SAFE_INTEGER},version+excluded.version)`)
        .run(key.sessionId,key.partition,Number(row.message),Math.min(Number.MAX_SAFE_INTEGER,Number(row.binding??0)+1));
      if(row.kind==='body')db.prepare(`INSERT INTO art_version_counters VALUES(?,?,?,'body',?,?)
        ON CONFLICT DO UPDATE SET version=min(${Number.MAX_SAFE_INTEGER},max(version,excluded.version))`)
        .run(key.sessionId,key.partition,Number(row.message),String(row.digest),Math.min(Number.MAX_SAFE_INTEGER,bodyVersion(db,key,Number(row.message),String(row.digest))+1));
      db.prepare(`UPDATE art_renders SET payload=json_remove(payload,'$.parentRecordId')
        WHERE session=? AND partition=? AND json_extract(payload,'$.parentRecordId')=?`).run(key.sessionId,key.partition,id);
      db.prepare('DELETE FROM art_renders WHERE id=?').run(id);
      db.exec('COMMIT');
      cleanup?.();
      return 'deleted';
    });
  }
  deleteSession(sessionId:string) {
    if (!existsSync(this.path)) return;
    this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      db.prepare('DELETE FROM art_version_counters WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM art_bindings WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM art_scene_memos WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM art_modules WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM art_preferences WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM art_renders WHERE session=?').run(sessionId);
      db.exec('COMMIT');
    });
  }
}

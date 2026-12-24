import { existsSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { parseGalInfaceScene } from '../../packages/core/public/gal.ts';
import { stripNonNarrativeBlocks } from '../../packages/core/public/regex.ts';
import { resolveSelection } from '../../packages/core/public/beat-selection.ts';
import { estimateSelectionBatches, reflowConflicts } from '../../packages/core/public/screenplay-selection.ts';
import { castIndex, parseProseLine, MAX_ACT_MS, byPerformanceTime, sameActContent, type ActContent, type ScreenplayAct, type ScriptBeat } from '../../packages/core/public/screenplay.ts';
import type { ActShotMap, ShotGroup } from '../../packages/core/public/shot-groups.ts';

export interface ScreenplaySource {
  sessionId: string;
  partition: 'nsf' | 'nsfw';
  messageId: number;
  sourceDigest: string;
  text: string;
  preserveCharacterThought?: boolean;
  cast?: readonly string[];
  aliases?: readonly {name:string;aliases:readonly string[]}[];
}

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const nonblank = (n:number) => z.string().max(n).refine(s => s.trim().length > 0);
const beat = z.object({
  id, kind: z.enum(['action','dialogue','narration','sound']),
  speaker: z.string().max(80), cue: z.string().max(300), text: nonblank(8000),
  startMs: z.number().int().min(0), durationMs: z.number().int().min(100),
}).strict().refine(b => b.startMs + b.durationMs <= MAX_ACT_MS);
const content = z.object({
  heading: nonblank(160),
  beats: z.array(beat).min(1).max(512).refine(bs => new Set(bs.map(b => b.id)).size === bs.length),
}).strict().refine(act => JSON.stringify(act).length <= 240_000);
const update = z.object({
  sourceDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/), revision:z.number().int().nonnegative().safe(), content,
}).strict();
const proposal = update.extend({
  instruction: z.string().trim().max(2000),
  beatId: id.optional(),
  beatIds: z.array(id).min(1).max(512).optional(),
  editMode: z.enum(['polish', 'reflow']).optional(),
});

/** Shared by the HTTP preflight (before reserving a provider) and direct
 * model callers. Invalid local targets must never fall through to full-act. */
export function proposalSelection(act: ActContent, input: Pick<z.infer<typeof proposal>,
  'instruction' | 'beatId' | 'beatIds' | 'editMode'>) {
  const { beatId, beatIds, editMode, instruction } = input;
  if (!act.beats.length || typeof instruction !== 'string' || instruction.length > 2000
    || ((beatId !== undefined || beatIds !== undefined) && !instruction.trim()))
    throw new Error('screenplay-input-invalid');
  if (beatIds === undefined) {
    if (editMode !== undefined) throw new Error('screenplay-input-invalid');
    if (beatId !== undefined && !act.beats.some(beat => beat.id === beatId))
      throw new Error('screenplay-target-missing');
    return;
  }
  if (beatId !== undefined || !Array.isArray(beatIds) || !beatIds.length
    || new Set(beatIds).size !== beatIds.length
    || (editMode !== undefined && editMode !== 'polish' && editMode !== 'reflow'))
    throw new Error('screenplay-input-invalid');
  const selection = resolveSelection(act.beats, beatIds);
  if (selection.beatIds.length !== beatIds.length) throw new Error('screenplay-target-missing');
  const mode = editMode ?? 'polish';
  if (mode === 'reflow') {
    if (!selection.contiguous) throw new Error('screenplay-reflow-discontiguous');
    if (reflowConflicts(act.beats, selection).length) throw new Error('screenplay-reflow-overlap');
  }
  if (estimateSelectionBatches(selection, mode) > 1) throw new Error('screenplay-selection-too-large');
  return { selection, mode };
}

export function readScriptUpdate(body: unknown) {
  const result = update.safeParse(body);
  if (!result.success) throw new Error('screenplay-input-invalid');
  return result.data;
}
export function readScriptProposal(body: unknown) {
  const result = proposal.safeParse(body);
  if (!result.success) throw new Error('screenplay-input-invalid');
  proposalSelection(result.data.content, result.data);
  return result.data;
}
export function validateAct(value: unknown): ActContent {
  const result = content.safeParse(value);
  if (!result.success) throw new Error('screenplay-output-invalid');
  return result.data;
}

export function visibleProse(source:Pick<ScreenplaySource,'text'|'preserveCharacterThought'>) {
  return stripNonNarrativeBlocks(source.text, { preserveCharacterThought: source.preserveCharacterThought })
    .replace(/<!--[\s\S]*?(?:-->|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)/gu, '\n')
    .replace(/<(script|style|analysis|thinking|era_data|update_?variables?|statuspanel|statusblock|details|summary|panel|options?|choices?|metadata|state|variables|system|report|info|data)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '\n');
}

// A local rehearsal draft preserves prose as directions. Only explicit names
// are assigned to dialogue. It never guesses a voice from a nearby noun.
export function draftAct(source: Pick<ScreenplaySource,'text'|'preserveCharacterThought'|'cast'|'aliases'>): ActContent {
  const visible=visibleProse(source);
  let heading = '场景待定', nextMs = 0;
  const owners = castIndex(source.cast ?? [],source.aliases ?? []);
  const beats: ScriptBeat[] = [];
  const add = (kind: ScriptBeat['kind'], raw: string, speaker='', cue='') => {
    const line = raw.trim();
    if (!line) return;
    let rest = line;
    while (rest) {
      const end = rest.length > 8000 && /[\uD800-\uDBFF]/u.test(rest[7999]!) ? 7999 : 8000;
      const text = rest.slice(0,end).trim();
      rest = rest.slice(end).trimStart();
      if (!text) continue;
      const spoken = kind === 'dialogue' || kind === 'narration';
      const durationMs = Math.max(1000, Math.round(Array.from(text).length * (spoken ? 2.4 : 1.4)) * 100);
      beats.push({ id:'b'+(beats.length+1), kind, speaker, cue, text, startMs:nextMs, durationMs });
      nextMs += durationMs;
    }
  };
  const prose = (raw:string) => {
    const lines = raw.replace(/<br\s*\/?>|<\/(?:div|p)>/giu, '\n')
      .replace(/<\/?[a-zA-Z][^>]*>/gu,'').replace(/\*\*|__/gu,'').split(/\r?\n/u);
    for (const part of lines) {
      const line = part.trim();
      if (!line) continue;
      if (!beats.length && /^(?:内景|外景|内外景|INT\.|EXT\.)[. \t·．—-]/iu.test(line) && line.length <= 160 && heading === '场景待定') {
        heading = line; continue;
      }
      for(const part of parseProseLine(line,owners))add(part.kind,part.text,part.speaker,part.cue);
    }
  };
  let offset = 0;
  for (const m of visible.matchAll(/<gal_inface>[\s\S]*?<\/gal_inface>/giu)) {
    prose(visible.slice(offset,m.index));
    const scene = parseGalInfaceScene(m[0]);
    if (scene.warnings.length) throw new Error('screenplay-draft-unsupported');
    for (const item of scene.instructions) {
      if (item.kind === 'line') add(item.role === 'narration' ? 'narration' : 'dialogue', item.text,
        item.role === 'user' ? '玩家' : item.role === 'char' ? item.speaker : '');
      if (item.kind === 'action') add('action',item.char+' · '+item.anim);
      if (item.kind === 'leave') add('action',item.char+' 离场');
      if (item.kind === 'bgm') add('sound',item.name);
      if (item.kind === 'bg') {
        if (heading === '场景待定' && item.name.length <= 160) heading = item.name;
        else add('action',item.name);
      }
    }
    offset = m.index! + m[0].length;
  }
  prose(visible.slice(offset));
  if(!beats.length && /^(?:\s*(?:“\s*”|「\s*」|『\s*』|"\s*"))+\s*$/u.test(visible))
    add('action',visible);
  const result = content.safeParse({heading,beats});
  if (!result.success) throw new Error('screenplay-draft-unsupported');
  return result.data;
}

type SourceKey = Pick<ScreenplaySource,'sessionId'|'partition'|'messageId'|'sourceDigest'>;

export const SCREENPLAY_DB_FILE = 'screenplays.sqlite';
export const SCREENPLAY_APPLICATION_ID = 0x4a475350;
const schema = 'CREATE TABLE script_acts(session TEXT,partition TEXT,message INTEGER,digest TEXT,' +
  'revision INTEGER NOT NULL,content TEXT NOT NULL,PRIMARY KEY(session,partition,message,digest)) STRICT';
const mediaSchema = 'CREATE TABLE script_materials(session TEXT,partition TEXT,message INTEGER,digest TEXT,' +
  'id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session,partition,message,digest,id)) STRICT';
const groupsSchema = 'CREATE TABLE script_shot_groups(session TEXT,partition TEXT,message INTEGER,digest TEXT,' +
  'group_id TEXT NOT NULL,group_revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session,partition,message,digest,group_id)) STRICT';
const mapSchema = 'CREATE TABLE script_shot_map(session TEXT,partition TEXT,message INTEGER,digest TEXT,' +
  'map_revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session,partition,message,digest)) STRICT';
export function inspectScreenplaySchema(db:DatabaseSync,alias='main') {
  if (!/^(?:main|shared\d+|dest\d+)$/u.test(alias)) throw new Error('screenplay-store-unavailable');
  const objects = db.prepare("SELECT sql FROM "+alias+".sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
  const version = db.prepare('PRAGMA '+alias+'.user_version').get()?.user_version;
  const expected = version===1 ? [schema] : version===2 ? [schema,mediaSchema] : [schema,mediaSchema,groupsSchema,mapSchema];
  if (db.prepare('PRAGMA '+alias+'.application_id').get()?.application_id !== SCREENPLAY_APPLICATION_ID
    || (version!==1 && version!==2 && version!==3)
    || objects.length!==expected.length || expected.some((sql,i)=>sql!==objects[i]?.sql))
    throw new Error('screenplay-store-unavailable');
  return version;
}

// Caller holds BEGIN IMMEDIATE, including the attached session-pack target.
export function upgradeScreenplaySchema(db:DatabaseSync,alias='main') {
  const version=inspectScreenplaySchema(db,alias);
  if (version===3) return;
  const create=(sql:string)=>db.exec(sql.replace('CREATE TABLE ','CREATE TABLE '+alias+'.'));
  if (version===1) {
    create(mediaSchema);
    db.exec('PRAGMA '+alias+'.user_version=2');
  }
  create(groupsSchema);
  create(mapSchema);
  db.exec('PRAGMA '+alias+'.user_version=3');
  inspectScreenplaySchema(db,alias);
}

export interface ShotTransaction {
  readonly materials:string[];
  putMaterial(key:string,payload:string):void;
  readonly groups:ShotGroup[];
  readonly map:ActShotMap|undefined;
  saveGroups(groups:ShotGroup[]):void;
  saveMap(map:ActShotMap):void;
}

const actWhere='session=? AND partition=? AND message=? AND digest=?';
function unavailable():never { throw new Error('screenplay-store-unavailable'); }

// Open lazily so an unavailable rehearsal DB cannot affect chat startup or writes.
// SQLite statements are never held across a model call.
export class ScreenplayStore {
  private readonly path: string;
  constructor(path: string) { this.path = path; }
  initialize(){this.open().close();}
  private open(readOnly=false) {
    const stat = lstatSync(this.path,{throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('screenplay-store-unavailable');
    const db = new DatabaseSync(this.path,{readOnly});
    try {
      if (readOnly) { inspectScreenplaySchema(db); return db; }
      db.exec('PRAGMA busy_timeout=0; PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
      if (!db.prepare('PRAGMA user_version').get()?.user_version && !db.prepare('PRAGMA application_id').get()?.application_id
        && !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
        db.exec(schema+'; PRAGMA application_id='+SCREENPLAY_APPLICATION_ID+'; PRAGMA user_version=1');
      }
      upgradeScreenplaySchema(db);
      db.exec('COMMIT');
      return db;
    } catch (error) { db.close(); throw error; }
  }
  // Only look up the task IDs already admitted by the relevant task service.
  // An optional panel read must not create/migrate a DB or return selections.
  taskLinks(sessionId:string,partition:SourceKey['partition'],tasks:readonly {id:string;kind:string}[],
    currentDigest:(messageId:number)=>string|undefined) {
    const links=new Map<string,{id:string;messageId:number}>();
    if (!tasks.length || !existsSync(this.path)) return links;
    const kinds=new Map(tasks.map(t=>[t.id,t.kind]));
    const db=this.open(true);
    try {
      if (db.prepare('PRAGMA user_version').get()?.user_version===1) return links;
      const rows=db.prepare(`SELECT id,message,digest,json_extract(payload,'$.kind') AS kind
        FROM script_materials WHERE session=? AND partition=? AND id IN (SELECT value FROM json_each(?))
          AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.id')=id ELSE 0 END`)
        .all(sessionId,partition,JSON.stringify([...kinds.keys()]));
      const digests=new Map<number,string|undefined>(),ambiguous=new Set<string>();
      for(const row of rows){
        const id=String(row.id),messageId=Number(row.message);
        if(!Number.isSafeInteger(messageId)||messageId<=0||kinds.get(id)!==row.kind||ambiguous.has(id))continue;
        if(!digests.has(messageId))digests.set(messageId,currentDigest(messageId));
        if(!digests.get(messageId)||digests.get(messageId)!==row.digest)continue;
        if(links.has(id)){links.delete(id);ambiguous.add(id);}
        else links.set(id,{id,messageId});
      }
      return links;
    } finally { db.close(); }
  }
  saved(src:SourceKey): ScreenplayAct | null {
    if (!existsSync(this.path)) return null;
    const db = this.open(true);
    try {
      const row = db.prepare('SELECT revision,content FROM script_acts WHERE session=? AND partition=? AND message=? AND digest=?')
        .get(src.sessionId,src.partition,src.messageId,src.sourceDigest);
      return row ? { messageId:src.messageId, sourceDigest:src.sourceDigest, revision:Number(row.revision),
        content:validateAct(JSON.parse(String(row.content))) } : null;
    } finally { db.close(); }
  }
  load(src:ScreenplaySource): ScreenplayAct {
    return this.saved(src) ?? { messageId:src.messageId, sourceDigest:src.sourceDigest, revision:0, content:draftAct(src) };
  }
  assertCurrent(src:SourceKey, request:Pick<ScreenplayAct,'sourceDigest'|'revision'>) {
    if (src.sourceDigest !== request.sourceDigest || (this.saved(src)?.revision ?? 0) !== request.revision)
      throw new Error('screenplay-stale');
  }
  save(src:SourceKey, body: unknown): ScreenplayAct {
    const {sourceDigest,revision,content} = readScriptUpdate(body);
    if (sourceDigest !== src.sourceDigest) throw new Error('screenplay-stale');
    content.beats.sort(byPerformanceTime);
    const db = this.open();
    try {
      const keys = [src.sessionId,src.partition,src.messageId,sourceDigest];
      if(revision>0){
        const prior=db.prepare('SELECT content FROM script_acts WHERE session=? AND partition=? AND message=? AND digest=? AND revision=?')
          .get(...keys,revision);
        if(!prior)throw new Error('screenplay-stale');
        if(sameActContent(validateAct(JSON.parse(String(prior.content))),content))
          return {messageId:src.messageId,sourceDigest,revision,content};
      }
      const result = revision === 0
        ? db.prepare('INSERT OR IGNORE INTO script_acts VALUES (?,?,?,?,1,?)').run(...keys, JSON.stringify(content))
        : db.prepare('UPDATE script_acts SET content=?, revision=revision+1 WHERE session=? AND partition=? AND message=? AND digest=? AND revision=?')
          .run(JSON.stringify(content),...keys,revision);
      if (result.changes !== 1) throw new Error('screenplay-stale');
      return {messageId:src.messageId,sourceDigest,revision:revision+1,content};
    } finally { db.close(); }
  }
  // Hold the revision guard only around synchronous local work. Association
  // edits need the same guard as takes without loading every script material.
  private usingAct<T>(src:SourceKey,revision:number|undefined,fn:(db:DatabaseSync,keys:(number|string)[])=>T):T {
    const write = revision!==undefined;
    const db = this.open(!write);
    try {
      const keys = [src.sessionId,src.partition,src.messageId,src.sourceDigest];
      db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
      if (write) {
        const row = db.prepare('SELECT revision FROM script_acts WHERE '+actWhere).get(...keys);
        if (Number(row?.revision ?? 0)!==revision) throw new Error('screenplay-stale');
      }
      const result=fn(db,keys);
      db.exec('COMMIT');
      return result;
    } finally { db.close(); }
  }
  withRevision<T>(src:SourceKey,revision:number,fn:()=>T):T {
    return this.usingAct(src,revision,()=>fn());
  }
  // Lazy getters keep material-only operations cheap. The callback sees its
  // own writes, all scoped by the act identity, without editing script_acts.
  shotWorkspace<T>(src:SourceKey,revision:number|undefined,fn:(tx:ShotTransaction)=>T):T {
    const write = revision!==undefined;
    if (!write && !existsSync(this.path)) return fn({materials:[],groups:[],map:undefined,
      putMaterial:unavailable,saveGroups:unavailable,saveMap:unavailable});
    return this.usingAct(src,revision,(db,keys)=>{
      const version=write?3:Number(db.prepare('PRAGMA user_version').get()?.user_version);
      return fn({
        get materials(){
          if (version<2) return [];
          return db.prepare('SELECT payload FROM script_materials WHERE '+actWhere+' ORDER BY rowid DESC')
            .all(...keys).map(row=>String(row.payload));
        },
        putMaterial(key,payload){
          if (!write) unavailable();
          db.prepare('INSERT INTO script_materials VALUES (?,?,?,?,?,?) ON CONFLICT DO UPDATE SET payload=excluded.payload')
            .run(...keys,key,payload);
        },
        get groups(){
          if (version<3) return [];
          return db.prepare('SELECT payload FROM script_shot_groups WHERE '+actWhere+" ORDER BY json_extract(payload,'$.order')")
            .all(...keys).map(row=>JSON.parse(String(row.payload)) as ShotGroup);
        },
        get map(){
          if (version<3) return;
          const row=db.prepare('SELECT payload FROM script_shot_map WHERE '+actWhere).get(...keys);
          return row?JSON.parse(String(row.payload)) as ActShotMap:undefined;
        },
        saveGroups(groups){
          if (!write) unavailable();
          db.prepare('DELETE FROM script_shot_groups WHERE '+actWhere).run(...keys);
          const put=db.prepare('INSERT INTO script_shot_groups VALUES (?,?,?,?,?,?,?)');
          for (const group of groups) put.run(...keys,group.groupId,group.revision,JSON.stringify(group));
        },
        saveMap(map){
          if (!write) unavailable();
          db.prepare('INSERT INTO script_shot_map VALUES (?,?,?,?,?,?) ON CONFLICT DO UPDATE SET '+
            'map_revision=excluded.map_revision,payload=excluded.payload').run(...keys,map.mapRevision,JSON.stringify(map));
        }
      });
    });
  }
  materials<T>(src:SourceKey,revision:number|undefined,
    fn:(rows:string[],put:ShotTransaction['putMaterial'],tx:ShotTransaction)=>T):T {
    return this.shotWorkspace(src,revision,tx=>fn(tx.materials,tx.putMaterial,tx));
  }
  deleteSession(sessionId:string) {
    if (!existsSync(this.path)) return;
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare('DELETE FROM script_shot_map WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM script_shot_groups WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM script_materials WHERE session=?').run(sessionId);
      db.prepare('DELETE FROM script_acts WHERE session=?').run(sessionId);
      db.exec('COMMIT');
    } finally { db.close(); }
  }
}

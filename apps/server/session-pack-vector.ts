import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PgVectorStore, TransformersEmbeddingProvider, invalidateTransferredVectors } from '../../packages/memory/public/portable-vectors.ts';
import { getPgVectorStore } from '../../packages/memory/public/db.ts';
import { portableLorePlan } from '../../packages/session/public/portable-vectors.ts';
import { sessionKey } from './session-pack-archive.ts';

type Plan = ReturnType<typeof portableLorePlan>;
const disabled = () => /^(false|0|off)$/i.test(process.env.JG_PG_ENABLED ?? '');
const ownerKey = 'portable-pg-owner';
const localCount = (db: DatabaseSync) =>
  Number(db.prepare('SELECT count(*) AS n FROM vec_memory WHERE active=1').get()?.n ?? 0);

// Fixed-size binding followed by big-endian float32 vectors. There are no
// executable instructions, foreign namespace identifiers or text fields in
// this object. Every id, window and alias comes from local SQLite on restore.
function binding(sessionId: string, plan: Plan, bytes: Buffer): Buffer {
  const hash = createHash('sha256').update(JSON.stringify([
    'session-pg-v1', sessionId, plan.sourceDigest, plan.vectorModel, plan.dimensions, plan.windows.length,
  ]));
  for (const row of plan.windows) hash.update(JSON.stringify([row.id, row.seq, row.text]));
  return hash.update(bytes).digest();
}

function validVectors(data: Buffer, dimensions: number): boolean {
  const stride = dimensions * 4;
  if (!data.length || data.length % stride) return false;
  for (let start = 0; start < data.length; start += stride) {
    let norm = 0;
    for (let i = start; i < start + stride; i += 4) norm += data.readFloatBE(i) ** 2;
    if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) return false;
  }
  return true;
}

async function sessionDb(dir: string, id: string, readOnly: boolean): Promise<DatabaseSync> {
  const file = join(dir, sessionKey.parse(id) + '.db');
  const stat = await lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile() || (!readOnly && stat.nlink !== 1)) throw new Error('会话库路径无效');
  return new DatabaseSync(file, { readOnly });
}

export async function exportVectors(dataDir: string, stage: string, sessionId: string, warnings: string[]): Promise<Record<string, number>> {
  const counts = { sqliteVectors: 0, pgChunks: 0, pgAliases: 0 };
  const pg = new PgVectorStore();
  try {
    const db = await sessionDb(dataDir, sessionId, true);
    let plan: Plan;
    let owner: string | null;
    try {
      db.exec('BEGIN');
      counts.sqliteVectors = localCount(db);
      if (disabled()) {
        warnings.push('PG 已关闭，仅携带 SQLite 向量。目标设备可从世界书重建索引。');
        return counts;
      }
      plan = portableLorePlan(db);
      const value = db.prepare('SELECT value FROM session_control WHERE session_key=? AND control_key=?').get(sessionId, ownerKey)?.value;
      owner = value === undefined ? null : String(value);
    } finally { db.close(); }
    if (!plan.windows.length) return counts;
    await pg.init({ portable: 'read' });
    const bytes = await pg.readPortableChunks({
      namespace: sessionId, owner, windows: plan.windows, sourceDigest: plan.sourceDigest,
      dimensions: plan.dimensions, vectorModel: plan.vectorModel,
    });
    if (!bytes || !validVectors(bytes, plan.dimensions)) throw new Error('incompatible');
    const path = join(stage, 'vectors.bin');
    const aliases = await pg.aliasCount(sessionId);
    const out = await open(path, 'wx', 0o600);
    try {
      try {
        await out.writeFile(binding(sessionId, plan, bytes));
        await out.writeFile(bytes);
      } finally { await out.close(); }
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    counts.pgChunks = plan.windows.length;
    counts.pgAliases = aliases;
  } catch {
    warnings.push('PG 索引不可用、来源不符或缺少模型标识，未附加向量窗口。目标设备可从世界书重建。');
  } finally { await pg.close(); }
  return counts;
}

// Preserve the local PG identity across the existing deletion journal's
// session-files → pgvector-namespace steps, including offline retries.
function purgeMarker(root:string,sid:string,operation:string){
  return join(root,'.jg-pg-delete-'+createHash('sha256').update(JSON.stringify([sid,operation])).digest('hex'));
}
async function localOwner(dataDir:string,sid:string){
  let db:DatabaseSync|undefined;
  try{
    db=await sessionDb(dataDir,sid,true);
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_control'").get())return null;
    const value=db.prepare('SELECT value FROM session_control WHERE session_key=? AND control_key=?').get(sid,ownerKey)?.value;
    return value===undefined?null:String(value);
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw error;
  }finally{db?.close();}
}
async function readOwnerMarker(path:string){
  try{
    const st=await lstat(path);
    if(!st.isFile()||st.nlink!==1||st.size!==36)throw new Error('invalid-pg-deletion-owner');
    const owner=await readFile(path,'utf8');
    if(!/^[0-9a-f-]{36}$/.test(owner))throw new Error('invalid-pg-deletion-owner');
    return owner;
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw e;
  }
}
export async function rememberVectorOwner(dataDir:string,sid:string,operation:string){
  const owner=await localOwner(dataDir,sid);
  if(owner===null)return;
  const path=purgeMarker(dataDir,sid,operation);
  if(await readOwnerMarker(path)===owner)return;
  await writeFile(path,owner,{flag:'wx',mode:0o600,flush:true});
}
export async function purgeSessionVectors(dataDir:string,sessionId:string,operation?:string):Promise<void>{
  if(disabled())throw new Error('pgvector-namespace-not-purged');
  const marker=operation?purgeMarker(dataDir,sessionId,operation):null;
  const owner=marker?await readOwnerMarker(marker):await localOwner(dataDir,sessionId);
  const result=await (await getPgVectorStore()).purgeNamespace(sessionId,owner);
  if(result.status!=='purged')throw new Error('pgvector-namespace-not-purged');
  if(marker&&owner)await unlink(marker);
}

// Updates inherit only the current device's PG ownership. Validate SQLite
// before publication, then touch PG only after the new state is durable.
export async function stageVectorUpdate(dataDir:string,target:string,sid:string,warnings:string[]){
  const owner=await localOwner(dataDir,sid);
  const db=await sessionDb(target,sid,false);
  try{
    db.exec('BEGIN IMMEDIATE');
    if(owner)db.prepare('INSERT OR REPLACE INTO session_control(session_key,control_key,value,updated_at) VALUES(?,?,?,?)')
      .run(sid,ownerKey,owner,new Date().toISOString());
    validateSqlite(db,warnings);
    db.exec('COMMIT');
    return localCount(db);
  }finally{db.close();}
}

function validateSqlite(db:DatabaseSync,warnings:string[]){
  const invalidated=invalidateTransferredVectors(db,new TransformersEmbeddingProvider());
  if(invalidated){
    db.prepare("INSERT OR REPLACE INTO vec_index_build(build_id,source,status,created_at) VALUES('portable-vector-rebuild','portable','pending',?)").run(Date.now());
    warnings.push('已停用 '+invalidated+' 条模型、内容或格式不匹配的 SQLite 向量，打开会话后按需重建。');
  }
}

export async function importVectors(stage: string, dataDir: string, sessionId: string, warnings: string[],
  onReserved?: (rollback: () => Promise<void>) => void,update=false): Promise<Record<string, number>> {
  const counts = { sqliteVectors: 0, pgChunks: 0, pgAliases: 0 };
  const owner = update ? await localOwner(dataDir,sessionId) ?? undefined : randomUUID(); // Never trust a portable package to select a local PG owner.
  const db = await sessionDb(dataDir, sessionId, update);
  let plan: Plan;
  try {
    if(!update){
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT OR REPLACE INTO session_control(session_key,control_key,value,updated_at) VALUES(?,?,?,?)')
        .run(sessionId, ownerKey, owner!, new Date().toISOString());
      validateSqlite(db,warnings);
      db.exec('COMMIT');
    }
    counts.sqliteVectors = localCount(db);
    if (disabled()) {
      warnings.push('PG 已关闭，先使用 SQLite 检索。启用 PG 后按需重建世界书索引。');
      return counts;
    }
    try { plan = portableLorePlan(db); }
    catch {
      warnings.push('世界书向量计划过大或不兼容，先使用 SQLite 检索。');
      return counts;
    }
  } finally { db.close(); }
  if (!plan.windows.length) return counts;
  const pg = new PgVectorStore();
  try {
    const path = join(stage, 'vectors.bin');
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 ||
      stat.size !== 32 + plan.dimensions * 4 * plan.windows.length) throw new Error('size');
    const file = await readFile(path);
    const data = file.subarray(32);
    if (file.length !== stat.size || !file.subarray(0, 32).equals(binding(sessionId, plan, data))
      || !validVectors(data, plan.dimensions)) throw new Error('format');
    await pg.init({ portable: 'write' });
    if (!pg.isReady || pg.vectorDimensions !== plan.dimensions) throw new Error('unavailable');
    if (owner && !await pg.claimPortableNamespace(sessionId, plan.sourceDigest, owner)) {
      warnings.push('PG 已有其他来源的同名索引，保留原索引。本会话改用 SQLite 检索。');
      return counts;
    }
    if(update){
      const existing=await pg.readPortableChunks({
        namespace:sessionId,owner:owner??null,windows:plan.windows,sourceDigest:plan.sourceDigest,
        dimensions:plan.dimensions,vectorModel:plan.vectorModel,
      });
      if(existing?.equals(data)){
        counts.pgAliases=await pg.aliasCount(sessionId);
        counts.pgChunks=plan.windows.length;
        return counts;
      }
    }
    if(!update)onReserved?.(async () => {
      const rollback = new PgVectorStore();
      try {
        await rollback.init({ portable: 'write' });
        const result = await rollback.purgeNamespace(sessionId, owner);
        if (result.status !== 'purged') throw new Error('pgvector-import-rollback-failed');
      } finally { await rollback.close(); }
    });
    const result = await plan.restore(pg, sessionId, data, owner);
    if (result?.indexState !== 'ready' || result.chunks !== plan.windows.length) throw new Error('incomplete');
    counts.pgChunks = result.chunks;
    counts.pgAliases = result.aliases;
  } catch {
    warnings.push('PG 向量缺失、不兼容或未能恢复。先使用 SQLite 检索，打开会话后按需重建索引。');
  } finally { await pg.close(); }
  return counts;
}

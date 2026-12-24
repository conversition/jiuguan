import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const VOICE_AUTO_DB_FILE = 'voice/voice-auto.sqlite';
export const VOICE_AUTO_APPLICATION_ID = 1246189121;
export const VOICE_AUTO_SCHEMA_VERSION = 2;
type Partition = 'nsf' | 'nsfw';
export interface VoiceAutoBaseline { epoch: number; head: number; runIds: string[] }
export interface VoiceAutoSettings { sessionId: string; partition: Partition; enabled: boolean; voiceId: string | null; revision: number; cursor: number; generation: string; baseline: VoiceAutoBaseline | null }
/** Host must assign position from a durable, monotonically increasing committed-event ledger.
 * Round numbers, mutable message IDs and per-history-epoch positions are not sufficient. */
export interface CommittedVoiceEvent { position: number; messageId: number; accepted?: boolean }
export interface VoiceAutoHost {
  /** Synchronously audit every accepted turn under the Session admission fence.
   * Return true only if current epoch equals baseline.epoch and every non-baseline
   * accepted turn has a matching intent; cap page count and fail closed on errors. */
  auditComplete(sessionId: string, partition: Partition, baseline: VoiceAutoBaseline): boolean;
  /** Return a bounded page of proven, currently accepted assistant events in strictly increasing order. */
  read(sessionId: string, partition: Partition, after: number, limit: number): Promise<CommittedVoiceEvent[]>;
  /** Must recheck `isCurrent()` synchronously immediately before the durable job insert,
   * under the session deletion fence. Deduplicate by event position independent of
   * cast changes; otherwise a crash between job insert and cursor update duplicates work. */
  submit(input: { sessionId: string; partition: Partition; messageId: number; voiceId: string; position: number; isCurrent: () => boolean }): Promise<void>;
}
const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
function validScope(sessionId: string, partition: Partition) {
  if (typeof sessionId !== 'string' || !opaque.test(sessionId) || (partition !== 'nsf' && partition !== 'nsfw')) throw new Error('voice-auto-invalid');
}
const positionValid = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

export class VoiceAutoStore {
  readonly #db: DatabaseSync;
  readonly #inflight = new Set<string>();
  readonly #operations = new Set<Promise<void>>();
  #closed = false;
  #closePromise: Promise<void> | null = null;
  constructor(dataRoot: string) {
    if (!dataRoot) throw new Error('voice-auto-root-required');
    const root = join(dataRoot, 'voice'); mkdirSync(root, { recursive: true });
    this.#db = new DatabaseSync(join(dataRoot, VOICE_AUTO_DB_FILE));
    const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    const id = Number(this.#db.prepare('PRAGMA application_id').get()?.application_id ?? 0);
    if (![0,1,VOICE_AUTO_SCHEMA_VERSION].includes(version) || ![0,VOICE_AUTO_APPLICATION_ID].includes(id)) { this.#db.close(); throw new Error('voice-auto-schema-invalid'); }
    const existing=this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[];
    const expectedBase=['session_id','partition','enabled','voice_id','revision','cursor','generation'];
    const expected=version===2 ? [...expectedBase,'baseline_epoch','baseline_runs'] : expectedBase;
    if ((version===0 && existing.length!==0) || (version!==0 && (id!==VOICE_AUTO_APPLICATION_ID || existing.length!==1 || existing[0]?.name!=='voice_auto_settings'
      || JSON.stringify((this.#db.prepare('PRAGMA table_info(voice_auto_settings)').all() as {name:string}[]).map(c=>c.name))!==JSON.stringify(expected)))) {
      this.#db.close(); throw new Error('voice-auto-schema-invalid');
    }
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; BEGIN IMMEDIATE;');
    try {
      this.#db.exec(`PRAGMA application_id=${VOICE_AUTO_APPLICATION_ID};
        CREATE TABLE IF NOT EXISTS voice_auto_settings(session_id TEXT NOT NULL, partition TEXT NOT NULL,
          enabled INTEGER NOT NULL, voice_id TEXT, revision INTEGER NOT NULL, cursor INTEGER NOT NULL, generation TEXT NOT NULL,
          PRIMARY KEY(session_id, partition));`);
      if (version < 2) this.#db.exec('ALTER TABLE voice_auto_settings ADD COLUMN baseline_epoch INTEGER; ALTER TABLE voice_auto_settings ADD COLUMN baseline_runs TEXT;');
      this.#db.exec(`PRAGMA user_version=${VOICE_AUTO_SCHEMA_VERSION}; COMMIT;`);
    } catch (error) { this.#db.exec('ROLLBACK'); this.#db.close(); throw error; }
  }
  read(sessionId: string, partition: Partition): VoiceAutoSettings {
    if (this.#closed) throw new Error('voice-auto-closed');
    validScope(sessionId,partition);
    const r = this.#db.prepare('SELECT enabled,voice_id,revision,cursor,generation,baseline_epoch,baseline_runs FROM voice_auto_settings WHERE session_id=? AND partition=?').get(sessionId,partition) as {enabled:number;voice_id:string|null;revision:number;cursor:number;generation:string;baseline_epoch:number|null;baseline_runs:string|null}|undefined;
    let baseline: VoiceAutoBaseline | null = null;
    if (r?.baseline_epoch !== null && r?.baseline_epoch !== undefined && typeof r.baseline_runs === 'string') {
      try { const parsed=JSON.parse(r.baseline_runs); if (positionValid(r.baseline_epoch) && parsed && positionValid(parsed.head) && Array.isArray(parsed.runIds) && parsed.runIds.length<=10000 && parsed.runIds.every((id:unknown)=>typeof id==='string' && opaque.test(id))) baseline={epoch:r.baseline_epoch,head:parsed.head,runIds:parsed.runIds}; } catch { /* invalid baseline fails closed */ }
    }
    return r ? { sessionId,partition,enabled:r.enabled === 1,voiceId:r.voice_id,revision:r.revision,cursor:r.cursor,generation:r.generation,baseline }
      : { sessionId,partition,enabled:false,voiceId:null,revision:0,cursor:0,generation:'',baseline:null };
  }
  /** The baseline is the current durable accepted-event head, obtained within the host's
   * session admission fence. Enabling never automatically replays historical messages. */
  update(input: {sessionId:string;partition:Partition;expectedRevision:number;enabled:boolean;voiceId:string|null;baseline:VoiceAutoBaseline|null}): VoiceAutoSettings {
    if (this.#closed) throw new Error('voice-auto-closed');
    validScope(input.sessionId,input.partition);
    const baseline=input.baseline;
    const validBaseline=baseline !== null && typeof baseline==='object' && positionValid(baseline.epoch) && positionValid(baseline.head)
      && Array.isArray(baseline.runIds) && baseline.runIds.length<=10000 && baseline.runIds.every(id=>typeof id==='string' && opaque.test(id))
      && new Set(baseline.runIds).size===baseline.runIds.length;
    if (!positionValid(input.expectedRevision) || typeof input.enabled !== 'boolean' || (baseline !== null && !validBaseline)
      || (input.voiceId !== null && (typeof input.voiceId !== 'string' || !opaque.test(input.voiceId))) || (input.enabled && !input.voiceId)) throw new Error('voice-auto-invalid');
    const prev = this.read(input.sessionId,input.partition);
    if (input.enabled && !prev.enabled && !validBaseline) throw new Error('voice-auto-baseline-required');
    if (input.enabled && prev.enabled && !prev.baseline) throw new Error('voice-auto-baseline-required');
    if (prev.revision !== input.expectedRevision) throw new Error('voice-auto-conflict');
    const revision = prev.revision+1;
    if (!Number.isSafeInteger(revision)) throw new Error('voice-auto-invalid');
    const chosenBaseline=input.enabled && !prev.enabled ? baseline : prev.baseline;
    const cursor = input.enabled && !prev.enabled ? baseline!.head : prev.cursor;
    const baselineEpoch=chosenBaseline?.epoch ?? null, baselineRuns=chosenBaseline ? JSON.stringify({head:chosenBaseline.head,runIds:chosenBaseline.runIds}) : null;
    const generation=randomUUID();
    if (prev.revision === 0) {
      const r=this.#db.prepare('INSERT OR IGNORE INTO voice_auto_settings(session_id,partition,enabled,voice_id,revision,cursor,generation,baseline_epoch,baseline_runs) VALUES(?,?,?,?,?,?,?,?,?)').run(input.sessionId,input.partition,input.enabled?1:0,input.voiceId,revision,cursor,generation,baselineEpoch,baselineRuns);
      if (!r.changes) throw new Error('voice-auto-conflict');
    } else {
      const r=this.#db.prepare('UPDATE voice_auto_settings SET enabled=?,voice_id=?,revision=?,cursor=?,generation=?,baseline_epoch=?,baseline_runs=? WHERE session_id=? AND partition=? AND revision=?')
        .run(input.enabled?1:0,input.voiceId,revision,cursor,generation,baselineEpoch,baselineRuns,input.sessionId,input.partition,prev.revision);
      if (!r.changes) throw new Error('voice-auto-conflict');
    }
    return this.read(input.sessionId,input.partition);
  }
  /** A history edit changes the epoch, not the turns exempt from the journal
   * audit. Never bless missing intents or rewind a confirmed cursor. */
  refreshEpoch(sessionId:string,partition:Partition,baseline:VoiceAutoBaseline){
    const s=this.read(sessionId,partition);
    if(s.enabled&&s.baseline&&s.baseline.epoch!==baseline.epoch){
      if(!positionValid(baseline.epoch)||!positionValid(baseline.head)||baseline.head<s.cursor)throw new Error('voice-auto-reconciliation-required');
      this.#db.prepare('UPDATE voice_auto_settings SET baseline_epoch=?,generation=? WHERE session_id=? AND partition=? AND revision=? AND generation=?')
        .run(baseline.epoch,randomUUID(),sessionId,partition,s.revision,s.generation);
    }
  }
  reconcile(sessionId: string, partition: Partition, host: VoiceAutoHost, limit=32): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('voice-auto-closed'));
    const operation = this.#reconcile(sessionId, partition, host, limit);
    this.#operations.add(operation);
    void operation.then(() => this.#operations.delete(operation), () => this.#operations.delete(operation));
    return operation;
  }
  async #reconcile(sessionId: string, partition: Partition, host: VoiceAutoHost, limit=32): Promise<void> {
    validScope(sessionId,partition);
    if (!Number.isSafeInteger(limit) || limit<1 || limit>128 || this.#closed) throw new Error('voice-auto-invalid');
    const key=JSON.stringify([sessionId,partition]); if (this.#inflight.has(key)) return;
    this.#inflight.add(key);
    try {
      const snapshot=this.read(sessionId,partition); if (!snapshot.enabled || !snapshot.voiceId) return;
      if (!snapshot.baseline || typeof host.auditComplete !== 'function' || host.auditComplete(sessionId,partition,snapshot.baseline) !== true) throw new Error('voice-auto-reconciliation-required');
      const rows=await host.read(sessionId,partition,snapshot.cursor,limit);
      if (!Array.isArray(rows) || rows.length>limit) throw new Error('voice-auto-source-invalid');
      let last=snapshot.cursor;
      for (const row of rows) {
        if (!row || !positionValid(row.position) || row.position<=last || !Number.isSafeInteger(row.messageId) || row.messageId<1 || (row.accepted !== undefined && typeof row.accepted !== 'boolean')) throw new Error('voice-auto-source-invalid');
        last=row.position;
      }
      for (const row of rows) {
        const isCurrent=()=> { if (this.#closed) return false; const current=this.read(sessionId,partition); if (!(current.enabled && current.revision===snapshot.revision && current.generation===snapshot.generation && current.voiceId===snapshot.voiceId)) return false; if (!snapshot.baseline || host.auditComplete(sessionId,partition,snapshot.baseline) !== true) throw new Error('voice-auto-reconciliation-required'); return true; };
        if (!isCurrent()) return;
        if (row.accepted !== false) await host.submit({sessionId,partition,messageId:row.messageId,voiceId:snapshot.voiceId,position:row.position,isCurrent});
        if (!isCurrent()) return;
        const updated=this.#db.prepare('UPDATE voice_auto_settings SET cursor=? WHERE session_id=? AND partition=? AND revision=? AND generation=? AND enabled=1 AND cursor<?')
          .run(row.position,sessionId,partition,snapshot.revision,snapshot.generation,row.position);
        if (!updated.changes) return;
      }
    } finally { this.#inflight.delete(key); }
  }
  deleteSession(sessionId: string) {
    if (this.#closed || typeof sessionId !== 'string' || !opaque.test(sessionId)) throw new Error('voice-auto-invalid');
    // Removing the generation makes every in-flight isCurrent() fail before a
    // later re-enable can grant it new authority.
    this.#db.prepare('DELETE FROM voice_auto_settings WHERE session_id=?').run(sessionId);
  }
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed=true;
    if (!this.#operations.size) { this.#db.close(); return this.#closePromise = Promise.resolve(); }
    return this.#closePromise = Promise.allSettled([...this.#operations]).then(() => { this.#db.close(); });
  }
}

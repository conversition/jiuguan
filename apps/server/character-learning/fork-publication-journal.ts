import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** This journal is deliberately separate from ordinary multi-session publication.
 * The owning store must install it via a versioned migration, include it in
 * snapshot validation and fence conflicting session/asset mutations. */
export const FORK_PUBLICATION_JOURNAL_SQL = `
CREATE TABLE cl_fork_publication (
 publish_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, copy_asset_id TEXT NOT NULL, original_asset_id TEXT NOT NULL,
 payload TEXT NOT NULL, payload_digest TEXT NOT NULL,
 stage TEXT NOT NULL CHECK(stage IN ('prepared','asset-written','committed','conflict')),
 receipt_digest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX cl_fork_active_session ON cl_fork_publication(session_id) WHERE stage IN ('prepared','asset-written');
CREATE UNIQUE INDEX cl_fork_active_asset ON cl_fork_publication(copy_asset_id) WHERE stage IN ('prepared','asset-written');
CREATE INDEX cl_fork_active_original ON cl_fork_publication(original_asset_id) WHERE stage IN ('prepared','asset-written');
CREATE TRIGGER cl_fork_payload_immutable BEFORE UPDATE OF publish_id,session_id,copy_asset_id,original_asset_id,payload,payload_digest ON cl_fork_publication
 BEGIN SELECT RAISE(ABORT, 'fork-publication-immutable'); END;
`;

export type ForkIntent = {
  publishId:string; sessionId:string; copyAssetId:string; originalAssetId:string;
  originalFile:string; copyFile:string; originalRevision:string; copyBeforeRevision:string; copyAfterRevision:string;
  originalRaw:string; copyBeforeRaw:string; copyAfterRaw:string;
  candidateDigest:string; jobId:string; artifactId:string; snapshotDigest:string;
  planDigest:string; configDigest:string; historyEpoch:number;
};
export type ForkRecord = {intent:ForkIntent; stage:'prepared'|'asset-written'|'committed'|'conflict'; receiptDigest:string|null};
const hash=(s:string)=>`sha256:${createHash('sha256').update(s,'utf8').digest('hex')}`;
const token=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/u, digest=/^sha256:[a-f0-9]{64}$/u;

function verify(i:ForkIntent):void {
  if (!i || ![i.publishId,i.sessionId,i.copyAssetId,i.originalAssetId,i.jobId,i.artifactId].every(v=>typeof v==='string'&&token.test(v))
    || !i.publishId.startsWith('clp_') || i.copyAssetId===i.originalAssetId || i.copyFile===i.originalFile
    || ![i.originalRevision,i.copyBeforeRevision,i.copyAfterRevision,i.candidateDigest,i.snapshotDigest,i.planDigest,i.configDigest].every(v=>typeof v==='string'&&digest.test(v))
    || i.copyBeforeRevision===i.copyAfterRevision || !Number.isSafeInteger(i.historyEpoch) || i.historyEpoch<0
    || ![i.originalFile,i.copyFile].every(v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\\/\x00-\x1f]/u.test(v))
    || ![i.originalRaw,i.copyBeforeRaw,i.copyAfterRaw].every(v=>typeof v==='string'&&Buffer.byteLength(v,'utf8')<=16*1024*1024)
    || i.copyBeforeRaw===i.copyAfterRaw) throw new Error('fork-publication-intent-invalid');
}

export class ForkPublicationJournal {
  constructor(private readonly db:DatabaseSync) {}
  get(id:string):ForkRecord|null {
    if (!token.test(id)) throw new Error('fork-publication-id-invalid');
    const row=this.db.prepare('SELECT * FROM cl_fork_publication WHERE publish_id=?').get(id);
    if (!row) return null;
    const raw=String(row.payload); if (hash(raw)!==row.payload_digest) throw new Error('fork-publication-journal-corrupt');
    const intent=JSON.parse(raw) as ForkIntent; verify(intent);
    if (intent.publishId!==id || intent.sessionId!==row.session_id || intent.copyAssetId!==row.copy_asset_id || intent.originalAssetId!==row.original_asset_id)
      throw new Error('fork-publication-journal-corrupt');
    return {intent,stage:row.stage as ForkRecord['stage'],receiptDigest:row.receipt_digest===null?null:String(row.receipt_digest)};
  }
  prepare(intent:ForkIntent):ForkRecord {
    verify(intent); const raw=JSON.stringify(intent), previous=this.get(intent.publishId);
    if (previous) {if(JSON.stringify(previous.intent)!==raw) throw new Error('fork-publication-intent-conflict'); return previous;}
    const now=new Date().toISOString();
    const added=this.db.prepare(`INSERT INTO cl_fork_publication
      SELECT ?,?,?,?,?,?,'prepared',NULL,?,? WHERE NOT EXISTS (
        SELECT 1 FROM cl_fork_publication WHERE stage IN ('prepared','asset-written') AND
          (copy_asset_id IN (?,?) OR original_asset_id IN (?,?)))`)
      .run(intent.publishId,intent.sessionId,intent.copyAssetId,intent.originalAssetId,raw,hash(raw),now,now,
        intent.originalAssetId,intent.copyAssetId,intent.originalAssetId,intent.copyAssetId);
    if (added.changes!==1) throw new Error('fork-publication-asset-pending');
    return this.get(intent.publishId)!;
  }
  unfinished():ForkRecord[] {
    return this.db.prepare("SELECT publish_id FROM cl_fork_publication WHERE stage IN ('prepared','asset-written') ORDER BY created_at,publish_id LIMIT 512")
      .all().map(r=>this.get(String(r.publish_id))!);
  }
  hasPendingSession(id:string):boolean {return !!this.db.prepare("SELECT 1 FROM cl_fork_publication WHERE session_id=? AND stage IN ('prepared','asset-written')").get(id);}
  hasPendingAsset(id:string):boolean {return !!this.db.prepare("SELECT 1 FROM cl_fork_publication WHERE (copy_asset_id=? OR original_asset_id=?) AND stage IN ('prepared','asset-written')").get(id,id);}
  markAssetWritten(id:string):void {
    const changed=this.db.prepare("UPDATE cl_fork_publication SET stage='asset-written',updated_at=? WHERE publish_id=? AND stage='prepared'").run(new Date().toISOString(),id).changes;
    if(changed!==1 && this.get(id)?.stage!=='asset-written') throw new Error('fork-publication-transition-invalid');
  }
  commit(id:string,receiptDigest:string):void {
    if(!digest.test(receiptDigest)) throw new Error('fork-publication-receipt-invalid');
    const changed=this.db.prepare("UPDATE cl_fork_publication SET stage='committed',receipt_digest=?,updated_at=? WHERE publish_id=? AND stage IN ('prepared','asset-written')")
      .run(receiptDigest,new Date().toISOString(),id).changes;
    const row=this.get(id); if(changed!==1 && !(row?.stage==='committed'&&row.receiptDigest===receiptDigest))
      throw new Error('fork-publication-transition-invalid');
  }
}

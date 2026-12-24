import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {readVoiceManifest} from './library-manifest.ts';
import {mapLibraryManifestV8,manifestDigestV8,restoreRenderV8,renderSnapshotDigestV8, type LibraryManifestPayloadV1,type RenderSnapshotV8,type VoiceManifestV8} from './render-v8-snapshot.ts';
import type {LibrarySample} from './library-store.ts';
import {CANDIDATE_SOURCE_SCHEMA_SQL} from './candidate-commit.ts';
import {validateExpressionPlanV2} from './expression-plan-v2.ts';
import {freezeExpressionRenderV2} from './expression-render-v2.ts';

/** Proposed schema for a future, separately versioned migration. Never execute
 * on a production database until snapshot schema/restore and host locking are
 * upgraded. Existing v6/v7 migrations and v7 renders are not modified here. */
export const RENDER_V8_SCHEMA_SQL=`CREATE TABLE voice_render_v8_bindings (
  job_id TEXT PRIMARY KEY REFERENCES voice_jobs(id), manifest_id TEXT NOT NULL REFERENCES voice_library_manifests(id),
  library_digest TEXT NOT NULL, render_digest TEXT NOT NULL,
  plan_digest TEXT, snapshot_json TEXT, snapshot_digest TEXT,
  CHECK ((plan_digest IS NULL AND snapshot_json IS NULL AND snapshot_digest IS NULL) OR
    (plan_digest IS NOT NULL AND snapshot_json IS NOT NULL AND snapshot_digest IS NOT NULL))
)`;
/** Explicit upgrade only. Host must first install v7 snapshot validation and
 * hold the full data-root snapshot/write barrier. Never invoked on startup. */
export function migrateRenderV8(db:DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
    const appId=Number(db.prepare('PRAGMA application_id').get()?.application_id);
    if(appId!==1246189135 || (version!==6 && version!==7 && version!==8 && version!==9 && version!==10)) throw new Error('voice-render-store-schema-unsupported');
    if(version===6){db.exec(RENDER_V8_SCHEMA_SQL);db.exec(CANDIDATE_SOURCE_SCHEMA_SQL);db.exec('PRAGMA user_version=7');}
    else if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_render_v8_bindings'").get()
      ||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_library_sample_sources'").get()) throw new Error('voice-render-store-schema-unsupported');
    db.exec('COMMIT');
  } catch(error) {try{db.exec('ROLLBACK');}catch{}throw error;}
}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const isHex=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value);
const fail=(code:string):never=>{throw new Error(`voice-render-store-${code}`);};

/** Host owns source/cast admission, the real snapshot barrier, job creation,
 * and reference file/pin retention. Does not dispatch a model or alter v7. */
export class RenderV8Store {
  constructor(private readonly db:DatabaseSync) {}
  private manifest(id:string,expectedLibrary:string) {
    const samples:LibrarySample[]=[]; let afterOrdinal:number|undefined,payload:LibraryManifestPayloadV1|undefined;
    do {const page=readVoiceManifest(this.db,id,{limit:200,afterOrdinal});
      if(page.digest!==expectedLibrary)fail('manifest-mismatch');
      payload=page.payload as LibraryManifestPayloadV1;samples.push(...page.samples);afterOrdinal=page.nextOrdinal ?? undefined;
    } while(afterOrdinal!==undefined);
    if(!payload) return fail('manifest-mismatch');
    const value=mapLibraryManifestV8(payload,samples,expectedLibrary);
    return {value,renderDigest:manifestDigestV8(value)};
  }
  private verifyReferences(snapshot:RenderSnapshotV8,manifest:VoiceManifestV8) {
    for(const segment of snapshot.segments) {
      const sample=manifest.profiles.find(profile=>profile.voiceId===segment.voiceId)?.samples.find(item=>item.sampleId===segment.sampleId && item.revision===segment.sampleRevision);
      if(!sample||sample.status!=='ready'||sample.audioDigest!==segment.audioDigest||digest(sample.referenceText)!==segment.referenceTextDigest)fail('reference-mismatch');
    }
  }
  /** Reconstruct version 9 from its frozen plan and cast rather than trusting
   * an independently edited selection. Legacy v8 jobs never enter this path. */
  private verifyExpression(jobId:string,snapshot:RenderSnapshotV8,manifest:VoiceManifestV8) {
    const row=this.db.prepare('SELECT render_version,plan_json,cast_json,voice_id FROM voice_jobs WHERE id=?').get(jobId) as {render_version:number;plan_json:string;cast_json:string;voice_id:string}|undefined;
    if(!row||row.render_version!==9)return;
    try {
      const cast=JSON.parse(row.cast_json),value=JSON.parse(row.plan_json);
      if(!Array.isArray(cast.characters)||!Array.isArray(cast.bindings)||typeof value?.text!=='string')return fail('plan-mismatch');
      const plan=validateExpressionPlanV2(value,value.text,cast.characters);if(!plan)return fail('plan-mismatch');
      const rebuilt=freezeExpressionRenderV2({plan,serializedPlan:row.plan_json,expectedText:plan.text,manifest,
        characterIds:cast.characters.map((c:{id:string})=>c.id),bindings:cast.bindings,fallbackVoiceId:row.voice_id});
      if(JSON.stringify(rebuilt.snapshot)!==JSON.stringify(snapshot))return fail('binding-conflict');
    }catch{return fail('plan-mismatch');}
  }
  /** Must run in the same host-guarded submission transaction as the v8 job.
   * Does not start or commit a transaction on the caller's behalf. */
  bindManifest(input:{jobId:string;manifestId:string;libraryDigest:string;renderDigest:string}) {
    if(!validId(input.jobId)||!validId(input.manifestId)||!isHex(input.libraryDigest)||!isHex(input.renderDigest))fail('invalid');
    const job=this.db.prepare('SELECT render_version FROM voice_jobs WHERE id=?').get(input.jobId) as {render_version:number}|undefined;
    if(!job||![8,9].includes(job.render_version))fail('job-invalid');
    if(this.manifest(input.manifestId,input.libraryDigest).renderDigest!==input.renderDigest)fail('manifest-mismatch');
    const existing=this.db.prepare('SELECT manifest_id,library_digest,render_digest FROM voice_render_v8_bindings WHERE job_id=?').get(input.jobId) as {manifest_id:string;library_digest:string;render_digest:string}|undefined;
    if(existing) {
      if(existing.manifest_id!==input.manifestId||existing.library_digest!==input.libraryDigest||existing.render_digest!==input.renderDigest)fail('binding-conflict');
      return;
    }
    this.db.prepare('INSERT INTO voice_render_v8_bindings(job_id,manifest_id,library_digest,render_digest) VALUES(?,?,?,?)')
      .run(input.jobId,input.manifestId,input.libraryDigest,input.renderDigest);
  }
  /** Host must validate segment boundaries, text and cast against the immutable
   * plan before calling. Snapshot publication precedes all synthesis. */
  bindSnapshot(jobId:string,snapshot:RenderSnapshotV8) {
    const row=this.binding(jobId);
    const job=this.db.prepare('SELECT render_version,plan_json,plan_digest FROM voice_jobs WHERE id=?').get(jobId) as {render_version:number;plan_json:string|null;plan_digest:string|null}|undefined;
    if(!job||![8,9].includes(job.render_version)||!job.plan_json||!job.plan_digest||digest(job.plan_json)!==job.plan_digest||job.plan_digest!==snapshot.planDigest)return fail('plan-mismatch');
    if((job.render_version===9)!==(snapshot.policyVersion==='expression-v2-legacy-delivery-v1'))return fail('policy-mismatch');
    const manifest=this.manifest(row.manifest_id,row.library_digest);
    if(manifest.renderDigest!==row.render_digest)fail('manifest-mismatch');
    const serialized=JSON.stringify(snapshot),hash=renderSnapshotDigestV8(snapshot);
    restoreRenderV8(serialized,hash,row.library_digest,row.render_digest,job.plan_digest);
    this.verifyReferences(snapshot,manifest.value);
    this.verifyExpression(jobId,snapshot,manifest.value);
    if(row.snapshot_json!==null) {
      if(row.snapshot_json!==serialized||row.snapshot_digest!==hash||row.plan_digest!==job.plan_digest)fail('binding-conflict');
      return;
    }
    const result=this.db.prepare('UPDATE voice_render_v8_bindings SET plan_digest=?,snapshot_json=?,snapshot_digest=? WHERE job_id=? AND snapshot_json IS NULL')
      .run(job.plan_digest,serialized,hash,jobId);
    if(!result.changes)fail('binding-conflict');
  }
  loadSnapshot(jobId:string) {
    const row=this.binding(jobId);
    if(!row.snapshot_json||!row.snapshot_digest||!row.plan_digest)fail('snapshot-missing');
    const job=this.db.prepare('SELECT render_version,plan_json,plan_digest FROM voice_jobs WHERE id=?').get(jobId) as {render_version:number;plan_json:string|null;plan_digest:string|null}|undefined;
    if(!job||![8,9].includes(job.render_version)||!job.plan_json||job.plan_digest!==row.plan_digest||digest(job.plan_json)!==row.plan_digest)return fail('plan-mismatch');
    const manifest=this.manifest(row.manifest_id,row.library_digest);
    if(manifest.renderDigest!==row.render_digest)fail('manifest-mismatch');
    const snapshot=restoreRenderV8(row.snapshot_json!,row.snapshot_digest!,row.library_digest,row.render_digest,row.plan_digest!);
    if((job.render_version===9)!==(snapshot.policyVersion==='expression-v2-legacy-delivery-v1'))return fail('policy-mismatch');
    this.verifyReferences(snapshot,manifest.value);
    this.verifyExpression(jobId,snapshot,manifest.value);
    return {manifestId:row.manifest_id,serializedSnapshot:row.snapshot_json!,snapshotDigest:row.snapshot_digest!,snapshot};
  }
  loadManifest(jobId:string) {
    const row=this.binding(jobId), manifest=this.manifest(row.manifest_id,row.library_digest);
    if(manifest.renderDigest!==row.render_digest)fail('manifest-mismatch');
    return {manifestId:row.manifest_id,libraryDigest:row.library_digest,renderDigest:row.render_digest,manifest:manifest.value};
  }
  /** Used on an already copied SQLite file; verifies logical DB references.
   * WAV file existence, file digest and job/source admission remain host checks. */
  verifyIntegrity() {
    if(this.db.prepare(`SELECT 1 FROM voice_jobs j LEFT JOIN voice_render_v8_bindings b ON b.job_id=j.id
      WHERE j.render_version IN (8,9) AND b.job_id IS NULL LIMIT 1`).get())fail('binding-missing');
    const rows=this.db.prepare('SELECT job_id,manifest_id,library_digest,render_digest,plan_digest,snapshot_json,snapshot_digest FROM voice_render_v8_bindings ORDER BY job_id').iterate() as Iterable<{job_id:string;manifest_id:string;library_digest:string;render_digest:string;plan_digest:string|null;snapshot_json:string|null;snapshot_digest:string|null}>;
    for(const row of rows) {
      if(!validId(row.job_id)||!validId(row.manifest_id)||!isHex(row.library_digest)||!isHex(row.render_digest))fail('invalid');
      const job=this.db.prepare('SELECT render_version FROM voice_jobs WHERE id=?').get(row.job_id) as {render_version:number}|undefined;
      if(!job||![8,9].includes(job.render_version))return fail('job-invalid');
      if(this.manifest(row.manifest_id,row.library_digest).renderDigest!==row.render_digest)fail('manifest-mismatch');
      if(job.render_version===9){
        const details=this.db.prepare('SELECT plan_json,plan_digest,cast_json FROM voice_jobs WHERE id=?').get(row.job_id) as {plan_json:string|null;plan_digest:string|null;cast_json:string};
        if((details.plan_json===null)!==(details.plan_digest===null))fail('plan-mismatch');
        if(details.plan_json!==null){try{const value=JSON.parse(details.plan_json),cast=JSON.parse(details.cast_json);
          if(!details.plan_digest||digest(details.plan_json)!==details.plan_digest||typeof value?.text!=='string'||!Array.isArray(cast.characters)||!validateExpressionPlanV2(value,value.text,cast.characters))fail('plan-mismatch');
        }catch{return fail('plan-mismatch');}}
      }
      if(row.plan_digest===null && row.snapshot_json===null && row.snapshot_digest===null)continue;
      if(!row.plan_digest||!row.snapshot_json||!row.snapshot_digest)fail('invalid');
      this.loadSnapshot(row.job_id);
    }
  }
  private binding(jobId:string) {
    if(!validId(jobId))fail('invalid');
    const row=this.db.prepare('SELECT * FROM voice_render_v8_bindings WHERE job_id=?').get(jobId) as {manifest_id:string;library_digest:string;render_digest:string;plan_digest:string|null;snapshot_json:string|null;snapshot_digest:string|null}|undefined;
    if(!row) return fail('binding-missing');
    return row;
  }
}

export function verifyRenderV8Bindings(db:DatabaseSync) {new RenderV8Store(db).verifyIntegrity();}

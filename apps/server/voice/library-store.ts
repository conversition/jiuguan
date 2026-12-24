import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {VOICE_DELIVERIES,type VoiceDelivery} from './planner.ts';
import {archiveFeedback} from './reference-feedback.ts';
import {automaticAsmrLanguages} from './reference-selector.ts';

// Only static tags enter this predicate. s = sample, r = current revision.
export const automaticReferenceSql=`(s.voice_id NOT GLOB 'voice_asmr_*' OR lower(r.language) IN ('${automaticAsmrLanguages.join("','")}'))`;

// V10 freezes its entire candidate pool in JSON, independently of v8/v9 manifests.
// Legacy candidates have no sample row but their content-addressed WAV is pinned too.
export function referencePinsSql(db:DatabaseSync){
  const v10=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_render_v10_snapshots'").get();
  return `SELECT voice_id,sample_id,revision,audio_digest FROM voice_library_manifest_samples`+
    (v10?` UNION ALL SELECT c.value->>'voiceId',c.value->>'sampleId',c.value->>'revision',c.value->>'audioDigest'
      FROM voice_render_v10_snapshots v,json_each(v.snapshot_json,'$.groups') g,json_each(g.value,'$.candidates') c`:'');
}

/** Called inside the writer transaction, including after the last session pin disappears. */
export function pruneRetiredSamples(db:DatabaseSync,voiceId?:string){
  const ids=db.prepare(`SELECT s.id FROM voice_library_samples s
    WHERE ${voiceId?'s.voice_id=?':`NOT EXISTS(SELECT 1 FROM voice_packs p WHERE p.id=s.voice_id)
      AND NOT EXISTS(SELECT 1 FROM voice_library_drafts d WHERE d.id=s.voice_id)
      AND EXISTS(SELECT 1 FROM voice_preferences WHERE scope='deleted-feedback:'||s.voice_id)`}
    EXCEPT SELECT sample_id FROM (${referencePinsSql(db)})`).all(...(voiceId?[voiceId]:[]));
  if(!ids.length)return;
  const removed=JSON.stringify(ids.map(row=>row.id));
  for(const table of ['voice_library_sample_sources','voice_library_trial_sources','voice_library_sample_revisions','voice_library_samples']){
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
      db.prepare(`DELETE FROM ${table} WHERE ${table==='voice_library_samples'?'id':'sample_id'} IN (SELECT value FROM json_each(?))`).run(removed);
  }
}

/** This migration is deliberately opt-in: the host must first update snapshot
 * validation and coordinate existing voice DB connections and asset writers. */
export function migrateVoiceLibrary(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    const appId = Number(db.prepare('PRAGMA application_id').get()?.application_id);
    if (appId !== 1246189135 || (version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10)) throw new Error('voice-library-schema-unsupported');
    db.exec(`CREATE TABLE IF NOT EXISTS voice_asmr_candidates (
      voice_id TEXT NOT NULL, bucket TEXT NOT NULL, candidate_index INTEGER NOT NULL CHECK(candidate_index BETWEEN 0 AND 2),
      audio_digest TEXT NOT NULL, prompt_text TEXT NOT NULL, last_instruct TEXT NOT NULL, created_at INTEGER NOT NULL,
      sample_id TEXT NOT NULL REFERENCES voice_library_samples(id), PRIMARY KEY(voice_id,bucket,candidate_index)
    )`);
    if (version >= 6) { db.exec('COMMIT'); return; }
    db.exec(`
      CREATE TABLE voice_library_drafts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX voice_library_drafts_page ON voice_library_drafts(created_at DESC, id DESC);
      CREATE TABLE voice_library_samples (
        id TEXT PRIMARY KEY, voice_id TEXT NOT NULL,
        current_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE voice_library_sample_revisions (
        sample_id TEXT NOT NULL REFERENCES voice_library_samples(id), revision INTEGER NOT NULL,
        audio_digest TEXT NOT NULL, reference_text TEXT NOT NULL, language TEXT,
        emotion TEXT CHECK(emotion IS NULL OR emotion IN ('neutral','happy','sad','angry')),
        delivery TEXT CHECK(delivery IS NULL OR delivery IN ('normal','gentle','whisper')),
        status TEXT NOT NULL CHECK(status IN ('ready','needs-review','rejected','archived')),
        created_at INTEGER NOT NULL, PRIMARY KEY(sample_id, revision)
      );
      CREATE TABLE voice_library_defaults (
        voice_id TEXT PRIMARY KEY,
        sample_id TEXT NOT NULL REFERENCES voice_library_samples(id)
      );
      CREATE INDEX voice_library_samples_page ON voice_library_samples(voice_id, created_at DESC, id DESC);
      CREATE INDEX voice_library_profiles_page ON voice_packs(created_at DESC, id DESC);
      CREATE INDEX voice_library_profiles_name ON voice_packs(name COLLATE NOCASE, id);
      CREATE TABLE voice_library_manifests (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE voice_library_manifest_samples (
        manifest_id TEXT NOT NULL REFERENCES voice_library_manifests(id), ordinal INTEGER NOT NULL,
        voice_id TEXT NOT NULL, sample_id TEXT NOT NULL, revision INTEGER NOT NULL, audio_digest TEXT NOT NULL,
        sample_json TEXT NOT NULL, PRIMARY KEY(manifest_id, ordinal), UNIQUE(manifest_id, sample_id)
      );
      CREATE INDEX voice_library_manifest_audio_pin ON voice_library_manifest_samples(audio_digest);
      PRAGMA user_version=6;
    `);
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}

export type SampleEmotion = 'neutral' | 'happy' | 'sad' | 'angry';
export type SampleDelivery = 'normal' | 'gentle' | 'whisper';
export type SampleStatus = 'ready' | 'trial' | 'needs-review' | 'rejected' | 'archived';
export function sampleTrack(language:string|null){
  if(/^(ja|japanese)(-|$)/i.test(language??''))return 'ja-original' as const;
  if(/^(zh|cmn|chinese)(-|$)/i.test(language??''))return 'zh-refined' as const;
}
export interface AsmrCandidate {
  bucket:string; candidateIndex:number; audioDigest:string; promptText:string; lastInstruct:string;
}
export const asmrProfileId=/^voice_asmr_[a-f0-9]{32}$/;
export const asmrSampleId=/^sample_[a-f0-9]{32}$/;
export function validAsmrText(value:unknown,max=512):value is string{
  return typeof value==='string'&&value.length<=max&&!!value.trim()&&!/[<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.normalize('NFKC'));
}
export function validAsmrCandidate(c:AsmrCandidate){
  return typeof c.audioDigest==='string'&&digestPattern.test(c.audioDigest)&&[0,1,2].includes(c.candidateIndex)&&
    ['neutral','gentle','whisper','happy','sad'].includes(c.bucket)&&
    validAsmrText(c.promptText)&&validAsmrText(c.lastInstruct)&&
    ![c.promptText,c.lastInstruct].some(t=>/[\[\]]/u.test(t.normalize('NFKC')));
}
export interface SampleInput {
  track?:'ja-original'|'zh-refined';
  voiceId: string; audioDigest: string; referenceText: string; language: string | null;
  emotion: SampleEmotion | null; delivery: SampleDelivery | null; status: SampleStatus; isDefault: boolean;
}
export interface LibrarySample extends SampleInput { sampleId: string; revision: number; createdAt: number }
export interface LibraryProfile { id: string; name: string; referenceText: string; defaultDelivery: string; createdAt: number; rvcModelId: string | null; isDraft: boolean; canRender?:boolean }
type Page<T> = { items: T[]; nextCursor: string | null };
type Cursor = { kind: string; scope: string; createdAt: number; id: string };
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
export const importProfileId=(jobId:string)=>`voice_import_${createHash('sha256').update(jobId).digest('hex')}`;
const fail = () => { throw new Error('voice-library-invalid'); };
function valid(input: SampleInput) {
  if (!input || !idPattern.test(input.voiceId) || !digestPattern.test(input.audioDigest)
      || typeof input.referenceText !== 'string' || input.referenceText.length > 2000
      || !(input.language === null || typeof input.language === 'string' && /^[A-Za-z0-9-]{1,35}$/u.test(input.language))
      || !(input.emotion === null || ['neutral','happy','sad','angry'].includes(input.emotion))
      || !(input.delivery === null || ['normal','gentle','whisper'].includes(input.delivery))
      || !['ready','trial','needs-review','rejected','archived'].includes(input.status) || typeof input.isDefault !== 'boolean'
      || (input.isDefault && input.status !== 'ready' && input.status !== 'trial')) fail();
}
function pageSize(limit?: number) { if (limit === undefined) return 50; if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail(); return limit; }
function decode(value: string | undefined, kind: string, scope: string): Cursor | null {
  if (!value) return null;
  try {
    if (value.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(value)) fail();
    const cursor = JSON.parse(Buffer.from(value,'base64url').toString('utf8')) as Cursor;
    if (cursor.kind !== kind || cursor.scope !== scope || !Number.isSafeInteger(cursor.createdAt) || cursor.createdAt < 0 || !idPattern.test(cursor.id)) fail();
    return cursor;
  } catch { return fail(); }
}
function encode(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor)).toString('base64url'); }
function selectPage<T extends {id: string; createdAt: number}>(rows: T[], limit: number, kind: string, scope: string): Page<T> {
  const more = rows.length > limit, items = rows.slice(0,limit), last = items.at(-1);
  return {items,nextCursor:more && last ? encode({kind,scope,createdAt:last.createdAt,id:last.id}) : null};
}

/** Host owns authorization, reference-file digest verification and snapshot barrier.
 * No code here copies/creates/deletes audio or claims machine labels are verified. */
export class VoiceLibraryStore {
  constructor(private readonly db: DatabaseSync,
    private readonly commitDefault?:(voiceId:string,digest:string|null,commit:()=>void)=>void) {
    if (![6,7,8,9,10].includes(Number(db.prepare('PRAGMA user_version').get()?.user_version))) throw new Error('voice-library-schema-unsupported');
  }
  deleteProfile(voiceId:string,commitWithMode?:(commit:()=>void)=>void) {
    if(typeof voiceId!=='string'||!idPattern.test(voiceId))fail();
    const db=this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
      if(exists.get('voice_jobs')&&db.prepare(`SELECT 1 FROM voice_jobs WHERE status IN ('queued','running')
        OR (status IN ('waiting-source','waiting-resource','waiting-runtime') AND
          (voice_id=? OR json_extract(cast_json,'$.baseVoiceId')=? OR EXISTS(
            SELECT 1 FROM json_each(cast_json,'$.bindings') b WHERE b.value->>'voiceId'=?))) LIMIT 1`)
        .get(voiceId,voiceId,voiceId))throw Error('voice-library-busy');
      if(!db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?')
        .get(voiceId,voiceId))throw new Error('voice-library-profile-missing');
      const digests=db.prepare(`SELECT r.audio_digest FROM voice_library_sample_revisions r
        JOIN voice_library_samples s ON s.id=r.sample_id WHERE s.voice_id=?
        UNION SELECT audio_digest FROM voice_asmr_candidates WHERE voice_id=?`).all(voiceId,voiceId);
      const preferences=exists.get('voice_preferences')&&db.prepare("SELECT 1 FROM pragma_table_info('voice_preferences') WHERE name='value'").get();
      if(preferences)archiveFeedback(db,voiceId);
      // The rotation tickets and canonical identities are proof for historical v10 selections.
      const frozen=exists.get('voice_render_v10_snapshots')&&db.prepare(`SELECT 1 FROM voice_render_v10_snapshots v,
        json_each(v.snapshot_json,'$.groups') g WHERE g.value->>'voiceId'=? LIMIT 1`).get(voiceId);
      for(const table of ['voice_library_defaults','voice_asmr_candidates','voice_rvc_bindings',
        'voice_bindings','voice_feedback_preferences',...(frozen?[]:['voice_feedback_aliases','voice_feedback_rotations'])]){
        if(exists.get(table))db.prepare(`DELETE FROM ${table} WHERE voice_id=?`).run(voiceId);
      }
      if(exists.get('voice_preferences'))db.prepare('DELETE FROM voice_preferences WHERE scope IN (?,?)')
        .run('delivery:'+voiceId,'profile:'+voiceId);

      if(preferences)db.prepare(`UPDATE voice_preferences SET value=json_remove(value,'$.baseVoiceId')
        WHERE (scope='global' OR scope GLOB 'session:*') AND json_extract(value,'$.baseVoiceId')=?`).run(voiceId);
      pruneRetiredSamples(db,voiceId);
      const pinnedSampleCount=Number(db.prepare('SELECT count(*) AS n FROM voice_library_samples WHERE voice_id=?').get(voiceId)?.n);
      db.prepare('DELETE FROM voice_packs WHERE id=?').run(voiceId);
      db.prepare('DELETE FROM voice_library_drafts WHERE id=?').run(voiceId);
      const unlinkedDigests=db.prepare(`SELECT value FROM json_each(?)
        EXCEPT SELECT audio_digest FROM voice_library_sample_revisions
        EXCEPT SELECT audio_digest FROM voice_asmr_candidates
        EXCEPT SELECT audio_digest FROM (${referencePinsSql(db)})`)
        .all(JSON.stringify(digests.map(row=>row.audio_digest))).map(row=>String(row.value));
      if(unlinkedDigests.some(d=>!digestPattern.test(d)))fail();
      const commit=()=>db.exec('COMMIT');
      if(commitWithMode)commitWithMode(commit);else commit();
      return {id:voiceId,unlinkedDigests,pinnedSampleCount};
    } catch(error) {
      if(db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  }

  // Some offline library tools open a migrated database without the service preferences table.
  private get deliveryQuery(){return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_preferences'").get()
    ?this.db.prepare('SELECT value FROM voice_preferences WHERE scope=?'):null;}
  draftDelivery(id:string,query=this.deliveryQuery):VoiceDelivery{
    const value=query?.get('delivery:'+id)?.value;
    if(typeof value==='string'){
      try{
        const parsed=JSON.parse(value);
        if(VOICE_DELIVERIES.includes(parsed))return parsed;
      }catch{/* A damaged preference must not hide the entire profile page. */}
    }
    return 'neutral';
  }
  listProfiles(options: {query?: string; limit?: number; cursor?: string} = {}): Page<LibraryProfile> {
    const limit=pageSize(options.limit), query=(options.query ?? '').normalize('NFKC').trim();
    if (query.length > 100 || /[\u0000-\u001f]/u.test(query)) fail();
    const cursor=decode(options.cursor,'profiles',query);
    // Prefix search uses the NOCASE name index rather than an unbounded substring scan.
    const escaped=query.replace(/[\\%_]/gu, value=>'\\'+value);
    const rows=this.db.prepare(`SELECT id,name,reference_text AS referenceText,default_delivery AS defaultDelivery,created_at AS createdAt,rvc_model_id AS rvcModelId,is_draft AS isDraft,
      CASE WHEN is_draft=0 AND id NOT GLOB 'voice_asmr_*' THEN 1 ELSE EXISTS(SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
        WHERE s.voice_id=profile.id AND ${automaticReferenceSql} AND r.status IN ('ready','trial') AND length(trim(r.reference_text))>0) END AS canRender FROM (
      SELECT id,name,reference_text,default_delivery,created_at,(SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_packs.id) AS rvc_model_id,0 AS is_draft FROM voice_packs UNION ALL
      SELECT id,name,'' AS reference_text,'neutral' AS default_delivery,created_at,(SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_library_drafts.id) AS rvc_model_id,1 AS is_draft FROM voice_library_drafts
      ) AS profile WHERE (?='' OR name LIKE ? ESCAPE '\\') AND (? IS NULL OR created_at<? OR (created_at=? AND id<?))
      ORDER BY created_at DESC,id DESC LIMIT ?`).all(query,escaped+'%',cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1) as unknown as LibraryProfile[];
    const delivery=this.deliveryQuery;
    for(const row of rows){
      row.isDraft=Boolean(row.isDraft);row.canRender=Boolean(row.canRender);
      if(row.isDraft&&delivery)row.defaultDelivery=this.draftDelivery(row.id,delivery);
    }
    return selectPage(rows,limit,'profiles',query);
  }
  createDraftProfile(name: string): LibraryProfile {
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\u0000-\u001f]/u.test(name)) fail();
    const id=`voice_${randomUUID().replaceAll('-','')}`,createdAt=Date.now();
    this.db.prepare('INSERT INTO voice_library_drafts(id,name,created_at) VALUES (?,?,?)').run(id,name.trim(),createdAt);
    return {id,name:name.trim(),referenceText:'',defaultDelivery:'neutral',createdAt,rvcModelId:null,isDraft:true,canRender:false};
  }
  /** A single import job owns its stable profile ID. Retrying registration
   * must not create another profile or overwrite a user's later rename. */
  ensureImportProfile(jobId:string,name:string):LibraryProfile {
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(jobId)||typeof name!=='string'||!name.trim()||name.length>100||/[\u0000-\u001f]/u.test(name))fail();
    const id=importProfileId(jobId),createdAt=Date.now();
    this.db.exec('BEGIN IMMEDIATE');try {
      const existing=this.db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(id,id);
      if(!existing&&this.deliveryQuery?.get('deleted-feedback:'+id))throw Error('voice-library-profile-missing');
      if(!existing)this.db.prepare('INSERT INTO voice_library_drafts(id,name,created_at) VALUES(?,?,?)').run(id,name.trim(),createdAt);
      const profile=this.db.prepare(`SELECT id,name,reference_text AS referenceText,default_delivery AS defaultDelivery,created_at AS createdAt,
        (SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_packs.id) AS rvcModelId,0 AS isDraft FROM voice_packs WHERE id=? UNION ALL
        SELECT id,name,'' AS referenceText,'neutral' AS defaultDelivery,created_at AS createdAt,(SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_library_drafts.id) AS rvcModelId,1 AS isDraft FROM voice_library_drafts WHERE id=?`).get(id,id) as unknown as LibraryProfile;
      if(profile.isDraft)profile.defaultDelivery=this.draftDelivery(profile.id);
      this.db.exec('COMMIT');return {...profile,isDraft:Boolean(profile.isDraft)};
    }catch(error){try{this.db.exec('ROLLBACK');}catch{}throw error;}
  }
  /** The host must first atomically materialize and verify the exact selected
   * reference as sources/<voiceId>.wav under the snapshot/write barrier. */
  promoteDraftProfile(voiceId: string, sampleId: string, verifiedAudioDigest: string): LibraryProfile {
    if (!idPattern.test(voiceId) || !idPattern.test(sampleId) || !digestPattern.test(verifiedAudioDigest)) fail();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const draft=this.db.prepare('SELECT id,name,created_at AS createdAt FROM voice_library_drafts WHERE id=?').get(voiceId) as {id:string;name:string;createdAt:number}|undefined;
      if (!draft) throw new Error('voice-library-draft-missing');
      const sample=this.getSampleRevision(sampleId,Number((this.db.prepare('SELECT current_revision FROM voice_library_samples WHERE id=?').get(sampleId) as {current_revision:number}|undefined)?.current_revision));
      if (!sample || sample.voiceId !== voiceId || sample.status !== 'ready' || sample.audioDigest !== verifiedAudioDigest) throw new Error('voice-library-reference-invalid');
      const defaultDelivery=this.draftDelivery(voiceId);
      if(this.deliveryQuery)this.db.prepare('DELETE FROM voice_preferences WHERE scope=?').run('delivery:'+voiceId);
      this.db.prepare('INSERT INTO voice_packs(id,name,reference_text,created_at,default_delivery) VALUES (?,?,?,?,?)').run(voiceId,draft.name,sample.referenceText,draft.createdAt,defaultDelivery);
      this.db.prepare('INSERT INTO voice_library_defaults VALUES (?,?) ON CONFLICT(voice_id) DO UPDATE SET sample_id=excluded.sample_id').run(voiceId,sampleId);
      this.db.prepare('DELETE FROM voice_library_drafts WHERE id=?').run(voiceId);
      const binding=this.db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId);
      this.db.exec('COMMIT'); return {...draft,referenceText:sample.referenceText,defaultDelivery,rvcModelId:binding?String(binding.model_id):null,isDraft:false};
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  /** Legacy reference metadata is synthesized without modifying old rows/files.
   * The caller must independently hash the actual old WAV, or report it missing. */
  getLegacySample(voiceId: string, verifiedAudioDigest: string): LibrarySample | null {
    if (!idPattern.test(voiceId) || !digestPattern.test(verifiedAudioDigest)) fail();
    const row=this.db.prepare('SELECT reference_text AS referenceText,created_at AS createdAt FROM voice_packs WHERE id=?').get(voiceId) as {referenceText:string;createdAt:number} | undefined;
    if (!row) return null;
    return {voiceId,sampleId:`legacy_${createHash('sha256').update(voiceId).digest('hex')}`,revision:1,audioDigest:verifiedAudioDigest,referenceText:row.referenceText,
      language:null,emotion:null,delivery:null,status:'ready',isDefault:!this.db.prepare('SELECT 1 FROM voice_library_defaults WHERE voice_id=?').get(voiceId),createdAt:row.createdAt};
  }
  listSamples(voiceId: string, options: {limit?: number; cursor?: string} = {}): Page<LibrarySample> {
    if (!idPattern.test(voiceId)) fail(); const limit=pageSize(options.limit),cursor=decode(options.cursor,'samples',voiceId);
    if(!this.db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(voiceId,voiceId))
      return {items:[],nextCursor:null};
    const rows=this.db.prepare(`SELECT s.id,s.id AS sampleId,s.voice_id AS voiceId,r.revision,r.audio_digest AS audioDigest,r.reference_text AS referenceText,
      r.language,r.emotion,r.delivery,r.status,CASE WHEN d.sample_id=s.id THEN 1 ELSE 0 END AS isDefault,s.created_at AS createdAt
      FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
      LEFT JOIN voice_library_defaults d ON d.voice_id=s.voice_id
      WHERE s.voice_id=? AND (? IS NULL OR s.created_at<? OR (s.created_at=? AND s.id<?))
      ORDER BY s.created_at DESC,s.id DESC LIMIT ?`).all(voiceId,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1) as unknown as Array<Omit<LibrarySample,'isDefault'> & {id:string;isDefault:number}>;
    const result=selectPage(rows,limit,'samples',voiceId);
    return {items:result.items.map(({id:_,isDefault,...sample})=>({...sample,track:sampleTrack(sample.language),isDefault:!!isDefault})),nextCursor:result.nextCursor};
  }
  getSampleRevision(sampleId: string, revision: number): LibrarySample | null {
    if (!idPattern.test(sampleId) || !Number.isSafeInteger(revision) || revision < 1) fail();
    const row=this.db.prepare(`SELECT s.id AS sampleId,s.voice_id AS voiceId,r.revision,r.audio_digest AS audioDigest,r.reference_text AS referenceText,
      r.language,r.emotion,r.delivery,r.status,CASE WHEN d.sample_id=s.id AND s.current_revision=r.revision THEN 1 ELSE 0 END AS isDefault,s.created_at AS createdAt
      FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id
      LEFT JOIN voice_library_defaults d ON d.voice_id=s.voice_id WHERE s.id=? AND r.revision=?`).get(sampleId,revision) as unknown as (Omit<LibrarySample,'isDefault'> & {isDefault:number}) | undefined;
    return row ? {...row,track:sampleTrack(row.language),isDefault:!!row.isDefault} : null;
  }
  private insertSample(input:SampleInput,sampleId:string,now:number){
      this.db.prepare('INSERT INTO voice_library_samples VALUES (?,?,?,?)').run(sampleId,input.voiceId,1,now);
      this.db.prepare('INSERT INTO voice_library_sample_revisions VALUES (?,?,?,?,?,?,?,?,?)').run(sampleId,1,input.audioDigest,input.referenceText,input.language,input.emotion,input.delivery,input.status,now);
      if (input.isDefault) this.db.prepare('INSERT INTO voice_library_defaults VALUES (?,?) ON CONFLICT(voice_id) DO UPDATE SET sample_id=excluded.sample_id').run(input.voiceId,sampleId);
  }

  asmrCandidates(voiceId:string){
    if(!asmrProfileId.test(voiceId))fail();
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_asmr_candidates'").get())return [];
    return this.db.prepare(`SELECT bucket,candidate_index AS candidateIndex,audio_digest AS audioDigest,
      prompt_text AS promptText,last_instruct AS lastInstruct,sample_id AS sampleId
      FROM voice_asmr_candidates WHERE voice_id=? ORDER BY bucket,candidate_index`).all(voiceId) as unknown as (AsmrCandidate & {sampleId:string})[];
  }
  currentSample(sampleId:string){
    const row=this.db.prepare('SELECT current_revision FROM voice_library_samples WHERE id=?').get(sampleId);
    return row?this.getSampleRevision(sampleId,Number(row.current_revision)):null;
  }
  /** The host has already materialized sources/<id>.wav for the default. */
  publishChineseProfile(id:string,name:string,samples:SampleInput[],candidates:(AsmrCandidate & {sampleIndex:number})[]=[]):LibraryProfile {
    const first=samples.find(s=>s.isDefault);
    if(!asmrProfileId.test(id)||!first||first.language!=='zh-CN'||samples.length<1||samples.length>12||samples.filter(s=>s.isDefault).length!==1||
      !name.trim()||name.length>100||/[\x00-\x1f]/.test(name))fail();
    const createdAt=Date.now(),referenceText=first!.referenceText;
    const defaultDelivery=first!.emotion==='happy'?'excited':first!.emotion==='sad'?'sad':
      first!.delivery==='whisper'?'whisper':first!.delivery==='gentle'?'gentle':'neutral';
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare('INSERT INTO voice_packs(id,name,reference_text,created_at,default_delivery) VALUES (?,?,?,?,?)')
        .run(id,name,referenceText,createdAt,defaultDelivery);
      const ids:string[]=[];
      for(const sample of samples){
        valid(sample);
        if(sample.voiceId!==id||sample.status!=='ready'||!['zh-CN','ja'].includes(sample.language??'')||!validAsmrText(sample.referenceText,2000)||
          (sample.language==='ja'&&(sample.emotion!==null||sample.delivery!==null||!validAsmrText(sample.referenceText))))fail();
        const sampleId='sample_'+randomUUID().replaceAll('-','');
        ids.push(sampleId);
        this.insertSample(sample,sampleId,createdAt);
      }
      const bySample=new Map<string,string>(),byBucket=new Map<string,string>();
      for(const c of candidates){
        const sampleId=ids[c.sampleIndex];
        if(!Number.isSafeInteger(c.sampleIndex)||!sampleId||samples[c.sampleIndex]?.language!=='zh-CN'||!validAsmrCandidate(c)||
          bySample.has(sampleId)&&bySample.get(sampleId)!==c.bucket||byBucket.has(c.bucket)&&byBucket.get(c.bucket)!==sampleId)
          throw Error('voice-library-invalid');
        bySample.set(sampleId,c.bucket);byBucket.set(c.bucket,sampleId);
        this.db.prepare('INSERT INTO voice_asmr_candidates (voice_id,bucket,candidate_index,audio_digest,prompt_text,last_instruct,created_at,sample_id) VALUES (?,?,?,?,?,?,?,?)')
          .run(id,c.bucket,c.candidateIndex,c.audioDigest,c.promptText,c.lastInstruct,createdAt,sampleId);
      }
      this.db.exec('COMMIT');
      return {id,name,referenceText,defaultDelivery,createdAt,rvcModelId:null,isDraft:false,canRender:true};
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  addSample(input: SampleInput): LibrarySample {
    if(asmrProfileId.test(input.voiceId)&&(input.isDefault||input.language!=='zh-CN'&&input.language!=='zh-x-refined'))fail();
    valid(input); if(input.status==='trial')fail(); const sampleId=`sample_${randomUUID().replaceAll('-','')}`,now=Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(input.voiceId,input.voiceId)) throw new Error('voice-pack-missing');
      this.insertSample(input,sampleId,now);
      this.db.exec('COMMIT'); return {...input,track:sampleTrack(input.language),sampleId,revision:1,createdAt:now};
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  reviseSample(sampleId: string, expectedRevision: number, input: SampleInput, retouch?:AsmrCandidate): LibrarySample {
    valid(input);
    if (!idPattern.test(sampleId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedRevision >= Number.MAX_SAFE_INTEGER) fail();
    const now=Date.now(), revision=expectedRevision+1;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current=this.db.prepare('SELECT voice_id AS voiceId, current_revision AS revision, created_at AS createdAt FROM voice_library_samples WHERE id=?').get(sampleId) as {voiceId:string;revision:number;createdAt:number} | undefined;
      if (!current||!this.db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(current.voiceId,current.voiceId))
        throw new Error('voice-library-sample-missing');
      if (current.revision !== expectedRevision) throw new Error('voice-library-revision-conflict');
      if (current.voiceId !== input.voiceId) throw new Error('voice-library-voice-mismatch');
      const asmr=asmrProfileId.test(input.voiceId);
      if(asmr){
        const original=this.getSampleRevision(sampleId,1);
        if(!original)throw Error('voice-library-sample-missing');
        if(original.language==='zh-CN'&&(input.language!=='zh-CN'||input.status==='ready'&&!validAsmrText(input.referenceText,2000)))fail();
        if(original?.language==='ja'&&(input.language!=='ja'||input.isDefault||input.emotion!==null||input.delivery!==null||
          !validAsmrText(input.referenceText)||input.audioDigest!==original.audioDigest||retouch))fail();
        if(input.isDefault&&input.language!=='zh-CN')fail();
      }
      const wasDefault=asmr&&this.getSampleRevision(sampleId,current.revision)?.isDefault;
      if(retouch){
        if(!asmr||input.language!=='zh-CN'||input.status!=='ready'||!validAsmrCandidate(retouch))fail();
        if(wasDefault!==input.isDefault)throw Error('voice-library-revision-conflict');
        const change=this.db.prepare(`UPDATE voice_asmr_candidates SET last_instruct=? WHERE voice_id=? AND sample_id=?
          AND bucket=? AND candidate_index=? AND audio_digest=?`).run(retouch.lastInstruct,input.voiceId,sampleId,
          retouch.bucket,retouch.candidateIndex,retouch.audioDigest);
        if(change.changes!==1)fail();
      }
      if(input.status==='trial'&&this.getSampleRevision(sampleId,current.revision)?.status!=='trial')fail();
      this.db.prepare('INSERT INTO voice_library_sample_revisions VALUES (?,?,?,?,?,?,?,?,?)').run(sampleId,revision,input.audioDigest,input.referenceText,input.language,input.emotion,input.delivery,input.status,now);
      this.db.prepare('UPDATE voice_library_samples SET current_revision=? WHERE id=?').run(revision,sampleId);
      if (input.isDefault) this.db.prepare('INSERT INTO voice_library_defaults VALUES (?,?) ON CONFLICT(voice_id) DO UPDATE SET sample_id=excluded.sample_id').run(input.voiceId,sampleId);
      else this.db.prepare('DELETE FROM voice_library_defaults WHERE voice_id=? AND sample_id=?').run(input.voiceId,sampleId);
      if(asmr&&(input.isDefault||wasDefault)){
        if(!this.commitDefault)throw Error('voice-library-default-host-required');
        if(this.db.prepare('UPDATE voice_packs SET reference_text=? WHERE id=?').run(input.isDefault?input.referenceText:'',input.voiceId).changes!==1)fail();
        this.commitDefault(input.voiceId,input.isDefault?input.audioDigest:null,()=>this.db.exec('COMMIT'));
      }else this.db.exec('COMMIT');
      return {...input,track:sampleTrack(input.language),sampleId,revision,createdAt:current.createdAt};
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  /** Edit only descriptive fields. Audio identity and prior revisions remain
   * immutable so already-frozen render jobs keep their original reference. */
  reviseSampleMetadata(voiceId:string,sampleId:string,expectedRevision:number,input:{referenceText:string;language:string|null;emotion:SampleEmotion|null;delivery:SampleDelivery|null;status:SampleStatus;isDefault:boolean;expectedDefault?:boolean;speakerConfirmed?:boolean;overlapClearConfirmed?:boolean}):LibrarySample {
    if(!idPattern.test(voiceId)||!idPattern.test(sampleId)||!Number.isSafeInteger(expectedRevision)||expectedRevision<1||!input||typeof input.referenceText!=='string')fail();
    const current=this.db.prepare('SELECT voice_id AS voiceId,current_revision AS revision FROM voice_library_samples WHERE id=?').get(sampleId) as {voiceId:string;revision:number}|undefined;
    if(!current||current.voiceId!==voiceId)throw new Error('voice-library-sample-missing');
    if(current.revision!==expectedRevision)throw new Error('voice-library-revision-conflict');
    const saved=this.getSampleRevision(sampleId,current.revision);if(!saved)throw new Error('voice-library-sample-missing');
    // Switching the default on another sample does not bump this one's revision.
    if(input.expectedDefault!==undefined&&input.expectedDefault!==saved.isDefault)throw new Error('voice-library-revision-conflict');
    if(input.status==='ready'&&saved.status!=='ready'&&(input.speakerConfirmed!==true||input.overlapClearConfirmed!==true))throw new Error('voice-library-confirmation-required');
    return this.reviseSample(sampleId,expectedRevision,{voiceId,audioDigest:saved.audioDigest,referenceText:input.referenceText.trim(),language:input.language,
      emotion:input.emotion,delivery:input.delivery,status:input.status,isDefault:input.isDefault});
  }
}

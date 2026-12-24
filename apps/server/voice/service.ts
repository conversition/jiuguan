import {type TtsConfig} from './tts-config.ts';
export const TTS_BASE='tts_base';
export const canonicalVoiceId=(id:string)=>id==='__tts_base__'?TTS_BASE:id;
type Progress={phase:'planning'|'synthesizing'|'converting_rvc'|'mixing'|'ready';completedSegments:number;totalSegments:number;activeCharacter?:string;activeRvcModel?:string;backend?:string};
import type {TtsSynthesisBackend} from './backend.ts';
import {autoCastRvcForCharacter,type RvcRecord} from './rvc-registry.ts';
type Mode='rvc_first'|'voicestudio_first';
type Casting={voiceMode?:Mode;baseVoiceId?:string;characters?:Record<string,Mode>};
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { splitVoiceText, joinVoiceWav,joinVoiceWavWithTimeline } from './text.ts';
import { planVoicePerformance, validateVoicePlan, VOICE_DELIVERIES, type VoiceCharacter, type VoiceDelivery, type VoicePlan } from './planner.ts';
import { planExplicitDialogue } from './heuristic-planner.ts';
import { normalizeVoiceSelection, selectVoiceParagraphs, voiceParagraphs, type VoiceSelection } from './selection.ts';
import {isPerformance,type Performance} from '../../../packages/core/public/voice-performance.ts';
import {projectScreenplay, screenplayPlan, type VoiceScreenplay, type VoiceScreenplayRef, type VoiceScreenplayScene} from './screenplay-source.ts';
import { automaticReferenceSql, migrateVoiceLibrary, pruneRetiredSamples, sampleTrack, VoiceLibraryStore } from './library-store.ts';
import {VOICE_BATCH_PREPARATION_APPLICATION_ID,VOICE_BATCH_PREPARATION_SCHEMA_VERSION} from './batch-preparation.ts';
import { sourceLanguage, VoiceProfileLanguageModes, type VoiceProfileLanguageMode } from './profile-language-mode.ts';
import {chineseQualityPolicy} from './chinese-reference-quality.ts';
import type {ChineseQualityInput,ChineseQualityLookupInput,ChineseReferenceQuality} from './chinese-reference-quality.ts';
import type { VoiceSnapshotGate } from './snapshot-gate.ts';
import {VoiceLibraryAssets} from './library-assets.ts';
import {commitAsmrDefault} from './asmr-distill.ts';
import {prepareRenderV8} from './render-v8-prepare.ts';
import {resolveRenderV8Reference} from './render-v8-reference.ts';
import {migrateRenderV8,RenderV8Store} from './render-v8-store.ts';
import {freezeRenderV8,segmentCacheKeyV8,type SegmentRequestV8} from './render-v8-snapshot.ts';
import type {ReferenceExpression} from './reference-selector.ts';
import {validateExpressionPlanV2,type ExpressionPlanV2} from './expression-plan-v2.ts';
import {freezeExpressionRenderV2} from './expression-render-v2.ts';
import {beginReadingRetake,composeReadingPlan,claimReadingPlans,claimReadingRender,deleteReadingSession,failReadingJob,
  failReadingRender,failReadingRenderForJob,markReadingDispatch,migrateReadingCache,publishReadingRender,readReadingPlans,
  readReadingRender,readingContext,readingRenderKey,readingSettingsDigest,releaseReadingDispatch,saveReadingPlan,sliceReadingPlan,
  VOICE_READING_SCHEMA_VERSION,type ReadingContext} from './reading-cache.ts';


import {migrateTrialLibrary} from './trial-library.ts';
import {migrateReferenceFeedback,VoiceReferenceFeedback} from './reference-feedback.ts';
import {prepareExternalRenderV10,deriveRenderV10Groups,collectRenderV10Groups,prepareRenderV10,prepareAlternateRenderV10,reserveRenderV10,loadVerifiedRenderV10,executeRenderV10Segment,assertRenderV10SegmentEligible,renderV10CandidateMode,type V10Candidate,type V10QualityPolicy} from './render-v10.ts';
import {prepareV10Alternate} from './render-v10-alternate.ts';
import {readVoicePlaybackTimeline,validateVoicePlaybackTimeline,saveVoicePlaybackTimelineInTransaction} from './playback-timeline.ts';
import {readVoiceWavChunks} from './wav-chunks.ts';
import {mixAvailable,restoreVoiceMix,rvcCheckpoint} from './render-recovery.ts';
type ReferenceIssue={characterId:string|null;characterName:string;voiceId:string;emotion:string;delivery:string;segmentIndex:number};
export const VOICE_DB_APPLICATION_ID = 1246189135;
export const VOICE_RENDER_VERSION = 7;

export type Partition = 'nsf' | 'nsfw';
export type VoiceSourceKind = 'accepted' | 'manual-legacy';
/** Manual legacy is a saved visible ledger row, never a completion proof. */
export interface VoiceSource { text: string; digest: string; epoch: number; kind?: VoiceSourceKind; screenplay?: VoiceScreenplay }
type VoiceSourceRequest = {sessionId:string;partition:Partition;messageId:number;screenplay?:VoiceScreenplayRef};
type VoiceSubmission = VoiceSourceRequest & {forceNew?:boolean;performance?:Performance;voiceId:string;selection?:unknown;renderVersion?:8|9|10};
function projectVoice(source:VoiceSource, characters:VoiceCharacter[]) {
  return source.screenplay ? screenplayPlan(source.screenplay,characters).plan : planVoicePerformance({raw:source.text,characters});
}
export interface VoiceHost extends TtsSynthesisBackend {
  rvcModels?():Promise<RvcRecord[]>;
  ttsConfig?():TtsConfig;
  synthesizeBase?(config:TtsConfig,text:string,delivery:VoiceDelivery,signal:AbortSignal):Promise<Buffer>;
  directorFallback?:boolean;
  /** Stable identity of the executor for legacy v7 jobs. Changing it fences
   * unfinished jobs and prevents reusing prior engines' segment audio. */
  legacyEngineIdentity?:string;
  /** Optional shared admission gate; the host must use the same gate for capture. */
  snapshotGate?: VoiceSnapshotGate;
  /** Explicit trusted runtime identity; host must verify actual loaded engine. */
  renderV8?: {engine:string;modelDigest:string;engineVersion:string;instructionVersion:string;selectorVersion:string};
  assertRuntime?(): void;
  source(sessionId: string, partition: Partition, messageId: number): Promise<VoiceSource | null> | VoiceSource | null;
  /** Only an explicit manual submission may select this source adapter. */
  manualSource?(sessionId: string, partition: Partition, messageId: number): Promise<VoiceSource | null> | VoiceSource | null;
  /** An explicit performance always remains anchored to a saved assistant row. */
  screenplay?(sessionId:string, partition:Partition, messageId:number): VoiceScreenplayScene | null;
  /** Synchronous admission check immediately before persisting an async submission. */
  admit?(sessionId: string, partition: Partition, source: VoiceSource): boolean;
  cast?(sessionId: string, partition: Partition): VoiceCast;
  plan?(input: { jobId: string; sessionId: string; partition: Partition; source: VoiceSource; characters: VoiceCharacter[]; selection?: VoiceSelection; renderVersion?: 7 | 8 }): Promise<VoicePlan>;
  planV2?(input: {jobId:string;sessionId:string;partition:Partition;source:VoiceSource;characters:VoiceCharacter[];selection?:VoiceSelection}):Promise<ExpressionPlanV2|null>;
  lookupChineseReferenceQuality?(input:ChineseQualityLookupInput):Promise<ChineseReferenceQuality|'inconclusive'>;
  qualifyChineseReference?(input:ChineseQualityInput,assertCurrent:()=>void):Promise<ChineseReferenceQuality>;
  convertRvc?(input: { signal?:AbortSignal; external?:boolean; modelId: string; wav: Buffer }): Promise<Buffer>;
  /** Process the complete joined render once; reusable segment audio stays unchanged. */
  finalize?(input: { jobId: string; wav: Buffer }): Promise<Buffer>;
}
export interface VoiceCast { performance?:Performance; profileDefaults?:true; ttsDigest?:string; fastFirst?:true; characterModels?:Array<{characterId:string;modelId:string}>; baseVoiceId?:string; characters: VoiceCharacter[]; bindings: Array<{ characterId: string; voiceId: string }>; rvcBindings?: Array<{ voiceId: string; modelId: string }>; deliveryBindings?: Array<{voiceId:string;delivery:VoiceDelivery}>; continuousReading?:true; referenceModes?:Array<{voiceId:string;mode:VoiceProfileLanguageMode}>; selection?: VoiceSelection }
type ReadingPlanContext = { context: ReadingContext; renderKey: string; settingsDigest: string; route: string };
const token = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const uid = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const segmentKeyV10=(snapshotDigest:string,index:number,modelDigest:string)=>
  hash(JSON.stringify({renderVersion:10,snapshotDigest,index,modelDigest,mode:'reference-trial-v1'}));
const validPartition = (p: unknown): p is Partition => p === 'nsf' || p === 'nsfw';
import {validWav} from './backend.ts';
const validOutputWav = (data: Buffer) => data.length >= 44 && data.length <= 128 * 1024 * 1024 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE' && data.readUInt32LE(4) + 8 === data.length;
function libraryPageSize(value?:number) { const size=value ?? 50; if (!Number.isSafeInteger(size)||size<1||size>200) throw new Error('voice-library-invalid'); return size; }
function libraryEncode(kind:string,scope:string,createdAt:number,id:string) { return Buffer.from(JSON.stringify({kind,scope,createdAt,id})).toString('base64url'); }
function libraryCursor(value:string|undefined,kind:string,scope:string):{createdAt:number;id:string}|null {
  if (value === undefined) return null;
  try {
    if (typeof value!=='string'||value.length>2048||!/^[A-Za-z0-9_-]+$/u.test(value)) throw 0;
    const data=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(data.kind!==kind||data.scope!==scope||!Number.isSafeInteger(data.createdAt)||data.createdAt<0||typeof data.id!=='string'||!token.test(data.id))throw 0;
    return data;
  } catch {throw new Error('voice-library-invalid');}
}

async function collectCurrentRenderGroups(...args:Parameters<typeof collectRenderV10Groups>) {
  try{return await collectRenderV10Groups(...args);}catch(error){
    if(!(error instanceof Error)||error.message!=='voice-render-v10-candidate-stale')throw error;
    // A vote or a newly queued job can arrive during the GPU probe. Re-read the
    // library and exclusions under a fresh fence, retaining the assessed results.
    return collectRenderV10Groups(...args);
  }
}

/** Local durable voice prototype. No HTTP authorization is supplied here; host must enforce it. */
export class VoiceService {
  readonly #db: DatabaseSync;
  readonly #root: string;
  readonly #host: VoiceHost;
  #busy = false;
  #cosyRelease?:symbol;
  #live?:Progress;
  #abort?:AbortController;
  #base(){
    const c=this.#host.ttsConfig?.();
    if(!c||c.backend==='voicestudio')return;
    const skill=c.readingSkill&&c.readingSkill!=='balanced'?[c.readingSkill]:[];
    const modelDigest=hash(JSON.stringify(c.backend==='edge_tts'?[c.backend,c.edgeVoice,c.edgeRate]:
      c.backend==='cosyvoice_local'?[c.backend,c.cosyVoiceSpeaker,c.cosyVoiceMode,...(c.cosyVoiceMode==='instruct'?skill:[])]:
      [c.backend,c.customBaseUrl,c.customModel,c.customVoice,c.customSpeed,...(c.customInstructions?[true,...skill]:[])]));
    const config=c.backend==='custom_openai'?c:{...c,customApiKey:undefined};
    return {config,engine:c.backend,engineVersion:'1',modelDigest};
  }
  #leading={id:'',count:0};
  readonly #mixRepairs=new Map<string,Promise<boolean>>();
  readonly #referenceIssues=new Map<string,ReferenceIssue>();
  #closed = false;
  #drainPromise: Promise<void> | null = null;
  #unsubscribeCapture?: () => void;
  constructor(dataRoot: string, host: VoiceHost) {
    if (!dataRoot) throw new Error('voice-data-root-required');
    if(host.legacyEngineIdentity!==undefined&&(typeof host.legacyEngineIdentity!=='string'||!host.legacyEngineIdentity.trim()||host.legacyEngineIdentity.length>300))throw new Error('voice-engine-identity-invalid');
    this.#root = join(dataRoot, 'voice'); this.#host = host;
    mkdirSync(join(this.#root, 'sources'), { recursive: true });
    mkdirSync(join(this.#root, 'renders'), { recursive: true });
    this.#db = new DatabaseSync(join(this.#root, 'voice.sqlite'));
    try {
      VoiceService.initializeSchema(this.#db);
      this.#db.exec("UPDATE voice_jobs SET status='queued',updated_at=unixepoch()*1000 WHERE status='running';");
    } catch(error) { this.#db.close(); throw error; }
    this.#unsubscribeCapture=this.#host.snapshotGate?.onCaptureReleased(()=>this.wake());
  }
  /** Shared with the offline importer. No queue recovery or worker dispatch. */
  static initializeSchema(db:DatabaseSync) {
    const schemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > 10) { throw new Error('voice-schema-unsupported'); }
    const applicationId = Number(db.prepare('PRAGMA application_id').get()?.application_id ?? 0);
    if (applicationId !== 0 && applicationId !== VOICE_DB_APPLICATION_ID) { throw new Error('voice-application-id-invalid'); }
    db.exec(`PRAGMA application_id=${VOICE_DB_APPLICATION_ID}; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS voice_packs(id TEXT PRIMARY KEY,name TEXT NOT NULL,reference_text TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS voice_jobs(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,partition TEXT NOT NULL,message_id INTEGER NOT NULL,
        voice_id TEXT NOT NULL,source_digest TEXT NOT NULL,epoch INTEGER NOT NULL,status TEXT NOT NULL,asset_id TEXT,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        UNIQUE(session_id,partition,message_id,voice_id,source_digest,epoch));
      CREATE TABLE IF NOT EXISTS voice_segments(job_id TEXT NOT NULL,segment_index INTEGER NOT NULL,text_digest TEXT NOT NULL,audio_digest TEXT NOT NULL,filename TEXT NOT NULL,PRIMARY KEY(job_id,segment_index));
      CREATE TABLE IF NOT EXISTS voice_preferences(scope TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS voice_rvc_bindings(voice_id TEXT PRIMARY KEY,model_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS voice_auto_receipts(session_id TEXT NOT NULL,partition TEXT NOT NULL,position INTEGER NOT NULL,job_id TEXT NOT NULL,
        PRIMARY KEY(session_id,partition,position));
      CREATE INDEX IF NOT EXISTS voice_auto_receipts_job ON voice_auto_receipts(job_id,session_id,partition,position);`);
    if (!(db.prepare('PRAGMA table_info(voice_packs)').all() as {name:string}[]).some(c => c.name === 'default_delivery')) {
      db.exec("ALTER TABLE voice_packs ADD COLUMN default_delivery TEXT NOT NULL DEFAULT 'neutral' CHECK(default_delivery IN ('neutral','gentle','whisper','excited','sad','angry'))");
    }
    // Rebuild the original unique constraint so a changed cast can create a new
    // job without mutating the snapshot of an earlier render.
    const columns = db.prepare('PRAGMA table_info(voice_jobs)').all() as {name:string}[];
    if (!columns.some(c => c.name === 'cast_digest')) {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE voice_jobs RENAME TO voice_jobs_legacy_cast;
        CREATE TABLE voice_jobs(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,partition TEXT NOT NULL,message_id INTEGER NOT NULL,
          voice_id TEXT NOT NULL,source_digest TEXT NOT NULL,epoch INTEGER NOT NULL,status TEXT NOT NULL,asset_id TEXT,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
          cast_json TEXT NOT NULL,cast_digest TEXT NOT NULL,
          UNIQUE(session_id,partition,message_id,voice_id,source_digest,epoch,cast_digest));
        INSERT INTO voice_jobs SELECT *, '{"characters":[],"bindings":[]}', 'legacy' FROM voice_jobs_legacy_cast;
        DROP TABLE voice_jobs_legacy_cast;
        COMMIT;`);
    }
    if (!columns.some(c => c.name === 'source_kind')) {
      db.exec("ALTER TABLE voice_jobs ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'accepted' CHECK(source_kind IN ('accepted','manual-legacy'))");
    }
    if (!columns.some(c => c.name === 'render_version')) {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE voice_jobs RENAME TO voice_jobs_legacy_render;
        CREATE TABLE voice_jobs(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,partition TEXT NOT NULL,message_id INTEGER NOT NULL,
          voice_id TEXT NOT NULL,source_digest TEXT NOT NULL,epoch INTEGER NOT NULL,status TEXT NOT NULL,asset_id TEXT,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
          cast_json TEXT NOT NULL,cast_digest TEXT NOT NULL,source_kind TEXT NOT NULL CHECK(source_kind IN ('accepted','manual-legacy')),
          render_version INTEGER NOT NULL,plan_json TEXT,plan_digest TEXT,
          UNIQUE(session_id,partition,message_id,voice_id,source_digest,epoch,cast_digest,source_kind,render_version));
        INSERT INTO voice_jobs SELECT *, CASE WHEN status IN ('ready','obsolete') THEN 1 ELSE ${VOICE_RENDER_VERSION} END, NULL, NULL FROM voice_jobs_legacy_render;
        DROP TABLE voice_jobs_legacy_render;
        PRAGMA user_version=5;
        COMMIT;`);
    }
  }
  /** Host must establish exclusive migration and asset/snapshot coordination.
   * No public route invokes this automatically. Existing jobs keep v7 semantics. */
  migrateLibrary() { migrateVoiceLibrary(this.#db); }
  /** Called only by the trusted host after an authenticated worker fingerprint
   * probe. Do not change a running queue's identity. */
  configureRenderV8(config:NonNullable<VoiceHost['renderV8']>) {
    if(!config || !token.test(config.engine) || !token.test(config.engineVersion) || !/^[a-f0-9]{64}$/u.test(config.modelDigest)
      || !token.test(config.instructionVersion) || !token.test(config.selectorVersion)) throw new Error('voice-render-v8-unavailable');
    const current=this.#host.renderV8;
    if(this.#drainPromise && current && JSON.stringify(current)!==JSON.stringify(config))throw new Error('voice-render-v8-unavailable');
    this.#host.renderV8=Object.freeze({...config});
  }
  /** Only ready new references make the richer rendering path relevant. */
  // A virtual RVC selection is meaningful only with a reference-free base.
  #activeCast(sessionId:string,partition:Partition):VoiceCast{
    const cast=this.#host.cast?.(sessionId,partition)??{characters:[],bindings:[]};
    return this.#base()?cast:{...cast,bindings:cast.bindings.filter(b=>b.voiceId!==TTS_BASE&&!b.voiceId.startsWith('tts_rvc_'))};
  }
  shouldUseRenderV8(sessionId:string,partition:Partition,voiceId:string) {
    if(!token.test(sessionId)||!validPartition(partition)||!token.test(voiceId))throw new Error('voice-request-invalid');
    if(![7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)))return false;
    const cast=this.#activeCast(sessionId,partition);
    const ids=[...new Set([voiceId,...cast.bindings.map(b=>b.voiceId)])];
    if(ids.length>257||ids.some(id=>!token.test(id)))throw new Error('voice-cast-invalid');
    const query=this.#db.prepare(`SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r
      ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND ${automaticReferenceSql} AND r.status='ready' LIMIT 1`);
    return ids.some(id=>!!query.get(id));
  }
  shouldUseRenderV10(sessionId:string,partition:Partition,voiceId:string){
    if(!token.test(sessionId)||!validPartition(partition)||!token.test(voiceId))throw new Error('voice-request-invalid');
    const cast=this.#activeCast(sessionId,partition),ids=[...new Set([voiceId,...cast.bindings.map(b=>b.voiceId)])];
    if(ids.length>257||ids.some(id=>!token.test(id)))throw new Error('voice-cast-invalid');
    const legacy=this.#db.prepare("SELECT 1 FROM voice_packs WHERE id=? AND id NOT GLOB 'voice_asmr_*' AND length(trim(reference_text))>0");
    const modes=new VoiceProfileLanguageModes(this.#root);
    const explicitLegacy=()=>ids.some(id=>!!legacy.get(id)&&!!modes.get(id));
    if(![6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)))return ids.every(id=>!!legacy.get(id))&&explicitLegacy();
    const draft=this.#db.prepare('SELECT 1 FROM voice_library_drafts WHERE id=?');
    const trial=this.#db.prepare(`SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND ${automaticReferenceSql} AND r.status='trial' LIMIT 1`);
    if(ids.some(id=>!!draft.get(id)||!!trial.get(id)))return true;
    const ready=this.#db.prepare(`SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND ${automaticReferenceSql} AND r.status='ready' AND length(trim(r.reference_text))>0 LIMIT 1`);
    return ids.every(id=>!!ready.get(id)||!!legacy.get(id))&&(ids.some(id=>!!ready.get(id))||explicitLegacy());
  }
  libraryProfileCanRender(voiceId:string){
    if(!this.libraryProfileExists(voiceId))return false;
    if(voiceId===TTS_BASE||/^tts_rvc_[a-f0-9]{64}$/.test(voiceId))return !!this.#base();
    if(!token.test(voiceId))return false;
    if(!voiceId.startsWith('voice_asmr_')&&this.#db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(voiceId))return true;
    if(![6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)))return false;
    return !!this.#db.prepare(`SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND ${automaticReferenceSql} AND r.status IN ('trial','ready') AND length(trim(r.reference_text))>0 LIMIT 1`).get(voiceId);
  }
  /** Opens only an already-migrated schema on this same connection. */
  asmrCandidates(voiceId:string){
    if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)<6)return [];
    return this.libraryStore().asmrCandidates(voiceId).map(({audioDigest:_,...entry})=>entry);
  }
  libraryStore() {
    return new VoiceLibraryStore(this.#db,(id,digest,commit)=>commitAsmrDefault(this.#root,id,digest,commit));
  }
  /** Read-only identity check for directory suggestions; never migrates the library. */
  libraryProfileExists(voiceId:string) {
    if(voiceId===TTS_BASE||/^tts_rvc_[a-f0-9]{64}$/.test(voiceId))return !!this.#base();
    if(!token.test(voiceId))return false;
    if(this.#db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(voiceId))return true;
    return [6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version))
      && !!this.#db.prepare('SELECT 1 FROM voice_library_drafts WHERE id=?').get(voiceId);
  }
  /** The setting expresses a preference, not an assertion about any sample's language. */
  profileLanguageMode(voiceId:string):VoiceProfileLanguageMode {
    if(!this.libraryProfileExists(voiceId))throw new Error('voice-library-profile-missing');
    if(voiceId.startsWith('voice_asmr_'))return 'zh-to-zh';
    const saved=new VoiceProfileLanguageModes(this.#root).get(voiceId);if(saved)return saved;
    if([6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version))){
      const langs=this.#db.prepare(`SELECT DISTINCT lower(r.language) AS language FROM voice_library_samples s
        JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
        WHERE s.voice_id=? AND ${automaticReferenceSql} AND r.status IN ('ready','trial') AND r.language IS NOT NULL`).all(voiceId) as Array<{language:string}>;
      const known=new Set(langs.map(r=>sourceLanguage(r.language)).filter(lang=>lang!=='unknown'));
      if(known.size===1&&known.has('zh'))return 'zh-to-zh';
    }
    return 'ja-to-zh';
  }
  setProfileLanguageMode(voiceId:string,mode:VoiceProfileLanguageMode,expected:VoiceProfileLanguageMode):VoiceProfileLanguageMode {
    if(voiceId.startsWith('voice_asmr_')&&mode!=='zh-to-zh')throw new Error('voice-language-mode-invalid');
    const lease=this.#host.snapshotGate?.beginMutation();
    try{
      // Serialize the file read/modify/rename with deletion on other service connections.
      this.#db.exec('BEGIN IMMEDIATE');
      try{
        if(this.profileLanguageMode(voiceId)!==expected)throw new Error('voice-language-mode-conflict');
        new VoiceProfileLanguageModes(this.#root).set(voiceId,mode);
        this.#db.exec('COMMIT');
        return mode;
      }catch(error){if(this.#db.isTransaction)this.#db.exec('ROLLBACK');throw error;}
    }catch(error){
      if([5,6].includes(((error as {errcode?:number}).errcode??0)&255))throw Error('voice-library-busy');
      throw error;
    }finally{lease?.release();}
  }
  // The HTTP host holds both process locks. Direct service users also need a sole writer lease.
  deleteLibraryProfile(voiceId:string,sourcesRoot=join(this.#root,'sources')) {
    const gate=this.#host.snapshotGate,lease=gate?.beginMutation();
    try{
      if(gate&&gate.activeMutations!==1)throw Error('voice-library-busy');
      return this.#deleteProfile(voiceId,sourcesRoot);
    }catch(error){
      const code=(error as {errcode?:number})?.errcode;
      if(code!==undefined&&[5,6].includes(code&255))throw Error('voice-library-busy');
      throw error;
    }finally{lease?.release();}
  }
  #deleteProfile(voiceId:string,sourcesRoot:string){
    if(this.#busy||this.#closed)
      throw new Error('voice-library-busy');
    if(sourcesRoot!==join(this.#root,'sources')||typeof voiceId!=='string'||voiceId.includes(':')||
      /[.]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(voiceId))
      throw new Error('voice-library-invalid');
    const library=join(sourcesRoot,'library');
    const checkDirectory=(path:string,optional=false)=>{
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(!stat&&optional)return;
      if(!stat?.isDirectory()||stat.isSymbolicLink()||relative(path,realpathSync.native(path))!=='')throw new Error('voice-library-unsafe-path');
    };
    checkDirectory(this.#root);
    checkDirectory(sourcesRoot);
    checkDirectory(library,true);
    const modes=new VoiceProfileLanguageModes(this.#root);
    modes.get(voiceId);
    if(!this.libraryProfileExists(voiceId)||voiceId.startsWith('tts_'))throw Error('voice-library-profile-missing');
    // A legacy pack may be deleted before the first v8 submission or library import.
    if(!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_asmr_candidates'").get()
      ||this.#db.prepare('PRAGMA user_version').get()?.user_version===5)this.migrateLibrary();
    // Batch review shares the content-addressed store even between preparation jobs.
    const staging=join(this.#root,'upload-staging'),batchPath=join(staging,'batch-preparation.sqlite');
    checkDirectory(staging,true);
    const batchStat=lstatSync(batchPath,{throwIfNoEntry:false});
    const prepared=new Set<string>();
    if(batchStat){
      if(!batchStat.isFile()||batchStat.isSymbolicLink())throw Error('voice-library-unsafe-path');
      const batch=new DatabaseSync(batchPath,{readOnly:true});
      try{
        if(batch.prepare('PRAGMA application_id').get()?.application_id!==VOICE_BATCH_PREPARATION_APPLICATION_ID||
          batch.prepare('PRAGMA user_version').get()?.user_version!==VOICE_BATCH_PREPARATION_SCHEMA_VERSION)
          throw Error('voice-library-schema-unsupported');
        for(const row of batch.prepare('SELECT DISTINCT asset_digest FROM prepared_candidates').iterate())
          prepared.add(String(row.asset_digest));
      }finally{batch.close();}
    }
    const {id,pinnedSampleCount,unlinkedDigests}=this.libraryStore().deleteProfile(voiceId,commit=>modes.delete(voiceId,commit));
    // Once committed, report incomplete cleanup separately so clients discard stale bindings.
    let cleanupFailures=0;
    const remove=(dir:string,name:string)=>{
      try{
        checkDirectory(this.#root);
        checkDirectory(sourcesRoot);
        if(dir===library)checkDirectory(dir,true);
        const file=join(dir,name+'.wav');
        const stat=lstatSync(file);
        if(!stat.isFile()||stat.isSymbolicLink()||relative(file,realpathSync.native(file))!==''){cleanupFailures++;return;}
        unlinkSync(file);
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')cleanupFailures++;}
    };
    remove(sourcesRoot,id);
    for(const digest of unlinkedDigests)if(!prepared.has(digest))remove(library,digest);
    return {id,pinnedSampleCount,cleanupFailures};
  }

  renameLibraryProfile(voiceId:string,expectedName:string,name:string) {
    if(!token.test(voiceId)||typeof expectedName!=='string'||!expectedName||expectedName.length>100||typeof name!=='string'||!name.trim()||name.length>100||/[\u0000-\u001f]/u.test(name))throw new Error('voice-library-invalid');
    const next=name.trim();this.#db.exec('BEGIN IMMEDIATE');
    try {
      const hasDraft=[6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version));
      const pack=this.#db.prepare('SELECT id,name,reference_text AS referenceText,default_delivery AS defaultDelivery,created_at AS createdAt,(SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_packs.id) AS rvcModelId FROM voice_packs WHERE id=?').get(voiceId) as {id:string;name:string;referenceText:string;defaultDelivery:string;createdAt:number;rvcModelId:string|null}|undefined;
      const draft=!pack&&hasDraft?this.#db.prepare('SELECT id,name,created_at AS createdAt FROM voice_library_drafts WHERE id=?').get(voiceId) as {id:string;name:string;createdAt:number}|undefined:undefined;
      const current=pack??draft;if(!current)throw new Error('voice-library-profile-missing');
      if(current.name!==expectedName)throw new Error('voice-library-name-conflict');
      if(pack)this.#db.prepare('UPDATE voice_packs SET name=? WHERE id=?').run(next,voiceId);
      else this.#db.prepare('UPDATE voice_library_drafts SET name=? WHERE id=?').run(next,voiceId);
      this.#db.exec('COMMIT');
      return pack?{...pack,name:next,isDraft:false}:{...draft!,name:next,referenceText:'',defaultDelivery:this.libraryStore().draftDelivery(voiceId),rvcModelId:this.#db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId)?.model_id??null,isDraft:true};
    }catch(error){try{this.#db.exec('ROLLBACK');}catch{}throw error;}
  }
  /** Read-only library projection works on legacy v5 without migrating user data. */
  libraryProfiles(options: {query?:string;limit?:number;cursor?:string} = {}) {
    if ([6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version))) return this.libraryStore().listProfiles(options);
    const limit=libraryPageSize(options.limit), query=(options.query ?? '').normalize('NFKC').trim();
    if (query.length>100 || /[\u0000-\u001f]/u.test(query)) throw new Error('voice-library-invalid');
    const cursor=libraryCursor(options.cursor,'profiles',query), escaped=query.replace(/[\\%_]/gu,v=>'\\'+v);
    const rows=this.#db.prepare(`SELECT id,name,reference_text AS referenceText,default_delivery AS defaultDelivery,created_at AS createdAt,
      (SELECT model_id FROM voice_rvc_bindings WHERE voice_id=voice_packs.id) AS rvcModelId,0 AS isDraft FROM voice_packs
      WHERE (?='' OR name LIKE ? ESCAPE '\\') AND (? IS NULL OR created_at<? OR (created_at=? AND id<?))
      ORDER BY created_at DESC,id DESC LIMIT ?`).all(query,escaped+'%',cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1) as unknown as Array<{id:string;name:string;referenceText:string;defaultDelivery:string;createdAt:number;rvcModelId:string|null;isDraft:boolean}>;
    for(const row of rows)row.isDraft=Boolean(row.isDraft);
    const items=rows.slice(0,limit),last=items.at(-1);
    return {items,nextCursor:rows.length>limit && last ? libraryEncode('profiles',query,last.createdAt,last.id) : null};
  }
  librarySamples(voiceId:string, options:{limit?:number;cursor?:string} = {}) {
    if (!token.test(voiceId)) throw new Error('voice-library-invalid');
    const limit=libraryPageSize(options.limit), cursor=libraryCursor(options.cursor,'samples-view',voiceId);
    const isV6=[6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version));
    const pack=this.#db.prepare('SELECT id,reference_text AS referenceText,created_at AS createdAt FROM voice_packs WHERE id=?').get(voiceId) as {id:string;referenceText:string;createdAt:number}|undefined;
    const draft=isV6 && this.#db.prepare('SELECT id FROM voice_library_drafts WHERE id=?').get(voiceId);
    if (!pack && !draft) throw new Error('voice-library-profile-missing');
    const legacyId=`legacy_${hash(voiceId)}`;
    type Row={id:string;voiceId:string;sampleId:string;revision:number;audioDigest:string;referenceText:string;language:string|null;emotion:null;delivery:null;status:'ready';isDefault:boolean;createdAt:number};
    const rows:Array<Row> = isV6 ? this.#db.prepare(`SELECT s.id,s.id AS sampleId,s.voice_id AS voiceId,r.revision,r.audio_digest AS audioDigest,r.reference_text AS referenceText,
      r.language,r.emotion,r.delivery,r.status,CASE WHEN d.sample_id=s.id THEN 1 ELSE 0 END AS isDefault,s.created_at AS createdAt
      FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
      LEFT JOIN voice_library_defaults d ON d.voice_id=s.voice_id WHERE s.voice_id=? AND (? IS NULL OR s.created_at<? OR (s.created_at=? AND s.id<?))
      ORDER BY s.created_at DESC,s.id DESC LIMIT ?`).all(voiceId,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.createdAt ?? null,cursor?.id ?? null,limit+1) as unknown as Row[] : [];
    // ASMR packs already expose the default as a versioned Chinese sample.
    // The compatibility WAV must not appear as a second, unlabeled choice.
    const legacyEligible=pack && !voiceId.startsWith('voice_asmr_') && (!cursor || pack.createdAt<cursor.createdAt || pack.createdAt===cursor.createdAt && legacyId<cursor.id);
    if (pack && legacyEligible) rows.push({id:legacyId,sampleId:legacyId,voiceId,revision:1,audioDigest:'',referenceText:pack.referenceText,language:null,emotion:null,delivery:null,status:'ready',isDefault:!isV6 || !this.#db.prepare('SELECT 1 FROM voice_library_defaults WHERE voice_id=?').get(voiceId),createdAt:pack.createdAt});
    rows.sort((a,b)=>b.createdAt-a.createdAt || (a.id<b.id?1:a.id>b.id?-1:0));
    const page=rows.slice(0,limit), last=page.at(-1);
    const original=isV6&&voiceId.startsWith('voice_asmr_')?this.#db.prepare(
      "SELECT 1 FROM voice_library_sample_revisions WHERE sample_id=? AND revision=1 AND language='ja' AND reference_text GLOB '[[]ASMR原声·喘息拟声]*'"):null;
    const items=page.map(({id,...sample})=>{
      if (id===legacyId) {
        const bytes=this.librarySampleAudio(voiceId,legacyId,1);
        sample.audioDigest=createHash('sha256').update(bytes).digest('hex');
      }
      return {...sample,track:sampleTrack(sample.language),isDefault:!!sample.isDefault,
        ...(sample.language==='ja'&&original?.get(id)?{breathClip:true}:{})};
    });
    return {items,nextCursor:rows.length>limit && last ? libraryEncode('samples-view',voiceId,last.createdAt,last.id) : null};
  }
  /** Only known sample revisions under the voice sources root may be auditioned. */
  librarySampleAudio(voiceId:string,sampleId:string,revision:number,allowUnready=false):Buffer {
    if (!token.test(voiceId)||!token.test(sampleId)||!Number.isSafeInteger(revision)||revision<1) throw new Error('voice-library-invalid');
    const legacy=sampleId===`legacy_${hash(voiceId)}` && revision===1;
    let expected:string|undefined, relativePath:string;
    if (legacy) {
      if (voiceId.startsWith('voice_asmr_')||voiceId.includes(':')||/[.]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(voiceId)) throw new Error('voice-library-reference-missing');
      if (!this.#db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(voiceId)) throw new Error('voice-library-reference-missing');
      relativePath=`${voiceId}.wav`;
    } else {
      if (![6,7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version))) throw new Error('voice-library-reference-missing');
      const sample=this.libraryStore().getSampleRevision(sampleId,revision);
      if (!sample || sample.voiceId!==voiceId || !allowUnready && sample.status!=='ready') throw new Error('voice-library-reference-missing');
      expected=sample.audioDigest;
      if(!/^[a-f0-9]{64}$/.test(expected))throw Error('voice-library-reference-missing');
      relativePath=join('library',`${expected}.wav`);
    }
    try {
      const sourceRoot=join(this.#root,'sources'), rootInfo=lstatSync(sourceRoot);
      if (!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||relative(sourceRoot,realpathSync.native(sourceRoot))!=='') throw 0;
      const canonicalRoot=realpathSync(sourceRoot), path=join(sourceRoot,relativePath);
      if (!legacy && (lstatSync(join(sourceRoot,'library')).isSymbolicLink() || !lstatSync(join(sourceRoot,'library')).isDirectory())) throw 0;
      const info=lstatSync(path); if(!info.isFile()||info.isSymbolicLink()||info.size>10*1024*1024) throw 0;
      const canonical=realpathSync(path), pathRelative=relative(canonicalRoot,canonical);
      if(!pathRelative||pathRelative==='..'||pathRelative.startsWith('..'+sep)||isAbsolute(pathRelative)) throw 0;
      const bytes=readFileSync(canonical);
      if(!validWav(bytes) || expected && createHash('sha256').update(bytes).digest('hex')!==expected) throw 0;
      return bytes;
    } catch { throw new Error('voice-library-reference-missing'); }
  }
  /** Preview and pre-V8 synthesis must not race a mutable compatibility copy. */
  asmrDefaultReference(voiceId:string){
    if(!voiceId.startsWith('voice_asmr_'))return null;
    const id=this.#db.prepare('SELECT sample_id FROM voice_library_defaults WHERE voice_id=?').get(voiceId)?.sample_id;
    const sample=typeof id==='string'?this.libraryStore().currentSample(id):null;
    if(!sample||sample.voiceId!==voiceId||sample.language!=='zh-CN'||sample.status!=='ready'||!sample.referenceText.trim())
      throw Error('voice-render-v10-no-reference');
    this.librarySampleAudio(voiceId,sample.sampleId,sample.revision);
    return {referencePath:join(this.#root,'sources','library',sample.audioDigest+'.wav'),referenceText:sample.referenceText};
  }
  packs() { return this.#db.prepare('SELECT p.id,p.name,p.reference_text AS referenceText,p.created_at AS createdAt,p.default_delivery AS defaultDelivery,r.model_id AS rvcModelId FROM voice_packs p LEFT JOIN voice_rvc_bindings r ON r.voice_id=p.id ORDER BY p.created_at DESC').all(); }
  setPackDelivery(voiceId: string, delivery: VoiceDelivery) {
    if (!token.test(voiceId) || !VOICE_DELIVERIES.includes(delivery)) throw new Error('voice-delivery-invalid');
    if (!this.#db.prepare('UPDATE voice_packs SET default_delivery=? WHERE id=?').run(delivery,voiceId).changes) {
      if(voiceId===TTS_BASE||voiceId.startsWith('tts_rvc_')||!this.libraryProfileExists(voiceId))throw new Error('voice-pack-missing');
      const draft=this.#db.prepare('SELECT id,name,created_at AS createdAt FROM voice_library_drafts WHERE id=?').get(voiceId);
      if(!draft)throw new Error('voice-pack-missing');
      this.#db.prepare('INSERT OR REPLACE INTO voice_preferences VALUES(?,?)').run('delivery:'+voiceId,JSON.stringify(delivery));
      const binding=this.#db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId);
      return {...draft,referenceText:'',defaultDelivery:delivery,rvcModelId:binding?String(binding.model_id):null,isDraft:true};
    }
    return this.packs().find(pack => pack.id === voiceId);
  }
  /** Host must establish the registered model is trusted and current before calling. */
  setPackRvc(voiceId: string, modelId: string | null) {
    if (!token.test(voiceId) || (modelId !== null && !/^rvc_[a-f0-9]{64}$/u.test(modelId))) throw new Error('voice-rvc-invalid');
    if (voiceId.startsWith('tts_rvc_')||!this.libraryProfileExists(voiceId)) throw new Error('voice-pack-missing');
    if (modelId === null) this.#db.prepare('DELETE FROM voice_rvc_bindings WHERE voice_id=?').run(voiceId);
    else this.#db.prepare('INSERT INTO voice_rvc_bindings VALUES (?,?) ON CONFLICT(voice_id) DO UPDATE SET model_id=excluded.model_id').run(voiceId,modelId);
    if(voiceId===TTS_BASE)return {id:voiceId,name:'中文底音',createdAt:0,referenceText:'',defaultDelivery:'neutral',rvcModelId:modelId};
    const pack=this.packs().find((item: any) => item.id === voiceId);if(pack)return pack;
    const draft=this.#db.prepare('SELECT id,name,created_at AS createdAt FROM voice_library_drafts WHERE id=?').get(voiceId) as {id:string;name:string;createdAt:number}|undefined;
    return draft?{...draft,referenceText:'',defaultDelivery:this.libraryStore().draftDelivery(voiceId),rvcModelId:modelId,isDraft:true}:undefined;
  }
  importPack(input: { name: string; audioBase64: string; referenceText: string }) {
    // Empty text explicitly selects transcript-free reference cloning. A translated
    // subtitle must never be treated as a verbatim prompt transcript.
    if (typeof input?.name !== 'string' || !input.name.trim() || input.name.length > 100 || typeof input.referenceText !== 'string' || input.referenceText.length > 2000 || typeof input.audioBase64 !== 'string' || input.audioBase64.length > 14_000_000 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(input.audioBase64)) throw new Error('voice-pack-invalid');
    const data = Buffer.from(input.audioBase64, 'base64'); if (!validWav(data)) throw new Error('voice-wav-invalid');
    const id = uid('voice'); const path = join(this.#root, 'sources', `${id}.wav`); const now = Date.now();
    writeFileSync(path, data, { flag: 'wx' });
    try { this.#db.prepare('INSERT INTO voice_packs(id,name,reference_text,created_at) VALUES (?,?,?,?)').run(id, input.name.trim(), input.referenceText.trim(), now); }
    catch (error) { unlinkSync(path); throw error; }
    return { id, name: input.name.trim(), referenceText: input.referenceText.trim(), defaultDelivery:'neutral' as const, createdAt: now };
  }
  // Numeric offsets only. A selected paragraph may span several render files.
  #scriptOffsets(row:any):{screenplayParagraphs?:number[];performance?:Performance;segmentLengths?:number[]} {
    if (!row?.source_digest?.startsWith('screenplay:v1:') || !row.cast_json) return {};
    try {
      const cast:VoiceCast & {playbackOnly?:true;segmentLengths?:number[]}=JSON.parse(row.cast_json);
      const selection=cast.selection===undefined?undefined:normalizeVoiceSelection(cast.selection);
      if(selection && selection.digest!==row.source_digest)return {};
      const screenplayParagraphs=selection?.paragraphs;
      if(cast.playbackOnly)return {screenplayParagraphs,performance:cast.performance,segmentLengths:cast.segmentLengths};
      if(row.render_version!==10 || !row.plan_json || hash(row.plan_json)!==row.plan_digest)
        return {screenplayParagraphs,...(cast.performance?{performance:cast.performance}:{})};
      const groups=deriveRenderV10Groups(JSON.parse(row.plan_json),cast,row.voice_id);
      return {screenplayParagraphs,...(cast.performance?{performance:cast.performance}:{}),segmentLengths:groups.flatMap(g=>g.segments.map(s=>s.text.replace(/\s/g,'').length))};
    } catch { return {}; }
  }
  #job(row: any) { let planMetadata: VoicePlan['metadata'];let expressionPlanned=false;let renderFallbacks:string[]|undefined;
    try {
      if(row?.plan_json&&hash(row.plan_json)===row.plan_digest){
        const plan=JSON.parse(row.plan_json);planMetadata=plan.metadata;
        expressionPlanned=(row.render_version===9||row.render_version===10)&&plan.version===2&&Array.isArray(plan.spans)&&plan.spans.length>0;
        if(row.render_version===10&&expressionPlanned){
          const fallback=this.#db.prepare(`SELECT p.route FROM voice_reading_renders r
            JOIN json_each(r.plan_keys_json) k JOIN voice_reading_plans p ON p.plan_key=k.value
            WHERE r.job_id=? AND p.route LIKE 'rules:voice-director-%' LIMIT 1`).get(row.id);
          if(typeof fallback?.route==='string'){
            expressionPlanned=false;
            planMetadata={requested:'model',used:'rules',fallbackReason:fallback.route.slice(6)};
          }
        }
      }
    } catch { /* never expose a malformed persisted plan */ }
    try{if(row?.render_version===8||row?.render_version===9){const binding=this.#db.prepare('SELECT snapshot_json,snapshot_digest FROM voice_render_v8_bindings WHERE job_id=?').get(row.id) as {snapshot_json:string|null;snapshot_digest:string|null}|undefined;
      if(binding?.snapshot_json&&hash(binding.snapshot_json)===binding.snapshot_digest){const value=JSON.parse(binding.snapshot_json);if(Array.isArray(value.segments))renderFallbacks=[...new Set(value.segments.flatMap((s:{fallbackReasons?:unknown})=>Array.isArray(s.fallbackReasons)?s.fallbackReasons.filter((reason:unknown):reason is string=>typeof reason==='string'):[]))] as string[];}}}catch{/* malformed snapshot is not exposed */}
    const ready=row?.status==='ready'?this.#readyProgress(row):undefined;
    const referenceIssue=row?.status==='failed'?this.#referenceIssues.get(row.id):undefined;
    let paragraphs:number[]|undefined,playbackOnly=false;
    if(row?.cast_json){
      try{
        const cast=JSON.parse(row.cast_json);
        playbackOnly=cast.playbackOnly===true;
        if(cast.selection&&!row.source_digest?.startsWith('screenplay:v1:'))paragraphs=normalizeVoiceSelection(cast.selection).paragraphs;
      }catch{/* older and invalid selections have no segment attribution */}
    }
    const receipt = row && (Number.isSafeInteger(row.automatic_position) ? {position:row.automatic_position} : this.#db.prepare('SELECT position FROM voice_auto_receipts WHERE job_id=? AND session_id=? AND partition=? ORDER BY position LIMIT 1').get(row.id,row.session_id,row.partition)) as {position:number}|undefined; return row && { id: row.id, sessionId: row.session_id, partition: row.partition, messageId: row.message_id, voiceId: row.voice_id, status: row.status,
    progress:ready??(row.status==='running'&&this.#leading.id===row.id?this.#live:
      row.status==='queued'?{phase:'planning' as const,completedSegments:0,totalSegments:0}:undefined),
    readySegments:row.status==='running'?(this.#leading.id===row.id?this.#leading.count:0):
      ready?.completedSegments??0,
    ...(paragraphs?{paragraphs}:{}),...(referenceIssue?{referenceIssue}:{}),
    renderVersion: row.render_version,
    ...(playbackOnly?{playbackOnly:true as const}:{}),
    ...(row.cast_json?.includes('"ttsDigest":')?{externalTts:true}:{}),
    ...(row.source_digest?.startsWith('screenplay:v1:') ? {screenplayDigest:row.source_digest,...this.#scriptOffsets(row)} : {}),
    ...(row.render_version===10?{expressionResult:'unverified' as const}:{}),
    ...(expressionPlanned?{expressionPlanned:true}:{}),
    ...(renderFallbacks?.length?{renderFallbacks}:{}),
    ...(planMetadata ? { planMode: planMetadata.used, ...(planMetadata.fallbackReason ? { planFallbackReason: planMetadata.fallbackReason } : {}) } : {}),
    automatic: !!receipt, ...(receipt ? { automaticPosition: receipt.position } : {}),
    ...(row.asset_id ? { assetId: row.asset_id } : {}), ...(row.error_code ? { errorCode: row.error_code } : {}), createdAt: row.created_at, updatedAt: row.updated_at }; }
  #readyProgress(row:any):Progress{
    const n=Number(this.#db.prepare('SELECT count(*) AS n FROM voice_segments WHERE job_id=?').get(row.id)?.n);
    return {phase:'ready',completedSegments:n,totalSegments:n};
  }
  async segmentAudio(id:string,index:number){
    if(!token.test(id)||id.includes(':')||!Number.isSafeInteger(index)||index<0)throw new Error('voice-segment-invalid');
    const row=this.#db.prepare("SELECT * FROM voice_jobs WHERE id=? AND status IN ('running','ready')").get(id);
    if(!row||row.status==='running'&&(this.#leading.id!==id||index>=this.#leading.count))throw new Error('voice-segment-missing');
    const current=await this.#readSource(row);
    if(!current||current.digest!==row.source_digest||current.epoch!==row.epoch||this.#closed||
      this.#host.admit&&!this.#host.admit(String(row.session_id),row.partition as Partition,current))throw new Error('voice-source-stale');
    const live=this.#db.prepare("SELECT status FROM voice_jobs WHERE id=? AND status IN ('running','ready')").get(id);
    if(!live)throw Error('voice-source-stale');
    if(live.status==='running' && (this.#leading.id!==id||index>=this.#leading.count))throw Error('voice-segment-missing');
    const saved=this.#db.prepare('SELECT * FROM voice_segments WHERE job_id=? AND segment_index=?').get(id,index);
    if(!saved||!/^[a-f0-9]{64}$/.test(String(saved.text_digest))||saved.filename!==id+'-segment-'+index+'-'+String(saved.text_digest).slice(0,16)+'.wav')throw new Error('voice-segment-missing');
    const renders=join(this.#root,'renders'),file=join(renders,saved.filename),info=lstatSync(file);
    if(lstatSync(this.#root).isSymbolicLink()||lstatSync(renders).isSymbolicLink()||
      !info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size<44||info.size>10*1024*1024||
      realpathSync(file)!==join(realpathSync(this.#root),'renders',saved.filename))throw new Error('voice-segment-invalid');
    const wav=readFileSync(file);
    if(!validWav(wav)||hash(wav.toString('base64'))!==saved.audio_digest)throw new Error('voice-segment-invalid');
    // Validate chunk boundaries, sample format, frame alignment and finite floats
    // even while the final join is still pending.
    joinVoiceWav([wav]);
    return wav;
  }
  async promoteZh(id:string,index:number,assertAdmission:()=>void=()=>{}){
    const lease=this.#host.snapshotGate?.beginMutation();
    try{
      assertAdmission();
      const wav=await this.segmentAudio(id,index);
      const row=this.#db.prepare("SELECT * FROM voice_jobs WHERE id=? AND status='ready' AND render_version=10").get(id) as any;
      const {format}=readVoiceWavChunks(wav);
      if(!row||format.readUInt16LE(2)!==1||format.readUInt32LE(4)!==24000)throw new Error('voice-segment-invalid');
      const fixed=loadVerifiedRenderV10(this.#db,id);
      const expected=segmentKeyV10(fixed.digest,index,fixed.snapshot.modelDigest);
      const audioDigest=hash(wav.toString('base64'));
      const stillReady=()=>this.#db.prepare("SELECT 1 FROM voice_segments s JOIN voice_jobs j ON j.id=s.job_id WHERE j.id=? AND j.status='ready' AND j.asset_id=? AND s.segment_index=? AND s.text_digest=? AND s.audio_digest=?")
        .get(id,row.asset_id,index,expected,audioDigest);
      if(!stillReady())throw new Error('voice-segment-invalid');
      const group=deriveRenderV10Groups(JSON.parse(row.plan_json),JSON.parse(row.cast_json),row.voice_id).find(g=>g.segments.some(s=>s.index===index));
      const segment=group?.segments.find(s=>s.index===index);
      const pos=fixed.snapshot.groups.findIndex(g=>g.segments.some(s=>s.index===index));
      const chosen=fixed.snapshot.selections[pos];
      if(!group||!segment||group.rvcModelId||group.languageMode!=='ja-to-zh'||!chosen||fixed.snapshot.groups[pos]?.voiceId!==group.voiceId||
        sourceLanguage(this.libraryStore().getSampleRevision(chosen.sampleId,fixed.snapshot.groups[pos]!.candidates.find(c=>c.sampleId===chosen.sampleId)!.revision)?.language??null)!=='ja')throw new Error('voice-ja-required');
      const assets=await VoiceLibraryAssets.open(join(this.#root,'..'));
      assertAdmission();
      const asset=await assets.publishWav(wav);
      const current=await this.#readSource(row);
      lease?.assert();assertAdmission();
      if(this.#closed||!current||current.digest!==row.source_digest||current.epoch!==row.epoch||
        this.#host.admit&&!this.#host.admit(row.session_id,row.partition,current)||!stillReady())throw new Error('voice-source-stale');
      const prior=this.#db.prepare("SELECT s.id,r.revision FROM voice_library_samples s JOIN voice_library_sample_revisions r ON s.id=r.sample_id WHERE s.voice_id=? AND r.audio_digest=? AND r.language='zh-x-refined'").get(group.voiceId,asset.digest);
      if(prior)return this.libraryStore().getSampleRevision(String(prior.id),Number(prior.revision));
      return this.libraryStore().addSample({voiceId:group.voiceId,referenceText:segment.text,audioDigest:asset.digest,language:'zh-x-refined',emotion:group.target.targetEmotion,delivery:group.target.targetDelivery,status:'ready',isDefault:false});
    }finally{lease?.release();}
  }
  playbackTimeline(id:string){
    const t=readVoicePlaybackTimeline(this.#db,id);
    if(t)validateVoicePlaybackTimeline(this.#db,t);
    return t;
  }
  job(id: string) { if (!token.test(id)) return null; return this.#job(this.#db.prepare('SELECT * FROM voice_jobs WHERE id=?').get(id)) ?? null; }
  jobs(sessionId: string, partition: Partition, messageId?:number) {
    if (!token.test(sessionId) || !validPartition(partition)) throw new Error('voice-request-invalid');
    if(messageId!==undefined&&(!Number.isSafeInteger(messageId)||messageId<1))throw Error('voice-request-invalid');
    if(messageId!==undefined)return this.#db.prepare("SELECT * FROM voice_jobs WHERE session_id=? AND partition=? AND message_id=? AND source_digest LIKE 'screenplay:v1:%' ORDER BY created_at DESC,rowid DESC LIMIT 100").all(sessionId,partition,messageId).map(row=>this.#job(row));
    return this.#db.prepare('SELECT * FROM voice_jobs WHERE session_id=? AND partition=? ORDER BY created_at DESC LIMIT 100').all(sessionId, partition).map(row => this.#job(row));
  }
  automaticJobs(sessionId: string, partition: Partition, after = 0, limit = 100) {
    if (!token.test(sessionId) || !validPartition(partition) || !Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('voice-request-invalid');
    return this.#db.prepare('SELECT j.*,r.position AS automatic_position FROM voice_auto_receipts r JOIN voice_jobs j ON j.id=r.job_id AND j.session_id=r.session_id AND j.partition=r.partition WHERE r.session_id=? AND r.partition=? AND r.position>? ORDER BY r.position ASC LIMIT ?').all(sessionId, partition, after, limit).map(row => this.#job(row));
  }
  #screenplaySource(input:VoiceSourceRequest, base:VoiceSource):VoiceSource {
    const scene = this.#host.screenplay?.(input.sessionId,input.partition,input.messageId);
    if (!scene || scene.sourceDigest !== base.digest || (input.screenplay && (
      input.screenplay.sourceDigest !== base.digest || input.screenplay.revision !== scene.revision)))
      throw new Error('voice-source-stale');
    return {kind:base.kind, epoch:base.epoch, ...projectScreenplay(scene)};
  }
  async #requestSource(input:VoiceSourceRequest, automatic=false):Promise<VoiceSource|null> {
    if (automatic && input.screenplay) throw new Error('voice-request-invalid');
    const source = await (!automatic && this.#host.manualSource ? this.#host.manualSource(input.sessionId,input.partition,input.messageId)
      : this.#host.source(input.sessionId,input.partition,input.messageId));
    return source && input.screenplay ? this.#screenplaySource(input,source) : source;
  }
  async preview(input: VoiceSourceRequest) {
    if (!token.test(input.sessionId) || !validPartition(input.partition) || !Number.isSafeInteger(input.messageId) || input.messageId < 0) throw new Error('voice-request-invalid');
    const source = await this.#requestSource(input);
    if (!source || this.#closed || this.#host.admit && !this.#host.admit(input.sessionId,input.partition,source)) throw new Error('voice-source-unavailable');
    const plan = await projectVoice(source,source.screenplay ? this.#host.cast?.(input.sessionId,input.partition).characters ?? [] : []);
    const current = await this.#requestSource(input);
    if (!current || current.digest !== source.digest || current.epoch !== source.epoch || this.#closed
      || this.#host.admit && !this.#host.admit(input.sessionId,input.partition,current)) throw new Error('voice-source-unavailable');
    return {digest:source.digest,paragraphs:voiceParagraphs(plan.text).map(({index,text}) => {
      const line = source.screenplay?.lines[index];
      return {index,text,...(line ? {speaker:line.speaker ?? '旁白',unresolved:plan.spans[index]!.uncertain} : {})};
    })};
  }
  async submit(input: VoiceSubmission, automatic?: { position: number; isCurrent: () => boolean }) {
    const base=this.#base();
    if(!input||typeof input.voiceId!=='string')throw Error('voice-request-invalid');
    if(base)input={...input,voiceId:canonicalVoiceId(input.voiceId),renderVersion:10};
    if (automatic && input?.screenplay) throw new Error('voice-request-invalid');
    if(input?.renderVersion!==undefined && input.renderVersion!==8 && input.renderVersion!==9 && input.renderVersion!==10) throw new Error('voice-request-invalid');
    if(input?.renderVersion===undefined) return this.#host.snapshotGate
      ?this.#host.snapshotGate.runMutation(async lease=>this.#submit(input,automatic,lease)):this.#submit(input,automatic);
    if(!this.#host.snapshotGate || (!base&&!this.#host.renderV8)) throw new Error('voice-render-v8-unavailable');
    if(input.renderVersion===10){
      if((base?!this.#host.synthesizeBase:(!this.#host.synthesizeTrial||this.#host.renderV8?.engine!=='voicestudio-omnivoice'))||(!input.screenplay&&!this.#host.planV2))throw new Error('voice-render-v10-unavailable');
      // Upgrade only on explicit v10 admission, while all voice mutations and
      // snapshot capture are excluded. A failed intermediate step can resume.
      if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)!==VOICE_READING_SCHEMA_VERSION){
        const lease=this.#host.snapshotGate.beginCapture();
        try{lease.assert();migrateVoiceLibrary(this.#db);migrateRenderV8(this.#db);migrateTrialLibrary(this.#db);
          if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)===8)migrateReferenceFeedback(this.#db);
          if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)===VOICE_READING_SCHEMA_VERSION-1)migrateReadingCache(this.#db);
          lease.assert();}finally{lease.release();}
      }
    }
    return this.#host.snapshotGate.runMutation(async lease=>this.#submit(input,automatic,lease));
  }
  async #submit(input: VoiceSubmission, automatic?: { position: number; isCurrent: () => boolean }, lease?:{assert():void}) {
    if (!input || !token.test(input.sessionId) || !validPartition(input.partition) || !Number.isSafeInteger(input.messageId) || input.messageId < 0 || !token.test(input.voiceId)) throw new Error('voice-request-invalid');
    if (automatic && (!Number.isSafeInteger(automatic.position) || automatic.position < 1 || typeof automatic.isCurrent !== 'function')) throw new Error('voice-request-invalid');
    if (!(input.renderVersion===10?this.libraryProfileExists(input.voiceId):this.#db.prepare('SELECT id FROM voice_packs WHERE id=?').get(input.voiceId))) throw new Error('voice-pack-missing');
    if(input.voiceId.startsWith('voice_asmr_')&&!this.libraryProfileCanRender(input.voiceId))throw Error('voice-render-v10-no-reference');
    const admittedEngine=this.#base()?.modelDigest, release=this.#cosyRelease;
    const source = await this.#requestSource(input,!!automatic);
    if (!source || !source.text || !source.digest || !Number.isSafeInteger(source.epoch)) throw new Error('voice-source-unavailable');
    const sourceKind = source.kind ?? 'accepted';
    if (!['accepted','manual-legacy'].includes(sourceKind) || automatic && sourceKind !== 'accepted') throw new Error('voice-source-unavailable');
    const selection = input.selection === undefined ? undefined : normalizeVoiceSelection(input.selection);
    if(input.performance!==undefined&&(!isPerformance(input.performance)||input.renderVersion!==10||!source.screenplay||selection?.paragraphs.length!==1))throw Error('voice-request-invalid');
    if(input.forceNew&&(input.renderVersion!==10||automatic))throw Error('voice-request-invalid');
    if (selection) {
      if (automatic) throw new Error('voice-selection-invalid');
      if (selection.digest !== source.digest) throw new Error('voice-source-stale');
      selectVoiceParagraphs(await projectVoice(source,[]),selection);
    }
    if (this.#closed || (this.#host.admit && !this.#host.admit(input.sessionId, input.partition, source)) || (automatic && !automatic.isCurrent())) throw new Error('voice-source-unavailable');
    const cast = await this.#assembleCast(input, selection);
    const castJson = JSON.stringify(cast), baseCastDigest = hash(castJson);
    const config=this.#base()??this.#host.renderV8;
    if(!config&&input.renderVersion===10)throw Error('voice-render-v10-unavailable');
    // A stable index decides replay before any GPU probe. The same selection and
    // settings return the existing job instead of paying for a second analysis.
    const reading = input.renderVersion===10 ? await this.#readingPlan(input, cast, source, selection) : null;
    if(reading){
      const old=readReadingRender(this.#db,reading.renderKey);
      if(old?.state==='ready'&&old.sourceDigest===source.digest&&old.assetId&&!mixAvailable(this.#root,old.assetId))
        await this.#ensureMix(old.jobId,old.assetId);
    }
    if (source.screenplay) {
      const current=await this.#requestSource(input);
      if(!current||current.digest!==source.digest||current.epoch!==source.epoch)throw new Error('voice-source-stale');
    }
    if(this.#closed||this.#host.admit&&!this.#host.admit(input.sessionId,input.partition,source)||automatic&&!automatic.isCurrent())throw new Error('voice-source-unavailable');
    if(admittedEngine!==cast.ttsDigest||admittedEngine!==this.#base()?.modelDigest)throw Error('voice-tts-config-changed');
    const replay = reading ? this.#readingReplay(input, source, reading, automatic) : null;
    if (replay&&!(input.forceNew&&replay.status==='ready')) return replay;
    let frozen:Awaited<ReturnType<typeof prepareRenderV8>>|undefined;
    if(input.renderVersion===8||input.renderVersion===9) {
      if(!lease||!config||!('instructionVersion' in config)||![7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)))throw new Error('voice-render-v8-unavailable');
      const assets=await VoiceLibraryAssets.open(join(this.#root,'..'));
      const voiceIds = [...new Set([input.voiceId,...cast.bindings.map(binding => binding.voiceId)])];
      frozen=await prepareRenderV8({db:this.#db,assets,voiceIds,model:{engine:`${config.engine}:${config.engineVersion}`,modelDigest:config.modelDigest,instructionVersion:config.instructionVersion,selectorVersion:config.selectorVersion,renderVersion:8},
        readLegacy:voiceId=>this.librarySampleAudio(voiceId,`legacy_${hash(voiceId)}`,1),assertBarrier:()=>lease.assert()});
      const current=await this.#requestSource(input,!!automatic);
      if(!current||current.digest!==source.digest||current.epoch!==source.epoch||(current.kind??'accepted')!==sourceKind)throw new Error('voice-source-stale');
      lease.assert();
      const latest=this.#activeCast(input.sessionId,input.partition);
      const latestIds=[...new Set([input.voiceId,...latest.bindings.map(b=>b.voiceId)])];
      const latestRvc=latestIds.flatMap(voiceId=>{const value=this.#db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId) as {model_id:string}|undefined;return value?[{voiceId,modelId:value.model_id}]:[];});
      const latestDelivery=latestIds.flatMap(voiceId=>{const value=this.#db.prepare('SELECT default_delivery FROM voice_packs WHERE id=?').get(voiceId) as {default_delivery:VoiceDelivery}|undefined;return value&&value.default_delivery!=='neutral'?[{voiceId,delivery:value.default_delivery}]:[];});
      const latestCast=this.#normalizeCast({characters:latest.characters,bindings:latest.bindings,...(latestRvc.length?{rvcBindings:latestRvc}:{}),...(latestDelivery.length?{deliveryBindings:latestDelivery}:{}),...(selection?{selection}:{})});
      if(JSON.stringify(latestCast)!==castJson)throw new Error('voice-cast-stale');
    }
    if(admittedEngine!==this.#base()?.modelDigest)throw Error('voice-tts-config-changed');
    const id = uid('vjob'); const now = Date.now();
    const castDigest = input.renderVersion===10 ? hash(JSON.stringify({baseCastDigest,renderVersion:10,modelDigest:config!.modelDigest,engine:config!.engine,engineVersion:config!.engineVersion,attemptId:id}))
      : frozen ? hash(JSON.stringify({baseCastDigest,libraryDigest:frozen.libraryDigest,renderDigest:frozen.renderDigest})) : this.#host.legacyEngineIdentity ? hash(JSON.stringify({baseCastDigest,legacyEngineIdentity:this.#host.legacyEngineIdentity})) : baseCastDigest;
    const renderVersion=input.renderVersion===10?10:frozen ? input.renderVersion! : VOICE_RENDER_VERSION;
    let row: any;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#closed || (this.#host.admit && !this.#host.admit(input.sessionId,input.partition,source)) || (automatic && !automatic.isCurrent())) throw new Error('voice-source-unavailable');
      const receipt = automatic && this.#db.prepare('SELECT job_id FROM voice_auto_receipts WHERE session_id=? AND partition=? AND position=?').get(input.sessionId,input.partition,automatic.position) as {job_id:string}|undefined;
      if (receipt) {
        row = this.#db.prepare('SELECT * FROM voice_jobs WHERE id=? AND session_id=? AND partition=?').get(receipt.job_id,input.sessionId,input.partition);
        if (!row || row.message_id !== input.messageId) throw new Error('voice-auto-receipt-conflict');
      } else {
        // Two tabs can pass the read-only check together; the write fence decides.
        if (reading) {
          const hit = this.#readingHit(input, source, reading.renderKey);
          if (hit&&!(input.forceNew&&hit.status==='ready')) {
            if (automatic) this.#db.prepare('INSERT OR IGNORE INTO voice_auto_receipts(session_id,partition,position,job_id) VALUES(?,?,?,?)').run(input.sessionId,input.partition,automatic.position,hit.id);
            this.#db.exec('COMMIT'); return this.#job(hit);
          }
        }
        this.#db.prepare('INSERT OR IGNORE INTO voice_jobs(id,session_id,partition,message_id,voice_id,source_digest,epoch,status,created_at,updated_at,cast_json,cast_digest,source_kind,render_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,input.sessionId,input.partition,input.messageId,input.voiceId,source.digest,source.epoch,'queued',now,now,castJson,castDigest,sourceKind,renderVersion);
        row = this.#db.prepare('SELECT * FROM voice_jobs WHERE session_id=? AND partition=? AND message_id=? AND voice_id=? AND source_digest=? AND epoch=? AND cast_digest=? AND source_kind=? AND render_version=?').get(input.sessionId,input.partition,input.messageId,input.voiceId,source.digest,source.epoch,castDigest,sourceKind,renderVersion);
        if (!row) throw new Error('voice-job-write-failed');
        if(frozen)new RenderV8Store(this.#db).bindManifest({jobId:row.id,manifestId:frozen.manifestId,libraryDigest:frozen.libraryDigest,renderDigest:frozen.renderDigest});
        if (automatic) this.#db.prepare('INSERT INTO voice_auto_receipts(session_id,partition,position,job_id) VALUES(?,?,?,?)').run(input.sessionId,input.partition,automatic.position,row.id);
        if (reading) this.#claimReading(input, source, reading, row.id,input.forceNew);
        if(config?.engine==='cosyvoice_local'&&this.#cosyRelease&&release!==this.#cosyRelease){
          this.#mark(row.id,'waiting-runtime','voice-waiting-runtime');
          row.status='waiting-runtime';row.error_code='voice-waiting-runtime';
        }
      }
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    this.wake(); return this.#job(row);
  }
  /** One cast, computed from the host bindings exactly once per submit. */
  preference(scope:string,value?:unknown){
    if(!/^(global|session:(nsf|nsfw):[\w.:-]{1,200}|profile:[\w.:-]{1,200}|asmr:[\w.:-]{1,200})$/.test(scope))throw new Error('voice-request-invalid');
    if(value!==undefined){
      if(scope.startsWith('profile:')||scope.startsWith('asmr:')){
        if(scope.startsWith('profile:')&&!this.libraryProfileExists(scope.slice(8)))throw Error('voice-library-profile-missing');
        if(typeof value!=='boolean')throw new Error('voice-request-invalid');
      }else{
        const c=value as Casting;
        const mode=(m:unknown)=>m==='rvc_first'||m==='voicestudio_first';
        if(!c||typeof c!=='object'||Array.isArray(c)||(c.voiceMode!==undefined&&!mode(c.voiceMode))||
          c.baseVoiceId!==undefined&&(typeof c.baseVoiceId!=='string'||!token.test(c.baseVoiceId)||!this.libraryProfileCanRender(c.baseVoiceId))||
          c.characters!==undefined&&(!c.characters||typeof c.characters!=='object'||Array.isArray(c.characters)||Object.entries(c.characters).some(([k,m])=>!token.test(k)||!mode(m))))throw new Error('voice-request-invalid');
        value={voiceMode:c.voiceMode,baseVoiceId:c.baseVoiceId,characters:c.characters};
      }
      this.#db.prepare('INSERT OR REPLACE INTO voice_preferences VALUES(?,?)').run(scope,JSON.stringify(value));
    }
    return JSON.parse(String(this.#db.prepare('SELECT value FROM voice_preferences WHERE scope=?').get(scope)?.value??'null'));
  }
  casting(sessionId:string,partition:Partition):Casting{
    const global=this.preference('global'),local=this.preference('session:'+partition+':'+sessionId);
    return {...global,...local,characters:{...global?.characters,...local?.characters}};
  }
  async #assembleCast(input:VoiceSubmission,selection:VoiceSelection|undefined):Promise<VoiceCast>{
    const currentCast=this.#activeCast(input.sessionId,input.partition);
    const rawCast=input.performance?.solo?{...currentCast,bindings:[]}:currentCast;
    const settings:Casting=input.renderVersion===10?this.casting(input.sessionId,input.partition):{};
    const auto=rawCast.characters.filter(c=>!input.performance?.solo&&input.renderVersion===10&&!rawCast.bindings.some(b=>b.characterId===c.id)
      &&(settings.characters?.[c.id]??settings.voiceMode)==='rvc_first');
    const models=auto.length?await this.#host.rvcModels?.()??[]:[];
    const characterModels=auto.flatMap(c=>{
      const model=autoCastRvcForCharacter(c,models);
      return model?[{characterId:c.id,modelId:model.id}]:[];
    });
    const baseVoiceId=settings.baseVoiceId&&this.libraryProfileCanRender(settings.baseVoiceId)?settings.baseVoiceId:input.voiceId;
    const bindings=[...rawCast.bindings,...characterModels.map(({characterId})=>({characterId,voiceId:baseVoiceId}))];
    const ids=[...new Set([input.voiceId,...bindings.map(binding=>binding.voiceId)])];
    const rvcBindings=ids.flatMap(voiceId=>{
      if(voiceId.startsWith('tts_rvc_'))return [{voiceId,modelId:voiceId.slice(4)}];
      const entry=this.#db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId) as {model_id:string}|undefined;return entry?[{voiceId,modelId:entry.model_id}]:[];});
    const deliveryBindings=ids.flatMap(voiceId=>{
      const entry=this.#db.prepare('SELECT default_delivery FROM voice_packs WHERE id=?').get(voiceId);
      const delivery=(entry?.default_delivery as VoiceDelivery|undefined) ??
        (input.renderVersion===10&&!voiceId.startsWith('tts_')?this.libraryStore().draftDelivery(voiceId):'neutral');
      return delivery!=='neutral'&&VOICE_DELIVERIES.includes(delivery)?[{voiceId,delivery}]:[];
    });
    const base=this.#base();
    const referenceModes=input.renderVersion===10?ids.map(voiceId=>({voiceId,mode:base?'zh-to-zh' as const:this.profileLanguageMode(voiceId)})):undefined;
    return this.#normalizeCast({characters:rawCast.characters,bindings,performance:input.performance,...(base?{ttsDigest:base.modelDigest}:{}),...(this.#host.directorFallback&&input.renderVersion===10?{fastFirst:true as const}:{}),...(characterModels.length?{characterModels,baseVoiceId}:{} ),...(rvcBindings.length?{rvcBindings}:{}),...(deliveryBindings.length?{deliveryBindings,...(input.renderVersion===10?{profileDefaults:true as const}:{})}:{}),
      // Only prose may infer that an unidentified quote carries over the
      // previous character. A screenplay already assigns each speaker.
      ...(referenceModes?{referenceModes,...(!input.screenplay?{continuousReading:true as const}:{})}:{}),
      ...(selection?{selection}:{})},input.renderVersion===10);
  }
  /** Stable per-paragraph keys for this selection. Null until the database can
   * hold the index, so nothing silently degrades to a partial key. */
  async #readingPlan(input:{sessionId:string;partition:Partition;messageId:number;voiceId:string},cast:VoiceCast,source:VoiceSource,
    selection:VoiceSelection|undefined,full?:VoicePlan):Promise<ReadingPlanContext|null>{
    if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)!==VOICE_READING_SCHEMA_VERSION)return null;
    const projected=full??await projectVoice(source,cast.characters);
    const context=readingContext({sessionId:input.sessionId,partition:input.partition,messageId:input.messageId,sourceKind:source.kind??'accepted',revision:source.screenplay?.revision??0,
      ...(source.screenplay?{screenplayDigest:source.digest}:{}),
      text:projected.text,selected:selection?.paragraphs,characters:cast.characters});
    const priorSettings=readingSettingsDigest(cast,input.voiceId);
    const settings=cast.profileDefaults?hash('profile-defaults-v1:'+priorSettings):priorSettings;
    const baseSettings=cast.ttsDigest?hash(settings+cast.ttsDigest):settings;
    const settingsDigest=cast.performance?hash(baseSettings+JSON.stringify(cast.performance)):baseSettings;
    return {context,settingsDigest,renderKey:readingRenderKey(context.blocks.map(block=>block.planKey),settingsDigest),
      route:source.screenplay?'screenplay-expression-v1':projected.mode==='gal'?'gal-expression-v2':'director-expression-v2'};
  }
  /** A live pointer for the same source digest is the answer, before any GPU
   * probe. A pointer left behind by a dead job is released instead of blocking. */
  #readingHit(input:{sessionId:string;partition:Partition;messageId:number},source:VoiceSource,renderKey:string){
    const render=readReadingRender(this.#db,renderKey);
    if(!render||render.sourceDigest!==source.digest||!['ready','pending'].includes(render.state))return null;
    const row=this.#db.prepare('SELECT * FROM voice_jobs WHERE id=? AND session_id=? AND partition=? AND message_id=?')
      .get(render.jobId,input.sessionId,input.partition,input.messageId) as any;
    if(!row||row.epoch!==source.epoch||row.source_digest!==source.digest){
      this.#db.prepare("UPDATE voice_reading_renders SET state='failed',asset_id=NULL,asset_digest=NULL,duration_ms=NULL,error_code='voice-source-stale' WHERE render_key=? AND job_id=?").run(renderKey,render.jobId);
      return null;
    }
    if(!['queued','running','waiting-source','waiting-resource','waiting-runtime','ready'].includes(row.status)){
      if(render.state==='pending')failReadingRenderForJob(this.#db,render.jobId,'voice-reading-abandoned');
      return null;
    }
    if(render.state==='ready'&&(row.status!=='ready'||row.asset_id!==render.assetId||!row.asset_id||!mixAvailable(this.#root,row.asset_id))){
      this.#db.prepare("UPDATE voice_reading_renders SET state='failed',asset_id=NULL,asset_digest=NULL,duration_ms=NULL,error_code='voice-cache-unavailable' WHERE render_key=? AND job_id=?")
        .run(renderKey,render.jobId);
      return null;
    }
    if(render.state==='pending'&&row.status==='ready')return null;
    return row;
  }
  #readingReplay(input:{sessionId:string;partition:Partition;messageId:number},source:VoiceSource,reading:ReadingPlanContext,
    automatic?:{position:number;isCurrent:()=>boolean}){
    const row=this.#readingHit(input,source,reading.renderKey);
    if(!row)return null;
    if(automatic){
      this.#db.prepare('INSERT OR IGNORE INTO voice_auto_receipts(session_id,partition,position,job_id) VALUES(?,?,?,?)')
        .run(input.sessionId,input.partition,automatic.position,row.id);
      const linked=this.#db.prepare('SELECT job_id FROM voice_auto_receipts WHERE session_id=? AND partition=? AND position=?')
        .get(input.sessionId,input.partition,automatic.position) as {job_id:string}|undefined;
      if(linked?.job_id!==row.id)return null;
    }
    return this.#job(row);
  }
  #claimReading(input:{sessionId:string;partition:Partition;messageId:number},source:VoiceSource,reading:ReadingPlanContext,jobId:string,forceNew=false){
    if(forceNew)beginReadingRetake(this.#db,reading.renderKey,source.digest,source.screenplay?[]:reading.context.blocks.map(b=>b.planKey));
    claimReadingPlans(this.#db,reading.context.blocks.map(block=>({planKey:block.planKey,sessionId:input.sessionId,partition:input.partition,
      messageId:input.messageId,sourceKind:source.kind??'accepted',paragraphIndex:block.index,textDigest:block.textDigest,
      charactersDigest:reading.context.charactersDigest,revision:source.screenplay?.revision??0,jobId})));
    claimReadingRender(this.#db,{renderKey:reading.renderKey,sessionId:input.sessionId,partition:input.partition,messageId:input.messageId,
      sourceDigest:source.digest,planKeys:reading.context.blocks.map(block=>block.planKey),settingsDigest:reading.settingsDigest,jobId});
  }
  /** Analyse only the paragraphs that have no saved plan, in one director call,
   * then compose the whole selection. Existing paragraphs are never re-billed. */
  async #direct(row:any,text:string,args:Parameters<NonNullable<VoiceHost['planV2']>>[0],reading?:ReadingPlanContext){
    try{
      const candidate=await this.#host.planV2!(args);
      if(this.#host.directorFallback&&row.render_version===10&&!validateExpressionPlanV2(candidate,text,args.characters))
        throw Error('voice-director-invalid-output');
      return candidate;
    }
    catch(error){
      this.#abort?.signal.throwIfAborted();
      if(row.render_version!==10||!(error instanceof Error)||!/^voice-director-(invalid-output|output-limit|not-admitted|timeout|upstream-(503|499|failed|incomplete)|call-failed|unavailable)$/.test(error.message)
        ||(!this.#host.directorFallback&&error.message!=='voice-director-timeout'&&!this.job(row.id)?.automatic))throw error;
      console.warn('Voice Director fallback',error.message);
      if(reading)reading.route='rules:'+error.message;
      const spans=await planExplicitDialogue({text,characters:args.characters}) as Array<{start:number;end:number;characterId:string|null}>|null;
      return {version:2,text,spans:(spans??[{start:0,end:text.length,characterId:null}]).map(({start,end,characterId})=>({start,end,characterId,uncertain:false,emotion:null,delivery:null,pauseAfterMs:0}))};
    }
  }
  async #planFromReading(row:any,cast:VoiceCast,source:VoiceSource,reading:ReadingPlanContext):Promise<ExpressionPlanV2>{
    const blocks=reading.context.blocks;
    const keys=blocks.map(block=>block.planKey);
    let saved=readReadingPlans(this.#db,keys);
    const missing=blocks.filter(block=>!saved.has(block.planKey));
    if(missing.length){
      const missingText=missing.map(block=>block.text).join('\n\n');
      // Record "sent, outcome unknown" before the call: a crash, a restart or a
      // repeated click can never turn into a second implicit analysis.
      const indexes=missing.map(block=>block.index);
      this.#abort?.signal.throwIfAborted();
      if(!source.screenplay)markReadingDispatch(this.#db,missing.map(block=>block.planKey),row.id);
      const candidate=source.screenplay ? screenplayPlan(source.screenplay,cast.characters,indexes).v2
        : await this.#direct(row,missingText,{jobId:row.id,sessionId:row.session_id,partition:row.partition,source,characters:cast.characters,
          selection:{digest:source.digest,paragraphs:indexes}},reading);
      this.#abort?.signal.throwIfAborted();
      const validated=validateExpressionPlanV2(candidate,missingText,cast.characters);
      if(!validated)throw new Error('voice-expression-v2-unavailable');
      const sliced=sliceReadingPlan(validated,missing);
      this.#db.exec('BEGIN IMMEDIATE');
      try{
        for(const block of missing){
          const stored=sliced.get(block.planKey);
          if(!stored)throw new Error('voice-plan-invalid');
          const pauseAfterMs=source.screenplay?.lines[block.index]?.pauseAfterMs??stored.pauseAfterMs;
          saveReadingPlan(this.#db,{planKey:block.planKey,jobId:row.id,spans:stored.spans,pauseAfterMs,route:reading.route});
        }
        this.#db.exec('COMMIT');
      }catch(error){this.#db.exec('ROLLBACK');throw error;}
      saved=readReadingPlans(this.#db,keys);
    }
    const composed=composeReadingPlan(blocks,saved);
    const validated=validateExpressionPlanV2(composed,reading.context.text,cast.characters);
    if(!validated)throw new Error('voice-plan-invalid');
    return validated;
  }
  bindingSummary(voiceId:string){
    if(!this.libraryProfileExists(voiceId))return;
    if(voiceId.startsWith('tts_rvc_'))return {voiceName:this.#profileName(voiceId),rvcModelId:voiceId.slice(4)};
    const row=this.#db.prepare('SELECT model_id FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId);
    return {voiceName:this.#profileName(voiceId),rvcModelId:row?String(row.model_id):null};
  }
  #profileName(voiceId:string){
    if(voiceId===TTS_BASE)return '中文底音';
    if(voiceId.startsWith('tts_rvc_'))return 'RVC · '+voiceId.slice(8,16);
    const pack=this.#db.prepare('SELECT name FROM voice_packs WHERE id=?').get(voiceId) as {name:string}|undefined;
    if(pack)return pack.name;
    const draft=this.#db.prepare('SELECT name FROM voice_library_drafts WHERE id=?').get(voiceId) as {name:string}|undefined;
    return draft?.name??voiceId;
  }
  /** Who speaks in this selection and whether a voice is bound. Saved plans are
   * authoritative; missing paragraphs fall back to the local rules projection so
   * the hint is available before the first analysis. Never calls a model. */
  async #readingSpeakers(cast:VoiceCast,reading:ReadingPlanContext,saved:ReadonlyMap<string,{spans:Array<{characterId:string|null}>}>,screenplay?:VoiceScreenplay){
    const seen:string[]=[],ids=new Set<string>();
    const add=(id:string|null|undefined)=>{if(id===null||id===undefined||ids.has(id))return;ids.add(id);seen.push(id);};
    for(const block of reading.context.blocks){
      const plan=saved.get(block.planKey);
      for(const span of plan?.spans??[])add(span.characterId);
    }
    if(screenplay)for(const span of screenplayPlan(screenplay,cast.characters,reading.context.blocks.map(block=>block.index)).plan.spans)add(span.characterId);
    const estimated=!screenplay&&saved.size<reading.context.blocks.length;
    if(estimated){
      try{
        const projected=await planVoicePerformance({raw:reading.context.text,characters:cast.characters,planner:planExplicitDialogue,plannerMode:'rules'});
        for(const span of projected.spans)add(span.characterId);
      }catch{ /* the hint is best effort; an unreadable projection adds nothing */ }
    }
    const names=new Map(cast.characters.map(character=>[character.id,character.name]));
    const bound=new Map(cast.bindings.map(binding=>[binding.characterId,binding.voiceId]));
    const speaker=(id:string)=>{
      const voiceId=bound.get(id)??null;
      return {id:id==='@narrator'?'@narrator':id,name:id==='@narrator'?'旁白':names.get(id)??id,
        bound:voiceId!==null,voiceId,voiceName:voiceId?this.#profileName(voiceId):null};
    };
    // The narrator is always relevant: it is the default for unassigned spans.
    const ordered=['@narrator',...seen.filter(id=>id!=='@narrator')];
    return {speakers:ordered.map(speaker),speakersEstimated:estimated};
  }
  /** Read-only status for the reading button: zero model calls, zero GPU probe. */
  async readingStatus(input:VoiceSourceRequest & {voiceId:string;selection?:unknown;performance?:Performance}){
    if(input.voiceId==='__tts_base__')input={...input,voiceId:TTS_BASE};
    if(!token.test(input.sessionId)||!validPartition(input.partition)||!Number.isSafeInteger(input.messageId)||input.messageId<0
      ||!token.test(input.voiceId))throw new Error('voice-request-invalid');
    if(!this.libraryProfileExists(input.voiceId))throw new Error('voice-pack-missing');
    const selection=input.selection===undefined?undefined:normalizeVoiceSelection(input.selection);
    const source=await this.#requestSource(input);
    if(!source||!source.text)throw new Error('voice-source-unavailable');
    if(selection&&selection.digest!==source.digest)throw new Error('voice-source-stale');
    if(input.performance!==undefined&&(!isPerformance(input.performance)||!source.screenplay||selection?.paragraphs.length!==1))throw Error('voice-request-invalid');
    const cast=await this.#assembleCast({...input,renderVersion:10},selection);
    const reading=await this.#readingPlan(input,cast,source,selection);
    const paragraphs=reading?.context.blocks.map(block=>block.index)??selection?.paragraphs??[];
    if(!reading){
      const speakers=cast.ttsDigest?[{id:'@narrator',name:'旁白'},...cast.characters].map(({id,name})=>{
        const voiceId=cast.bindings.find(binding=>binding.characterId===id)?.voiceId??null;
        return {id,name,voiceId,bound:!!voiceId,voiceName:voiceId?this.#profileName(voiceId):null};
      }):[];
      return {state:'unavailable' as const,paragraphs,plansCached:0,planTotal:paragraphs.length,speakers,speakersEstimated:!!speakers.length};
    }
    const keys=reading.context.blocks.map(block=>block.planKey);
    const saved=readReadingPlans(this.#db,keys);
    const speakers=await this.#readingSpeakers(cast,reading,saved,source.screenplay);
    if(this.#closed||this.#host.admit&&!this.#host.admit(input.sessionId,input.partition,source))throw new Error('voice-source-stale');
    const fallbackParagraphs=reading.context.blocks.filter(b=>saved.get(b.planKey)?.route.startsWith('rules:voice-director-')).map(b=>b.index);
    const base={paragraphs,plansCached:saved.size,planTotal:keys.length,...(fallbackParagraphs.length?{fallbackParagraphs}:{}),
      fallbackVoiceId:input.voiceId,fallbackVoiceName:this.#profileName(input.voiceId),...speakers};
    const render=readReadingRender(this.#db,reading.renderKey);
    if(!render||render.sourceDigest!==source.digest)return {...base,state:'missing' as const};
    const row=this.#db.prepare('SELECT status,asset_id AS assetId FROM voice_jobs WHERE id=? AND session_id=? AND partition=? AND epoch=? AND source_digest=?')
      .get(render.jobId,input.sessionId,input.partition,source.epoch,source.digest) as {status:string;assetId:string|null}|undefined;
    if(!row)return {...base,state:'missing' as const};
    if(render.state==='ready'&&row.status==='ready'&&row.assetId&&row.assetId===render.assetId&&await this.#ensureMix(render.jobId,row.assetId))
      return {...base,state:'ready' as const,jobId:render.jobId,assetId:row.assetId};
    if(render.state==='pending'&&['queued','running','waiting-source','waiting-resource','waiting-runtime'].includes(row.status))
      return {...base,state:'pending' as const,jobId:render.jobId,status:row.status};
    return {...base,state:'missing' as const};
  }
  async #resolveV10Candidate(candidate:V10Candidate) {
    let referenceText=candidate.legacyReferenceText;
    if(referenceText===undefined){
      const sample=this.libraryStore().getSampleRevision(candidate.sampleId,candidate.revision);
      if(!sample||sample.voiceId!==candidate.voiceId||sample.audioDigest!==candidate.audioDigest)throw new Error('voice-render-v10-stale');
      referenceText=sample.referenceText;
    }
    if(hash(referenceText)!==candidate.referenceTextDigest)throw new Error('voice-render-v10-stale');
    const assets=await VoiceLibraryAssets.open(join(this.#root,'..'));
    return {referencePath:(await assets.verify(candidate.audioDigest)).path,referenceText};
  }
  #chineseQualityPolicy(modelDigest:string,assertCurrent:()=>void):V10QualityPolicy {
    const evaluated=new Map<string,readonly V10Candidate[]>();
    const select:V10QualityPolicy=async ({voiceId,languageMode,target,candidates,allowNeutral})=>{
      const refined=candidates.filter(c=>c.legacyReferenceText===undefined&&this.libraryStore().getSampleRevision(c.sampleId,c.revision)?.language==='zh-x-refined');
      if(refined.length)return refined;
      if(chineseQualityPolicy(languageMode,this.preference('profile:'+voiceId)===true)==='advisory')return candidates;
      // A legacy untranscribed pack can still use its existing native neutral voice.
      if(candidates.length===1&&candidates[0]?.legacyReferenceText==='')return candidates;
      if(languageMode==='zh-to-zh'){
        const chinese=candidates.filter(c=>c.legacyReferenceText===undefined&&sourceLanguage(this.libraryStore().getSampleRevision(c.sampleId,c.revision)?.language??null)==='zh');
        if(chinese.length)return chinese;
      }
      const {lookupChineseReferenceQuality:lookup,qualifyChineseReference:qualify}=this.#host;
      if(!lookup||!qualify)throw new Error('voice-chinese-quality-unavailable');
      const passed:V10Candidate[]=[],untested:V10Candidate[]=[];
      const key=(c:V10Candidate)=>({audioDigest:c.audioDigest,referenceTextDigest:c.referenceTextDigest,modelDigest,target,nativeWhisper:renderV10CandidateMode(this.#db,target,c,allowNeutral)==='native-whisper-v1'});
      for(const candidate of candidates){
        assertCurrent();
        const verdict=await lookup(key(candidate));
        if(verdict==='pass')passed.push(candidate);
        if(verdict==='unknown')untested.push(candidate);
      }
      // Keep an established reference available while introducing one more per reading.
      // On a cold library keep going past definitive failures to find a usable voice.
      const hadPass=passed.length>0;
      let unavailable=0;
      for(const candidate of untested){
        assertCurrent();
        const reference=await this.#resolveV10Candidate(candidate);
        const verdict=await qualify({...key(candidate),...reference},assertCurrent);
        assertCurrent();
        if(verdict==='pass'){passed.push(candidate);break;}
        if(hadPass)break;
        if(verdict==='unknown'&&await lookup(key(candidate))!=='inconclusive'&&++unavailable>=3)break;
      }
      assertCurrent();
      if(!passed.length&&unavailable)throw new Error('voice-chinese-quality-unavailable');
      return passed;
    };
    return async input=>{
      // Repeated turns by the same speaker use the same assessed pool in this job.
      const identity=hash(JSON.stringify([input.voiceId,input.languageMode,input.target,input.allowNeutral,input.candidates.map(c=>[c.sampleId,c.revision,c.audioDigest])]));
      const previous=evaluated.get(identity);
      if(previous)return previous;
      const selected=await select(input);
      evaluated.set(identity,selected);return selected;
    };
  }
  #normalizeCast(raw: VoiceCast,allowTrial=false): VoiceCast {
    if (!raw || !Array.isArray(raw.characters) || !Array.isArray(raw.bindings) || raw.characters.length > 256 || raw.bindings.length > 257) throw new Error('voice-cast-invalid');
    const ids = new Set<string>(), bound = new Set<string>();
    const characters = raw.characters.map(c => {
      if (!c || typeof c.id !== 'string' || !token.test(c.id) || ids.has(c.id) || typeof c.name !== 'string' || !c.name.trim() || c.name.length > 200 || (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.length > 32 || c.aliases.some(a => typeof a !== 'string' || !a.trim() || a.length > 200)))) throw new Error('voice-cast-invalid');
      ids.add(c.id); return { id:c.id, name:c.name, ...(c.aliases ? {aliases:[...c.aliases].sort()} : {}) };
    }).sort((a,b) => a.id.localeCompare(b.id));
    const bindings = raw.bindings.map(b => {
      if (!b || typeof b.characterId !== 'string' || (b.characterId !== '@narrator' && !ids.has(b.characterId)) || bound.has(b.characterId) || typeof b.voiceId !== 'string' || !token.test(b.voiceId) || !(allowTrial?this.libraryProfileExists(b.voiceId):this.#db.prepare('SELECT id FROM voice_packs WHERE id=?').get(b.voiceId))) throw new Error('voice-cast-invalid');
      bound.add(b.characterId); return {characterId:b.characterId,voiceId:b.voiceId};
    }).sort((a,b) => a.characterId.localeCompare(b.characterId));
    const rvcBindings = (raw.rvcBindings ?? []).map(b => {
      if (!b || !token.test(b.voiceId) || !/^rvc_[a-f0-9]{64}$/u.test(b.modelId) || !(allowTrial?this.libraryProfileExists(b.voiceId):this.#db.prepare('SELECT id FROM voice_packs WHERE id=?').get(b.voiceId))) throw new Error('voice-cast-invalid');
      return {voiceId:b.voiceId,modelId:b.modelId};
    }).sort((a,b) => a.voiceId.localeCompare(b.voiceId));
    if (new Set(rvcBindings.map(b => b.voiceId)).size !== rvcBindings.length) throw new Error('voice-cast-invalid');
    const deliveryBindings = (raw.deliveryBindings ?? []).map(b => {
      if (!b || !token.test(b.voiceId) || !VOICE_DELIVERIES.includes(b.delivery) || !(allowTrial?this.libraryProfileExists(b.voiceId):this.#db.prepare('SELECT id FROM voice_packs WHERE id=?').get(b.voiceId))) throw new Error('voice-cast-invalid');
      return {voiceId:b.voiceId,delivery:b.delivery};
    }).sort((a,b) => a.voiceId.localeCompare(b.voiceId));
    if (new Set(deliveryBindings.map(b => b.voiceId)).size !== deliveryBindings.length) throw new Error('voice-cast-invalid');
    if(raw.profileDefaults!==undefined&&(raw.profileDefaults!==true||!allowTrial||!deliveryBindings.length))throw new Error('voice-cast-invalid');
    const modes=raw.referenceModes;
    if(raw.continuousReading!==undefined&&(raw.continuousReading!==true||!allowTrial||!modes))throw new Error('voice-cast-invalid');
    if(modes!==undefined&&(!allowTrial||!Array.isArray(modes)||!modes.length||modes.length>258||
      modes.some(b=>!b||typeof b.voiceId!=='string'||!token.test(b.voiceId)||!['ja-to-zh','zh-to-zh'].includes(b.mode))||
      new Set(modes.map(b=>b.voiceId)).size!==modes.length))throw new Error('voice-cast-invalid');
    if(raw.characterModels?.some(m=>!ids.has(m.characterId)||!/^rvc_[a-f0-9]{64}$/.test(m.modelId)))throw new Error('voice-cast-invalid');
    if(raw.performance!==undefined&&(!allowTrial||!isPerformance(raw.performance)))throw Error('voice-cast-invalid');
    return {characters,bindings,...(raw.performance?{performance:raw.performance}:{}),...(raw.ttsDigest?{ttsDigest:raw.ttsDigest}:{}),...(raw.fastFirst?{fastFirst:true as const}:{}),...(raw.characterModels?.length?{characterModels:raw.characterModels,baseVoiceId:raw.baseVoiceId}:{}),...(rvcBindings.length ? {rvcBindings} : {}),...(deliveryBindings.length ? {deliveryBindings} : {}),
      ...(raw.profileDefaults?{profileDefaults:true as const}:{}),
      ...(raw.continuousReading===true?{continuousReading:true}:{}),
      ...(modes ? {referenceModes:modes.map(({voiceId,mode})=>({voiceId,mode})).sort((a,b)=>a.voiceId.localeCompare(b.voiceId))} : {}),
      ...(raw.selection === undefined ? {} : {selection:normalizeVoiceSelection(raw.selection)})};
  }
  retry(id: string) {
    if (!token.test(id)) throw new Error('voice-request-invalid');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const changed = this.#db.prepare("UPDATE voice_jobs SET status='queued',error_code=NULL,updated_at=? WHERE id=? AND status IN ('failed','cancelled','waiting-resource','waiting-runtime')").run(Date.now(), id);
      if (!changed.changes) throw new Error('voice-retry-unavailable');
      if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)===VOICE_READING_SCHEMA_VERSION){
        releaseReadingDispatch(this.#db,id);
        // Restore only claims still owned by this attempt. Never replace another
        // attempt's ready audio or reclaim a paragraph it is currently analyzing.
        this.#db.prepare("UPDATE voice_reading_plans SET state='claimed',dispatched_at=NULL,error_code=NULL WHERE job_id=? AND state='failed'").run(id);
        this.#db.prepare("UPDATE voice_reading_renders SET state='pending',error_code=NULL WHERE job_id=? AND state='failed'").run(id);
      }
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
    const job = this.job(id); this.wake(); return job;
  }
  /** Abort external requests immediately. Late local worker results are discarded.
   * Automatic jobs are owned by their own queue and cannot be cancelled here. */
  cancel(id: string) {
    if (!token.test(id)) throw new Error('voice-request-invalid');
    if (!this.#db.prepare('SELECT 1 FROM voice_jobs WHERE id=?').get(id)) throw new Error('voice-cancel-unavailable');
    if (this.#db.prepare('SELECT 1 FROM voice_auto_receipts WHERE job_id=? LIMIT 1').get(id)) throw new Error('voice-cancel-unavailable');
    const changed = this.#db.prepare(`UPDATE voice_jobs SET status='cancelled',error_code='voice-job-cancelled',updated_at=?
      WHERE id=? AND status IN ('queued','running','waiting-source','waiting-resource','waiting-runtime')`).run(Date.now(), id);
    if (!changed.changes) throw new Error('voice-cancel-unavailable');
    if(this.#leading.id===id)this.#abort?.abort();
    // Release our plan claims: a cancelled attempt must not block the paragraph.
    if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)===VOICE_READING_SCHEMA_VERSION)failReadingJob(this.#db,id,'voice-job-cancelled');
    return this.job(id);
  }
  async alternate(jobId:string,segmentIndex:number,eventId:string,assertAdmission:()=>void=()=>{}){
    if(!token.test(jobId)||!token.test(eventId)||!Number.isSafeInteger(segmentIndex)||segmentIndex<0||!this.#host.snapshotGate||!this.#host.renderV8||!this.#host.synthesizeTrial)throw new Error('voice-render-v10-alternate-invalid');
    if(typeof assertAdmission!=='function')throw new Error('voice-render-v10-alternate-invalid');
    return this.#host.snapshotGate.runMutation(async lease=>{
      assertAdmission();
      const newId=`vjob_alt_${hash(JSON.stringify([jobId,eventId]))}`,existing=this.#db.prepare('SELECT * FROM voice_jobs WHERE id=?').get(newId) as any;
      if(existing){const fixed=loadVerifiedRenderV10(this.#db,newId);if(fixed.snapshot.lineage?.sourceJobId!==jobId||fixed.snapshot.lineage.segmentIndex!==segmentIndex)throw new Error('voice-render-v10-alternate-conflict');
        const current=await this.#readSource(existing);lease.assert();assertAdmission();if(!current||current.digest!==existing.source_digest||current.epoch!==existing.epoch||this.#closed||this.#host.admit&&!this.#host.admit(existing.session_id,existing.partition,current))throw new Error('voice-source-stale');return this.job(newId);}
      const previous=this.#db.prepare("SELECT * FROM voice_jobs WHERE id=? AND status='ready' AND render_version=10").get(jobId) as any;
      if(!previous)throw new Error('voice-render-v10-alternate-invalid');
      const source=await this.#readSource(previous);lease.assert();
      if(!source||source.digest!==previous.source_digest||source.epoch!==previous.epoch||this.#host.admit&&!this.#host.admit(previous.session_id,previous.partition,source))throw new Error('voice-source-stale');
      if(!previous.asset_id||!await this.asset(previous.asset_id))throw new Error('voice-render-v10-alternate-invalid');lease.assert();
      const proposal=prepareV10Alternate(this.#db,{sourceJobId:jobId,newJobId:newId,segmentIndex,sessionId:previous.session_id,partition:previous.partition});
      for(const group of proposal.plan.preserved)for(const index of group.segments){
        const cached=this.#db.prepare('SELECT text_digest,audio_digest,filename FROM voice_segments WHERE job_id=? AND segment_index=?').get(jobId,index) as {text_digest:string;audio_digest:string;filename:string}|undefined;
        if(!cached||!/^[a-f0-9]{64}$/u.test(cached.text_digest)||cached.filename!==`${jobId}-segment-${index}-${cached.text_digest.slice(0,16)}.wav`)throw new Error('voice-render-v10-alternate-cache-missing');
        let bytes:Buffer;try{const path=join(this.#root,'renders',cached.filename),info=lstatSync(path);if(!info.isFile()||info.isSymbolicLink())throw 0;bytes=readFileSync(path);}catch{throw new Error('voice-render-v10-alternate-cache-missing');}
        if(!validWav(bytes)||hash(bytes.toString('base64'))!==cached.audio_digest)throw new Error('voice-render-v10-alternate-cache-missing');
      }
      const prior=loadVerifiedRenderV10(this.#db,jobId),config=this.#host.renderV8!;
      if(prior.snapshot.modelDigest!==config.modelDigest||config.engine!=='voicestudio-omnivoice')throw new Error('voice-render-v10-unavailable');
      const cast=this.#normalizeCast(JSON.parse(previous.cast_json),true),plan=JSON.parse(previous.plan_json) as ExpressionPlanV2,derived=deriveRenderV10Groups(plan,cast,previous.voice_id),group=prior.snapshot.groups[proposal.plan.groupIndex]!;
      const legacy=new Map<string,{audioDigest:string;referenceText:string}>();for(const c of group.candidates)if(c.legacyReferenceText!==undefined)legacy.set(c.voiceId,{audioDigest:c.audioDigest,referenceText:c.legacyReferenceText});
      const budget=Math.min(500,5000-prior.snapshot.groups.reduce((sum,item,index)=>sum+(index===proposal.plan.groupIndex?0:item.candidates.length),0));
      const checkCurrent=()=>{lease.assert();assertAdmission();if(this.#closed||!this.#db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND status='ready'").get(jobId)||this.#host.admit&&!this.#host.admit(previous.session_id,previous.partition,source))throw new Error('voice-source-stale');};
      const target=(await collectCurrentRenderGroups(this.#db,newId,[derived[proposal.plan.groupIndex]!],new VoiceReferenceFeedback(this.#db),legacy,0,budget,checkCurrent,proposal.plan.avoidCanonicalId,this.#chineseQualityPolicy(config.modelDigest,checkCurrent)))[0]!;
      const baseCastDigest=hash(previous.cast_json),castDigest=hash(JSON.stringify({baseCastDigest,renderVersion:10,modelDigest:config.modelDigest,engine:config.engine,engineVersion:config.engineVersion,attemptId:newId})),now=Date.now();
      assertAdmission();if(this.#closed||this.#host.admit&&!this.#host.admit(previous.session_id,previous.partition,source))throw new Error('voice-source-stale');
      lease.assert();this.#db.exec('BEGIN IMMEDIATE');try{
        if(this.#db.prepare('SELECT 1 FROM voice_jobs WHERE id=?').get(newId)){
          const saved=loadVerifiedRenderV10(this.#db,newId);if(saved.snapshot.lineage?.sourceJobId!==jobId||saved.snapshot.lineage.segmentIndex!==segmentIndex)throw new Error('voice-render-v10-alternate-conflict');
          this.#db.exec('COMMIT');return this.job(newId);
        }
        this.#db.prepare(`INSERT INTO voice_jobs(id,session_id,partition,message_id,voice_id,source_digest,epoch,status,created_at,updated_at,cast_json,cast_digest,source_kind,render_version,plan_json,plan_digest)
          VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?,10,?,?)`).run(newId,previous.session_id,previous.partition,previous.message_id,previous.voice_id,previous.source_digest,previous.epoch,now,now,previous.cast_json,castDigest,previous.source_kind,previous.plan_json,previous.plan_digest);
        prepareAlternateRenderV10(this.#db,{sourceJobId:jobId,newJobId:newId,targetGroupIndex:proposal.plan.groupIndex,segmentIndex,targetGroup:target});lease.assert();this.#db.exec('COMMIT');
      }catch(error){try{this.#db.exec('ROLLBACK');}catch{}throw error;}
      this.wake();return this.job(newId);
    });
  }
  wake() {
    if (this.#busy || this.#closed || this.#drainPromise) return;
    let lease:ReturnType<VoiceSnapshotGate['beginMutation']>|undefined;
    try {lease=this.#host.snapshotGate?.beginMutation();}
    catch(error) {if(error instanceof Error && error.message==='voice-snapshot-in-progress')return;throw error;}
    try {
      this.#db.prepare("UPDATE voice_jobs SET status='queued',error_code=NULL WHERE status='waiting-source'").run();
      this.#drainPromise=this.#drain().finally(()=>{
        try { lease?.release(); }
        finally { this.#drainPromise=null; }
        if(!this.#closed && this.#db.prepare("SELECT id FROM voice_jobs WHERE status='queued' LIMIT 1").get())this.wake();
      });
    } catch(error) {lease?.release();throw error;}
  }
  // Park existing work before releasing GPU resources. Otherwise the next
  // queued segment could immediately restart the process we just stopped.
  pauseCosyVoice(){
    if(this.#closed)return;
    const base=this.#base();
    if(base?.engine!=='cosyvoice_local')return;
    this.#cosyRelease=Symbol();
    for(const row of this.#db.prepare("SELECT id,cast_json FROM voice_jobs WHERE status IN ('queued','running','waiting-source')").all()){
      try{if(JSON.parse(String(row.cast_json)).ttsDigest!==base.modelDigest)continue;}catch{continue;}
      // Finish a paid director call and persist its plan before parking.
      if(row.id===this.#leading.id&&this.#live?.phase==='planning')continue;
      this.#mark(String(row.id),'waiting-runtime','voice-waiting-runtime');
      if(row.id===this.#leading.id)this.#abort?.abort();
    }
  }
  onTtsChanged(){
    if(this.#closed)return;
    const digest=this.#base()?.modelDigest;
    // Never send a previously local job to an external service. An incompatible
    // blocked receipt must not hold up newer automatic playback indefinitely.
    for(const job of this.#db.prepare("SELECT id,cast_json FROM voice_jobs WHERE status IN ('waiting-runtime','waiting-resource','queued','running')").all()){
      let old;
      try{old=JSON.parse(String(job.cast_json)).ttsDigest;}catch{continue;}
      if(old!==digest){
        this.#mark(String(job.id),'failed','voice-tts-config-changed');
        if(job.id===this.#leading.id)this.#abort?.abort();
      }
    }
  }
  resumeRuntime() { if(this.#closed)return;this.#cosyRelease=undefined;this.#db.prepare("UPDATE voice_jobs SET status='queued',error_code=NULL WHERE status='waiting-runtime'").run();this.wake(); }
  async #readSource(row: any) {
    const source = await (row.source_kind === 'manual-legacy'
      ? this.#host.manualSource?.(row.session_id,row.partition,row.message_id)
      : this.#host.source(row.session_id,row.partition,row.message_id));
    if(!source || (source.kind ?? 'accepted') !== row.source_kind) return null;
    // Persist the projection identity in the opaque digest. source_kind remains
    // the provenance of the underlying assistant row, including legacy saves.
    if(!row.source_digest.startsWith('screenplay:v1:')) return source;
    try {
      return this.#screenplaySource({sessionId:row.session_id,partition:row.partition,messageId:row.message_id},source);
    } catch(error) {
      if(error instanceof Error && /^voice-(?:source-stale|text-)/u.test(error.message)){
        this.#mark(row.id,'obsolete','voice-source-stale');
        return null;
      }
      throw error;
    }
  }
  async #drain() {
    if (this.#busy || this.#closed) return; this.#busy = true;
    try {
      while (!this.#closed) {
        const row: any = this.#db.prepare("SELECT * FROM voice_jobs WHERE status='queued' ORDER BY created_at LIMIT 1").get(); if (!row) break;
        this.#db.prepare("UPDATE voice_jobs SET status='running',updated_at=? WHERE id=? AND status='queued'").run(Date.now(),row.id);
        this.#leading={id:row.id,count:0};
        this.#referenceIssues.delete(row.id);
        this.#abort=new AbortController();
        this.#live={phase:'planning',completedSegments:0,totalSegments:0};
        const release=this.#cosyRelease;
        try {
          const source = await this.#readSource(row);
          this.#abort.signal.throwIfAborted();
          if (!source) { this.#mark(row.id,'waiting-source','voice-source-unavailable'); continue; }
          if (source.digest !== row.source_digest || source.epoch !== row.epoch) { this.#mark(row.id,'obsolete','voice-source-stale'); continue; }
          const rawCast=JSON.parse(row.cast_json);
          const base=this.#base();
          if(base?.modelDigest!==rawCast?.ttsDigest)throw Error('voice-tts-config-changed');
          let cast: VoiceCast;
          try { cast = this.#normalizeCast(rawCast,row.render_version===10); } catch { throw new Error('voice-cast-invalid'); }
          const boundV8=row.render_version===8||row.render_version===9 ? new RenderV8Store(this.#db).loadManifest(row.id) : undefined;
          const baseCastDigest=hash(JSON.stringify(cast));
          this.#live.backend=base?.engine??'voicestudio';
          const v10Config=base??this.#host.renderV8;
          if(!base&&row.render_version===10&&(!v10Config||v10Config.engine!=='voicestudio-omnivoice'||!this.#host.synthesizeTrial))throw new Error('voice-render-v10-unavailable');
          const castDigest=row.render_version===10?hash(JSON.stringify({baseCastDigest,renderVersion:10,modelDigest:v10Config!.modelDigest,engine:v10Config!.engine,engineVersion:v10Config!.engineVersion,attemptId:row.id}))
            : boundV8 ? hash(JSON.stringify({baseCastDigest,libraryDigest:boundV8.libraryDigest,renderDigest:boundV8.renderDigest})) : this.#host.legacyEngineIdentity ? hash(JSON.stringify({baseCastDigest,legacyEngineIdentity:this.#host.legacyEngineIdentity})) : baseCastDigest;
          if(!boundV8&&row.render_version!==10&&this.#host.legacyEngineIdentity&&castDigest!==row.cast_digest)throw new Error('voice-render-v8-unavailable');
          const legacyV10=row.render_version===10&&v10Config?hash(JSON.stringify({baseCastDigest,renderVersion:10,modelDigest:v10Config.modelDigest,engine:v10Config.engine,engineVersion:v10Config.engineVersion})):null;
          if (row.cast_digest !== 'legacy' && castDigest !== row.cast_digest && legacyV10!==row.cast_digest) throw new Error('voice-cast-invalid');
          const fullProjection = await projectVoice(source,cast.characters);
          if (cast.selection && cast.selection.digest !== source.digest) throw new Error('voice-selection-invalid');
          const projection = cast.selection ? selectVoiceParagraphs(fullProjection,cast.selection) : fullProjection;
          // The stable index owns the text a v10 plan was written against, so an
          // edit elsewhere in the message cannot invalidate unrelated paragraphs.
          const reading = row.render_version===10 ? await this.#readingPlan({sessionId:row.session_id,partition:row.partition,messageId:row.message_id,voiceId:row.voice_id},cast,source,cast.selection,fullProjection) : null;
          const planText = reading ? reading.context.text : projection.text;
          let plan: VoicePlan | null = null;
          let planV2:ExpressionPlanV2|null=null;
          if(row.render_version===9||row.render_version===10){
            if(row.plan_json){
              if(hash(row.plan_json)!==row.plan_digest)throw new Error('voice-plan-invalid');
              planV2=validateExpressionPlanV2(JSON.parse(row.plan_json),planText,cast.characters)
                ?? (reading ? validateExpressionPlanV2(JSON.parse(row.plan_json),projection.text,cast.characters) : null);
            } else {
              if(!base)this.#host.assertRuntime?.();
              if(!source.screenplay&&!this.#host.planV2)throw new Error('voice-expression-v2-unavailable');
              if(reading){
                planV2=await this.#planFromReading(row,cast,source,reading);
              } else {
                const candidate=source.screenplay ? screenplayPlan(source.screenplay,cast.characters,cast.selection?.paragraphs).v2
                  : await this.#direct(row,projection.text,{jobId:row.id,sessionId:row.session_id,partition:row.partition,source,characters:cast.characters,...(cast.selection?{selection:cast.selection}:{})});
                planV2=validateExpressionPlanV2(candidate,projection.text,cast.characters);
              }
              // Apply only after reading the canonical cached plan. Never change a shared paragraph.
              if(planV2&&cast.performance&&source.screenplay){
                const {emotion,delivery}=cast.performance;
                planV2={...planV2,spans:planV2.spans.map(s=>({...s,emotion,delivery}))};
              }
              const current=await this.#readSource(row);
              if(this.#closed||!this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id))continue;
              if(!current){this.#mark(row.id,'waiting-source','voice-source-unavailable');continue;}
              if(current.digest!==row.source_digest||current.epoch!==row.epoch||this.#host.admit&&!this.#host.admit(row.session_id,row.partition,current)){this.#mark(row.id,'obsolete','voice-source-stale');continue;}
              if(planV2){const json=JSON.stringify(planV2);this.#db.prepare('UPDATE voice_jobs SET plan_json=?,plan_digest=?,updated_at=? WHERE id=?').run(json,hash(json),Date.now(),row.id);}
            }
            if(!planV2)throw new Error('voice-expression-v2-unavailable');
          } else if (row.plan_json) {
            if (hash(row.plan_json) !== row.plan_digest) throw new Error('voice-plan-invalid');
            plan = validateVoicePlan(JSON.parse(row.plan_json),projection.text,cast.characters);
          } else {
            // Do not pay for a reading plan while the user has inference disabled.
            if(!base)this.#host.assertRuntime?.();
            const candidate = source.screenplay || cast.selection && projection.mode === 'gal' ? projection
              : this.#host.plan ? await this.#host.plan({jobId:row.id,sessionId:row.session_id,partition:row.partition,source,characters:cast.characters,renderVersion:row.render_version===8 ? 8 : 7,
                ...(cast.selection ? {selection:cast.selection} : {})})
              : await planVoicePerformance({raw:cast.selection ? projection.text : source.text,characters:cast.characters,planner:planExplicitDialogue,plannerMode:'rules'});
            plan = validateVoicePlan(candidate,projection.text,cast.characters);
            const current = await this.#readSource(row);
            if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) continue;
            if (!current) { this.#mark(row.id,'waiting-source','voice-source-unavailable'); continue; }
            if (current.digest !== row.source_digest || current.epoch !== row.epoch || this.#host.admit && !this.#host.admit(row.session_id,row.partition,current)) { this.#mark(row.id,'obsolete','voice-source-stale'); continue; }
            if (plan) {
              plan.metadata ??= {requested:plan.mode === 'model' ? 'model' : 'rules',used:plan.mode === 'gal' ? 'gal' : plan.mode === 'model' ? 'model' : 'rules'};
              const json = JSON.stringify(plan);
              this.#db.prepare('UPDATE voice_jobs SET plan_json=?,plan_digest=?,updated_at=? WHERE id=?').run(json,hash(json),Date.now(),row.id);
            }
          }
          if (!plan && !planV2) throw new Error('voice-plan-invalid');
          if(base?.engine==='cosyvoice_local'&&this.#cosyRelease&&release!==this.#cosyRelease){
            this.#mark(row.id,'waiting-runtime','voice-waiting-runtime');
            continue;
          }
          const parts: Buffer[] = [];
          const voiceFor = new Map(cast.bindings.map(binding => [binding.characterId,binding.voiceId]));
          const rvcFor = new Map((cast.rvcBindings ?? []).map(binding => [binding.voiceId,binding.modelId]));
          const deliveryFor = new Map((cast.deliveryBindings ?? []).map(binding => [binding.voiceId,binding.delivery]));
          const utterances: Array<{text:string;voiceId:string;characterId:string|null;delivery:VoiceDelivery;pauseAfterMs:number}> = [];
          for (const span of plan?.spans ?? []) {
            const voiceId = voiceFor.get(span.characterId ?? '@narrator') ?? row.voice_id as string;
            const delivery = row.render_version===8 ? span.delivery ?? deliveryFor.get(voiceId) ?? 'neutral' : span.delivery && span.delivery !== 'neutral' ? span.delivery : deliveryFor.get(voiceId) ?? 'neutral';
            const previous = utterances.at(-1), text = plan!.text.slice(span.start,span.end);
            const pauseAfterMs = span.pauseAfterMs ?? 0;
            if (previous && !previous.pauseAfterMs && previous.voiceId === voiceId && previous.characterId === span.characterId && previous.delivery === delivery) {
              previous.text += text; previous.pauseAfterMs = pauseAfterMs;
            } else utterances.push({text,voiceId,characterId:span.characterId,delivery,pauseAfterMs});
          }
          let segments: Array<{characterId?:string|null;rvcModelId?:string|null;text:string;voiceId:string;delivery:VoiceDelivery;pauseAfterMs:number}> = [];
          for (const utterance of utterances) {
            const pieces = splitVoiceText(utterance.text).filter(text => text.trim());
            if (!pieces.length) {
              const previous = segments.at(-1);
              if (previous) previous.pauseAfterMs = Math.max(previous.pauseAfterMs,utterance.pauseAfterMs);
              continue;
            }
            pieces.forEach((text,index) => segments.push({text,characterId:utterance.characterId,voiceId:utterance.voiceId,delivery:utterance.delivery,
              pauseAfterMs:index === pieces.length-1 ? utterance.pauseAfterMs : 0}));
          }
          // A plan's final pause is a boundary target, never trailing dead air.
          if (segments.length) segments.at(-1)!.pauseAfterMs = 0;
          let externalDigest:string|undefined;
          let fixedV10:ReturnType<typeof loadVerifiedRenderV10>|undefined;
          if(row.render_version===10){
            if(!planV2||!v10Config)throw new Error('voice-render-v10-unavailable');
            const saved=this.#db.prepare('SELECT plan_digest AS digest FROM voice_jobs WHERE id=?').get(row.id) as {digest:string}|undefined;
            if(!saved?.digest)throw new Error('voice-plan-invalid');
            const derived=deriveRenderV10Groups(planV2,cast,row.voice_id);
            if(base)externalDigest=prepareExternalRenderV10(this.#db,row.id,base.engine);
            else{
              const feedback=new VoiceReferenceFeedback(this.#db);
              if(!this.#db.prepare('SELECT 1 FROM voice_render_v10_snapshots WHERE job_id=?').get(row.id)){
                const legacy=new Map<string,{audioDigest:string;referenceText:string}>();
                for(const voiceId of new Set(derived.map(group=>group.voiceId))){
                  const pack=this.#db.prepare('SELECT reference_text AS referenceText FROM voice_packs WHERE id=?').get(voiceId) as {referenceText:string}|undefined;
                  const sample=this.#db.prepare(`SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision WHERE s.voice_id=? AND r.status IN ('ready','trial') AND length(trim(r.reference_text))>0 LIMIT 1`).get(voiceId);
                  if(pack&&!sample&&!voiceId.startsWith('voice_asmr_')){try{const bytes=this.librarySampleAudio(voiceId,`legacy_${hash(voiceId)}`,1),asset=await (await VoiceLibraryAssets.open(join(this.#root,'..'))).publishWav(bytes);legacy.set(voiceId,{audioDigest:asset.digest,referenceText:pack.referenceText});}
                    catch{throw new Error('voice-render-v10-legacy-reference-unavailable');}}
                }
                const checkCurrent=()=>{if(this.#closed||!this.#db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND status='running'").get(row.id)||this.#host.admit&&!this.#host.admit(row.session_id,row.partition,source))throw new Error('voice-source-stale');};
                let active:ReferenceIssue|undefined;
                const groups=await collectCurrentRenderGroups(this.#db,row.id,derived,feedback,legacy,undefined,500,checkCurrent,undefined,
                  this.#chineseQualityPolicy(v10Config.modelDigest,checkCurrent),group=>{
                    const characterName=cast.characters.find(c=>c.id===group.characterId)?.name??'旁白';
                    active={characterName,characterId:group.characterId,voiceId:group.voiceId,segmentIndex:group.segments[0]!.index,
                      emotion:group.target.targetEmotion,delivery:group.target.targetDelivery};
                    if(this.#live)this.#live.activeCharacter=characterName;
                  }).catch(error=>{
                    if(active&&error instanceof Error&&/^voice-(chinese-quality-|render-v10-)/.test(error.message)&&!this.#abort?.signal.aborted){
                      if(this.#referenceIssues.size>=256)this.#referenceIssues.delete(this.#referenceIssues.keys().next().value!);
                      this.#referenceIssues.set(row.id,active);
                    }
                    throw error;
                  });
                prepareRenderV10(this.#db,{jobId:row.id,planDigest:saved.digest,modelDigest:v10Config.modelDigest,groups});
              }
              try{reserveRenderV10(this.#db,row.id,feedback);}catch(error){if(error instanceof Error&&error.message==='voice-feedback-no-reference'&&this.#db.prepare('SELECT snapshot_json FROM voice_render_v10_snapshots WHERE job_id=?').get(row.id)?.snapshot_json&&JSON.parse(String(this.#db.prepare('SELECT snapshot_json FROM voice_render_v10_snapshots WHERE job_id=?').get(row.id)?.snapshot_json)).lineage)throw new Error('voice-render-v10-alternate-no-reference');throw error;}
              fixedV10=loadVerifiedRenderV10(this.#db,row.id);
            }
            segments=derived.flatMap(group=>{
              const {targetEmotion:emotion,targetDelivery:style}=group.target;
              const delivery:VoiceDelivery=style==='gentle'||style==='whisper'?style:emotion==='happy'?'excited':
                emotion==='sad'||emotion==='angry'?emotion:cast.profileDefaults?'neutral':deliveryFor.get(group.voiceId)??'neutral';
              return group.segments.map(segment=>({text:segment.text,voiceId:group.voiceId,characterId:group.characterId,
                rvcModelId:group.rvcModelId,delivery:base?delivery:'neutral' as const,pauseAfterMs:segment.pauseAfterMs}));
            });
          }
          let fixedV8:ReturnType<RenderV8Store['loadSnapshot']>|undefined;
          if(boundV8) {
            const config=this.#host.renderV8;
            const selectorCompatible=config&&(config.selectorVersion===boundV8.manifest.model.selectorVersion || config.selectorVersion==='reference-v2'&&boundV8.manifest.model.selectorVersion==='reference-v1');
            if(!config||`${config.engine}:${config.engineVersion}`!==boundV8.manifest.model.engine||config.modelDigest!==boundV8.manifest.model.modelDigest||config.instructionVersion!==boundV8.manifest.model.instructionVersion||!selectorCompatible) throw new Error('voice-render-v8-unavailable');
            const digest=this.#db.prepare('SELECT plan_digest FROM voice_jobs WHERE id=?').get(row.id) as {plan_digest:string}|undefined;
            if(!digest?.plan_digest)throw new Error('voice-plan-invalid');
            let rendered:ReturnType<typeof freezeRenderV8>;
            if(row.render_version===9){
              if(!planV2)throw new Error('voice-plan-invalid');
              const saved=this.#db.prepare('SELECT plan_json FROM voice_jobs WHERE id=?').get(row.id) as {plan_json:string|null}|undefined;
              if(!saved?.plan_json)throw new Error('voice-plan-invalid');
              const frozen=freezeExpressionRenderV2({plan:planV2,serializedPlan:saved.plan_json,expectedText:projection.text,manifest:boundV8.manifest,
                characterIds:cast.characters.map(c=>c.id),bindings:cast.bindings,fallbackVoiceId:row.voice_id});
              rendered=frozen.snapshot;segments=frozen.execution;
            }else{
              const mapping:Record<VoiceDelivery,ReferenceExpression>={neutral:{emotion:'neutral',delivery:'normal'},gentle:{emotion:'neutral',delivery:'gentle'},whisper:{emotion:'neutral',delivery:'whisper'},excited:{emotion:'happy',delivery:'normal'},sad:{emotion:'sad',delivery:'normal'},angry:{emotion:'angry',delivery:'normal'}};
              const v8segments:SegmentRequestV8[]=segments.map((segment,index)=>({index,text:segment.text,voiceId:segment.voiceId,
                emotion:{state:'explicit',value:mapping[segment.delivery].emotion!},delivery:{state:'explicit',value:mapping[segment.delivery].delivery!},language:null,pauseAfterMs:segment.pauseAfterMs}));
              rendered=freezeRenderV8({manifest:boundV8.manifest,planDigest:digest.plan_digest,policyVersion:'voice-policy-v1',segments:v8segments,allowCrossLanguage:true,supportedExpressions:Object.values(mapping)});
            }
            const store=new RenderV8Store(this.#db);store.bindSnapshot(row.id,rendered);fixedV8=store.loadSnapshot(row.id);
          }
          let modelNames:Map<string,string>|undefined;
          for (let index=0;index<segments.length;index++) {
            const {text:segment,voiceId,delivery,pauseAfterMs} = segments[index]!;
            const activeCharacter=cast.characters.find(c=>c.id===segments[index]!.characterId)?.name??'旁白';
            this.#live={phase:'synthesizing',backend:base?.engine??'voicestudio',activeCharacter,completedSegments:index,totalSegments:segments.length};
            const pack: any = base?null:this.#db.prepare('SELECT * FROM voice_packs WHERE id=?').get(voiceId); if (!base&&!pack&&!fixedV10) throw new Error('voice-pack-missing');
            if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) break;
            const modelId = segments[index]!.rvcModelId ?? rvcFor.get(voiceId);
            const config=this.#host.renderV8;
            const selectedSample=fixedV8 && boundV8 ? boundV8.manifest.profiles.find(p=>p.voiceId===voiceId)?.samples.find(s=>s.sampleId===fixedV8!.snapshot.segments[index]?.sampleId && s.revision===fixedV8!.snapshot.segments[index]?.sampleRevision) : undefined;
            if(fixedV8 && !selectedSample)throw new Error('voice-plan-invalid');
            const chosen=fixedV8?.snapshot.segments[index];
            const referenceExpression=!!(fixedV8?.snapshot.model.selectorVersion==='reference-v2'&&selectedSample?.referenceText.trim()&&chosen
              &&(chosen.target.emotion!==null||chosen.target.delivery!==null)
              &&(chosen.target.emotion===null||chosen.target.emotion===selectedSample.emotion)
              &&(chosen.target.delivery===null||chosen.target.delivery===selectedSample.delivery));
            const textDigest = externalDigest ? hash(JSON.stringify([externalDigest,index,delivery,modelId]))
              : fixedV10 ? segmentKeyV10(fixedV10.digest,index,v10Config!.modelDigest)
              : fixedV8 && config ? segmentCacheKeyV8(fixedV8.snapshot,index,{engineId:`${config.engine}:${config.engineVersion}`,engineVersion:config.engineVersion,modelDigest:config.modelDigest,
              mode:config.engine==='voicestudio-omnivoice'?'voicestudio_reference':referenceExpression?'zero_shot':delivery!=='neutral'?'instruct2':selectedSample!.referenceText.trim()?'zero_shot':'cross_lingual',instruction:referenceExpression?'reference-expression':delivery,parametersDigest:hash(JSON.stringify(referenceExpression?{delivery,referenceExpression:true}:{delivery})),rvcParametersDigest:modelId?hash(modelId):null})
              : hash(JSON.stringify({segment,voiceId,delivery,pauseAfterMs,renderVersion:row.render_version,...(this.#host.legacyEngineIdentity?{legacyEngineIdentity:this.#host.legacyEngineIdentity}:{}),...(modelId ? {modelId} : {})}));
            const filename = `${row.id}-segment-${index}-${textDigest.slice(0,16)}.wav`;
            const path = join(this.#root,'renders',filename);
            const cached = this.#db.prepare('SELECT text_digest,audio_digest,filename FROM voice_segments WHERE job_id=? AND segment_index=?').get(row.id,index) as {text_digest:string;audio_digest:string;filename:string}|undefined;
            let wav: Buffer | undefined;
            if (cached && cached.text_digest===textDigest && cached.filename===filename) {
              try { const data=readFileSync(path); if (validWav(data) && hash(data.toString('base64'))===cached.audio_digest) wav=data; } catch { /* regenerate a missing segment */ }
            }
            if(!wav&&fixedV10?.snapshot.lineage){
              const groupIndex=fixedV10.snapshot.groups.findIndex(group=>group.segments.some(item=>item.index===index));
              if(groupIndex!==fixedV10.snapshot.lineage.targetGroupIndex){
                assertRenderV10SegmentEligible(this.#db,row.id,index,new VoiceReferenceFeedback(this.#db));
                const sourceId=fixedV10.snapshot.lineage.sourceJobId,old=this.#db.prepare('SELECT text_digest,audio_digest,filename FROM voice_segments WHERE job_id=? AND segment_index=?').get(sourceId,index) as {text_digest:string;audio_digest:string;filename:string}|undefined;
                if(!old||!/^[a-f0-9]{64}$/u.test(old.text_digest)||old.filename!==`${sourceId}-segment-${index}-${old.text_digest.slice(0,16)}.wav`)throw new Error('voice-render-v10-alternate-cache-missing');
                const oldPath=join(this.#root,'renders',old.filename);let data:Buffer;
                try{const info=lstatSync(oldPath);if(!info.isFile()||info.isSymbolicLink())throw 0;data=readFileSync(oldPath);}catch{throw new Error('voice-render-v10-alternate-cache-missing');}
                if(!validWav(data)||hash(data.toString('base64'))!==old.audio_digest)throw new Error('voice-render-v10-alternate-cache-missing');
                const tmp=`${path}.${randomUUID()}.tmp`;try{writeFileSync(tmp,data,{flag:'wx'});renameSync(tmp,path);}finally{try{unlinkSync(tmp);}catch{}}
                this.#db.prepare('INSERT OR REPLACE INTO voice_segments(job_id,segment_index,text_digest,audio_digest,filename) VALUES(?,?,?,?,?)').run(row.id,index,textDigest,old.audio_digest,filename);wav=data;
              }
            }
            if(wav&&fixedV10)assertRenderV10SegmentEligible(this.#db,row.id,index,new VoiceReferenceFeedback(this.#db));
            if (!wav) {
              if(!base)this.#host.assertRuntime?.();
              const reference=fixedV8 ? await resolveRenderV8Reference({db:this.#db,assets:await VoiceLibraryAssets.open(join(this.#root,'..')),
                manifestId:fixedV8.manifestId,serializedSnapshot:fixedV8.serializedSnapshot,snapshotDigest:fixedV8.snapshotDigest,
                libraryDigest:fixedV8.snapshot.libraryManifestDigest,renderDigest:fixedV8.snapshot.manifestDigest,planDigest:fixedV8.snapshot.planDigest,segmentIndex:index}) : !base&&!fixedV10?this.asmrDefaultReference(voiceId):null;
              if(this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) break;
              if(fixedV8 && fixedV8.snapshot.segments[index]?.textDigest!==hash(segment))throw new Error('voice-plan-invalid');
              const checkpoint=modelId?rvcCheckpoint(this.#db,this.#root,row.id,index,textDigest):undefined;
              const savedInput=checkpoint?.read();
              if(savedInput){
                if(fixedV10)assertRenderV10SegmentEligible(this.#db,row.id,index,new VoiceReferenceFeedback(this.#db));
                wav=savedInput;
              }else if(base){
                const current=this.#base();
                if(current?.modelDigest!==base.modelDigest||current.config.customApiKey!==base.config.customApiKey&&base.engine==='custom_openai')throw Error('voice-tts-config-changed');
                if(this.#host.admit&&!this.#host.admit(row.session_id,row.partition,source))throw Error('voice-source-stale');
                this.#abort.signal.throwIfAborted();
                wav=await this.#host.synthesizeBase!(base.config,segment,delivery,this.#abort.signal);
                this.#abort.signal.throwIfAborted();
              }else if(fixedV10){
                const trial=await executeRenderV10Segment({db:this.#db,jobId:row.id,index,text:segment,modelDigest:v10Config!.modelDigest,feedback:new VoiceReferenceFeedback(this.#db),
                  assertCurrent:()=>{if(!base)this.#host.assertRuntime?.();if(this.#closed||!this.#db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND status='running'").get(row.id))throw new Error('voice-render-v10-stale');},
                  resolve:candidate=>this.#resolveV10Candidate(candidate),
                  synthesize:(request,assertDispatch)=>this.#host.synthesizeTrial!(request,assertDispatch),
                  synthesizeNative:this.#host.synthesizeReference?(request,assertDispatch)=>this.#host.synthesizeReference!(request,assertDispatch):undefined});
                const groupIndex=fixedV10.snapshot.groups.findIndex(group=>group.segments.some(item=>item.index===index));
                const mode=fixedV10.snapshot.selections[groupIndex]?.actualMode??'reference-trial-v1';
                if(trial.referenceMode!==(mode==='reference-trial-v1'?'trial-v1':mode)||trial.expressionResult!=='unverified'||trial.modelDigest!==v10Config!.modelDigest)throw new Error('voice-render-v10-unavailable');
                wav=trial.wav;
              }else wav = await this.#host.synthesize({text:segment,referencePath:reference?.referencePath ?? join(this.#root,'sources',`${voiceId}.wav`),referenceText:reference?.referenceText ?? pack.reference_text,delivery,...(referenceExpression?{referenceExpression:true}:{}),
                ...(fixedV8 && config ? {expectedModelDigest:config.modelDigest} : {})});
              if (!validWav(wav)) throw new Error('voice-output-invalid');
              if (modelId) {
                this.#abort.signal.throwIfAborted();
                if(!savedInput){
                  if(this.#closed||!this.#db.prepare("SELECT 1 FROM voice_jobs WHERE id=? AND status='running'").get(row.id))break;
                  if(this.#host.admit&&!this.#host.admit(row.session_id,row.partition,source))throw Error('voice-source-stale');
                  checkpoint!.save(wav);
                }
                if(!base)this.#host.assertRuntime?.();
                if (!this.#host.convertRvc) throw new Error('voice-rvc-unavailable');
                if(!modelNames){
                  const list=await this.#host.rvcModels?.().catch(()=>[])??[];
                  modelNames=new Map(list.map(model=>[model.id,model.name]));
                }
                const activeRvcModel=modelNames.get(modelId)??modelId;
                this.#abort.signal.throwIfAborted();
                this.#live={...this.#live,phase:'converting_rvc',activeRvcModel};
                try { wav = await this.#host.convertRvc({modelId,wav,signal:this.#abort.signal,...(base?{external:true}:{})}); }
                catch (e) { if (e instanceof Error && e.message === 'voice-waiting-runtime') throw base?Error('voice-waiting-resource'):e; if (e instanceof Error && e.message === 'rvc-waiting-resource') throw new Error('voice-waiting-resource'); throw new Error('voice-rvc-failed'); }
                if (!validWav(wav)) throw new Error('voice-rvc-failed');
              }
              const current = await this.#readSource(row);
              if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) break;
              if (!current) { this.#mark(row.id,'waiting-source','voice-source-unavailable'); break; }
              if (current.digest!==row.source_digest || current.epoch!==row.epoch) { this.#mark(row.id,'obsolete','voice-source-stale'); break; }
              const tmp = `${path}.${randomUUID()}.tmp`;
              try { writeFileSync(tmp,wav,{flag:'wx'}); renameSync(tmp,path); }
              finally { try { unlinkSync(tmp); } catch {} }
              this.#db.prepare('INSERT OR REPLACE INTO voice_segments(job_id,segment_index,text_digest,audio_digest,filename) VALUES(?,?,?,?,?)').run(row.id,index,textDigest,hash(wav.toString('base64')),filename);
              checkpoint?.clear();
            }
            parts.push(wav);
            this.#leading.count=parts.length;
          }
          if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) continue;
          this.#live={phase:'mixing',completedSegments:parts.length,totalSegments:parts.length,backend:base?.engine??'voicestudio'};
          const joined=fixedV10||base?joinVoiceWavWithTimeline(parts,segments.map(segment=>segment.pauseAfterMs)):null;
          let wav = joined?.wav ?? joinVoiceWav(parts,segments.map(segment => segment.pauseAfterMs));
          if (!validOutputWav(wav)) throw new Error('voice-output-invalid');
          if (this.#host.finalize) {
            try {
              wav = await this.#host.finalize({jobId:row.id,wav});
              if (!Buffer.isBuffer(wav) || !validOutputWav(wav)) throw new Error('voice-output-loudness-failed');
            } catch {
              // A late failure must not resurrect a cancelled/deleted render.
              if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) continue;
              throw new Error('voice-output-loudness-failed');
            }
          }
          const current = await this.#readSource(row);
          if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) continue;
          if (!current) { this.#mark(row.id,'waiting-source','voice-source-unavailable'); continue; }
          if (current.digest !== row.source_digest || current.epoch !== row.epoch || this.#host.admit && !this.#host.admit(row.session_id,row.partition,current)) { this.#mark(row.id,'obsolete','voice-source-stale'); continue; }
          let totalFrames=0;
          if(joined){
            const prior=readVoiceWavChunks(joined.wav),finalAudio=readVoiceWavChunks(wav),beforeAlign=prior.format.readUInt16LE(12),afterAlign=finalAudio.format.readUInt16LE(12);
            if(!beforeAlign||!afterAlign||prior.data.length%beforeAlign||finalAudio.data.length%afterAlign||finalAudio.format.readUInt32LE(4)!==joined.sampleRate
              ||prior.data.length/beforeAlign!==finalAudio.data.length/afterAlign)throw new Error('voice-output-timeline-mismatch');
            totalFrames=finalAudio.data.length/afterAlign;
          }
          if (this.#closed || !this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='running'").get(row.id)) continue;
          const assetId = `audio_${hash(row.id).slice(0,32)}`; const final = join(this.#root,'renders',`${assetId}.wav`); const tmp = `${final}.${randomUUID()}.tmp`;
          try{writeFileSync(tmp,wav,{flag:'wx'});renameSync(tmp,final);}finally{try{unlinkSync(tmp);}catch{}}
          if(joined){this.#db.exec('BEGIN IMMEDIATE');try{
            const updated=this.#db.prepare("UPDATE voice_jobs SET status='ready',asset_id=?,error_code=NULL,updated_at=? WHERE id=? AND status='running'").run(assetId,Date.now(),row.id);
            if(Number(updated.changes)!==1)throw new Error('voice-render-v10-stale');
            saveVoicePlaybackTimelineInTransaction(this.#db,{jobId:row.id,assetId,snapshotDigest:externalDigest??fixedV10!.digest,sampleRate:joined.sampleRate,totalFrames,
              segments:joined.segments.map(s=>({segmentIndex:s.index,startFrame:s.startFrame,endFrame:s.endFrame}))});
            // The playable pointer only moves after a complete, verified WAV exists.
            if(reading)publishReadingRender(this.#db,{renderKey:reading.renderKey,jobId:row.id,assetId,assetDigest:hash(wav.toString('base64')),
              durationMs:Math.round(totalFrames/joined.sampleRate*1000),sourceDigest:row.source_digest,replace:!!fixedV10?.snapshot.lineage});
            this.#db.exec('COMMIT');
          }catch(error){try{this.#db.exec('ROLLBACK');}catch{}try{unlinkSync(final);}catch{}throw error;}}
          else {
            const updated = this.#db.prepare("UPDATE voice_jobs SET status='ready',asset_id=?,error_code=NULL,updated_at=? WHERE id=? AND status='running'").run(assetId,Date.now(),row.id);
            if (Number(updated.changes) !== 1) { try { unlinkSync(final); } catch {} }
          }
        } catch (error) {
          if(this.#abort.signal.aborted)continue;
          const code = error instanceof Error && /^voice-(tts-config-changed|edge-tts-unavailable|cosyvoice-unavailable|custom-tts-unavailable|text-(invalid|empty|unsupported-markup)|waiting-(resource|runtime)|output-(too-large|loudness-failed|timeline-mismatch)|rvc-(unavailable|failed)|director-(?:unavailable|not-admitted|input-limit|invalid-output|output-limit|timeout|upstream-503|upstream-499|upstream-failed|upstream-incomplete|call-failed|budget-exhausted|usage-unknown|binding-stale|request-replayed|outcome-unknown)|reading-busy|expression-v2-unavailable|render-v8-unavailable|chinese-quality-(unavailable|no-reference)|render-v10-(language-unavailable|unavailable|stale|no-reference|legacy-reference-unavailable|reference-excluded|candidate-window-exhausted|candidate-scan-limit|candidate-stale|style-unavailable|alternate-no-reference|alternate-cache-missing)|reference-trial-(invalid|unavailable)|voicestudio-unsupported-delivery|render-reference-(no-usable-same-voice-reference|preferred-reference-unavailable)|asset-(digest-mismatch|storage-invalid))$/u.test(error.message) ? error.message : 'voice-generation-failed'; this.#mark(row.id,code === 'voice-waiting-resource' ? 'waiting-resource' : code === 'voice-waiting-runtime' ? 'waiting-runtime' : 'failed',code); }
      }
    } finally { this.#busy = false; this.#abort=undefined;this.#live=undefined;this.#leading={id:'',count:0}; }
  }
  #mark(id: string, status: string, code: string) {
    // A late worker result must never resurrect a cancelled task.
    const updated=this.#db.prepare("UPDATE voice_jobs SET status=?,error_code=?,updated_at=? WHERE id=? AND status NOT IN ('cancelled','obsolete')").run(status,code,Date.now(),id);
    if(Number(updated.changes)!==1)return;
    if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)!==VOICE_READING_SCHEMA_VERSION)return;
    // A dead attempt must not keep a claim, but a still playable version stays.
    if(status==='failed')failReadingJob(this.#db,id,code);
    else if(status==='obsolete')failReadingJob(this.#db,id,code);
  }
  async #ensureMix(jobId:string,assetId:string):Promise<boolean>{
    if(mixAvailable(this.#root,assetId))return true;
    if(this.#closed||!this.#host.snapshotGate)return false;
    const active=this.#mixRepairs.get(jobId);
    if(active)return active;
    const repair=this.#host.snapshotGate.runMutation(async lease=>restoreVoiceMix(this.#db,this.#root,jobId,assetId,
      this.#host.finalize?(input=>this.#host.finalize!(input)):undefined,async()=>{
        lease.assert();
        if(this.#closed)return false;
        const row=this.#db.prepare("SELECT * FROM voice_jobs WHERE id=? AND status='ready' AND asset_id=?").get(jobId,assetId);
        if(!row)return false;
        const current=await this.#readSource(row);
        return !this.#closed&&!!current&&current.digest===row.source_digest&&current.epoch===row.epoch&&
          (!this.#host.admit||this.#host.admit(String(row.session_id),row.partition as Partition,current));
      })).catch(()=>false).finally(()=>this.#mixRepairs.delete(jobId));
    this.#mixRepairs.set(jobId,repair);
    return repair;
  }
  /** Only the score service may supply the server-recorded single-take receipt.
   * Never make an old job current again, expose its other segments, or use the
   * ordinary replay cache for an inherited recording. */
  async inheritedTakeAudio(input:VoiceSourceRequest, proof:{jobId:string;digest:string;index:number;revision:number}){
    const {sessionId,partition,messageId,screenplay}=input;
    if(!screenplay||proof.revision>=screenplay.revision||!proof.digest.startsWith('screenplay:v1:'))return null;
    const source=await this.#requestSource(input);
    if(!source||this.#closed||this.#host.admit&&!this.#host.admit(sessionId,partition,source))return null;
    const assetId='audio_'+hash(proof.jobId).slice(0,32);
    // A normal attempt to open a superseded script marks even finished jobs
    // obsolete. This exception is restricted to its original immutable WAV.
    const row=this.#db.prepare(`SELECT * FROM voice_jobs WHERE id=? AND session_id=? AND partition=? AND message_id=?
      AND source_kind=? AND epoch=? AND source_digest=? AND asset_id=?
      AND (status='ready' OR (status='obsolete' AND error_code='voice-source-stale'))`)
      .get(proof.jobId,sessionId,partition,messageId,source.kind??'accepted',source.epoch,proof.digest,assetId);
    if(!row)return null;
    const indices=this.#scriptOffsets(row).screenplayParagraphs;
    if(indices?.length!==1||indices[0]!==proof.index||!mixAvailable(this.#root,assetId))return null;
    try {
      const buffer=readFileSync(join(this.#root,'renders',assetId+'.wav'));
      return validWav(buffer)?{buffer,sessionId,partition}:null;
    }catch{return null;}
  }
  async asset(id: string): Promise<{ buffer: Buffer; sessionId: string; partition: Partition } | null> {
    if (!token.test(id)) return null;
    const row: any = this.#db.prepare("SELECT * FROM voice_jobs WHERE asset_id=? AND status='ready'").get(id); if (!row) return null;
    const source = await this.#readSource(row);
    if (!source) return null;
    if (source.digest !== row.source_digest || source.epoch !== row.epoch) { this.#mark(row.id,'obsolete','voice-source-stale'); return null; }
    if (!this.#db.prepare("SELECT id FROM voice_jobs WHERE id=? AND status='ready' AND asset_id=?").get(row.id,id)) return null;
    if(row.render_version===10&&!await this.#ensureMix(row.id,id)||this.#closed)return null;
    try { return { buffer: readFileSync(join(this.#root,'renders',`${id}.wav`)), sessionId:row.session_id, partition:row.partition }; } catch { return null; }
  }
  deleteSession(sessionId: string) {
    if (!token.test(sessionId)) throw new Error('voice-request-invalid');
    if (this.#closed) return;
    if(this.#db.prepare('SELECT 1 FROM voice_jobs WHERE id=? AND session_id=?').get(this.#leading.id,sessionId))this.#abort?.abort();
    let rows: { asset_id: string }[] = [];
    let segments: { job_id: string; segment_index: number; text_digest: string; filename: string }[] = [];
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      rows = this.#db.prepare('SELECT asset_id FROM voice_jobs WHERE session_id=? AND asset_id IS NOT NULL').all(sessionId) as {asset_id:string}[];
      segments = this.#db.prepare('SELECT s.job_id,s.segment_index,s.text_digest,s.filename FROM voice_segments s JOIN voice_jobs j ON j.id=s.job_id WHERE j.session_id=?').all(sessionId) as {job_id:string;segment_index:number;text_digest:string;filename:string}[];
      this.#db.prepare('DELETE FROM voice_segments WHERE job_id IN (SELECT id FROM voice_jobs WHERE session_id=?)').run(sessionId);
      this.#db.prepare("DELETE FROM voice_preferences WHERE scope IN (?,?)").run('session:nsf:'+sessionId,'session:nsfw:'+sessionId);
      this.#db.prepare('DELETE FROM voice_auto_receipts WHERE session_id=?').run(sessionId);
      if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)>=9){
        this.#db.prepare('DELETE FROM voice_playback_timeline_segments WHERE job_id IN (SELECT id FROM voice_jobs WHERE session_id=?)').run(sessionId);
        this.#db.prepare('DELETE FROM voice_playback_timelines WHERE job_id IN (SELECT id FROM voice_jobs WHERE session_id=?)').run(sessionId);
        this.#db.prepare('DELETE FROM voice_render_v10_snapshots WHERE job_id IN (SELECT id FROM voice_jobs WHERE session_id=?)').run(sessionId);
        pruneRetiredSamples(this.#db);
      }
      if(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)===VOICE_READING_SCHEMA_VERSION)deleteReadingSession(this.#db,sessionId);
      if([7,8,9,10].includes(Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)))
        this.#db.prepare('DELETE FROM voice_render_v8_bindings WHERE job_id IN (SELECT id FROM voice_jobs WHERE session_id=?)').run(sessionId);
      for(const job of this.#db.prepare('SELECT id FROM voice_jobs WHERE session_id=?').iterate(sessionId))this.#referenceIssues.delete(String(job.id));
      this.#db.prepare('DELETE FROM voice_jobs WHERE session_id=?').run(sessionId);
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    for (const row of rows) { try { unlinkSync(join(this.#root,'renders',`${row.asset_id}.wav`)); } catch {} }
    for (const row of segments) { if (token.test(row.job_id) && /^[a-f0-9]{64}$/u.test(row.text_digest) && Number.isSafeInteger(row.segment_index) && row.segment_index>=0 && row.filename === `${row.job_id}-segment-${row.segment_index}-${row.text_digest.slice(0,16)}.wav`) { try { unlinkSync(join(this.#root,'renders',row.filename)); } catch {} } }
  }
  async close() {
    this.#abort?.abort();
    if (this.#closed) {
      await this.#drainPromise?.catch(() => {});
      return;
    }
    this.#closed = true;
    this.#unsubscribeCapture?.();
    try {
      await this.#drainPromise;
    } finally {
      this.#db.close();
    }
  }
}

export {createVoiceWorkerClient,createVoiceWorkerFingerprintClient} from './backend.ts';

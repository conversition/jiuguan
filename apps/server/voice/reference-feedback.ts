import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {verifyTrialSources} from './trial-library.ts';

/** Standalone persistence contract. Host must migrate and include these tables
 * in its snapshot/restore contract before exposing feedback to users. */
export function createReferenceFeedbackSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS voice_feedback_aliases (voice_id TEXT NOT NULL, alias TEXT NOT NULL, canonical_id TEXT NOT NULL, PRIMARY KEY(voice_id,alias));
CREATE TABLE IF NOT EXISTS voice_feedback_preferences (voice_id TEXT NOT NULL, canonical_id TEXT NOT NULL, expression TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(voice_id,canonical_id,expression));
CREATE TABLE IF NOT EXISTS voice_feedback_events (event_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, voice_id TEXT NOT NULL, canonical_id TEXT NOT NULL, expression TEXT NOT NULL, job_id TEXT NOT NULL, segment_index INTEGER NOT NULL, attribution_json TEXT NOT NULL, action TEXT NOT NULL, prior_state TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_feedback_rotations (ticket TEXT PRIMARY KEY, request_hash TEXT NOT NULL, voice_id TEXT NOT NULL, expression TEXT NOT NULL, canonical_id TEXT NOT NULL, sample_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_render_v10_snapshots(job_id TEXT PRIMARY KEY REFERENCES voice_jobs(id),snapshot_json TEXT NOT NULL,snapshot_digest TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_playback_timelines(job_id TEXT PRIMARY KEY REFERENCES voice_jobs(id),asset_id TEXT NOT NULL,snapshot_digest TEXT NOT NULL,sample_rate INTEGER NOT NULL,total_frames INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS voice_playback_timeline_segments(job_id TEXT NOT NULL REFERENCES voice_playback_timelines(job_id),segment_index INTEGER NOT NULL,start_frame INTEGER NOT NULL,end_frame INTEGER NOT NULL,PRIMARY KEY(job_id,segment_index));
CREATE INDEX IF NOT EXISTS voice_feedback_rotation_count ON voice_feedback_rotations(voice_id,expression,canonical_id);`);
}
/** Explicit v8→v9 migration; only under host exclusive snapshot/write gate.
 * The host must first support v9 in every active voice database consumer. */
export function migrateReferenceFeedback(db:DatabaseSync) {
  if(Number(db.prepare('PRAGMA application_id').get()?.application_id)!==1246189135||Number(db.prepare('PRAGMA user_version').get()?.user_version)!==8)throw new Error('voice-feedback-schema-unsupported');
  transaction(db,()=>{
    verifyTrialSources(db);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('voice_feedback_aliases','voice_feedback_preferences','voice_feedback_events','voice_feedback_rotations','voice_render_v10_snapshots','voice_playback_timelines','voice_playback_timeline_segments') LIMIT 1").get())throw new Error('voice-feedback-schema-unsupported');
    createReferenceFeedbackSchema(db);db.exec('PRAGMA user_version=9');
  });
}
type Emotion='neutral'|'happy'|'sad'|'angry';
type Delivery='normal'|'gentle'|'whisper';
type State='trial'|'preferred'|'excluded';
export interface FeedbackReference {voiceId:string;sampleId:string;audioDigest:string;source?:{digest:string;startMs:number;endMs:number;channel:number}}
export type FeedbackExecutionMode='reference-expression-v1'|'native-whisper-v1'|'native-neutral-v1'|'reference-trial-v1';
export interface FeedbackAttribution extends FeedbackReference {emotion:Emotion;delivery:Delivery;jobId:string;segmentIndex:number;sampleRevision:number;engine?:string;modelDigest?:string;rvcModelId?:string|null;actualMode?:FeedbackExecutionMode}
const validExecutionMode=(value:unknown):value is FeedbackExecutionMode=>typeof value==='string'&&['reference-expression-v1','native-whisper-v1','native-neutral-v1','reference-trial-v1'].includes(value);
const id=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u,sha=/^[a-f0-9]{64}$/u;
const validId=(value:unknown):value is string=>typeof value==='string'&&id.test(value);
const validSha=(value:unknown):value is string=>typeof value==='string'&&sha.test(value);
function fail():never {throw new Error('voice-feedback-invalid');}
function identity(reference:FeedbackReference) {
  if(!reference||!validId(reference.voiceId)||!validId(reference.sampleId)||!validSha(reference.audioDigest))return fail();
  const aliases=['audio:'+reference.audioDigest];
  if(reference.source){const s=reference.source;if(!validSha(s.digest)||!Number.isSafeInteger(s.startMs)||!Number.isSafeInteger(s.endMs)||s.startMs<0||s.endMs<=s.startMs||!Number.isSafeInteger(s.channel)||s.channel<0)return fail();aliases.push(`source:${s.digest}:${s.startMs}:${s.endMs}:${s.channel}`);}
  return aliases;
}
function expression(emotion:Emotion,delivery:Delivery) {
  if(!['neutral','happy','sad','angry'].includes(emotion)||!['normal','gentle','whisper'].includes(delivery))return fail();
  return `${emotion}/${delivery}`;
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function transaction<T>(db:DatabaseSync,work:()=>T):T {db.exec('BEGIN IMMEDIATE');try{const value=work();db.exec('COMMIT');return value;}catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}}

const archivePrefix='deleted-feedback:';
function eventDigest(db:DatabaseSync,voiceId:string){
  const hash=createHash('sha256');
  for(const row of db.prepare('SELECT * FROM voice_feedback_events WHERE voice_id=? ORDER BY event_id').iterate(voiceId))
    hash.update(JSON.stringify(row)).update('\n');
  return hash.digest('hex');
}

// Retain proof of the immutable event stream after removing its live projections.
export function archiveFeedback(db:DatabaseSync,voiceId:string){
  const feedback=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_feedback_events'").get();
  if(feedback)verifyReferenceFeedback(db);
  db.prepare('INSERT INTO voice_preferences(scope,value) VALUES(?,?)').run(archivePrefix+voiceId,
    feedback?eventDigest(db,voiceId):createHash('sha256').digest('hex'));
}
function hasPreferences(db:DatabaseSync){
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_preferences'").get();
}

/** Validate copied backup rows before restoration; no source audio is deleted. */
export function verifyReferenceFeedback(db:DatabaseSync) {
  const bad=():never=>{throw new Error('voice-feedback-corrupt');};
  const archived=new Set<string>();
  if(hasPreferences(db)){
    for(const row of db.prepare("SELECT scope,value FROM voice_preferences WHERE scope GLOB 'deleted-feedback:*'").iterate()){
      const id=String(row.scope).slice(archivePrefix.length);
      if(!validId(id)||db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(id,id)
        ||eventDigest(db,id)!==row.value)bad();
      archived.add(id);
    }
  }
  const aliases=db.prepare('SELECT voice_id,alias,canonical_id FROM voice_feedback_aliases').all();
  const canonical=new Set<string>();
  for(const a of aliases){if(!validId(a.voice_id)||!validId(a.canonical_id)||typeof a.alias!=='string'||!/^audio:[a-f0-9]{64}$|^source:[a-f0-9]{64}:\d+:\d+:\d+$/u.test(a.alias))bad();canonical.add(`${a.voice_id}\0${a.canonical_id}`);}
  const histories=new Map<string,{revision:number;state:State;action:string}>();
  const events=db.prepare('SELECT * FROM voice_feedback_events ORDER BY voice_id,canonical_id,expression,revision').all();
  for(const e of events){
    const deleted=archived.has(String(e.voice_id));
    if(!validId(e.event_id)||!validSha(e.request_hash)||!validId(e.voice_id)||!validId(e.canonical_id)||!validId(e.job_id)||!Number.isSafeInteger(e.segment_index)||Number(e.segment_index)<0||!Number.isSafeInteger(e.revision)||Number(e.revision)<1||!Number.isSafeInteger(e.created_at)||typeof e.attribution_json!=='string'||typeof e.expression!=='string'||!deleted&&!canonical.has(`${e.voice_id}\0${e.canonical_id}`))bad();
    let a:FeedbackAttribution;try{a=JSON.parse(e.attribution_json as string);identity(a);}catch{return bad();}
    if(a.voiceId!==e.voice_id||a.jobId!==e.job_id||a.segmentIndex!==e.segment_index||expression(a.emotion,a.delivery)!==e.expression||!Number.isSafeInteger(a.sampleRevision)||a.sampleRevision<1||(a.actualMode!==undefined&&!validExecutionMode(a.actualMode)))bad();
    const alias=db.prepare('SELECT canonical_id FROM voice_feedback_aliases WHERE voice_id=? AND alias=?').get(a.voiceId,'audio:'+a.audioDigest);if(!deleted&&alias?.canonical_id!==e.canonical_id)bad();
    const key=`${e.voice_id}\0${e.canonical_id}\0${e.expression}`,before=histories.get(key),state=before?.state??'trial';
    if(e.revision!==(before?.revision??0)+1||e.prior_state!==state||!['preferred','excluded','undo'].includes(String(e.action))||(e.action==='undo'&&(!before||before.action==='undo')))bad();
    let next:State;if(e.action==='undo'){const prior=db.prepare('SELECT prior_state FROM voice_feedback_events WHERE voice_id=? AND canonical_id=? AND expression=? AND revision=?').get(e.voice_id,e.canonical_id,e.expression,Number(e.revision)-1);next=prior?.prior_state as State;}else next=e.action as State;
    if(!['trial','preferred','excluded'].includes(next))bad();histories.set(key,{revision:Number(e.revision),state:next,action:String(e.action)});
  }
  const preferences=db.prepare('SELECT * FROM voice_feedback_preferences').all();
  for(const key of histories.keys())if(archived.has(key.split('\0')[0]!))histories.delete(key);
  if(preferences.length!==histories.size)bad();
  for(const p of preferences){const h=histories.get(`${p.voice_id}\0${p.canonical_id}\0${p.expression}`);if(!h||h.revision!==p.revision||h.state!==p.state)bad();}
  for(const r of db.prepare('SELECT * FROM voice_feedback_rotations').iterate()){
    if(!validId(r.ticket)||!validSha(r.request_hash)||!validId(r.voice_id)||!validId(r.canonical_id)||!validId(r.sample_id)||typeof r.expression!=='string'||!/^(neutral|happy|sad|angry)\/(normal|gentle|whisper)$/u.test(r.expression)||!Number.isSafeInteger(r.created_at)||!canonical.has(`${r.voice_id}\0${r.canonical_id}`))bad();
  }
}

export class VoiceReferenceFeedback {
  constructor(private readonly db:DatabaseSync) {}
  /** Resolve from a verified frozen segment, never from an untrusted request.
   * Conflicting alias graphs fail closed instead of resurrecting excluded audio. */
  private canonical(ref:FeedbackReference):string {
    if(hasPreferences(this.db)&&this.db.prepare('SELECT 1 FROM voice_preferences WHERE scope=?').get(archivePrefix+ref.voiceId))
      throw Error('voice-library-profile-missing');
    const aliases=identity(ref),existing=new Set<string>();
    for(const alias of aliases){const row=this.db.prepare('SELECT canonical_id AS canonical FROM voice_feedback_aliases WHERE voice_id=? AND alias=?').get(ref.voiceId,alias) as {canonical:string}|undefined;if(row)existing.add(row.canonical);}
    if(existing.size>1)throw new Error('voice-feedback-alias-conflict');
    const canonical=[...existing][0]??`ref_${randomUUID().replaceAll('-','')}`;
    for(const alias of aliases)this.db.prepare('INSERT OR IGNORE INTO voice_feedback_aliases VALUES(?,?,?)').run(ref.voiceId,alias,canonical);
    return canonical;
  }
  /** Caller resolves and authorizes an actually completed segment before entry. */
  record(input:{eventId:string;attribution:FeedbackAttribution;action:'preferred'|'excluded'|'undo';expectedRevision:number}) {
    return transaction(this.db,()=>this.recordInTransaction(input));
  }
  /** Host owns an IMMEDIATE transaction and the snapshot mutation lease. */
  recordInTransaction(input:{eventId:string;attribution:FeedbackAttribution;action:'preferred'|'excluded'|'undo';expectedRevision:number}) {
    const a=input?.attribution;
    if(!input||!validId(input.eventId)||!a||!validId(a.jobId)||!Number.isSafeInteger(a.segmentIndex)||a.segmentIndex<0||!Number.isSafeInteger(a.sampleRevision)||a.sampleRevision<1||(a.engine!==undefined&&!validId(a.engine))||(a.modelDigest!==undefined&&!validSha(a.modelDigest))||(a.rvcModelId!==undefined&&a.rvcModelId!==null&&!validId(a.rvcModelId))||(a.actualMode!==undefined&&!validExecutionMode(a.actualMode))||!['preferred','excluded','undo'].includes(input.action)||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0)return fail();
    const key=expression(a.emotion,a.delivery),requestHash=hash(input);
      const existing=this.db.prepare('SELECT request_hash AS hash,revision,attribution_json AS attributionJson FROM voice_feedback_events WHERE event_id=?').get(input.eventId) as {hash:string;revision:number;attributionJson:string}|undefined;
      if(existing){
        // Events stored before actualMode existed remain idempotent when the
        // same trusted snapshot is replayed after the attribution upgrade.
        let matches=existing.hash===requestHash;
        if(!matches&&a.actualMode!==undefined){try{const prior=JSON.parse(existing.attributionJson);if(prior&&typeof prior==='object'&&!Object.hasOwn(prior,'actualMode')){const {actualMode:_,...legacy}=a;matches=existing.hash===hash({...input,attribution:legacy});}}catch{/* corrupt events cannot authorize a replay */}}
        if(!matches)throw new Error('voice-feedback-idempotency-conflict');return {revision:existing.revision};
      }
      const canonical=this.canonical(a);
      const prior=this.db.prepare('SELECT state,revision FROM voice_feedback_preferences WHERE voice_id=? AND canonical_id=? AND expression=?').get(a.voiceId,canonical,key) as {state:State;revision:number}|undefined;
      const revision=prior?.revision??0;if(revision!==input.expectedRevision)throw new Error('voice-feedback-revision-conflict');
      let state:State=input.action==='undo'?'trial':input.action;
      if(input.action==='undo'){
        const last=this.db.prepare('SELECT action,prior_state AS prior FROM voice_feedback_events WHERE voice_id=? AND canonical_id=? AND expression=? ORDER BY revision DESC LIMIT 1').get(a.voiceId,canonical,key) as {action:string;prior:State}|undefined;
        if(!last||last.action==='undo')throw new Error('voice-feedback-nothing-to-undo');state=last.prior;
      }
      this.db.prepare('INSERT INTO voice_feedback_preferences VALUES(?,?,?,?,?) ON CONFLICT(voice_id,canonical_id,expression) DO UPDATE SET state=excluded.state,revision=excluded.revision').run(a.voiceId,canonical,key,state,revision+1);
      this.db.prepare('INSERT INTO voice_feedback_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(input.eventId,requestHash,a.voiceId,canonical,key,a.jobId,a.segmentIndex,JSON.stringify(a),input.action,prior?.state??'trial',revision+1,Date.now());
      return {revision:revision+1,state,canonicalId:canonical};
  }
  inspectReference(ref:FeedbackReference,emotion:Emotion,delivery:Delivery) {
    const key=expression(emotion,delivery),matches=new Set<string>();
    for(const alias of identity(ref)){const row=this.db.prepare('SELECT canonical_id FROM voice_feedback_aliases WHERE voice_id=? AND alias=?').get(ref.voiceId,alias) as {canonical_id:string}|undefined;if(row)matches.add(row.canonical_id);}
    if(matches.size>1)throw new Error('voice-feedback-alias-conflict');
    if(!matches.size)return {state:'trial' as State,revision:0,canonicalId:null};
    const row=this.db.prepare('SELECT state,revision FROM voice_feedback_preferences WHERE voice_id=? AND canonical_id=? AND expression=?').get(ref.voiceId,[...matches][0],key) as {state:State;revision:number}|undefined;
    return {...(row??{state:'trial' as State,revision:0}),canonicalId:[...matches][0]!};
  }
  getPreference(ref:FeedbackReference,emotion:Emotion,delivery:Delivery) {
    const {state,revision}=this.inspectReference(ref,emotion,delivery);return {state,revision};
  }
  /** Choose from an already-authorized bounded candidate set; caller freezes
   * ticket/selection and rechecks exclusion immediately before dispatch. */
  reserve(input:{ticket:string;voiceId:string;emotion:Emotion;delivery:Delivery;candidates:FeedbackReference[];explore:boolean;avoidCanonicalId?:string;previousSampleId?:string}) {
    if(!input||!validId(input.ticket)||!validId(input.voiceId)||!Array.isArray(input.candidates)||input.candidates.length<1||input.candidates.length>500||typeof input.explore!=='boolean'||(input.avoidCanonicalId!==undefined&&!validId(input.avoidCanonicalId))||(input.previousSampleId!==undefined&&!validId(input.previousSampleId)))return fail();
    const key=expression(input.emotion,input.delivery),requestHash=hash(input);
    return transaction(this.db,()=>{
      const old=this.db.prepare('SELECT request_hash AS hash,canonical_id AS canonicalId,sample_id AS sampleId FROM voice_feedback_rotations WHERE ticket=?').get(input.ticket) as {hash:string;canonicalId:string;sampleId:string}|undefined;
      if(old){if(old.hash!==requestHash)throw new Error('voice-feedback-idempotency-conflict');return {canonicalId:old.canonicalId,sampleId:old.sampleId};}
      const unique=new Map<string,FeedbackReference>();
      for(const candidate of input.candidates){if(candidate.voiceId!==input.voiceId)return fail();const canonical=this.canonical(candidate);if(!unique.has(canonical))unique.set(canonical,candidate);}
      const ranked=[...unique].map(([canonical,ref])=>{
        const pref=this.db.prepare('SELECT state FROM voice_feedback_preferences WHERE voice_id=? AND canonical_id=? AND expression=?').get(input.voiceId,canonical,key) as {state:State}|undefined;
        const count=this.db.prepare('SELECT count(*) AS n FROM voice_feedback_rotations WHERE voice_id=? AND canonical_id=? AND expression=?').get(input.voiceId,canonical,key) as {n:number};
        return {canonical,ref,state:pref?.state??'trial',count:count.n};
      }).filter(x=>x.state!=='excluded'&&x.canonical!==input.avoidCanonicalId);
      if(!ranked.length)throw new Error('voice-feedback-no-reference');
      ranked.sort((a,b)=>Number(b.ref.sampleId===input.previousSampleId)-Number(a.ref.sampleId===input.previousSampleId)
        ||Number(input.explore?a.state!=='trial':a.state!=='preferred')-Number(input.explore?b.state!=='trial':b.state!=='preferred')
        ||a.count-b.count||a.canonical.localeCompare(b.canonical));
      const selected=ranked[0]!;this.db.prepare('INSERT INTO voice_feedback_rotations VALUES(?,?,?,?,?,?,?)').run(input.ticket,requestHash,input.voiceId,key,selected.canonical,selected.ref.sampleId,Date.now());
      return {canonicalId:selected.canonical,sampleId:selected.ref.sampleId};
    });
  }
  isExcluded(ref:FeedbackReference,emotion:Emotion,delivery:Delivery) {
    const key=expression(emotion,delivery);
    return transaction(this.db,()=>{const canonical=this.canonical(ref);const row=this.db.prepare('SELECT state FROM voice_feedback_preferences WHERE voice_id=? AND canonical_id=? AND expression=?').get(ref.voiceId,canonical,key) as {state:State}|undefined;return row?.state==='excluded';});
  }
}

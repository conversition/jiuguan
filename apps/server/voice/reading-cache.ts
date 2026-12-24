import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {groupExpressionPlanV2, type ExpressionPlanV2, type ExpressionSpanV2} from './expression-plan-v2.ts';
import {VOICE_PAUSES_MS, type VoicePauseAfterMs} from './planner.ts';
import {voiceParagraphs} from './selection.ts';

/** One analysis, many playbacks. Two stable indexes live beside the existing
 * job/snapshot tables: a per-paragraph reading plan (cheap to the director) and
 * the current playable version of a selected paragraph set. Random job ids stay
 * purely as execution tracking; neither index depends on attempt ids, profile
 * display names, rotation cursors or task creation time. */
export const VOICE_READING_SCHEMA_VERSION = 10;
export const READING_PLAN_PROTOCOL = 'expression-v2';
const APPLICATION_ID = 1246189135;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const isId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
/** Source digests are host-owned opaque strings; only their shape is bounded. */
const isSourceDigest = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 256;
const fail = (code = 'voice-reading-cache-invalid'): never => { throw new Error(code); };

export function createReadingCacheSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS voice_reading_plans(
      plan_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL, partition TEXT NOT NULL, message_id INTEGER NOT NULL,
      source_kind TEXT NOT NULL, paragraph_index INTEGER NOT NULL,
      text_digest TEXT NOT NULL, characters_digest TEXT NOT NULL,
      protocol TEXT NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('claimed','dispatched','saved','failed')),
      spans_json TEXT, pause_after_ms INTEGER, route TEXT,
      job_id TEXT NOT NULL, error_code TEXT, dispatched_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS voice_reading_plans_message ON voice_reading_plans(session_id,partition,message_id);
    CREATE INDEX IF NOT EXISTS voice_reading_plans_job ON voice_reading_plans(job_id);
    CREATE TABLE IF NOT EXISTS voice_reading_renders(
      render_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL, partition TEXT NOT NULL, message_id INTEGER NOT NULL,
      source_digest TEXT NOT NULL, plan_keys_json TEXT NOT NULL, settings_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')),
      job_id TEXT NOT NULL, asset_id TEXT, asset_digest TEXT, duration_ms INTEGER,
      error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS voice_reading_renders_job ON voice_reading_renders(job_id);`);
}

/** Explicit v9 -> v10 migration; host runs it under the same exclusive gate as
 * the other voice schema upgrades. Older databases never create these tables
 * implicitly, so a restore cannot silently accept a mixed schema. */
export function migrateReadingCache(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA application_id').get()?.application_id) !== APPLICATION_ID
    || Number(db.prepare('PRAGMA user_version').get()?.user_version) !== VOICE_READING_SCHEMA_VERSION - 1)
    throw new Error('voice-reading-schema-unsupported');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('voice_reading_plans','voice_reading_renders') LIMIT 1").get())
      throw new Error('voice-reading-schema-unsupported');
    createReadingCacheSchema(db);
    db.exec(`PRAGMA user_version=${VOICE_READING_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw error; }
}

/** Structural check used by snapshot restore and by the service before trusting
 * a cached plan. Keeps the persisted index honest without a full re-analysis. */
export function verifyReadingCache(db: DatabaseSync) {
  if (db.prepare('SELECT 1 FROM voice_reading_plans WHERE state NOT IN (\'claimed\',\'dispatched\',\'saved\',\'failed\') LIMIT 1').get()) fail();
  if (db.prepare("SELECT 1 FROM voice_reading_plans WHERE state='dispatched' AND dispatched_at IS NULL LIMIT 1").get()) fail();
  if (db.prepare(`SELECT 1 FROM voice_reading_plans WHERE length(text_digest)<>64 OR text_digest GLOB '*[^0-9a-f]*'
    OR length(characters_digest)<>64 OR characters_digest GLOB '*[^0-9a-f]*' OR protocol<>'${READING_PLAN_PROTOCOL}'
    OR paragraph_index<0 OR revision<0 OR (state='saved')<>(spans_json IS NOT NULL) LIMIT 1`).get()) fail();
  if (db.prepare(`SELECT 1 FROM voice_reading_plans WHERE state='saved' AND (pause_after_ms IS NULL
    OR pause_after_ms NOT IN (0,180,350,650) OR route IS NULL) LIMIT 1`).get()) fail();
  if (db.prepare(`SELECT 1 FROM voice_reading_renders WHERE length(plan_keys_json)<4 OR length(settings_digest)<>64
    OR settings_digest GLOB '*[^0-9a-f]*' OR (state='ready')<>(asset_id IS NOT NULL) LIMIT 1`).get()) fail();
  if (db.prepare("SELECT 1 FROM voice_reading_renders WHERE state='ready' AND (asset_digest IS NULL OR length(asset_digest)<>64) LIMIT 1").get()) fail();
}

/** Characters alone identify what the director was asked to attribute. Voice
 * profile choice, bindings and RVC live in the render settings instead. */
export function readingCharactersDigest(characters: ReadonlyArray<{id: string; name: string; aliases?: readonly string[]}>) {
  const normalized = characters.map(character => ({id: character.id, name: character.name,
    ...(character.aliases ? {aliases: [...character.aliases].sort()} : {})})).sort((a, b) => a.id.localeCompare(b.id));
  return sha(JSON.stringify(normalized));
}

export interface ReadingBlock { index: number; text: string; textDigest: string; planKey: string }
export interface ReadingContext { blocks: ReadingBlock[]; text: string; charactersDigest: string }

/** The user's "read this text" unit is one message body, which may contain many
 * paragraphs. The plan is still indexed per paragraph so an overlapping later
 * selection reuses what already exists. */
export function readingContext(input: {
  sessionId: string; partition: string; messageId: number; sourceKind: string; revision: number; screenplayDigest?: string;
  text: string; selected?: readonly number[]; characters: ReadonlyArray<{id: string; name: string; aliases?: readonly string[]}>;
}): ReadingContext {
  if (!isId(input.sessionId) || !['nsf', 'nsfw'].includes(input.partition) || !Number.isSafeInteger(input.messageId) || input.messageId < 0
    || !['accepted', 'manual-legacy'].includes(input.sourceKind) || !Number.isSafeInteger(input.revision) || input.revision < 0
    || input.screenplayDigest !== undefined && !isSourceDigest(input.screenplayDigest)
    || typeof input.text !== 'string') fail('voice-selection-invalid');
  const paragraphs = voiceParagraphs(input.text);
  const selected = input.selected === undefined ? paragraphs.map(paragraph => paragraph.index) : [...input.selected].sort((a, b) => a - b);
  if (new Set(selected).size !== selected.length) fail('voice-selection-invalid');
  const charactersDigest = readingCharactersDigest(input.characters);
  const blocks: ReadingBlock[] = [];
  for (const index of selected) {
    const paragraph = paragraphs[index];
    if (!paragraph) fail('voice-selection-invalid');
    const textDigest = sha(paragraph.text);
    blocks.push({ index, text: paragraph.text, textDigest,
      planKey: sha(JSON.stringify(['reading-plan-v1', input.sessionId, input.partition, input.messageId, input.sourceKind,
        index, textDigest, charactersDigest, READING_PLAN_PROTOCOL, input.revision,
        // Identical words may have a different speaker and delivery in the scene.
        ...(input.screenplayDigest ? [input.screenplayDigest] : [])])) });
  }
  if (!blocks.length) fail('voice-selection-invalid');
  return { blocks, text: blocks.map(block => block.text).join('\n\n'), charactersDigest };
}

export function readingSettingsDigest(cast: {
  characterModels?:ReadonlyArray<{characterId:string;modelId:string}>;
  characters: ReadonlyArray<{id: string}>; bindings: ReadonlyArray<{characterId: string; voiceId: string}>;
  rvcBindings?: ReadonlyArray<{voiceId: string; modelId: string}>; deliveryBindings?: ReadonlyArray<{voiceId: string; delivery: string}>;
  referenceModes?: ReadonlyArray<{voiceId: string; mode: string}>; continuousReading?: true;
}, fallbackVoiceId?:string) {
  // Engine identity is deliberately absent: a finished render must stay playable
  // with the reading model disabled, the GPU stopped or the engine upgraded.
  const settings = {
    // Bumped with the speaker-fallback rule: v1 renders cannot be mistaken for
    // versions produced under the current attribution policy.
    strategy: 'speaker-fallback-v2',
    // Two already-bound profiles can trade places as the narrator without
    // changing the set of language modes, bindings or automatic models.
    ...(fallbackVoiceId&&new Set(cast.bindings.map(b=>b.voiceId)).size>1?{fallbackVoiceId}:{}),
    characters: [...cast.characters].map(character => character.id).sort(),
    bindings: [...cast.bindings].map(binding => [binding.characterId, binding.voiceId]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ...(cast.characterModels?.length?{characterModels:[...cast.characterModels].sort((a,b)=>a.characterId.localeCompare(b.characterId))}:{}),
    rvc: [...(cast.rvcBindings ?? [])].map(binding => [binding.voiceId, binding.modelId]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    delivery: [...(cast.deliveryBindings ?? [])].map(binding => [binding.voiceId, binding.delivery]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    modes: [...(cast.referenceModes ?? [])].map(entry => [entry.voiceId, entry.mode]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    continuous: cast.continuousReading === true,
  };
  return sha(JSON.stringify(settings));
}

/** Selection order is part of the key: the same paragraphs read in another
 * order are another playback, not a replay of the first one. */
export function readingRenderKey(planKeys: readonly string[], settingsDigest: string) {
  if (!planKeys.length || planKeys.some(key => !isSha(key)) || !isSha(settingsDigest)) fail();
  return sha(JSON.stringify(['reading-render-v1', [...planKeys], settingsDigest]));
}

export interface ClaimInput { planKey: string; sessionId: string; partition: string; messageId: number; sourceKind: string;
  paragraphIndex: number; textDigest: string; charactersDigest: string; revision: number; jobId: string }

/** Must run inside the caller's short write transaction together with the job
 * insert. Only one process drains voice jobs, so an existing claim belonging to
 * another job can only be a crash leftover and is taken over deliberately. */
export function claimReadingPlans(db: DatabaseSync, rows: readonly ClaimInput[]): number[] {
  if (!rows.length) return [];
  const now = Date.now(), missing: number[] = [];
  const read = db.prepare('SELECT state,job_id AS jobId,text_digest AS textDigest FROM voice_reading_plans WHERE plan_key=?');
  const insert = db.prepare(`INSERT INTO voice_reading_plans(plan_key,session_id,partition,message_id,source_kind,paragraph_index,
    text_digest,characters_digest,protocol,revision,state,spans_json,pause_after_ms,route,job_id,error_code,dispatched_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'claimed',NULL,NULL,NULL,?,NULL,NULL,?,?)`);
  const takeOver = db.prepare("UPDATE voice_reading_plans SET state='claimed',job_id=?,error_code=NULL,spans_json=NULL,pause_after_ms=NULL,route=NULL,dispatched_at=NULL,updated_at=? WHERE plan_key=?");
  for (const [index, row] of rows.entries()) {
    if (!isSha(row.planKey) || !isSha(row.textDigest) || !isSha(row.charactersDigest) || !isId(row.jobId)) fail();
    const existing = read.get(row.planKey) as { state: string; jobId: string; textDigest: string } | undefined;
    if (existing && existing.textDigest !== row.textDigest) fail();
    if (existing?.state === 'saved') continue;
    if (!existing) {
      insert.run(row.planKey, row.sessionId, row.partition, row.messageId, row.sourceKind, row.paragraphIndex,
        row.textDigest, row.charactersDigest, READING_PLAN_PROTOCOL, row.revision, row.jobId, now, now);
      missing.push(index);
      continue;
    }
    if (existing.state === 'claimed' || existing.state === 'dispatched') {
      // Another live attempt owns this paragraph: wait for its shared result
      // instead of paying for the same analysis twice.
      if (existing.jobId !== row.jobId) throw new Error('voice-reading-busy');
      // Our own attempt already reached the provider. A restart may not resend it.
      if (existing.state === 'dispatched') throw new Error('voice-director-outcome-unknown');
    }
    takeOver.run(row.jobId, now, row.planKey);
    missing.push(index);
  }
  return missing;
}

/** Persist "sent, outcome unknown" before the provider call so a crash or a
 * restart can never resend the same request implicitly. */
export function markReadingDispatch(db: DatabaseSync, keys: readonly string[], jobId: string) {
  if (!isId(jobId)) fail();
  const now = Date.now();
  const mark = db.prepare("UPDATE voice_reading_plans SET state='dispatched',dispatched_at=?,updated_at=? WHERE plan_key=? AND job_id=? AND state='claimed'");
  db.exec('SAVEPOINT voice_plan_dispatch');
  try{
    for(const key of keys){
      if(!isSha(key))fail();
      if(mark.run(now,now,key,jobId).changes!==1){
        const existing=db.prepare('SELECT state,job_id FROM voice_reading_plans WHERE plan_key=?').get(key);
        fail(existing?.job_id===jobId&&existing.state==='dispatched'?'voice-director-outcome-unknown':'voice-reading-busy');
      }
    }
    db.exec('RELEASE voice_plan_dispatch');
  }catch(error){
    db.exec('ROLLBACK TO voice_plan_dispatch; RELEASE voice_plan_dispatch');
    throw error;
  }
}

/** Only an explicit user retry releases an unconfirmed dispatch. */
export function releaseReadingDispatch(db: DatabaseSync, jobId: string) {
  if (!isId(jobId)) return;
  db.prepare("UPDATE voice_reading_plans SET state='claimed',dispatched_at=NULL,updated_at=? WHERE job_id=? AND state='dispatched'")
    .run(Date.now(), jobId);
}

export interface StoredReadingPlan { spans: ExpressionSpanV2[]; pauseAfterMs: VoicePauseAfterMs; route: string }

export function saveReadingPlan(db: DatabaseSync, input: { planKey: string; jobId: string; spans: readonly ExpressionSpanV2[];
  pauseAfterMs: VoicePauseAfterMs; route: string }) {
  if (!isSha(input.planKey) || !isId(input.jobId) || typeof input.route !== 'string' || !input.route || input.route.length > 200
    || !VOICE_PAUSES_MS.includes(input.pauseAfterMs) || !Array.isArray(input.spans) || !input.spans.length) fail();
  const json = JSON.stringify(input.spans);
  const updated = db.prepare(`UPDATE voice_reading_plans SET state='saved',spans_json=?,pause_after_ms=?,route=?,error_code=NULL,updated_at=?
    WHERE plan_key=? AND state IN ('claimed','dispatched') AND job_id=?`).run(json, input.pauseAfterMs, input.route, Date.now(), input.planKey, input.jobId);
  if (Number(updated.changes) !== 1) fail('voice-reading-plan-conflict');
}

export function failReadingPlans(db: DatabaseSync, input: { keys: readonly string[]; jobId: string; errorCode: string }) {
  const mark = db.prepare("UPDATE voice_reading_plans SET state='failed',error_code=?,updated_at=? WHERE plan_key=? AND state IN ('claimed','dispatched') AND job_id=?");
  const now = Date.now();
  for (const key of input.keys) if (isSha(key)) mark.run(input.errorCode.slice(0, 200), now, key, input.jobId);
}

export function readReadingPlans(db: DatabaseSync, keys: readonly string[]): Map<string, StoredReadingPlan> {
  const output = new Map<string, StoredReadingPlan>();
  if (!keys.length) return output;
  const query = db.prepare("SELECT spans_json AS json,pause_after_ms AS pauseAfterMs,route FROM voice_reading_plans WHERE plan_key=? AND state='saved'");
  for (const key of keys) {
    if (!isSha(key)) fail();
    const row = query.get(key) as { json: string | null; pauseAfterMs: number | null; route: string | null } | undefined;
    if (!row || typeof row.json !== 'string' || !Number.isSafeInteger(row.pauseAfterMs) || typeof row.route !== 'string') continue;
    let spans: unknown;
    try { spans = JSON.parse(row.json); } catch { continue; }
    if (!Array.isArray(spans) || !spans.length) continue;
    if (!VOICE_PAUSES_MS.includes(row.pauseAfterMs as VoicePauseAfterMs)) continue;
    const valid = spans.every(span => span && typeof span === 'object' && Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)
      && span.end > span.start && typeof span.uncertain === 'boolean' && VOICE_PAUSES_MS.includes(span.pauseAfterMs));
    if (!valid) continue;
    output.set(key, { spans: spans as ExpressionSpanV2[], pauseAfterMs: row.pauseAfterMs as VoicePauseAfterMs, route: row.route });
  }
  return output;
}

/** Split one selection-level plan into per-paragraph relative minutes of work.
 * The paragraph boundary pause is preserved separately so the composed plan can
 * re-insert it, and the last paragraph never keeps trailing silence. */
export function sliceReadingPlan(plan: ExpressionPlanV2, blocks: readonly ReadingBlock[]): Map<string, StoredReadingPlan> {
  const output = new Map<string, StoredReadingPlan>();
  let offset = 0;
  for (const [position, block] of blocks.entries()) {
    const start = offset, end = start + block.text.length;
    if (plan.text.slice(start, end) !== block.text) fail('voice-plan-invalid');
    const relative: ExpressionSpanV2[] = [];
    let boundary: VoicePauseAfterMs = 0;
    for (const span of plan.spans) {
      const from = Math.max(span.start, start), to = Math.min(span.end, end);
      if (to <= from) continue;
      if (span.start < end && span.end >= end) boundary = span.pauseAfterMs;
      relative.push({ start: from - start, end: to - start, characterId: span.characterId, uncertain: span.uncertain,
        emotion: span.emotion, delivery: span.delivery, pauseAfterMs: 0 });
    }
    if (!relative.length) fail('voice-plan-invalid');
    // Spans inside one paragraph never carry trailing silence; the boundary
    // pause between paragraphs is stored beside them.
    relative.at(-1)!.pauseAfterMs = 0;
    output.set(block.planKey, { spans: relative, pauseAfterMs: position === blocks.length - 1 ? 0 : boundary, route: 'expression-v2' });
    offset = end + 2;
  }
  if (plan.text.length !== offset - 2) fail('voice-plan-invalid');
  return output;
}

/** Recompose a selection-level plan from stored per-paragraph plans. */
export function composeReadingPlan(blocks: readonly ReadingBlock[], plans: ReadonlyMap<string, StoredReadingPlan>): ExpressionPlanV2 {
  const spans: ExpressionSpanV2[] = [];
  let offset = 0;
  for (const [position, block] of blocks.entries()) {
    const stored = plans.get(block.planKey);
    if (!stored) throw new Error('voice-reading-plan-missing');
    const own = stored.spans.map(span => ({ ...span, start: offset + span.start, end: offset + span.end, pauseAfterMs: 0 as VoicePauseAfterMs }));
    if (!own.length) fail('voice-reading-plan-missing');
    const last = own.at(-1)!;
    if (last.end !== offset + block.text.length) fail('voice-reading-plan-missing');
    if (position === blocks.length - 1) last.pauseAfterMs = 0;
    else { last.end += 2; last.pauseAfterMs = stored.pauseAfterMs; }
    spans.push(...own);
    offset = last.end;
  }
  const plan: ExpressionPlanV2 = { version: 2, text: blocks.map(block => block.text).join('\n\n'), spans };
  groupExpressionPlanV2(plan);
  return plan;
}

export interface ReadingRender { state: 'pending' | 'ready' | 'failed'; jobId: string; assetId: string | null; sourceDigest: string }

const previousKey=(renderKey:string)=>sha('voice-last-playable-v1:'+renderKey);

/** Explicit re-takes retain the playable pointer. A failed new job never
 * discards the previous audio. Reserved/pending jobs must not be displaced. */
export function beginReadingRetake(db:DatabaseSync,renderKey:string,sourceDigest:string,reanalyse:readonly string[]){
  if(!isSha(renderKey)||!isSourceDigest(sourceDigest))fail();
  const pointer=db.prepare('SELECT state FROM voice_reading_renders WHERE render_key=? AND source_digest=?').get(renderKey,sourceDigest);
  if(pointer?.state==='pending')fail('voice-reading-busy');
  if(pointer?.state==='ready')db.prepare('UPDATE OR REPLACE voice_reading_renders SET render_key=? WHERE render_key=?').run(previousKey(renderKey),renderKey);
  const release=db.prepare(`UPDATE voice_reading_plans SET state='failed',spans_json=NULL,pause_after_ms=NULL,route=NULL,updated_at=?
    WHERE plan_key=? AND state='saved' AND route LIKE 'rules:voice-director-%'`);
  for(const key of reanalyse)release.run(Date.now(),key);
}

export function readReadingRender(db: DatabaseSync, renderKey: string): ReadingRender | null {
  if (!isSha(renderKey)) fail();
  const select=db.prepare("SELECT state,job_id AS jobId,asset_id AS assetId,source_digest AS sourceDigest FROM voice_reading_renders WHERE render_key=?");
  let row = select.get(renderKey) as ReadingRender|undefined;
  if(row?.state==='failed'){
    const previous=select.get(previousKey(renderKey)) as ReadingRender|undefined;
    if(previous?.state==='ready'&&previous.sourceDigest===row.sourceDigest)row=previous;
  }
  if (!row || !['pending', 'ready', 'failed'].includes(row.state) || !isId(row.jobId)) return null;
  return { state: row.state as ReadingRender['state'], jobId: row.jobId, assetId: row.assetId, sourceDigest: row.sourceDigest };
}

/** Same transaction as the job insert and our parse claims. A pending or ready
 * row for the same source digest is never hijacked here; only a failed row, or
 * one describing an already changed source, may be taken over. */
export function claimReadingRender(db: DatabaseSync, input: { renderKey: string; sessionId: string; partition: string; messageId: number;
  sourceDigest: string; planKeys: readonly string[]; settingsDigest: string; jobId: string }) {
  if (!isSha(input.renderKey) || !isSourceDigest(input.sourceDigest) || !isSha(input.settingsDigest) || !isId(input.jobId)) fail();
  const now = Date.now();
  db.prepare(`INSERT INTO voice_reading_renders(render_key,session_id,partition,message_id,source_digest,plan_keys_json,settings_digest,
    state,job_id,asset_id,asset_digest,duration_ms,error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'pending',?,NULL,NULL,NULL,NULL,?,?)
    ON CONFLICT(render_key) DO UPDATE SET state='pending',job_id=excluded.job_id,asset_id=NULL,asset_digest=NULL,duration_ms=NULL,
      error_code=NULL,source_digest=excluded.source_digest,plan_keys_json=excluded.plan_keys_json,settings_digest=excluded.settings_digest,
      updated_at=excluded.updated_at
    WHERE voice_reading_renders.state='failed' OR voice_reading_renders.source_digest<>excluded.source_digest`)
    .run(input.renderKey, input.sessionId, input.partition, input.messageId, input.sourceDigest, JSON.stringify([...input.planKeys]),
      input.settingsDigest, input.jobId, now, now);
}

export function publishReadingRender(db: DatabaseSync, input: { renderKey: string; jobId: string; assetId: string;
  assetDigest: string; durationMs: number; sourceDigest: string; replace?: boolean }) {
  if (!isSha(input.renderKey) || !isId(input.jobId) || !isId(input.assetId) || !isSha(input.assetDigest)
    || !Number.isSafeInteger(input.durationMs) || input.durationMs < 0 || !isSourceDigest(input.sourceDigest)) fail();
  const now = Date.now();
  const updated = input.replace
    ? db.prepare(`UPDATE voice_reading_renders SET state='ready',asset_id=?,asset_digest=?,duration_ms=?,source_digest=?,error_code=NULL,updated_at=?
        WHERE render_key=? AND job_id=?`).run(input.assetId, input.assetDigest, input.durationMs, input.sourceDigest, now, input.renderKey, input.jobId)
    : db.prepare(`UPDATE voice_reading_renders SET state='ready',asset_id=?,asset_digest=?,duration_ms=?,error_code=NULL,updated_at=?
        WHERE render_key=? AND job_id=? AND state='pending'`).run(input.assetId, input.assetDigest, input.durationMs, now, input.renderKey, input.jobId);
  return Number(updated.changes) === 1;
}

/** A failed newer attempt never displaces a still playable version. */
export function failReadingRender(db: DatabaseSync, input: { renderKey: string; jobId: string; errorCode: string }) {
  if (!isSha(input.renderKey) || !isId(input.jobId)) return;
  db.prepare("UPDATE voice_reading_renders SET state='failed',error_code=?,updated_at=? WHERE render_key=? AND job_id=? AND state='pending'")
    .run(input.errorCode.slice(0, 200), Date.now(), input.renderKey, input.jobId);
}

export function failReadingRenderForJob(db: DatabaseSync, jobId: string, errorCode: string) {
  if (!isId(jobId)) return;
  db.prepare("UPDATE voice_reading_renders SET state='failed',error_code=?,updated_at=? WHERE job_id=? AND state='pending'")
    .run(errorCode.slice(0, 200), Date.now(), jobId);
}

/** Terminal failure of one attempt: its unfinished plans and its own pending
 * render pointer become retryable, while every saved plan and playable version
 * stays untouched. */
export function failReadingJob(db: DatabaseSync, jobId: string, errorCode: string) {
  if (!isId(jobId)) return;
  const now = Date.now();
  db.prepare("UPDATE voice_reading_plans SET state='failed',error_code=?,updated_at=? WHERE job_id=? AND state IN ('claimed','dispatched')")
    .run(errorCode.slice(0, 200), now, jobId);
  db.prepare("UPDATE voice_reading_renders SET state='failed',error_code=?,updated_at=? WHERE job_id=? AND state='pending'")
    .run(errorCode.slice(0, 200), now, jobId);
}

export function deleteReadingSession(db: DatabaseSync, sessionId: string) {
  if (!isId(sessionId)) fail();
  db.prepare('DELETE FROM voice_reading_renders WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM voice_reading_plans WHERE session_id=?').run(sessionId);
}

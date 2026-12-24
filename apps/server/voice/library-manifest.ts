import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { VoiceLibraryStore, type LibrarySample } from './library-store.ts';

export interface VoiceManifestModel {
  engine: string; modelDigest: string; instructionVersion: string; selectorVersion: string; renderVersion: number;
}
export interface VoiceManifestInput {
  voiceIds: readonly string[]; candidates: readonly LibrarySample[]; model: VoiceManifestModel;
}
export interface VoiceManifestRecord { id: string; digest: string; payload: unknown; createdAt: number }
const id = (v: unknown): v is string => typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const hex = (v: unknown): v is string => typeof v==='string' && /^[a-f0-9]{64}$/u.test(v);
const fail = (code='invalid'): never => { throw new Error(`voice-manifest-${code}`); };
const stable = (s: LibrarySample): LibrarySample => ({voiceId:s.voiceId,sampleId:s.sampleId,revision:s.revision,audioDigest:s.audioDigest,
  status:s.status,language:s.language,emotion:s.emotion,delivery:s.delivery,isDefault:s.isDefault,referenceText:s.referenceText,createdAt:s.createdAt});
const hashManifest = (payload: string, samples: readonly string[]) => {
  const hash=createHash('sha256').update('jiuguan-voice-manifest-v1\n').update(payload).update('\n');
  for (const sample of samples) hash.update(sample).update('\n');
  return hash.digest('hex');
};

/** Atomic DB snapshot and logical pins. Host must verify every candidate audio
 * before calling and make GC honor pins; this function does not open files. */
export function freezeVoiceManifest(db: DatabaseSync, input: VoiceManifestInput): VoiceManifestRecord {
  if (!input || !Array.isArray(input.voiceIds) || input.voiceIds.length<1 || input.voiceIds.length>256
      || input.voiceIds.some(v=>!id(v)) || new Set(input.voiceIds).size!==input.voiceIds.length
      || !Array.isArray(input.candidates) || !input.model || !id(input.model.engine) || !hex(input.model.modelDigest)
      || !id(input.model.instructionVersion) || !id(input.model.selectorVersion)
      || !Number.isSafeInteger(input.model.renderVersion) || input.model.renderVersion<1) fail();
  const voiceIds=[...input.voiceIds].sort();
  db.exec('BEGIN IMMEDIATE');
  try {
    const library=new VoiceLibraryStore(db), expected:LibrarySample[]=[];
    const profiles: Array<{voiceId:string;name:string;defaultDelivery:string;rvcModelId:string|null;legacy:boolean}> = [];
    for (const voiceId of voiceIds) {
      const pack=db.prepare('SELECT name,default_delivery AS defaultDelivery FROM voice_packs WHERE id=?').get(voiceId) as {name:string;defaultDelivery:string}|undefined;
      const draft=db.prepare('SELECT name FROM voice_library_drafts WHERE id=?').get(voiceId) as {name:string}|undefined;
      if ((!pack && !draft) || (pack && draft)) fail('profile-missing');
      const rvc=db.prepare('SELECT model_id AS modelId FROM voice_rvc_bindings WHERE voice_id=?').get(voiceId) as {modelId:string}|undefined;
      // ASMR's compatibility WAV is a mutable copy of a versioned sample.
      const hasLegacy=!!pack&&!voiceId.startsWith('voice_asmr_');
      profiles.push({voiceId,name:pack?.name ?? draft!.name,defaultDelivery:pack?.defaultDelivery ?? 'neutral',rvcModelId:rvc?.modelId ?? null,legacy:hasLegacy});
      let cursor:string|undefined;
      do { const page=library.listSamples(voiceId,{limit:200,cursor}); expected.push(...page.items); cursor=page.nextCursor ?? undefined; } while(cursor);
      if (hasLegacy) {
        const legacyId=`legacy_${createHash('sha256').update(voiceId).digest('hex')}`;
        const provided=input.candidates.filter(s=>s.voiceId===voiceId && s.sampleId===legacyId);
        if (provided.length!==1 || !hex(provided[0].audioDigest)) fail('legacy-unverified');
        const legacy=library.getLegacySample(voiceId,provided[0].audioDigest);
        if (!legacy) throw new Error('voice-manifest-legacy-unverified'); expected.push(legacy);
      }
    }
    const order=(a:LibrarySample,b:LibrarySample)=>a.voiceId.localeCompare(b.voiceId,'en') || a.sampleId.localeCompare(b.sampleId,'en');
    const expectedJson=expected.sort(order).map(s=>JSON.stringify(stable(s)));
    const supplied=[...input.candidates].sort(order).map(s=>JSON.stringify(stable(s)));
    if (expectedJson.length!==supplied.length || expectedJson.some((v,i)=>v!==supplied[i])) fail('stale-candidates');
    const model={engine:input.model.engine,modelDigest:input.model.modelDigest,instructionVersion:input.model.instructionVersion,
      selectorVersion:input.model.selectorVersion,renderVersion:input.model.renderVersion};
    const payload=JSON.stringify({version:1,profiles,model}),digest=hashManifest(payload,expectedJson);
    const existing=db.prepare('SELECT id,digest,payload_json AS payloadJson,created_at AS createdAt FROM voice_library_manifests WHERE digest=?').get(digest) as {id:string;digest:string;payloadJson:string;createdAt:number}|undefined;
    if (existing) { db.exec('COMMIT'); return {id:existing.id,digest:existing.digest,payload:JSON.parse(existing.payloadJson),createdAt:existing.createdAt}; }
    const manifestId=`manifest_${randomUUID().replaceAll('-','')}`,createdAt=Date.now();
    db.prepare('INSERT INTO voice_library_manifests VALUES (?,?,?,?)').run(manifestId,digest,payload,createdAt);
    const insert=db.prepare('INSERT INTO voice_library_manifest_samples VALUES (?,?,?,?,?,?,?)');
    for (const [ordinal,json] of expectedJson.entries()) { const s=JSON.parse(json) as LibrarySample; insert.run(manifestId,ordinal,s.voiceId,s.sampleId,s.revision,s.audioDigest,json); }
    db.exec('COMMIT'); return {id:manifestId,digest,payload:JSON.parse(payload),createdAt};
  } catch (error) { try {db.exec('ROLLBACK');} catch {} throw error; }
}

export function readVoiceManifest(db: DatabaseSync, manifestId: string, options: {afterOrdinal?:number;limit?:number} = {}) {
  if (!id(manifestId) || !Number.isSafeInteger(options.afterOrdinal ?? -1) || (options.afterOrdinal ?? -1)<-1
      || !Number.isSafeInteger(options.limit ?? 50) || (options.limit ?? 50)<1 || (options.limit ?? 50)>200) fail();
  const manifest=db.prepare('SELECT id,digest,payload_json AS payloadJson,created_at AS createdAt FROM voice_library_manifests WHERE id=?').get(manifestId) as {id:string;digest:string;payloadJson:string;createdAt:number}|undefined;
  if (!manifest) throw new Error('voice-manifest-missing');
  const limit=options.limit ?? 50;
  const rows=db.prepare('SELECT ordinal,sample_json AS sampleJson FROM voice_library_manifest_samples WHERE manifest_id=? AND ordinal>? ORDER BY ordinal LIMIT ?')
    .all(manifestId,options.afterOrdinal ?? -1,limit+1) as Array<{ordinal:number;sampleJson:string}>;
  const page=rows.slice(0,limit);
  return {id:manifest.id,digest:manifest.digest,payload:JSON.parse(manifest.payloadJson),createdAt:manifest.createdAt,
    samples:page.map(row=>JSON.parse(row.sampleJson) as LibrarySample),nextOrdinal:rows.length>limit?page.at(-1)!.ordinal:null};
}
export function isVoiceAudioPinned(db: DatabaseSync, digest: string): boolean {
  if (!hex(digest)) fail(); return !!db.prepare('SELECT 1 FROM voice_library_manifest_samples WHERE audio_digest=? LIMIT 1').get(digest);
}

/** Checks DB content, not whether any WAV exists or matches its digest. */
export function verifyVoiceManifestRows(db: DatabaseSync): void {
  const manifests=db.prepare('SELECT id,digest,payload_json AS payload FROM voice_library_manifests ORDER BY id').iterate() as Iterable<{id:string;digest:string;payload:string}>;
  for (const m of manifests) {
    const rows=db.prepare('SELECT ordinal,voice_id AS voiceId,sample_id AS sampleId,revision,audio_digest AS audioDigest,sample_json AS sampleJson FROM voice_library_manifest_samples WHERE manifest_id=? ORDER BY ordinal').iterate(m.id) as Iterable<{ordinal:number;voiceId:string;sampleId:string;revision:number;audioDigest:string;sampleJson:string}>;
    const hash=createHash('sha256').update('jiuguan-voice-manifest-v1\n').update(m.payload).update('\n');
    try {
      JSON.parse(m.payload); let index=0;
      for (const row of rows) {const sample=JSON.parse(row.sampleJson) as LibrarySample;
        if (row.ordinal!==index++ || row.voiceId!==sample.voiceId || row.sampleId!==sample.sampleId || row.revision!==sample.revision || row.audioDigest!==sample.audioDigest || JSON.stringify(stable(sample))!==row.sampleJson) fail('corrupt');
        hash.update(row.sampleJson).update('\n'); }
    } catch { return fail('corrupt'); }
    if (!hex(m.digest) || hash.digest('hex')!==m.digest) fail('corrupt');
  }
}

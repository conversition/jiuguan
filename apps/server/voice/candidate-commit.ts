import {createHash, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {CandidateProvenance} from './candidate-reference.ts';
import type {LibrarySample, SampleInput} from './library-store.ts';

/** Included exactly once in the explicit v6→v7 migration. */
export const CANDIDATE_SOURCE_SCHEMA_SQL=`CREATE TABLE voice_library_sample_sources (
  source_key TEXT PRIMARY KEY, sample_id TEXT NOT NULL UNIQUE REFERENCES voice_library_samples(id),
  voice_id TEXT NOT NULL, job_id TEXT NOT NULL, file_id TEXT NOT NULL, source_digest TEXT NOT NULL,
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, candidate_index INTEGER NOT NULL,
  report_json TEXT NOT NULL, created_at INTEGER NOT NULL
)`;
const id=(value:unknown):value is string=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value);
const hex=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);
const fail=(code:string):never=>{throw new Error(`voice-candidate-commit-${code}`);};
function validate(sample:SampleInput,source:CandidateProvenance) {
  if(!sample || !source || !id(sample.voiceId) || !hex(sample.audioDigest) || !hex(source.key) || !hex(source.sourceDigest)
    || !id(source.jobId)||!id(source.fileId)||!Number.isSafeInteger(source.startMs)||!Number.isSafeInteger(source.endMs)
    ||source.startMs<0||source.endMs-source.startMs<3000||source.endMs-source.startMs>15000
    ||!Number.isSafeInteger(source.candidateIndex)||source.candidateIndex<0||typeof sample.referenceText!=='string'
    ||sample.referenceText.length>2000||sample.referenceText!==sample.referenceText.trim()||!(sample.language===null||typeof sample.language==='string'&&/^[A-Za-z0-9-]{1,35}$/u.test(sample.language))
    ||!(sample.emotion===null||['neutral','happy','sad','angry'].includes(sample.emotion))
    ||!(sample.delivery===null||['normal','gentle','whisper'].includes(sample.delivery))||sample.status!=='ready'||sample.isDefault!==false) fail('invalid');
  let report:string;
  try {report=JSON.stringify(source.report);} catch{return fail('invalid');}
  if(!report||report.length>10000||!source.report||source.report.compression!==false||!Number.isFinite(source.report.gainDb))fail('invalid');
  const expected=createHash('sha256').update(JSON.stringify({v:1,jobId:source.jobId,fileId:source.fileId,voiceId:sample.voiceId,source:source.sourceDigest,
    start:source.startMs,end:source.endMs,audio:sample.audioDigest,emotion:sample.emotion,delivery:sample.delivery,referenceText:sample.referenceText,...(sample.language===null?{}:{language:sample.language})})).digest('hex');
  if(source.key!==expected)fail('key-mismatch');
  return report;
}

/** Called only after the host has authenticated the user, verified the
 * candidate and audio file and acquired the voice snapshot gate. The sample
 * and its provenance are committed in one SQLite transaction. */
export function commitCandidateSample(db:DatabaseSync,sample:SampleInput,source:CandidateProvenance):LibrarySample {
  const report=validate(sample,source);
  if(Number(db.prepare('PRAGMA application_id').get()?.application_id)!==1246189135 || ![7,8,9,10].includes(Number(db.prepare('PRAGMA user_version').get()?.user_version)))fail('schema-unsupported');
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing=db.prepare(`SELECT s.id AS sampleId,s.voice_id AS voiceId,s.created_at AS createdAt,r.audio_digest AS audioDigest,
      r.reference_text AS referenceText,r.language,r.emotion,r.delivery,r.status FROM voice_library_sample_sources p
      JOIN voice_library_samples s ON s.id=p.sample_id JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1 WHERE p.source_key=?`).get(source.key) as Omit<LibrarySample,'revision'|'isDefault'>|undefined;
    if(existing) {
      if(existing.voiceId!==sample.voiceId || existing.audioDigest!==sample.audioDigest || existing.referenceText!==sample.referenceText
        || existing.language!==sample.language || existing.emotion!==sample.emotion || existing.delivery!==sample.delivery || existing.status!=='ready')fail('conflict');
      db.exec('COMMIT');return {...existing,revision:1,isDefault:false};
    }
    if(!db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(sample.voiceId,sample.voiceId))fail('profile-missing');
    const sampleId=`sample_${randomUUID().replaceAll('-','')}`,createdAt=Date.now();
    db.prepare('INSERT INTO voice_library_samples VALUES (?,?,?,?)').run(sampleId,sample.voiceId,1,createdAt);
    db.prepare('INSERT INTO voice_library_sample_revisions VALUES (?,?,?,?,?,?,?,?,?)').run(sampleId,1,sample.audioDigest,sample.referenceText,sample.language,sample.emotion,sample.delivery,sample.status,createdAt);
    db.prepare('INSERT INTO voice_library_sample_sources VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(source.key,sampleId,sample.voiceId,source.jobId,source.fileId,source.sourceDigest,source.startMs,source.endMs,source.candidateIndex,report,createdAt);
    db.exec('COMMIT');return {...sample,sampleId,revision:1,createdAt};
  } catch(error) {try{db.exec('ROLLBACK');}catch{}throw error;}
}

/** Verify provenance on a copied DB; asset existence/digest is a separate host
 * check because the SQLite verifier cannot inspect snapshot components. */
export function verifyCandidateSources(db:DatabaseSync):void {
  const rows=db.prepare(`SELECT p.source_key,p.sample_id,p.voice_id,p.job_id,p.file_id,p.source_digest,p.start_ms,p.end_ms,p.candidate_index,p.report_json,p.created_at,
    s.voice_id AS sample_voice_id,s.created_at AS sample_created_at,r.audio_digest,r.reference_text,r.language,r.emotion,r.delivery,r.status
    FROM voice_library_sample_sources p LEFT JOIN voice_library_samples s ON s.id=p.sample_id
    LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1 ORDER BY p.source_key`).iterate() as Iterable<Record<string,unknown>>;
  for(const row of rows) {
    if(!id(row.sample_id)||!id(row.voice_id)||row.voice_id!==row.sample_voice_id||!Number.isSafeInteger(row.created_at)
      ||row.created_at!==row.sample_created_at||typeof row.report_json!=='string'||row.report_json.length>10000)fail('corrupt');
    let report:CandidateProvenance['report'];try{report=JSON.parse(row.report_json as string);}catch{return fail('corrupt');}
    const sample={voiceId:row.voice_id,audioDigest:row.audio_digest,referenceText:row.reference_text,language:row.language,
      emotion:row.emotion,delivery:row.delivery,status:row.status,isDefault:false} as SampleInput;
    const source={key:row.source_key,jobId:row.job_id,fileId:row.file_id,sourceDigest:row.source_digest,startMs:row.start_ms,
      endMs:row.end_ms,candidateIndex:row.candidate_index,report} as CandidateProvenance;
    validate(sample,source);
  }
}

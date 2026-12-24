import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {LibrarySample,SampleDelivery,SampleEmotion} from './library-store.ts';

const hex=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(v);
const fail=():never=>{throw new Error('voice-trial-invalid');};
export type TrialSource={voiceId:string;jobId:string;fileId:string;sourceDigest:string;analysisDigest:string;startMs:number;endMs:number;candidateIndex:number;
  audioDigest:string;referenceText:string;language:string|null;emotion:SampleEmotion|null;delivery:SampleDelivery|null;modelDigest:string;device:'cuda';
  validationOrigin:'auto-trial-v1';transcriptSource:'whisper-machine';humanVerified:false;speaker:'unknown';overlap:'unknown';};
export function trialSourceKey(s:TrialSource){return createHash('sha256').update(JSON.stringify(['auto-trial-v1',s.voiceId,s.sourceDigest,s.startMs,s.endMs,s.analysisDigest,s.audioDigest,s.modelDigest])).digest('hex');}
function valid(s:TrialSource){
  if(!s||!id(s.voiceId)||!id(s.jobId)||!id(s.fileId)||![s.sourceDigest,s.analysisDigest,s.audioDigest,s.modelDigest].every(hex)
    ||!Number.isSafeInteger(s.startMs)||s.startMs<0||!Number.isSafeInteger(s.endMs)||s.endMs-s.startMs<3000||s.endMs-s.startMs>15000
    ||!Number.isSafeInteger(s.candidateIndex)||s.candidateIndex<0||typeof s.referenceText!=='string'||!s.referenceText.trim()||s.referenceText!==s.referenceText.trim()||s.referenceText.length>2000
    ||!(s.language===null||typeof s.language==='string'&&/^[a-z-]{1,16}$/u.test(s.language))||!(s.emotion===null||['neutral','happy','sad','angry'].includes(s.emotion))
    ||!(s.delivery===null||['normal','gentle','whisper'].includes(s.delivery))||s.device!=='cuda'||s.validationOrigin!=='auto-trial-v1'
    ||s.transcriptSource!=='whisper-machine'||s.humanVerified!==false||s.speaker!=='unknown'||s.overlap!=='unknown')fail();
}

/** Explicit migration under the host's exclusive snapshot gate. The old
 * sample rows are copied verbatim; no old ready sample is reclassified. */
export function migrateTrialLibrary(db:DatabaseSync){
  const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if(Number(db.prepare('PRAGMA application_id').get()?.application_id)!==1246189135||![7,8,9,10].includes(version))throw new Error('voice-trial-schema-unsupported');
  if(version>=8)return;
  const foreignKeys=Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys);
  if(foreignKeys)db.exec('PRAGMA foreign_keys=OFF');
  try{
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE voice_library_sample_revisions_v8 (
        sample_id TEXT NOT NULL REFERENCES voice_library_samples(id), revision INTEGER NOT NULL,
        audio_digest TEXT NOT NULL, reference_text TEXT NOT NULL, language TEXT,
        emotion TEXT CHECK(emotion IS NULL OR emotion IN ('neutral','happy','sad','angry')),
        delivery TEXT CHECK(delivery IS NULL OR delivery IN ('normal','gentle','whisper')),
        status TEXT NOT NULL CHECK(status IN ('ready','trial','needs-review','rejected','archived')),
        created_at INTEGER NOT NULL, PRIMARY KEY(sample_id, revision));
      INSERT INTO voice_library_sample_revisions_v8 SELECT * FROM voice_library_sample_revisions;
      DROP TABLE voice_library_sample_revisions;
      ALTER TABLE voice_library_sample_revisions_v8 RENAME TO voice_library_sample_revisions;
      CREATE TABLE voice_library_trial_sources(source_key TEXT PRIMARY KEY,sample_id TEXT NOT NULL UNIQUE REFERENCES voice_library_samples(id),source_json TEXT NOT NULL,created_at INTEGER NOT NULL);
      PRAGMA user_version=8;`);
    if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('voice-trial-migration-invalid');
    db.exec('COMMIT');
  }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
  finally{if(foreignKeys)db.exec('PRAGMA foreign_keys=ON');}
}

/** Caller must verify prepared asset, current mapping, source and transcript
 * under the shared snapshot/write gate immediately before this transaction. */
export function commitTrialSample(db:DatabaseSync,source:TrialSource):LibrarySample{
  valid(source);if(![8,9,10].includes(Number(db.prepare('PRAGMA user_version').get()?.user_version)))throw new Error('voice-trial-schema-unsupported');
  const sourceKey=trialSourceKey(source),sampleId=`trial_${sourceKey}`,now=Date.now();
  db.exec('BEGIN IMMEDIATE');try{
    const old=db.prepare('SELECT sample_id,source_json FROM voice_library_trial_sources WHERE source_key=?').get(sourceKey) as {sample_id:string;source_json:string}|undefined;
    if(old){const oldSource=JSON.parse(old.source_json) as TrialSource;valid(oldSource);
      // Re-import aliases can differ, but the frozen sample data must match.
      if(old.sample_id!==sampleId||trialSourceKey(oldSource)!==sourceKey||oldSource.referenceText!==source.referenceText||oldSource.language!==source.language||oldSource.emotion!==source.emotion||oldSource.delivery!==source.delivery)throw new Error('voice-trial-conflict');
      const row=db.prepare(`SELECT s.created_at AS createdAt,r.audio_digest AS audioDigest,r.reference_text AS referenceText,r.language,r.emotion,r.delivery,r.status
        FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1 WHERE s.id=?`).get(sampleId) as unknown as Omit<LibrarySample,'sampleId'|'voiceId'|'revision'|'isDefault'>;
      if(!row)throw new Error('voice-trial-corrupt');db.exec('COMMIT');return {...row,voiceId:source.voiceId,sampleId,revision:1,isDefault:false};
    }
    if(!db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(source.voiceId,source.voiceId))throw new Error('voice-trial-profile-missing');
    db.prepare('INSERT INTO voice_library_samples VALUES (?,?,?,?)').run(sampleId,source.voiceId,1,now);
    db.prepare('INSERT INTO voice_library_sample_revisions VALUES (?,?,?,?,?,?,?,?,?)').run(sampleId,1,source.audioDigest,source.referenceText,source.language,source.emotion,source.delivery,'trial',now);
    db.prepare('INSERT INTO voice_library_trial_sources VALUES (?,?,?,?)').run(sourceKey,sampleId,JSON.stringify(source),now);
    db.exec('COMMIT');return {sampleId,voiceId:source.voiceId,revision:1,audioDigest:source.audioDigest,referenceText:source.referenceText,language:source.language,emotion:source.emotion,delivery:source.delivery,status:'trial',isDefault:false,createdAt:now};
  }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}

export function verifyTrialSources(db:DatabaseSync){
  const rows=db.prepare(`SELECT t.source_key,t.sample_id,t.source_json,t.created_at,s.voice_id,s.created_at AS sample_created_at,
    r.audio_digest,r.reference_text,r.language,r.emotion,r.delivery,r.status FROM voice_library_trial_sources t
    LEFT JOIN voice_library_samples s ON s.id=t.sample_id LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1`).iterate();
  for(const row of rows){let source:TrialSource;try{source=JSON.parse(String(row.source_json));valid(source);}catch{throw new Error('voice-trial-corrupt');}
    if(row.source_key!==trialSourceKey(source)||row.sample_id!==`trial_${row.source_key}`||row.voice_id!==source.voiceId||row.created_at!==row.sample_created_at||row.audio_digest!==source.audioDigest
      ||row.reference_text!==source.referenceText||row.language!==source.language||row.emotion!==source.emotion||row.delivery!==source.delivery||row.status!=='trial')throw new Error('voice-trial-corrupt');}
  if(db.prepare("SELECT 1 FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1 LEFT JOIN voice_library_trial_sources t ON t.sample_id=s.id WHERE r.status='trial' AND t.sample_id IS NULL LIMIT 1").get())throw new Error('voice-trial-corrupt');
}

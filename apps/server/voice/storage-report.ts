import type {DatabaseSync} from 'node:sqlite';
import {lstat, realpath, opendir} from 'node:fs/promises';
import {isAbsolute, join, relative, sep} from 'node:path';
import {trialSourceKey,type TrialSource} from './trial-library.ts';
import {referencePinsSql} from './library-store.ts';

type Category='originals'|'references';
const id=(x:string)=>/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(x);
const digest=(x:string)=>/^[a-f0-9]{64}$/u.test(x);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};

/** A bounded page; fileKey lets callers deduplicate hard links across pages.
 * Counts only catalogued original/reference revisions; never use to delete. */
export async function voiceProfileStorageReport(db:DatabaseSync,dataRoot:string,voiceId:string,options:{cursor?:string;limit?:number}={}) {
  if(!id(voiceId)||!isAbsolute(dataRoot))throw new Error('voice-storage-invalid');
  const limit=options.limit??100;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('voice-storage-page-invalid');
  let afterCategory='',afterDigest='';
  if(options.cursor!==undefined){try {
    if(typeof options.cursor!=='string'||options.cursor.length>512||!/^[A-Za-z0-9_-]+$/u.test(options.cursor))throw new Error();
    const v=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'));
    if(!Array.isArray(v)||v.length!==3||v[0]!==voiceId||!['originals','references'].includes(v[1])||!digest(v[2]))throw new Error();
    [,afterCategory,afterDigest]=v;
  }catch{throw new Error('voice-storage-page-invalid');}}
  const present=db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(voiceId,voiceId);
  if(!present)throw new Error('voice-storage-profile-missing');
  const trials=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_library_trial_sources'").get();
  const asmr=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_asmr_candidates'").get();
  const data=await realpath(dataRoot),voicePath=join(data,'voice'),voiceStat=await lstat(voicePath),voice=await realpath(voicePath);
  if(!voiceStat.isDirectory()||voiceStat.isSymbolicLink()||!inside(data,voice))throw new Error('voice-storage-invalid');
  const rows=db.prepare(`SELECT category,digest FROM (
    SELECT 'originals' AS category,source_digest AS digest FROM voice_library_sample_sources WHERE voice_id=?
    ${trials?"UNION SELECT 'originals' AS category,json_extract(t.source_json,'$.sourceDigest') AS digest FROM voice_library_trial_sources t JOIN voice_library_samples s ON s.id=t.sample_id WHERE s.voice_id=?":''}
    UNION SELECT 'references' AS category,r.audio_digest AS digest FROM voice_library_samples s
      JOIN voice_library_sample_revisions r ON r.sample_id=s.id WHERE s.voice_id=?
    ${asmr?"UNION SELECT 'references',audio_digest FROM voice_asmr_candidates WHERE voice_id=?":''}
  ) WHERE category>? OR (category=? AND digest>?) ORDER BY category,digest LIMIT ?`).all(voiceId,...(trials?[voiceId]:[]),voiceId,...(asmr?[voiceId]:[]),afterCategory,afterCategory,afterDigest,limit+1) as unknown as Array<{category:Category;digest:string}>;
  const page=rows.slice(0,limit);if(page.some(row=>!['originals','references'].includes(row.category)||!digest(row.digest)))throw new Error('voice-storage-invalid');
  const shared=new Set<string>();
  for(const category of ['originals','references'] as const){
    const batch=page.filter(row=>row.category===category).map(row=>row.digest);if(!batch.length)continue;
    // Batch <=100 SQLite parameters, no complete library returned to JS.
    const marks=batch.map(()=>'?').join(',');
    if(category==='originals'&&trials){
      const trialRows=db.prepare(`SELECT t.source_key,t.sample_id,t.source_json,t.created_at,s.voice_id,s.created_at AS sample_created_at,r.audio_digest
        FROM voice_library_trial_sources t JOIN voice_library_samples s ON s.id=t.sample_id
        LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1
        WHERE json_extract(t.source_json,'$.sourceDigest') IN (${marks})`).iterate(...batch) as Iterable<Record<string,unknown>>;
      for(const row of trialRows){
        let source:TrialSource;try{source=JSON.parse(String(row.source_json));}catch{throw new Error('voice-storage-invalid');}
        if(!source||typeof source.voiceId!=='string'||!id(source.voiceId)||source.voiceId!==row.voice_id||typeof source.sourceDigest!=='string'||!digest(source.sourceDigest)
          ||typeof source.audioDigest!=='string'||!digest(source.audioDigest)||source.audioDigest!==row.audio_digest||!Number.isSafeInteger(source.startMs)||source.startMs<0
          ||!Number.isSafeInteger(source.endMs)||source.endMs-source.startMs<3000||source.endMs-source.startMs>15000||source.device!=='cuda'
          ||typeof source.jobId!=='string'||!id(source.jobId)||typeof source.fileId!=='string'||!id(source.fileId)||!Number.isSafeInteger(source.candidateIndex)||source.candidateIndex<0
          ||source.validationOrigin!=='auto-trial-v1'||source.transcriptSource!=='whisper-machine'||source.humanVerified!==false||source.speaker!=='unknown'||source.overlap!=='unknown'
          ||typeof source.analysisDigest!=='string'||!digest(source.analysisDigest)||typeof source.modelDigest!=='string'||!digest(source.modelDigest)
          ||row.source_key!==trialSourceKey(source)||row.sample_id!==`trial_${row.source_key}`||row.created_at!==row.sample_created_at)throw new Error('voice-storage-invalid');
      }
    }
    const sql=category==='originals'
      ? `SELECT DISTINCT source_digest AS digest FROM voice_library_sample_sources WHERE voice_id<>? AND source_digest IN (${marks})${trials?` UNION SELECT DISTINCT json_extract(t.source_json,'$.sourceDigest') AS digest FROM voice_library_trial_sources t JOIN voice_library_samples s ON s.id=t.sample_id WHERE s.voice_id<>? AND json_extract(t.source_json,'$.sourceDigest') IN (${marks})`:''}`
      : `SELECT DISTINCT r.audio_digest AS digest FROM voice_library_sample_revisions r JOIN voice_library_samples s ON s.id=r.sample_id WHERE s.voice_id<>? AND r.audio_digest IN (${marks})
         ${asmr?`UNION SELECT audio_digest FROM voice_asmr_candidates WHERE voice_id<>? AND audio_digest IN (${marks})`:''}`;
    const extra=category==='originals'?trials:asmr;
    for(const row of db.prepare(sql).iterate(voiceId,...batch,...(extra?[voiceId,...batch]:[])) as Iterable<{digest:string}>)shared.add(`${category}:${row.digest}`);
    if(category==='references'&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_library_manifest_samples'").get()){
      for(const row of db.prepare(`SELECT DISTINCT audio_digest FROM (${referencePinsSql(db)}) WHERE audio_digest IN (${marks})`).iterate(...batch))
        shared.add('references:'+row.audio_digest);
    }
  }
  const entries=new Map<string,{fileKey:string;bytes:number;shared:boolean;categories:Set<Category>;paths:number;links:number;uncertain:boolean}>();
  let missing=0,invalidIdentity=0;
  for(const item of page) {
    const file=item.category==='originals'?join(voice,'originals',item.digest):join(voice,'sources','library',`${item.digest}.wav`);
    try {
      const stat=await lstat(file,{bigint:true}),path=await realpath(file);
      if(!stat.isFile()||stat.isSymbolicLink()||!inside(voice,path))throw new Error('voice-storage-invalid');
      // Some filesystems do not expose a useful inode. Preserve the lower
      // bound per path and report that deduplication could not be verified.
      if(stat.size>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('voice-storage-invalid');
      const bytes=Number(stat.size),links=Number(stat.nlink),uncertain=stat.ino===0n;
      if(uncertain)invalidIdentity++;
      const key=uncertain?`path:${path}`:`inode:${stat.dev}:${stat.ino}`;
      const found=entries.get(key)??{fileKey:key,bytes,shared:false,categories:new Set<Category>(),paths:0,links,uncertain};
      if(found.bytes!==bytes)throw new Error('voice-storage-changed');
      found.paths++;found.links=Math.max(found.links,links);found.categories.add(item.category);found.shared||=shared.has(`${item.category}:${item.digest}`);entries.set(key,found);
    }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){missing++;continue;}throw error;}
  }
  const result={exclusiveBytes:0,sharedBytes:0,unknownOwnershipBytes:0,referencedBytes:0,originalBytes:0,referenceBytes:0};
  const items=[];
  for(const entry of entries.values()){
    result.referencedBytes+=entry.bytes;
    if(entry.categories.has('originals'))result.originalBytes+=entry.bytes;
    if(entry.categories.has('references'))result.referenceBytes+=entry.bytes;
    const ownership=entry.shared?'shared':entry.uncertain||entry.links>entry.paths?'unknown':'exclusive-in-catalogue';
    if(ownership==='unknown')result.unknownOwnershipBytes+=entry.bytes;
    else if(ownership==='shared')result.sharedBytes+=entry.bytes;
    else result.exclusiveBytes+=entry.bytes;
    items.push({fileKey:entry.fileKey,bytes:entry.bytes,ownership,categories:[...entry.categories]});
  }
  const last=page.at(-1),nextCursor=rows.length>limit&&last?Buffer.from(JSON.stringify([voiceId,last.category,last.digest])).toString('base64url'):null;
  if(!db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(voiceId,voiceId))
    throw Error('voice-storage-profile-missing');
  return {voiceId,...result,items,nextCursor,pageOnly:true as const,missingAssets:missing,unverifiedFileIdentities:invalidIdentity,
    unit:'file-bytes' as const,scope:'catalogued-originals-and-reference-revisions' as const,
    incomplete:['legacy-reference','upload-staging','generated-audio','training','models','unregistered-assets'] as const};
}

/** Global upload chunk inventory, deliberately not attributed to a profile:
 * directory mappings can change and uploads may not yet have a profile. */
export async function voiceUploadStagingReport(dataRoot:string) {
  if(!isAbsolute(dataRoot))throw new Error('voice-storage-invalid');
  const data=await realpath(dataRoot),voice=await realpath(join(data,'voice'));
  if(!inside(data,voice))throw new Error('voice-storage-invalid');
  const stagingPath=join(voice,'upload-staging');let staging:string;
  try {const st=await lstat(stagingPath);staging=await realpath(stagingPath);if(!st.isDirectory()||st.isSymbolicLink()||!inside(voice,staging))throw new Error('voice-storage-invalid');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {bytes:0,files:0,unknownEntries:0,attributed:false as const,unit:'file-bytes' as const};throw error;}
  let bytes=0,files=0,unknownEntries=0;const seen=new Set<string>();
  for await(const job of await opendir(staging)) {
    if(!job.isDirectory()||!id(job.name))continue;
    const jobPath=join(staging,job.name),jobInfo=await lstat(jobPath),jobReal=await realpath(jobPath);
    if(!jobInfo.isDirectory()||jobInfo.isSymbolicLink()||!inside(staging,jobReal)){unknownEntries++;continue;}
    for await(const file of await opendir(jobReal)) {
      if(!file.isDirectory()||!id(file.name))continue;
      const filePath=join(jobReal,file.name),fileInfo=await lstat(filePath),fileReal=await realpath(filePath);
      if(!fileInfo.isDirectory()||fileInfo.isSymbolicLink()||!inside(jobReal,fileReal)){unknownEntries++;continue;}
      for await(const chunk of await opendir(fileReal)) {
        if(!/^chunk-(?:0|[1-9]\d*)$/u.test(chunk.name))continue;
        const path=join(fileReal,chunk.name),st=await lstat(path,{bigint:true}),actual=await realpath(path);
        if(!st.isFile()||st.isSymbolicLink()||!inside(fileReal,actual)||st.size>BigInt(Number.MAX_SAFE_INTEGER)){unknownEntries++;continue;}
        const key=st.ino===0n?`path:${actual}`:`inode:${st.dev}:${st.ino}`;
        if(st.ino===0n)unknownEntries++;
        if(!seen.has(key)){seen.add(key);bytes+=Number(st.size);files++;}
      }
    }
  }
  return {bytes,files,unknownEntries,attributed:false as const,unit:'file-bytes' as const};
}

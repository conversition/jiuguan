/** Portable session voices. The wire format never contains a database, worker
 * request, model path or credentials. All paths except trusted roots are local. */
import {createHash} from 'node:crypto';
import {closeSync,constants,existsSync,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {deliveries,emotions} from '../../packages/core/public/voice-performance.ts';
import {VoiceService} from './voice/service.ts';
import {VoiceBindingStore} from './voice/bindings.ts';
import {VoiceAutoStore} from './voice/auto.ts';
import {VoiceProfileLanguageModes} from './voice/profile-language-mode.ts';
import {migrateVoiceLibrary,automaticReferenceSql} from './voice/library-store.ts';
import {migrateRenderV8} from './voice/render-v8-store.ts';
import {migrateTrialLibrary,verifyTrialSources} from './voice/trial-library.ts';
import {migrateReferenceFeedback,verifyReferenceFeedback} from './voice/reference-feedback.ts';
import {migrateReadingCache} from './voice/reading-cache.ts';
import {archivedPlaybackSnapshot,deriveRenderV10Groups,verifyRenderV10Snapshots} from './voice/render-v10.ts';
import {readVoicePlaybackTimeline,validateVoicePlaybackTimeline,saveVoicePlaybackTimelineInTransaction} from './voice/playback-timeline.ts';
import {normalizeVoiceSelection} from './voice/selection.ts';
import {readVoiceWavChunks} from './voice/wav-chunks.ts';

type Transfer={source:string;target:string;sessionId:string;importing:boolean;warnings:string[];includeProfiles:boolean};
const manifest='session-voice-v1.json',MiB=1024*1024;
const fail=():never=>{throw Error('session-pack-voice-invalid');};
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const has=(db:DatabaseSync,name:string)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/);
const profileId=z.string().regex(/^voice_[A-Za-z0-9_-]{1,170}$/);
const jobId=z.string().regex(/^vjob_[A-Za-z0-9_-]{1,150}$/);
const sha=z.string().regex(/^[a-f0-9]{64}$/),nat=z.int().nonnegative(),positive=z.int().positive();
const part=z.enum(['nsf','nsfw']);
const sourceDigest=z.string().min(1).max(256);
const voiceMode=z.enum(['rvc_first','voicestudio_first']);
const preference=z.strictObject({voiceMode:voiceMode.optional(),baseVoiceId:id.optional(),characters:z.record(id,voiceMode).optional()});
const timeline=z.strictObject({sampleRate:positive,totalFrames:positive,
  segments:z.array(z.strictObject({segmentIndex:nat,startFrame:nat,endFrame:positive})).min(1).max(10000)});
const jobSchema=z.strictObject({
  id:jobId,partition:part,messageId:positive,voiceId:id,digest:sourceDigest,epoch:nat,kind:z.enum(['accepted','manual-legacy']),
  stale:z.boolean(),created:nat,updated:nat,audio:sha,positions:z.array(positive),
  selection:z.strictObject({digest:sourceDigest,paragraphs:z.array(nat).min(1).max(4096)}).optional(),
  performance:z.strictObject({emotion:z.enum(emotions).nullable(),delivery:z.enum(deliveries).nullable(),solo:z.boolean()}).optional(),
  segmentLengths:z.array(nat).max(10000).optional(),timeline:timeline.optional(),
  segments:z.array(z.strictObject({textDigest:sha,audio:sha})).max(10000),
  voices:z.array(z.strictObject({voiceId:id,sampleId:id.optional()})).max(10000),
});
type Job=z.infer<typeof jobSchema>;
const text=z.string().max(2000);
const sampleInfo={audioDigest:sha,referenceText:text,language:z.string().regex(/^[a-zA-Z0-9-]{1,35}$/).nullable(),
  emotion:z.enum(emotions).nullable(),delivery:z.enum(deliveries).nullable()};
const trial=z.strictObject({...sampleInfo,voiceId:profileId,jobId:id,fileId:id,sourceDigest:sha,analysisDigest:sha,startMs:nat,endMs:positive,
  candidateIndex:nat,modelDigest:sha,device:z.literal('cuda'),validationOrigin:z.literal('auto-trial-v1'),
  transcriptSource:z.literal('whisper-machine'),humanVerified:z.literal(false),speaker:z.literal('unknown'),overlap:z.literal('unknown')});
const revision=z.strictObject({...sampleInfo,revision:positive,status:z.enum(['trial','ready']),created:nat});
const sample=z.strictObject({id,created:nat,current:revision,initial:revision.optional(),isDefault:z.boolean(),
  trial:z.strictObject({key:sha,origin:trial}).optional()});
const states=z.enum(['trial','preferred','excluded']);
const expression=z.string().regex(/^(neutral|happy|sad|angry)\/(normal|gentle|whisper)$/);
const vote=z.strictObject({
  eventId:id,requestHash:sha,expression,action:z.enum(['preferred','excluded','undo']),prior:states,revision:positive,created:nat,
  attribution:z.strictObject({voiceId:id,sampleId:id,audioDigest:sha,emotion:z.enum(emotions),delivery:z.enum(deliveries),
    jobId:id,segmentIndex:nat,sampleRevision:positive,engine:id.optional(),modelDigest:sha.optional(),rvcModelId:id.nullable().optional(),
    actualMode:z.enum(['reference-expression-v1','native-whisper-v1','native-neutral-v1','reference-trial-v1']).optional(),
    source:z.strictObject({digest:sha,startMs:nat,endMs:positive,channel:nat}).optional()})
});
const feedback=z.strictObject({canonical:id,aliases:z.array(z.string().regex(/^audio:[a-f0-9]{64}$|^source:[a-f0-9]{64}:\d+:\d+:\d+$/)),
  preferences:z.array(z.strictObject({expression,state:states,revision:positive})),votes:z.array(vote)});
const profile=z.strictObject({id:profileId,name:z.string().min(1).max(100),created:nat,
  pack:z.strictObject({audio:sha,referenceText:text}).optional(),delivery:z.enum(['neutral','gentle','whisper','excited','sad','angry']).optional(),
  mode:z.enum(['ja-to-zh','zh-to-zh']).optional(),samples:z.array(sample),feedback:z.array(feedback)});
type Profile=z.infer<typeof profile>;
const archive=z.strictObject({version:z.literal(1),sessionId:id,jobs:z.array(jobSchema),
  bindings:z.array(z.strictObject({partition:part,characterId:z.union([id,z.literal('@narrator')]),voiceId:id,revision:positive})),
  settings:z.array(z.strictObject({partition:part,value:preference})).max(2),
  auto:z.array(z.strictObject({partition:part,voiceId:id.nullable()})).max(2),profiles:z.array(profile)});
type Archive=z.infer<typeof archive>;
const empty=(sessionId:string):Archive=>({version:1,sessionId,jobs:[],bindings:[],settings:[],auto:[],profiles:[]});

// Only the installed library is queried, never a SQLite file from a package.
function localDb(file:string,read:(db:DatabaseSync)=>void){
  if(!existsSync(file))return;
  regular(file);
  const db=new DatabaseSync(file,{readOnly:true});
  try{db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');read(db);}
  finally{db.close();}
}
function regular(file:string){
  const info=lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||relative(file,realpathSync.native(file)))return fail();
  return info;
}
function bytes(file:string,limit:number){
  const info=regular(file);
  if(info.size>limit)return fail();
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const actual=fstatSync(fd);
    if(actual.dev!==info.dev||actual.ino!==info.ino||actual.size!==info.size||actual.nlink!==1)return fail();
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
function wav(file:string,limit:number){
  const data=bytes(file,limit),chunks=readVoiceWavChunks(data),f=chunks.format;
  const rate=f.readUInt32LE(4),align=f.readUInt16LE(12),encoding=f.readUInt16LE(0),bits=f.readUInt16LE(14),channels=f.readUInt16LE(2);
  if(!((encoding===1&&bits===16)||(encoding===3&&bits===32))||channels<1||channels>8||rate<8000||rate>192000
    ||align!==channels*bits/8||f.readUInt32LE(8)!==rate*align||chunks.data.length%align!==0)return fail();
  if(encoding===3)for(let i=0;i<chunks.data.length;i+=4)if(!Number.isFinite(chunks.data.readFloatLE(i)))return fail();
  return {data,rate,frames:chunks.data.length/align};
}
const segmentName=(job:string,index:number,digest:string)=>job+'-segment-'+index+'-'+digest.slice(0,16)+'.wav';
const assetId=(job:string)=>'audio_'+hash(job).slice(0,32);
function references(a:Archive){
  const ids=new Map<string,Set<string>>();
  const add=(voice?:string|null,sample?:string)=>{
    if(!voice||!profileId.safeParse(voice).success)return;
    if(!ids.has(voice))ids.set(voice,new Set());
    if(sample)ids.get(voice)!.add(sample);
  };
  for(const j of a.jobs){add(j.voiceId);for(const v of j.voices)add(v.voiceId,v.sampleId);}
  for(const b of a.bindings)add(b.voiceId);
  for(const p of a.settings)add(p.value.baseVoiceId);
  for(const r of a.auto)add(r.voiceId);
  return ids;
}

// One package path per destination. Duplicate WAVs are deduplicated by the ZIP
// layer, not aliases in a data file that could amplify a tiny package on import.
function audioFiles(input:Transfer){
  const saved=new Map<string,string>();
  return (key:string,expected?:string,segmentDigest?:string)=>{
    const from=join(input.source,'voice',input.importing?'audio/'+hash(key)+'.wav':key);
    const to=join(input.target,'voice',input.importing?key:'audio/'+hash(key)+'.wav');
    const audio=wav(from,key.startsWith('renders/audio_')?128*MiB:10*MiB);
    const digest=hash(audio.data),prior=saved.get(key);
    if(expected&&expected!==digest||prior&&prior!==digest||segmentDigest&&hash(audio.data.toString('base64'))!==segmentDigest)return fail();
    if(!prior){
      mkdirSync(join(to,'..'),{recursive:true});
      writeFileSync(to,audio.data,{flag:'wx'});saved.set(key,digest);
    }
    return {...audio,digest};
  };
}
type Copy=ReturnType<typeof audioFiles>;
function collectVoices(db:DatabaseSync,job:Job,cast:Record<string,unknown>){
  if(cast.playbackOnly===true){
    job.segmentLengths=jobSchema.shape.segmentLengths.parse(cast.segmentLengths);
    job.voices=jobSchema.shape.voices.parse(cast.voices??[]);
    return;
  }
  if(!has(db,'voice_render_v10_snapshots'))return;
  const snap=db.prepare('SELECT snapshot_json,snapshot_digest FROM voice_render_v10_snapshots WHERE job_id=?').get(job.id);
  if(!snap||typeof snap.snapshot_json!=='string'||hash(snap.snapshot_json)!==snap.snapshot_digest)return;
  const value=JSON.parse(snap.snapshot_json);
  for(const [index,group] of value.groups.entries()){
    const voiceId=id.parse(group.voiceId),sampleId=value.selections?.[index]?.sampleId;
    if(!job.voices.some(v=>v.voiceId===voiceId&&v.sampleId===sampleId))job.voices.push({voiceId,sampleId});
  }
}
function readJobs(db:DatabaseSync,a:Archive,copy:Copy,input:Transfer){
  if(!has(db,'voice_jobs'))return;
  let skipped=0,partial=0;
  const jobs=db.prepare(`SELECT * FROM voice_jobs WHERE session_id=? AND asset_id IS NOT NULL
    AND (status='ready' OR (status='obsolete' AND error_code='voice-source-stale' AND source_digest LIKE 'screenplay:v1:%'))
    ORDER BY created_at,rowid`);
  const parts=db.prepare('SELECT * FROM voice_segments WHERE job_id=? ORDER BY segment_index');
  for(const row of jobs.iterate(a.sessionId)){
    const key=jobId.parse(row.id);
    if(row.asset_id!==assetId(key))return fail();
    const path='renders/'+assetId(key)+'.wav';
    if(!existsSync(join(input.source,'voice',path))){skipped++;continue;}
    const audio=copy(path),cast=JSON.parse(String(row.cast_json));
    const j=jobSchema.parse({id:key,partition:row.partition,messageId:row.message_id,voiceId:row.voice_id,digest:row.source_digest,
      epoch:row.epoch,kind:row.source_kind??'accepted',stale:row.status==='obsolete',created:row.created_at,updated:row.updated_at,
      audio:audio.digest,positions:[],selection:cast.selection,performance:cast.performance,voices:[],segments:[]});
    if(has(db,'voice_auto_receipts'))j.positions=db.prepare('SELECT position FROM voice_auto_receipts WHERE session_id=? AND partition=? AND job_id=?')
      .all(a.sessionId,j.partition,j.id).map(r=>positive.parse(r.position));
    collectVoices(db,j,cast);
    if(!input.includeProfiles)j.voices=[];
    if(row.render_version===10&&j.digest.startsWith('screenplay:v1:')&&typeof row.plan_json==='string'&&hash(row.plan_json)===row.plan_digest){
      const groups=deriveRenderV10Groups(JSON.parse(row.plan_json),cast,j.voiceId);
      j.segmentLengths=groups.flatMap(g=>g.segments.map(s=>s.text.replace(/\s/g,'').length));
    }
    const rows=parts.all(j.id);
    for(const [i,s] of rows.entries()){
      const textDigest=sha.parse(s.text_digest),name=segmentName(j.id,i,textDigest);
      if(s.segment_index!==i||s.filename!==name||!existsSync(join(input.source,'voice','renders',name))){partial++;break;}
      const segment=copy('renders/'+name,undefined,sha.parse(s.audio_digest));
      j.segments.push({textDigest,audio:segment.digest});
    }
    if(row.render_version===10&&!j.stale&&rows.length===j.segments.length&&j.segments.length){
      const t=readVoicePlaybackTimeline(db,j.id);
      if(t){
        validateVoicePlaybackTimeline(db,t);
        if(audio.rate!==t.sampleRate||audio.frames!==t.totalFrames)return fail();
        j.timeline={sampleRate:t.sampleRate,totalFrames:t.totalFrames,segments:t.segments};
      }
    }
    a.jobs.push(j);
  }
  if(skipped)input.warnings.push('声音库有 '+skipped+' 条完成记录缺少混音文件，未打包。');
  if(partial)input.warnings.push('有 '+partial+' 条录音的分句缓存不全，已保留整段播放。');
}

function profileDigests(p:Profile){
  const digests=new Set<string>();
  if(p.pack)digests.add(p.pack.audio);
  for(const s of p.samples)digests.add(s.current.audioDigest);
  return digests;
}
// Preference history is scoped by the selected reference identity. No related
// conversation text, synthesis plans, job rows or rotation queue are followed.
function readFeedback(db:DatabaseSync,p:Profile){
  if(!has(db,'voice_feedback_preferences'))return;
  const keys=new Set<string>();
  for(const digest of profileDigests(p)){
    const row=db.prepare('SELECT canonical_id FROM voice_feedback_aliases WHERE voice_id=? AND alias=?').get(p.id,'audio:'+digest);
    if(row)keys.add(String(row.canonical_id));
  }
  for(const canonical of keys){
    const args=[p.id,canonical];
    const where=' WHERE voice_id=? AND canonical_id=?';
    const preferences=db.prepare('SELECT expression,state,revision FROM voice_feedback_preferences'+where).all(...args);
    if(!preferences.length)continue;
    const aliases=db.prepare('SELECT alias FROM voice_feedback_aliases'+where).all(...args).map(r=>r.alias);
    const votes=db.prepare('SELECT * FROM voice_feedback_events'+where).all(...args).map(r=>({
      eventId:r.event_id,requestHash:r.request_hash,attribution:JSON.parse(String(r.attribution_json)),expression:r.expression,
      action:r.action,prior:r.prior_state,revision:r.revision,created:r.created_at}));
    p.feedback.push(feedback.parse({canonical,aliases,preferences,votes}));
  }
}
function readProfiles(db:DatabaseSync,a:Archive,copy:Copy,input:Transfer){
  const refs=references(a),root=join(input.source,'voice');
  if(!refs.size)return;
  if(!input.includeProfiles){input.warnings.push('已保留角色绑定，未携带克隆参考。重新合成需要本地声音档案。');return;}
  const modes=new VoiceProfileLanguageModes(root);
  const library=has(db,'voice_library_samples'),trials=has(db,'voice_library_trial_sources');
  let missing=0;
  for(const [voice,selected] of refs){
    const pack=has(db,'voice_packs')?db.prepare('SELECT * FROM voice_packs WHERE id=?').get(voice):null;
    const info=pack??(library?db.prepare('SELECT * FROM voice_library_drafts WHERE id=?').get(voice):null);
    if(!info){missing++;continue;}
    const delivery=pack?.default_delivery??(has(db,'voice_preferences')?JSON.parse(String(db.prepare('SELECT value FROM voice_preferences WHERE scope=?').get('delivery:'+voice)?.value??'null')):null);
    const p=profile.parse({id:voice,name:info.name,created:info.created_at,delivery:delivery??undefined,mode:modes.get(voice),samples:[],feedback:[]});
    if(pack&&existsSync(join(root,'sources',voice+'.wav'))){
      p.pack={audio:copy('sources/'+voice+'.wav').digest,referenceText:text.parse(pack.reference_text)};
    }
    if(library){
      const rows=db.prepare(`SELECT s.id,s.created_at,d.sample_id AS is_default FROM voice_library_samples s
        JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
        LEFT JOIN voice_library_defaults d ON d.voice_id=s.voice_id AND d.sample_id=s.id
        WHERE s.voice_id=? AND r.status IN ('trial','ready') AND ${automaticReferenceSql}
        ORDER BY is_default IS NOT NULL DESC,s.created_at DESC,s.id`).all(voice);
      const candidates=rows.filter(r=>r.is_default||selected.has(String(r.id)));
      // A bound draft may have no default or may not yet have spoken in this session.
      if(!candidates.length&&!p.pack&&rows.length)candidates.push(rows[0]!);
      for(const r of candidates){
        const rev=db.prepare(`SELECT r.revision,r.audio_digest AS audioDigest,r.reference_text AS referenceText,r.language,
          r.emotion,r.delivery,r.status,r.created_at AS created FROM voice_library_sample_revisions r
          JOIN voice_library_samples s ON s.id=r.sample_id WHERE s.id=? AND r.revision IN (1,s.current_revision) ORDER BY r.revision`).all(r.id!);
        const origin=trials?db.prepare('SELECT source_key,source_json FROM voice_library_trial_sources WHERE sample_id=?').get(r.id!):null;
        const s=sample.parse({id:r.id,created:r.created_at,isDefault:!!r.is_default,current:rev.at(-1),
          initial:rev.length===2&&(origin||voice.startsWith('voice_asmr_'))?rev[0]:undefined,
          trial:origin?{key:origin.source_key,origin:JSON.parse(String(origin.source_json))}:undefined});
        const digests=[s.current.audioDigest,...(s.initial?[s.initial.audioDigest]:[])];
        if(digests.some(d=>!existsSync(join(root,'sources','library',d+'.wav')))){missing++;continue;}
        for(const digest of digests)copy('sources/library/'+digest+'.wav',digest);
        p.samples.push(s);
      }
    }
    if(!p.pack&&!p.samples.length){missing++;continue;}
    readFeedback(db,p);a.profiles.push(p);
  }
  if(missing)input.warnings.push('有 '+missing+' 项引用的声音档案或短参考不可用，未携带。');
}

function read(input:Transfer){
  const a=empty(input.sessionId),copy=audioFiles(input);
  localDb(join(input.source,'voice','voice-auto.sqlite'),db=>{
    for(const r of db.prepare('SELECT partition,enabled,voice_id FROM voice_auto_settings WHERE session_id=?').all(a.sessionId)){
      if(r.enabled)input.warnings.push('已保留自动朗读的声音选择。导入后默认关闭，避免补跑旧任务。');
      a.auto.push({partition:part.parse(r.partition),voiceId:id.nullable().parse(r.voice_id)});
    }
  });
  localDb(join(input.source,'voice','voice.sqlite'),db=>{
    if(has(db,'voice_bindings'))a.bindings=archive.shape.bindings.parse(db.prepare(
      'SELECT partition,character_id AS characterId,voice_id AS voiceId,revision FROM voice_bindings WHERE session_id=?').all(a.sessionId));
    if(has(db,'voice_preferences'))for(const partition of ['nsf','nsfw'] as const){
      const r=db.prepare('SELECT value FROM voice_preferences WHERE scope=?').get('session:'+partition+':'+a.sessionId);
      if(r)a.settings.push({partition,value:preference.parse(JSON.parse(String(r.value)))});
    }
    readJobs(db,a,copy,input);
    readProfiles(db,a,copy,input);
  });
  return a;
}
function writeJob(db:DatabaseSync,sid:string,j:Job,copy:Copy){
  const script=j.digest.startsWith('screenplay:v1:');
  if(j.selection&&normalizeVoiceSelection(j.selection).digest!==j.digest||
    j.stale&&(!script||j.timeline)||j.performance&&(!script||j.selection?.paragraphs.length!==1)||
    j.timeline&&j.segmentLengths&&j.segmentLengths.length!==j.segments.length)return fail();
  const asset=assetId(j.id),audio=copy('renders/'+asset+'.wav',j.audio);
  const cast=JSON.stringify({playbackOnly:true,selection:j.selection,performance:j.performance,segmentLengths:j.segmentLengths,voices:j.voices});
  // Version 1 is the existing historical playback path. Version 10 is only
  // available when the take also has a complete, verified timing map.
  db.prepare(`INSERT INTO voice_jobs(id,session_id,partition,message_id,voice_id,source_digest,epoch,status,asset_id,error_code,
    created_at,updated_at,cast_json,cast_digest,source_kind,render_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(j.id,sid,j.partition,j.messageId,j.voiceId,j.digest,j.epoch,j.stale?'obsolete':'ready',asset,j.stale?'voice-source-stale':null,
      j.created,j.updated,cast,hash(JSON.stringify([j.id,cast])),j.kind,j.timeline?10:1);
  for(const position of j.positions)db.prepare('INSERT INTO voice_auto_receipts VALUES(?,?,?,?)').run(sid,j.partition,position,j.id);
  const put=db.prepare('INSERT INTO voice_segments VALUES(?,?,?,?,?)');
  for(const [index,segment] of j.segments.entries()){
    const file=segmentName(j.id,index,segment.textDigest),s=copy('renders/'+file,segment.audio);
    put.run(j.id,index,segment.textDigest,hash(s.data.toString('base64')),file);
  }
  if(j.timeline){
    if(j.timeline.sampleRate!==audio.rate||j.timeline.totalFrames!==audio.frames)return fail();
    const json=archivedPlaybackSnapshot(db,j.id),digest=hash(json);
    db.prepare('INSERT INTO voice_render_v10_snapshots VALUES(?,?,?,?)').run(j.id,json,digest,j.updated);
    saveVoicePlaybackTimelineInTransaction(db,{jobId:j.id,assetId:asset,snapshotDigest:digest,...j.timeline});
  }
}
function writeProfile(db:DatabaseSync,p:Profile,copy:Copy){
  if(p.pack){
    copy('sources/'+p.id+'.wav',p.pack.audio);
    db.prepare('INSERT INTO voice_packs VALUES(?,?,?,?,?)').run(p.id,p.name,p.pack.referenceText,p.created,p.delivery??'neutral');
  }else{
    if(!p.samples.length)return fail();
    db.prepare('INSERT INTO voice_library_drafts VALUES(?,?,?)').run(p.id,p.name,p.created);
    if(p.delivery)db.prepare('INSERT INTO voice_preferences VALUES(?,?)').run('delivery:'+p.id,JSON.stringify(p.delivery));
  }
  for(const s of p.samples){
    if(s.initial&&(s.initial.revision!==1||s.current.revision<2)||s.current.status==='trial'&&!s.trial||
      s.id.startsWith('trial_')&&!s.trial||p.id.startsWith('voice_asmr_')&&(s.isDefault&&s.current.language!=='zh-CN'||s.current.revision!==1&&!s.initial))return fail();
    db.prepare('INSERT INTO voice_library_samples VALUES(?,?,?,?)').run(s.id,p.id,s.current.revision,s.created);
    for(const rev of [s.initial,s.current]){
      if(!rev)continue;
      copy('sources/library/'+rev.audioDigest+'.wav',rev.audioDigest);
      db.prepare('INSERT INTO voice_library_sample_revisions VALUES(?,?,?,?,?,?,?,?,?)')
        .run(s.id,rev.revision,rev.audioDigest,rev.referenceText,rev.language,rev.emotion,rev.delivery,rev.status,rev.created);
    }
    if(s.trial)db.prepare('INSERT INTO voice_library_trial_sources VALUES(?,?,?,?)').run(s.trial.key,s.id,JSON.stringify(s.trial.origin),s.created);
    if(s.isDefault)db.prepare('INSERT INTO voice_library_defaults VALUES(?,?)').run(p.id,s.id);
  }
  const digests=profileDigests(p);
  for(const f of p.feedback){
    if(!f.aliases.some(a=>a.startsWith('audio:')&&digests.has(a.slice(6))))return fail();
    for(const alias of f.aliases)db.prepare('INSERT INTO voice_feedback_aliases VALUES(?,?,?)').run(p.id,alias,f.canonical);
    for(const pref of f.preferences)db.prepare('INSERT INTO voice_feedback_preferences VALUES(?,?,?,?,?)')
      .run(p.id,f.canonical,pref.expression,pref.state,pref.revision);
    for(const e of f.votes)db.prepare('INSERT INTO voice_feedback_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(e.eventId,e.requestHash,p.id,f.canonical,e.expression,e.attribution.jobId,e.attribution.segmentIndex,
        JSON.stringify(e.attribution),e.action,e.prior,e.revision,e.created);
  }
}
/** Only for a trusted target under the publisher's exclusive write fence.
 * Loading a worker here would re-queue live jobs in the destination. */
export function initializeVoiceTarget(root:string,file:string){
  if(file==='voice/voice-auto.sqlite'){
    // A fresh settings connection has no in-flight work and closes synchronously.
    void new VoiceAutoStore(root).close();
    return;
  }
  if(file!=='voice/voice.sqlite')return fail();
  const db=new DatabaseSync(join(root,file));
  try{
    VoiceService.initializeSchema(db);
    migrateVoiceLibrary(db);migrateRenderV8(db);migrateTrialLibrary(db);
    if(db.prepare('PRAGMA user_version').get()?.user_version===8)migrateReferenceFeedback(db);
    if(db.prepare('PRAGMA user_version').get()?.user_version===9)migrateReadingCache(db);
  }finally{db.close();}
  new VoiceBindingStore(root).close();
}
async function restore(input:Transfer,a:Archive){
  const root=join(input.target,'voice');
  // Require a fresh staging directory. Never run migrations or SQL on source.
  mkdirSync(input.target,{recursive:true});
  mkdirSync(root);
  initializeVoiceTarget(input.target,'voice/voice.sqlite');
  const db=new DatabaseSync(join(root,'voice.sqlite'));
  const copy=audioFiles(input);
  try{
    db.exec('BEGIN IMMEDIATE');
    for(const b of a.bindings)db.prepare('INSERT INTO voice_bindings VALUES(?,?,?,?,?)').run(a.sessionId,b.partition,b.characterId,b.voiceId,b.revision);
    for(const s of a.settings)db.prepare('INSERT INTO voice_preferences VALUES(?,?)').run('session:'+s.partition+':'+a.sessionId,JSON.stringify(s.value));
    for(const j of a.jobs)writeJob(db,a.sessionId,j,copy);
    const refs=references(a);
    for(const p of a.profiles){
      if(!refs.has(p.id))return fail();
      writeProfile(db,p,copy);
    }
    const profiles=a.profiles.flatMap(p=>p.mode?[{id:p.id,mode:p.mode}]:[]);
    if(profiles.length)writeFileSync(join(root,'profile-language-modes.json'),JSON.stringify({version:1,profiles}),{flag:'wx'});
    verifyTrialSources(db);verifyReferenceFeedback(db);verifyRenderV10Snapshots(db);
    if(db.prepare('PRAGMA foreign_key_check').get())return fail();
    db.exec('COMMIT');
  }finally{db.close();}
  if(a.auto.length){
    const auto=new VoiceAutoStore(input.target);
    try{
      for(const s of a.auto)auto.update({sessionId:a.sessionId,partition:s.partition,voiceId:s.voiceId,enabled:false,expectedRevision:0,baseline:null});
    }finally{await auto.close();}
  }
}

export async function transferVoice(input:Transfer):Promise<Record<string,number>>{
  let a:Archive;
  if(input.importing){
    const file=join(input.source,'voice',manifest);
    a=existsSync(file)?archive.parse(JSON.parse(bytes(file,32*MiB).toString('utf8'))):empty(input.sessionId);
    if(a.sessionId!==input.sessionId)return fail();
    if(!input.includeProfiles)a.profiles=[];
  }else a=archive.parse(read(input));
  const counts={voiceJobs:a.jobs.length,voiceSegments:a.jobs.reduce((n,j)=>n+j.segments.length,0),voiceBindings:a.bindings.length,
    voiceSettings:a.settings.length+a.auto.length,voiceProfiles:a.profiles.length,voiceSamples:a.profiles.reduce((n,p)=>n+p.samples.length,0)};
  if(!Object.values(counts).some(Boolean))return counts;
  if(input.importing)await restore(input,a);
  else{
    const payload=JSON.stringify(a);
    if(Buffer.byteLength(payload)>32*MiB)return fail();
    mkdirSync(join(input.target,'voice'),{recursive:true});
    writeFileSync(join(input.target,'voice',manifest),payload,{flag:'wx'});
  }
  return counts;
}

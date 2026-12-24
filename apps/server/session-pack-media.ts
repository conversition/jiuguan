/** Portable, per-session production archive. The interchange format is data
 * only: SQL and file names always come from this module, never from a package.
 * The caller owns the private staging directory and publishes it on success. */
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream,existsSync,lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {open,readFile,readdir,writeFile} from 'node:fs/promises';
import {extname,join,relative,resolve} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {DatabaseSync,type SQLOutputValue} from 'node:sqlite';
import {z} from 'zod';
import {baseSchema} from './portable-art-pipelines.ts';
import {withinSelection} from '../../packages/core/public/art-coverage.ts';
import {type ArtSequenceSlot,isArtSequenceSlot,ART_CANVAS_PRESETS,artDimensions,assertArtCanvas} from '../../packages/core/public/art.ts';
import {parseModules} from './art-character-modules.ts';
import {globalLabel,readMemo} from './art-vision-schema.ts';
import {visionLimits} from '../../packages/core/public/art.ts';
import {ART_DB_FILE,ArtHistory,inspectArtSchema} from './art-history.ts';
import {SCREENPLAY_DB_FILE,ScreenplayStore,inspectScreenplaySchema,validateAct} from './screenplay.ts';
import {parseActShotMap,parseShotGroup} from './screenplay-groups.ts';
import {DIRECTOR_CREATIVE_DB_FILE,DirectorCreativeStore,inspectDirectorCreativeSchema} from './director-creative-store.ts';
import {creativeDigest,creativeToken} from './director-creative-contract.ts';
import {frameStateSchema,MediaAssets,mediaSignature} from './media-assets.ts';
import {VideoRunner} from './video-runner.ts';
import {productionOptions} from './video-production.ts';
import {validateFilmProject} from './film-studio.ts';
import {filmDuration,maxFilmMs} from '../../packages/core/public/film.ts';
import {categories,type Asset} from '../../packages/core/public/video.ts';
import {MAX_ACT_MS} from '../../packages/core/public/screenplay.ts';

type Transfer={source:string;target:string;sessionId:string;importing:boolean;warnings:string[]};
type Row=Record<string,SQLOutputValue>;
const media='media-assets/index.sqlite';
const records='media-assets/records.jsonl';
const maxLine=8*1024*1024;
const uuid=z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const pos=z.number().int().positive().safe(),natural=z.number().int().nonnegative().safe();
const partition=z.enum(['nsf','nsfw']);
const label=z.string().min(1).max(256);
const artOrigin=z.enum(['beats','board','best','single']);
const boundBeatIds=z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).min(1).max(512)
  .refine(ids=>ids.length===new Set(ids).size);
const spans=z.array(z.strictObject({beatId:label,fromMs:natural,toMs:pos.max(MAX_ACT_MS)})
  .refine(s=>s.fromMs<s.toMs)).min(1);
const bindingCoverage=z.strictObject({
  beatIds:boundBeatIds,clipKey:label.optional(),sequence:z.custom<ArtSequenceSlot>(isArtSequenceSlot).optional(),
  spans:spans.optional(),preferredSpans:spans.optional(),adopted:z.boolean().optional(),
});
const ranges=z.array(z.strictObject({startMs:natural,endMs:natural}));
const recheck=z.object({
  signature:z.string().regex(/^[0-9a-f]{64}$/),scripts:natural,newClips:natural,images:natural,videos:natural,reuse:natural,
  missing:natural,issues:z.array(z.string()),duration:natural,audio:z.boolean(),matchedImages:natural.optional(),inherited:natural.optional(),
  artGaps:ranges.optional(),h3Gaps:ranges.optional()
}).strict();
const scope=z.object({sessionId:label,partition,messageId:pos,revision:pos,sourceDigest:label}).strict();
const identityScope=scope.extend({identity:label});
const look=z.object({id:label,name:z.string(),appearance:z.string(),outfit:z.string(),historical:z.boolean().optional(),
  portrait:uuid.optional(),wardrobe:uuid.optional()}).strict();
const shot=z.object({clip:label,engine:z.enum(['h3','seedance','fast']),quality:z.enum(['preview','standard','refine']).optional(),
  seed:natural.optional(),preset:z.enum(['close','pair','turn','rebound']),prompt:z.string().max(12000),
  ratio:z.enum(['16:9','9:16','1:1']),resolution:z.enum(['480p','720p','1080p']),
  refs:z.array(z.object({id:uuid,role:z.enum(['first','last','reference'])}).strict()).max(8)});
const take=shot.extend({id:uuid,scope:z.string(),duration:pos,created:pos,finished:pos.optional(),
  jobId:label.optional(),selected:z.boolean().optional(),locked:z.boolean().optional(),fit:z.boolean().optional(),
  inMs:natural.optional(),outMs:pos.optional(),error:z.string().optional(),output:uuid.optional(),
  upscaleSource:uuid.optional(),looks:z.array(look).optional(),status:z.enum(['queued','running','ready','failed','cancelled']),
  remote:z.string().optional()}).strict();
const scoreLine=z.object({beatId:label,jobId:label,startMs:natural,rate:z.number().min(.25).max(4),pauseMs:natural,locked:z.boolean()}).strict();
const receipt=z.object({beatId:label,jobId:label,index:natural,revision:pos,digest:label,fingerprint:label}).strict();
const score=z.object({version:natural,lines:z.array(scoreLine),changed:z.boolean().optional(),
  mix:z.object({id:uuid,durationMs:pos}).strict().optional(),receipts:z.array(receipt).optional(),
  carry:z.array(z.object({line:scoreLine,proof:receipt}).strict()).optional()}).strict();
const film=z.object({sessionId:label,partition,size:pos.max(4*1024**3),
  owners:z.array(z.object({messageId:pos,identity:label}).strict()).min(1).max(128),
  output:z.object({id:uuid,name:label,version:pos,durationMs:pos.max(maxFilmMs),created:pos}).strict()}).strict();
const assetSchema=z.object({id:uuid,name:z.string().min(1).max(240).regex(/^[^\\/:<>\x00-\x1f]+$/),mime:label,
  category:z.enum(categories),size:pos.max(256*1024**2),sessionId:label.optional(),partition:partition.optional(),
  messageId:pos.optional(),identity:label.optional(),revision:natural.optional(),act:natural.optional(),atMs:natural.optional(),
  characterKey:z.string().optional(),scene:z.string().optional(),voiceMix:z.boolean().optional(),
  beatIds:z.array(label).optional(),artId:uuid.optional(),clipKey:label.optional(),frameRole:z.enum(['first','last']).optional(),
  origin:artOrigin.optional(),shotIndex:pos.optional(),
  takeId:label.optional(),sourceDigest:label.optional()}).strict();
const types=new Map(Object.entries({'.png':'image/png','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp',
  '.mp4':'video/mp4','.webm':'video/webm','.wav':'audio/wav','.mp3':'audio/mpeg'}));
function check(ok:unknown):asserts ok{if(!ok)throw new Error('会话包素材记录、文件或归属校验失败');}
function parse(value:unknown){
  check(typeof value==='string'&&value.length<=maxLine);
  return JSON.parse(value, (key,v:unknown)=>{
    check(key!=='__proto__'&&key!=='prototype'&&key!=='constructor'&&(typeof v!=='number'||Number.isFinite(v)));
    return v;
  }) as unknown;
}
function safeDir(root:string,create:boolean){
  if(create&&!existsSync(root))mkdirSync(root);
  check(lstatSync(root).isDirectory()&&!relative(resolve(root),realpathSync.native(root)));
}
function plain(root:string,file:string,limit:number){
  const path=join(root,file),s=lstatSync(path);
  check(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=limit&&!relative(resolve(path),realpathSync.native(path)));
  return {path,size:s.size};
}
const offline=():never=>{throw new Error('离线恢复不能启动生成任务');};
export function initializeMediaTarget(target:string,file:string):void{
  check([media,ART_DB_FILE,SCREENPLAY_DB_FILE,DIRECTOR_CREATIVE_DB_FILE].includes(file));
  safeDir(target,false);
  const path=join(target,file);
  if(file===media)safeDir(join(target,'media-assets'),true);
  if(existsSync(path))plain(target,file,Number.MAX_SAFE_INTEGER);
  switch(file){
    case SCREENPLAY_DB_FILE:new ScreenplayStore(path).initialize();break;
    case ART_DB_FILE:new ArtHistory(path).initialize();break;
    case DIRECTOR_CREATIVE_DB_FILE:new DirectorCreativeStore({dataDir:target,allowed:()=>false}).close();break;
    case media:{
      const library=new MediaAssets(join(target,'media-assets'));
      try{
        const runner=new VideoRunner(library,{locked:()=>true,scene:offline,voice:offline,bin:offline,local:offline});
        void runner.film;
      }finally{library.db.close();}
      break;
    }
    default:throw new Error('未知的会话素材库');
  }
}

// Column lists serve as both the export projection and the import allowlist.
// Owners are checked a second time on import, including serialized JSON scopes.
const byCreative='session_id IN (SELECT id FROM creative_session WHERE owner=?)';
const byScope="json_extract(scope,'$.sessionId')=?";
const tables=[
  [SCREENPLAY_DB_FILE,'script_acts','session,partition,message,digest,revision,content','session=?'],
  [SCREENPLAY_DB_FILE,'script_materials','session,partition,message,digest,id,payload','session=?'],
  [SCREENPLAY_DB_FILE,'script_shot_groups','session,partition,message,digest,group_id,group_revision,payload','session=?'],
  [SCREENPLAY_DB_FILE,'script_shot_map','session,partition,message,digest,map_revision,payload','session=?'],
  [DIRECTOR_CREATIVE_DB_FILE,'creative_session','id,owner,request_key,request_digest,revision,status,payload,digest','owner=?'],
  [DIRECTOR_CREATIVE_DB_FILE,'creative_revision','session_id,revision,operation_key,payload,digest',byCreative],
  [DIRECTOR_CREATIVE_DB_FILE,'creative_artifact','id,session_id,revision,kind,payload,digest,created_at',byCreative],
  [ART_DB_FILE,'art_scene_memos','id,session,partition,art_id,message_id,scene_label,content,active,promoted_lore_uid,created,updated','session=?'],
  [ART_DB_FILE,'art_modules','session,partition,payload','session=?'],
  [ART_DB_FILE,'art_preferences','session,partition,enabled,style,vision,aspect_preset,moss','session=?'],
  [ART_DB_FILE,'art_renders','id,session,partition,message,digest,once_key,created,owner,payload,mime,image','session=?'],
  [ART_DB_FILE,'art_version_counters','session,partition,message,kind,digest,version','session=?'],
  [ART_DB_FILE,'art_bindings','record_id,session,partition,message,digest,source_digest,revision,beat_ids,at_ms,version,preferred','session=?'],
  [media,'video_draft','scope,clip,data',byScope],
  [media,'video_still','scope,clip,asset',byScope],
  [media,'video_look','scope,clip,person,data',byScope],
  [media,'takes','id,scope,data',byScope],
  [media,'video_production','scope,data',byScope],
  [media,'video_exports','id,scope,data',byScope],
  [media,'voice_score','scope,data',byScope],
  [media,'film_versions','session,partition,version,summary,data','session=?'],
  [media,'film_outputs','id,session,partition,data','session=?'],
  [media,'assets','id,fingerprint,meta',"json_extract(meta,'$.sessionId')=? OR (json_extract(meta,'$.sessionId') IS NULL AND id IN (SELECT value FROM json_each(?)))"],
  [media,'portraits','character,asset','asset IN (SELECT value FROM json_each(?))']
] as const;
type Table=typeof tables[number][1];
function rowShape(row:unknown,fields:string[]):asserts row is Row{
  check(row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).length===fields.length);
  for(const key of fields){
    const value=(row as Row)[key];
    check(Object.hasOwn(row,key)&&(value===null||typeof value==='string'||Number.isSafeInteger(value)));
  }
}

async function copyFile(input:Transfer,category:string,id:string,ext:string,size:number,mime:string){
  const folder=join('media-assets',category);
  safeDir(join(input.target,folder),true);
  const rel=join(folder,id+ext),source=plain(input.source,rel,size);
  check(source.size===size);
  const hash=createHash('sha256');
  let bytes=0;
  await pipeline(createReadStream(source.path),new Transform({transform(chunk:Buffer,_enc,done){
    if(!bytes&&!mediaSignature(chunk,mime))return done(new Error('会话包素材格式不符'));
    bytes+=chunk.length;hash.update(chunk);done(null,chunk);
  }}),createWriteStream(join(input.target,rel),{flags:'wx'}));
  check(bytes===size);
  return hash;
}

async function* lines(path:string){
  let tail:Buffer=Buffer.alloc(0);
  const decode=new TextDecoder('utf-8',{fatal:true});
  for await(const chunk of createReadStream(path)){
    const data:Buffer=tail.length?Buffer.concat([tail,chunk]):chunk;
    let start=0,end:number;
    while((end=data.indexOf(10,start))>=0){
      check(end-start<=maxLine);
      yield parse(decode.decode(data.subarray(start,end)));
      start=end+1;
    }
    tail=data.subarray(start);check(tail.length<=maxLine);
  }
  check(tail.length===0);
}

class Graph {
  readonly counts:Record<string,number>={};
  readonly wanted=new Map<string,Set<string>>();
  readonly assets=new Map<string,Asset>();
  private feedTotals=new Map<string,number>();
  private directors=new Set<string>();
  private revisions=new Map<string,Set<number>>();
  private versions=new Map<string,string[]>();
  private movies=new Map<string,z.infer<typeof film>>();
  private images=new Map<string,{id:string;mime:string;message:number;identity:string}>();
  private linkedImages=new Map<string,string>();
  private acts=new Map<string,{revision:number;beats:Map<string,[number,number]>}>();
  private h3Clips=new Map<string,number>();
  private shots=new Set<string>();
  private shotImages=new Map<string,{partition:string;message:number;digest:string}>();
  private shortStills=new Set<string>();
  private scriptImages=new Map<string,{sequence?:ArtSequenceSlot;beatIds?:string[];partition:string;message:number;digest:string;revision:number;
    sourceDigest?:string;origin?:string;frameRole?:string;clipKey?:string;shotIndex?:number}>();
  private preferred=new Set<string>();
  private files=new Set<string>();
  private fingerprints=new Map<string,string>();
  private paused=0;
  private memos:ReturnType<typeof readMemo>[]=[];
  private memoCounts=new Map<string,number>();
  constructor(readonly input:Transfer){}
  async record(table:Table,row:Row){
    const {sessionId,importing,target,source}=this.input;
    const s=row.scope!==undefined?(table==='video_exports'?identityScope.omit({revision:true}):
      table==='voice_score'?identityScope:scope).parse(parse(row.scope)):undefined;
    if(s)check(s.sessionId===sessionId);
    if(row.session!==undefined)check(row.session===sessionId);
    const side=s?.partition??(row.partition!==undefined?partition.parse(row.partition):undefined);
    if(table==='art_version_counters'||table==='art_bindings'){
      check(side);
      const total=this.feedTotals.get(side)??0;
      const version=pos.parse(row.version);
      // Reserve room for subsequent batch adoptions and deletion ticks.
      check(version<=Number.MAX_SAFE_INTEGER-1_000_000-total);
      this.feedTotals.set(side,total+version);
    }
    const need=(assetId?:string)=>{
      if(!assetId)return;
      check(side);
      const id=uuid.parse(assetId);
      if(!this.wanted.has(id))this.wanted.set(id,new Set());
      this.wanted.get(id)!.add(side);
    };
    const costume=(l:z.infer<typeof look>)=>{need(l.portrait);need(l.wardrobe);};
    if(row.message!==undefined){pos.parse(row.message);if(table!=='art_version_counters')label.parse(row.digest);}
    if(row.clip!==undefined)label.parse(row.clip);
    switch(table){
      case 'script_acts':{
        const {beats}=validateAct(parse(row.content));
        this.acts.set(JSON.stringify([side,row.message,row.digest]),{revision:pos.parse(row.revision),
          beats:new Map(beats.map(b=>[b.id,[b.startMs,b.startMs+b.durationMs]]))});
        break;
      }
      case 'script_materials':{
        const material=z.object({id:label,kind:z.enum(['storyboard','video-prompt','creative','h3']),revision:natural,
          created:natural,heading:z.string(),anchors:z.array(z.object({id:label,text:z.string()})),
          clips:z.array(z.object({beatIds:z.array(label),prompt:z.string()})),
          items:z.array(z.object({id:z.string(),title:z.string(),text:z.string()})),preferred:z.boolean()}).parse(parse(row.payload));
        check(material.id===row.id);
        if(material.kind==='h3')
          this.h3Clips.set(JSON.stringify([side,row.message,row.digest,material.id]),material.clips.length);
        break;
      }
      case 'script_shot_groups':{
        const group=parseShotGroup(parse(row.payload));
        check(group.groupId===row.group_id&&group.revision===row.group_revision);
        for(const shot of group.shots)
          this.shots.add(JSON.stringify([side,row.message,row.digest,group.groupId,shot.shotId]));
        break;
      }
      case 'script_shot_map':{
        const map=parseActShotMap(parse(row.payload));
        check(map.mapRevision===row.map_revision);
        // The original JSON travels unchanged, including historical clip aliases.
        // Only live pointers need to resolve within the same act.
        for(const {source} of map.cuts)if(source){
          const n=this.h3Clips.get(JSON.stringify([side,row.message,row.digest,source.materialId]));
          check(n!==undefined&&source.clipIndex<n);
        }
        for(const {source,targets} of map.artBindings){
          for(const {groupId,shotId} of targets)
            check(this.shots.has(JSON.stringify([side,row.message,row.digest,groupId,shotId])));
          const prior=this.shotImages.get(source.recordId);
          check(!prior||prior.partition===side&&prior.message===row.message&&prior.digest===row.digest);
          this.shotImages.set(source.recordId,{partition:side!,message:Number(row.message),digest:String(row.digest)});
        }
        break;
      }
      case 'creative_session':case 'creative_revision':case 'creative_artifact':{
        const value=parse(row.payload);
        check(creativeDigest(value)===row.digest);
        const version=pos.parse(row.revision);
        if(table==='creative_session'){
          const state=z.object({id:creativeToken,ownerSessionId:label,partition,revision:pos,status:z.string()}).parse(value);
          check(state.id===row.id&&row.owner===sessionId&&state.ownerSessionId===sessionId&&state.revision===version&&state.status===row.status);
          creativeToken.parse(row.request_key);label.parse(row.request_digest);
          this.directors.add(state.id);
          if(state.status==='running')this.paused++;
        }else{
          const id=creativeToken.parse(row.session_id);check(this.directors.has(id));
          if(table==='creative_revision'){
            const rev=z.object({source:z.object({sessionId:label}),revision:pos,operationKey:creativeToken}).parse(value);
            check(rev.source.sessionId===sessionId&&rev.revision===version&&rev.operationKey===row.operation_key);
            if(!this.revisions.has(id))this.revisions.set(id,new Set());
            this.revisions.get(id)!.add(version);
          }else{
            creativeToken.parse(row.id);z.enum(['plan','previz','review','export']).parse(row.kind);label.parse(row.created_at);
            check(this.revisions.get(id)?.has(version));
          }
        }
        break;
      }
      case 'art_scene_memos':{
        const memo=readMemo(row);
        check(memo.updated<=Number.MAX_SAFE_INTEGER-1_000_000);
        Object.assign(row,{id:memo.id,art_id:memo.artId??null,scene_label:memo.isGlobal?globalLabel:memo.sceneLabel,
          content:memo.content,promoted_lore_uid:memo.promotedLoreUid??null});
        this.memos.push(memo);
        const count=(this.memoCounts.get(memo.partition)??0)+1;
        check(count<=visionLimits.count);
        this.memoCounts.set(memo.partition,count);
        break;
      }
      case 'art_modules':
        row.payload=JSON.stringify(parseModules(parse(row.payload)));
        break;
      case 'art_preferences':
        z.enum(ART_CANVAS_PRESETS).parse(row.aspect_preset);
        z.object({}).passthrough().parse(parse(row.moss));
        check(typeof row.style==='string'&&row.style.length<=128&&(row.vision===0||row.vision===1)&&(row.enabled===0||row.enabled===1));
        if(row.enabled===1)this.paused++;
        // An imported preference cannot authorize sending images to this device's provider.
        row.vision=0;
        row.enabled=0;break;
      case 'art_renders':{
        const id=uuid.parse(row.id);
        const canvas=z.strictObject({width:z.number(),height:z.number()}).refine(v=>{
          try{assertArtCanvas(v);return true;}catch{return false;}
        });
        const record=z.object({id:uuid,messageId:pos,created:pos,kind:z.enum(['body','script']),round:natural,
          title:z.string(),styleName:z.string(),workflow:z.string(),hasImage:z.boolean(),
          aspectPreset:z.enum(ART_CANVAS_PRESETS).optional(),canvas:canvas.optional(),base:baseSchema.optional(),
          visionStatus:z.enum(['verified','conflict','unsupported','skipped']).optional(),
          stages:z.array(z.object({canvas:canvas.optional()}).passthrough()),
          sourceDigest:label.optional(),origin:artOrigin.optional(),shotIndex:pos.optional(),revision:natural.optional(),
          frameRole:z.enum(['first','last']).optional(),clipKey:label.optional(),beatIds:z.array(label).optional(),atMs:natural.optional(),
          linkedAssetId:uuid.optional(),spans:spans.optional(),
          sequence:z.custom<ArtSequenceSlot>(isArtSequenceSlot).optional(),
          bindingVersion:z.never().optional(),adoptionVersion:z.never().optional(),preferred:z.literal(true).optional(),
          preferenceVersion:pos.max(Number.MAX_SAFE_INTEGER-1_000_000).optional(),candidate:z.literal(true).optional(),parentRecordId:uuid.optional(),
          status:z.enum(['queued','planning','rendering','succeeded','failed','cancelled'])}).passthrough().parse(parse(row.payload));
        check(record.id===id&&record.messageId===row.message&&record.created===row.created&&record.hasImage===(row.image!==null));
        if(record.linkedAssetId)check(record.kind==='script'&&record.hasImage&&record.status==='succeeded');
        // Deleted renders can leave inactive pointers. A receipt that still
        // exists must never be borrowed from another partition or message.
        const owner=this.shotImages.get(id);
        if(owner)check(owner.partition===side&&owner.message===row.message&&
          (!record.sourceDigest||owner.digest===record.sourceDigest));
        // Local jobs and free-text review details are never portable capabilities.
        const localFields=['mossBase','visionConflicts','originalAnima','originalPositive','probe','preview','vision','visionRefinement'];
        // Krea2 receipts from the three-stage workflow are local too. Pair bases
        // are handled separately by the portable asset archive.
        if(record.mossBase||(record.prompts as {layout?:unknown}|undefined)?.layout)localFields.push('base');
        if(localFields.some(k=>k in record)){
          for(const key of localFields)delete record[key];
          row.payload=JSON.stringify(record);
        }
        if(record.sequence){
          const continuity=(record.direction as {continuity?:{sequenceId?:string}}|undefined)?.continuity;
          check(record.kind==='script'&&record.revision&&record.origin==='beats'&&!record.clipKey&&!record.frameRole&&
            (!continuity||continuity.sequenceId===record.sequence.sequenceId)&&record.atMs===record.sequence.startMs&&
            record.sequence.endMs<=MAX_ACT_MS&&record.beatIds?.length);
          const act=this.acts.get(JSON.stringify([side,row.message,record.sourceDigest]));
          if(act&&act.revision===record.revision)check(withinSelection(record.sequence,record.beatIds,
            [...act.beats].map(([id,[startMs,end]])=>({id,startMs,durationMs:end-startMs}))));
        }
        if(record.preferenceVersion)check(record.preferred);
        if(record.preferred){
          const key=JSON.stringify(['body',side,row.message,row.digest]);
          check(record.kind==='body'&&!record.frameRole&&!record.candidate&&record.hasImage&&record.status==='succeeded'&&!this.preferred.has(key));
          this.preferred.add(key);
        }
        // A portable receipt may lack dimensions. Where present, every stage,
        // the reusable Krea base and the frozen canvas describe one size.
        const preset=record.aspectPreset;
        const fixed=preset&&preset!=='recipe'&&preset!=='auto'?artDimensions[preset]:undefined;
        const size=record.canvas??record.base??record.stages.find(stage=>stage.canvas)?.canvas;
        if(size){
          if(fixed)check(fixed[0]===size.width&&fixed[1]===size.height);
          for(const other of [record.base,...record.stages.map(stage=>stage.canvas)])
            if(other)check(other.width===size.width&&other.height===size.height);
        }
        check(row.once_key===null||row.once_key===row.digest||
          record.kind==='script'&&typeof row.once_key==='string'&&/^script:[a-f0-9]{64}$/.test(row.once_key));
        if(['queued','planning','rendering'].includes(record.status)){
          record.status='cancelled';record.error='会话迁移时已停止';row.payload=JSON.stringify(record);this.paused++;
        }
        if(importing)row.owner=randomUUID();
        if(!record.hasImage){check(row.mime===null);break;}
        if(record.origin){
          check(record.kind==='script'&&record.revision&&record.beatIds?.length&&
            (record.origin==='single')===!!record.frameRole&&(record.origin!=='beats')===!!record.clipKey);
          if(record.origin==='beats')boundBeatIds.parse(record.beatIds);
        }
        if(record.kind==='script'&&record.status==='succeeded'&&record.revision){
          this.scriptImages.set(id,{sequence:record.sequence,beatIds:record.beatIds,partition:side!,message:record.messageId,digest:String(row.digest),
            revision:record.revision,sourceDigest:record.sourceDigest,origin:record.origin,
            frameRole:record.frameRole,clipKey:record.clipKey,shotIndex:record.shotIndex});
        }
        const mime=z.enum(['image/jpeg','image/png','image/webp']).parse(row.mime),ext=mime.split('/')[1]!;
        const rel=join('media-assets','legacy-art',id+'.'+ext);
        if(!importing){
          check(row.image instanceof Uint8Array);
          const b=Buffer.from(row.image);
          if(b.length===42&&b.subarray(0,6).toString()==='asset:')row.image=b.toString();
          else{
            check(b.length<=32*1024**2&&mediaSignature(b,mime));
            safeDir(join(target,'media-assets','legacy-art'),true);
            await writeFile(join(target,rel),b,{flag:'wx'});row.image='legacy';
          }
        }
        if(row.image==='legacy'){
          check(!record.linkedAssetId);
          this.files.add('legacy-art/'+id+'.'+ext);
          if(importing){
            const bytes=await readFile(plain(source,rel,32*1024**2).path);
            check(mediaSignature(bytes,mime));row.image=bytes;
          }
        }else{
          check(typeof row.image==='string'&&row.image.startsWith('asset:'));
          const ref=uuid.parse(row.image.slice(6));need(ref);
          if(record.linkedAssetId){
            check(record.linkedAssetId===ref&&(!this.linkedImages.has(ref)||this.linkedImages.get(ref)===mime));
            this.linkedImages.set(ref,mime);
          }else{
            check(!this.images.has(ref));
            this.images.set(ref,{id,mime,message:record.messageId,identity:String(row.digest)});
          }
          if(importing)row.image=Buffer.from(row.image);
        }
        break;
      }
      case 'art_version_counters':
        if(row.kind==='body')label.parse(row.digest);
        else check(row.kind==='script'&&row.digest==='');
        break;
      case 'art_bindings':{
        const record=this.scriptImages.get(uuid.parse(row.record_id)),revision=pos.parse(row.revision);
        const sourceDigest=label.parse(row.source_digest);
        check(record&&record.partition===side&&record.message===row.message&&record.digest===row.digest&&record.revision===revision&&
          (!record.sourceDigest||record.sourceDigest===sourceDigest));
        // frameRole belongs to the immutable receipt. The same asset can also
        // be a preferred illustration, independently of its video assignment.
        check(row.preferred===0||row.preferred===1);
        const raw=parse(row.beat_ids),coverage=bindingCoverage.parse(Array.isArray(raw)?{beatIds:raw}:raw);
        const ids=coverage.beatIds,atMs=natural.max(MAX_ACT_MS-1).parse(row.at_ms);
        const parts=[...coverage.spans??[],...coverage.preferredSpans??[]];
        check(parts.every(p=>ids.includes(p.beatId)));
        // Match projectBinding: the render keeps its original sequence receipt,
        // but reassignment can detach it and change both the beats and time.
        const slot=(Array.isArray(raw)||coverage.sequence)&&record.sequence?.startMs===atMs&&record.beatIds?.length===ids.length&&
          record.beatIds.every(id=>ids.includes(id))?record.sequence:undefined;
        if(coverage.sequence)check(slot&&
          (['sequenceId','slotIndex','slotCount','startMs','endMs','weight'] as const).every(k=>slot[k]===coverage.sequence![k]));
        const act=this.acts.get(JSON.stringify([side,row.message,sourceDigest]));
        // Script storage keeps only the latest revision. Older associations stay
        // immutable history and must never be checked against replacement beat IDs.
        check(act&&act.revision>=revision);
        if(act.revision===revision){
          check(ids.every(id=>act.beats.has(id))&&parts.every(p=>{
            const [start,end]=act.beats.get(p.beatId)!;
            return p.toMs<=end-start;
          })&&(slot?slot.startMs>=Math.min(...ids.map(id=>act.beats.get(id)![0]))&&
            slot.endMs<=Math.max(...ids.map(id=>act.beats.get(id)![1])):ids.some(id=>{
            const [start,end]=act.beats.get(id)!;
            return start<=atMs&&atMs<end;
          })));
        }
        break;
      }
      case 'video_draft':{
        const d=shot.extend({strict:z.boolean(),audio:z.boolean(),manualRefs:z.boolean().optional(),
          alternatePrompts:z.array(z.string().max(12000)).optional(),frameState:frameStateSchema.optional(),
          manualPrompt:z.boolean().optional(),promptChanged:z.boolean().optional()}).strict().parse(parse(row.data));
        check(d.clip===row.clip);
        d.refs.forEach(r=>need(r.id));
        if(d.frameState){
          const {first,last,references}=d.frameState;
          for(const frame of [first,last])if(frame.mode!=='empty')need(frame.assetId);
          references.forEach(r=>need(r.id));
        }
        break;
      }
      case 'video_still':need(uuid.parse(row.asset));break;
      case 'video_look':{
        const item=look.parse(parse(row.data));check(item.id===row.person);costume(item);break;
      }
      case 'takes':{
        const t=take.parse(parse(row.data));
        check(t.id===row.id&&t.scope===row.scope);
        t.refs.forEach(r=>need(r.id));t.looks?.forEach(costume);need(t.output);need(t.upscaleSource);
        if(t.status==='queued'||t.status==='running'){
          t.status='cancelled';t.error='会话迁移时已停止';this.paused++;
        }
        delete t.remote;
        row.data=JSON.stringify(t);break;
      }
      case 'video_production':{
        const state=z.object({id:uuid,status:z.enum(['running','stopping','paused','done','failed']),step:z.string(),
          options:productionOptions,output:uuid.optional(),failures:z.array(z.string()),recheck:recheck.optional()}).passthrough().parse(parse(row.data));
        need(state.options.mixId);need(state.output);
        if(state.status==='running'||state.status==='stopping'){
          state.status='paused';state.detail='会话迁移时已暂停';row.data=JSON.stringify(state);this.paused++;
        }
        break;
      }
      case 'video_exports':{
        const v=z.object({id:uuid,version:pos,signature:label,name:label,publishedId:uuid.optional(),
          audio:z.object({mixId:uuid.optional()}),cuts:z.array(z.object({assetId:uuid})),frames:z.array(z.object({assetId:uuid}))}).parse(parse(row.data));
        check(v.id===row.id);need(v.id);need(v.audio.mixId);need(v.publishedId);
        for(const f of [...v.cuts,...v.frames])need(f.assetId);
        break;
      }
      case 'voice_score':need(score.parse(parse(row.data)).mix?.id);break;
      case 'film_versions':{
        const p=validateFilmProject(parse(row.data));
        const info=z.object({version:pos,name:label,durationMs:natural,clips:natural,created:pos}).strict().parse(parse(row.summary));
        check(info.version===row.version&&info.name===p.name&&info.clips===p.clips.length&&info.durationMs===filmDuration(p));
        for(const c of p.clips){
          need(c.assetId);
          if(c.durationMs<100)this.shortStills.add(c.assetId);
        }
        this.versions.set(side+':'+info.version,p.clips.map(c=>c.assetId));break;
      }
      case 'film_outputs':{
        const f=film.parse(parse(row.data)),id=f.output.id;
        check(id===row.id&&f.sessionId===sessionId&&f.partition===side&&!this.movies.has(id));
        this.movies.set(id,f);
        this.files.add('video/'+id+'.mp4');break;
      }
      case 'assets':{
        const original=parse(row.meta);
        const item=assetSchema.parse(original);
        const {id,category,mime,name,size}=item;
        check(id===row.id&&!this.assets.has(id)&&!this.movies.has(id));
        if(item.sessionId){
          check(item.sessionId===sessionId&&item.partition&&item.messageId&&item.identity);
          for(const part of this.wanted.get(id)??[])check(part===item.partition);
        }else check(this.wanted.has(id)&&!item.partition&&!item.identity&&!item.messageId&&!item.voiceMix&&!item.artId&&!item.takeId);
        const ext=extname(name).toLowerCase();
        check(types.get(ext)===mime&&(category==='audio'?mime.startsWith('audio/'):category==='video'?mime.startsWith('video/'):mime.startsWith('image/')));
        this.files.add(category+'/'+id+ext);
        this.fingerprints.set(id,z.string().regex(/^[0-9a-f]{64}$/).parse(row.fingerprint));
        this.assets.set(id,original as Asset);break;
      }
      case 'portraits':{
        label.parse(row.character);
        check(this.assets.get(uuid.parse(row.asset))?.mime.startsWith('image/'));break;
      }
    }
    this.counts[table]=(this.counts[table]??0)+1;
  }
  async finish(){
    const {source,target,sessionId,importing,warnings}=this.input;
    const root=importing?target:source;
    const linked=this.memos.filter(m=>m.artId||m.messageId||m.promotedLoreUid);
    if(linked.length){
      const db=new DatabaseSync(plain(root,sessionId+'.db',Number.MAX_SAFE_INTEGER).path,{readOnly:true});
      try{
        db.exec('PRAGMA trusted_schema=OFF');
        db.prepare('ATTACH DATABASE ? AS art').run(plain(root,ART_DB_FILE,Number.MAX_SAFE_INTEGER).path);
        for(const m of linked){
          if(m.artId){
            const render=db.prepare('SELECT message FROM art.art_renders WHERE session=? AND partition=? AND id=?').get(sessionId,m.partition,m.artId);
            check(render&&(!m.messageId||render.message===m.messageId));
          }
          if(m.messageId)check(db.prepare("SELECT 1 FROM main.chat_log WHERE id=? AND role='assistant'").get(m.messageId));
          if(m.promotedLoreUid)check(db.prepare("SELECT 1 FROM main.lorebook_entry WHERE uid=? AND book='视觉设定补充'").get(m.promotedLoreUid));
        }
      }finally{db.close();}
    }
    for(const id of this.wanted.keys())check(this.assets.has(id));
    for(const id of this.shortStills)check(this.assets.get(id)?.mime.startsWith('image/'));
    for(const [id,art] of this.images){
      const a=this.assets.get(id);
      check(a?.artId===art.id&&a.mime===art.mime&&a.messageId===art.message&&a.identity===art.identity);
    }
    for(const [id,mime] of this.linkedImages){
      const a=this.assets.get(id);
      check(a&&!a.artId&&a.mime===mime);
    }
    // Only compare the immutable receipt with the fingerprinted asset. An
    // effective role or timeline association can legitimately differ.
    for(const a of this.assets.values()){
      if(!a.artId)continue;
      const script=this.scriptImages.get(a.artId);
      if(!script)continue;
      check(script.partition===a.partition&&script.message===a.messageId&&script.digest===a.identity&&
        script.revision===a.revision&&(!script.sourceDigest||!a.sourceDigest||script.sourceDigest===a.sourceDigest)&&
        script.frameRole===a.frameRole&&script.clipKey===a.clipKey&&script.origin===a.origin&&script.shotIndex===a.shotIndex);
    }
    for(const f of this.movies.values()){
      const ids=this.versions.get(f.partition+':'+f.output.version);
      check(ids?.length);
      const expected=new Map<number,string>();
      for(const id of ids){
        const a=this.assets.get(id)!;
        if(!a.messageId||!a.identity)continue;
        check(!expected.has(a.messageId)||expected.get(a.messageId)===a.identity);
        expected.set(a.messageId,a.identity);
      }
      if(expected.size)check(expected.size===f.owners.length&&[...expected].every(([messageId,identity])=>
        f.owners.some(o=>o.messageId===messageId&&o.identity===identity)));
      else check(f.owners.length===1);
    }

    if(importing){
      const root=join(this.input.source,'media-assets');
      if(existsSync(root)){
        safeDir(root,false);
        for(const entry of await readdir(root,{withFileTypes:true})){
          if(entry.name==='records.jsonl'&&entry.isFile())continue;
          check(entry.isDirectory()&&[...categories,'legacy-art'].includes(entry.name));
          for(const file of await readdir(join(root,entry.name),{withFileTypes:true})){
            check(file.isFile()&&this.files.has(entry.name+'/'+file.name));
          }
        }
      }
    }
    // Never hold SQLite read locks while copying large shared media files.
    for(const {id,name,category,mime,size,...meta} of this.assets.values()){
      const hash=await copyFile(this.input,category,id,extname(name).toLowerCase(),size,mime);
      // MediaAssets hashes file bytes and the original insertion order of metadata.
      check(hash.update(JSON.stringify([category,name,meta])).digest('hex')===this.fingerprints.get(id));
    }
    for(const [id,f] of this.movies)await copyFile(this.input,'video',id,'.mp4',f.size,'video/mp4');
    if(importing&&this.directors.size){
      const director=new DirectorCreativeStore({dataDir:target,allowed:id=>id===sessionId});
      try{
        for(const id of this.directors){
          director.read(sessionId,id);
          for(const revision of this.revisions.get(id)??[])director.read(sessionId,id,revision);
        }
        director.recoverInterrupted();
      }finally{director.close();}
    }
    if(this.paused)warnings.push('自动配图或未完成的制作任务已停用，恢复后请手动检查。');
    return this.counts;
  }
}

async function emit(graph:Graph){
  const {source,target,sessionId}=graph.input;
  let output:Awaited<ReturnType<typeof open>>|undefined;
  try{
    for(const file of new Set(tables.map(([file])=>file))){
      if(!existsSync(join(source,file)))continue;
      const db=new DatabaseSync(plain(source,file,Number.MAX_SAFE_INTEGER).path,{readOnly:true});
      try{
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
        if(file===DIRECTOR_CREATIVE_DB_FILE)inspectDirectorCreativeSchema(db);
        if(file===SCREENPLAY_DB_FILE)inspectScreenplaySchema(db);
        const artVersion=file===ART_DB_FILE?inspectArtSchema(db):4;
        for(const [owner,table,columns,where] of tables){
          if(file!==owner||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
          const args=table==='portraits'?[JSON.stringify([...graph.assets.keys()])]:
            table==='assets'?[sessionId,JSON.stringify([...graph.wanted.keys()])]:[sessionId];
          const legacy=table==='art_preferences'&&artVersion<4?
            columns.replace(',vision',artVersion===1?',0 AS vision':',vision').replace(',aspect_preset',", 'recipe' AS aspect_preset"):columns;
          const select=table==='art_preferences'&&artVersion<8?legacy.replace(',moss',", '{}' AS moss"):legacy;
          const rows=db.prepare('SELECT '+select+' FROM '+table+' WHERE '+where+' ORDER BY rowid');
          for(const row of rows.iterate(...args)){
            if(!output){
              safeDir(join(target,'media-assets'),true);
              output=await open(join(target,records),'wx');
            }
            await graph.record(table,row);
            const data=JSON.stringify([table,row])+'\n';
            check(Buffer.byteLength(data)<=maxLine);
            await output.writeFile(data);
          }
        }
      }finally{db.close();}
    }
  }finally{await output?.close();}
}

async function restore(graph:Graph){
  const {source,target}=graph.input;
  if(!existsSync(join(source,records)))return;
  const input=plain(source,records,1024**3);
  let current='',previous=-1;
  let db:DatabaseSync|undefined;
  try{
    for await(const entry of lines(input.path)){
      check(Array.isArray(entry)&&entry.length===2);
      const index=tables.findIndex(([,name])=>entry[0]===name);
      check(index>=0&&index>=previous);
      previous=index;
      const [file,table,columns]=tables[index]!;
      const fields=columns.split(','),row:unknown=entry[1];
      if(table==='art_preferences'&&row&&typeof row==='object'&&!Array.isArray(row)){
        if(!Object.hasOwn(row,'vision'))Object.assign(row,{vision:0});
        if(!Object.hasOwn(row,'moss'))Object.assign(row,{moss:'{}'});
        if(!Object.hasOwn(row,'aspect_preset'))Object.assign(row,{aspect_preset:'recipe'});
      }
      rowShape(row,fields);
      if(current!==file){
        if(db){db.exec('COMMIT');db.close();db=undefined;}
        check(!existsSync(join(target,file)));
        initializeMediaTarget(target,file);
        db=new DatabaseSync(join(target,file));
        db.exec('PRAGMA trusted_schema=OFF; BEGIN');
        current=file;
      }
      await graph.record(table,row);
      const insert=db!.prepare('INSERT INTO '+table+'('+columns+') VALUES('+fields.map(()=>'?').join(',')+')');
      insert.run(...fields.map(key=>row[key]!));
    }
    check(db);db.exec('COMMIT');
  }finally{db?.close();}
}

export async function transferMedia(input:Transfer):Promise<Record<string,number>>{
  const graph=new Graph(input);
  safeDir(input.source,false);
  safeDir(input.target,true);
  check(relative(resolve(input.source),resolve(input.target)));
  if(input.importing)await restore(graph);
  else await emit(graph);
  return graph.finish();
}

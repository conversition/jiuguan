import {FilmStudio} from './film-studio.ts';
import {VideoReceipts,visualKey} from './video-receipts.ts';
import {ActProduction,breathPlan,voiceMixPath,productionOptions,type ProductionHooks} from './video-production.ts';
import {rewriteSchema,rewriteShot} from './video-rewrite.ts';
import type {ArtRecord} from '../../packages/core/public/art.ts';
import {covers,matchStill,inArtScope} from '../../packages/core/public/art-coverage.ts';
import {randomInt,randomUUID} from 'node:crypto';
import {createReadStream,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {continuityRefs,continuityPrompt,type ShotLook,type LookSource,type LookMap,playbackWindow,referenceProblem,type Asset,type OutputFormat,type MediaScope,type Take,type AudioPlan} from '../../packages/core/public/video.ts';
import type {ScreenplayAct,ScreenplayH3Clip} from '../../packages/core/public/screenplay.ts';
import type {CoverageGap} from '../../packages/core/public/video.ts';
import {audioWindows,speechRateProblem} from '../../packages/core/public/audio-windows.ts';
import type {VoiceService} from './voice/service.ts';
import type {ActShotMap,BeatSpan} from '../../packages/core/public/shot-groups.ts';
import {clipBeatSpans,intersectSpans} from '../../packages/core/public/shot-groups.ts';
import type {ShotProjectionResult} from '../../packages/core/public/shot-projection.ts';
import type {VideoDraft} from '../../packages/core/public/video.ts';
import {editFrameRefs,frameStateFor,prepareCuts,resolveVideoRefs,type Cut} from '../../packages/core/public/video-cuts.ts';
import {ensure,frameStateSchema,MediaAssets,MediaError} from './media-assets.ts';
import {ArkKey,Seedance,wavDuration} from './seedance-client.ts';
import {ffmpeg,muxArgs,videoDuration,windowAudio,type Sound,type Visual} from './video-mux.ts';

export type Scene={act:ScreenplayAct;clips:Map<string,ScreenplayH3Clip>;identity:string;round:number;
  projection?:ShotProjectionResult;map?:ActShotMap};
/** Omitting assetId releases this role without changing other roles. */
export type FrameChange={clip:string;role:'first'|'last'|'still';assetId?:string;spans?:BeatSpan[];preferred?:boolean};

// Existing clients address an active clip by its material version. Persist by
// stable cutId and translate once on read. Retired versions are not write aliases.
function cutKeys(scene:Scene){
  const keys=new Map<string,string>();
  for(const [key,c] of scene.clips){
    keys.set(key,key);
    if(c.cutId)keys.set(c.cutId,key);
  }
  for(const [legacy,id] of Object.entries(scene.map?.migrations?.legacyCutKeys??{})){
    const key=keys.get(id);
    if(key&&!keys.has(legacy))keys.set(legacy,key);
  }
  return keys;
}
function activeKey(scene:Scene,id:string){
  if(scene.clips.has(id))return id;
  return [...scene.clips].find(([,clip])=>clip.cutId===id)?.[0];
}
function storageKey(scene:Scene,key:string){return scene.clips.get(key)?.cutId??key;}
function sceneCuts(scene:Scene,assets:Asset[],cast:LookSource[]){
  return prepareCuts([...scene.clips].map(([key,clip])=>({key,clip})),scene.act,assets,[],cast,{projection:scene.projection});
}

// Split only uncovered mux intervals. A single black span may contain multiple
// cuts, parallel shots, beats without a storyboard, or empty timeline space.
function gapTargets(scene:Scene,blackouts:{startMs:number;endMs:number}[]):CoverageGap[]{
  if(!blackouts.length)return [];
  const clips=[...scene.clips],beats=scene.act.content.beats;
  const edges=[...new Set([...clips.map(([,c])=>c),...beats].flatMap(b=>[b.startMs,b.startMs+b.durationMs]))].sort((a,b)=>a-b);
  const ranges:CoverageGap[]=[];
  for(const gap of blackouts){
    const points=[gap.startMs,...edges.filter(t=>t>gap.startMs&&t<gap.endMs),gap.endMs];
    for(let i=1;i<points.length;i++){
      const startMs=points[i-1]!,endMs=points[i]!;
      const active=(b:{startMs:number;durationMs:number})=>b.startMs<=startMs&&startMs<b.startMs+b.durationMs;
      const clipKeys=clips.filter(([,c])=>active(c)).map(([key])=>key);
      const previous=ranges.at(-1);
      if(clipKeys.length&&previous?.endMs===startMs&&previous.clipKeys.length===clipKeys.length&&
        clipKeys.every((key,j)=>key===previous.clipKeys[j])){
        previous.endMs=endMs;
        continue;
      }
      ranges.push({startMs,endMs,clipKeys,beatIds:clipKeys.length?[]:beats.filter(active).map(b=>b.id)});
    }
  }
  return ranges;
}
type Host={
  production?:ProductionHooks;
  promoteStill?:(s:MediaScope,clip:string,assetId:string)=>unknown;
  bindFrames?:(s:MediaScope,changes:FrameChange[])=>Scene;
  cast?:(s:MediaScope)=>LookSource[];
  rewriteClient?:(s:MediaScope,check:()=>void)=>Parameters<typeof rewriteShot>[0];
  locked?:()=>boolean;hydrate?:(s:MediaScope,scene:Scene)=>Promise<void|ArtRecord[]>;scene:(s:MediaScope)=>Scene;voice:()=>VoiceService;bin:()=>string;
  local:(t:Take,dir:string,signal:AbortSignal,report:import('./comfy-monitor.ts').ProgressSink)=>Promise<AsyncIterable<Uint8Array>>};
const scope=z.object({sessionId:z.string().max(160),partition:z.enum(['nsf','nsfw']),messageId:z.number().int().positive(),
  revision:z.number().int().positive(),sourceDigest:z.string().max(100)});
const audio=z.object({jobId:z.string().min(1).max(160).optional(),mixId:z.string().uuid().optional(),breaths:breathPlan})
  .refine(a=>!(a.mixId&&a.jobId));
const codec=z.object({ratio:z.enum(['16:9','9:16','1:1']),height:z.union([z.literal(720),z.literal(1080)]),fps:z.union([z.literal(24),z.literal(25),z.literal(30)])});
const trim=z.object({inMs:z.number().int().min(0).max(15000),outMs:z.number().int().positive().max(15000).optional(),fit:z.boolean()});
const generate=z.object({seed:z.number().int().min(0).max(2147483647).optional(),quality:z.enum(['preview','standard','refine']).optional(),clip:z.string().max(160),engine:z.enum(['h3','seedance','fast']),preset:z.enum(['close','pair','turn','rebound']),
  prompt:z.string().max(12000).refine(v=>!!v.trim()),
  refs:z.array(z.object({id:z.string().uuid(),role:z.enum(['first','last','reference'])})).max(8),
  ratio:z.enum(['16:9','9:16','1:1']),resolution:z.enum(['480p','720p','1080p'])});
const request=z.object({scope,tasksOnly:z.boolean().optional(),action:z.enum(['state','generate','select','cancel','export','coverage','resume','trim','lock','draft','upscale','endFrame','frameAt','rewrite','continuity','productionPlan','produce','pauseProduction','setStill']),id:z.string().uuid().optional(),
  still:z.object({clip:z.string().min(1).max(160),assetId:z.string().uuid().nullable(),previousId:z.string().uuid().nullable().optional(),preferred:z.boolean().optional()}).strict().optional(),
  allowGaps:z.boolean().optional(),production:productionOptions.optional(),signature:z.string().length(64).optional(),
  continuity:z.object({id:z.string().min(1).max(160),clips:z.array(z.string().max(160)).min(1).max(500),
    value:z.object({appearance:z.string().trim().max(700),outfit:z.string().trim().max(600),
      portrait:z.string().uuid().optional(),wardrobe:z.string().uuid().optional()}).nullable()}).optional(),
  rewrite:rewriteSchema.optional(),atMs:z.number().int().nonnegative().max(86400000).optional(),format:codec.optional(),timing:trim.optional(),locked:z.boolean().optional(),
  draft:generate.extend({prompt:z.string().max(12000),strict:z.boolean(),audio:z.boolean(),manualRefs:z.boolean().optional(),
    frameState:frameStateSchema.optional(),manualPrompt:z.boolean().optional(),promptChanged:z.boolean().optional()}).optional(),
  options:generate.extend({frameState:frameStateSchema.optional(),manualRefs:z.boolean().optional()}).optional(),
  audio:audio.optional()});

export async function soundtrack(host:Host,s:MediaScope,act:ScreenplayAct,plan:AudioPlan,dir:string,assets?:MediaAssets){
  const sounds:Sound[]=[],beats=act.content.beats;
  if(plan.mixId){
    ensure(assets&&!plan.jobId,'请选择单一整幕音轨');
    const file=voiceMixPath(assets,s,host.scene(s).identity,plan.mixId);
    const duration=Math.max(...beats.map(b=>b.startMs+b.durationMs));
    sounds.push({file,start:0,duration,offset:0,length:duration});
  }
  if(plan.jobId){
    const voice=host.voice(),job=voice.job(plan.jobId);
    ensure(job?.assetId&&job.status==='ready'&&job.sessionId===s.sessionId&&job.partition===s.partition&&job.messageId===s.messageId,'配音已失效');
    ensure(!job.performance&&job.renderVersion===10,'单句候选和旧版配音不能直接合片，请先发布混音或重新配音');
    const source=await voice.preview({...s,screenplay:{sourceDigest:s.sourceDigest,revision:s.revision}});
    const indices:readonly number[]|undefined=job.screenplayParagraphs;
    ensure(!indices||indices.length===source.paragraphs.length&&indices.every((p,i)=>p===i),'请先配完整幕，选段试听无法覆盖整幕');
    const mix=await voice.asset(job.assetId),timeline=voice.playbackTimeline(job.id);
    ensure(mix&&timeline&&timeline.assetId===job.assetId,'配音缺少时间轴，请重新配音');
    const windows=audioWindows(beats,source,job,timeline);
    ensure(windows.length,'配音与当前剧本不匹配');
    const file=join(dir,'voice.wav'),ms=timeline.totalFrames*1000/timeline.sampleRate;
    const reason=speechRateProblem(windows,ms);
    ensure(!reason,reason);
    writeFileSync(file,mix.buffer);
    for(const w of windows)sounds.push({file,start:w.start,duration:w.end-w.start,offset:w.from*ms,length:(w.to-w.from)*ms});
  }
  for(const b of plan.breaths){
    const beat=beats.find(x=>x.id===b.beatId);
    ensure(beat);
    const file=join(dir,'breath'+sounds.length+'.wav');
    writeFileSync(file,host.voice().librarySampleAudio(b.voiceId,b.sampleId,b.revision));
    sounds.push({file,start:beat.startMs,duration:beat.durationMs,length:beat.durationMs,offset:0,gain:0.55});
  }
  return sounds;
}
export class VideoRunner{
  private progress=new Map<string,NonNullable<Take['progress']>>();
  private production:ActProduction;
  private receipts:VideoReceipts;
  private studio?:FilmStudio;
  get film(){
    return this.studio??=new FilmStudio(this.assets,this.host,async input=>{
      const s=scope.parse(input);
      const records=await this.host.hydrate?.(s,this.host.scene(s))??[];
      const scene=this.host.scene(s),available=this.available(s,scene);
      const visuals=this.visualPlan(s,scene,this.list(JSON.stringify(s),scene),records,available);
      return {visuals,receipts:this.receipts.history(s,scene,available,()=>visuals)};
    });
  }
  private visualJobs=new Set<{scope:MediaScope}>();
  private async withVisualJob<T>(scope:MediaScope,work:()=>Promise<T>){
    const job={scope};
    this.visualJobs.add(job);
    try{return await work();}finally{this.visualJobs.delete(job);}
  }
  private active=new Map<string,AbortController>();
  readonly key:ArkKey;
  private cloud:Seedance;
  constructor(readonly assets:MediaAssets,private host:Host){
    assets.artBusy=(session,partition)=>this.production.busyForArt(session,partition)||
      !!this.studio?.busyForArt(session,partition)||
      [...this.visualJobs].some(({scope})=>scope.sessionId===session&&scope.partition===partition);
    this.key=new ArkKey(join(assets.root,'ark.dpapi'),host.locked);
    assets.db.exec('CREATE TABLE IF NOT EXISTS video_draft(scope TEXT,clip TEXT,data TEXT,PRIMARY KEY(scope,clip))');
    assets.db.exec('CREATE TABLE IF NOT EXISTS video_still(scope TEXT,clip TEXT,asset TEXT NOT NULL,PRIMARY KEY(scope,clip))');
    assets.db.exec('CREATE TABLE IF NOT EXISTS video_look(scope TEXT,clip TEXT,person TEXT,data TEXT,PRIMARY KEY(scope,clip,person))');
    this.receipts=new VideoReceipts(assets);
    this.production=new ActProduction(assets,{
      hooks:host.production,scene:s=>host.scene(s),hydrate:host.hydrate,
      take:(s,id)=>{
        const row=assets.db.prepare('SELECT data FROM takes WHERE id=? AND scope=?').get(id,JSON.stringify(s));
        return row?JSON.parse(String(row.data)) as Take:undefined;
      },
      dispatch:(body,signal)=>this.execute(body,signal,true),
      snapshot:s=>{
        const scene=host.scene(s),key=JSON.stringify(s);
        return {scene,drafts:this.drafts(s,scene),assets:this.available(s,scene),takes:this.list(key,scene),
          cast:this.cast(s,scene),looks:this.looks(s,scene)};
      }
    });
    this.cloud=new Seedance(()=>this.key.read());
    assets.db.exec('CREATE TABLE IF NOT EXISTS takes(id TEXT PRIMARY KEY,scope TEXT NOT NULL,data TEXT NOT NULL);CREATE INDEX IF NOT EXISTS take_scope ON takes(scope)');
  }
  producing(s:MediaScope){return this.production.busy(scope.parse(s));}
  public scoreScene(s:MediaScope){return this.host.scene(s);}
  looks(s:MediaScope,scene?:Scene):LookMap{
    const result:LookMap=Object.create(null);
    const rows=this.assets.db.prepare('SELECT clip,data FROM video_look WHERE scope=? ORDER BY person').all(JSON.stringify(scope.parse(s)));
    if(!rows.length)return result;
    scene??=this.host.scene(s);
    const keys=cutKeys(scene);
    for(const r of rows){
      const key=keys.get(String(r.clip));
      if(!key)continue;
      const look=JSON.parse(String(r.data)) as ShotLook;
      const looks=result[key]??=[];
      const prior=looks.findIndex(l=>l.id===look.id);
      if(prior<0)looks.push(look);
      else if(r.clip===storageKey(scene,key))looks[prior]=look;
    }
    return result;
  }
  drafts(s:MediaScope,scene=this.host.scene(s)){
    const result:Record<string,VideoDraft>=Object.create(null),keys=cutKeys(scene);
    for(const row of this.assets.db.prepare('SELECT clip,data FROM video_draft WHERE scope=?').all(JSON.stringify(scope.parse(s)))){
      const key=keys.get(String(row.clip));
      if(!key||result[key]&&row.clip!==storageKey(scene,key))continue;
      const draft=JSON.parse(String(row.data));
      result[key]={...draft,clip:key};
    }
    return result;
  }
  effectivePrompt(s:MediaScope,clip:string){
    const scene=this.host.scene(s),key=activeKey(scene,clip);
    if(!key)return;
    const d=this.drafts(s,scene)[key];
    return d?.prompt.trim()&&(d.manualPrompt??d.prompt!==scene.clips.get(key)!.prompt)?d.prompt:undefined;
  }
  private saveDraft(scopeKey:string,scene:Scene,key:string,draft:VideoDraft){
    const id=storageKey(scene,key);
    this.assets.db.prepare('INSERT OR REPLACE INTO video_draft VALUES(?,?,?)')
      .run(scopeKey,id,JSON.stringify({...draft,clip:id}));
    if(key!==id)this.assets.db.prepare('DELETE FROM video_draft WHERE scope=? AND clip=?').run(scopeKey,key);
  }
  /** Migrate only affected execution windows. Keep the original render files
   * and take history. Split edits share the output file with independent trims. */
  syncShots(input:MediaScope,before:Scene,after:Scene,change?:FrameChange|FrameChange[],consumedPromptCutId?:string){
    const s=scope.parse(input),key=JSON.stringify(s),db=this.assets.db;
    const updatedAutomaticFrames:string[]=[],preservedManualFrames:string[]=[],stalePromptShots=new Set<string>();
    const changes=change?Array.isArray(change)?change:[change]:[];
    for(const item of changes){
      ensure(activeKey(after,item.clip),'找不到指定镜头');
      if(item.assetId)ensure(this.checkedReference(s,after,item.assetId).mime.startsWith('image/'),'请选择图片');
    }
    const assets=this.available(s,after),cast=this.cast(s,after),drafts=this.drafts(s,before);
    const prior=sceneCuts(before,assets,cast),next=sceneCuts(after,assets,cast);
    const shots=(scene:Scene,c:Cut)=>scene.projection?.shots
      .filter(shot=>shot.cuts.some(v=>v.cutId===c.cutId)).map(shot=>shot.shotId)??[];
    const parents=(c:Cut)=>{
      const same=prior.find(p=>c.cutId?p.cutId===c.cutId:p.key===c.key);
      if(same)return [same];
      const ids=shots(after,c),spans=clipBeatSpans(after.act.content.beats,c.clip);
      const options=prior.filter(p=>intersectSpans(spans,clipBeatSpans(before.act.content.beats,p.clip)).length);
      const related=options.filter(p=>shots(before,p).some(id=>ids.includes(id)));
      return (related.length?related:options).sort((a,b)=>a.clip.startMs-b.clip.startMs);
    };
    const previousTakes=this.list(key,before),looks=this.looks(s,before),stills=this.stills(s,before);
    const active=new Set(next.map(c=>c.cutId??c.key)),inheritedKeys=new Set<string>();
    const oldKeys=cutKeys(before);
    const clear=(table:'video_draft'|'video_look'|'video_still',id:string)=>
      db.prepare('DELETE FROM '+table+' WHERE scope=? AND clip=?').run(key,id);
    db.exec('BEGIN IMMEDIATE');
    try{
      for(const c of next){
        const id=c.cutId??c.key,source=parents(c),old=source[0];
        const same=old&&(old.cutId??old.key)===id;
        const migrated=!same||old?.key!==c.key;
        const changesHere=changes.filter(v=>v.clip===c.key||v.clip===id);
        const ancestor=source.find(p=>drafts[p.key]),priorDraft=ancestor&&drafts[ancestor.key];
        const edited=source.flatMap(p=>{
          const draft=drafts[p.key];
          return draft&&(draft.manualPrompt??draft.prompt!==p.clip.prompt)?[draft.prompt]:[];
        });
        const d:VideoDraft=priorDraft?{...priorDraft}:{engine:'h3',ratio:'16:9',resolution:'720p',audio:false,
          strict:false,preset:'close',prompt:c.clip.prompt,refs:c.refs.filter(r=>r.role!=='last'),manualRefs:false};
        if(migrated||ancestor?.clip.prompt!==c.clip.prompt||id===consumedPromptCutId){
          d.prompt=id===consumedPromptCutId?c.clip.prompt:edited[0]??c.clip.prompt;
          if(source.length>1){
            const alternatives=new Set([...edited,...source.flatMap(p=>drafts[p.key]?.alternatePrompts??[])]);
            alternatives.delete(d.prompt);
            if(alternatives.size)d.alternatePrompts=[...alternatives];
          }
          d.manualPrompt=d.prompt!==c.clip.prompt;
          d.promptChanged=d.manualPrompt;
          if(d.promptChanged)for(const shot of shots(after,c))stalePromptShots.add(shot);
        }
        const state=frameStateFor(d,ancestor??c);
        state.cutId=id;
        if(source.length>1){
          const tail=source.at(-1)!,last=drafts[tail.key];
          state.last=last?frameStateFor(last,tail).last:{mode:'auto'};
          if(last&&(last.preset==='pair'||last.preset==='rebound'))d.preset=last.preset;
        }
        let still=source.map(p=>stills[p.key]).find(Boolean);
        for(const {role,assetId} of changesHere){
          if(role==='still')still=assetId;
          else if(!assetId)state[role]={mode:'auto'};
          else{
            state[role]={mode:'pinned',assetId};
            if(role==='last'&&d.engine==='h3'&&d.preset!=='rebound')d.preset='pair';
          }
        }
        const resolved=resolveVideoRefs({...d,frameState:state},c);
        const previousRefs=priorDraft?.refs??old?.refs.filter(r=>r.role!=='last')??[];
        if(!migrated&&!changesHere.length&&id!==consumedPromptCutId&&old?.clip.prompt===c.clip.prompt&&
          JSON.stringify(previousRefs)===JSON.stringify(resolved.refs))continue;
        for(const p of source)inheritedKeys.add(p.key);
        for(const role of ['first','last'] as const){
          const slot=resolved.frameState![role];
          const last=previousRefs.find(r=>r.role===role);
          if(slot.mode==='auto'){
            if(last?.id!==slot.assetId&&(role==='first'||d.preset==='pair'||d.preset==='rebound'))
              updatedAutomaticFrames.push(id+':'+role);
          }else if(!changesHere.some(v=>v.role===role))preservedManualFrames.push(id+':'+role);
        }
        if(priorDraft||changesHere.some(v=>v.role!=='still'))this.saveDraft(key,after,c.key,resolved);
        if(still)
          db.prepare('INSERT OR REPLACE INTO video_still VALUES(?,?,?)').run(key,id,still);
        else if(changesHere.some(v=>v.role==='still'))
          for(const [alias,active] of cutKeys(after))if(active===c.key)clear('video_still',alias);
        const people=new Set<string>();
        for(const p of source)for(const look of looks[p.key]??[]){
          if(people.has(look.id))continue;
          people.add(look.id);
          db.prepare('INSERT OR REPLACE INTO video_look VALUES(?,?,?,?)').run(key,id,look.id,JSON.stringify(look));
        }
        if(!migrated)continue;
        if(same){
          for(const t of previousTakes.filter(t=>t.clip===old!.key))this.save({...t,clip:c.key},after);
        }else{
          const versions=previousTakes.filter(t=>t.clip===id);
          let selected=versions.some(t=>t.selected);
          for(const p of source){
            // A split may retain the original material key on the first child.
            // Store old takes under the parent cut before attaching the child.
            if(p.cutId)for(const t of previousTakes.filter(t=>t.clip===p.key))this.save(t,before);
            const take=previousTakes.find(t=>t.clip===p.key&&t.selected&&t.output);
            if(!take||versions.some(t=>t.output===take.output))continue;
            const inherited={...take,id:randomUUID(),clip:c.key,selected:!selected,locked:!selected&&take.locked};
            if(c.clip.durationMs<p.clip.durationMs){
              const offset=Math.max(0,c.clip.startMs-p.clip.startMs);
              const window=playbackWindow(take,take.duration,p.clip.durationMs);
              const start=Math.round(window.start+offset*window.rate);
              const end=Math.min(window.end,Math.round(start+c.clip.durationMs*window.rate));
              if(end>start){inherited.inMs=start;inherited.outMs=end;}
            }
            this.save(inherited,after);versions.push(inherited);selected=true;
          }
        }
      }
      // Clean legacy keys at the same commit as their replacements. A delayed
      // desktop autosave cannot resurrect retired material IDs.
      for(const [id,oldKey] of oldKeys){
        const stable=storageKey(before,oldKey);
        if(active.has(id)||!inheritedKeys.has(oldKey))continue;
        clear('video_draft',id);
        if(id!==stable){clear('video_still',id);clear('video_look',id);}
      }
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return {updatedAutomaticFrames,preservedManualFrames,stalePromptShots:[...stalePromptShots]};
  }
  ffmpegReady(){try{return !!this.host.bin();}catch{return false;}}
  private save(t:Take,scene:Scene){
    this.assets.db.prepare('INSERT INTO takes VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(t.id,t.scope,JSON.stringify({...t,clip:storageKey(scene,t.clip)}));
  }
  private list(scope:string,scene:Scene){
    const keys=cutKeys(scene);
    return this.assets.db.prepare('SELECT data FROM takes WHERE scope=? ORDER BY rowid').all(scope).map(r=>{
      const t=JSON.parse(String(r.data)) as Take;
      return {...t,clip:keys.get(t.clip)??t.clip};
    });
  }
  deleteSession(id:string){
    this.film.deleteSession(id);
    this.production.deleteSession(id);
    this.receipts.deleteSession(id);
    for(const row of this.assets.db.prepare("SELECT id FROM takes WHERE json_extract(scope,'$.sessionId')=?").all(id))this.active.get(String(row.id))?.abort();
    this.assets.db.prepare("DELETE FROM takes WHERE json_extract(scope,'$.sessionId')=?").run(id);
    this.assets.db.prepare("DELETE FROM video_draft WHERE json_extract(scope,'$.sessionId')=?").run(id);
    this.assets.db.prepare("DELETE FROM video_still WHERE json_extract(scope,'$.sessionId')=?").run(id);
    this.assets.db.prepare("DELETE FROM video_look WHERE json_extract(scope,'$.sessionId')=?").run(id);
    this.assets.deleteSession(id);
  }
  private cast(s:MediaScope,scene:Scene){
    const cast=this.host.cast?.(s)??[];
    for(const beat of scene.act.content.beats){
      const name=beat.speaker.trim();
      if(name&&name.length<=100&&!cast.some(c=>c.name===name))cast.push({id:'script:'+name,name,appearance:'',outfit:'',historical:true});
    }
    return cast;
  }
  private stills(s:MediaScope,scene:Scene){
    const result:Record<string,string>=Object.create(null),keys=cutKeys(scene);
    for(const row of this.assets.db.prepare('SELECT clip,asset FROM video_still WHERE scope=?').all(JSON.stringify(scope.parse(s)))){
      const key=keys.get(String(row.clip));
      if(key&&(!result[key]||row.clip===storageKey(scene,key)))result[key]=String(row.asset);
    }
    return result;
  }
  private available(s:MediaScope,scene:Scene){
    return this.assets.list(s.sessionId,s.partition).filter(a=>{
      if(!a.artId)return true;
      if(!inArtScope(a,s)||a.messageId!==s.messageId||a.identity&&a.identity!==scene.identity||
        a.revision!==undefined&&a.revision!==s.revision||a.sourceDigest&&a.sourceDigest!==s.sourceDigest||
        !a.mime.startsWith('image/')||!a.size)return false;
      try{this.assets.path(a);return true;}catch{return false;}
    });
  }
  checkedReference(s:MediaScope,scene:Scene,id:string){
    const a=this.assets.get(id);
    ensure(!a.sessionId||inArtScope(a,s),'请选择本会话或公共资产中的素材');
    if(a.artId)ensure(inArtScope(a,s)&&a.messageId===s.messageId&&(!a.identity||a.identity===scene.identity)&&
      (!a.sourceDigest||a.sourceDigest===s.sourceDigest)&&(a.revision===undefined||a.revision===s.revision),
      '配图不属于当前剧本修订，请重新选用');
    this.assets.path(a);
    return a;
  }
  // Only a committed still is visible on stage and in the mux. Prompt
  // references (including uploads) are not a substitute for that choice.
  private visualPlan(s:MediaScope,scene:Scene,takes:Take[],records:ArtRecord[],available:Asset[]){
    const beats=scene.act.content.beats;
    const duration=Math.max(...beats.map(b=>b.startMs+b.durationMs));
    const visuals:(Visual & {assetId:string;pinned?:boolean})[]=[],stills=this.stills(s,scene);
    const assets=new Map(available.map(a=>[a.id,a]));
    const clips=[...scene.clips.entries()].sort((a,b)=>a[1].startMs-b[1].startMs);
    // FFmpeg picks the first covering visual. Keep selected videos ahead
    // of explicit stills, and both ahead of the automatic backdrop.
    for(const [id,clip] of clips){
      const t=takes.find(t=>t.clip===id&&t.selected);
      if(!t?.output)continue;
      const movie=assets.get(t.output);
      ensure(movie&&movie.mime.startsWith('video/')&&(!movie.messageId||movie.messageId===s.messageId)&&
        (!movie.revision||movie.revision===s.revision)&&(!movie.identity||movie.identity===scene.identity),'选用视频已失效，请重新选用');
      const file=this.assets.path(movie);
      visuals.push({assetId:t.output,file,fit:t.fit,inMs:t.inMs,outMs:t.outMs,start:clip.startMs,duration:clip.durationMs});
    }
    const pinned=clips.filter(([id])=>stills[id]);
    const art=new Map(available.filter(a=>a.artId&&a.messageId===s.messageId).map(a=>[a.artId,a]));
    const backdrop=records.filter(r=>(!scene.projection||r.kind==='body')&&art.has(r.id)&&
      !r.candidate&&!r.frameRole&&(!r.clipKey||scene.clips.has(r.clipKey)));
    const projected=scene.projection?.shots.flatMap(shot=>shot.art)
      .filter(a=>a.use==='art'||a.use==='still').sort((a,b)=>
        Number(b.use==='still')-Number(a.use==='still')||Number(b.preferred)-Number(a.preferred))??[];
    // Hydrating legacy files can yield to a batch adoption. Never combine
    // a stale slot choice with newly projected assets.
    for(const r of backdrop){
      const version=art.get(r.id)!.bindingVersion;
      ensure(version===undefined||version===(r.bindingVersion??0),'配图已变化，请刷新后再检查画面');
    }
    const context={beats,clips:scene.clips,sourceDigest:s.sourceDigest};
    const edges=[...new Set([0,duration,...projected.flatMap(a=>a.ranges.flatMap(r=>[r.startMs,r.endMs])),...beats.flatMap(b=>[b.startMs,b.startMs+b.durationMs]),
      ...clips.flatMap(([,c])=>[c.startMs,c.startMs+c.durationMs]),...backdrop.flatMap(r=>r.sequence?[r.sequence.startMs,r.sequence.endMs]:[r.atMs??0])])]
      .filter(t=>t>=0&&t<=duration).sort((a,b)=>a-b);
    const movies=visuals.slice();
    for(let i=0;i<edges.length-1;i++){
      const start=edges[i]!;
      if(movies.some(v=>v.start<=start&&start<v.start+v.duration))continue;
      const selected=pinned.find(([,c])=>covers(c,start));
      let asset:Asset|undefined;
      if(selected){
        asset=assets.get(stills[selected[0]]!);
        ensure(asset&&asset.mime.startsWith('image/'),'本镜指定的成片静帧已失效，请重新选用或撤下');
      }else{
        const item=projected.find(a=>a.ranges.some(range=>covers(range,start)));
        if(item)asset=item.assetId?assets.get(item.assetId):art.get(item.recordId);
        if(!asset){
          const frame=matchStill(backdrop,s.messageId,s.revision,[],start,context);
          asset=frame&&art.get(frame.id);
        }
      }
      if(!asset)continue;
      const last=visuals.at(-1);
      if(last?.still&&last.pinned===!!selected&&last.assetId===asset.id&&last.start+last.duration===start)last.duration=edges[i+1]!-last.start;
      else visuals.push({file:this.assets.path(asset),assetId:asset.id,start,duration:edges[i+1]!-start,still:true,pinned:!!selected});
    }
    return visuals;
  }
  private rewriting=new Set<string>();
  async command(body:unknown,abort?:AbortSignal){return this.execute(body,abort,false);}
  private async execute(body:unknown,abort:AbortSignal|undefined,automatic:boolean){
    const parsed=request.parse(body),{scope:s,action,id,options,audio}=parsed;
    const scene=this.host.scene(s),key=JSON.stringify(s);
    ensure(!audio?.mixId||action==='export','声音演绎混音仅限本地合片');
    if(action==='pauseProduction')return this.production.stop(s);
    if(action==='draft'&&parsed.draft){
      const {clip,frameState}=parsed.draft,current=activeKey(scene,clip);
      if(!current||frameState&&frameState.cutId!==clip&&frameState.cutId!==storageKey(scene,current))
        return {saved:false,stale:true};
    }
    if(!automatic&&action!=='state'&&action!=='cancel')ensure(!this.production.busy(s),'整幕正在制作，请先暂停再修改');
    if(action==='productionPlan'||action==='produce'){
      ensure(parsed.production);
      await this.host.hydrate?.(s,scene);
      if(action==='productionPlan'){
        return this.production.plan(s,parsed.production);
      }
      ensure(parsed.signature);
      return this.production.start(s,parsed.production,parsed.signature);
    }
    if(action==='setStill'){
      const change=parsed.still,clip=change&&activeKey(scene,change.clip);
      ensure(change&&clip,'分镜已变更，请刷新');
      const {assetId,previousId}=change;
      const current=this.stills(s,scene)[clip]??null;
      ensure(previousId===undefined||current===previousId,'成片静帧已变化，请刷新后核对');
      if(assetId){
        const image=this.checkedReference(s,scene,assetId);
        ensure(image.mime.startsWith('image/'),'请选择本会话或公共资产中的图片');
      }
      const result=change.preferred&&assetId?await this.host.promoteStill?.(s,clip,assetId):undefined;
      const id=storageKey(scene,clip);
      if(!result&&assetId!==current)this.host.bindFrames?.(s,[{clip:id,role:'still',assetId:assetId??undefined}]);
      if(assetId)this.assets.db.prepare('INSERT OR REPLACE INTO video_still VALUES(?,?,?)').run(key,id,assetId);
      for(const [alias,active] of cutKeys(scene))if(active===clip&&(!assetId||alias!==id))
        this.assets.db.prepare('DELETE FROM video_still WHERE scope=? AND clip=?').run(key,alias);
      return {stills:this.stills(s,scene),change:result};
    }
    if(action==='continuity'){
      const input=parsed.continuity;
      ensure(input);
      const {id:person,value}=input;
      const clips=input.clips.map(c=>activeKey(scene,c)??c);
      const source=this.cast(s,scene).find(c=>c.id===person);
      ensure(!value||source,'人物已变更，请刷新');
      const looks=this.looks(s,scene),takes=this.list(key,scene);
      const snapshot:ShotLook|undefined=value&&source?{id:person,name:source.name,...value}:undefined;
      if(snapshot){
        ensure(snapshot.appearance||snapshot.outfit||snapshot.portrait||snapshot.wardrobe,'请提供外观、服饰或参考图');
        ensure(!/[<>\r\n]|\[shot\s*\d|overall_soundscape:|non_diegetic_music:|base64,/iu.test(snapshot.appearance+snapshot.outfit),'外观和服饰请使用单行公开描述');
        for(const [ref,category] of [[snapshot.portrait,'character'],[snapshot.wardrobe,'outfit']] as const)if(ref){
          const asset=this.assets.get(ref);
          ensure(asset.category===category&&asset.mime.startsWith('image/')&&(!asset.sessionId||asset.sessionId===s.sessionId&&asset.partition===s.partition),'参考类别或所属会话不匹配');
        }
      }
      for(const clip of clips){
        ensure(scene.clips.has(clip),'分镜已变化');
        ensure(!takes.some(t=>t.clip===clip&&(t.status==='running'||t.status==='queued')),'包含正在制作的片段，请完成后再修改');
        ensure(!value||(looks[clip]??[]).filter(l=>l.id!==person).length<8,'单镜最多锁定 8 人');
      }
      const db=this.assets.db;
      db.exec('BEGIN IMMEDIATE');
      try{
        for(const [alias,clip] of cutKeys(scene))if(clips.includes(clip)){
          if(snapshot&&alias===storageKey(scene,clip))
            db.prepare('INSERT OR REPLACE INTO video_look VALUES(?,?,?,?)').run(key,alias,person,JSON.stringify(snapshot));
          else db.prepare('DELETE FROM video_look WHERE scope=? AND clip=? AND person=?').run(key,alias,person);
        }
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
      return {looks:this.looks(s,scene)};
    }
    if(action==='rewrite'){
      const input=parsed.rewrite;
      ensure(input&&this.host.rewriteClient,'辅助模型暂不可用');
      input.clip=activeKey(scene,input.clip)??input.clip;
      const clip=scene.clips.get(input.clip);
      ensure(clip,'分镜已变更，请刷新');
      const requestKey=JSON.stringify([key,input.clip]);
      ensure(!this.rewriting.has(requestKey),'本镜已有改写请求，请稍候');
      const timeout=AbortSignal.timeout(300000);
      const signal=abort?AbortSignal.any([abort,timeout]):timeout;
      const check=()=>{
        ensure(!signal.aborted,'改写已取消或超时');
        const now=this.host.scene(s);
        ensure(scene.identity===now.identity&&JSON.stringify(now.clips.get(input.clip))===JSON.stringify(clip),'分镜已变更，请刷新');
        ensure(!this.list(key,scene).some(t=>t.clip===input.clip&&t.locked),'请先解锁本镜');
      };
      this.rewriting.add(requestKey);
      try{
        check();
        const client=this.host.rewriteClient(s,check);
        const result=await rewriteShot(client,signal,clip,input);
        check();return result;
      }catch(e){
        if(e instanceof MediaError)throw e;
        throw new MediaError('单镜改写失败，请检查极速副驾驶配置与服务状态');
      }finally{this.rewriting.delete(requestKey);}
    }
    if(action==='draft'){
      const d=parsed.draft;
      ensure(d);
      const clip=activeKey(scene,d.clip)!;
      const cut=sceneCuts(scene,this.available(s,scene),this.cast(s,scene)).find(c=>c.key===clip)!;
      // Older clients patch refs directly, echoing their last projected slots.
      // A native frameState edit has precedence over the compatibility array.
      const previous=this.drafts(s,scene)[clip];
      let frameState:VideoDraft['frameState']=d.frameState;
      if(!automatic&&d.manualRefs){
        const last=frameState?.last??previous?.frameState?.last;
        if(!frameState&&d.refs.length){
          const base=previous?.frameState??{cutId:cut.cutId??clip,first:{mode:'auto'},last:{mode:'auto'},references:[]};
          frameState=editFrameRefs(base,d.refs);
        }else if(frameState&&(previous?.frameState?JSON.stringify(frameState)===JSON.stringify(previous.frameState):
          frameState.first.mode==='auto'&&frameState.last.mode==='auto'))
          frameState=editFrameRefs(frameState,d.refs);
        // H3 close/turn omit the tail from visible refs, even for a pinned
        // image. Only an explicit slot edit can change a hidden binding.
        if(last&&d.engine==='h3'&&d.preset!=='pair'&&d.preset!=='rebound'&&!d.refs.some(r=>r.role==='last')){
          frameState??=frameStateFor(d,cut);
          frameState.last=last;
        }
      }
      let draft=resolveVideoRefs({...d,frameState,alternatePrompts:previous?.alternatePrompts,manualPrompt:d.prompt!==cut.clip.prompt,
        promptChanged:previous?.prompt===d.prompt&&previous.promptChanged},cut);
      for(const ref of [...d.refs,...draft.refs,...draft.frameState?.references??[]])this.checkedReference(s,scene,ref.id);
      for(const slot of [draft.frameState?.first,draft.frameState?.last])if(slot?.assetId)
        ensure(this.checkedReference(s,scene,slot.assetId).mime.startsWith('image/'),'首尾帧必须为图片');
      const changes:FrameChange[]=[];
      if(!automatic&&this.host.bindFrames){
        const before=previous&&frameStateFor(previous,cut),next=frameStateFor(draft,cut);
        for(const role of ['first','last'] as const){
          const prev=before?.[role],slot=next[role];
          if((prev?.mode??'auto')===slot.mode&&(slot.mode!=='pinned'||prev?.assetId===slot.assetId))continue;
          changes.push({clip:next.cutId,role,assetId:slot.mode==='pinned'?slot.assetId:undefined});
        }
        if(changes.length){
          const updated=this.host.bindFrames(s,changes);
          // Returning to auto must resolve against the new projection, not
          // the very pin that was just removed from the map.
          const current=sceneCuts(updated,this.available(s,updated),this.cast(s,updated)).find(c=>c.key===clip);
          if(current)draft=resolveVideoRefs(draft,current);
        }
      }
      this.saveDraft(key,scene,clip,draft);
      return {saved:true,frameState:draft.frameState,framesChanged:!!changes.length};
    }
    if(action==='state'){
      const records=parsed.tasksOnly?[]:await this.host.hydrate?.(s,scene)??[];
      const takes=this.list(key,scene);
      for(const task of takes)if(!task.output&&['running','queued'].includes(task.status)&&!this.active.has(task.id)){
        if(task.remote&&scene.clips.has(task.clip))void this.start(task,s);
        else {
          task.status='failed';task.error=task.engine==='h3'?'本地任务已中断':'未取得远端编号，请先核对云端任务和账单，勿直接重发';
          this.assets.db.prepare(`UPDATE takes SET data=? WHERE id=?
            AND json_extract(data,'$.status') IN ('queued','running')
            AND json_extract(data,'$.output') IS NULL`).run(JSON.stringify(task),task.id);
        }
      }
      const available=parsed.tasksOnly?undefined:this.available(s,scene);
      const drafts=available?this.drafts(s,scene):undefined;
      if(available&&drafts)for(const c of sceneCuts(scene,available,this.cast(s,scene))){
        const prior=drafts[c.key];
        if(prior)drafts[c.key]=resolveVideoRefs(prior,c);
      }
      const current=this.list(key,scene);
      const receipts=available?this.receipts.history(s,scene,available,()=>this.visualPlan(s,scene,current,records,available)):undefined;
      return {production:this.production.status(s),projection:parsed.tasksOnly?undefined:scene.projection,receipts,stills:this.stills(s,scene),looks:this.looks(s,scene),cast:parsed.tasksOnly?undefined:this.cast(s,scene),takes:current.map(t=>({...t,progress:this.progress.get(t.id)})),drafts,assets:available};
    }
    const takes=this.list(key,scene),t=takes.find(t=>t.id===id);
    if(action==='cancel'){ensure(t&&this.active.has(t.id));this.active.get(t.id)!.abort();return {};}
    if(action==='frameAt'){
      ensure(id&&parsed.atMs!==undefined);
      const source=this.assets.get(id);
      ensure(source.category==='video'&&(!source.sessionId||source.sessionId===s.sessionId&&source.partition===s.partition),'视频不属于当前会话');
      const file=this.assets.path(source),dir=mkdtempSync(join(this.assets.root,'frame-'));
      try{
        const frame=join(dir,'frame.png');
        const time=parsed.atMs/1000;
        await ffmpeg(this.host.bin(),['-nostdin','-protocol_whitelist','file','-ss',String(time),'-f',source.mime==='video/webm'?'matroska':'mov','-i',file,'-frames:v','1','-an',frame]);
        this.host.scene(s);
        const asset=await this.assets.put('截帧-'+source.id.slice(0,8)+'-'+parsed.atMs+'ms.png','keyframe',createReadStream(frame),
          {sessionId:s.sessionId,partition:s.partition,messageId:s.messageId,act:scene.round,revision:s.revision,identity:scene.identity,takeId:source.takeId});
        return {asset};
      }finally{rmSync(dir,{recursive:true,force:true});}
    }
    if(action==='endFrame'){
      ensure(t?.output&&t.selected&&scene.clips.has(t.clip),'请先选用上一镜视频');
      const file=this.assets.path(this.assets.get(t.output));
      const clip=scene.clips.get(t.clip)!;
      const w=playbackWindow(t,await videoDuration(this.host.bin(),file),clip.durationMs);
      const end=Math.min(w.end,w.start+clip.durationMs*w.rate);
      const dir=mkdtempSync(join(this.assets.root,'mux-'));
      try{
        const frame=join(dir,'last.png');
        await ffmpeg(this.host.bin(),['-nostdin','-protocol_whitelist','file','-f','mov','-i',file,'-t',String(end/1000),'-an','-update','1',frame]);
        this.host.scene(s);
        const current=this.list(key,scene).find(v=>v.id===t.id);
        ensure(current?.selected&&JSON.stringify(t)===JSON.stringify(current),'上一镜已改变，请重试');
        const asset=await this.assets.put('末帧-'+t.id.slice(0,8)+'.png','keyframe',createReadStream(frame),
          {sessionId:s.sessionId,partition:s.partition,messageId:s.messageId,act:scene.round,revision:s.revision,identity:scene.identity,takeId:t.id});
        return {asset};
      }finally{rmSync(dir,{recursive:true,force:true});}
    }
    if(action==='upscale'){
      ensure(t?.output&&t.engine==='h3'&&t.quality==='standard'&&scene.clips.has(t.clip),'请选择本地双采标准版本');
      ensure(this.active.size<12&&!takes.some(v=>v.clip===t.clip&&(v.locked||['running','queued'].includes(v.status))),'本镜锁定或任务尚未完成');
      this.assets.get(t.output);
      const next:Take={...t,id:randomUUID(),quality:'refine',upscaleSource:t.output,selected:false,output:undefined,status:'queued',created:Date.now(),finished:undefined};
      this.save(next,scene);void this.start(next,s);return {id:next.id};
    }
    if(action==='resume'){
      ensure(t?.remote&&t.engine!=='h3'&&t.status==='failed'&&!t.output&&!this.active.has(t.id)&&scene.clips.has(t.clip));
      delete t.error;void this.start(t,s);return {id:t.id};
    }
    if(action==='lock'||action==='trim'){
      ensure(t?.output&&t.status==='ready'&&scene.clips.has(t.clip));
      if(action==='lock'){
        ensure(t.selected&&parsed.locked!==undefined);t.locked=parsed.locked;
      }else{
        const timing=parsed.timing;
        ensure(timing&&!t.locked,'请先解锁版本');
        const length=await videoDuration(this.host.bin(),this.assets.path(this.assets.get(t.output)));
        ensure((timing.outMs??length)-timing.inMs>=80 && (timing.outMs??length)<=length+1,'请核对视频入点、出点和源片时长');
        this.host.scene(s);
        const latest=this.list(key,scene).find(row=>row.id===id);
        ensure(latest&&!latest.locked);
        this.save({...latest,...timing,outMs:timing.outMs},scene);return {};
      }
      this.save(t,scene);return {};
    }
    if(action==='select'){
      ensure(t?.output&&t.status==='ready'&&scene.clips.has(t.clip));this.assets.get(t.output);
      ensure(!takes.some(row=>row.clip===t.clip&&row.locked&&row.id!==t.id),'请先解锁当前版本');
      this.assets.db.exec('BEGIN IMMEDIATE');
      try{
        for(const row of takes)if(row.clip===t.clip){row.selected=row.id===id;this.save(row,scene);}
        this.assets.db.exec('COMMIT');
      }catch(e){this.assets.db.exec('ROLLBACK');throw e;}
      return {};
    }
    if(action==='export'||action==='coverage')return this.withVisualJob(s,()=>
      this.exportAct(s,scene,takes,audio??{breaths:[]},action==='coverage',parsed.format,automatic,parsed.signature,parsed.allowGaps));
    ensure(options);
    options.clip=activeKey(scene,options.clip)??options.clip;
    const clip=scene.clips.get(options.clip);
    ensure(clip,'请先选用当前版本的分镜脚本');
    const existing=takes.find(row=>row.clip===options.clip&&['running','queued'].includes(row.status));
    if(existing)return {id:existing.id,reused:true};
    ensure(this.active.size<12,'请等待前面的任务完成');
    ensure(!takes.some(row=>row.clip===options.clip&&row.locked),'请先解锁已选版本');
    const looks=this.looks(s,scene)[options.clip]??[];
    const {frameState,manualRefs,...render}=options;
    if(frameState&&options.engine==='h3'){
      const cut=sceneCuts(scene,this.available(s,scene),this.cast(s,scene)).find(c=>c.key===options.clip)!;
      // Do not submit a cached auto pick after a concurrent adoption.
      options.refs=resolveVideoRefs({...options,audio:false,strict:false},cut).refs;
    }
    if(looks.length){
      ensure(options.engine==='h3','本镜使用本地外观锁，切换云端前请先解除');
      options.refs=continuityRefs(options.refs,looks,options.refs.map(r=>this.assets.get(r.id)));
      ensure(continuityPrompt(options.prompt,looks).length<=16000,'外观锁定后提示词过长，请精简');
    }
    const references=options.refs.map(r=>this.checkedReference(s,scene,r.id));
    ensure(!references.some(a=>a.voiceMix),'整幕混音仅限本地导出，不能用作视频模型参考');
    const problem=referenceProblem(options,references,!!audio?.jobId);
    ensure(!problem,problem);
    const task:Take={...render,refs:options.refs,looks,jobId:audio?.jobId,seed:options.engine==='h3'?options.seed??randomInt(2**31):undefined,scope:key,id:randomUUID(),duration:clip.targetDurationMs,status:'queued',created:Date.now()};
    ensure(task.duration>0&&task.duration<=15000,'请拆分为不超过 15 秒的镜头');
    for(const r of task.refs)ensure(r.role==='reference'||this.assets.get(r.id).mime.startsWith('image/'));
    for(const role of ['first','last'])ensure(task.refs.filter(r=>r.role===role).length<=1);
    if(options.engine!=='h3'&&audio?.jobId)ensure(task.refs.length<8,'请为对齐人声留出一个槽位');
    this.save(task,scene);
    const pending=this.start(task,s,audio);
    if(automatic)await pending;
    return {id:task.id};
  }
  private start(t:Take,s:MediaScope,plan?:AudioPlan){
    return this.withVisualJob(s,()=>this.runTake(t,s,plan));
  }
  private async runTake(t:Take,s:MediaScope,plan?:AudioPlan){
    const c=new AbortController(),signal=c.signal;
    this.active.set(t.id,c);
    let dir:string|undefined;
    const scene=this.host.scene(s);
    const persist=()=>{if(this.assets.db.prepare('SELECT 1 FROM takes WHERE id=?').get(t.id))this.save(t,scene);};
    try{
      dir=mkdtempSync(join(this.assets.root,'job-'));
      t.status='running';persist();
      const clip=scene.clips.get(t.clip)!;
      const meta={sessionId:s.sessionId,partition:s.partition,messageId:s.messageId,act:scene.round,revision:s.revision,identity:scene.identity,
        beatIds:clip.beatIds,atMs:clip.startMs,takeId:t.id};
      let data:AsyncIterable<Uint8Array>;
      if(t.engine==='h3'){
        this.progress.set(t.id,{stage:'等待 GPU',at:Date.now()});
        data=await this.host.local({...t,prompt:continuityPrompt(t.prompt,t.looks??[])},dir,signal,event=>{if(!signal.aborted&&this.active.get(t.id)===c)this.progress.set(t.id,event);});
        this.progress.set(t.id,{stage:'保存视频',at:Date.now()});
      }
      else{
        ensure(this.key.available(),'请在视觉资产库设置火山引擎 API Key');
        if(plan?.jobId){
          const sounds=windowAudio(await soundtrack(this.host,s,scene.act,{jobId:plan.jobId,breaths:[]},dir),clip.startMs,Math.min(clip.durationMs,t.duration));
          ensure(sounds.length>0,'本镜没有可对齐的人声，请调整剪辑位置或取消对齐后生成');
          const file=join(dir,'aligned.wav');
          await ffmpeg(this.host.bin(),muxArgs(t.duration,[],sounds,file,true),signal);
          const a=await this.assets.put('对齐人声.wav','audio',createReadStream(file),meta);
          t.refs.push({id:a.id,role:'reference'});persist();
        }
        const refs=[];let size=0;
        if(!t.remote)for(const ref of t.refs){
          const a=this.assets.get(ref.id);
          ensure(!a.voiceMix,'整幕混音不能用作云端参考');
          size+=a.size;ensure(size<=48*1024**2,'云端参考合计超过 48 MiB');
          let file=this.assets.path(a);
          if(a.category==='audio'){
            const out=join(dir,'reference'+refs.length+'.wav');
            await ffmpeg(this.host.bin(),['-protocol_whitelist','file','-f',a.mime==='audio/wav'?'wav':'mp3','-i',file,'-t','15','-ac','1','-ar','24000','-c:a','pcm_s16le',out],signal);
            file=out;
          }
          const bytes=readFileSync(file);
          refs.push({role:ref.role,name:a.name,mime:a.category==='audio'?'audio/wav':a.mime,bytes,durationMs:a.category==='audio'?wavDuration(bytes):undefined});
        }
        this.host.scene(s);
        data=await this.cloud.run(t,refs,persist,signal) as unknown as AsyncIterable<Uint8Array>;
      }
      signal.throwIfAborted();this.host.scene(s);
      const a=await this.assets.put('Take-'+t.id.slice(0,8)+'.mp4','video',data,meta);
      signal.throwIfAborted();this.host.scene(s);t.output=a.id;t.status='ready';
      t.selected=!this.list(t.scope,scene).some(row=>row.clip===t.clip&&row.selected);
      delete t.error;
    }catch(e){
      t.status=signal.aborted?'cancelled':'failed';
      t.error=e instanceof MediaError?e.message:signal.aborted?'已取消':t.engine!=='h3'&&!t.remote?
        '未取得云端编号，请先核对火山方舟任务与账单，避免重复计费':'任务失败，请检查网络、模型及素材设置';
    }finally{
      t.finished=Date.now();this.progress.delete(t.id);this.active.delete(t.id);persist();if(dir)rmSync(dir,{recursive:true,force:true});
    }
  }
  private async exportAct(s:MediaScope,scene:Scene,takes:Take[],plan:AudioPlan,preview=false,format:OutputFormat={ratio:'16:9',height:720,fps:30},
    automatic=false,signature?:string,allowGaps=false){
    const dir=mkdtempSync(join(this.assets.root,'mux-'));
    try{
      const duration=Math.max(...scene.act.content.beats.map(b=>b.startMs+b.durationMs));
      const renderPlan=async(current:Scene,selected:Take[])=>{
        const records=await this.host.hydrate?.(s,current)??[];
        return this.visualPlan(s,current,selected,records,this.available(s,current));
      };
      const visuals=await renderPlan(scene,takes);
      const key=visualKey(scene,visuals);
      const points=[...new Set([0,duration,...visuals.flatMap(v=>[v.start,v.start+v.duration])])].filter(t=>t>=0&&t<=duration).sort((a,b)=>a-b);
      const blackouts:{startMs:number;endMs:number}[]=[],unselected=[...scene.clips.keys()].filter(k=>takes.some(t=>t.clip===k&&t.output)&&!takes.some(t=>t.clip===k&&t.selected));
      let video=0,still=0,black=0;
      for(let i=1;i<points.length;i++){
        const start=points[i-1]!,span=points[i]!-start,v=visuals.find(v=>v.start<=start&&start<v.start+v.duration);
        if(!v){black+=span;if(preview)blackouts.push({startMs:start,endMs:points[i]!});}else if(v.still)still+=span;else video+=span;
      }
      if(preview)return {duration,video,still,black,gaps:blackouts.map(g=>g.startMs),gapRanges:gapTargets(scene,blackouts),unselected,signature:key};
      ensure(!signature||key===signature,'选片、剪辑或静帧已改变，请重新检查画面');
      ensure(!black||allowGaps,'本幕仍有黑场，请在导出检查中明确允许后再导出');
      for(const v of visuals)if(!v.still)v.sourceDuration=await videoDuration(this.host.bin(),v.file);
      ensure(visuals.length,'请先生成本幕静帧或选用视频');
      const sounds=await soundtrack(this.host,s,scene.act,plan,dir,this.assets);
      const out=join(dir,'act.mp4');
      await ffmpeg(this.host.bin(),muxArgs(duration,visuals,sounds,out,false,format));
      const latest=this.host.scene(s);
      ensure(latest.identity===scene.identity,'原消息已变化，请重新检查本幕');
      const recheck=await renderPlan(latest,this.list(JSON.stringify(s),latest));
      ensure(visualKey(latest,recheck)===key,'合片时选片、剪辑或静帧已变化，请重新检查后再导出');
      if(plan.mixId)voiceMixPath(this.assets,s,latest.identity,plan.mixId);
      const asset=await this.assets.put('第'+scene.round+'幕-'+Date.now()+'.mp4','video',createReadStream(out),
        {sessionId:s.sessionId,partition:s.partition,messageId:s.messageId,act:scene.round,revision:s.revision,identity:scene.identity});
      const receipt=this.receipts.add(s,scene,visuals,takes,asset,{automatic,format,audio:plan,duration,black});
      return {asset,receipt};
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
}

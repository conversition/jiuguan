import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {maxArtReferences} from '../../packages/core/public/art-reference.ts';
import {clipBeatSpans,intersectSpans,subtractSpans,type BeatSpan,type ShotArtRefs,type ShotArtBinding} from '../../packages/core/public/shot-groups.ts';
import {legacyArtSpans,type ShotProjection,type ShotChangeResult} from '../../packages/core/public/shot-projection.ts';
export type {ShotChangeResult} from '../../packages/core/public/shot-projection.ts';
import {h3ShotVisual,type ScreenplayAct} from '../../packages/core/public/screenplay.ts';
import type {MediaScope} from '../../packages/core/public/video.ts';
import type {ArtHistory} from './art-history.ts';
import type {ScreenplaySource,ScreenplayStore} from './screenplay.ts';
import {patchShotGroup,readShotData} from './screenplay-groups.ts';
import {adoptH3,adoptVideoPrompt,materialPromptClip} from './screenplay-materials.ts';
import {projectedClips,windowClip} from './screenplay-projection.ts';
import type {FrameChange,VideoRunner} from './video-runner.ts';

export type ShotContext={
  store:ScreenplayStore;src:ScreenplaySource;act:ScreenplayAct;history:ArtHistory;identity:string;round:number;
  video?:VideoRunner;
};
export function shotScope({src,act}:Pick<ShotContext,'src'|'act'>):MediaScope{
  return {sessionId:src.sessionId,partition:src.partition,messageId:act.messageId,revision:act.revision,sourceDigest:act.sourceDigest};
}
function keyFor({src,identity,act}:ShotContext){
  return {sessionId:src.sessionId,partition:src.partition,identity,act};
}
export function readShotScene(ctx:ShotContext){
  const {store,src,act,history,identity,round}=ctx;
  const records=identity?history.shotRecords(keyFor(ctx)):[];
  const {projection,materials}=readShotData(store,src,act,records);
  const clips=projectedClips(act,projection,materials);
  return {act,identity,round,clips,projection,map:projection.map,records,materials};
}
type View=ReturnType<typeof readShotScene>;
const distinct=<T>(values:T[])=>[...new Set(values)];
const different=(a:unknown,b:unknown)=>JSON.stringify(a)!==JSON.stringify(b);
function invalid():never{throw Error('screenplay-input-invalid');}
function missing():never{throw Error('screenplay-target-missing');}

function frameSpans(view:View,binding:ShotArtBinding){
  return binding.spans??binding.targets.flatMap(t=>t.spans??
    view.projection.shots.find(s=>s.groupId===t.groupId&&s.shotId===t.shotId)?.spans??[]);
}

/** One pinned image per role and execution window. Legacy group assignments
 * may span several cuts, so preserve the portions outside the edited cut. */
function frameBindings(ctx:ShotContext,view:View,changes:FrameChange[]){
  let rows=view.map.artBindings;
  for(const {clip,role,assetId,spans,preferred=false} of changes){
    const cut=view.map.cuts.find(c=>c.cutId===clip);
    if(!cut)missing();
    const targets=(parts:BeatSpan[])=>view.projection.shots.flatMap(shot=>{
      if(!shot.groupId)return [];
      const shared=intersectSpans(parts,shot.spans);
      return shared.length?[{groupId:shot.groupId,shotId:shot.shotId,spans:shared}]:[];
    });
    rows=rows.flatMap(row=>{
      if(row.use!==role)return [row];
      const parts=frameSpans(view,row);
      if(!intersectSpans(parts,cut.spans).length)return [row];
      const rest=subtractSpans(parts,cut.spans);
      return rest.length?[{...row,spans:rest,targets:targets(rest)}]:[];
    });
    if(!assetId)continue;
    const asset=ctx.video!.assets.get(assetId);
    const parts=spans??cut.spans;
    const recordId=ctx.history.frameRecord(keyFor(ctx),asset,{spans:parts,round:ctx.round});
    rows.unshift({bindingId:randomUUID(),source:{recordId},targets:targets(parts),
      spans:parts,use:role,preferred,version:view.map.mapRevision+1});
  }
  return rows;
}

/** Video saves already own the draft/still write. Mirror only the shot map
 * here, without re-entering syncShots or overwriting the pending draft. */
export function bindVideoFrames(ctx:ShotContext,changes:FrameChange[]){
  const view=readShotScene(ctx);
  const artBindings=frameBindings(ctx,view,changes);
  if(!different(artBindings,view.map.artBindings))return view;
  const map={...view.map,artBindings,mapRevision:view.map.mapRevision+1};
  ctx.store.shotWorkspace(ctx.src,ctx.act.revision,tx=>tx.saveMap(map));
  return readShotScene(ctx);
}

function recordAsset(ctx:ShotContext,view:View,recordId:string){
  return view.records.find(r=>r.id===recordId)?.linkedAssetId??
    ctx.video?.assets.list(ctx.src.sessionId,ctx.src.partition).find(a=>a.artId===recordId)?.id;
}

/** Groups can already contain frame assignments before the first H3 exists.
 * Apply those pins when their execution window becomes available. */
function activeFrames(ctx:ShotContext,before:View,after:View,changes:FrameChange[]){
  const active=new Set([...after.clips.values()].map(c=>c.cutId));
  const result=changes.filter(c=>active.has(c.clip));
  if(different(before.map.cuts,after.map.cuts)){
    const previous=[...before.clips.values()].flatMap(c=>c.spans??[]);
    for(const clip of after.clips.values()){
      if(intersectSpans(clip.spans!,previous).length)continue;
      for(const binding of after.map.artBindings){
        const role=binding.use;
        if(role==='art'||result.some(c=>c.clip===clip.cutId&&c.role===role)||
          !intersectSpans(frameSpans(after,binding),clip.spans!).length)continue;
        const assetId=recordAsset(ctx,after,binding.source.recordId);
        if(assetId)result.push({clip:clip.cutId!,role,assetId});
      }
    }
  }
  return result;
}

function report(ctx:ShotContext,before:View,after:View,changes:FrameChange[]=[],consumedPromptCutId?:string):ShotChangeResult{
  const {shots,coverage}=after.projection;
  const previous=new Map(before.projection.shots.map(s=>[s.shotId,s]));
  const current=new Map(shots.map(s=>[s.shotId,s]));
  const ids=new Set(changes.map(c=>c.clip));
  const changed=(s:ShotProjection)=>s.cuts.some(c=>ids.has(c.cutId))||different(previous.get(s.shotId),current.get(s.shotId));
  const touched=[...shots.filter(changed),...before.projection.shots.filter(s=>!current.has(s.shotId))];
  const sources=(s?:ShotProjection)=>s?.cuts.map(c=>[c.source,c.sourceRanges]);
  const sourceChanged=touched.filter(s=>different(sources(s),sources(previous.get(s.shotId))));
  const result=touched.length?ctx.video?.syncShots(shotScope(ctx),before,after,
    activeFrames(ctx,before,after,changes),consumedPromptCutId):undefined;
  return {mapRevision:after.map.mapRevision,projection:{shots,coverage},
    changedGroupIds:distinct(touched.flatMap(s=>s.groupId?[s.groupId]:[])),
    changedShotIds:touched.map(s=>s.shotId),
    changedCutIds:distinct(touched.flatMap(s=>[...s.cuts,...previous.get(s.shotId)?.cuts??[]].map(c=>c.cutId))),
    updatedAutomaticFrames:result?.updatedAutomaticFrames??[],preservedManualFrames:result?.preservedManualFrames??[],
    stalePromptShots:distinct([...(result?.stalePromptShots??[]),...touched.filter(s=>!sourceChanged.includes(s)&&
      different(previous.get(s.shotId)?.scriptRefs,s.scriptRefs)).map(s=>s.shotId)]),
    staleImageShots:sourceChanged.filter(s=>s.coverage.art.gaps.length).map(s=>s.shotId)};
}

/** One synchronous boundary for the legacy and current routes. Keep the exact
 * coverage of board receipts even when their original source just retired. */
export function withShotSync<T>(ctx:ShotContext,work:(before:View)=>T,options:{
  refs?:Map<string,ShotArtRefs>;rebound?:Set<string>;frames?:FrameChange[];consumed?:{materialId?:string};
  artTargets?:Map<string,{groupId:string;shotId:string;spans:BeatSpan[]}[]>;
}={}){
  const before=readShotScene(ctx);
  const value=work(before);
  const {store,src,act}=ctx;
  let after=readShotScene(ctx);
  const map=structuredClone(after.map);
  if(options.frames?.length)map.artBindings=frameBindings(ctx,after,options.frames);
  const existing=new Set(map.artBindings.filter(b=>b.use==='art').map(b=>b.source.recordId));
  if(different(before.map.cuts,map.cuts))for(const row of before.map.artBindings){
    if(row.legacy&&!existing.has(row.source.recordId))map.artBindings.push(row);
  }
  if(options.rebound?.size){
    const prior=new Map(before.records.map(r=>[r.id,r.bindingVersion]));
    const updated=new Set(after.records.filter(r=>prior.get(r.id)!==r.bindingVersion).map(r=>r.id));
    map.artBindings=map.artBindings.filter(b=>b.use!=='art'||!updated.has(b.source.recordId)||
      b.legacy&&after.records.some(r=>r.id===b.source.recordId&&!r.candidate&&r.bindingVersion===b.version));
    for(const [recordId,targets] of options.artTargets??[]){
      // An explicit shot beats any older explicit choice at this time, even
      // when a different group uses the same beat. Keep the other targets.
      const record=after.records.find(r=>r.id===recordId);
      if(!record)continue;
      map.artBindings=map.artBindings.filter(b=>b.use!=='art'||b.source.recordId!==recordId);
      map.artBindings.unshift({bindingId:'shot_'+recordId,source:{recordId},targets,use:'art',
        preferred:!!record.preferred,version:record.bindingVersion??0,spans:record.spans});
    }
  }
  if(options.refs?.size)map.artRefs={...map.artRefs,...Object.fromEntries(options.refs)};
  if(different(map,after.map)||options.rebound?.size||options.frames?.length){
    map.mapRevision=Math.max(before.map.mapRevision+1,map.mapRevision);
    store.shotWorkspace(src,act.revision,tx=>tx.saveMap(map));
    after=readShotScene(ctx);
  }
  const consumed=options.consumed?.materialId;
  const cutId=consumed&&after.map.cuts.find(c=>c.source?.materialId===consumed)?.cutId;
  return {value,change:report(ctx,before,after,options.frames,cutId)};
}

export function bindLegacyArt(ctx:ShotContext,input:unknown){
  const rebound=new Set<string>();
  const {value,change}=withShotSync(ctx,before=>{
    const body=input as {recordId?:string;reassign?:boolean;beatIds?:string[]}|null;
    const record=before.records.find(r=>r.id===body?.recordId);
    const keep=record&&!body?.reassign&&record.beatIds?.length===body?.beatIds?.length&&
      record.beatIds?.every(id=>body?.beatIds?.includes(id));
    const prior=keep?before.map.artBindings.find(b=>b.use==='art'&&b.source.recordId===record.id):undefined;
    const parts=prior?.spans??(keep&&record.clipKey?legacyArtSpans(ctx.act,
      {...record,candidate:false,frameRole:undefined,origin:'board'},before.map.cuts,before.materials):undefined);
    const result=ctx.history.bind(keyFor(ctx),input,parts?.length?parts:undefined);
    rebound.add(result.binding.recordId);
    return result;
  },{rebound});
  return {...value,...change};
}

const id=z.string().min(1);
const spans=z.array(z.object({beatId:id,fromMs:z.number().int().nonnegative(),toMs:z.number().int().positive()})
  .refine(p=>p.toMs>p.fromMs)).min(1);
const selector=z.object({groupId:id.optional(),shotId:id.optional(),cutId:id.optional(),spans:spans.optional()});
const policy=z.object({mode:z.enum(['follow-preferred','pinned','none']),recordIds:z.array(id).max(maxArtReferences).optional()});
const command=selector.extend({
  revision:z.number().int().optional(),sourceDigest:id.optional(),
  action:z.enum(['h3','art','bind','frame','still','prompt','artRefs','followFrames']).optional(),
  slots:z.array(z.object({cutId:id,role:z.enum(['first','last'])})).min(1).optional(),
  updateArt:z.boolean().optional(),shot:z.number().int().positive().optional(),instruction:z.string().optional(),
  targets:z.array(selector).optional(),materialId:id.optional(),clipIndex:z.number().int().nonnegative().optional(),
  clip:id.optional(),clipKey:id.optional(),prompt:z.string().max(12000).optional(),
  recordId:id.optional(),assetId:id.optional(),preferred:z.boolean().optional(),
  role:z.enum(['first','last','still']).optional(),use:z.enum(['art','first','last','still']).optional(),
  artRefs:policy.optional(),
});
type Command=z.infer<typeof command>;

function resolveTargets(view:View,request:Command){
  const clipKey=request.clip??request.clipKey;
  const id=clipKey?view.clips.get(clipKey)?.cutId??clipKey:request.cutId;
  const inputs=request.targets??[{...request,cutId:id}];
  return inputs.flatMap(input=>{
    const {shotId,groupId,cutId,spans}=input;
    const cut=cutId?view.map.cuts.find(c=>c.cutId===cutId):undefined;
    if(cutId&&!cut)missing();
    const selected=view.projection.shots.flatMap(shot=>{
      if(groupId&&shot.groupId!==groupId||shotId&&shot.shotId!==shotId)return [];
      let parts=cut?intersectSpans(shot.spans,cut.spans):shot.spans;
      if(spans)parts=intersectSpans(parts,spans);
      return parts.length?[{shot,parts}]:[];
    });
    if(!selected.length||spans&&subtractSpans(spans,selected.flatMap(s=>s.parts)).length)missing();
    return selected;
  });
}
export function changeShots(ctx:ShotContext,endpoint:'adopt'|'sync',input:unknown){
  const parsed=command.safeParse(input);
  if(!parsed.success)invalid();
  const req=parsed.data;
  if(req.revision!==undefined&&req.revision!==ctx.act.revision||req.sourceDigest&&req.sourceDigest!==ctx.act.sourceDigest)
    throw Error('screenplay-stale');
  const action=req.action??(req.materialId?'h3':req.artRefs?'artRefs':req.assetId?'frame':req.recordId?'art':'prompt');
  const role=req.role??(req.use!=='art'?req.use:undefined)??(action==='still'?'still':undefined);
  if(endpoint==='adopt'?!['art','bind','h3'].includes(action):action==='h3')invalid();
  const consumed:{materialId?:string}={};
  const artTargets=new Map<string,{groupId:string;shotId:string;spans:BeatSpan[]}[]>();
  const refs=new Map<string,ShotArtRefs>(),rebound=new Set<string>(),frames:FrameChange[]=[];
  const {value,change}=withShotSync(ctx,before=>{
    if(action==='followFrames'){
      if(!req.slots||!ctx.video)invalid();
      for(const slot of req.slots){
        if(![...before.clips.values()].some(c=>c.cutId===slot.cutId))missing();
        frames.push({clip:slot.cutId,role:slot.role});
      }
      return {};
    }
    if(req.targets?.length===0){
      if(!req.recordId||action!=='bind')invalid();
      const record=before.records.find(r=>r.id===req.recordId);
      if(!record)missing();
      if(role){
        const parts=before.map.artBindings.filter(b=>b.use===role&&b.source.recordId===record.id)
          .flatMap(b=>frameSpans(before,b));
        for(const cut of before.map.cuts)if(intersectSpans(cut.spans,parts).length)
          frames.push({clip:cut.cutId,role});
        return {};
      }
      const spans=before.map.artBindings.find(b=>b.use==='art'&&b.source.recordId===record.id)?.spans??
        ctx.act.content.beats.filter(b=>record.beatIds?.includes(b.id)).map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs}));
      const result=ctx.history.bindShot(keyFor(ctx),{recordId:record.id,spans,detach:true});
      rebound.add(record.id);
      return result;
    }
    const targets=resolveTargets(before,req);
    const explicit=req.groupId||req.shotId||req.targets||req.cutId||req.clipKey||req.clip||req.spans;
    let parts:BeatSpan[]=targets.flatMap(t=>t.parts);
    const {store,src,act,history,video}=ctx;
    if(action==='h3'){
      if(!req.materialId)invalid();
      if(req.clipIndex!==undefined){
        const clip=before.materials.find(m=>m.id===req.materialId)?.clips[req.clipIndex];
        if(!clip)missing();
        parts=intersectSpans(parts,clipBeatSpans(act.content.beats,clip));
      }
      if(!parts.length)missing();
      adoptH3(store,src,act,req.materialId,explicit||req.clipIndex!==undefined?{spans:parts}:{});
      return {materialId:req.materialId};
    }
    if(!explicit&&!(action==='prompt'&&req.materialId))invalid();
    if(action==='artRefs'){
      if(!req.artRefs)invalid();
      if(req.artRefs.mode==='pinned'){
        if(!req.artRefs.recordIds?.length)invalid();
        const available=new Set(before.records.filter(r=>!r.candidate).map(r=>r.id));
        if(req.artRefs.recordIds.some(id=>!available.has(id)))missing();
      }
      for(const {shot} of targets)refs.set(shot.shotId,req.artRefs);
      return {};
    }
    const clips=[...before.clips].filter(([,clip])=>intersectSpans(clip.spans!,parts).length);
    if(action==='prompt'){
      const source=req.materialId?materialPromptClip(before.materials,req.materialId,req.clipIndex??0):undefined;
      const entry=clips.length===1?clips[0]:undefined;
      if(!source&&!entry)invalid();
      const prompt=req.prompt??(!source&&entry?video?.drafts(shotScope(ctx),before)[entry[0]]?.prompt:undefined);
      if(!prompt)invalid();
      let materialId:string;
      if(source){
        // An archive entry need not have any active video cut. The final list
        // supplies its exact window, even when this source is used twice.
        const original=clipBeatSpans(act.content.beats,source);
        const cut=req.cutId&&before.map.cuts.find(c=>c.cutId===req.cutId);
        const selection=cut&&!req.shotId&&!req.groupId&&!req.spans?cut.spans:parts;
        const spans=explicit?intersectSpans(original,selection):original;
        if(!spans.length)missing();
        materialId=adoptVideoPrompt(store,src,act,source,prompt,{spans,instruction:req.instruction});
        const part=req.shot&&source.shots?.[req.shot-1];
        parts=part?intersectSpans(spans,clipBeatSpans(act.content.beats,part)):spans;
      }else{
        const clip=entry![1];
        const window=windowClip(act,clip,parts,clip.cutId!);
        if(!window)missing();
        materialId=adoptVideoPrompt(store,src,act,window,prompt);
      }
      consumed.materialId=materialId;
      const updatedArtShots:string[]=[];
      if(req.updateArt){
        const videoPrompt=source&&req.shot?h3ShotVisual(prompt,req.shot):prompt;
        for(const group of before.projection.groups){
          const shots=targets.flatMap(({shot})=>shot.groupId===group.groupId&&intersectSpans(shot.spans,parts).length&&!shot.art.some(a=>a.use==='art')
            ?[{shotId:shot.shotId,delta:{videoPrompt}}]:[]);
          if(!shots.length)continue;
          patchShotGroup(store,src,act,group.groupId,{action:'compile',groupId:group.groupId,shots},before.records);
          updatedArtShots.push(...shots.map(s=>s.shotId));
        }
      }
      return {materialId,updatedArtShots};
    }
    if(action==='frame'&&!role)invalid();
    const linked=req.recordId?before.records.find(r=>r.id===req.recordId)?.linkedAssetId:undefined;
    const assetId=req.assetId??(role&&req.recordId?recordAsset(ctx,before,req.recordId):undefined);
    // Group PATCH "use" preferences are role-local. The editor sends
    // "role" plus "preferred" when it also wants to change illustration use.
    const roleOnly=action==='bind'&&req.use===role;
    if(role){
      if(!assetId||!video)missing();
      for(const cut of before.map.cuts){
        const spans=intersectSpans(cut.spans,parts);
        if(spans.length&&(action==='bind'||clips.some(([,c])=>c.cutId===cut.cutId)))
          frames.push({clip:cut.cutId,role,assetId,spans,preferred:roleOnly&&req.preferred});
      }
      if(!frames.length)missing();
    }
    const asset=assetId&&video?.checkedReference(shotScope(ctx),before,assetId);
    if(asset){
      if(!asset.mime.startsWith('image/')||req.recordId&&asset.artId!==req.recordId&&asset.id!==linked)invalid();
    }
    // Frames have their own map entries. Only an explicit illustration edit
    // should also move the artwork or change its preferred status.
    if(role&&(roleOnly||action!=='art'&&action!=='still'&&req.preferred===undefined&&req.use!=='art'))return {assetId};
    const choice={spans:parts,preferred:req.preferred??true};
    const result=asset?history.promoteAsset(keyFor(ctx),asset,{...choice,round:ctx.round}):
      req.recordId?history.bindShot(keyFor(ctx),{...choice,recordId:req.recordId}):invalid();
    rebound.add(result.binding.recordId);
    if(targets.every(t=>t.shot.groupId))artTargets.set(result.binding.recordId,
      targets.map(({shot,parts})=>({groupId:shot.groupId!,shotId:shot.shotId,spans:parts})));
    return {assetId,...result};
  },{refs,rebound,frames,consumed,artTargets});
  return {...value,...change};
}

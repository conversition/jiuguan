import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {mergePromptFields as mergeFields,type PromptFragment} from '../../packages/core/public/prompt-envelope.ts';
import {envelopeSchema as envelope,deltaSchema as delta,fragmentSchema,compileSchema} from './art-envelope.ts';
import {compileArtShot,assembleArtShot,changedShotFields} from './art-shot-compiler.ts';
import type {ArtRecord} from '../../packages/core/public/art.ts';
import type {ScreenplayAct, ScriptBeat, ScriptMaterial} from '../../packages/core/public/screenplay.ts';
import {
  absoluteSpans, clipBeatSpans, intersectSpans, layoutShots, preferredH3Clips, splitShotSpans, subtractSpans,
  type ActShotMap, type BeatSpan, type ShotArtBinding, type ShotGroup, type StoryShot,
} from '../../packages/core/public/shot-groups.ts';
import {legacyArtSpans, resolveShotProjection} from '../../packages/core/public/shot-projection.ts';
import type {ScreenplaySource, ScreenplayStore} from './screenplay.ts';
import {resolveActiveCuts, storedMaterials} from './screenplay-materials.ts';
import {projectActiveMaterials} from './screenplay-projection.ts';

const id=z.string().min(1);
const integer=z.number().int().nonnegative().safe();
const mode=z.enum(['single','move','cuts']);
const span=z.object({beatId:id,fromMs:integer,toMs:integer}).refine(s=>s.toMs>s.fromMs);
const spans=z.array(span).min(1);
const shot=z.object({shotId:id,order:integer,spans,delta,fragments:z.array(fragmentSchema).optional(),derivedFrom:z.array(id).optional()});
const group=z.object({groupId:id,title:z.string(),order:integer,revision:integer,mode,envelope,shots:z.array(shot),
  deferredFields:z.record(id,z.array(z.string())).optional()});
const target=z.object({groupId:id,shotId:id,spans:spans.optional()});
const binding=z.object({bindingId:id,source:z.object({recordId:id}),targets:z.array(target),spans:spans.optional(),
  use:z.enum(['art','first','last','still']),preferred:z.boolean(),version:integer,legacy:z.boolean().optional()});
const shotMap=z.object({version:z.literal(1),mapRevision:integer,artBindings:z.array(binding),
  artRefs:z.record(id,z.object({mode:z.enum(['follow-preferred','pinned','none']),recordIds:z.array(id).optional()})).optional(),
  cuts:z.array(z.object({cutId:id,spans,source:z.object({materialId:id,clipIndex:integer}).optional(),
    derivedFrom:z.array(id).optional()})),migrations:z.object({legacyCutKeys:z.record(id,id)}).optional()});

export function parseShotGroup(value:unknown):ShotGroup {return group.parse(value);}
export function parseActShotMap(value:unknown):ActShotMap {return shotMap.parse(value);}

const beatIds=z.array(id).min(1);
const count=integer.min(1);
const shotInput=shot.partial().required({spans:true});
const fields=z.object({title:z.string().optional(),mode:mode.optional(),envelope:envelope.optional(),
  inheritPrevious:z.boolean().optional(),shotCount:count.optional(),shots:z.array(shotInput).optional()});
const create=fields.extend({beatIds});
const compile=compileSchema.extend({action:z.literal('compile')});
const edit=z.discriminatedUnion('action',[
  compile,
  fields.extend({action:z.literal('update'),beatIds:beatIds.optional(),order:integer.optional()}),
  z.object({action:z.literal('add-beats'),beatIds}),
  z.object({action:z.literal('remove-beats'),beatIds}),
  z.object({action:z.literal('split'),atShotId:id.optional(),beatId:id.optional(),title:z.string().optional()}),
  z.object({action:z.literal('merge'),groupId:id.optional()}),
  z.object({action:z.literal('inherit')}),
  z.object({action:z.literal('delete')}),
  z.object({action:z.literal('add-shot'),shot:shotInput}),
  z.object({action:z.literal('update-shot'),shotId:id,spans:spans.optional(),order:integer.optional(),delta:delta.optional()}),
  z.object({action:z.literal('delete-shot'),shotId:id}),
  z.object({action:z.literal('split-shot'),shotId:id,count:count.min(2)}),
  z.object({action:z.literal('bind-art'),recordId:id,targets:z.array(target),use:binding.shape.use.default('art'),
    preferred:z.boolean().default(false)}),
]);
type Edit=z.infer<typeof edit>;
type Create=z.infer<typeof create>;
type DraftShot=Partial<StoryShot> & Pick<StoryShot,'spans'>;

function invalid():never {throw Error('screenplay-input-invalid');}
function missing():never {throw Error('screenplay-target-missing');}
function select(beats:ScriptBeat[],ids:string[]){
  const wanted=new Set(ids),selected=beats.filter(b=>wanted.has(b.id));
  if(selected.length!==wanted.size)missing();
  return selected;
}
const full=(b:ScriptBeat):BeatSpan=>({beatId:b.id,fromMs:0,toMs:b.durationMs});
const start=(beats:ScriptBeat[],spans:BeatSpan[])=>absoluteSpans(beats,spans)[0]?.startMs??Infinity;
function makeShot(input:DraftShot):StoryShot {
  return {...input,shotId:input.shotId??randomUUID(),order:input.order??0,delta:input.delta??{}};
}
function initialLayout(selected:ScriptBeat[],style:ShotGroup['mode'],materials:ScriptMaterial[],count?:number) {
  if(style==='single'&&(!count||count===1))return layoutShots(selected,1);
  const imported:BeatSpan[][]=[];
  for(const clip of preferredH3Clips(materials).values()){
    // Continuous clips can carry several editorial shots inside one execution cut.
    for(const part of clip.shots?.length?clip.shots:[clip]){
      const timed=clipBeatSpans(selected,part);
      if(timed.length)imported.push(timed);
    }
  }
  if(!imported.length)return layoutShots(selected,count);
  const adopted=imported.flat();
  const remaining=layoutShots(selected).map(part=>subtractSpans(part,adopted)).filter(part=>part.length);
  if(count!==undefined&&count!==imported.length+remaining.length)return layoutShots(selected,count);
  return [...imported,...remaining].sort((a,b)=>start(selected,a)-start(selected,b));
}

// Match by interval first. When a shot splits, one descendant keeps the ID,
// and all other descendants remember which delta they inherited.
function relayout(parts:BeatSpan[][],old:StoryShot[]=[]):StoryShot[] {
  const used=new Set<string>();
  return parts.map(spans=>{
    const parents=old.filter(s=>intersectSpans(s.spans,spans).length);
    const prior=parents.find(s=>!used.has(s.shotId));
    if(prior)used.add(prior.shotId);
    const derivedFrom=parents.filter(s=>s!==prior).map(s=>s.shotId);
    return makeShot({spans,shotId:prior?.shotId,delta:(prior??parents[0])?.delta,fragments:(prior??parents[0])?.fragments,
      ...(derivedFrom.length?{derivedFrom}:prior?.derivedFrom?{derivedFrom:prior.derivedFrom}:{})});
  });
}
function removeBeats(group:ShotGroup,ids:string[]){
  const removed=new Set(ids);
  group.shots=group.shots.map(s=>({...s,spans:s.spans.filter(p=>!removed.has(p.beatId))})).filter(s=>s.spans.length);
}
function splitGroup(groups:ShotGroup[],i:number,cmd:Extract<Edit,{action:'split'}>,beats:ScriptBeat[]){
  const current=groups[i]!;
  let left:StoryShot[],right:StoryShot[];
  if(cmd.atShotId){
    const index=current.shots.findIndex(s=>s.shotId===cmd.atShotId);
    if(index<=0)invalid();
    left=current.shots.slice(0,index);
    right=current.shots.slice(index);
  }else{
    const index=beats.findIndex(b=>b.id===cmd.beatId);
    if(index<0)missing();
    const earlier=new Set(beats.slice(0,index).map(b=>b.id));
    left=[];right=[];
    for(const s of current.shots){
      const a=s.spans.filter(p=>earlier.has(p.beatId)),b=s.spans.filter(p=>!earlier.has(p.beatId));
      if(a.length)left.push({...s,spans:a});
      if(b.length)right.push(a.length?makeShot({spans:b,delta:s.delta,fragments:s.fragments,derivedFrom:[s.shotId]}):s);
    }
    if(!left.length||!right.length)invalid();
  }
  current.shots=left;
  groups.splice(i+1,0,{...current,title:cmd.title??current.title,groupId:randomUUID(),revision:0,shots:right});
}

function editGroup(groups:ShotGroup[],index:number,cmd:Edit,beats:ScriptBeat[],materials:ScriptMaterial[]){
  const g=groups[index]!,previous=groups[index-1];
  const ids=()=>[...new Set(g.shots.flatMap(s=>s.spans.map(p=>p.beatId)))];
  switch(cmd.action){
    case 'compile':{
      if(cmd.mode)g.mode=cmd.mode;
      if(cmd.envelope)g.envelope=cmd.replaceEnvelope?cmd.envelope:mergeFields(g.envelope,cmd.envelope);
      if(!cmd.shotId&&(cmd.delta||cmd.fragments))invalid();
      const patches=[...cmd.shots??[],...cmd.shotId?[{...cmd,shotId:cmd.shotId}]:[]];
      for(const change of patches){
        const item=g.shots.find(s=>s.shotId===change.shotId);
        if(!item)missing();
        if(change.delta)item.delta=change.replaceDelta?change.delta:mergeFields(item.delta,change.delta);
        if(change.fragments){
          // Partial sentence edits never replace the rest of a shot.
          const merged=new Map(item.fragments?.map(f=>[f.id,f]));
          for(const f of change.fragments)merged.set(f.id,f);
          item.fragments=[...merged.values()];
        }
      }
      break;
    }
    case 'update':{
      if(cmd.title!==undefined)g.title=cmd.title;
      if(cmd.inheritPrevious&&previous)g.envelope=previous.envelope;
      if(cmd.envelope)g.envelope=mergeFields(g.envelope,cmd.envelope);
      const changeMode=cmd.mode!==undefined&&cmd.mode!==g.mode&&(cmd.mode==='single'||g.mode==='single');
      if(cmd.mode)g.mode=cmd.mode;
      if(cmd.shots){
        g.shots=cmd.shots.map(s=>{
          const old=g.shots.find(item=>item.shotId===s.shotId);
          return makeShot({...old,...s,delta:mergeFields(old?.delta??{},s.delta??{})});
        });
      }else if(cmd.beatIds||cmd.shotCount!==undefined||changeMode){
        const selected=select(beats,cmd.beatIds??ids());
        g.shots=relayout(initialLayout(selected,g.mode,materials,cmd.shotCount),g.shots);
      }
      if(cmd.order!==undefined)groups.splice(cmd.order,0,...groups.splice(index,1));
      break;
    }
    case 'add-beats':{
      const existing=new Set(ids());
      const added=select(beats,cmd.beatIds).filter(b=>!existing.has(b.id));
      if(!added.length)break;
      if(g.mode==='single'&&g.shots.length)g.shots[0]!.spans.push(...added.map(full));
      else g.shots.push(...relayout(initialLayout(added,g.mode,materials)));
      g.shots.sort((a,b)=>start(beats,a.spans)-start(beats,b.spans));
      break;
    }
    case 'remove-beats':removeBeats(g,cmd.beatIds);break;
    case 'inherit':if(previous)g.envelope=previous.envelope;break;
    case 'delete':groups.splice(index,1);break;
    case 'split':splitGroup(groups,index,cmd,beats);break;
    case 'merge':{
      const other=cmd.groupId?groups.findIndex(o=>o.groupId===cmd.groupId):index+1;
      if(!groups[other]||Math.abs(index-other)!==1)invalid();
      const neighbor=groups[other]!;
      g.shots=other>index?[...g.shots,...neighbor.shots]:[...neighbor.shots,...g.shots];
      groups.splice(other,1);
      break;
    }
    case 'add-shot':g.shots.splice(cmd.shot.order??g.shots.length,0,makeShot(cmd.shot));break;
    case 'update-shot':case 'delete-shot':case 'split-shot':{
      const at=g.shots.findIndex(s=>s.shotId===cmd.shotId);
      const item=g.shots[at];
      if(!item)missing();
      if(cmd.action==='delete-shot')g.shots.splice(at,1);
      else if(cmd.action==='update-shot'){
        if(cmd.spans)item.spans=cmd.spans;
        if(cmd.delta)item.delta=mergeFields(item.delta,cmd.delta);
        if(cmd.order!==undefined)g.shots.splice(cmd.order,0,...g.shots.splice(at,1));
      }else{
        const parts=splitShotSpans(beats,item.spans,cmd.count);
        g.shots.splice(at,1,...relayout(parts,[item]));
      }
      break;
    }
  }
}

function targetsFor(groups:ShotGroup[],parts:BeatSpan[]):ShotArtBinding['targets'] {
  return groups.flatMap(g=>g.shots.flatMap(s=>{
    const shared=intersectSpans(s.spans,parts);
    return shared.length?[{groupId:g.groupId,shotId:s.shotId,spans:shared}]:[];
  }));
}

function targetResolver(before:ShotGroup[],groups:ShotGroup[]) {
  const originals=new Map(before.flatMap(g=>g.shots.map(s=>[s.shotId,s] as const)));
  const destinations=new Map<string,{groupId:string;shot:StoryShot;combined:boolean}[]>();
  for(const g of groups)for(const shot of g.shots){
    const old=originals.get(shot.shotId);
    // Use ancestry only during a structural change. Re-reading a split must
    // never propagate a later manual assignment to the sibling shots.
    const changed=!old||JSON.stringify(old.spans)!==JSON.stringify(shot.spans);
    const parents=changed?shot.derivedFrom??[]:[];
    for(const id of [shot.shotId,...parents]){
      if(!destinations.has(id))destinations.set(id,[]);
      destinations.get(id)!.push({groupId:g.groupId,shot,combined:!!old&&!!parents.length});
    }
  }
  return (binding:ShotArtBinding):ShotArtBinding=>{
    const targets=binding.targets.flatMap(t=>{
      const old=originals.get(t.shotId),next=destinations.get(t.shotId)??[];
      if(!old)return [];
      return next.flatMap(({groupId,shot,combined})=>{
        if(next.length===1&&shot.shotId===t.shotId&&!combined)return [{...t,groupId}];
        const shared=intersectSpans(shot.spans,t.spans??old.spans);
        return shared.length?[{groupId,shotId:shot.shotId,spans:shared}]:[];
      });
    });
    return {...binding,targets};
  };
}

/** Mirror only effective records from the caller's scoped feed. A legacy picture
 * can retain paragraph-level coverage without inventing a particular subshot. */
function projectBindings(act:ScreenplayAct,materials:ScriptMaterial[],records:ArtRecord[],map:ActShotMap,
  before:ShotGroup[],groups:ShotGroup[],cmd?:Edit):ShotArtBinding[] {
  const retarget=targetResolver(before,groups);
  const rows=map.artBindings.filter(b=>!b.legacy).map(retarget);
  if(cmd?.action==='bind-art'){
    const record=records.find(r=>r.id===cmd.recordId);
    if(!record||record.kind!=='script'||record.messageId!==act.messageId||record.revision!==act.revision||
      record.sourceDigest&&record.sourceDigest!==act.sourceDigest||record.status!=='succeeded'||!record.hasImage)missing();
    for(const t of cmd.targets){
      const shot=groups.find(g=>g.groupId===t.groupId)?.shots.find(s=>s.shotId===t.shotId);
      if(!shot)missing();
      if(t.spans&&subtractSpans(t.spans,shot.spans).length)invalid();
    }
    const at=rows.findIndex(b=>b.source.recordId===record.id&&b.use===cmd.use);
    const old=rows[at];
    if(old)rows.splice(at,1);
    // Most recent manual choice wins within its intervals, regardless of the
    // age of the image. Earlier choices still cover the rest of the timeline.
    rows.unshift({bindingId:old?.bindingId??randomUUID(),source:{recordId:record.id},
      targets:cmd.targets,use:cmd.use,preferred:cmd.preferred,version:(old?.version??0)+1});
  }
  const explicit=new Set(rows.filter(b=>b.use==='art').map(b=>b.source.recordId));
  const legacy=new Map(map.artBindings.filter(b=>b.legacy).map(b=>[b.source.recordId,b]));
  for(const record of records){
    if(explicit.has(record.id))continue;
    const old=legacy.get(record.id),version=record.bindingVersion??0;
    const current=legacyArtSpans(act,record,map.cuts,materials);
    const parts=old?.spans&&old.version===version&&record.clipKey&&!record.candidate?old.spans:current;
    if(!parts.length)continue;
    rows.push({bindingId:old?.bindingId??'legacy_'+record.id,source:{recordId:record.id},spans:parts,
      targets:targetsFor(groups,parts),use:'art',preferred:!!record.preferred,version,legacy:true});
    legacy.delete(record.id);
  }
  // A missing file or retired H3 cannot erase a previous association. It stays
  // inactive unless the matching scoped receipt becomes available again.
  for(const row of legacy.values())if(!explicit.has(row.source.recordId))rows.push(retarget(row));
  return rows;
}

function createGroup(groups:ShotGroup[],body:Create,beats:ScriptBeat[],materials:ScriptMaterial[]) {
  const selected=select(beats,body.beatIds);
  const mode=body.mode??'single';
  const shots=body.shots?.map(makeShot)??relayout(initialLayout(selected,mode,materials,body.shotCount));
  const prior=body.inheritPrevious?groups.at(-1)?.envelope:undefined;
  groups.push({groupId:randomUUID(),order:groups.length,revision:0,title:body.title??'镜头组 '+(groups.length+1),
    mode,shots,envelope:mergeFields(prior??{},body.envelope??{})});
}

function normalizeGroups(before:ShotGroup[],groups:ShotGroup[],beats:ScriptBeat[]){
  const ids=new Set<string>(),byId=new Map(beats.map(b=>[b.id,b]));
  const originals=new Map(before.flatMap(p=>p.shots).map(s=>[s.shotId,s]));
  groups.forEach((g,i)=>{
    const prior=before.find(p=>p.groupId===g.groupId);
    g.order=i;
    if(g.mode==='single'&&g.shots.length>1)g.mode='cuts';
    g.shots.forEach((s,j)=>{
      if(ids.has(s.shotId))invalid();
      ids.add(s.shotId);
      s.order=j;
      // Preserve dormant spans on a title/scene edit after prose was shortened.
      const old=originals.get(s.shotId);
      if(old&&JSON.stringify(old.spans)===JSON.stringify(s.spans))return;
      for(const p of s.spans){
        const beat=byId.get(p.beatId);
        if(!beat||p.toMs>beat.durationMs)invalid();
      }
    });
    if(!prior||JSON.stringify(g)!==JSON.stringify(prior))g.revision++;
  });
}

function workspaceData(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,records:ArtRecord[],
  change?:{create:Create}|{groupId:string;edit:Edit}){
  if(act.sourceDigest!==src.sourceDigest||act.messageId!==src.messageId)missing();
  return store.shotWorkspace(src,change?act.revision:undefined,tx=>{
    const before=tx.groups,groups=structuredClone(before),prior=tx.map;
    const materials=projectActiveMaterials(act,storedMaterials(act,tx.materials),prior),beats=act.content.beats;
    if(change){
      if('create' in change)createGroup(groups,change.create,beats,materials);
      else {
        const i=groups.findIndex(g=>g.groupId===change.groupId);
        if(i<0)missing();
        editGroup(groups,i,change.edit,beats,materials);
      }
      normalizeGroups(before,groups,beats);
    }
    const timeline=(list:ShotGroup[])=>JSON.stringify(list.flatMap(g=>g.shots.map(s=>s.spans)));
    const map:ActShotMap=prior&&(!change||timeline(before)===timeline(groups))?{...prior}:
      {version:1,...prior,mapRevision:prior?.mapRevision??0,artBindings:prior?.artBindings??[],
        ...resolveActiveCuts(act,groups,materials,prior)};
    if(change&&prior?.artRefs){
      map.artRefs={...prior.artRefs};
      for(const shot of groups.flatMap(g=>g.shots)){
        if(map.artRefs[shot.shotId])continue;
        const inherited=shot.derivedFrom?.map(id=>prior.artRefs![id]).find(v=>v);
        if(inherited)map.artRefs[shot.shotId]=inherited;
      }
    }
    map.artBindings=projectBindings(act,materials,records,map,before,groups,change&&'edit' in change?change.edit:undefined);
    const projection=resolveShotProjection(act,groups,map,materials,records);
    const rendered=new Set(projection.shots.filter(s=>s.art.some(a=>a.use==='art')).map(s=>s.shotId));
    if(change){
      const target='edit' in change&&change.edit.action==='compile'?change.groupId:undefined;
      for(const g of groups){
        const prior=before.find(p=>p.groupId===g.groupId);
        if(g.groupId!==target&&g.revision===prior?.revision&&!g.deferredFields)continue;
        const deferred=new Map<string,string[]>();
        for(const s of g.shots){
          if(!s.fragments&&g.groupId!==target)continue;
          if(rendered.has(s.shotId)){
            if(s.fragments){
              const changes=changedShotFields(g,s,prior);
              if(changes.length)deferred.set(s.shotId,changes);
            }
            continue;
          }
          s.fragments=compileArtShot(g,s,prior).fragments;
        }
        if(deferred.size)g.deferredFields=Object.fromEntries(deferred);
        else delete g.deferredFields;
        if(prior&&g.revision===prior.revision&&JSON.stringify(g)!==JSON.stringify(prior))g.revision++;
      }
      if(JSON.stringify(groups)!==JSON.stringify(before))tx.saveGroups(groups);
      if(!prior||JSON.stringify(prior)!==JSON.stringify(map)){
        map.mapRevision++;
        tx.saveMap(map);
      }
    }
    return {materials,projection:{revision:act.revision,sourceDigest:act.sourceDigest,groups,map,...projection}};
  });
}

function workspace(...args:Parameters<typeof workspaceData>){
  return workspaceData(...args).projection;
}
/** Server-only snapshot. Read the source material and its cut pointers in
 * the same SQLite transaction, keeping the GET /shots response lightweight. */
export function readShotData(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,records:ArtRecord[]){
  return workspaceData(store,src,act,records);
}
export function readShotWorkspace(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,records:ArtRecord[]=[]){
  return workspace(store,src,act,records);
}
export function createShotGroup(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,body:unknown,records:ArtRecord[]=[]){
  const parsed=create.safeParse(body);
  if(!parsed.success)invalid();
  return workspace(store,src,act,records,{create:parsed.data});
}
export function patchShotGroup(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,groupId:string,
  body:unknown,records:ArtRecord[]=[]){
  if(!body||typeof body!=='object'||Array.isArray(body))invalid();
  const parsed=edit.safeParse({action:'update',...body});
  if(!parsed.success)invalid();
  return workspace(store,src,act,records,{groupId,edit:parsed.data});
}

type Compiled=ReturnType<typeof assembleArtShot>;
type Polish=(shots:Compiled[],instruction:string)=>Promise<Map<string,PromptFragment[]>>;

/** Commit the deterministic draft before any optional text calls. Never hold
 * a SQLite transaction across a request or replace edits made during one. */
export async function compileShotGroup(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,body:unknown,
  records:ArtRecord[]=[],options?:{polish:Polish;current:()=>ArtRecord[];admit?:<T>(work:()=>T)=>T}){
  const parsed=compileSchema.safeParse(body);
  if(!parsed.success)invalid();
  const {groupId,polish}=parsed.data;
  function result(state:ReturnType<typeof workspace>){
    const group=state.groups.find(g=>g.groupId===groupId);
    if(!group)missing();
    const skipped=state.shots.filter(s=>s.groupId===groupId&&s.art.some(a=>a.use==='art')).map(s=>s.shotId);
    const compiled=group.shots.flatMap(s=>skipped.includes(s.shotId)?[]:[assembleArtShot(group,s,s.fragments??[])]);
    return {group,compiled,skipped};
  }
  const change={groupId,edit:{...parsed.data,action:'compile' as const}};
  const admit=options?.admit??(<T>(work:()=>T)=>work());
  const initial=admit(()=>result(workspace(store,src,act,records,change)));
  const failures:{shotId:string;reason:string}[]=[];
  if(!polish)return {...initial,failures};
  if(!options)invalid();
  const queue=initial.compiled.filter(s=>!polish.shotIds||polish.shotIds.includes(s.shotId));
  const completed=new Map<string,PromptFragment[]>();
  async function worker(){
    while(queue.length){
      const batch=queue.splice(0,2);
      try{
        const reply=await options!.polish(batch,polish!.instruction??'');
        for(const s of batch){
          const fragments=reply.get(s.shotId);
          if(fragments)completed.set(s.shotId,fragments);
          else failures.push({shotId:s.shotId,reason:'本镜未返回有效润色，已保留编译稿。'});
        }
      }catch{
        for(const s of batch)failures.push({shotId:s.shotId,reason:'润色请求失败，已保留编译稿。'});
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(3,Math.ceil(queue.length/2))},worker));
  const latest=options.current();
  const live=result(workspace(store,src,act,latest));
  const shots=[] as {shotId:string;fragments:PromptFragment[]}[];
  for(const [shotId,fragments] of completed){
    const previous=initial.compiled.find(s=>s.shotId===shotId);
    const now=live.compiled.find(s=>s.shotId===shotId);
    if(!now||JSON.stringify(now)!==JSON.stringify(previous)){
      failures.push({shotId,reason:'润色期间镜头已更新，保留最新稿。'});
    }else shots.push({shotId,fragments});
  }
  const saved=shots.length?admit(()=>result(workspace(store,src,act,latest,{groupId,edit:{action:'compile',groupId,shots}}))):live;
  return {...saved,failures};
}

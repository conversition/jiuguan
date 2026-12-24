import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {maxArtReferences} from '../../packages/core/public/art-reference.ts';
import type { ScreenplayAct, ScriptBeat, ScriptMaterial, ScreenplayH3Clip, ScriptReference } from '../../packages/core/public/screenplay.ts';
import type { ScreenplaySource, ScreenplayStore, ShotTransaction } from './screenplay.ts';
import {absoluteSpans, clipBeatSpans, executionSpans, intersectSpans, subtractSpans,
  type ActiveCut, type ActShotMap, type BeatSpan, type ShotGroup} from '../../packages/core/public/shot-groups.ts';
import {projectActiveMaterials} from './screenplay-projection.ts';
import { locateScreenplayOrigin } from './screenplay-origin.ts';
import { validDirectorH3 } from './screenplay-artifacts.ts';
import { boundBeats, directionText, mappedShots, type HandoffReview, type ShotBinding, type ShotBindingV2 } from '../../packages/core/public/screenplay-handoff.ts';

type External = Exclude<ScriptMaterial['kind'],'h3'>;
type RecordData = Omit<ScriptMaterial,'state'|'match'|'beatIds'> & {
  anchors:ScriptBeat[]; heading:string; expectedShots?:number;
};
type Collect = (kind:External,id:string,expectedShots?:number)=>Pick<ScriptMaterial,'state'|'items'>;

const selection = z.array(z.string().min(1).max(64)).min(1).max(512)
  .refine(ids=>new Set(ids).size===ids.length);
const base = z.object({revision:z.number().int().nonnegative().safe(), sourceDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/)});
const spans=z.array(z.object({beatId:z.string().min(1),fromMs:z.number().int().nonnegative(),toMs:z.number().int().positive()})
  .refine(s=>s.fromMs<s.toMs)).min(1);
const target={groupId:z.string().min(1).optional(),shotId:z.string().min(1).optional(),spans:spans.optional()};
const command = z.discriminatedUnion('action',[
  base.extend({action:z.literal('generate'),beatIds:selection,instruction:z.string().trim().max(2000).optional(),
    mode:z.enum(['single','move','cuts']).optional(),...target,
    artRefs:z.array(z.strictObject({recordId:z.string().uuid(),version:z.number().int().nonnegative().safe()}))
      .min(1).max(maxArtReferences).refine(rows=>new Set(rows.map(r=>r.recordId)).size===rows.length).optional(),
    referenceId:z.string().min(1).max(512).optional(),continuous:z.boolean().optional()}).strict(),
  base.extend({action:z.literal('handoff'),id:z.string().min(1).max(256),referenceId:z.string().min(1).max(512).optional(),
    bindings:z.array(z.object({panel:z.number().int().positive().safe(),...target,first:z.string().min(1).max(64).optional(),last:z.string().min(1).max(64).optional()}).strict()).max(30),
    signature:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  base.extend({action:z.literal('restore-shots'),id:z.string().min(1).max(256)}).strict(),
  base.extend({action:z.literal('assign'),id:z.string().min(1).max(256),beatIds:selection}).strict(),
  base.extend({action:z.literal('prefer'),...target,id:z.string().min(1).max(256)}).strict(),
]);
export function readMediaCommand(input:unknown) {
  const result = command.safeParse(input);
  if (!result.success) throw new Error('screenplay-input-invalid');
  return result.data;
}
export function resolveH3Group(store:ScreenplayStore,src:ScreenplaySource,id:string):ShotGroup {
  const group=store.shotWorkspace(src,undefined,tx=>tx.groups.find(g=>g.groupId===id));
  if(!group)throw new Error('screenplay-target-missing');
  return group;
}
type Command = ReturnType<typeof readMediaCommand>;
type Generate = Extract<Command,{action:'generate'}>;
function parse(payload:string):RecordData { return JSON.parse(payload) as RecordData; }
function pick(act:ScreenplayAct,ids:string[]) {
  const set = new Set(ids);
  const selected = act.content.beats.filter(b=>set.has(b.id));
  if (selected.length!==set.size) throw new Error('screenplay-target-missing');
  return selected;
}
function match(act:ScreenplayAct,row:RecordData):ScriptMaterial['match'] {
  if (!row.anchors.length) return 'unassigned';
  const timed = row.kind==='h3';
  if (timed && row.heading!==act.content.heading) return 'stale';
  if(row.direction){
    const {bindings,beatGroups}=row.direction;
    if(!beatGroups||bindings.some((b,i)=>JSON.stringify(boundBeats(act.content.beats,b).map(v=>v.id))!==JSON.stringify(beatGroups[i])))return 'stale';
  }
  const live = new Map(act.content.beats.map(b=>[b.id,b]));
  return row.anchors.every(b=>{
    const now = live.get(b.id);
    return now && now.kind===b.kind && now.speaker===b.speaker && now.text===b.text && now.cue===b.cue &&
      (!timed || now.startMs===b.startMs && now.durationMs===b.durationMs);
  }) ? 'current' : 'stale';
}
export function attachSource(store:ScreenplayStore,src:ScreenplaySource,kind:External,id:string,selectedText:string,expectedShots?:number) {
  const act = store.load(src);
  const ids = locateScreenplayOrigin(src,act.content,selectedText);
  const row:RecordData = {id,kind,created:Date.now(),revision:act.revision,anchors:pick(act,ids),heading:act.content.heading,
    selection:selectedText,expectedShots,items:[],clips:[],preferred:false};
  store.materials(src,act.revision,(rows,put)=>{
    const prior = rows.map(parse).find(r=>r.id===id);
    if (!prior) put(id,JSON.stringify(row));
    else if (prior.selection!==selectedText || prior.kind!==kind) throw new Error('screenplay-stale');
  });
  return {id,messageId:src.messageId};
}

// Freeze completed standalone jobs for online backups. Creative projects use
// their own versioned archive; only the currently valid plan can be referenced.
export function archiveStoryboard(store:ScreenplayStore,src:ScreenplaySource,id:string,collect:Collect) {
  const row = store.materials(src,undefined,rows=>rows.map(parse).find(r=>r.id===id));
  if (!row || row.items.length || row.kind==='creative' || row.kind==='h3') return;
  const {items,state} = collect(row.kind,id,row.expectedShots);
  if (state!=='ready' || !items.length) return;
  store.materials(src,store.saved(src)?.revision ?? 0,(rows,put)=>{
    const latest = rows.map(parse).find(r=>r.id===id);
    if (latest && !latest.items.length) put(id,JSON.stringify({...latest,items}));
  });
}
function projectMaterial(row:RecordData,act:ScreenplayAct,collect:Collect):ScriptMaterial{
  const {anchors,heading,expectedShots,...rest}=row;
  let data:ReturnType<Collect>={state:'ready',items:row.items};
  if(row.kind!=='h3'&&!row.items.length){
    try{data=collect(row.kind,row.id,expectedShots);}
    catch{data={state:'unavailable',items:[]};}
  }
  const revised=row.direction&&data.state==='ready'&&!data.items.some(i=>i.id===row.direction?.referenceId);
  return {...rest,...data,beatIds:anchors.map(b=>b.id),match:revised?'stale':match(act,row)};
}
export function listMaterials(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,collect:Collect):ScriptMaterial[] {
  const {rows,map}=store.shotWorkspace(src,undefined,tx=>({rows:tx.materials.map(parse),map:tx.map}));
  return projectActiveMaterials(act,rows.map(row=>projectMaterial(row,act,collect)),map);
}
export function chooseReference(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,request:Generate,collect:Collect) {
  if (!act.revision) throw new Error('screenplay-save-required');
  pick(act,request.beatIds);
  if (!request.referenceId) return;
  const items = listMaterials(store,src,act,collect);
  const source=items.find(m=>m.match==='current'&&m.state==='ready'&&m.beatIds.some(id=>request.beatIds.includes(id))&&
    m.items.some(i=>i.id===request.referenceId));
  const item=source?.items.find(i=>i.id===request.referenceId);
  if(!source||!item)throw new Error('screenplay-reference-changed');
  if(source.direction){
    const spans=request.spans??(request.shotId||request.groupId?
      store.shotWorkspace(src,undefined,tx=>targetSpans(act,tx.groups,request)):undefined);
    const shots=mappedShots(source,act.content.beats,request.beatIds,{...request,spans});
    if(!shots.length)throw new Error('screenplay-reference-changed');
    return {...item,shots,text:shots.map(s=>'镜 '+s.panel+'\n'+directionText(s)).join('\n\n')};
  }
  return item;
}
/** No director job lookups while holding the local shot transaction. */
export function storedMaterials(act:ScreenplayAct,rows:string[]) {
  return rows.map(payload=>projectMaterial(parse(payload),act,()=>({state:'unavailable',items:[]})));
}

/** The same resolver runs for read-only legacy previews and committed edits.
 * Window identity survives a take replacement and a translation of the beat. */
export function resolveActiveCuts(act:ScreenplayAct,groups:ShotGroup[],materials:ScriptMaterial[],prior?:ActShotMap,replacement?:{cuts:ActiveCut[];spans:BeatSpan[]}) {
  const beats=act.content.beats;
  const cuts:ActiveCut[]=[],legacyCutKeys={...prior?.migrations?.legacyCutKeys};
  const key=(spans:BeatSpan[])=>JSON.stringify(spans.map(s=>[s.beatId,s.fromMs,s.toMs]).sort());
  const previous=new Map(prior?.cuts.map(c=>[key(c.spans),c]));
  const byWindow=new Map<string,string>(),seenSources=new Set<string>();
  function add(spans:BeatSpan[],source?:ActiveCut['source']){
    if(!spans.length)return;
    const signature=key(spans);
    if(byWindow.has(signature))return;
    const existing=previous.get(signature);
    const cutId=existing?.cutId??'cut_'+hash(signature).slice(0,32);
    byWindow.set(signature,cutId);
    const parents=existing?existing.derivedFrom:prior?.cuts.filter(c=>intersectSpans(c.spans,spans).length).map(c=>c.cutId);
    cuts.push({cutId,spans,...(source?{source}:{}),...(parents?.length?{derivedFrom:parents}:{})});
    if(source){
      const name=source.materialId+':'+source.clipIndex;
      if(!seenSources.has(name))legacyCutKeys[name]=cutId;
      seenSources.add(name);
    }
  }
  if(prior){
    const current=new Set(materials.filter(r=>r.kind==='h3'&&r.match==='current'&&r.state==='ready').map(r=>r.id));
    for(const cut of prior.cuts){
      if(!cut.source||!current.has(cut.source.materialId))continue;
      if(!replacement||!intersectSpans(cut.spans,replacement.spans).length)add(cut.spans,cut.source);
      else for(const part of executionSpans(beats,subtractSpans(cut.spans,replacement.spans)))add(part,cut.source);
    }
    for(const cut of replacement?.cuts??[])add(cut.spans,cut.source);
  }else for(const row of materials){
    if(row.kind!=='h3'||!row.preferred||row.match!=='current'||row.state!=='ready')continue;
    row.clips.forEach((clip,clipIndex)=>{
      add(clipBeatSpans(beats,clip),{materialId:row.id,clipIndex});
    });
  }
  const adopted=cuts.flatMap(c=>c.spans);
  for(const group of groups)for(const shot of group.shots){
    for(const spans of executionSpans(beats,subtractSpans(shot.spans,adopted)))add(spans);
  }
  // Old drafts still live under materialId:clipIndex. Recover aliases for
  // previously selected takes only on an exact match, never by beat ID alone.
  if(!prior)for(const row of materials){
    if(row.kind!=='h3'||row.preferred||row.match!=='current'||row.state!=='ready')continue;
    row.clips.forEach((clip,i)=>{
      const cutId=byWindow.get(key(clipBeatSpans(beats,clip)));
      if(cutId)legacyCutKeys[row.id+':'+i]=cutId;
    });
  }
  const starts=new Map(cuts.map(c=>[c,absoluteSpans(beats,c.spans)[0]!.startMs]));
  cuts.sort((a,b)=>starts.get(a)!-starts.get(b)!);
  return {cuts,migrations:{legacyCutKeys}};
}

type Selection=Pick<ShotBindingV2,'groupId'|'shotId'|'spans'>;
export function targetSpans(act:ScreenplayAct,groups:ShotGroup[],selection:Selection){
  const {groupId,shotId,spans}=selection;
  if(!groupId&&!shotId&&!spans)return;
  const selected=groupId||shotId?groups.filter(g=>!groupId||g.groupId===groupId)
    .flatMap(g=>g.shots.filter(s=>!shotId||s.shotId===shotId).flatMap(s=>s.spans)):
    act.content.beats.map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs}));
  if(!selected.length||spans&&subtractSpans(spans,selected).length)throw Error('screenplay-target-missing');
  return spans??selected;
}

function prefer(rows:RecordData[],row:RecordData,tx:ShotTransaction,act:ScreenplayAct,selection:Selection={}) {
  const groups=tx.groups,beats=act.content.beats;
  const target=targetSpans(act,groups,selection);
  const materials=storedMaterials(act,tx.materials);
  const prior=tx.map;
  const base=prior??{version:1 as const,mapRevision:0,artBindings:[],...resolveActiveCuts(act,groups,materials)};
  const cuts=row.clips.flatMap((clip,clipIndex)=>{
    const original=clipBeatSpans(beats,clip);
    const parts=target?intersectSpans(original,target):original;
    const windows=target&&subtractSpans(original,target).length?executionSpans(beats,parts):parts.length?[parts]:[];
    return windows.map(spans=>({cutId:'',spans,source:{materialId:row.id,clipIndex}}));
  });
  const spans=cuts.flatMap(c=>c.spans);
  if(!spans.length)throw Error('screenplay-target-missing');
  const next=resolveActiveCuts(act,groups,materials,base,{cuts,spans});
  const map={...base,...next};
  // Material booleans describe full adoption only. A partial source remains
  // available through its exact cut pointers, including disjoint remainders.
  const versions=[...rows.filter(r=>r.id!==row.id),row];
  const projected=projectActiveMaterials(act,versions.map(r=>projectMaterial(r,act,()=>({state:'unavailable',items:[]}))),map);
  for(const [i,version] of versions.entries()){
    if(version.kind!=='h3')continue;
    const view=projected[i]!;
    const preferred=view.match==='current'&&view.preferred;
    if(version.id===row.id||version.preferred!==preferred)
      tx.putMaterial(version.id,JSON.stringify({...version,preferred}));
  }
  // Simple ungrouped v2 saves need no new table row until the first adoption.
  if(prior||target||projected.some(m=>m.adoption?.state==='partial')||rows.some(m=>m.id===row.id)){
    if(JSON.stringify(map)!==JSON.stringify(prior))tx.saveMap({...map,mapRevision:map.mapRevision+1});
  }
}

export function adoptH3(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,materialId:string,selection:Selection={}){
  store.shotWorkspace(src,act.revision,tx=>{
    const rows=tx.materials.map(parse);
    const row=rows.find(m=>m.id===materialId&&m.kind==='h3');
    if(!row||match(act,row)!=='current')throw Error('screenplay-target-missing');
    prefer(rows,row,tx,act,selection);
  });
}

export function materialPromptClip(materials:ScriptMaterial[],materialId:string,clipIndex:number){
  const row=materials.find(m=>m.kind==='h3'&&m.id===materialId);
  const clip=row?.clips[clipIndex];
  if(!row||!clip)throw Error('screenplay-target-missing');
  if(row.match!=='current')throw Error('screenplay-stale');
  return clip;
}

export function adoptVideoPrompt(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,clip:ScreenplayH3Clip,prompt:string,
  edit?:{spans:BeatSpan[];instruction?:string}){
  if(!prompt.trim()||prompt.length>12000)throw Error('screenplay-input-invalid');
  const {cutId,...source}=clip;
  const anchors=pick(act,source.beatIds);
  const row:RecordData={id:'h3_'+randomUUID(),kind:'h3',created:Date.now(),revision:act.revision,
    heading:act.content.heading,anchors,selection:anchors.map(b=>b.text).join('\n'),items:[],preferred:false,
    instruction:edit?edit.instruction||'分镜提示词修改':'视频稿回写',clips:[{...source,prompt}]};
  // Keep all numbered shots in the source for later rewrites. A partially
  // adopted clip changes only its selected window on the execution timeline.
  const spans=edit?.spans??clipBeatSpans(act.content.beats,clip);
  store.shotWorkspace(src,act.revision,tx=>prefer(tx.materials.map(parse),row,tx,act,{spans}));
  return row.id;
}

export function saveTake(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,request:Generate,clips:ScreenplayH3Clip[],reference?:ScriptReference) {
  const anchors = pick(act,request.beatIds);
  const row:RecordData = {id:'h3_'+randomUUID(),kind:'h3',created:Date.now(),revision:act.revision,
    anchors,heading:act.content.heading,selection:anchors.map(b=>b.text).join('\n'),preferred:false,items:[],clips,
    instruction:request.instruction,referenceId:reference?.id,referenceTitle:reference?.title};
  store.materials(src,act.revision,(all,put,tx)=>{
    const rows = all.map(parse);
    const map=tx.map;
    const requested=clips.flatMap(c=>clipBeatSpans(act.content.beats,c));
    const finalIds=new Set(rows.filter(m=>m.kind==='h3'&&match(act,m)==='current').map(m=>m.id));
    const hasFinal=map?map.cuts.some(c=>c.source&&finalIds.has(c.source.materialId)&&intersectSpans(c.spans,requested).length):
      rows.some(m=>m.preferred&&finalIds.has(m.id)&&m.clips.some(c=>intersectSpans(clipBeatSpans(act.content.beats,c),requested).length));
    if (!hasFinal) prefer(rows,row,tx,act,request);
    else put(row.id,JSON.stringify(row));
  });
  return row.id;
}
export function updateMaterial(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,request:Exclude<Command,Generate|{action:'handoff'}>,collect?:Collect) {
  store.materials(src,act.revision,(all,put,tx)=>{
    const rows = all.map(parse);
    const row = rows.find(m=>m.id===request.id);
    if (!row) throw new Error('screenplay-target-missing');
    if(request.action==='restore-shots'&&collect&&(row.kind==='storyboard'||row.kind==='video-prompt')){
      if(!act.revision)throw new Error('screenplay-save-required');
      // A legacy text-only copy cannot prove which lines are a translation.
      // Upgrade only by explicit request, using an exact match to the original.
      const fresh=collect(row.kind,row.id,row.expectedShots);
      const items=row.items.map(i=>fresh.items.find(j=>j.id===i.id&&j.title===i.title&&j.text===i.text&&j.shots?.length));
      if(fresh.state!=='ready'||!items.length||items.some(i=>!i))throw new Error('screenplay-history-unavailable');
      put(row.id,JSON.stringify({...row,items}));
    }else if (request.action==='assign' && row.kind!=='h3') {
      if (!act.revision) throw new Error('screenplay-save-required');
      put(row.id,JSON.stringify({...row,direction:undefined,anchors:pick(act,request.beatIds),revision:act.revision,heading:act.content.heading}));
    } else if (request.action==='prefer' && row.kind==='h3' && match(act,row)==='current') prefer(rows,row,tx,act,request);
    else throw new Error('screenplay-stale');
  });
}

type Handoff=Extract<Command,{action:'handoff'}>;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// H3 source durations describe the requested render. The clip occupies the
// selected editorial time only. Multiple panels sharing a range divide that
// range proportionally, with the rounding residue on the last cut.
function layout(act:ScreenplayAct,bindings:ShotBinding[],item:ScriptReference,video:boolean){
  const shots=item.shots;
  if(!shots?.length||!bindings.length)throw new Error('screenplay-reference-changed');
  let previous=-1;
  const intervals=bindings.map(binding=>{
    const index=shots.findIndex(s=>s.panel===binding.panel);
    const shot=shots[index];
    if(!shot||index<=previous)throw new Error('screenplay-binding-invalid');
    previous=index;
    const beats=boundBeats(act.content.beats,binding);
    if(!beats.length)throw new Error('screenplay-binding-invalid');
    if(video&&(!shot.prompt||!shot.durationMs||!validDirectorH3(shot.prompt,shot.durationMs)))
      throw new Error('screenplay-handoff-invalid');
    const ranges=binding.spans&&absoluteSpans(beats,binding.spans);
    return {shot,beats,start:ranges?.[0]?.startMs??beats[0]!.startMs,
      end:ranges?.at(-1)?.endMs??Math.max(...beats.map(b=>b.startMs+b.durationMs))};
  });
  const result:HandoffReview['shots']=[];
  for(let i=0;i<intervals.length;){
    const {start,end,beats}=intervals[i]!;
    let stop=i+1;
    while(stop<intervals.length&&intervals[stop]!.start===start&&intervals[stop]!.end===end&&bindings[stop]!.first===bindings[i]!.first&&bindings[stop]!.last===bindings[i]!.last)stop++;
    if(video&&i&&intervals[i-1]!.end>start)throw new Error('screenplay-handoff-overlap');
    const group=intervals.slice(i,stop);
    const total=group.reduce((sum,v)=>sum+(v.shot.durationMs||1),0);
    let at=start,used=0;
    for(const [index,{shot}] of group.entries()){
      used+=shot.durationMs||1;
      const next=start+Math.round((end-start)*used/total);
      if(next<=at||video&&(next-at<100||next-at>15000))throw new Error('screenplay-handoff-duration');
      const binding=bindings[i+index]!;
      const spans=binding.spans&&clipBeatSpans(beats,{startMs:at,durationMs:next-at,beatIds:beats.map(b=>b.id),spans:binding.spans});
      result.push({panel:shot.panel,beatIds:beats.map(b=>b.id),startMs:at,durationMs:next-at,
        ...spans?{spans,groupId:binding.groupId,shotId:binding.shotId}:{},
        targetDurationMs:shot.durationMs,summary:shot.summary});
      at=next;
    }
    i=stop;
  }
  return result;
}

// Preview and commit use the same resolver. The client can select IDs and
// intervals only. Prompts, timings and affected takes come from this server.
export function handoffMaterial(store:ScreenplayStore,src:ScreenplaySource,act:ScreenplayAct,request:Handoff,collect:Collect){
  store.assertCurrent(src,request);
  if(!act.revision)throw new Error('screenplay-save-required');
  if(act.revision!==request.revision||act.messageId!==src.messageId||act.sourceDigest!==src.sourceDigest)
    throw new Error('screenplay-stale');
  return store.materials(src,request.signature?act.revision:undefined,(all,put,tx)=>{
    const rows=all.map(parse),source=rows.find(r=>r.id===request.id);
    if(!source)throw new Error('screenplay-target-missing');
    const row=projectMaterial(source,act,collect);
    if(row.match==='stale')throw new Error('screenplay-reference-changed');
    const existing=row.kind==='h3',video=row.kind==='video-prompt';
    const final=video||existing;
    const item=row.items.find(i=>i.id===request.referenceId);
    const bindings=request.bindings.map((binding):ShotBinding=>{
      const parts=targetSpans(act,tx.groups,binding);
      const beats=boundBeats(act.content.beats,{...binding,spans:parts});
      if(!beats.length)throw Error('screenplay-binding-invalid');
      return {...binding,...parts?{spans:parts}:{},first:beats[0]!.id,last:beats.at(-1)!.id};
    });
    if(existing?request.referenceId:(!item||row.state!=='ready'))
      throw new Error('screenplay-reference-changed');
    const selected=bindings.flatMap(b=>b.spans??boundBeats(act.content.beats,b).map(beat=>({beatId:beat.id,fromMs:0,toMs:beat.durationMs})));
    const shots=existing?row.clips.flatMap((clip,i)=>{
      const original=clipBeatSpans(act.content.beats,clip);
      const spans=selected.length?intersectSpans(original,selected):original;
      const ranges=absoluteSpans(act.content.beats,spans);
      if(!ranges.length)return [];
      const startMs=ranges[0]!.startMs;
      return [{beatIds:[...new Set(spans.map(p=>p.beatId))],summary:clip.summary,startMs,
        durationMs:ranges.at(-1)!.endMs-startMs,targetDurationMs:clip.targetDurationMs,panel:i+1,spans}];
    }):layout(act,bindings,item!,video);
    const anchors=pick(act,[...new Set(shots.flatMap(s=>s.beatIds))]);
    if(!anchors.length)throw new Error('screenplay-binding-invalid');

    const direction={referenceId:request.referenceId!,bindings,beatGroups:shots.map(s=>s.beatIds)};
    const directKey=video?hash([source.id,item,direction]):undefined;
    const target=existing?source:video?rows.find(r=>r.kind==='h3'&&r.directKey===directKey&&match(act,r)==='current'):undefined;
    const active=tx.map?.cuts??resolveActiveCuts(act,tx.groups,storedMaterials(act,all)).cuts;
    const parts=shots.flatMap(s=>clipBeatSpans(act.content.beats,s));
    const already=final?!!target&&!subtractSpans(parts,active.filter(c=>c.source?.materialId===target.id).flatMap(c=>c.spans)).length:
      hash(direction)===hash(source.direction??null);
    const others=final?rows.filter(r=>r.kind==='h3'&&r.id!==target?.id&&match(act,r)==='current'&&active.some(c=>c.source?.materialId===r.id)):[];
    const overlaps=others.filter(r=>active.some(c=>c.source?.materialId===r.id&&intersectSpans(c.spans,parts).length));
    const parallel=others.filter(r=>!overlaps.includes(r)&&r.clips.some(c=>shots.some(s=>
      c.startMs<s.startMs+s.durationMs&&c.startMs+c.durationMs>s.startMs)));
    const preview:HandoffReview={
      signature:hash([src.sessionId,src.partition,src.messageId,src.sourceDigest,act.revision,source.id,source.direction??null,
        row.beatIds,item,direction,shots,target?.id,already,active,overlaps.map(r=>r.id),parallel.map(r=>r.id)]),
      shots,already,targetId:target?.id,
      previous:!final&&source.direction?row.beatIds:[],
      replaces:overlaps.map(r=>({id:r.id,beatIds:r.anchors.map(b=>b.id),summaries:r.clips.map(c=>c.summary)})),
      uncovered:[], // Retained cut fragments still cover the unselected intervals.
      parallel:parallel.flatMap(r=>r.anchors.map(b=>b.id))
    };
    if(!request.signature)return preview;
    if(already)return {id:target?.id??source.id};
    if(preview.signature!==request.signature)throw new Error('screenplay-handoff-changed');
    if(!final){
      put(source.id,JSON.stringify({...source,revision:act.revision,heading:act.content.heading,anchors,direction}));
      return {id:source.id};
    }
    const take:RecordData=target??{
      id:'h3_'+randomUUID(),kind:'h3',created:Date.now(),revision:act.revision,anchors,
      heading:act.content.heading,selection:anchors.map(b=>b.text).join('\n'),items:[],preferred:false,
      directKey,referenceId:item!.id,referenceTitle:item!.title,
      clips:shots.map(({panel,beatIds,startMs,durationMs,targetDurationMs,summary,spans})=>{
        const original=item!.shots!.find(s=>s.panel===panel)!;
        return {beatIds,startMs,durationMs,...spans?{spans}:{},targetDurationMs:targetDurationMs!,summary,sound:original.sound,prompt:original.prompt!};
      })
    };
    prefer(rows,take,tx,act,existing&&selected.length?{spans:selected}:{});
    return {id:take.id};
  });
}

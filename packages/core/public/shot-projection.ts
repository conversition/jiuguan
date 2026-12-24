import {isArtSequenceSlot, type ArtRecord} from './art.ts';
import {withinSelection} from './art-coverage.ts';
import {maxArtReferences, type ArtReference} from './art-reference.ts';
import type {ScreenplayAct, ScriptMaterial} from './screenplay.ts';
import {
  absoluteSpans, clipBeatSpans, intersectSpans, mergeRanges, spansForWindow, subtractRanges, subtractSpans,
  type ActShotMap, type ActiveCut, type BeatSpan, type ShotArtRefs, type ShotArtBinding, type ShotGroup, type TimeRange,
} from './shot-groups.ts';

export interface IntervalCoverage {
  covered:TimeRange[];
  gaps:TimeRange[];
}
/** Only set after comparing the effective binding to the immutable receipt. */
export type ShotArtRecord=ArtRecord & {unchangedClip?:boolean};
export interface ShotProjection {
  /** Missing on read-only views of ungrouped cuts and remaining beat intervals. */
  groupId?:string;
  shotId:string;
  spans:BeatSpan[];
  ranges:TimeRange[];
  cuts:{cutId:string; ranges:TimeRange[]; source?:ActiveCut['source']; sourceRanges?:TimeRange[]}[];
  art:{recordId:string; assetId?:string; use:ShotArtBinding['use']; preferred:boolean; ranges:TimeRange[]}[];
  preferredArtId?:string;
  firstFrameId?:string;
  lastFrameId?:string;
  artRefs?:ShotArtRefs;
  scriptRefs:ArtReference[];
  coverage:{art:IntervalCoverage; h3:IntervalCoverage};
}
export interface ShotProjectionResult {
  shots:ShotProjection[];
  coverage:{ranges:TimeRange[]; grouped:IntervalCoverage; art:IntervalCoverage; h3:IntervalCoverage};
}
export interface ShotChangeResult {
  mapRevision:number;
  changedGroupIds:string[];changedShotIds:string[];changedCutIds:string[];
  updatedAutomaticFrames:string[];preservedManualFrames:string[];
  stalePromptShots:string[];staleImageShots:string[];
  projection:ShotProjectionResult;
}

function eligible(act:ScreenplayAct,record:ArtRecord) {
  return record.kind==='script' && record.messageId===act.messageId && record.revision===act.revision &&
    (!record.sourceDigest || record.sourceDigest===act.sourceDigest) && (record.bindingVersion??0)>=0 &&
    record.status==='succeeded' && record.hasImage;
}

const currentH3=(m:ScriptMaterial)=>m.kind==='h3'&&m.match==='current'&&m.state==='ready';

/** Receipts are already scoped by ArtHistory. Preserve an actual sequence slot
 * or H3 window, never infer a subdivision from a point (atMs) or a weight. */
export function legacyArtSpans(act:ScreenplayAct,record:ShotArtRecord,cuts:readonly ActiveCut[],
  materials?:readonly ScriptMaterial[]):BeatSpan[] {
  if(!eligible(act,record)||record.candidate||record.frameRole||record.origin==='single')return [];
  const {beats}=act.content;
  const ids=record.beatIds??[];
  const wanted=new Set(ids);
  const selected=beats.filter(b=>wanted.has(b.id));
  if(selected.length!==ids.length)return [];
  if(record.spans)return intersectSpans(record.spans,selected.map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs})));
  if(record.sourceShot){
    const sourceIds=new Set(record.sourceShot.spans.map(p=>p.beatId));
    // Setting a preference without changing coverage keeps a sub-beat still
    // local to its shot. A later reassignment follows the edited beat list.
    if(sourceIds.size===wanted.size&&ids.every(id=>sourceIds.has(id)))
      return intersectSpans(record.sourceShot.spans,selected.map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs})));
  }
  if(record.sequence){
    const slot=record.sequence;
    return isArtSequenceSlot(slot)&&withinSelection(slot,ids,beats)?spansForWindow(beats,slot,ids):[];
  }
  if(record.clipKey){
    return cuts.flatMap(({source,spans})=>{
      if(!source||source.materialId+':'+source.clipIndex!==record.clipKey)return [];
      const named=ids.length?spans.filter(span=>wanted.has(span.beatId)):spans;
      if(!materials)return named;
      const clip=materials.find(row=>row.id===source.materialId&&currentH3(row))?.clips[source.clipIndex];
      if(!clip)return [];
      const covered=intersectSpans(named,clipBeatSpans(beats,clip));
      if(!clip.shots?.length||!record.shotIndex)return covered;
      const part=clip.shots[record.shotIndex-1];
      return part?intersectSpans(covered,clipBeatSpans(beats,part)):[];
    });
  }
  return selected.map(b=>({beatId:b.id,fromMs:0,toMs:b.durationMs}));
}

function coverage(ranges:TimeRange[],parts:TimeRange[]):IntervalCoverage {
  const covered=mergeRanges(parts);
  return {covered,gaps:subtractRanges(ranges,covered)};
}

type Slot=Pick<ShotProjection,'groupId'|'shotId'|'spans'>;
function slotsForAct(act:ScreenplayAct,groups:readonly ShotGroup[],cuts:readonly ActiveCut[]) {
  const slots:Slot[]=[];
  const used:BeatSpan[]=[];
  function add(slot:Slot) {
    slots.push(slot);
    used.push(...slot.spans);
  }
  // Work in each beat's own coordinates so a concurrent line cannot suppress
  // an ungrouped action, even when the two absolute intervals are identical.
  for(const group of [...groups].sort((a,b)=>a.order-b.order)){
    for(const shot of [...group.shots].sort((a,b)=>a.order-b.order))
      add({groupId:group.groupId,shotId:shot.shotId,spans:shot.spans});
  }
  for(const cut of cuts){
    const spans=subtractSpans(cut.spans,used);
    if(spans.length)add({shotId:'@cut:'+cut.cutId,spans});
  }
  for(const beat of act.content.beats){
    for(const span of subtractSpans([{beatId:beat.id,fromMs:0,toMs:beat.durationMs}],used))
      add({shotId:'@beat:'+beat.id+':'+span.fromMs,spans:[span]});
  }
  return slots;
}

function picturesForAct(act:ScreenplayAct,map:ActShotMap,materials:readonly ScriptMaterial[],records:readonly ShotArtRecord[]) {
  const bindings=new Map<string,ShotArtBinding[]>();
  for(const binding of map.artBindings){
    const id=binding.source.recordId;
    if(!bindings.has(id))bindings.set(id,[]);
    bindings.get(id)!.push(binding);
  }
  const pictures=records.filter(record=>eligible(act,record)).flatMap(record=>{
    const rows=bindings.get(record.id)??[];
    const explicit=rows.filter(b=>!b.legacy&&!(record.candidate&&record.bindingVersion&&b.use==='art'));
    // A migrated association is a snapshot. An edit through the original
    // art_bindings API must be visible immediately, even on a read-only load.
    // A candidate can be intentionally assigned by bind-art. A historical
    // migration or the render receipt alone is not such a choice.
    const result=explicit.map(binding=>({record,targets:[binding],parts:binding.spans??[]}));
    if(explicit.some(b=>b.use==='art'))return result;
    const targets=rows.filter(b=>b.legacy&&!record.candidate&&
      b.version===(record.bindingVersion??0)&&b.preferred===!!record.preferred);
    const timed=legacyArtSpans(act,record,map.cuts,materials);
    const frozen=targets.flatMap(t=>t.spans??[]);
    const parts=record.clipKey&&frozen.length?frozen:timed;
    return [...result,{record,targets,parts}];
  });
  const key=(groupId:string,shotId:string)=>JSON.stringify([groupId,shotId]);
  const forTarget=indexCandidates(pictures,p=>p.targets.flatMap(b=>b.targets.map(t=>key(t.groupId,t.shotId))));
  const forBeats=indexCandidates(pictures,p=>p.parts.map(s=>s.beatId));
  return (slot:Slot)=>{
    const automatic=forBeats(slot.spans.map(s=>s.beatId));
    if(slot.groupId===undefined)return automatic;
    // Pinned frames follow the execution window even after grouping or
    // ungrouping. Illustration targets take precedence while they still exist.
    return [...new Set([...forTarget([key(slot.groupId,slot.shotId)]),
      ...automatic.filter(p=>!p.targets.some(b=>b.use==='art'&&b.targets.length))])];
  };
}

/** Avoid testing every picture and every execution window against every shot.
 * A shared picture may be indexed under several beats in the same shot. */
function indexCandidates<T>(items:T[],keys:(item:T)=>string[]) {
  const index=new Map<string,T[]>();
  for(const item of items)for(const key of new Set(keys(item))){
    if(!index.has(key))index.set(key,[]);
    index.get(key)!.push(item);
  }
  return (keys:string[])=>keys.length===1?index.get(keys[0]!)??[]:[...new Set(keys.flatMap(k=>index.get(k)??[]))];
}

/** ActiveCut is the execution timeline. A source-less planned cut is useful
 * for editing but cannot mark an H3 gap as filled. All output is serializable. */
export function resolveShotProjection(act:ScreenplayAct,groups:readonly ShotGroup[],map:ActShotMap,
  materials:readonly ScriptMaterial[],records:readonly ShotArtRecord[]):ShotProjectionResult {
  const {beats}=act.content;
  const live=new Map(materials.filter(currentH3).map(m=>[m.id,m]));
  const windows=indexCandidates(map.cuts.map(cut=>{
    const clip=cut.source&&live.get(cut.source.materialId)?.clips[cut.source.clipIndex];
    return {cut,sourceSpans:clip&&clipBeatSpans(beats,clip)};
  }),item=>item.cut.spans.map(s=>s.beatId));
  const pictures=picturesForAct(act,map,materials,records);
  const referenceVersions=new Map(records.filter(r=>eligible(act,r)&&!r.candidate).map(r=>[r.id,r.bindingVersion??0]));
  const priority=new Map(map.artBindings.map((binding,i)=>[binding,i]));
  const byId=new Map(beats.map(b=>[b.id,b]));
  const shots=slotsForAct(act,groups,map.cuts).map((slot):ShotProjection=>{
    const {groupId,shotId,spans}=slot;
    const ids=spans.map(s=>s.beatId);
    const selected=ids.flatMap(id=>byId.get(id)??[]);
    const project=(parts:BeatSpan[])=>parts.length?absoluteSpans(selected,parts):[];
    const ranges=project(spans);
    const cuts=windows(ids).flatMap(({cut,sourceSpans})=>{
      const common=intersectSpans(spans,cut.spans);
      if(!common.length)return [];
      const ranges=project(common);
      if(!ranges.length)return [];
      // A retimed window may be longer than its original source. The padded
      // H3 render duration never contributes to the editorial coverage.
      const sourceRanges=sourceSpans&&project(intersectSpans(common,sourceSpans));
      return [{cutId:cut.cutId,ranges,...(sourceRanges?.length?{source:cut.source,sourceRanges}:{})}];
    });
    const matches=pictures(slot).flatMap(({record,targets,parts})=>{
      const choices=targets.length?targets.map(binding=>({
        use:binding.use,preferred:binding.preferred,explicit:!binding.legacy,
        order:binding.preferred&&!binding.legacy?priority.get(binding)!:0,
        spans:!groupId||!binding.targets.length||binding.use!=='art'&&binding.spans?parts:
          binding.targets.filter(t=>t.groupId===groupId&&t.shotId===shotId).flatMap(t=>t.spans??spans),
      })):[{use:'art' as const,preferred:!!record.preferred,explicit:false,order:0,spans:parts}];
      return choices.flatMap(({use,preferred,explicit,order,spans:bound})=>{
        if(!bound.length)return [];
        const common=intersectSpans(spans,bound);
        const exact=!!record.sequence||!!record.clipKey;
        const pieces=use==='art'&&preferred&&record.preferredSpans?
          [{preferred:true,parts:intersectSpans(common,record.preferredSpans)},
           {preferred:false,parts:subtractSpans(common,record.preferredSpans)}]:[{preferred,parts:common}];
        return pieces.flatMap(({preferred,parts})=>{
          const ranges=project(parts);
          const item={recordId:record.id,...record.linkedAssetId?{assetId:record.linkedAssetId}:{},use,preferred,ranges};
          return ranges.length?[{record,explicit,order,exact,item}]:[];
        });
      });
    }).sort((a,b)=>Number(b.item.preferred)-Number(a.item.preferred)||Number(b.explicit)-Number(a.explicit)||
      a.order-b.order||Number(b.exact)-Number(a.exact)||b.record.created-a.record.created||a.record.id.localeCompare(b.record.id));
    // A new preference displaces only the overlapping milliseconds. The older
    // picture is still a valid ordinary fallback there and preferred elsewhere.
    let claimed:TimeRange[]=[];
    const ranked=matches.flatMap(m=>{
      if(!m.item.preferred||m.item.use!=='art')return [m];
      const ranges=subtractRanges(m.item.ranges,claimed);
      const ordinary=subtractRanges(m.item.ranges,ranges);
      claimed=mergeRanges([...claimed,...ranges]);
      return [...ranges.length?[{...m,item:{...m.item,ranges}}]:[],
        ...ordinary.length?[{...m,item:{...m.item,preferred:false,ranges:ordinary}}]:[]];
    }).sort((a,b)=>Number(b.item.preferred)-Number(a.item.preferred));
    const art=ranked.map(m=>m.item);
    const illustrations=ranked.filter(m=>m.item.use==='art');
    function frame(role:'first'|'last',at:number) {
      const eligible=art.filter(item=>item.ranges.some(r=>r.startMs<=at&&at<r.endMs));
      return (eligible.find(item=>item.use===role)??eligible.find(item=>item.use==='art'))?.recordId;
    }
    const artRefs=map.artRefs?.[shotId];
    const refs=new Map(illustrations.map(({record})=>[record.id,record.bindingVersion??0]));
    if(artRefs?.mode==='none'||artRefs?.mode==='pinned'){
      refs.clear();
      if(artRefs.mode==='pinned')for(const id of artRefs.recordIds??[]){
        const version=referenceVersions.get(id);
        if(version!==undefined)refs.set(id,version);
      }
    }else if(artRefs?.mode==='follow-preferred'){
      let remaining=ranges;
      refs.clear();
      for(const {record,item} of illustrations){
        const next=subtractRanges(remaining,item.ranges);
        if(JSON.stringify(next)!==JSON.stringify(remaining))refs.set(record.id,record.bindingVersion??0);
        remaining=next;
        if(!remaining.length)break;
      }
    }
    return {groupId,shotId,spans,ranges,cuts,art,...artRefs?{artRefs}:{},preferredArtId:illustrations[0]?.record.id,
      firstFrameId:ranges.length?frame('first',ranges[0]!.startMs):undefined,
      lastFrameId:ranges.length?frame('last',ranges.at(-1)!.endMs-1):undefined,
      scriptRefs:[...refs].slice(0,maxArtReferences).map(([recordId,version])=>({recordId,version})),
      coverage:{
        art:coverage(ranges,illustrations.flatMap(m=>m.item.ranges)),
        h3:coverage(ranges,cuts.flatMap(c=>c.sourceRanges??[])),
      }};
  }).sort((a,b)=>(a.ranges[0]?.startMs??Infinity)-(b.ranges[0]?.startMs??Infinity));
  const ranges=mergeRanges(beats.map(b=>({startMs:b.startMs,endMs:b.startMs+b.durationMs})));
  return {shots,coverage:{ranges,
    grouped:coverage(ranges,shots.flatMap(s=>s.groupId===undefined?[]:s.ranges)),
    art:coverage(ranges,shots.flatMap(s=>s.coverage.art.covered)),
    h3:coverage(ranges,shots.flatMap(s=>s.coverage.h3.covered)),
  }};
}

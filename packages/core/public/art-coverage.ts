import {isArtSequenceSlot,type ArtBinding,type ArtRecord,type ArtSequenceSlot} from './art.ts';
import type {ScreenplayAct,ScreenplayH3Clip,ScriptBeat} from './screenplay.ts';
import type {Asset,MediaScope} from './video.ts';
import {absoluteSpans,type BeatSpan} from './shot-groups.ts';

type Picture=ArtRecord|Asset;
type Clips=ReadonlyMap<string,ScreenplayH3Clip>;
type Window=Pick<ScriptBeat,'startMs'|'durationMs'>;
type Owner=Pick<MediaScope,'sessionId'|'partition'>;
type Context={messageId:number;revision:number;sourceDigest?:string;beats?:readonly ScriptBeat[];clips?:Clips};
export const covers=(w:Window|Pick<ArtSequenceSlot,'startMs'|'endMs'>,ms:number)=>
  w.startMs<=ms&&ms<('endMs' in w?w.endMs:w.startMs+w.durationMs);
const intersects=(a:Window,b:Window)=>a.startMs<b.startMs+b.durationMs&&b.startMs<a.startMs+a.durationMs;
const legacy=(p:Picture)=>!p.sequence&&!p.origin&&!p.bindingVersion;
const time=(p:Picture)=>p.atMs??0;
const created=(p:Picture)=>p.created??0;
const receipt=(p:Picture)=>'kind' in p?p.id:p.artId??p.id;
const recent=(a:Picture,b:Picture)=>created(b)-created(a)||receipt(a).localeCompare(receipt(b))||a.id.localeCompare(b.id);

export function artFeedVersion(records:readonly ArtRecord[]){
  return JSON.stringify(records.map(r=>[r.id,r.status,r.hasImage,r.bindingVersion??0,r.candidate,r.preferred,r.sequence]));
}

/** Keep immutable render metadata separate from the user's effective coverage. */
export function projectBinding<T extends Picture>(picture:T,binding:ArtBinding):T|undefined{
  const slot=picture.originalSequence??picture.sequence;
  if(binding.sequence&&(!slot||!isArtSequenceSlot(binding.sequence)||
    (['sequenceId','slotIndex','slotCount','startMs','endMs','weight'] as const).some(k=>slot[k]!==binding.sequence![k])))return;
  const sameSequenceBeats=slot&&isArtSequenceSlot(slot)&&binding.atMs===slot.startMs&&
    picture.beatIds?.length===binding.beatIds.length&&!picture.beatIds.some(id=>!binding.beatIds.includes(id));
  if(binding.sequence&&!sameSequenceBeats)return;
  if(slot&&!isArtSequenceSlot(slot))return;
  if(binding.recordId!==('kind' in picture?picture.id:picture.artId)||binding.revision!==picture.revision||
    !Number.isSafeInteger(binding.version)||binding.version<0||binding.version<(picture.bindingVersion??0)||
    !binding.beatIds.length||new Set(binding.beatIds).size!==binding.beatIds.length||
    !Number.isSafeInteger(binding.atMs)||binding.atMs<0)return;
  // A v0 binding only describes a receipt. It cannot promote an audition frame.
  if(!binding.version)return {...picture};
  const projected={...picture,beatIds:binding.beatIds.slice(),atMs:binding.atMs,
    bindingVersion:binding.version,preferred:!!binding.preferred};
  if(picture.clipKey)projected.originalClipKey??=picture.clipKey;
  if(picture.frameRole)projected.originalFrameRole??=picture.frameRole;
  if(slot)projected.originalSequence=slot;
  delete projected.frameRole;
  delete projected.clipKey;
  delete projected.sequence;
  delete projected.spans;
  delete projected.preferredSpans;
  if(binding.clipKey)projected.clipKey=binding.clipKey;
  else{
    delete projected.shotIndex;
    if(projected.origin&&projected.origin!=='beats')projected.origin='beats';
  }
  if(binding.sequence)projected.sequence=binding.sequence;
  if(binding.spans)projected.spans=binding.spans;
  if(binding.preferredSpans)projected.preferredSpans=binding.preferredSpans;
  if('kind' in projected){
    if(binding.adopted===false)projected.candidate=true;
    else if(projected.candidate)projected.candidate=false;
    // The current range is explicit even after returning to the same beat.
    delete projected.sourceShot;
  }
  return projected;
}

/** Feed records are already scoped by ArtHistory. Asset lists may include public uploads. */
export function inArtScope(p:Asset,owner?:Owner){
  return !owner||p.sessionId===owner.sessionId&&p.partition===owner.partition;
}
function valid(p:Picture,context:Context,beatIds?:ReadonlySet<string>){
  if(p.sequence!==undefined&&(!p.beatIds?.length||p.origin!=='beats'||p.clipKey||'kind' in p&&p.kind!=='script'||
    !isArtSequenceSlot(p.sequence)||p.atMs!==p.sequence.startMs))return false;
  if(("candidate" in p&&p.candidate)||p.messageId!==context.messageId||p.frameRole||p.origin==='single'||
    p.sourceDigest&&context.sourceDigest&&p.sourceDigest!==context.sourceDigest||
    p.atMs!==undefined&&(!Number.isSafeInteger(p.atMs)||p.atMs<0)||
    p.bindingVersion!==undefined&&(!Number.isSafeInteger(p.bindingVersion)||p.bindingVersion<0))return false;
  if('kind' in p){
    if(p.status!=='succeeded'||!p.hasImage)return false;
    if(p.kind==='body')return p.revision===undefined||p.revision===context.revision;
  }else if(!p.artId||!p.mime.startsWith('image/')||!(p.size>0))return false;
  if(context.revision<=0||p.revision!==context.revision)return false;
  if(p.clipKey&&context.clips&&!context.clips.has(p.clipKey))return false;
  if(!legacy(p)&&!p.beatIds?.length)return false;
  return !p.beatIds||(!beatIds||p.beatIds.every(id=>beatIds.has(id)))&&new Set(p.beatIds).size===p.beatIds.length;
}

/** Resolve only actual, named beats. A gap between two ranges must stay a gap. */
export function artIntervals(beats:readonly ScriptBeat[],ids:readonly string[]){
  const wanted=new Set(ids);
  const ranges:{startMs:number;endMs:number}[]=[];
  for(const b of beats.filter(b=>wanted.has(b.id)).sort((a,b)=>a.startMs-b.startMs)){
    const last=ranges.at(-1),endMs=b.startMs+b.durationMs;
    if(last&&last.endMs>=b.startMs)last.endMs=Math.max(last.endMs,endMs);
    else ranges.push({startMs:b.startMs,endMs});
  }
  return ranges;
}

type ShotWindow=Window&Pick<ScreenplayH3Clip,'beatIds'>;
export function intersectsBeat(clip:ShotWindow,b:ScriptBeat){
  return clip.beatIds.includes(b.id)&&intersects(clip,b);
}
// Consecutive dialogue can contain pauses. Only a sequence spans these gaps.
export function withinSelection(slot:ArtSequenceSlot,ids:readonly string[],beats:readonly Pick<ScriptBeat,'id'|'startMs'|'durationMs'>[]){
  const wanted=new Set(ids);
  let start=Infinity,end=-Infinity,finished=false,count=0;
  const ordered=beats.some((b,i)=>i>0&&b.startMs<beats[i-1]!.startMs)?[...beats].sort((a,b)=>a.startMs-b.startMs):beats;
  for(const b of ordered){
    if(!wanted.has(b.id)){if(count)finished=true;continue;}
    if(finished)return false;
    count++;
    start=Math.min(start,b.startMs);
    end=Math.max(end,b.startMs+b.durationMs);
  }
  return count===ids.length&&count===wanted.size&&start+slot.slotIndex<=slot.startMs&&
    slot.endMs<=end-(slot.slotCount-1-slot.slotIndex);
}

function priority(item:Picture,exact:boolean,preferred:boolean){
  return preferred?-1:exact?0:item.sequence?1.5:2;
}
function localSpans(item:Picture):BeatSpan[]|undefined {
  return item.spans??('kind' in item?item.sourceShot?.spans:undefined);
}
export function selectionArt(records:readonly ArtRecord[],act:ScreenplayAct,clips:Clips,beatIds:readonly string[]){
  const known=new Set(act.content.beats.map(b=>b.id)),wanted=new Set(beatIds);
  const selected=act.content.beats.filter(b=>wanted.has(b.id));
  return records.filter(r=>r.kind==='script'&&valid(r,{...act,clips},known)&&
    (!r.sequence||withinSelection(r.sequence,r.beatIds!,act.content.beats))&&
    selected.some(b=>(!r.sequence||b.startMs<r.sequence.endMs&&b.startMs+b.durationMs>r.sequence.startMs)&&r.beatIds?.includes(b.id)&&
      (localSpans(r)?.some(s=>s.beatId===b.id&&s.fromMs<b.durationMs)??true)&&(!r.clipKey||intersectsBeat(clips.get(r.clipKey)!,b))));
}

/** Filter once per act. Rank each cut's candidates and both boundary slots from
 * the same intersections. Only old receipts may fall back to a point in time. */
export function artMatcher<T extends Picture>(items:readonly T[],act:ScreenplayAct,owner?:Owner){
  const byId=new Map(act.content.beats.map(b=>[b.id,b]));
  const known=new Set(byId.keys()),seen=new Set<string>();
  const validItems=items.filter(item=>{
    if('kind' in item?item.kind!=='script':!inArtScope(item,owner))return false;
    if(seen.has(item.id)||!valid(item,act,known)||item.sequence&&!withinSelection(item.sequence,item.beatIds!,act.content.beats))return false;
    seen.add(item.id);
    return true;
  });
  return (key:string,clip:ScreenplayH3Clip)=>{
    const beats=clip.beatIds.map(id=>byId.get(id)).filter((b):b is ScriptBeat=>!!b&&intersects(b,clip));
    const start=clip.startMs,end=start+clip.durationMs;
    const matches=validItems.flatMap(item=>{
      if(item.clipKey&&item.clipKey!==key)return [];
      const exact=item.clipKey===key;
      const fallback=legacy(item)&&(exact||item.atMs!==undefined&&covers(clip,item.atMs));
      if(!fallback&&!(item.sequence?clip.beatIds.some(id=>item.beatIds?.includes(id)):beats.some(b=>item.beatIds?.includes(b.id))))return [];
      const spans=localSpans(item);
      const ranges=(spans?absoluteSpans(beats,spans):item.sequence?[item.sequence]:artIntervals(beats,item.beatIds??[]))
        .filter(r=>r.startMs<end&&start<r.endMs);
      if(!ranges.length&&!fallback)return [];
      const span=ranges.reduce((n,r)=>n+Math.min(end,r.endMs)-Math.max(start,r.startMs),0);
      const preferred=item.preferred?(item.preferredSpans?absoluteSpans(beats,item.preferredSpans):ranges):[];
      return [{item,preferred,exact,span,ranges,fallback}];
    });
    function ranked(role?:'first'|'last'){
      const target=role==='last'?end-1:start;
      // A legacy point outside its named beats is a fallback, even if its
      // clip key matches. It cannot displace a slot covering this boundary.
      return matches.flatMap(m=>{
        if(!role||m.ranges.some(r=>covers(r,target))){
          const selected=m.preferred.some(r=>role?covers(r,target):r.startMs<end&&start<r.endMs);
          return [{...m,priority:m.span||m.exact?priority(m.item,m.exact,selected):3}];
        }
        return m.fallback?[{...m,priority:3}]:[];
      })
        .sort((a,b)=>Number(b.priority<0)-Number(a.priority<0)||
          (!role?Number(!!b.item.sequence)-Number(!!a.item.sequence):0)||
          (!role&&a.item.sequence&&b.item.sequence?a.item.sequence.startMs-b.item.sequence.startMs||
          a.item.sequence.slotIndex-b.item.sequence.slotIndex:0)||
          a.priority-b.priority||
          (a.item.sequence&&b.item.sequence?b.item.sequence.startMs-a.item.sequence.startMs:b.span-a.span)||
          Math.abs(time(a.item)-target)-Math.abs(time(b.item)-target)||recent(a.item,b.item))
        .map(m=>m.item);
    }
    return {candidates:ranked(),opening:ranked('first'),ending:ranked('last')};
  };
}

/** A caller without an act (legacy API) passes the currently active beat IDs. */
export function matchStill(records:readonly ArtRecord[],messageId:number,revision:number,ids:readonly string[],ms:number,
  context:Omit<Context,'messageId'|'revision'>={}){
  const {beats,clips}=context;
  const known=beats&&new Set(beats.map(b=>b.id));
  const active=new Set(beats?beats.filter(b=>covers(b,ms)).map(b=>b.id):ids);
  const live=clips&&new Set([...clips].filter(([,c])=>covers(c,ms)).map(([k])=>k));
  const scope={...context,messageId,revision};
  const candidates=records.flatMap(item=>{
    if(!valid(item,scope,known)||item.sequence&&!covers(item.sequence,ms))return [];
    if(item.kind==='body')return [{item,rank:5,phase:item.preferred?-1:0,distance:0}];
    const spans=localSpans(item);
    if(beats&&spans&&!absoluteSpans(beats,spans).some(r=>covers(r,ms)))return [];
    const exact=!!item.clipKey&&!!live?.has(item.clipKey);
    if(item.clipKey&&live&&!exact&&(!legacy(item)||live.size))return [];
    const shared=item.sequence&&beats?withinSelection(item.sequence,item.beatIds!,beats):item.beatIds?.some(id=>active.has(id)&&(!exact||clips!.get(item.clipKey!)!.beatIds.includes(id)));
    if(!shared&&(!legacy(item)||item.atMs===undefined||item.atMs>ms))return [];
    const preferred=!!item.preferred&&(!item.preferredSpans||
      (beats?absoluteSpans(beats,item.preferredSpans).some(r=>covers(r,ms)):item.preferredSpans.some(s=>active.has(s.beatId))));
    const rank=!shared?4:priority(item,exact,preferred);
    // Legacy boards select the latest elapsed key, then an untimed or upcoming one.
    const phase=item.atMs===undefined?1:item.atMs>ms?2:0;
    return [{item,rank,phase,distance:Math.abs(ms-time(item))}];
  });
  candidates.sort((a,b)=>a.rank-b.rank||a.phase-b.phase||a.distance-b.distance||recent(a.item,b.item));
  return candidates[0]?.item;
}

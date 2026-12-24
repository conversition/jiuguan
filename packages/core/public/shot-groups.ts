import type {ScreenplayH3Clip, ScriptBeat, ScriptMaterial} from './screenplay.ts';
import type {GroupEnvelope,ShotDelta,PromptFragment} from './prompt-envelope.ts';
export type {GroupEnvelope,ShotDelta,PromptFragment,Presence,StylePolicy} from './prompt-envelope.ts';

/** Half-open time in milliseconds. Only the beat-relative form is persisted. */
export interface TimeRange { startMs:number; endMs:number }
export interface BeatSpan { beatId:string; fromMs:number; toMs:number }

export interface StoryShot {
  shotId:string;
  order:number;
  spans:BeatSpan[];
  delta:ShotDelta;
  fragments?:PromptFragment[];
  derivedFrom?:string[];
}
export interface ShotGroup {
  groupId:string;
  title:string;
  order:number;
  revision:number;
  mode:'single'|'move'|'cuts';
  envelope:GroupEnvelope;
  shots:StoryShot[];
  /** Shared edits deferred while this shot has a finished illustration. */
  deferredFields?:Record<string,string[]>;
}
export interface ActiveCut {
  cutId:string;
  spans:BeatSpan[];
  source?:{materialId:string; clipIndex:number};
  derivedFrom?:string[];
}
export interface ShotArtBinding {
  bindingId:string;
  source:{recordId:string};
  targets:{groupId:string; shotId:string; spans?:BeatSpan[]}[];
  use:'art'|'first'|'last'|'still';
  preferred:boolean;
  version:number;
  /** Mirrored from the effective art feed until a shot is explicitly assigned. */
  legacy?:boolean;
  /** Preserve exact ungrouped coverage when an H3 source is replaced. */
  spans?:BeatSpan[];
}
export type ShotArtRefs={mode:'follow-preferred'|'pinned'|'none';recordIds?:string[]};
export interface ActShotMap {
  version:1;
  artRefs?:Record<string,ShotArtRefs>;
  cuts:ActiveCut[];
  artBindings:ShotArtBinding[];
  mapRevision:number;
  migrations?:{legacyCutKeys:Record<string,string>};
}

export function mergeRanges(ranges:readonly TimeRange[]):TimeRange[] {
  const result:TimeRange[]=[];
  for(const r of [...ranges].sort((a,b)=>a.startMs-b.startMs)){
    if(r.endMs<=r.startMs)continue;
    const last=result.at(-1);
    if(last&&last.endMs>=r.startMs)last.endMs=Math.max(last.endMs,r.endMs);
    else result.push({...r});
  }
  return result;
}

export function subtractRanges(ranges:readonly TimeRange[],covered:readonly TimeRange[]):TimeRange[] {
  const cover=mergeRanges(covered), result:TimeRange[]=[];
  let i=0;
  for(const {startMs,endMs} of mergeRanges(ranges)){
    let at=startMs;
    while(i<cover.length&&cover[i]!.endMs<=at)i++;
    for(let j=i;j<cover.length&&at<endMs;j++){
      const c=cover[j]!;
      if(c.startMs>=endMs)break;
      if(c.startMs>at)result.push({startMs:at,endMs:c.startMs});
      at=Math.max(at,c.endMs);
    }
    if(at<endMs)result.push({startMs:at,endMs});
  }
  return result;
}

export function spansForWindow(beats:readonly ScriptBeat[],window:TimeRange,ids?:readonly string[]):BeatSpan[] {
  const selected=ids&&new Set(ids);
  return beats.flatMap(b=>{
    if(selected&&!selected.has(b.id))return [];
    const fromMs=Math.max(0,window.startMs-b.startMs),toMs=Math.min(b.durationMs,window.endMs-b.startMs);
    return toMs>fromMs?[{beatId:b.id,fromMs,toMs}]:[];
  });
}

export function clipBeatSpans(beats:readonly ScriptBeat[],clip:Pick<ScreenplayH3Clip,'beatIds'|'startMs'|'durationMs'|'spans'>) {
  const timed=spansForWindow(beats,{startMs:clip.startMs,endMs:clip.startMs+clip.durationMs},clip.beatIds);
  return clip.spans?intersectSpans(timed,clip.spans):timed;
}

/** Deleted or shortened beats cannot spill into the next beat. Never overwrite
 * stored offsets here: a later undo may restore the original duration. */
export function absoluteSpans(beats:readonly ScriptBeat[],spans:readonly BeatSpan[]):TimeRange[] {
  const byId=new Map(beats.map(b=>[b.id,b]));
  return mergeRanges(spans.flatMap(s=>{
    const beat=byId.get(s.beatId);
    return beat?[{startMs:beat.startMs+Math.max(0,s.fromMs),endMs:beat.startMs+Math.min(s.toMs,beat.durationMs)}]:[];
  }));
}

export function intersectSpans(a:readonly BeatSpan[],b:readonly BeatSpan[]):BeatSpan[] {
  return a.flatMap(s=>b.flatMap(t=>{
    if(s.beatId!==t.beatId)return [];
    const fromMs=Math.max(s.fromMs,t.fromMs),toMs=Math.min(s.toMs,t.toMs);
    return toMs>fromMs?[{beatId:s.beatId,fromMs,toMs}]:[];
  }));
}

export function subtractSpans(spans:readonly BeatSpan[],covered:readonly BeatSpan[]):BeatSpan[] {
  return spans.flatMap(({beatId,fromMs,toMs})=>subtractRanges([{startMs:fromMs,endMs:toMs}],
    covered.filter(c=>c.beatId===beatId).map(c=>({startMs:c.fromMs,endMs:c.toMs})))
    .map(r=>({beatId,fromMs:r.startMs,toMs:r.endMs})));
}

/** Re-anchor an interval after splitting or joining beats at the same timecodes.
 * Supply only the replacement beats, so parallel lines remain independent. */
export function rebaseSpans(before:readonly ScriptBeat[],spans:readonly BeatSpan[],after:readonly ScriptBeat[]):BeatSpan[] {
  return absoluteSpans(before,spans).flatMap(window=>spansForWindow(after,window));
}

function divisions(start:number,end:number,count:number):TimeRange[] {
  if(!Number.isSafeInteger(count)||count<1||count>end-start)throw Error('screenplay-input-invalid');
  const at=(n:number)=>start+Math.round((end-start)*n/count);
  return Array.from({length:count},(_,i)=>({startMs:at(i),endMs:at(i+1)}));
}
export function splitBeatSpan(span:BeatSpan,count:number):BeatSpan[] {
  return divisions(span.fromMs,span.toMs,count).map(r=>({beatId:span.beatId,fromMs:r.startMs,toMs:r.endMs}));
}

/** Divide only the selected time. Pauses don't consume a slot, overlapping
 * dialogue and action advance the clock together. */
export function splitShotSpans(beats:readonly ScriptBeat[],spans:readonly BeatSpan[],count:number):BeatSpan[][] {
  if(spans.length===1)return splitBeatSpan(spans[0]!,count).map(s=>[s]);
  let length=0;
  const timeline=absoluteSpans(beats,spans).map(({startMs,endMs})=>{
    const offset=length;
    length+=endMs-startMs;
    return {offset,limit:length,shift:startMs-offset};
  });
  return divisions(0,length,count).map(slot=>timeline.flatMap(({offset,limit,shift})=>{
    const startMs=Math.max(slot.startMs,offset)+shift,endMs=Math.min(slot.endMs,limit)+shift;
    return startMs<endMs?intersectSpans(spans,spansForWindow(beats,{startMs,endMs})):[];
  }));
}

export const MAX_CUT_MS=15_000;

/** Start with one shot per independent beat. Parallel events share a window.
 * Give each additional shot to the longest remaining interval. */
export function layoutShots(beats:readonly ScriptBeat[],count?:number):BeatSpan[][] {
  const blocks:{start:number;end:number;beats:ScriptBeat[];parts:number}[]=[];
  for(const b of [...beats].sort((a,b)=>a.startMs-b.startMs)){
    const last=blocks.at(-1),end=b.startMs+b.durationMs;
    if(last&&last.end>b.startMs){
      last.beats.push(b);
      last.end=Math.max(last.end,end);
    }else blocks.push({start:b.startMs,end,beats:[b],parts:1});
  }
  if(!blocks.length)return [];
  if(count===undefined){
    for(const b of blocks)b.parts=Math.ceil((b.end-b.start)/MAX_CUT_MS);
  }else{
    const total=blocks.reduce((n,b)=>n+b.end-b.start,0);
    if(!Number.isSafeInteger(count)||count<1||count>total)throw Error('screenplay-input-invalid');
    if(count<blocks.length){
      const groups=Array.from({length:count},()=>[] as BeatSpan[]);
      blocks.forEach((b,i)=>groups[Math.floor(i*count/blocks.length)]!.push(...spansForWindow(b.beats,{startMs:b.start,endMs:b.end})));
      return groups;
    }
    for(let i=blocks.length;i<count;i++){
      const longest=blocks.reduce((a,b)=>(b.end-b.start)/b.parts>(a.end-a.start)/a.parts?b:a);
      longest.parts++;
    }
  }
  return blocks.flatMap(b=>divisions(b.start,b.end,b.parts).map(w=>spansForWindow(b.beats,w)));
}

/** A single story shot can require multiple execution windows. */
export function executionSpans(beats:readonly ScriptBeat[],spans:readonly BeatSpan[]):BeatSpan[][] {
  return absoluteSpans(beats,spans).flatMap(({startMs,endMs})=>
    divisions(startMs,endMs,Math.ceil((endMs-startMs)/MAX_CUT_MS))
      .map(w=>intersectSpans(spans,spansForWindow(beats,w))));
}

export function preferredH3Clips(materials:readonly ScriptMaterial[]) {
  const clips=new Map<string,ScreenplayH3Clip>();
  for(const row of materials)if(row.kind==='h3'&&row.match==='current'&&row.state==='ready'){
    if(row.activeClips)for(const {key,clip} of row.activeClips)clips.set(key,clip);
    else if(row.preferred)row.clips.forEach((clip,i)=>clips.set(row.id+':'+i,clip));
  }
  return clips;
}

import type {ArtSequenceSlot} from '../../../packages/core/public/art.ts';
import {covers,matchStill} from '../../../packages/core/public/art-coverage.ts';
import type {Media} from './ScreenplayMedia.tsx';
import type {BeatSelection} from '../../../packages/core/public/beat-selection.ts';
import { MAX_ACT_MS, byPerformanceTime, type ActContent, type ScriptBeat } from '../../../packages/core/public/screenplay.ts';

export const sequenceLabel=(s:ArtSequenceSlot)=>
  '序列 第 '+(s.slotIndex+1)+'/'+s.slotCount+' 镜 · ['+(s.startMs/1000).toFixed(3)+'–'+(s.endMs/1000).toFixed(3)+') 秒';

// Resolve the same winner as StageStill at every possible change of picture.
export function sequenceTrack(stage:Pick<Media,'records'|'messageId'|'revision'|'sourceDigest'|'clips'>,beats:ScriptBeat[],
  overrides:Pick<ScriptBeat,'startMs'|'durationMs'>[]=[]){
  const {records,messageId,revision,sourceDigest,clips}=stage;
  const points=new Set<number>();
  for(const r of records)if(r.sequence&&r.revision===revision&&r.messageId===messageId){
    points.add(r.sequence.startMs);points.add(r.sequence.endMs);
  }
  if(!points.size)return [];
  for(const b of [...beats,...(clips?.values()??[]),...overrides]){
    points.add(b.startMs);points.add(b.startMs+b.durationMs);
  }
  const times=[...points].sort((a,b)=>a-b);
  const spans:{id:string;sequence:ArtSequenceSlot;startMs:number;endMs:number}[]=[];
  for(let i=1;i<times.length;i++){
    const startMs=times[i-1]!,endMs=times[i]!;
    if(overrides.some(clip=>covers(clip,startMs)))continue;
    const r=matchStill(records,messageId,revision,[],startMs,{beats,clips,sourceDigest});
    if(!r?.sequence)continue;
    const prev=spans.at(-1);
    if(prev?.id===r.id&&prev.endMs===startMs)prev.endMs=endMs;
    else spans.push({id:r.id,sequence:r.sequence,startMs,endMs});
  }
  return spans;
}

export type Grip = 'move' | 'start' | 'end';
export const endMs = (b:ScriptBeat) => b.startMs+b.durationMs;
export function splitAt(beat:ScriptBeat, at:number, newId:string):[ScriptBeat,ScriptBeat] | null {
  const left = beat.text.slice(0,at).trimEnd(), right = beat.text.slice(at).trimStart();
  if (!left || !right || beat.durationMs<200 || /[\uD800-\uDBFF]$/u.test(left)) return null;
  const split = Math.max(100,Math.min(beat.durationMs-100,Math.round(beat.durationMs*at/beat.text.length/100)*100));
  return [{...beat,text:left,durationMs:split},
    {...beat,id:newId,text:right,startMs:beat.startMs+split,durationMs:beat.durationMs-split}];
}
export function retime(beat:ScriptBeat, grip:Grip, delta:number):ScriptBeat {
  if (!Number.isFinite(delta)) return beat;
  const step = Math.round(delta/100)*100;
  const end = endMs(beat);
  if (grip === 'move') return {...beat, startMs:Math.max(0,Math.min(MAX_ACT_MS-beat.durationMs,beat.startMs+step))};
  if (grip === 'start') {
    const startMs = Math.max(0,Math.min(end-100,beat.startMs+step));
    return {...beat, startMs, durationMs:end-startMs};
  }
  return {...beat,durationMs:Math.max(100,Math.min(MAX_ACT_MS-beat.startMs,beat.durationMs+step))};
}

export function trackLayout(beats:ScriptBeat[]) {
  const ends:number[][] = [[],[],[]];
  const clips = [...beats].sort(byPerformanceTime).map(beat => {
    const track = beat.kind === 'action' ? 0 : beat.kind === 'sound' ? 2 : 1;
    const rows = ends[track]!;
    let row = rows.findIndex(end => end<=beat.startMs);
    if (row<0) row = rows.length;
    rows[row] = endMs(beat);
    return {beat,track,row};
  });
  const heights = ends.map(rows => Math.max(1,rows.length));
  return {clips, heights};
}

// A single drag or accepted suggestion is one undo step. Adjacent typing in
// one field coalesces without merging independent edits to the same beat.
export type EditPosition = BeatSelection & {clock:number};
type Snapshot = {now:ActContent;position?:EditPosition};
export interface EditHistory extends Snapshot {
  past:Snapshot[];
  future:Snapshot[];
  field?:string;
}
function snapshot({now,position}:EditHistory):Snapshot {return {now,position};}
export function revised(history:EditHistory, next:ActContent, field?:string):EditHistory {
  return {past: field && field===history.field ? history.past : [...history.past.slice(-39),snapshot(history)],
    now:next, future:[], field};
}
export function undo(history:EditHistory):EditHistory {
  const prev=history.past.at(-1);
  return prev ? {...prev,past:history.past.slice(0,-1),future:[snapshot(history),...history.future]} : history;
}
export function redo(history:EditHistory):EditHistory {
  const next=history.future[0];
  return next ? {...next,past:[...history.past,snapshot(history)],future:history.future.slice(1)} : history;
}

import type {ScriptBeat, ScriptMaterial, ScriptSourceShot} from './screenplay.ts';

import {intersectSpans,type BeatSpan} from './shot-groups.ts';
export type ShotBindingV2={panel:number;groupId?:string;shotId?:string;spans?:BeatSpan[];first?:string;last?:string};
export type ShotBinding=ShotBindingV2 & {first:string;last:string};
export type DirectionMap={referenceId:string;bindings:ShotBinding[];beatGroups:string[][]};
export type HandoffCommand={
  action:'handoff';id:string;referenceId?:string;bindings:ShotBindingV2[];signature?:string;
};
export type HandoffReview={
  signature:string;already:boolean;targetId?:string;
  shots:{panel:number;beatIds:string[];startMs:number;durationMs:number;targetDurationMs?:number;summary:string;
    spans?:BeatSpan[];groupId?:string;shotId?:string}[];
  replaces:{id:string;beatIds:string[];summaries:string[]}[];
  uncovered:string[];previous:string[];parallel:string[];
};

export function boundBeats(beats:ScriptBeat[],binding:ShotBindingV2){
  if(binding.spans)return beats.filter(b=>binding.spans!.some(p=>p.beatId===b.id));
  const start=beats.findIndex(b=>b.id===binding.first);
  const end=beats.findIndex(b=>b.id===binding.last);
  return start<0||end<start?[]:beats.slice(start,end+1);
}

// Suggestions are editable. Keep concurrent action and speech together; never
// add an unselected intervening beat to a non-contiguous selection.
export function suggestBindings(beats:ScriptBeat[],shots:ScriptSourceShot[]):ShotBinding[]{
  if(!beats.length||!shots.length)return [];
  const groups:{first:string;last:string;end:number}[]=[];
  for(const b of beats){
    const group=groups.at(-1);
    if(group&&b.startMs<group.end){
      group.last=b.id;group.end=Math.max(group.end,b.startMs+b.durationMs);
    }else groups.push({first:b.id,last:b.id,end:b.startMs+b.durationMs});
  }
  return shots.map(({panel},i)=>{
    const lo=Math.floor(i*groups.length/shots.length);
    const hi=Math.max(lo,Math.floor((i+1)*groups.length/shots.length)-1);
    return {panel,first:groups[lo]!.first,last:groups[hi]!.last};
  });
}

export function directionText(shot:ScriptSourceShot){
  return [shot.summary,shot.camera&&'摄影 · '+shot.camera,shot.blocking&&'走位 · '+shot.blocking,
    shot.action&&'动作 · '+shot.action,shot.sound&&'声音 · '+shot.sound].filter(Boolean).join('\n');
}

export function mappedShots(row:ScriptMaterial,beats:ScriptBeat[],ids:string[],selection?:Omit<ShotBindingV2,'panel'>){
  const map=row.direction;
  if(!map||row.match!=='current'||row.state!=='ready')return [];
  const shots=row.items.find(item=>item.id===map.referenceId)?.shots;
  if(!shots)return [];
  const wanted=new Set(ids);
  return map.bindings.flatMap((binding,i)=>{
    if(selection?.shotId&&binding.shotId&&selection.shotId!==binding.shotId)return [];
    if(selection?.groupId&&!selection.shotId&&binding.groupId&&!binding.spans&&selection.groupId!==binding.groupId)return [];
    if(selection?.spans&&binding.spans&&!intersectSpans(selection.spans,binding.spans).length)return [];
    const shot=shots.find(s=>s.panel===binding.panel);
    const linked=map.beatGroups[i];
    if(!linked||!linked.some(id=>wanted.has(id))||linked.some(id=>!row.beatIds.includes(id)))return [];
    return shot&&boundBeats(beats,binding).every((b,n)=>linked[n]===b.id)?[shot]:[];
  });
}

import {byPerformanceTime, type ScriptBeat} from './screenplay.ts';

export interface BeatSelection {
  focusedBeatId: string;
  selectedBeatIds: string[];
  anchorBeatId?: string;
}
export interface ResolvedSelection {
  beats: ScriptBeat[];
  beatIds: string[];
  groups: ScriptBeat[][];
  contiguous: boolean;
  startMs: number;
  endMs: number;
  coveredMs: number;
}

/** Project onto displayed order. Callers accepting untrusted IDs must also
 * check cardinality. Text groups and the union of time intervals differ. */
export function resolveSelection(beats: readonly ScriptBeat[], ids: readonly string[]): ResolvedSelection {
  const wanted = new Set(ids);
  const groups: ScriptBeat[][] = [];
  let group: ScriptBeat[] | undefined;
  let endMs = 0, coveredMs = 0;
  for (const beat of [...beats].sort(byPerformanceTime)) {
    if (!wanted.has(beat.id)) {
      group = undefined;
      continue;
    }
    if (!group) groups.push(group = []);
    group.push(beat);
    const end = beat.startMs + beat.durationMs;
    coveredMs += Math.max(0, end - Math.max(endMs, beat.startMs));
    endMs = Math.max(endMs, end);
  }
  const selected = groups.flat();
  return {beats:selected, beatIds:selected.map(b=>b.id), groups, contiguous:groups.length===1,
    startMs:selected[0]?.startMs??0, endMs, coveredMs};
}

export function selectionLabel(ordered: readonly ScriptBeat[], selection: ResolvedSelection) {
  const numbers = new Map(ordered.map((b,i)=>[b.id,i+1]));
  const ranges = selection.groups.map(g => g.length===1 ? numbers.get(g[0]!.id)
    : numbers.get(g[0]!.id)+'–'+numbers.get(g.at(-1)!.id));
  return ranges.length ? '第 '+ranges.join('、')+' 段' : '未选段落';
}

export function beatRange(ordered: readonly ScriptBeat[], from:string, to:string) {
  const a=ordered.findIndex(b=>b.id===from), b=ordered.findIndex(b=>b.id===to);
  return a<0||b<0 ? [] : ordered.slice(Math.min(a,b),Math.max(a,b)+1).map(v=>v.id);
}

export function selectBeat(ordered: readonly ScriptBeat[], state:BeatSelection, id:string,
  modifiers:{shiftKey?:boolean;ctrlKey?:boolean;metaKey?:boolean}={}):BeatSelection {
  const selected=new Set(state.selectedBeatIds);
  const anchor=state.anchorBeatId??state.focusedBeatId;
  if(modifiers.shiftKey) {
    if(!modifiers.ctrlKey&&!modifiers.metaKey)selected.clear();
    for(const v of beatRange(ordered,anchor,id))selected.add(v);
  } else if(selected.has(id))selected.delete(id);
  else selected.add(id);
  return {...state,anchorBeatId:modifiers.shiftKey?anchor:id,selectedBeatIds:ordered.filter(b=>selected.has(b.id)).map(b=>b.id)};
}

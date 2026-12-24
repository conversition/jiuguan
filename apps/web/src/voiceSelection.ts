import {byPerformanceTime, type ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import type {ScoreLine} from '../../../packages/core/public/voice-performance.ts';

export interface VoiceTarget {
  beatIds: string[];
  recordId?: string;
  clipKey?: string;
}

/** Jobs and receipts use the full spoken order. A selection only chooses
 * positions in that order, including when dialogue and actions overlap. */
export function voiceSelection(beats:readonly ScriptBeat[], beatIds:readonly string[]) {
  const lines=beats.filter(b=>b.kind==='dialogue'||b.kind==='narration').sort(byPerformanceTime);
  const selected=new Set(beatIds);
  const indices=lines.flatMap((b,i)=>selected.has(b.id)?[i]:[]);
  return {lines, indices, first:indices[0]??-1};
}

export function missingVoiceIndices(lines:readonly ScriptBeat[], chosen:readonly ScoreLine[], indices?:readonly number[]){
  const saved=new Set(chosen.map(line=>line.beatId));
  return (indices??lines.map((_,i)=>i)).filter(i=>!saved.has(lines[i]!.id));
}

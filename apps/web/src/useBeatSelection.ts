import {useState, type KeyboardEvent} from 'react';
import {beatRange, resolveSelection, selectBeat, selectionLabel, type BeatSelection} from '../../../packages/core/public/beat-selection.ts';
import type {ScriptBeat} from '../../../packages/core/public/screenplay.ts';

type Modifiers = {ctrlKey?:boolean;metaKey?:boolean;shiftKey?:boolean};

export function useBeatSelection(ordered:ScriptBeat[], locked:boolean) {
  const [state,restore]=useState<BeatSelection>({focusedBeatId:'',selectedBeatIds:[]});
  const [previewBeatIds,preview]=useState<string[]>([]);
  const focusedBeatId=ordered.find(b=>b.id===state.focusedBeatId)?.id??ordered[0]?.id??'';
  const explicit=resolveSelection(ordered,state.selectedBeatIds);
  const selection=explicit.beats.length?explicit:resolveSelection(ordered,[focusedBeatId]);
  const selectedBeatIds=explicit.beatIds;
  const snapshot={focusedBeatId,selectedBeatIds,anchorBeatId:state.anchorBeatId};
  function focus(id:string) {
    restore(s=>({...s,focusedBeatId:id,anchorBeatId:s.selectedBeatIds.length?s.anchorBeatId:id}));
  }
  function replace(ids:string[],anchor=ids[0]){
    if(!locked)restore(s=>({...s,selectedBeatIds:ids,anchorBeatId:anchor}));
  }
  function toggle(id:string,event:Modifiers={}){
    if(!locked)restore(s=>selectBeat(ordered,s,id,event));
  }
  function range(from:string,to:string){replace(beatRange(ordered,from,to),from);}
  function escape(e:KeyboardEvent) {
    if(e.key!=='Escape'||e.defaultPrevented||e.nativeEvent.isComposing||locked||!selectedBeatIds.length)return;
    const el=e.target as HTMLElement;
    if(el.isContentEditable||el.closest('textarea,select,input:not([type="checkbox"]),dialog,[role="dialog"]')||
      el.ownerDocument.querySelector('dialog[open],[aria-modal="true"]:not([hidden])'))return;
    e.preventDefault();e.stopPropagation();replace([]);
  }
  return {ordered,selection,label:selectionLabel(ordered,selection),snapshot,focusedBeatId,selectedBeatIds,
    previewBeatIds,preview,restore,focus,replace,range,toggle,escape,locked};
}
export type SelectionController=ReturnType<typeof useBeatSelection>;

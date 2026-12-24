import React,{useState} from 'react';
import type {SelectionController} from './useBeatSelection.ts';
import {seconds} from './ScriptTimeline.tsx';
import {ShotGroupBar} from './ShotGroupBar.tsx';

export function BeatSelectionBar({editor}:{editor:SelectionController}){
  const {ordered,focusedBeatId,selectedBeatIds,selection,label,locked,range,replace}=editor;
  const {beats,groups,coveredMs}=selection;
  const first=beats[0]!,last=beats.at(-1)!;
  const holes=ordered.indexOf(last)-ordered.indexOf(first)+1-beats.length;
  const [expanded,expand]=useState(false);
  const options=expanded&&ordered.map((b,i)=><option key={b.id} value={b.id}>{i+1} · {b.text.slice(0,18)}</option>);
  return <div className="sc-selection sc-row" aria-label="共享选区" role="group">
    <span role="status">{selectedBeatIds.length?'已选 ':'当前 '}{label} · {beats.length} 段
      {groups.length>1?' · '+groups.length+' 组':''} · {seconds(coveredMs)} 秒</span>
    {holes>0&&<button disabled={locked} aria-label={'补齐中间空白段，共 '+holes+' 段'} onClick={()=>range(first.id,last.id)}>补齐中间 {holes} 段</button>}
    <details onToggle={e=>expand(e.currentTarget.open)}>
      <summary>调整范围</summary>
      <div className="sc-row">
        <label>起点<select value={first.id} disabled={locked||holes>0} onChange={e=>range(e.target.value,last.id)}>{options}</select></label>
        <label>终点<select value={last.id} disabled={locked||holes>0} onChange={e=>range(first.id,e.target.value)}>{options}</select></label>
        {holes>0&&<small>离散选段请逐段勾选，或先补齐再调整范围。</small>}
      </div>
    </details>
    <button disabled={locked} onClick={()=>replace([focusedBeatId])}>仅当前段</button>
    <button title="Esc" disabled={locked||!selectedBeatIds.length} onClick={()=>replace([])}>清除选区</button>
    <ShotGroupBar editor={editor}/>
  </div>;
}

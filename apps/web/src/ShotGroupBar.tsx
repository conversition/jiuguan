import React,{useState} from 'react';
import {mergeRanges,type ShotGroup,type TimeRange} from '../../../packages/core/public/shot-groups.ts';
import type {SelectionController} from './useBeatSelection.ts';
import {useShots} from './useShotWorkspace.ts';

export const shotDuration=(ranges:TimeRange[])=>mergeRanges(ranges).reduce((sum,r)=>sum+r.endMs-r.startMs,0);
export const groupMode={single:'一镜一组',move:'连镜推进组',cuts:'组内切镜'};

export function ShotGroupBar({editor}:{editor:SelectionController}){
  const {activeGroup,activeShotId,groups,patch,create,projection,busy}=useShots();
  const [mode,setMode]=useState<ShotGroup['mode']>('move');
  const [count,change]=useState('');
  const [picked,pick]=useState('');
  const group=groups.find(g=>g.groupId===picked)??activeGroup??groups.at(-1);
  const ids=editor.selection.beatIds;
  const owned=new Set(group?.shots.flatMap(s=>s.spans.map(p=>p.beatId)));
  const add=ids.filter(id=>!owned.has(id)),remove=ids.filter(id=>owned.has(id));
  const locked=editor.locked||busy;
  const at=group?.shots.findIndex(s=>s.shotId===activeShotId)??-1;
  const beat=editor.focusedBeatId;
  const splitAtBeat=owned.has(beat)&&editor.ordered.slice(0,editor.ordered.findIndex(b=>b.id===beat)).some(b=>owned.has(b.id));
  const update=async(body:object)=>{
    if(group&&await patch(group.groupId,{...body}))pick('');
  };
  async function make(){
    if(await create({beatIds:ids,mode,...mode==='move'&&count?{shotCount:Number(count)}:{}})){
      pick('');editor.replace([]);
    }
  }
  if(!projection)return null;
  return <div className="sg-controls sc-row" aria-label="镜头组操作" role="group">
    <select aria-label="建组模式" value={mode} onChange={e=>setMode(e.target.value as ShotGroup['mode'])}>
      <option value="single">一镜一组</option><option value="move">连镜推进组</option>
    </select>
    {mode==='move'&&<input aria-label="连镜数量，留空自动切分" placeholder="自动镜数" type="number" min={1}
      value={count} onChange={e=>change(e.target.value)}/>}
    <button type="button" className="sc-primary" disabled={locked||!ids.length||!!(mode==='move'&&count&&
      (!Number.isSafeInteger(Number(count))||Number(count)<1||Number(count)>editor.selection.coveredMs))}
      onClick={()=>void make()}>划为一个镜头组</button>
    {group&&<details>
      <summary>调整组 · {group.title}</summary>
      <div className="sc-row">
        <select aria-label="操作目标组" value={group.groupId} onChange={e=>pick(e.target.value)}>
          {groups.map(g=><option key={g.groupId} value={g.groupId}>{g.title}</option>)}
        </select>
        <button disabled={locked||!add.length} onClick={()=>void update({action:'add-beats',beatIds:add})}>并入当前组</button>
        <button disabled={locked||!remove.length} onClick={()=>void update(remove.length===owned.size?
          {action:'delete'}:{action:'remove-beats',beatIds:remove})}>移出选段</button>
        <button disabled={locked||at<=0&&!splitAtBeat} onClick={()=>void update({action:'split',
          ...(at>0?{atShotId:activeShotId}:{beatId:beat}),title:group.title+' · 续'})}>从此处拆组</button>
        <button disabled={locked||at<0} onClick={()=>void update({action:'split-shot',shotId:activeShotId,count:2})}>本镜拆为两镜</button>
        <button disabled={locked||group.order===0} onClick={()=>void update({action:'inherit'})}>继承前组片场</button>
        {[-1,1].map(offset=>{
          const neighbor=groups[group.order+offset];
          return neighbor&&<button key={offset} disabled={locked} onClick={()=>void update({action:'merge',groupId:neighbor.groupId})}>
            合并{offset<0?'上一':'下一'}组 · {neighbor.title}</button>;
        })}
      </div>
    </details>}
  </div>;
}

export function ShotFeedback(){
  const {notice,dismiss,busy,refresh,projection,go}=useShots();
  const coverage=projection?.coverage;
  if(!notice&&!coverage)return null;
  const total=coverage&&shotDuration(coverage.ranges);
  return <div className="sg-status sc-row">
    {!!total&&coverage&&(['grouped','h3','art'] as const).map(key=>{
      const {gaps,covered}=coverage[key],label={grouped:'分组',h3:'分镜',art:'配图'}[key];
      return <button key={key} disabled={!gaps.length} title={gaps.map(r=>r.startMs/1000+'–'+r.endMs/1000+' 秒').join('、')||'完整覆盖'}
        onClick={()=>go({atMs:gaps[0]!.startMs},key==='h3'?'h3':key==='art'?'art':undefined)}>
        {label} {Math.floor(100*shotDuration(covered)/total)}%{gaps.length?' · 缺 '+shotDuration(gaps)/1000+'s':''}
      </button>;
    })}
    {notice&&<>
      <span role="status">{notice.text}</span>
      {notice.action&&<button disabled={busy} onClick={notice.run}>{notice.action}</button>}
      {notice.retry&&<button disabled={busy} onClick={()=>void refresh()}>刷新镜头</button>}
      <button aria-label="关闭同步提示" onClick={dismiss}>×</button>
    </>}
  </div>;
}

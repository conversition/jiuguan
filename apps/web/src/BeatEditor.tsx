import React,{useEffect,useRef,useState} from 'react';
import {MAX_ACT_MS,type ActContent,type ScriptBeat,type ScriptMaterial,type ProposalResult,type ScreenplayEditMode} from '../../../packages/core/public/screenplay.ts';
import {directionText,mappedShots} from '../../../packages/core/public/screenplay-handoff.ts';
import {estimateSelectionBatches,reflowConflicts} from '../../../packages/core/public/screenplay-selection.ts';
import {resolveSelection,selectionLabel} from '../../../packages/core/public/beat-selection.ts';
import type {ArtRecord} from '../../../packages/core/public/art.ts';
import type {VoiceScore} from '../../../packages/core/public/voice-performance.ts';
import {endMs,splitAt} from './screenplayTiming.ts';
import {seconds,timecode} from './ScriptTimeline.tsx';
import type {SelectionController} from './useBeatSelection.ts';

const kinds = {action:'动作', dialogue:'对白', narration:'旁白', sound:'音效'};
type Props={
  editor:SelectionController;target:ScriptBeat;now:ActContent;original:ActContent;dirty:boolean;names:string[];rows:ScriptMaterial[];
  records:ArtRecord[];score?:VoiceScore;invalid:boolean;proposing:boolean;proposal?:ProposalResult;
  stage:'beat'|'act';setStage:(stage:'beat'|'act')=>void;instruction:string;write:(s:string)=>void;
  mode:ScreenplayEditMode;setMode:(mode:ScreenplayEditMode)=>void;
  edit:(next:ActContent)=>void;patch:(b:ScriptBeat,field?:string)=>void;select:(b:ScriptBeat)=>void;
  finishTyping:()=>void;report:(s:string)=>void;propose:()=>void;cancel:()=>void;
  accept:()=>void;reject:()=>void;openScript:(id?:string)=>void;openArt:()=>void;
};

function Proposal({proposal,original,stage,target,editor,accept,reject,rows,records,score}:Props & {proposal:ProposalResult}){
  const {candidate,changeSummary:summary}=proposal;
  const {ordered}=editor;
  const before=resolveSelection(ordered,summary?.originalBeatIds??(stage==='beat'?[target.id]:ordered.map(b=>b.id)));
  const after=resolveSelection(candidate.beats,summary?.replacementBeatIds??(stage==='beat'?[target.id]:candidate.beats.map(b=>b.id)));
  const affected=new Set(summary?.shiftedBeatIds);
  const next=new Map(candidate.beats.map(b=>[b.id,b]));
  for(const old of original.beats){
    const b=next.get(old.id);
    if(!b||b.text!==old.text||b.cue!==old.cue||b.kind!==old.kind||b.speaker!==old.speaker||
      b.startMs!==old.startMs||b.durationMs!==old.durationMs)affected.add(old.id);
  }
  const touches=(id:string)=>affected.has(id);
  const shots=rows.filter(r=>r.preferred&&r.match==='current'&&(candidate.heading!==original.heading||r.beatIds.some(touches))).length;
  const pictures=records.filter(r=>r.beatIds?.some(touches)).length;
  const delta=summary?.deltaMs??0;
  const duration=before.endMs-before.startMs;
  const newDuration=summary?.mode==='reflow'?duration+delta:after.endMs-after.startMs;
  const line=(b?:ScriptBeat)=>b?<p><b>{timecode(b.startMs)} · {seconds(b.durationMs)} 秒　{b.speaker||kinds[b.kind]}</b>
    <br/>{b.cue&&'（'+b.cue+'）'}{b.text}</p>:<p>—</p>;
  return <>
    <h3>{stage==='act'?'整幕改编':summary?.mode==='reflow'?'AI 局部重排':'保留段落'} · {selectionLabel(ordered,before)}</h3>
    <p>{before.beats.length} 段 → {after.beats.length} 段 · {seconds(duration)} 秒 → {seconds(newDuration)} 秒</p>
    {!!delta&&<p>后续 {summary?.shiftedBeatIds.length} 段整体{delta>0?'后移':'前移'} {seconds(Math.abs(delta))} 秒</p>}
    <p>保存后需核对涉及的 {shots} 份分镜定稿、{pictures} 张配图{score?'、'+score.lines.filter(l=>touches(l.beatId)).length+' 句已选配音':'及对应配音'}。旧修订保留。</p>
    <div className="sc-row">
      <button className="sc-primary" onClick={accept}>采用到草稿</button>
      <button onClick={reject}>保留原稿</button>
    </div>
    {stage==='act'&&<h4>{candidate.heading}</h4>}
    <details open><summary>逐段差异 · 按顺序对照</summary>
      {Array.from({length:Math.max(before.beats.length,after.beats.length)},(_,i)=><section key={i} className="sc-diff">
        <h4>原段落 {before.beats[i]?ordered.indexOf(before.beats[i]!)+1:'· 新增'}</h4>{line(before.beats[i])}
        <h4>修改后</h4>{line(after.beats[i])}
      </section>)}
    </details>
  </>;
}

export function BeatEditor(props:Props) {
  const {editor,target,now,names,rows,invalid,proposing,proposal,stage,setStage,instruction,write,mode,setMode,
    edit,patch,select,finishTyping,report,propose,cancel,openScript,openArt}=props;
  const paragraph=useRef<HTMLTextAreaElement>(null);
  if(proposal)return <Proposal {...props} proposal={proposal}/>;
  const {locked,ordered,selection,selectedBeatIds}=editor;
  const {beats}=now;
  const annotations=props.dirty?[]:rows.flatMap(row=>{
    const panels=mappedShots(row,ordered,[target.id]);
    return panels.length?[{row,panels}]:[];
  });
  const batch=selectedBeatIds.length>0;
  const reflow=stage==='beat'&&mode==='reflow';
  const conflicts=reflow&&selection.contiguous?reflowConflicts(ordered,selection):[];
  const batches=stage==='beat'?estimateSelectionBatches(selection,mode):1;
  const ai=<div className="sc-ai">
    <div className="sc-row" role="group" aria-label="AI 修改范围">
      <button disabled={locked} aria-pressed={stage==='beat'} onClick={()=>setStage('beat')}>{batch?'已选 '+selectedBeatIds.length+' 段':'AI 改本段'}</button>
      <button disabled={locked} aria-pressed={stage==='act'} onClick={()=>setStage('act')}>AI 编整幕</button>
    </div>
    {stage==='beat'&&<>
      <div className="sc-row" role="group" aria-label="改写方式">
        <button disabled={locked} aria-pressed={!reflow} onClick={()=>setMode('polish')}>保留段落</button>
        <button disabled={locked||!selection.contiguous} aria-pressed={reflow} onClick={()=>setMode('reflow')}>重排节奏</button>
      </div>
      {!selection.contiguous&&<small>重排节奏需要连续选段。可先补齐中间空白段。</small>}
      {!!conflicts.length&&<small role="alert">第 {conflicts.map(b=>ordered.indexOf(b)+1).join('、')} 段与选段时间重叠，请一并勾选或调整时间。
        <button disabled={locked} onClick={()=>editor.replace([...selection.beatIds,...conflicts.map(b=>b.id)])}>纳入相关段落</button></small>}
      {batches>1&&<small role="alert">预计需 {batches} 批，单次改写超出预算。请缩小选区后分批操作。</small>}
    </>}
    <textarea aria-label="改写要求" value={instruction} maxLength={2000} disabled={locked} rows={3}
      onChange={e=>write(e.target.value)} placeholder={stage==='beat'?'如，让情绪逐渐递进，最后一句留出停顿':'如，保留对白，用可表演的动作代替心理描写'}/>
    <small>{stage==='act'?'发送本幕草稿，重新编排动作、对白与节奏。':reflow?'重排选段并平移后续段落，需重新核对分镜和配音。':
      batch?'发送选段、场景与相邻节选，只修改选段文字和表演。':'发送本段、场景标题及前后各一段节选。只改文字和表演。'}将调用当前 Provider 一次。</small>
    {proposing?<button onClick={cancel}>取消改稿</button>:
      <button className="sc-primary" disabled={locked||invalid||batches>1||reflow&&(!selection.contiguous||!!conflicts.length)||stage==='beat'&&!instruction.trim()}
        onClick={propose}>{stage==='act'?'生成整幕候选':batch?'AI 改写选中 '+selectedBeatIds.length+' 段':'生成本段候选'}</button>}
    <div className="sc-row">
      <button disabled={locked} onClick={()=>openScript()}>编写分镜 →</button>
      <button disabled={locked} onClick={openArt}>为选段配图 →</button>
    </div>
  </div>;
  return <>
    {batch&&ai}
    <div className="sc-row">
      <h3>段落 {ordered.indexOf(target)+1}</h3>
      <button disabled={locked || beats.length>=512 || endMs(target)+2000>MAX_ACT_MS} onClick={()=>{
        const b:ScriptBeat = {id:'new_'+Date.now().toString(36), text:'',kind:'action',speaker:'',cue:'',
          startMs:endMs(target),durationMs:2000};
        edit({...now,beats:[...ordered,b]});select(b);
      }}>＋ 添段</button>
      <button disabled={locked || beats.length<=1} onClick={()=>{
        const left = ordered.filter(b=>b!==target);
        edit({...now,beats:left});select(left[Math.min(ordered.indexOf(target),left.length-1)]!);
      }}>删段</button>
    </div>
    {annotations.map(({row,panels})=><details key={row.id+target.id} className="sc-direction" open>
      <summary>{row.kind==='creative'?'改编走位':'导演调度'} · {panels.length} 镜</summary>
      {panels.map(shot=><p key={shot.panel}><strong>镜 {shot.panel}　</strong>{directionText(shot)}</p>)}
      <button disabled={locked} onClick={()=>{openScript(row.id);}}>查看回填来源 ↗</button>
    </details>)}
    <fieldset disabled={locked} key={target.id} onBlur={()=>finishTyping()}>
      <div className="sc-row">
        <label>类型<select value={target.kind} onChange={e=>{
          const kind = e.target.value as ScriptBeat['kind'];patch({...target,kind,speaker:kind==='dialogue'?target.speaker:''});
        }}>{Object.entries(kinds).map(([key,title])=><option key={key} value={key}>{title}</option>)}</select></label>
        {target.kind==='dialogue' && <label>角色<input list="script-cast" maxLength={80} placeholder="角色名" value={target.speaker}
          onChange={e=>patch({...target,speaker:e.target.value},'speaker')}/></label>}
        <datalist id="script-cast">{Array.from(new Set([...names,...beats.map(b=>b.speaker).filter(Boolean)]))
          .map(name=><option key={name} value={name}/>)}</datalist>
        <TimeField label="开始（秒）" ms={target.startMs} min={0} max={MAX_ACT_MS-target.durationMs} change={startMs=>patch({...target,startMs})}/>
        <TimeField label="时长（秒）" ms={target.durationMs} min={100} max={MAX_ACT_MS-target.startMs} change={durationMs=>patch({...target,durationMs})}/>
      </div>
      <label>表演提示<input maxLength={300} value={target.cue} placeholder="如，压低声音，停顿半拍"
        onChange={e=>patch({...target,cue:e.target.value},'cue')}/></label>
      <label>{kinds[target.kind]}内容<textarea ref={paragraph} rows={4} value={target.text} maxLength={8000}
        onChange={e=>patch({...target,text:e.target.value},'text')}/></label>
      <button disabled={beats.length>=512} onClick={()=>{
        const pair = splitAt(target,paragraph.current?.selectionStart ?? 0,'split_'+Date.now().toString(36));
        if(!pair){ report('请把光标放在两段文字之间，原段时长至少为 0.2 秒。');return; }
        edit({...now,beats:beats.flatMap(b=>b===target?pair:[b])});select(pair[1]);
      }}>从光标处分段</button>
    </fieldset>
    {!batch&&ai}
  </>;
}

function TimeField({label,ms,min,max,change}:{label:string;ms:number;min:number;max:number;change:(ms:number)=>void}) {
  const [text,setText] = useState(seconds(ms));
  useEffect(()=>setText(seconds(ms)),[ms]);
  return <label>{label}<input type="number" inputMode="decimal" min={min/1000} max={max/1000} step="0.1"
    value={text} onChange={e=>setText(e.target.value)}
    onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();}}
    onBlur={()=>{
      const next = text.trim()?Math.round(Number(text)*1000):ms;
      const applied = Number.isFinite(next)? Math.max(min,Math.min(max,next)):ms;
      if(applied!==ms)change(applied);
      setText(seconds(applied));
    }}/></label>;
}

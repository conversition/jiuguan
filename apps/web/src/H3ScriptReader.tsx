import React, {useEffect, useRef, useState} from 'react';
import type {ScreenplayExample, ScreenplayH3Clip, ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import {authFetch} from './authClient.ts';
import {StageStill} from './ScreenplayMedia.tsx';
import {ShotPictures} from './BeatArtBadge.tsx';
import {Copy} from './Copy.tsx';
import {H3Revision,type RevisionTarget} from './H3Revision.tsx';
import './h3-script-reader.css';

const sec=(ms:number)=>String(ms/1000);
const number=(n:number)=>String(n+1).padStart(2,'0');
type Shot=NonNullable<ScreenplayH3Clip['shots']>[number];
type RevisionProps={revision?:RevisionTarget;editing?:boolean};

export {Copy};

export function H3ExampleButton() {
  const [show,setShow]=useState(false);
  return <>
    <button type="button" className="h3-example" title="用固定回复试跑《偏向你的伞》，不消耗额度" onClick={()=>setShow(true)}>试跑 H3 示例</button>
    {show && <ReaderDialog close={()=>setShow(false)}/>}
  </>;
}

export function H3Result({clip,onSeek,selected,beats,revision}:{
  clip:ScreenplayH3Clip;onSeek?:(shot:Shot)=>void;selected?:string;beats?:ScriptBeat[];revision?:RevisionTarget;
}) {
  const [show,setShow]=useState<'read'|'edit'>();
  return <>
    {clip.shots && <div className="sc-row h3-seek">
      {clip.shots.map((s,i)=><button key={s.startMs} disabled={!onSeek}
        aria-pressed={!!selected && s.beatIds.includes(selected)} onClick={()=>onSeek?.(s)}>
        镜 {number(i)} · {sec(s.startMs-clip.startMs)}s ↗
      </button>)}
    </div>}
    <p>{clip.summary}</p>{clip.sound && <p>声音 · {clip.sound}</p>}
    {beats&&(clip.shots?.length?clip.shots.map((s,i)=>
      <ShotPictures key={i} shot={{...s,cutId:clip.cutId}} label={'镜 '+number(i)}/>):<ShotPictures shot={clip}/>)}
    <div className="sc-row h3-commands">
      <button className="sc-primary" onClick={()=>setShow('read')}>查看分镜与成稿</button>
      {revision&&<button disabled={revision.disabled} onClick={()=>setShow('edit')}>AI 修改提示词</button>}
      <Copy text={clip.prompt} label="复制 H3 提示词"/>
    </div>
    <details><summary>展开完整英文提示词</summary><pre>{clip.prompt}</pre></details>
    {show && <ReaderDialog clip={clip} beats={beats} selected={selected} close={()=>setShow(undefined)}
      editing={show==='edit'} revision={revision&&{...revision,onApplied:(...args)=>{setShow(undefined);revision.onApplied(...args);}}}/>}
  </>;
}

// The example is isolated from the editor, including unsaved changes and
// drafts. Closing it cancels only its own read, never a generation in progress.
function ReaderDialog({clip,selected,close,beats,revision,editing}:RevisionProps&{
  clip?:ScreenplayH3Clip;selected?:string;close:()=>void;beats?:ScriptBeat[];
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const [example,setExample]=useState<ScreenplayExample>();
  const [error,setError]=useState(false);
  const [version,retry]=useState(0);
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  useEffect(()=>{
    if(clip)return;
    const c=new AbortController();
    setError(false);setExample(undefined);
    authFetch('/api/screenplay/examples/umbrella',{method:'GET',cache:'no-store',signal:c.signal}).then(async resp=>{
      if(!resp.ok)throw new Error();
      const data:ScreenplayExample=await resp.json();
      if(!data?.clip?.prompt || data.clip.shots?.length!==3 || !data.content?.beats?.length)throw new Error();
      if(!c.signal.aborted)setExample(data);
    }).catch(()=>{if(!c.signal.aborted)setError(true);});
    return ()=>c.abort();
  },[clip,version]);
  const film=clip ?? example?.clip;
  return <dialog className="h3-reader" aria-label="MiniMax H3 成稿" ref={ref}
    onCancel={e=>{e.preventDefault();close();}}>
    <div className="h3-head">
      <div className="h3-title">
        <small>MINIMAX H3　/　T2VA</small>
        <h2>{clip?'分镜与成稿':'偏向你的伞'}</h2>
      </div>
      <div className="h3-buttons">
        {film && <Copy text={film.prompt} label="复制整条提示词"/>}
        <button onClick={close}>关闭</button>
      </div>
    </div>
    {!clip && <div className="h3-notice">
      <span>本地模拟 · 固定模型回复，经酒馆校验和组装。无外部调用，不写入当前对话。</span>
      {(error || film) && <button onClick={()=>retry(n=>n+1)}>重新试跑</button>}
    </div>}
    {film ? <H3Reader clip={film} beats={clip?beats:example?.content.beats} example={!clip} selected={selected}
      revision={revision} editing={editing} close={close}/> :
      <p className="h3-state" role="status">{error?'示例试跑失败，请检查服务是否已更新。':'正在组装三镜脚本…'}</p>}
  </dialog>;
}

function excerpt(shot:Shot,beats:ScriptBeat[]) {
  return beats.filter(b=>shot.beatIds.includes(b.id)).map(b=>
    (b.speaker || '') + (b.cue?'（'+b.cue+'）':'') + (b.kind==='dialogue'?'「'+b.text+'」':b.text)).join('\n');
}

export function H3Reader({clip,beats,selected,example,revision,editing,close}:RevisionProps&{
  clip:ScreenplayH3Clip;beats?:ScriptBeat[];selected?:string;example?:boolean;close?:()=>void;
}) {
  const shots:Shot[]=clip.shots?.length?clip.shots: [{...clip,sound:clip.sound ?? ''}];
  const [at,go]=useState(()=>Math.max(0,shots.findIndex(s=>selected && s.beatIds.includes(selected))));
  const shot=shots[at]??shots[0]!;
  useEffect(()=>{go(Math.max(0,shots.findIndex(s=>selected && s.beatIds.includes(selected))));},[clip.prompt,selected]);
  const [all,expand]=useState(false);
  const [description,...audio]=clip.prompt.split(/\n\s*(?=(?:overall_soundscape|non_diegetic_music)\s*[:：])/iu);
  // A partially adopted clip keeps its original prompt and numbering, even
  // when the visible window starts midway through the second or third shot.
  const original=revision?.original.shots??shots;
  const indices=shots.map((s,i)=>{
    const index=original.findIndex(o=>o.startMs<=s.startMs&&s.startMs<o.startMs+o.durationMs&&
      s.beatIds.some(id=>o.beatIds.includes(id)));
    return index<0?i:index;
  });
  const parts=description!.replace(/^integrated_multimodal_description: /u,'').split(/\s+(?=\[Shot \d+\] At \d+:\d+\.\d{3},)/u);
  const full=all || parts.length!==original.length;
  return <div className="h3-content">
    <div className="h3-track" role="group" aria-label="切换镜头">
      {shots.map((s,i)=><button key={i} aria-pressed={at===i} style={{flexGrow:s.durationMs}}
        onClick={()=>{go(i);expand(false);}}>
        <b>镜 {number(i)}</b>
        <time>{sec(s.startMs-clip.startMs)}–{sec(s.startMs+s.durationMs-clip.startMs)}s</time>
      </button>)}
    </div>
    <div className="h3-meta">
      <span>{shots.length} 镜 · 一条提示词 · 目标 {sec(clip.targetDurationMs)} 秒</span>
      {clip.durationMs<clip.targetDurationMs && <span>剪辑保留前 {sec(clip.durationMs)} 秒</span>}
    </div>
    <div className="h3-sheets">
      <section className="h3-plan" key={at}>
        {!example && beats && <StageStill ids={shot.beatIds} ms={shot.startMs} beats={beats}/>}
        {!example && beats && <ShotPictures shot={{...shot,cutId:clip.cutId}} close={close}/>}
        {beats && <><h3>剧本原段</h3><blockquote>{excerpt(shot,beats)}</blockquote></>}
        <h3>镜 {number(at)}　画面与表演</h3>
        <p>{shot.summary}</p>
        <h3>声音设计</h3><p>{shot.sound || clip.sound || '见整片声音字段'}</p>
        {example && <details>
          <summary>分镜和改编怎么选？</summary>
          <p><b>选区导演</b>　选中让伞的片段，可拆成背跟中景、湿肩特写和阿澈的反应镜。</p>
          <p><b>改编创作</b>　比较整场戏的两种处理，如先让观众看见林岚让伞，或跟随阿澈的视线才发现她淋了雨。</p>
        </details>}
      </section>
      <section className="h3-output">
        <div className="h3-tabs" role="group" aria-label="提示词视图">
          {parts.length===original.length && <button aria-pressed={!full} onClick={()=>expand(false)}>镜 {number(at)} 提示词</button>}
          <button aria-pressed={full} onClick={()=>expand(true)}>完整成稿</button>
        </div>
        {revision&&indices.map((index,i)=><div hidden={i!==at} key={index}>
          <H3Revision target={revision} shot={index+1} initiallyOpen={editing}/>
        </div>)}
        <div className="h3-prompt" key={String(full)+at}>
          {full ? <pre>{clip.prompt}</pre> : <>
            <p>{parts[indices[at]??at]}</p>
            {audio.map(field=><p className="h3-audio" key={field}>{field}</p>)}
          </>}
        </div>
      </section>
    </div>
  </div>;
}

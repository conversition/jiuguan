import React,{useRef,useEffect} from 'react';
import {beatRange} from '../../../packages/core/public/beat-selection.ts';
import type {ScriptBeat,ScriptMaterial} from '../../../packages/core/public/screenplay.ts';
import {timecode} from './ScriptTimeline.tsx';
import type {SelectionController} from './useBeatSelection.ts';
import type {ActImage,ArtSource} from './useActArt.ts';
import {BeatArtBadge,ShotPoints} from './BeatArtBadge.tsx';
import {VideoContext} from './VideoDesk.tsx';
import {pictureLinks,type PictureLink} from './shotPictures.ts';
import {useShots} from './useShotWorkspace.ts';
import {groupMode,shotDuration} from './ShotGroupBar.tsx';
import type {ShotProjection} from '../../../packages/core/public/shot-projection.ts';

type Props={
  editor:SelectionController;clock:number;highlight?:string;timelineOnly:boolean;
  audition:(beat:ScriptBeat)=>void;marks:Map<string,ScriptMaterial>;openMark:(b:ScriptBeat,row:ScriptMaterial)=>void;
  source:ArtSource;images:ActImage[];openArt:(id:string)=>void;
};

// Capture on the checkbox column only. Recompute from the initial set when
// dragging backwards, including rows crossed between pointer events.
function useSweep(editor:SelectionController){
  const drag=useRef<{id:number;move:(y:number)=>void;stop:()=>void}>();
  useEffect(()=>()=>drag.current?.stop(),[]);
  function start(e:React.PointerEvent<HTMLButtonElement>,id:string){
    if(e.button!==0||editor.locked||drag.current)return;
    if(e.shiftKey||e.ctrlKey||e.metaKey){editor.toggle(id,e);return;}
    const page=e.currentTarget.closest<HTMLElement>('.sc-page')!;
    const boxes=Array.from(page.querySelectorAll<HTMLElement>('[data-check-beat]'));
    const initial=new Set(editor.selectedBeatIds),remove=initial.has(id);
    let y=e.clientY,last='',handle=0;
    function apply(to:string){
      if(last===to)return;
      last=to;
      const ids=new Set(initial);
      for(const key of beatRange(editor.ordered,id,to))remove?ids.delete(key):ids.add(key);
      editor.replace([...ids],id);
    }
    function scan(){
      const rect=page.getBoundingClientRect();
      const top=rect.top+(page.querySelector<HTMLElement>('.va-preview')?.offsetHeight??0);
      const delta=y<top+24?-10:y>rect.bottom-24?10:0;
      if(delta)page.scrollTop+=delta;
      const point=Math.max(top,Math.min(y,rect.bottom));
      const box=boxes.find(b=>b.getBoundingClientRect().bottom>=point)??boxes.at(-1);
      if(box)apply(box.dataset.checkBeat!);
      if(delta)handle=requestAnimationFrame(scan);
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    apply(id);
    drag.current={id:e.pointerId,move(next){y=next;cancelAnimationFrame(handle);scan();},
      stop(){cancelAnimationFrame(handle);drag.current=undefined;}};
  }
  function stop(e:React.PointerEvent){if(e.pointerId===drag.current?.id)drag.current.stop();}
  return (id:string)=>({
    onPointerDown:(e:React.PointerEvent<HTMLButtonElement>)=>start(e,id),
    onPointerMove:(e:React.PointerEvent)=>{if(e.pointerId===drag.current?.id)drag.current.move(e.clientY);},
    onPointerUp:stop,onPointerCancel:stop,onLostPointerCapture:stop,
    onClick:(e:React.MouseEvent)=>{if(!e.detail)editor.toggle(id,e);},
  });
}

export function ScriptPage({editor,clock,highlight,timelineOnly,audition,marks,openMark,source,images,openArt}:Props) {
  const sweep=useSweep(editor);
  const workspace=useShots();
  const {projection,groups,go,activeGroupId}=workspace;
  const desk=React.useContext(VideoContext);
  const [folded,fold]=React.useState<string[]>([]);
  const byBeat=new Map<string,PictureLink[]>();
  for(const image of desk?.pictures??pictureLinks(projection?.shots,images,desk,editor.ordered))for(const id of image.beatIds){
    if(!byBeat.has(id))byBeat.set(id,[]);
    byBeat.get(id)!.push(image);
  }
  const {ordered,focusedBeatId,selectedBeatIds,previewBeatIds,locked}=editor;
  const points=new Map<string,ShotProjection[]>();
  for(const s of projection?.shots??[])for(const id of new Set(s.spans.map(p=>p.beatId))){
    if(!points.has(id))points.set(id,[]);
    points.get(id)!.push(s);
  }
  const seen=new Set<string>();
  return <>{ordered.map((b,i)=>{
    const list=points.get(b.id)??[];
    const visible=list.filter(s=>!s.groupId||!folded.includes(s.groupId));
    const headers=groups.filter(g=>!seen.has(g.groupId)&&list.some(s=>s.groupId===g.groupId)).map(g=>{
      const id=g.groupId;
      seen.add(id);
      const closed=folded.includes(id);
      const ms=shotDuration(projection!.shots.filter(s=>s.groupId===id).flatMap(s=>s.ranges));
      return <div className="sg-heading" key={id} data-active={activeGroupId===id}>
        <button aria-expanded={!closed} aria-label={(closed?'展开':'折叠')+g.title}
          onClick={()=>fold(closed?folded.filter(k=>k!==id):[...folded,id])}>{closed?'▸':'▾'}</button>
        <button disabled={locked} onClick={()=>{fold(folded.filter(k=>k!==id));go({groupId:id});}}>
          <strong>G{String(g.order+1).padStart(2,'0')}　{g.title}</strong>
          <small>{groupMode[g.mode]} · {g.shots.length} 镜 · {ms/1000}s</small>
        </button>
      </div>;
    });
    if(list.length&&!visible.length)return <React.Fragment key={b.id}>{headers}</React.Fragment>;
    const checked=selectedBeatIds.includes(b.id);
    const mark=marks.get(b.id);
    const links=(byBeat.get(b.id)??[]).filter(item=>!item.ranges.length||
      item.ranges.some(r=>r.startMs<b.startMs+b.durationMs&&r.endMs>b.startMs));
    const pictures={workspace,source,open:openArt,preview:editor.preview,disabled:locked};
    const labeled=visible.filter(s=>s.groupId||visible.length>1&&links.some(l=>l.shotId===s.shotId));
    const other=links.filter(l=>!l.groupId&&!labeled.some(s=>s.shotId===l.shotId));
    const label=mark?.preferred?'已选':mark?.direction?'调度':mark?.kind==='h3'?'候选':'素材';
    return <React.Fragment key={b.id}>{headers}
    <div className="sc-entry" data-checked={checked} data-preview={previewBeatIds.includes(b.id)}>
      <button type="button" className="sc-check" role="checkbox" aria-checked={checked} aria-label={'勾选第 '+(i+1)+' 段'}
        title="勾选或拖动扫选，Shift 连选" disabled={locked} data-check-beat={b.id} {...sweep(b.id)}>
        <span aria-hidden="true">{checked?'✓':''}</span>{String(i+1).padStart(2,'0')}
      </button>
      <button className={'sc-line sc-'+b.kind} aria-pressed={!timelineOnly&&b.id===focusedBeatId}
        data-focus={!timelineOnly&&highlight===b.id} data-live={clock>=b.startMs&&clock<b.startMs+b.durationMs} aria-disabled={locked}
        onClick={e=>{if(e.shiftKey||e.ctrlKey||e.metaKey)editor.toggle(b.id,e);else audition(b);}}>
        <time>{timecode(b.startMs)}</time>
        <span>
          {b.kind!=='action'&&<strong>{b.kind==='dialogue'?b.speaker||'角色待定':b.kind==='sound'?'音效':'旁白'}</strong>}
          {b.cue&&<em>（{b.cue}）</em>}{b.text||'待填写'}
        </span>
      </button>
      {mark&&<button className="sc-mark" disabled={locked} aria-label={'查看第 '+(i+1)+' 段'+label}
        onClick={()=>openMark(b,mark)}>{label} ↗</button>}
      {!!labeled.length&&<ShotPoints {...pictures} shots={labeled} links={links}/>}
      {!!other.length&&<BeatArtBadge {...pictures} links={other}/>}
    </div></React.Fragment>;
  })}</>;
}

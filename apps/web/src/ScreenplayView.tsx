import React, {useEffect, useRef, useState} from 'react';
import { authFetch } from './authClient.ts';
import type { VoiceJob,VoicePartition } from './voiceClient.ts';
import { type ProposalResult, type ScreenplayEditMode, byPerformanceTime, sameActContent, type ActContent, type ScreenplayAct, type ScriptBeat, type ScriptMaterial } from '../../../packages/core/public/screenplay.ts';
import {useBeatSelection} from './useBeatSelection.ts';
import {BeatSelectionBar} from './BeatSelectionBar.tsx';
import {ShotContext,useShotWorkspace,type ShotLocation} from './useShotWorkspace.ts';
import {ShotGroupEditor} from './ShotGroupEditor.tsx';
import {ShotFeedback} from './ShotGroupBar.tsx';
import {flushVideoEdits} from './videoClient.ts';
import {ScriptPage} from './ScriptPage.tsx';
import {BeatEditor} from './BeatEditor.tsx';
import {ScriptArt} from './ScriptArt.tsx';
import {useActArt} from './useActArt.ts';
import {artStylesUrl,type ShotUpdate} from './artClient.ts';
import { type HandoffCommand, type HandoffReview } from '../../../packages/core/public/screenplay-handoff.ts';
import { finalClips, ScriptMaterials, type ScriptJump, type MaterialAction } from './ScriptMaterials.tsx';
import { H3ExampleButton } from './H3ScriptReader.tsx';
import { ScriptTimeline, seconds, timecode } from './ScriptTimeline.tsx';
import { endMs, redo, revised, undo, type EditPosition, type EditHistory } from './screenplayTiming.ts';
import {canManageMedia} from './AssetDrawer.tsx';
import {VideoDesk,VideoTools,VideoWorkspace,ProductionTools} from './VideoDesk.tsx';
import {readLayout,rememberLayout,resolveExportPosition,type ProductionTarget,type ProductionLayout,type GapTarget} from './productionNavigation.ts';
import {StageContext,StageStill,useStageMedia,QuickBinding,prepareRehearsal,runStage} from './ScreenplayMedia.tsx';
import {rehearsalBeats} from './novelSlice.ts';
import {scoreRequest,voiceScratch,voiceDraftKey} from './voiceScoreClient.ts';
import type {VoiceTarget} from './voiceSelection.ts';
import type {VoiceScore} from '../../../packages/core/public/voice-performance.ts';
import './screenplay.css';
const FilmEditor=React.lazy(()=>import('./FilmEditor.tsx'));
const ActOverview=React.lazy(()=>import('./ActOverview.tsx'));
const VoiceScoreDesk=React.lazy(()=>import('./VoiceScoreDesk.tsx'));
// A stale lazy chunk or a failed audio widget must not unmount the conversation.
class VoiceDeskBoundary extends React.Component<{children:React.ReactNode;title?:string},{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    return this.state.failed?<div className="sc-bar" role="alert">{this.props.title??'声音演绎'}暂时不可用，请返回段落编辑。已保存的剧本与对话仍可使用。</div>:this.props.children;
  }
}

export type ScriptReading = Omit<ScreenplayAct,'content'> & {round:number};
type Message = {serverId?:number; round:number; role:string; content:string};
const useStageEffect=typeof window==='undefined'?useEffect:React.useLayoutEffect;
type Stage = 'beat'|'act';
// Keep edits within this renderer only. Never serialize private dialogue to persistent browser storage.
type PendingEdit={now:ActContent;position:EditPosition;stage:Stage;mode:ScreenplayEditMode;instruction:string;candidate?:ProposalResult};
const localEdits=new Map<string,PendingEdit>();
const scopeOf=(session:string,partition:VoicePartition,act:ScreenplayAct)=>
  JSON.stringify([session,partition,act.messageId,act.sourceDigest,act.revision]);
type Props = {sessionId:string; partition:VoicePartition; active:boolean; messages:Message[]; jumpTo?:ScriptJump; productionTarget?:ProductionTarget; layoutKey?:string; onRead:(ref:ScriptReading)=>void};
const errors: Record<string,string> = {
  'rate-limited':'剧本操作较频繁，请稍后重试。',
  'concurrency-limited':'本设备的剧本任务较多，请稍后重试。',
  'screenplay-source-unavailable':'该轮缺少完整的已提交记录，或已重写。请切回正文核对。',
  'screenplay-busy':'本会话还有一份剧本正在改写，请稍后再试。',
  'screenplay-draft-unsupported':'未能从这轮正文安全地拆出剧本。原对话已保留。',
  'screenplay-stale':'原对话或剧本已更新。当前编辑仍保留，可复制后重新载入。',
  'screenplay-store-unavailable':'暂时无法读写剧本，请稍后重试。',
  'screenplay-input-invalid':'请检查场景、段落内容和时间，每幕最多 512 段。',
  'screenplay-reflow-overlap':'选段时间与未选段落重叠，请核对范围。',
  'screenplay-reflow-discontiguous':'重排节奏仅支持连续选段。',
  'screenplay-selection-too-large':'选段超过单次改写预算，请缩小范围后分批改写。',
  'screenplay-input-too-large':'这幕过长，请改用单段修改。',
  'screenplay-output-invalid':'AI 返回的剧本格式不完整，已保留原稿。',
  'screenplay-output-truncated':'AI 改稿被截断，已保留原稿。可以缩小改写范围。',
  'screenplay-content-filtered':'服务方拒绝了这次改写，已保留原稿。',
  'screenplay-model-unavailable':'模型暂时不可用，已保留原稿。请检查当前 Provider。',
  'screenplay-cancelled':'改稿已取消或超时，已保留原稿。',
  'screenplay-target-missing':'段落或素材已不存在，请重新载入本幕。',
  'screenplay-save-required':'请先保存本幕。',
  'screenplay-reference-changed':'参考方案已更改或失效，请刷新素材后重选。',
  'screenplay-production-busy':'整幕制作中，请先在制作总览暂停，再更换分镜。',
  'screenplay-handoff-changed':'其他窗口已更改关联或选片。请刷新分镜，重新核对替换范围。',
  'screenplay-history-unavailable':'原任务缺失或无法核实镜头。保留旧文本，可复制或用作选段参考。',
  'screenplay-binding-invalid':'请逐镜核对目标段落和镜头顺序。',
  'screenplay-handoff-invalid':'原提示词不符合 H3 成稿格式，保留为参考。',
  'screenplay-handoff-overlap':'目标时段交叉或倒序。并行动作可选同一起止段落，其余镜头请按时间安排。',
  'screenplay-handoff-duration':'请调整段落范围，每镜分配的剧本时间需在 0.1 到 15 秒之间。',
  'screenplay-h3-too-long':'一次最多生成 5 条短片，每条最长 15 秒。请减少选段或缩短时长。',
  'screenplay-h3-continuous-invalid':'连续多镜需时间相连，整条最多 15 秒、5 镜。请缩小选段，或改为逐镜独立。',
  'screenplay-h3-dialogue-conflict':'同一发言人的台词在时间线上重叠，请先错开。',
  'screenplay-h3-dialogue-unsafe':'台词含 H3 保留标签或控制字符，请检查角色名和对白。',
};
async function request<T>(url:string, method:'GET'|'POST'|'PUT', signal:AbortSignal, body?:unknown):Promise<T> {
  const response = await authFetch(url,{method, signal, cache:'no-store',
    ...(body ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})});
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.details?.reasonCode ?? value.code ?? value.error?.code);
  return value as T;
}
function errorText(e:unknown) {
  return e instanceof Error && errors[e.message] || '未能完成剧本请求，请检查连接和访问权限。';
}

export function ScreenplayView({sessionId,partition,messages,active,onRead,jumpTo,productionTarget,layoutKey}:Props) {
  const acts = messages.filter(m => m.role==='assistant' && m.round>0 && (m.serverId??0)>0);
  const [modified,setModified] = useState(false);
  const [working,setWorking] = useState(false);
  const [layout,chooseLayout]=useState(()=>readLayout(layoutKey));
  const [route,open]=useState<{id?:number;entry?:ProductionTarget;destination?:ScriptJump;seen?:ProductionTarget}>({id:jumpTo?.messageId});
  const handled = useRef<ScriptJump>();
  // Resolve a click before mounting the editor. Even a slow media load must not
  // briefly fetch the newest act in place of the older message the user chose.
  const pendingEntry=active && productionTarget!==route.seen ? productionTarget : undefined;
  const entering=working ? undefined : pendingEntry;
  const entry=entering??route.entry;
  const picked=entering?.messageId??route.id;
  const latest=acts.at(-1);
  const current=acts.find(m=>m.serverId===picked&&(!entry||m.round===entry.round))??(entry||!active?undefined:latest);
  const messageId = current?.serverId;
  const position = current ? acts.indexOf(current) : -1;
  const latestId = latest?.serverId;
  const simple=canManageMedia()&&(layout??(entering||route.seen?'simple':'professional'))==='simple';
  function changeLayout(mode:ProductionLayout){chooseLayout(mode);rememberLayout(mode,layoutKey);}
  useStageEffect(()=>{
    if(entering)open({id:entering.messageId,entry:entering,seen:entering});
    // A new answer belongs to a separate act. Follow it only on explicit navigation.
    else if(messageId!==undefined&&messageId!==route.id)open(prev=>({...prev,id:messageId}));
  },[entering,messageId,route.id]);
  useEffect(()=>{
    if(!modified)return;
    const guard = (event:BeforeUnloadEvent) => {event.preventDefault();event.returnValue=true;};
    window.addEventListener('beforeunload',guard);
    return ()=>window.removeEventListener('beforeunload',guard);
  },[modified]);
  function jump(id:number) {
    if(working || id===messageId)return;
    open({id,seen:route.seen});
  }
  useEffect(()=>{
    if (!jumpTo || handled.current===jumpTo || !acts.some(m=>m.serverId===jumpTo.messageId) || working) return;
    handled.current=jumpTo;
    if(messageId!==jumpTo.messageId&&modified&&!window.confirm('本幕草稿将暂存在当前页面。切到关联幕次？'))return;
    open({id:jumpTo.messageId,destination:jumpTo,seen:route.seen});
  },[jumpTo,working]);
  // A lazy module can finish loading after the reader has already returned to chat.
  if(!active&&!current)return null;
  if(entry&&!current)return <div className="sc-bar" role="alert">
    第 {entry.round} 幕对应的消息已变更或不在当前会话，请返回正文核对。
    {latestId&&<button onClick={()=>jump(latestId)}>前往最新幕 · {latest.round}</button>}
  </div>;
  if(!current || !messageId)return <div className="empty">完成第一轮对话后，就可以在这里排演。<H3ExampleButton/></div>;
  const turn = messages.find(m=>m.role==='user' && m.round===current.round);
  return <ActEditor key={JSON.stringify([sessionId,partition,messageId,current.content])} partition={partition} sessionId={sessionId} messageId={messageId} url={'/api/session/'+encodeURIComponent(sessionId)+'/screenplay/'+messageId}
    active={active} round={current.round} onRead={onRead} onModified={setModified} onWorking={setWorking}
    player={turn?.content} jumpTo={!entering&&route.destination?.messageId===messageId ? route.destination : undefined}
    entry={entry} simple={simple} changeLayout={changeLayout}
    nav={<><div className="sc-nav">
      <button aria-label="上一幕" disabled={working || position<=0} onClick={()=>jump(acts[position-1]!.serverId!)}>‹</button>
      <select aria-label="选择幕次" value={messageId} disabled={working} onChange={e=>jump(Number(e.target.value))}>
        {acts.map(m=><option key={m.serverId} value={m.serverId}>第 {m.round} 幕</option>)}
      </select>
      <button aria-label="下一幕" disabled={working || position>=acts.length-1} onClick={()=>jump(acts[position+1]!.serverId!)}>›</button>
    </div>{latestId&&messageId!==latestId&&<button className="sc-latest" disabled={working} onClick={()=>jump(latestId)} title={'前往第 '+latest.round+' 幕'}><span>前往</span>最新<span>幕 · {latest.round}</span></button>}{active && !simple && <H3ExampleButton/>}
    {working&&pendingEntry&&<small role="status">正在处理当前剧本，完成后打开第 {pendingEntry.round} 幕。</small>}</>}/>;
}

function ActEditor({partition,url,sessionId,messageId,round,nav,player,active,jumpTo,entry,simple,changeLayout,onRead,onModified,onWorking}:{
  partition:VoicePartition; sessionId:string; messageId:number;
  url:string; round:number; nav:React.ReactNode; player?:string; active:boolean; onRead:Props['onRead'];
  entry?:ProductionTarget;simple:boolean;changeLayout:(mode:ProductionLayout)=>void;
  onModified:(flag:boolean)=>void; onWorking:(flag:boolean)=>void; jumpTo?:ScriptJump;
}) {
  const [version,reload] = useState(0);
  const [saved,setSaved] = useState<ScreenplayAct>();
  const [history,setHistory] = useState<EditHistory>();
  const [mode,setMode]=useState<ScreenplayEditMode>('polish');
  const [artOpened,keepArt]=useState(false);
  const [artTarget,locateArt]=useState<{id:string}>();
  const [voiceTarget,targetVoice]=useState<VoiceTarget>();
  const [revealBeat,revealText]=useState(0);
  const [pinnedShot,pinShot]=useState('');
  const [error,report] = useState('');
  const [busy,setBusy] = useState<'save'|'proposal'|'material'|'bind'|'rehearse'>();
  const [tab,setTab]=useState<'text'|'script'|'art'|'video'|'voice'|'overview'|'film'>(entry&&canManageMedia()?'overview':'text');
  const [located,markPosition]=useState<GapTarget>();
  const marker=useRef<HTMLDivElement>(null);
  function switchTab(next:typeof tab){
    markPosition(undefined);editor.preview([]);
    if(next!=='voice')targetVoice(undefined);
    if(next==='art')keepArt(true);
    else locateArt(undefined);
    setTab(next);
  }
  const allowed=canManageMedia(),media=tab==='script',video=tab==='video',voicing=tab==='voice'&&allowed,overview=tab==='overview'&&allowed;
  const painting=tab==='art',creating=tab==='text'||media||painting;
  const film=tab==='film'&&allowed,withTimeline=!voicing&&!overview&&!film;
  function openFilm(){if(allowed&&!locked){play(false);switchTab('film');}}
  const [,refreshDrafts]=useState(0);
  const [fillIntent,showFill]=useState(false);
  const setMedia=(on:boolean)=>switchTab(on?'script':'text');
  const [materials,setMaterials] = useState<ScriptMaterial[]>([]);
  const [loading,load] = useState(false);
  const [mediaError,mediaReport] = useState('');
  const [query,refreshMaterials] = useState(0);
  const [destination,reach] = useState<ScriptJump>();
  const requested = useRef<ScriptJump & {position?:ShotLocation}>();
  const [clock,setClock] = useState(0);
  const [playing,play] = useState(false);
  const [stage,setStage] = useState<Stage>('beat');
  const [instruction,write] = useState('');
  const [candidate,setCandidate] = useState<ProposalResult>();
  const pending = useRef<AbortController|null>(null);
  const preparing=useRef<AbortController|null>(null);
  const actSignal=useRef<AbortSignal>();
  const page = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const now = history?.now;
  const beats = now?.beats ?? [];
  const ordered = [...beats].sort(byPerformanceTime);
  const locked=!!busy||!!candidate;
  const editor=useBeatSelection(ordered,locked);
  const {focusedBeatId,selectedBeatIds,focus:setSelected}=editor;
  const selectedKey=JSON.stringify(selectedBeatIds);
  const position={...editor.snapshot,clock};
  useEffect(()=>{
    if(selectedBeatIds.length&&!locked)setStage('beat');
  },[selectedKey]);
  const target=beats.find(b=>b.id===focusedBeatId);
  const duration = Math.max(0,...beats.map(endMs));
  const changed = !!saved && !!now && now!==saved.content&&!sameActContent(now,saved.content);
  const [restored,markRestored]=useState(false);
  useStageEffect(()=>{
    if(!saved||!now)return;
    const key=scopeOf(sessionId,partition,saved);
    if(changed||candidate||instruction.trim()){
      localEdits.set(key,{now,position,stage,mode,instruction,candidate});
    }else localEdits.delete(key);
  },[saved,now,changed,focusedBeatId,selectedKey,editor.snapshot.anchorBeatId,clock,stage,mode,instruction,candidate,sessionId,partition]);
  const invalid = !now?.heading.trim() || beats.some(b=> !b.text.trim());
  const canRead = beats.some(b=>b.kind==='dialogue' || b.kind==='narration');
  const unknown = ordered.filter(b=>b.kind==='dialogue' && !b.speaker.trim());
  const liveBeats=ordered.filter(b=>b.startMs<=clock && endMs(b)>clock);
  const activeId = (liveBeats.find(b=>b.kind==='dialogue'||b.kind==='narration')??liveBeats.at(-1))?.id;
  useEffect(()=>{
    onModified(changed || !!candidate); onWorking(!!busy);
    return ()=>{onModified(false); onWorking(false);};
  },[changed,!!candidate,busy,onModified,onWorking]);
  useEffect(()=>{
    const c = new AbortController();
    actSignal.current=c.signal;
    setMaterials([]);setSaved(undefined);setHistory(undefined);setCandidate(undefined);report('');write('');play(false);setClock(0);
    request<ScreenplayAct>(url,'GET',c.signal).then(act=>{
      if(c.signal.aborted)return;
      const draft=localEdits.get(scopeOf(sessionId,partition,act));
      setSaved(act);markRestored(!!draft);
      const now=draft?.now??act.content;
      setHistory({now,past:draft&&!sameActContent(now,act.content)?[{now:act.content}]:[],future:[]});
      editor.restore(draft?.position??{focusedBeatId:now.beats[0]!.id,selectedBeatIds:[]});
      setClock(draft?.position.clock??0);setMode(draft?.mode??'polish');
      setCandidate(draft?.candidate);setStage(draft?.stage??'beat');write(draft?.instruction??'');
      if(draft?.candidate)switchTab('text');
    }).catch(e=>{if(!c.signal.aborted)report(errorText(e));});
    return ()=>{c.abort();pending.current?.abort();};
  },[url,version]);
  useEffect(()=>{if(!active||locked)play(false);},[active,locked]);
  useEffect(()=>{if(jumpTo){ requested.current=jumpTo; setMedia(true); }},[jumpTo]);
  useStageEffect(()=>{
    if(!entry||!allowed)return;
    requested.current=undefined;reach(undefined);showFill(false);play(false);
    // A pending proposal needs an explicit decision in the text editor.
    switchTab(candidate?'text':'overview');
  },[entry]);
  useEffect(()=>{
    if(!located||!active||(!located.clipKey&&!located.beatId))return;
    marker.current?.focus({preventScroll:true});
    marker.current?.scrollIntoView({block:'nearest'});
    if(!located.clipKey&&located.beatId&&inspector.current)inspector.current.scrollTop=0;
  },[located,active]);
  useEffect(()=>{
    if (!active || !saved || changed) return;
    const c=new AbortController();
    let timer:number | undefined;
    load(true);mediaReport('');
    request<{sourceDigest:string;revision:number;materials:ScriptMaterial[]}>(url+'/materials','GET',c.signal).then(result=>{
      if (c.signal.aborted) return;
      if (result.sourceDigest!==saved.sourceDigest || result.revision!==saved.revision) throw new Error('screenplay-stale');
      setMaterials(result.materials);
      const next=requested.current;
      if (next) {
        const row=result.materials.find(m=>m.id===next.id);
        requested.current=undefined;
        if (row) {
          const beat=saved.content.beats.find(b=>row.beatIds.includes(b.id));
          if(next.position)workspace.go(next.position);
          else if (beat && row.match==='current') {setSelected(beat.id);seek(beat.startMs);}
          const window=next.position&&row.activeClips?.find(c=>c.clip.cutId===next.position?.cutId);
          reach(window&&next.clipKey?{...next,clipKey:window.key}:next);
        } else mediaReport('未找到对应素材，请核对原消息是否已改写。');
      }
      if (media && result.materials.some(m=>m.state==='pending' && m.kind!=='creative'))
        timer=window.setTimeout(()=>refreshMaterials(n=>n+1),7000);
    }).catch(e=>{if(!c.signal.aborted){setMaterials([]);mediaReport(errorText(e));}})
      .finally(()=>{if(!c.signal.aborted)load(false);});
    return ()=>{c.abort();window.clearTimeout(timer);};
  },[saved,url,active,query,changed,jumpTo,media]);
  const scoreKey=saved?voiceDraftKey({sessionId,partition,messageId,sourceDigest:saved.sourceDigest,revision:saved.revision}):'';
  const [publication,setPublication]=useState<{key:string;score?:VoiceScore;failed?:boolean}>();
  const [scoreRefresh,refreshPublication]=useState(0);
  const currentScore=allowed&&!changed&&publication?.key===scoreKey?publication.score:undefined;
  const voiceMix=currentScore?.mix;
  const scoreStatus:'ready'|'loading'|'error'=!allowed||!saved?.revision||currentScore?'ready':
    publication?.key===scoreKey&&publication.failed?'error':'loading';
  const voiceDrafts=allowed?Object.keys(voiceScratch.get(scoreKey)?.drafts??{}).length:0;
  const scoreChanged=voiceDrafts>0||!!currentScore?.changed||(!voiceMix&&!!currentScore?.lines.length);
  const finals=React.useMemo(()=>finalClips(materials),[materials]);
  const shots=React.useMemo(()=>finals.map(({key,clip})=>({key,clip})),[finals]);
  const stageClips=React.useMemo(()=>new Map(shots.map(({key,clip})=>[key,clip])),[shots]);
  const stageMedia={...useStageMedia({sessionId,partition,messageId},saved?.revision??0,active),
    beats,sourceDigest:saved?.sourceDigest,clips:stageClips,
    clipKeys:shots.map(c=>c.key),voiceMix,
    scoreStatus,scoreChanged,scoreVersion:currentScore?.version,
    refreshScore:()=>refreshPublication(n=>n+1)};
  function receiveScore(score:VoiceScore){
    setPublication(old=>old?.key===scoreKey&&old.score&&old.score.version>score.version?old:{key:scoreKey,score});
  }
  useEffect(()=>{
    if(!active||!allowed||changed||voicing||!saved?.revision)return;
    const c=new AbortController();
    setPublication({key:scoreKey});
    void scoreRequest({sessionId,partition,messageId,revision:saved.revision,sourceDigest:saved.sourceDigest},'state',{},c.signal)
      .then(score=>{if(!c.signal.aborted)receiveScore(score);})
      .catch(()=>{if(!c.signal.aborted)setPublication({key:scoreKey,failed:true});});
    return ()=>c.abort();
  },[scoreKey,active,allowed,changed,voicing,scoreRefresh]);
  const [moving,move]=useState(false),[collapsed,collapse]=useState(false);
  const [native,original]=useState(false);
  const nativeAt=useRef<(ms:number)=>boolean>(()=>false);
  const preferred=useRef<VoiceJob>();
  useStageEffect(()=>{
    if(!active||!withTimeline)play(false);
    return ()=>{
      preparing.current?.abort();
      preferred.current=undefined;
    };
  },[active,url,version,withTimeline,video]);
  const [bindingNote,setBindingNote]=useState('');
  const [restart,replay]=useState(0),[audioLabel,label]=useState('');
  useStageEffect(()=>{
    if(!playing || !active || !saved || locked)return;
    const job=preferred.current;
    if(!job&&scoreStatus!=='ready'&&!changed&&canRead){
      label(scoreStatus==='loading'?'核对本幕音轨…':'音轨核对失败，请刷新音轨');
      if(scoreStatus==='error')play(false);
      return;
    }
    return runStage({sessionId,partition,messageId,voiceMix},changed?undefined:saved,clock,duration,time=>{
      setClock(time);
      if(time>=duration)play(false);
    },label,stageMedia.breath,job,ms=>nativeAt.current(ms),move);
  },[playing,active,duration,restart,saved,changed,locked,sessionId,partition,messageId,voiceMix,scoreStatus]);
  function audition(b:ScriptBeat){
    if(locked)return;
    select(b);replay(n=>n+1);play(true);
  }
  useEffect(()=>{
    const row = page.current?.querySelector<HTMLElement>('[data-focus="true"]');
    if(row && active && page.current) {
      const container=page.current,preview=container.querySelector<HTMLElement>('.va-preview');
      const reveal=()=>{
        const box=row.getBoundingClientRect(),parent=container.getBoundingClientRect();
        const top=parent.top+(preview?.offsetHeight??0);
        if(box.top<top||box.bottom>parent.bottom)container.scrollTop+=box.top-top-12;
      };
      reveal();
      if(preview&&typeof ResizeObserver!=='undefined'){
        const observer=new ResizeObserver(reveal);
        observer.observe(preview);
        return ()=>observer.disconnect();
      }
    }
  },[playing ? activeId : target?.id,active,playing,collapsed,creating,located,revealBeat]);
  function seek(ms:number) { markPosition(undefined);pinShot('');preparing.current?.abort();play(false);setClock(ms); }
  function select(b:ScriptBeat) {
    if(locked)return;
    setSelected(b.id);seek(b.startMs);
  }
  function edit(next:ActContent,field?:string) {
    if(!history || busy || pending.current)return;
    markPosition(undefined);preferred.current=undefined;play(false);report('');setHistory(revised({...history,position},next,field));
    const remaining=new Set(next.beats.map(b=>b.id));
    if(selectedBeatIds.some(id=>!remaining.has(id))||position.anchorBeatId&&!remaining.has(position.anchorBeatId))
      editor.replace(selectedBeatIds.filter(id=>remaining.has(id)));
    setClock(c=>Math.min(c,Math.max(...next.beats.map(endMs))));
  }
  function patch(b:ScriptBeat,field?:string) {
    if(!now || locked)return;
    edit({...now,beats:beats.map(other=>b.id===other.id ? b : other)},field && b.id+field);
  }
  function moveHistory(next:EditHistory) {
    if(locked||pending.current)return;
    preferred.current=undefined;setHistory(next);report('');
    const first=next.now.beats[0]!;
    editor.restore(next.position??{focusedBeatId:first.id,selectedBeatIds:[]});
    seek(next.position?.clock??first.startMs);
  }
  function refresh() {
    if((changed || candidate || instruction.trim()) && !window.confirm('放弃未保存的修改和候选，重新读取已保存的剧本？'))return;
    if(saved)localEdits.delete(scopeOf(sessionId,partition,saved));
    play(false);reload(v=>v+1);
  }
  async function reviewHandoff(command:HandoffCommand,signal:AbortSignal){
    if(!active||!saved?.revision||changed||locked||pending.current)throw new Error('请先保存本幕并刷新素材。');
    try{
      return await request<HandoffReview>(url+'/materials/handoff','POST',signal,
        {...command,signature:undefined,sourceDigest:saved.sourceDigest,revision:saved.revision});
    }catch(e){throw new Error(errorText(e));}
  }
  async function runMaterial(command:MaterialAction) {
    if (!active || !saved || !saved.revision || changed || locked || pending.current) return;
    if(command.action==='handoff'&&!command.signature)return;
    const c=new AbortController();
    pending.current=c;setBusy('material');report('');play(false);
    try {
      const local=command.action==='handoff'||command.action==='restore-shots';
      await flushVideoEdits({sessionId,partition,messageId});
      const result=await request<{id:string}&ShotUpdate>(url+(local?'/materials/handoff':'/materials'),'POST',c.signal,
        {sourceDigest:saved.sourceDigest,revision:saved.revision,...command});
      if(!c.signal.aborted) {
        const {id}=result;
        if(result.projection)workspace.apply(result,command);
        const direct=command.action==='handoff'&&(command.id!==id||!command.referenceId);
        const shotId=command.action==='generate'?command.shotId:command.action==='handoff'?command.bindings?.[0]?.shotId:undefined;
        requested.current={messageId:saved.messageId,id,clipKey:direct?id+':0':undefined,
          position:shotId?{shotId,cutId:result.projection?.shots.find(s=>s.shotId===shotId)?.cuts.find(c=>c.source?.materialId===id)?.cutId}:undefined};
        load(true);refreshMaterials(n=>n+1);
      }
    } catch(e) { if(!c.signal.aborted)report(errorText(e)); }
    finally {if(pending.current===c){pending.current=null;setBusy(undefined);}}
  }
  const dialogueNames=(rows:ScriptBeat[])=>rows.filter(b=>b.kind==='dialogue'&&b.speaker.trim()).map(b=>b.speaker.trim());
  async function perform(action:'save'|'proposal'|'read'|'bind'|'rehearse'):Promise<ScreenplayAct|undefined> {
    if(!active || !saved || !now || pending.current || locked || (action!=='bind'&&invalid))return;
    if(changed&&voiceDrafts&&['save','read','rehearse'].includes(action)&&
      !window.confirm('旧修订还有 '+voiceDrafts+' 句暂存的表演调整，保存新修订后无法继续编辑这些暂存。可先取消并撤销剧本修改，回到声音演绎保存选句。继续保存新修订吗？'))return;
    if(action==='rehearse'&&(voiceMix||scoreChanged)&&
      !window.confirm('将按当前人物绑定准备普通整幕配音，可能新增合成。仅本次试排使用，已发布混音不变。继续吗？'))return;
    setBindingNote('');
    const ref = {messageId:saved.messageId,sourceDigest:saved.sourceDigest,round};
    const requestBody = {sourceDigest:saved.sourceDigest,revision:saved.revision,content:now};
    report('');play(false);
    const c = new AbortController();
    pending.current = c;
    if(action==='bind'||action==='rehearse')preparing.current=c;
    setBusy(action==='read'?'save':action);
    try {
      if(action==='bind'){
        const result=await stageMedia.autoBindSpeakers(dialogueNames(now.beats),c.signal);
        if(!c.signal.aborted)setBindingNote(result.count?'已绑定 '+result.count+' 个角色':'没有可唯一匹配的未绑定角色');
        return;
      }
      if(action==='proposal'){
        const scope=stage==='act'?{}:selectedBeatIds.length||mode==='reflow'
          ?{beatIds:editor.selection.beatIds,editMode:mode}:{beatId:target!.id};
        const result=await request<ProposalResult>(url+'/proposal','POST',c.signal,{...requestBody,instruction,...scope});
        if(!c.signal.aborted&&pending.current===c){setCandidate(result);inspector.current?.scrollTo(0,0);}
      } else {
        // Cancelling playback cannot undo a PUT already accepted by the server.
        // Reconcile its revision while this act is mounted, even when temporarily hidden.
        const saveSignal=action==='rehearse'?actSignal.current??c.signal:c.signal;
        const act = changed || !saved.revision ? await request<ScreenplayAct>(url,'PUT',saveSignal,requestBody) : saved;
        if(saveSignal.aborted||pending.current!==c)return;
        localEdits.delete(scopeOf(sessionId,partition,saved));markRestored(false);
        if(saved.revision!==act.revision){setMaterials([]);voiceScratch.delete(scoreKey);}
        setSaved(act);setHistory(h=>h && {...h,now:act.content,field:undefined});
        if(c.signal.aborted)return;
        if(action==='rehearse'){
          const result=await stageMedia.autoBindSpeakers(dialogueNames(act.content.beats),c.signal);
          if(c.signal.aborted)return;
          const job=await prepareRehearsal(stageMedia,act,result.voiceId,c.signal);
          if(c.signal.aborted)return;
          preferred.current=job;setClock(0);replay(n=>n+1);play(true);
        }
        if(action==='save')return act;
        if(action==='read')onRead({...ref,revision:act.revision});
      }
    } catch(e) {
      if(!c.signal.aborted)report((action==='rehearse'||action==='bind')&&e instanceof Error
        ?errors[e.message]||e.message:errorText(e));
    }
    finally {
      if(preparing.current===c)preparing.current=null;
      if(pending.current===c){pending.current=null;setBusy(undefined);}
    }
  }
  const saveNeeded=changed||!saved?.revision;
  const source={url,sessionId,messageId,partition,stylesUrl:artStylesUrl(sessionId,partition),
    sourceDigest:saved?.sourceDigest??'',revision:saved?.revision??0};
  const projectionVersion=React.useMemo(()=>JSON.stringify([
    materials.map(m=>[m.id,m.state,m.preferred,m.activeClips?.map(c=>[c.key,c.clip.cutId])]),
    stageMedia.records.map(r=>[r.id,r.status,r.bindingVersion,r.preferred,r.hasImage]),
  ]),[materials,stageMedia.records]);
  const workspace=useShotWorkspace({source,enabled:active&&!saveNeeded,clock,beatId:focusedBeatId,refreshKey:projectionVersion,
    reload:()=>refreshMaterials(n=>n+1),
    navigate(position,panel){
      const {atMs,recordId,cutId,shotId}=position;
      const shot=workspace.projection?.shots.find(s=>s.shotId===shotId);
      const window=finals.find(c=>cutId&&c.clip.cutId===cutId);
      const at=atMs??window?.clip.startMs;
      const beat=ordered.find(b=>at!==undefined&&b.startMs<=at&&at<endMs(b)&&(!shot||shot.spans.some(p=>p.beatId===b.id)));
      if(beat)setSelected(beat.id);
      if(at!==undefined)seek(at);
      if(window)pinShot(window.key);
      if(shotId)editor.replace([]);
      revealText(n=>n+1);
      if(panel==='art')openArt(recordId);
      if(panel==='video'&&allowed)switchTab('video');
      if(panel==='h3'){
        reach({id:window?.row.id??'',messageId,clipKey:window?.key});
        switchTab('script');
      }
    }});
  const art=useActArt({source,workspace,editor,rows:materials,records:stageMedia.records,
    visible:active&&!!saved&&(painting||!!workspace.activeGroup&&creating),
    shots:saveNeeded?0:finals.reduce((n,f)=>n+(f.clip.shots?.length??1),0),disabled:locked||!active,invalid,
    save:saveNeeded?()=>perform('save'):undefined});
  function openArt(id?:string){
    locateArt(id?{id}:undefined);
    switchTab('art');
  }
  const note = error && <div role="alert" className="sc-error">{error}
    {(!saved || error===errors['screenplay-stale']) && <button disabled={!!busy} onClick={refresh}>重新载入</button>}</div>;
  if(!saved || !history || !now || !target)return <div className="sc-bar">{nav}{note || '正在读取本幕…'}</div>;
  const finalCount=saveNeeded?0:finals.length;
  const marks=new Map<string,ScriptMaterial>();
  if (!changed) for (const row of materials) {
    if(row.match!=='current' || row.state==='unavailable')continue;
    for (const id of row.beatIds) {
      if(row.preferred || !marks.has(id)||row.direction&&!marks.get(id)?.preferred)marks.set(id,row);
    }
  }
  const focus=(key:string)=>{
    const shot=shots.find(c=>c.key===key);
    if(!shot||locked)return;
    if(shot.clip.cutId&&workspace.projection){
      workspace.go({cutId:shot.clip.cutId,atMs:shot.clip.startMs},'video');
      return;
    }
    const beat=ordered.find(b=>shot.clip.beatIds.includes(b.id));
    if(beat)select(beat);
    seek(shot.clip.startMs);
    pinShot(key);
    switchTab('video');
  };
  const visibleShots=shots.filter(c=>c.clip.startMs<=clock&&clock<c.clip.startMs+c.clip.durationMs);
  const current=visibleShots.find(c=>c.key===pinnedShot)??visibleShots[0];
  function openVoice(beatIds:string[],clipKey?:string,recordId?:string){
    if(locked||!allowed)return;
    play(false);showFill(false);
    targetVoice({beatIds,clipKey,recordId});
    switchTab('voice');
  }
  function navigate(where:'text'|'script'|'art'|'voice'|'video'|'fill',id?:string,key?:string){
    if(locked)return;
    if(where==='voice'&&creating&&!id){openVoice(editor.selection.beatIds);return;}
    play(false);
    if(where==='video'&&key){focus(key);return;}
    const beat=ordered.find(b=>b.id===id);
    if(beat){
      select(beat);
      if(overview&&(where==='script'||where==='art'))editor.replace([beat.id]);
    }
    reach(where==='script'&&(id||key)?{messageId,id:key?.split(':')[0]??'',clipKey:key}:undefined);
    showFill(where==='fill');
    switchTab(where==='fill'?'voice':where);
  }
  function locateGap(position:GapTarget){
    if(!active||!allowed||saveNeeded||locked)return;
    const resolved=resolveExportPosition(position,ordered,shots,duration);
    if(!resolved){report('导出检查对应的时间或镜头已变化，请重新检查本幕。');return;}
    const {tab:where,atMs,shot,beat}=resolved;
    requested.current=undefined;
    if(beat)select(beat);
    seek(atMs);
    if(shot)pinShot(shot.key);
    reach(where==='script'?{messageId,id:''}:undefined);
    setTab(where);
    markPosition(position);
  }
  function locateVoice(){
    const spoken=ordered.filter(b=>b.kind==='dialogue'||b.kind==='narration');
    const drafts=voiceScratch.get(scoreKey)?.drafts;
    const selectedLines=new Set(currentScore?.lines.map(line=>line.beatId));
    const first=spoken.find(b=>drafts?.[b.id])??spoken.find(b=>!selectedLines.has(b.id))??spoken[0];
    navigate('voice',first?.id);
  }
  const canLocate=active&&allowed&&!locked&&!saveNeeded;
  const location=located&&resolveExportPosition(located,ordered,shots,duration);
  const timelineOnly=location?.tab==='text';
  const go=()=>{
    if(current?.clip.cutId&&workspace.projection){
      workspace.go({cutId:current.clip.cutId,atMs:clock},'h3');
      return;
    }
    setMedia(!saveNeeded);
    if(current){reach({id:current.key.split(':')[0]!,messageId,clipKey:current.key});}
  };
  return <ShotContext.Provider value={workspace}><StageContext.Provider value={stageMedia}>
    <VideoDesk key={JSON.stringify([url,partition,saved.sourceDigest,saved.revision])} media={stageMedia} act={active&&!changed?saved:undefined} native={native} nativeAt={nativeAt}
      onLocateGap={canLocate?locateGap:undefined} onLocateVoice={canLocate&&canRead?locateVoice:undefined}
      rows={shots} artUrl={url} round={round} focused={video?current?.key:undefined}>
    <div className="sc-editor" onKeyDown={creating?editor.escape:undefined}>
    <div className="sc-bar" data-layout={simple?'simple':'professional'}>
      {nav}
      {allowed&&<div className="sc-layout" role="group" aria-label="操作布局">
        <button type="button" aria-pressed={simple} title="按步骤制作，收起细调工具" onClick={()=>changeLayout('simple')}>简单</button>
        <button type="button" aria-pressed={!simple} title="展开逐镜列表、时间轴和完整工具" onClick={()=>changeLayout('professional')}>专业</button>
      </div>}
      {withTimeline&&(!simple||video)&&<VideoTools clock={clock}/>}
      <div className="sc-row sc-filters" role="group" aria-label="剧本工作区">
        {allowed&&<button className="sc-overview-link" aria-pressed={overview} disabled={locked}
          onClick={()=>{play(false);switchTab('overview');}}>制作总览</button>}
        <button aria-pressed={tab==='text'} disabled={locked} onClick={()=>{setMedia(false);reach(undefined);}}>段落编辑</button>
        <button aria-pressed={media} disabled={locked} onClick={()=>setMedia(true)}>分镜脚本{!simple&&<span className="sc-counter">{finalCount
          ? ' · '+finalCount+' 条定稿' : !changed && materials.length?' · '+materials.length+' 份素材':''}</span>}</button>
        <button aria-pressed={painting} disabled={locked} onClick={()=>openArt()}>分镜配图{art.phase==='rendering'?' · 绘制中':''}</button>
        {allowed&&<button aria-pressed={voicing} disabled={locked} onClick={()=>navigate('voice')}>声音演绎</button>}
        {allowed&&<button aria-pressed={video} disabled={locked} onClick={()=>switchTab('video')}>视频制作</button>}
        {allowed&&<button aria-pressed={film} className="sc-film-tab" title="多轨音画编辑与跨幕合片" disabled={locked} onClick={openFilm}>多轨合片</button>}
      </div>
      {!film&&(!simple||!overview||saveNeeded)&&<small role="status">{changed?'未保存':saved.revision?'已保存 · v'+saved.revision:'本地拆段'}</small>}
      {(changed||candidate||instruction.trim())&&<small>{restored?'已恢复当前页面暂存稿':'草稿仅在本页暂存'}</small>}
      {!video&&withTimeline&&unknown.length>0 && <button disabled={locked} title="跳到待分配的对白。可手动填写，或使用 AI 编整幕。"
        onClick={()=>select(unknown.find(b=>b.startMs>target.startMs) ?? unknown[0]!)}>待分角 {unknown.length}</button>}
      {!video&&withTimeline&&<div className="sc-actions">
        <button disabled={locked || !history.past.length} onClick={()=>moveHistory(undo({...history,position}))}>撤销</button>
        <button disabled={locked || !history.future.length} onClick={()=>moveHistory(redo({...history,position}))}>重做</button>
        {(!simple||busy==='bind'||busy==='rehearse')&&<>
        <button disabled={locked || !beats.some(b=>b.kind==='dialogue')} onClick={()=>void perform('bind')}>{busy==='bind'?'正在匹配…':'自动匹配声线'}</button>
        {bindingNote&&<small role="status">{bindingNote}</small>}
        {voiceMix&&<button className="sc-primary" disabled={locked} onClick={()=>{
          preferred.current=undefined;original(false);setClock(0);replay(n=>n+1);play(true);
        }}>试排已发布混音</button>}
        <button className={voiceMix?'':'sc-primary'} disabled={locked||invalid||!canRead||(!saveNeeded&&scoreStatus!=='ready')}
          onClick={()=>void perform('rehearse')}>{busy==='rehearse'?'准备配音…':voiceMix||scoreChanged?'另配普通整幕':'配音并试排'}</button>
        {(busy==='bind'||busy==='rehearse')&&<button onClick={()=>preparing.current?.abort()}>取消准备</button>}
        </>}
        <button disabled={locked || invalid || !canRead} title={canRead?'在声音工坊选择对白或旁白':'本幕还没有对白或旁白'}
          onClick={()=>void perform('read')}>{saveNeeded?'保存并朗读':'朗读本幕'}</button>
        <button className="sc-primary" disabled={locked || invalid || !saveNeeded}
          onClick={()=>void perform('save')}>{busy==='save'?'保存中…':'保存本幕'}</button>
      </div>}
    </div>
    {note}
    {creating&&!timelineOnly&&<BeatSelectionBar editor={editor}/>}
    {withTimeline&&!saveNeeded&&<ShotFeedback/>}
    {location&&<div ref={marker} className="sc-location" data-time-only={timelineOnly||undefined} tabIndex={-1} role="status">
      <span id="sc-export-location">导出定位 · {seconds(location.atMs)} 秒　{location.shot?'第 '+(shots.indexOf(location.shot)+1)+' 镜 · 核对选片或静帧':
        location.beat?'第 '+(ordered.indexOf(location.beat)+1)+' 段 · 核对分镜':'时间轴 · 核对此处的画面覆盖'}</span>
      {tab==='script'&&<button disabled={locked} onClick={()=>navigate('text',location.beat?.id)}>编辑段落</button>}
      <button disabled={locked} onClick={()=>switchTab('overview')}>返回制作总览</button>
    </div>}
    {active&&allowed&&!saveNeeded&&withTimeline&&canRead&&(scoreStatus!=='ready'||scoreChanged||currentScore?.reusable||preferred.current&&voiceMix)&&
      <div className="sc-score-notice" role="status">
        {scoreStatus!=='ready'?scoreStatus==='loading'?'正在核对本幕音轨…':<>音轨核对失败 <button onClick={stageMedia.refreshScore}>刷新音轨</button></>:
          <>{preferred.current&&voiceMix&&<span>当前试听普通整幕配音，导出默认使用已发布混音。</span>}
          {voiceDrafts>0?'有 '+voiceDrafts+' 句表演调整暂存中。':scoreChanged&&(voiceMix?'声音有改动待发布，当前发布仍是上次混音。':'已选句尚未发布。')}
          {currentScore?.reusable&&<span>旧修订有 {currentScore.reusable.count} 句可核对沿用。</span>}
          <button disabled={locked} onClick={()=>navigate('voice')}>核对声音</button></>}
      </div>}
    {changed&&!!saved.revision&&<small className="sc-draft-note">保存后按新修订核对分镜和素材，未改的配音可到声音演绎检查沿用。原发布保留在旧修订。{voiceDrafts>0&&'还有 '+voiceDrafts+' 句暂存调整不会带入新修订。'}</small>}
    {invalid && <small className="sc-invalid" role="status">请补全场景标题和空白段落后再保存或改写。</small>}
    {video&&active&&<ProductionTools reloadScripts={()=>refreshMaterials(n=>n+1)}/>}
    {film?!active?null:saveNeeded?<div className="ao-empty sc-bar">
      <span>请先保存本幕，再打开当前会话的多轨工程。保存剧本不会生成媒体。</span>
      <button onClick={()=>switchTab('text')}>检查段落</button>
      <button disabled={locked||invalid} className="sc-primary" onClick={()=>void perform('save')}>保存本幕</button>
    </div>:<VoiceDeskBoundary key={'film'+scoreKey} title="多轨合片">
      <React.Suspense fallback={<small role="status">正在打开多轨工程…</small>}>
        <FilmEditor simple={simple} round={round}
          scope={{sessionId,partition,messageId,sourceDigest:saved.sourceDigest,revision:saved.revision}}/>
      </React.Suspense></VoiceDeskBoundary>:overview?!active?null:<VoiceDeskBoundary key={'overview'+scoreKey} title="制作总览">
      <React.Suspense fallback={<small>正在打开制作总览…</small>}>
        <ActOverview openFilm={openFilm} simple={simple} content={now} round={round} revision={saved.revision} needsSave={saveNeeded} invalid={invalid}
          save={()=>void perform('save')} locked={locked} score={currentScore} voiceDrafts={voiceDrafts}
          scriptError={mediaError} loading={loading} navigate={navigate} reloadScripts={()=>refreshMaterials(n=>n+1)}/>
      </React.Suspense></VoiceDeskBoundary>:voicing?!active?null:saveNeeded?<div className="sc-bar">请先保存本幕，再为当前版本配音。
      <button onClick={()=>switchTab('text')}>返回段落编辑</button>
      <button disabled={locked||invalid} className="sc-primary" onClick={()=>void perform('save')}>保存本幕</button>
    </div>:<VoiceDeskBoundary key={scoreKey}><React.Suspense fallback={<small>正在打开声音演绎…</small>}>
      <VoiceScoreDesk key={scoreKey} act={saved} media={stageMedia} initial={target.id}
        target={voiceTarget} images={art.images} openArt={openArt}
        openScript={clipKey=>{reach({messageId,id:clipKey?.split(':')[0]??'',clipKey});switchTab('script');}}
        scope={{sessionId,partition,messageId,sourceDigest:saved.sourceDigest,revision:saved.revision}}
        onScore={receiveScore} onLine={setSelected} onDrafts={()=>refreshDrafts(n=>n+1)} showFill={fillIntent}/>
    </React.Suspense></VoiceDeskBoundary>:video?<VideoWorkspace locateRequest={located} selected={target.id} focus={focus} go={go} needsSave={saveNeeded} clock={clock} loading={loading} playing={playing}>
      {active&&!changed&&<StageStill ids={liveBeats.map(b=>b.id)} ms={clock} playing={playing&&moving}/>}
      <label><input type="checkbox" checked={native} onChange={e=>original(e.target.checked)}/> 试听视频原声</label>
    </VideoWorkspace>:<div className="sc-work" data-media={media||painting||undefined} data-group={!!workspace.activeGroup&&!timelineOnly||undefined}>
      <div className="sc-page" ref={page}>
        {active&&!changed&&<div className="va-preview">
          {!collapsed&&<StageStill ids={liveBeats.map(b=>b.id)} ms={clock} playing={playing&&moving}/>}
          <div className="va-line"><button onClick={()=>collapse(!collapsed)}>{collapsed?'展开画面':'收起画面'}</button>
          <label><input type="checkbox" checked={native} onChange={e=>original(e.target.checked)}/> 仅试听视频原声</label></div>
        </div>}
        <div className="sc-folio">第 {round} 幕　 /　{beats.length} 段　 /　预计 {timecode(duration)}</div>
        <input aria-label="场景标题" className="sc-heading" placeholder="内景 / 外景 · 地点 · 时间" maxLength={160}
          value={now.heading} disabled={locked} onFocus={e=>{if(now.heading==='场景待定')e.target.select();}}
          onChange={e=>edit({...now,heading:e.target.value},'heading')}/>
        {player && <details className="sc-player"><summary>本轮玩家输入</summary>{player}</details>}
        <ScriptPage editor={editor} clock={clock} highlight={playing?activeId:target.id} timelineOnly={timelineOnly}
          audition={audition} marks={marks} source={source} images={saveNeeded?[]:workspace.projection?
            art.images:art.images.filter(i=>!i.row.clipKey||stageMedia.clipKeys.includes(i.row.clipKey))} openArt={openArt}
          openMark={(b,row)=>{select(b);setMedia(true);reach({messageId,id:row.id});}}/>
      </div>
      {timelineOnly&&<aside className="sc-inspector" aria-label="时间轴定位">
        <h3>查看 {seconds(location.atMs)} 秒处的画面</h3>
        <p>导出检查只提供了这个时间点。可拖动时间轴上的相邻段落调整覆盖，或选择要编辑的段落。</p>
        <button onClick={()=>markPosition(undefined)}>回到段落编辑</button>
      </aside>}
      <aside hidden={timelineOnly||media||painting} className="sc-inspector" ref={inspector} aria-label="段落编辑">
        {!locked&&target.kind==='dialogue'&&<QuickBinding speaker={target.speaker} key={target.speaker}/>}
        <BeatEditor editor={editor} target={target} now={now} names={stageMedia.characters.map(c=>c.name)}
          rows={materials} dirty={changed} original={saved.content} records={art.images.map(i=>i.row)}
          score={currentScore??(allowed&&publication?.key===scoreKey?publication.score:undefined)} invalid={invalid}
          proposing={busy==='proposal'} proposal={candidate} stage={stage} setStage={setStage} mode={mode} setMode={setMode}
          instruction={instruction} write={write} edit={edit} patch={patch} select={select} report={report}
          finishTyping={()=>setHistory(h=>h?.field?{...h,field:undefined}:h)}
          openScript={id=>{setMedia(true);reach({messageId,id:id??''});}} openArt={()=>openArt()}
          propose={()=>void perform('proposal')} cancel={()=>pending.current?.abort()} reject={()=>setCandidate(undefined)}
          accept={()=>{
            if(!candidate)return;
            const {candidate:next,changeSummary}=candidate;
            edit(next);setCandidate(undefined);write('');
            if(changeSummary?.mode==='polish')return;
            const ids=changeSummary?.replacementBeatIds??[];
            const first=next.beats.find(b=>b.id===ids[0])??(stage==='beat'?target:next.beats[0]!);
            editor.restore({focusedBeatId:first.id,selectedBeatIds:ids,anchorBeatId:first.id});
            seek(first.startMs);
          }}/>
      </aside>
      <aside hidden={!media} className="sc-inspector" aria-label="MiniMax 脚本与素材">
        {changed?<p>本幕有未保存的修改。保存后会重新核对受影响的段落，原脚本仍可在旧稿中查看。
          <button disabled={locked} onClick={()=>openArt()}>为选段配图 →</button></p>:
          <ScriptMaterials syncH3Draft={art.syncH3Draft} reviewHandoff={active&&media?reviewHandoff:undefined} draftScope={JSON.stringify([url,partition,saved.sourceDigest,saved.revision])}
            openVideo={allowed?focus:undefined} openVoice={allowed?openVoice:undefined} rows={materials} beats={ordered} target={target} round={round} heading={now.heading} saveNeeded={saveNeeded}
            editor={editor} images={art.images} source={source} openArt={openArt}
            busy={locked} jump={media?destination:undefined} loading={loading} message={mediaError} run={runMaterial} cancel={()=>pending.current?.abort()}
            reload={mediaError===errors['screenplay-stale'] ? refresh : ()=>refreshMaterials(n=>n+1)}
            select={(b,ms)=>{select(b);if(ms!==undefined)seek(ms);}}/>}
      </aside>
      {(painting||artOpened)&&<aside hidden={!painting} className="sc-inspector" aria-label="分镜配图">
        <ScriptArt art={art} round={round} simple={simple} clips={shots} target={artTarget} error={stageMedia.artError}
          navigate={(where,ids,clipKey,recordId)=>{
            if(where==='voice'){openVoice(ids,clipKey,recordId);return;}
            const first=ordered.find(b=>ids.includes(b.id));
            if(where==='script'){editor.replace(ids);reach({messageId,id:''});}
            if(first)select(first);
            if(where==='video'){
              const linked=shots.find(s=>s.key===clipKey)??shots.find(s=>s.clip.beatIds.some(id=>ids.includes(id)));
              if(linked){focus(linked.key);return;}
            }
            switchTab(where);
          }} allowed={allowed} seek={({beatIds,atMs})=>{
            const beat=ordered.find(b=>beatIds.includes(b.id)&&b.startMs===atMs)??ordered.find(b=>beatIds.includes(b.id));
            if(beat){select(beat);seek(atMs);revealText(n=>n+1);}
          }}/>
      </aside>}
      <aside className="sc-inspector sg-inspector" hidden={timelineOnly||!workspace.activeGroup} aria-label="当前镜头组">
        <ShotGroupEditor art={art}/>
      </aside>
    </div>}
    {withTimeline&&<ScriptTimeline stage={saveNeeded?undefined:stageMedia} editor={creating?editor:undefined} compact={simple} reveal={located} readOnly={video} audition={audition} audioLabel={audioLabel} beats={beats} duration={duration} selected={target.id} select={select} patch={patch}
      focusClip={focus}
      locked={locked} clock={clock} seek={seek} playing={playing} play={on=>{if(on)markPosition(undefined);play(on);}}/>}
    </div>
  </VideoDesk></StageContext.Provider></ShotContext.Provider>;
}

// An imported excerpt has no committed message or voice identity. Mount the
// timeline locally so that opening it cannot write through an active editor.
export function LocalRehearsal({excerpt}:{excerpt:string}){
  const beats=React.useMemo(()=>rehearsalBeats(excerpt),[excerpt]);
  const [playing,play]=useState(false),[clock,setClock]=useState(0);
  const duration=beats.length?endMs(beats.at(-1)!):0;
  useEffect(()=>{play(false);setClock(0);},[excerpt]);
  useEffect(()=>{
    if(!playing)return;
    const origin=performance.now()-clock;
    const timer=setInterval(()=>{
      const at=Math.min(duration,performance.now()-origin);
      setClock(at);
      if(at>=duration)play(false);
    },40);
    return ()=>clearInterval(timer);
  },[playing,excerpt]);
  if(!beats.length)return <p>首行为场景名，请在下方补充正文。</p>;
  if(beats.length>512)return <p>试演超过 512 段，请缩短下方试演稿。</p>;
  const current=beats.find(b=>endMs(b)>clock);
  function seek(ms:number){play(false);setClock(ms);}
  return <section className="script-host" aria-label="本地剧本试演">
    <small>本地静音试演 · 编辑下方试演稿即可更新，不写入会话</small>
    <p>{current?.speaker} {current?.text}</p>
    <ScriptTimeline beats={beats} duration={duration} clock={clock} playing={playing} play={play} seek={seek}
      audioLabel="本地静音" selected={current?.id??''} locked={false} readOnly
      select={b=>seek(b.startMs)} audition={b=>seek(b.startMs)} patch={()=>{}}/>
  </section>;
}

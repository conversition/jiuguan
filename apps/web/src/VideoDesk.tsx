import React,{createContext,useContext,useEffect,useState,useRef} from 'react';
import type {ScreenplayAct,ScreenplayH3Clip} from '../../../packages/core/public/screenplay.ts';
import {playbackWindow,referenceProblem,type AudioPlan,type VideoDraft,type Coverage,type OutputFormat,type Asset,type Take,type Engine,type Preset,type VideoRef,type MediaScope} from '../../../packages/core/public/video.ts';
import {authFetch} from './authClient.ts';
import {createVoiceClient} from './voiceClient.ts';
import {hasBreathCue,verifiedActJob} from './screenplaySync.ts';
import {addMissingRefs,frameStateFor,missingFrameRefs,resolveVideoRefs} from '../../../packages/core/public/video-cuts.ts';
import {artFeedVersion} from '../../../packages/core/public/art-coverage.ts';
import {activeVideoEntries,patchVideoDraft,prepareCuts,registerVideoFlush,videoAt,videoFrameSync,videoPromptSync,videoShot,type Cut} from './videoClient.ts';
import {useShots} from './useShotWorkspace.ts';
import {actImages} from './useActArt.ts';
import {announceArt} from './artClient.ts';
import {pictureLinks} from './shotPictures.ts';
import {ActProduction} from './ActProduction.tsx';
import {trackChoice,trackLabel,receiptChanges,type AudioStatus} from './videoSoundtrack.ts';
import type {ExportReceipt,ProductionState} from '../../../packages/core/public/video.ts';
import {VideoLooks} from './VideoLooks.tsx';
import {continuityRefs,type LookMap,type LookSource} from '../../../packages/core/public/video.ts';
import {VideoMonitor,NodeMeter} from './VideoMonitor.tsx';
import {TakeComparison} from './TakeComparison.tsx';
import {VideoRevision,VideoPromptActions,type SavePrompt} from './VideoRevision.tsx';
import {VideoFrames} from './VideoFrames.tsx';
import {AssetDrawer,canManageMedia} from './AssetDrawer.tsx';
import {assetUrl,assetClient} from './assetClient.ts';
import type {GapTarget} from './productionNavigation.ts';
import type {useStageMedia} from './ScreenplayMedia.tsx';

const useVideoEffect=typeof window==='undefined'?useEffect:React.useLayoutEffect;
const api=assetClient(authFetch),voice=createVoiceClient(authFetch);
type Media=ReturnType<typeof useStageMedia>;
type ExportNavigation={onLocateGap?:(target:GapTarget)=>void;onLocateVoice?:()=>void};
type State={stills?:Record<string,string>;production?:ProductionState;receipts?:ExportReceipt[];looks?:LookMap;cast?:LookSource[];assets:Asset[];takes:Take[];drafts?:Record<string,VideoDraft>};
type SaveResult={saved:boolean;stale?:boolean;framesChanged?:boolean};
const writes=new Map<string,Promise<SaveResult>>();
function persist(scope:MediaScope,clip:string,draft:VideoDraft){
  const key=JSON.stringify(scope);
  const next=(writes.get(key)??Promise.resolve()).catch(()=>{}).then(async()=>{
    return api.video<SaveResult>({action:'draft',scope,draft:{...draft,clip}});
  });
  writes.set(key,next);
  const clear=()=>{if(writes.get(key)===next)writes.delete(key);};
  void next.then(clear,clear);
  return next;
}
function automatic(cut:Cut,engine:Engine,preset:Preset,strict:boolean){
  if(engine!=='h3')return strict?cut.refs.filter(r=>r.role!=='reference'):cut.refs.map(r=>({...r,role:'reference' as const}));
  return cut.refs.filter(r=>r.role!=='last'||preset==='pair'||preset==='rebound');
}
const running=(t:Take)=>['running','queued'].includes(t.status);
function defaults(cut:Cut,ratio:Take['ratio']='16:9'):VideoDraft{
  return {engine:'h3',audio:false,strict:false,ratio,resolution:'720p',quality:'standard',preset:'close',
    prompt:cut.clip.prompt,refs:automatic(cut,'h3','close',false)};
}
function useDesk(media:Media,act:ScreenplayAct|undefined,rows:{key:string;clip:ScreenplayH3Clip}[],native:boolean,focused?:string,artUrl?:string,round?:number){
  const workspace=useShots();
  const [data,set]=useState<State>({assets:[],takes:[]}),[note,report]=useState(''),[jobId,job]=useState<string>();
  const nativeVideo=useRef<HTMLVideoElement|null>(null);
  const [revision,reload]=useState(0),[pick,choose]=useState<{key?:string;settings?:boolean;role?:'first'|'last'}>();
  const [drafts,update]=useState<Record<string,VideoDraft>>({});
  const latest=useRef(new Map<string,VideoDraft>());
  const [saving,savedNote]=useState<Record<string,string>>({});
  const pending=useRef(new Map<string,()=>void>());
  const saveVersion=useRef(0);
  const [loaded,ready]=useState(false),[readError,readFailed]=useState('');
  const [jobStatus,status]=useState<AudioStatus>('loading');
  const [exportError,failExport]=useState('');
  const [jobNote,noteAudio]=useState('');
  const spoken=!!act?.content.beats.some(b=>b.kind==='dialogue'||b.kind==='narration');
  const audioStatus:AudioStatus=!spoken?'ready':media.scoreStatus==='loading'||media.scoreStatus==='error'?media.scoreStatus:
    media.voiceMix?'ready':jobStatus;
  const audioNote=media.scoreStatus==='error'?'无法核对发布混音':media.scoreStatus==='loading'?'正在读取发布混音':media.voiceMix?'':jobNote;
  const refreshAudio=()=>{media.refreshScore?.();refresh();};
  const producing=data.production?.status==='running'||data.production?.status==='stopping';
  function draft(cut:Cut){return resolveVideoRefs(drafts[cut.key]??data.drafts?.[cut.key]??defaults(cut,data.production?.options.ratio),{...cut,legacyEditor:false});}
  function edit(cut:Cut,patch:Partial<VideoDraft>){
    if(producing){report('整幕运行中，请先暂停后再修改');return;}
    const key=cut.key;
    const current=latest.current.get(key)??draft(cut);
    const value=patchVideoDraft(cut,current,patch);
    update(old=>({...old,[key]:value}));
    latest.current.set(key,value);
    const notify=(message:string)=>{if(latest.current.get(key)===value)savedNote(old=>({...old,[key]:message}));};
    notify('正在保存…');
    const flush=()=>{
      if(pending.current.get(key)!==flush)return;
      pending.current.delete(key);
      void persist(scope,key,value).then(({stale,framesChanged})=>{
        if(framesChanged)refreshFrames();
        if(latest.current.get(key)!==value)return;
        saveVersion.current++;
        if(!stale)set(old=>({...old,drafts:{...old.drafts,[key]:value}}));
        update(old=>{const next={...old};delete next[key];return next;});
        if(stale)savedNote(old=>{const next={...old};delete next[key];return next;});
        else notify('草稿已保存');
        latest.current.delete(key);
      },
        ()=>notify('保存失败，请检查连接后重试'));
    };
    pending.current.set(key,flush);
    setTimeout(flush,500);
  }
  const [busy,lock]=useState(false);
  const {sessionId,messageId,partition}=media;
  const scope:MediaScope={sessionId,messageId,partition,revision:act?.revision??0,sourceDigest:act?.sourceDigest??''};
  const refresh=()=>reload(n=>n+1);
  function refreshFrames(){
    void workspace.refresh();
    announceArt(sessionId,partition,messageId);
  }
  async function flush(key?:string){
    if(key)pending.current.get(key)?.();
    else for(const save of pending.current.values())save();
    await writes.get(JSON.stringify(scope))?.catch(()=>{});
    if(key&&latest.current.has(key))throw Error('视频草稿未保存，请重试后再规划。');
  }
  useEffect(()=>{
    const save=()=>void flush();
    const unregister=registerVideoFlush(scope,flush);
    window.addEventListener('pagehide',save);
    return ()=>{unregister();window.removeEventListener('pagehide',save);save();};
  },[sessionId,messageId,partition,scope.revision,scope.sourceDigest]);
  const rowKeys=JSON.stringify(rows.map(r=>r.key));
  useVideoEffect(()=>{
    const keys=new Set(rows.map(r=>r.key));
    for(const key of latest.current.keys())if(!keys.has(key)){
      pending.current.get(key)?.();
      latest.current.delete(key);
    }
    savedNote(old=>activeVideoEntries(rows,old));
    update(old=>activeVideoEntries(rows,old));
  },[rowKeys]);
  useEffect(()=>{
    if(!act?.revision){choose(undefined);job(undefined);return;}
    let live=true,timer:ReturnType<typeof setTimeout>;
    let tasksOnly=false;
    const known=new Set<string>();
    let wasProducing=false;
    async function poll(){
      try{
        if(!tasksOnly)await writes.get(JSON.stringify(scope))?.catch(()=>{});
        const version=saveVersion.current;
        const state=await api.video<State>({action:'state',scope,tasksOnly});
        if(!live)return;
        if(!tasksOnly&&version!==saveVersion.current){refresh();return;}
        readFailed('');ready(true);set(old=>({...state,receipts:state.receipts??old.receipts,cast:state.cast??old.cast,drafts:state.drafts??old.drafts,assets:state.assets??old.assets}));
        state.assets?.forEach(a=>known.add(a.id));
        if(tasksOnly&&state.takes.some(t=>t.output&&!known.has(t.output))){refresh();return;}
        const nowProducing=state.production?.status==='running'||state.production?.status==='stopping';
        if(wasProducing&&!nowProducing){refresh();return;}
        wasProducing=nowProducing;
        tasksOnly=true;
        if(nowProducing||state.takes.some(t=>['queued','running'].includes(t.status)))timer=setTimeout(poll,document.hidden?6000:1200);
      }catch(e){if(live){ready(false);readFailed((e as Error).message);if(e instanceof TypeError)timer=setTimeout(poll,5000);}}
    }
    void poll();
    return ()=>{live=false;clearTimeout(timer);};
  },[act,revision,rowKeys,workspace.epoch,artFeedVersion(media.records),media.voiceMix?.id,media.scoreChanged]);
  useEffect(()=>{
    if(!act?.revision||!act.content.beats.some(b=>['dialogue','narration'].includes(b.kind)))return;
    const c=new AbortController();
    status('loading');job(undefined);noteAudio('正在读取整幕配音…');
    async function sync(){
      const source=await voice.source(sessionId,partition,messageId,{screenplay:act!,signal:c.signal});
      const jobs=await voice.jobs(sessionId,partition,messageId,c.signal);
      const match=await verifiedActJob(voice,jobs,act!,source,c.signal);
      if(!c.signal.aborted){
        status(match&&match.status!=='ready'?'pending':'ready');
        job(match?.status==='ready'?match.id:undefined);
        noteAudio(match?(match.status==='ready'?'':match.status.startsWith('waiting-')?'配音服务等待恢复':'整幕配音尚在生成'):
          jobs.length?'旧版本、单句或选段无法覆盖当前整幕，请重新配音':'暂无整幕配音');
      }
    }
    let reading=false;
    const poll=async()=>{
      if(reading)return;
      reading=true;
      try{await sync();}catch{if(!c.signal.aborted){status('error');job(undefined);noteAudio('无法读取当前配音');}}
      finally{reading=false;}
    };
    void poll();
    const timer=setInterval(()=>void poll(),12000);
    return ()=>{c.abort();clearInterval(timer);};
  },[act,revision,media.bindings]);
  const cuts=React.useMemo(()=>act?prepareCuts(rows,act,data.assets,data.takes,media.characters,{scope,projection:workspace.projection}):[],
    [rows,act,data.assets,data.takes,media.characters,sessionId,partition,workspace.projection]);
  // Playback advances the clock many times per second. Share the resolved
  // pictures across the stage, paragraph list and script cards between edits.
  const pictures=React.useMemo(()=>act&&workspace.projection?
    pictureLinks(workspace.projection.shots,actImages({...scope,url:artUrl??''},media.records),
      {cuts,draft,assets:data.assets,stills:data.stills??{}},act.content.beats):undefined,
    [act,workspace.projection,media.records,cuts,drafts,data.drafts,data.assets,data.stills]);
  async function command(action:string,params:object={}){
    report('');lock(true);
    try{
      if(action==='export')failExport('');
      const result=await api.video<{asset?:Asset;receipt?:ExportReceipt}>({scope,action,...params});
      if(action==='setStill')refreshFrames();
      if(result.receipt)set(old=>({...old,receipts:[result.receipt!,...(old.receipts??[]).filter(r=>r.id!==result.receipt!.id)]}));
      if((result as {reused?:boolean}).reused)report('本镜已有任务在执行，未重复提交');
      refresh();
    }catch(e){if(action==='export')failExport('本次导出失败，未生成新片。'+(e as Error).message);else report((e as Error).message);}finally{lock(false);}
  }
  function currentBreaths(){
    const beats=act?.content.beats??[];
    return beats.flatMap(b=>{
      const a=hasBreathCue(b)&&media.breath(b,beats);
      return a?[{beatId:b.id,voiceId:a.voiceId,sampleId:a.sampleId,revision:a.revision}]:[];
    });
  }
  function exportAct(format:OutputFormat,audio:AudioPlan,signature?:string,allowGaps=false){
    if(act)void command('export',{format,audio,signature,allowGaps});
  }
  function putFrame(cut:Cut,a:Asset,role:VideoRef['role']){
    if(!a.mime.startsWith('image/'))return '请选择图片';
    if(a.sessionId&&(a.sessionId!==sessionId||a.partition!==partition))return '请使用本会话或公共资产';
    const d=draft(cut);
    if(d.engine!=='h3'&&(d.strict?role==='reference':role!=='reference'))return '请先切换云端参考模式';
    if(d.engine==='h3'&&role==='last'&&!['pair','rebound'].includes(d.preset))return '当前预设不使用尾帧';
    if(d.engine!=='h3'&&role==='last'&&!d.refs.some(r=>r.role==='first'))return '请先选择首帧';
    const refs=d.refs.filter(r=>(role==='reference'||r.role!==role)&&r.id!==a.id);
    if(d.refs.some(r=>r.id===a.id&&r.role!=='reference'&&r.role!==role))return '首尾帧需要不同的图片';
    const next={id:a.id,role};
    const proposed=role==='first'?[next,...refs]:[...refs,next];
    const fixed=continuityRefs(proposed,data.looks?.[cut.key]??[],data.assets);
    if(proposed.length>8||fixed.length+Number(d.engine!=='h3'&&d.audio)>8)return '参考槽已满，请先移除一份参考';
    if(d.engine!=='h3'){
      const reason=referenceProblem({...d,refs:fixed},[...data.assets,a],d.audio);
      if(reason)return reason;
    }
    if(role==='reference')edit(cut,{refs:proposed});
    else edit(cut,{frameState:{...frameStateFor(d,cut),[role]:{mode:'pinned',assetId:a.id}}});
    set(old=>old.assets.some(x=>x.id===a.id)?old:{...old,assets:[a,...old.assets]});
  }
  function target(key?:string,slot?:'first'|'last'){
    const index=cuts.findIndex(c=>c.key===key),cut=cuts[index];
    if(!cut)return;
    const {engine,audio,refs,strict}=draft(cut),local=engine==='h3';
    const limit=!local&&strict?2:!local&&audio?7:8;
    return {label:'当前：第 '+(index+1)+' 镜 · 参考 '+refs.length+'/'+limit+(slot?slot==='first'?' · 选择首帧':' · 选择尾帧':limit===7?' · 已预留人声':''),
      add(a:Asset){
        if(slot)return putFrame(cut,a,slot);
        if(a.sessionId&&(a.sessionId!==sessionId||a.partition!==partition))return '请使用本会话或公共资产';
        if(refs.some(r=>r.id===a.id))return '该素材已在本镜参考中';
        if(refs.length>=limit)return '参考槽已满，请先移除一份素材';
        if(a.voiceMix)return '整幕混音仅用于本地合片';
        if(local&&a.category==='audio')return '本地 H3 仅接受图片和视频参考';
        if(!local&&strict&&!a.mime.startsWith('image/'))return '严格帧模式只接受图片';
        const role:VideoRef['role']=(!local&&!strict)||!a.mime.startsWith('image/')?'reference':!refs.some(r=>r.role==='first')?'first':
          (!local||['pair','rebound'].includes(draft(cut).preset))&&!refs.some(r=>r.role==='last')?'last':'reference';
        edit(cut,{refs:[...refs,{id:a.id,role}]});
      }};
  }
  const selected=target(pick?.key,pick?.role);
  const receipts=(data.receipts??[]).map(r=>({...r,changes:receiptChanges(r,{
    mix:media.voiceMix,jobId,audioStatus,scoreChanged:media.scoreChanged})}));
  return {workspace,pictures,flush,stills:data.stills??{},spoken,focused,artUrl,round,putFrame,profiles:media.profiles,stageMedia:media,audioStatus,audioNote,refreshAudio,exportError,receipts,currentBreaths,mix:media.voiceMix,production:data.production,producing,
    resetDrafts:()=>{update({});latest.current.clear();pending.current.clear();savedNote({});},looks:data.looks??{},cast:data.cast??[],draft,saving:activeVideoEntries(cuts,saving),loaded,scope,act,target,nativeVideo,edit,report,saved:!!act?.revision,cuts,assets:data.assets,native,note:readError||note,jobId,busy:busy||producing||workspace.busy,command,refresh,exportAct,open:(key?:string,settings=false,role?:'first'|'last')=>choose({key,settings,role}),
    drawer:pick&&<AssetDrawer settings={pick.settings} target={selected?.label} pick={selected?.add} characters={media.characters} refresh={refresh} close={()=>choose(undefined)}/>};
}
export const VideoContext=createContext<(ReturnType<typeof useDesk>&ExportNavigation)|undefined>(undefined);
export function VideoDesk({media,act,rows,native,nativeAt,children,focused,artUrl,round,onLocateGap,onLocateVoice}:ExportNavigation&{focused?:string;artUrl?:string;round?:number;nativeAt:React.MutableRefObject<(ms:number)=>boolean>;media:Media;act?:ScreenplayAct;rows:{key:string;clip:ScreenplayH3Clip}[];native:boolean;children:React.ReactNode}){
  const allowed=canManageMedia();
  const value=useDesk(media,allowed?act:undefined,rows,native,focused,artUrl,round);
  useVideoEffect(()=>{nativeAt.current=ms=>{
    const el=value.nativeVideo.current;
    const audible=!!(native&&el&&el.dataset.output===videoAt(value.cuts,ms,value.focused)?.selected?.output&&
      el.readyState>=2&&!el.error&&!el.paused&&!el.ended&&!el.seeking&&hasAudio(el));
    if(el)el.muted=!audible;
    return audible;
  };return ()=>{nativeAt.current=()=>false;};},[native,value.cuts,value.focused,nativeAt]);
  return <VideoContext.Provider value={allowed?{...value,onLocateGap,onLocateVoice}:undefined}>{children}{value.drawer}</VideoContext.Provider>;
}
export function ProductionTools({reloadScripts}:{reloadScripts:()=>void}){
  const desk=useContext(VideoContext);
  if(!desk?.saved)return null;
  const saving=Object.values(desk.saving).some(note=>note!=='草稿已保存');
  return <>
    <ActProduction cast={desk.cast} scope={desk.scope} profiles={desk.profiles} voice={desk.jobId} mix={desk.mix} media={desk.stageMedia} act={desk.act} currentBreaths={desk.currentBreaths} audioNote={desk.audioNote} audioStatus={desk.audioStatus} refreshAudio={desk.refreshAudio} receipts={desk.receipts} state={desk.production} disabled={!desk.loaded||desk.busy||saving}
      refresh={desk.refresh} resetDrafts={desk.resetDrafts} reloadScripts={reloadScripts}/>
    {!!desk.receipts?.length&&<ReceiptHistory desk={desk}/>}
    <VideoMonitor takes={desk.cuts.flatMap(c=>c.takes)}/>
  </>;
}
function ReceiptHistory({desk}:{desk:Desk}){
  const [limit,more]=useState(5);
  const latest=desk.receipts[0]!;
  const changes=(r:ExportReceipt)=>r.changes;
  const changed=changes(latest);
  const description=(r:ExportReceipt)=>(r.automatic?'自动':'手动')+' · 剧本 v'+r.version+' · '+new Date(r.created).toLocaleString('zh-CN',{hour12:false});
  return <details className="va-receipts">
    <summary>成片记录 · {desk.receipts.length} 份　{description(latest)}　{changed.length?'上次成片 · '+changed.join('、'):trackLabel(latest)}</summary>
    {desk.receipts.slice(0,limit).map(r=><div key={r.id}>
      <div className="va-line"><strong>{description(r)}</strong><span>{r.format.ratio} · {r.format.height}p / {r.format.fps} fps · {trackLabel(r)}</span>
        <a href={assetUrl(r.id)} target="_blank" rel="noreferrer">预览</a>
        <a href={assetUrl(r.id)} download={r.name}>下载 MP4</a>
      </div>
      {!!changes(r).length&&<small className="sc-invalid">{changes(r).join('、')}。请核对版本后使用。</small>}
      <details><summary>{r.cuts.length} 镜 · 静帧 {r.frames.length} 段 · 黑场 {(r.black/1000).toFixed(2)} s</summary>
        {r.cuts.map((c,i)=><div key={c.clip}>镜头 {i+1} · {c.clip} · 版本 {c.takeId.slice(-8)} · {c.inMs}–{c.outMs??'片尾'} ms · {c.fit?'适配时长':'原速'}</div>)}
        {r.frames.map((f,i)=><div key={i}>静帧 {f.assetId.slice(-8)} · {f.start}–{f.start+f.duration} ms</div>)}
      </details>
    </div>)}
    {limit<desk.receipts.length&&<button onClick={()=>more(limit+5)}>查看更多成片</button>}
  </details>;
}
export function VideoTools({clock}:{clock:number}){
  const desk=useContext(VideoContext);
  if(!desk)return null;
  const active=desk.cuts.find(c=>c.key===desk.focused)??desk.cuts.find(c=>c.clip.startMs<=clock&&clock<c.clip.startMs+c.clip.durationMs);
  return <>{active&&<VideoSource desk={desk} cut={active}/>}<button onClick={()=>desk.open(active?.key)}>📦 视觉资产库</button>
    <small>{desk.target(active?.key)?.label??'当前位置无定稿镜头'}</small>
    {desk.saved&&desk.note&&<small role="alert">{desk.note}</small>}</>;
}
export function ExportButton(){
  const desk=useContext(VideoContext);
  return desk?.saved?<ExportControl desk={desk}/>:null;
}
function exportLocations(plan:Coverage,desk:Desk){
  const cuts=new Map(desk.cuts.map((cut,i)=>[cut.key,{cut,label:'第 '+(i+1)+' 镜'}]));
  const beats=new Map([...(desk.act?.content.beats??[])].sort((a,b)=>a.startMs-b.startMs)
    .map((beat,i)=>[beat.id,{beat,label:'第 '+(i+1)+' 段'}]));
  let outdated=false;
  type Link={label:string;target:GapTarget};
  const ranges:{startMs:number;endMs?:number;links:Link[]}[]=plan.gapRanges?.map(({startMs,endMs,clipKeys,beatIds})=>{
    const links:Link[]=[];
    const covers=(b:{startMs:number;durationMs:number})=>b.startMs<=startMs&&endMs<=b.startMs+b.durationMs;
    for(const clipKey of clipKeys){
      const row=cuts.get(clipKey);
      if(!row||!covers(row.cut.clip)||row.cut.selected?.output){outdated=true;continue;}
      links.push({label:row.label,target:{atMs:startMs,clipKey}});
    }
    for(const beatId of beatIds){
      const row=beats.get(beatId);
      if(!row||!covers(row.beat)){outdated=true;continue;}
      links.push({label:row.label,target:{atMs:startMs,beatId}});
    }
    return {startMs,endMs,links};
  })??plan.gaps.map(startMs=>({startMs,links:[]})); // Never guess an old server's end time or affected cut.
  const unselected:Link[]=[];
  for(const clipKey of plan.unselected){
    const row=cuts.get(clipKey);
    if(!row||row.cut.selected?.output){outdated=true;continue;}
    unselected.push({label:row.label,target:{atMs:row.cut.clip.startMs,clipKey}});
  }
  return {ranges,unselected,outdated};
}
function ExportControl({desk}:{desk:Desk}){
  const [plan,check]=useState<Coverage>(),[pending,wait]=useState(false);
  const [choice,chooseTrack]=useState<string>(),[includeBreaths,withBreaths]=useState(true);
  const [gaps,allowGaps]=useState(false);
  const {selected:track,stale,message,unresolved}=trackChoice({mix:desk.mix,jobId:desk.jobId,
    audioStatus:desk.audioStatus,spoken:desk.spoken,scoreChanged:desk.stageMedia?.scoreChanged},choice);
  const [format,set]=useState<OutputFormat>({ratio:'16:9',height:720,fps:30});
  const modal=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(plan)modal.current?.showModal();},[plan]);
  const inspect=async()=>{
    wait(true);
    chooseTrack(undefined);allowGaps(false);desk.refreshAudio();
    withBreaths(true);
    const first=desk.cuts.find(c=>c.selected)?.selected;
    if(first)set(f=>({...f,ratio:first.ratio,height:first.resolution==='1080p'?1080:720}));
    try{check(await api.video<Coverage>({action:'coverage',scope:desk.scope}));}
    catch(e){desk.report((e as Error).message);}finally{wait(false);}
  };
  const breaths=plan?desk.currentBreaths():[];
  const previous=desk.receipts?.[0];
  const seconds=(ms:number)=>(ms/1000).toFixed(ms%10?3:2)+' 秒';
  const locations=plan&&exportLocations(plan,desk);
  const locate=(target:GapTarget)=>{
    if(!desk.onLocateGap||locations?.outdated)return;
    modal.current?.close();
    check(undefined);
    desk.onLocateGap(target);
  };
  return <><button disabled={desk.busy||!desk.saved||pending} onClick={()=>void inspect()}>{pending?'检查画面…':desk.busy?'处理中…':'导出本幕 MP4'}</button>
    {previous&&<><a href={assetUrl(previous.id)} target="_blank" rel="noreferrer">上次成片{previous.changes.length?' · 待核对':''}</a>
      <a href={assetUrl(previous.id)} download={previous.name}>下载上次 MP4</a></>}
    {desk.exportError&&<small className="sc-invalid" role="alert">{desk.exportError}</small>}
    {plan&&locations&&<dialog className="va-export" aria-label="导出检查" ref={modal} onClose={()=>check(undefined)}>
      <h3>导出检查 · {seconds(plan.duration)}</h3>
      <p>已选视频 {seconds(plan.video)}　静帧 {seconds(plan.still)}　黑场 {seconds(plan.black)}</p>
      {locations.outdated&&<p className="sc-invalid" role="alert">镜头或选片已变化，请重新读取本幕后再检查。</p>}
      {plan.black>0&&<>
        <p className="sc-invalid">以下时段缺少画面，导出时将出现黑场。</p>
        <div className="va-gap-list" aria-label="黑场位置">
          {locations.ranges.map(({startMs,endMs,links})=>{
            const range=endMs===undefined?seconds(startMs)+' 起':seconds(startMs)+' – '+seconds(endMs);
            return <div className="va-gap-row" key={startMs}>
              <span>{range}</span>
              {(links.length?links:[{label:'时间轴',target:{atMs:startMs}}]).map(({label,target})=>
                <button key={label} type="button" aria-label={'定位'+range+' · '+label}
                  disabled={!desk.onLocateGap||locations.outdated} onClick={()=>locate(target)}>{label}</button>)}
            </div>;
          })}
        </div>
      </>}
      {plan.black>0&&<label><input type="checkbox" checked={gaps} onChange={e=>allowGaps(e.target.checked)}/> 已核对缺口，允许导出黑场</label>}
      {!!locations.unselected.length&&<div className="va-unselected">尚未选用视频
        {locations.unselected.map(({label,target})=><button key={label} type="button" disabled={!desk.onLocateGap||locations.outdated}
          aria-label={'定位未选用视频的'+label} onClick={()=>locate(target)}>{label}</button>)}
      </div>}
      {desk.cuts.some(c=>c.takes.some(running))&&<p>仍有任务未完成，导出只使用已选版本。</p>}
      <label>导出音轨 <select value={track} onChange={e=>chooseTrack(e.target.value)}>
        {unresolved&&<option disabled value="?">待核对，请选择音轨</option>}
        {stale&&<option disabled value={track}>所选版本已变化，请重新选择</option>}
        {desk.mix&&<option value={'mix:'+desk.mix.id}>声音演绎 · 已发布混音 {desk.mix.id.slice(-8)}</option>}
        {desk.jobId&&<option value={'job:'+desk.jobId}>整幕配音 · {desk.jobId.slice(-8)}</option>}
        <option value="">不含对白人声</option>
      </select></label>
      {(message||stale)&&<p role="status">{message||'原音轨版本已变化。'} <button onClick={desk.refreshAudio}>重新核对音轨</button>{' '}
        {desk.onLocateVoice&&<button type="button" onClick={()=>{
          modal.current?.close();check(undefined);desk.onLocateVoice?.();
        }}>前往声音演绎</button>}
      </p>}
      {!!breaths.length&&<label><input type="checkbox" checked={includeBreaths} onChange={e=>withBreaths(e.target.checked)}/> 叠加气声 {breaths.length} 段</label>}
      <p>{!desk.jobId&&!desk.mix&&desk.audioNote?desk.audioNote+'。':''}视频自带原声仅供试听。</p>
      <div className="va-line">
        <select aria-label="成片画幅" value={format.ratio} onChange={e=>set({...format,ratio:e.target.value as Take['ratio']})}>
          <option value="16:9">横屏 16:9</option><option value="9:16">竖屏 9:16</option><option value="1:1">方形 1:1</option>
        </select>
        <select aria-label="成片短边" value={format.height} onChange={e=>set({...format,height:Number(e.target.value) as 720|1080})}>
          <option value="720">720p</option><option value="1080">1080p</option>
        </select>
        <select aria-label="成片帧率" value={format.fps} onChange={e=>set({...format,fps:Number(e.target.value) as 24|25|30})}>
          {[24,25,30].map(n=><option key={n} value={n}>{n} fps</option>)}
        </select>
      </div>
      <button onClick={()=>check(undefined)}>返回检查</button>{' '}
      <button className="sc-primary" disabled={locations.outdated||stale||unresolved||!plan.video&&!plan.still||plan.black>0&&!gaps||desk.busy} onClick={()=>{
        desk.exportAct(format,{mixId:track.startsWith('mix:')?desk.mix?.id:undefined,
          jobId:track.startsWith('job:')?desk.jobId:undefined,breaths:includeBreaths?breaths:[]},plan.signature,gaps);check(undefined);}}>确认导出</button>
    </dialog>}
  </>;
}
function hasAudio(video:HTMLVideoElement){
  const el=video as HTMLVideoElement&{audioTracks?:{length:number};mozHasAudio?:boolean;webkitAudioDecodedByteCount?:number};
  return !!(el.audioTracks?.length||el.mozHasAudio||el.webkitAudioDecodedByteCount);
}
export function StageVideo({ms,playing,fallback}:{ms:number;playing:boolean;fallback:React.ReactNode}){
  const desk=useContext(VideoContext),cut=videoAt(desk?.cuts??[],ms,desk?.focused),id=cut?.selected?.output;
  const video=useRef<HTMLVideoElement>(null),[failed,fail]=useState('');
  const sync=()=>{
    const el=video.current;
    if(!el||!cut)return;
    if(!playing){el.muted=true;el.pause();}
    if(!Number.isFinite(el.duration))return;
    const {start,end,rate}=playbackWindow(cut.selected!,el.duration*1000,cut.clip.durationMs);
    const elapsed=(ms-cut.clip.startMs)*rate+start;
    const target=Math.min(elapsed,Math.max(0,end-24))/1000;
    if(elapsed>=end){el.muted=true;el.pause();if(Math.abs(el.currentTime-target)>.035)el.currentTime=target;return;}
    if(Math.abs(el.currentTime-target)>(playing?0.12:0.025))el.currentTime=target;
    el.playbackRate=rate;
    if(playing&&el.readyState>=2&&el.paused&&!el.ended)void el.play().catch(e=>{
      if(e.name!=='AbortError'&&video.current===el)fail(id!);
    });
  };
  useVideoEffect(()=>{
    if(!desk||!video.current)return;
    const el=video.current;
    desk.nativeVideo.current=el;
    return ()=>{el.pause();if(desk.nativeVideo.current===el)desk.nativeVideo.current=null;};
  },[id,failed,desk?.nativeVideo]);
  useVideoEffect(sync,[id,ms,playing,desk?.native]);
  return id&&id!==failed?<video className="va-stage" key={id} ref={video} muted playsInline preload="auto"
    data-output={id} onCanPlay={sync} onLoadedMetadata={sync} onError={()=>fail(id)} src={assetUrl(id)}/>:<>{fallback}</>;
}
const presets={close:'特写微动 · 首帧 1.0',pair:'双人交互 · 首尾 1.0',turn:'转头切角 · ref 0.60',rebound:'接触回弹 · 0.80 / 0.55'};
type Desk=NonNullable<React.ContextType<typeof VideoContext>>;
function VideoSource({desk,cut}:{desk:Desk;cut:Cut}){
  const workspace=desk.workspace;
  const shot=videoShot(cut,workspace?.projection,workspace?.activeShotId);
  const source=shot?.cuts.find(c=>c.cutId===cut.cutId||!cut.cutId&&c.source?.materialId+':'+c.source?.clipIndex===cut.key)?.source;
  const draft=desk.draft(cut);
  const changed=draft.prompt!==cut.clip.prompt;
  return <small className="va-shot-source" data-changed={changed} title={source?'分镜定稿 '+source.materialId+' · 第 '+(source.clipIndex+1)+' 镜':undefined}>
    {shot&&<strong>{workspace.label(shot.shotId)}</strong>}
    {source?'定稿 '+source.materialId.slice(-6):'分镜定稿'} · {changed?draft.promptChanged?'新定稿待核对':'手改草稿':'同步'}
  </small>;
}
function problem(desk:Desk,cut:Cut,d:VideoDraft){
  if(!desk.loaded)return '正在读取镜头与草稿…';
  if(cut.takes.some(running))return '本镜正在生成，完成后可重抽';
  if(cut.selected?.locked)return '已锁定，解锁后可重抽';
  if(!d.prompt.trim())return '请填写视频提示词';
  if(d.engine!=='h3'&&d.strict&&!d.refs.some(r=>r.role==='first'))return '严格帧模式需要首帧';
  if(d.engine!=='h3'&&d.audio&&!desk.jobId)return desk.mix?'发布混音仅限本地合片，云端对齐需要普通整幕配音。可取消对齐。':'没有匹配的普通整幕配音，请先配音或取消对齐人声';
  const looks=desk.looks?.[cut.key]??[];
  if(looks.length&&d.engine!=='h3')return '本镜使用本地外观锁，切换云端前请先解除';
  return referenceProblem({...d,refs:continuityRefs(d.refs,looks,desk.assets)},desk.assets,d.engine!=='h3'&&d.audio);
}
function submission(desk:Desk,cut:Cut,d:VideoDraft){
  return {options:{...d,clip:cut.key},audio:d.engine!=='h3'&&d.audio?{jobId:desk.jobId,breaths:[]}:undefined};
}
function TakeCard({t,index,desk,restore}:{t:Take;index:number;desk:Desk;restore:(t:Take)=>void}){
  const [start,enter]=useState(String((t.inMs??0)/1000)),[stop,leave]=useState(t.outMs?String(t.outMs/1000):'');
  const [fit,adapt]=useState(!!t.fit);
  const id=t.id;
  return <article className="va-version" data-picked={t.selected}>
    <div className="va-line"><b>版本 {index+1} · {t.selected?'已选用':({queued:'排队中',running:'生成中',ready:'已出片',failed:'失败',cancelled:'已取消'})[t.status]}</b>
      {t.output&&!t.selected&&<button disabled={desk.busy||desk.cuts.find(c=>c.key===t.clip)?.selected?.locked} onClick={()=>void desk.command('select',{id})}>选用</button>}
      {t.selected&&<button disabled={desk.busy} onClick={()=>void desk.command('lock',{id,locked:!t.locked})}>{t.locked?'解锁':'锁定'}</button>}
      {t.engine==='h3'&&t.output&&t.quality==='standard'&&<button disabled={desk.busy||t.locked} onClick={()=>void desk.command('upscale',{id})}>仅超分 · 不重抽</button>}
      {running(t)?<button onClick={()=>void desk.command('cancel',{id})}>取消任务</button>:<button onClick={()=>restore(t)}>恢复参数</button>}
    </div>
    <small>{t.engine==='h3'?'H3 · '+(t.quality==='preview'?'初采':t.quality==='standard'?'标准':t.upscaleSource?'独立超分':'精修'):t.engine==='fast'?'Seedance Fast':'Seedance'} · {t.ratio} · {t.refs.length} 份参考
      {t.finished?' · '+Math.round((t.finished-t.created)/1000)+' 秒耗时':''}</small>
    {t.progress&&<NodeMeter event={t.progress}/>}
    {t.error&&<small role="alert">{t.error}</small>}
    {t.remote&&t.status==='failed'&&<button disabled={desk.busy} onClick={()=>void desk.command('resume',{id})}>继续查询或下载 · 不重发</button>}
    {t.output&&<video src={assetUrl(t.output)} preload="none" controls playsInline/>}
    {t.output&&<details><summary>{t.fit?'适配时长':'原速裁尾'} · 剪辑范围</summary>
      <label>入点（秒）<input type="number" min="0" step=".01" value={start} onChange={e=>enter(e.target.value)}/></label>
      <label>出点（秒）<input type="number" min="0" step=".01" placeholder="源片末尾" value={stop} onChange={e=>leave(e.target.value)}/></label>
      <label><input type="checkbox" checked={fit} onChange={e=>adapt(e.target.checked)}/> 变速适配镜头时长</label>
      <button disabled={desk.busy||t.locked} onClick={()=>void desk.command('trim',{id,timing:{fit,inMs:Math.round(+start*1000),outMs:stop?Math.round(+stop*1000):undefined}})}>应用到舞台与导出</button>
    </details>}
    <details><summary>生成记录</summary>{t.looks?.map(l=><p key={l.id}>{l.name} · {l.appearance} · {l.outfit}</p>)}<small>{t.remote&&'云任务 '+t.remote}{t.seed!==undefined&&'种子 '+t.seed}</small><p>{t.prompt}</p></details>
  </article>;
}
export function VideoStrip({clipKey,clip}:{clipKey:string;clip:ScreenplayH3Clip}){
  const desk=useContext(VideoContext),cut=desk?.cuts.find(c=>c.key===clipKey);
  const [checking,wait]=useState(false),[error,warn]=useState('');
  const [undoRefs,undo]=useState<{key:string;before:VideoDraft;after:VideoRef[]}>();
  const live=useRef(true);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  const strip=useRef<HTMLElement>(null);
  const destination=desk?.workspace?.frameTarget;
  useEffect(()=>{
    if(!destination?.role||destination.cutId!==cut?.cutId)return;
    strip.current?.querySelector<HTMLElement>('[data-frame-slot="'+destination.role+'"]')?.focus();
  },[destination,cut?.cutId,desk?.loaded]);
  if(!desk||!cut)return null;
  const d=desk.draft(cut);
  const state=frameStateFor(d,cut);
  const workspace=desk.workspace;
  const shot=videoShot(cut,workspace?.projection,workspace?.activeShotId);
  const {engine,audio,preset,refs,strict,ratio,resolution,prompt}=d;
  const patch=(value:Partial<VideoDraft>)=>{warn('');desk.edit(cut,value);};
  const cloud=engine!=='h3',limit=cloud&&strict?2:cloud&&audio?7:8;
  const issue=problem(desk,cut,d);
  const looks=desk.looks?.[cut.key]??[];
  const capacity=limit-Math.max(0,continuityRefs(refs,looks,desk.assets).length-refs.length);
  const pair=cloud||preset==='pair'||preset==='rebound';
  const ordinary=automatic(cut,engine,preset,strict).filter(r=>r.role==='reference');
  const slots=cloud&&!strict?[]:missingFrameRefs(cut,refs,pair).filter(r=>r.role==='reference'||state[r.role].mode!=='empty');
  const filled=addMissingRefs(refs,[...slots,...ordinary],capacity);
  const stillId=desk.stills?.[clipKey];
  const setStill=(assetId:string|null,preferred=false)=>{
    if(assetId&&preferred)void workspace.sync(videoFrameSync(cut,'still',assetId,true,shot?.shotId));
    else void desk.command('setStill',{still:{clip:clipKey,assetId,previousId:stillId??null}});
  };
  const savePrompt:SavePrompt=async(text,mode)=>{
    wait(true);warn('');
    try{
      if(mode!=='draft')return !!await workspace.sync(videoPromptSync(cut,text,mode==='art',shot?.shotId));
      patch({prompt:text});
      await desk.flush(clipKey);
      return true;
    }catch(e){warn((e as Error).message);return false;}
    finally{if(live.current)wait(false);}
  };
  // The execution order spans groups. A boundary with a real time gap is
  // not a continuity suggestion, but a selected video can still be sampled.
  const prior=desk.cuts[desk.cuts.indexOf(cut)-1];
  const previous=prior?.selected;
  const priorTail=prior&&prior.clip.startMs+prior.clip.durationMs===clip.startMs&&desk.draft(prior).refs.find(r=>r.role==='last');
  const previousTail=priorTail?desk.assets.find(a=>a.id===priorTail.id):undefined;
  const next=desk.cuts[desk.cuts.indexOf(cut)+1];
  const linked=next&&clip.startMs+clip.durationMs===next.clip.startMs&&desk.draft(next).refs.find(r=>r.role==='first');
  const linkImage=linked&&desk.assets.find(a=>a.id===linked.id&&!refs.some(r=>r.id===a.id));
  async function inherit(){
    if(!previous||!desk||!cut)return;
    wait(true);
    try{
      const {asset}=await api.video<{asset:Asset}>({action:'endFrame',scope:desk.scope,id:previous.id});
      if(!live.current)return;
      const problem=desk.putFrame(cut,asset,'first');
      if(problem)warn(problem);
      desk.refresh();
    }catch(e){warn((e as Error).message);}finally{wait(false);}
  }
  function reconfigure(next:Partial<VideoDraft>){
    const config={...d,...next};
    if(d.engine==='h3'&&config.engine==='h3'){patch(next);return;}
    const supportsLast=config.engine!=='h3'||config.preset==='pair'||config.preset==='rebound';
    const matched=automatic(cut!,config.engine,config.preset,config.strict);
    const proposed:VideoRef[]=refs.length?refs.flatMap<VideoRef>(r=>{
      if(config.engine!=='h3')return config.strict?(r.role==='reference'?[]:[r]):[{...r,role:'reference'}];
      if(desk!.assets.find(a=>a.id===r.id)?.category==='audio')return [];
      return r.role==='last'&&!supportsLast?[]:[r];
    }):d.manualRefs?[]:matched.slice();
    if(!d.manualRefs)for(const ref of matched)if(ref.role!=='reference'&&state[ref.role].mode==='auto'&&proposed.length<8&&!proposed.some(r=>r.id===ref.id||r.role===ref.role))proposed.push(ref);
    if(refs.length&&JSON.stringify(proposed)!==JSON.stringify(refs)&&
      !window.confirm('切换将保留兼容参考，移除不适用的素材并尝试补齐首尾帧。继续吗？'))return;
    patch({...next,refs:proposed});
  }
  const setRole=(i:number,role:VideoRef['role'])=>patch({refs:refs.map((r,j)=>j===i?{...r,role}:role!=='reference'&&r.role===role?{...r,role:refs[i]!.role}:r)});
  const move=(i:number,j:number)=>{const copy=[...refs];copy.splice(j,0,...copy.splice(i,1));patch({refs:copy});};
  function restore(t:Take){
    if(!window.confirm('用这个版本的参数替换本镜草稿？不会提交生成。'))return;
    patch({engine:t.engine,preset:t.preset,refs:t.refs,prompt:t.prompt,ratio:t.ratio,resolution:t.resolution,seed:t.seed,
      quality:t.quality??'refine',audio:false,strict:t.engine!=='h3'&&t.refs.some(r=>r.role==='first')});
  }
  const seconds=cloud?Math.max(5,Math.ceil(clip.targetDurationMs/1000)):clip.targetDurationMs/1000;
  async function submit(){
    if(issue||!desk||!cut)return;
    wait(true);warn('');
    try{
      if(cloud){
        const list=refs.map(r=>desk.assets.find(a=>a.id===r.id)?.name).join('、');
        if(!window.confirm('发送到火山方舟，可能计费。请求 '+seconds+' 秒，'+resolution+'。\n发送当前提示词'+(list?'及 '+list:'')+(audio?'和普通整幕配音 '+desk.jobId?.slice(-8)+' 的本镜片段（不发送演绎混音）':'')+'。确认生成？'))return;
      }else{
        const status=await api.inspect();
        if(!status.ffmpeg)throw Error('请先配置 FFmpeg');
        if(status.h3!=='节点及模型已就绪')throw Error('H3 · '+status.h3);
        if(d.quality==='refine'&&status.anime!=='节点及模型已就绪')throw Error('超分 · '+status.anime);
      }
      if(!live.current)return;
      await desk.command('generate',submission(desk,cut,d));
    }catch(e){warn((e as Error).message);}finally{wait(false);}
  }
  return <section className="va-strip" ref={strip}>
    <div className="va-line"><b>生成设置</b><small role="status">{desk.saving[clipKey]}</small><button onClick={()=>desk.open(undefined,true)}>服务检查</button></div>
    <VideoLooks cuts={desk.cuts} current={cut} assets={desk.assets} cast={desk.cast??[]} looks={desk.looks??{}} command={desk.command} busy={desk.busy}/>
    <fieldset disabled={!desk.loaded||checking||desk.producing||workspace?.busy}>
    <div className="va-line"><select aria-label="视频引擎" value={engine} onChange={e=>{
      const next=e.target.value as Engine;
      reconfigure({engine:next,strict:false,audio:false,resolution:next==='fast'&&resolution==='1080p'?'720p':resolution});
    }}>
      <option value="h3">本地 · MiniMax H3</option><option value="seedance">云端 · Seedance 2.0</option><option value="fast">云端 · Seedance Fast</option>
    </select>
    {!cloud?<select aria-label="镜头强度预设" value={preset} onChange={e=>reconfigure({preset:e.target.value as Preset})}>
      {Object.entries(presets).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>:
      <select aria-label="云端参考模式" value={strict?'frame':'multi'} onChange={e=>reconfigure({strict:e.target.value==='frame',audio:false})}>
        <option value="multi">多参考 · 不锁帧</option><option value="frame">严格首帧 / 首尾帧</option>
      </select>}</div>
    <div className="va-line">
      <select value={ratio} aria-label="画幅" onChange={e=>patch({ratio:e.target.value as Take['ratio']})}>{['16:9','9:16','1:1'].map(x=><option key={x}>{x}</option>)}</select>
      {cloud?<select aria-label="分辨率" value={resolution} onChange={e=>patch({resolution:e.target.value as Take['resolution']})}>{['480p','720p','1080p'].map(x=><option disabled={engine==='fast'&&x==='1080p'} key={x}>{x}</option>)}</select>:
      <select aria-label="本地质量" value={d.quality} onChange={e=>patch({quality:e.target.value as Take['quality']})}><option value="preview">快速预演 · 初采</option><option value="standard">标准 · 双采</option><option value="refine">精修 · 双采及超分</option></select>}
    </div>
    {cloud&&!strict&&<label><input type="checkbox" checked={audio} disabled={!audio&&refs.length>=8} onChange={e=>patch({audio:e.target.checked})}/> 云端对齐人声 · {desk.jobId?'普通整幕配音 '+desk.jobId.slice(-8):'暂无普通整幕配音'}（演绎混音只用于本地合片）</label>}
    <div className="va-line"><b>参考素材 {refs.length}/{limit}</b>
      <button disabled={filled.length===refs.length} title="保留手选参考，只填入缺少的自动匹配素材" onClick={()=>{
        undo({key:clipKey,before:d,after:filled});patch({refs:filled});
      }}>只补空槽 · {filled.length-refs.length}</button>
      {undoRefs?.key===clipKey&&JSON.stringify(undoRefs.after)===JSON.stringify(refs)&&<button onClick={()=>{
        const prior=undoRefs.before;
        patch({refs:prior.refs,manualRefs:prior.manualRefs,frameState:frameStateFor(prior,cut)});undo(undefined);
      }}>撤销补齐</button>}
      <button disabled={refs.length>=limit} onClick={()=>desk.open(clipKey)}>＋ 添加</button></div>
    <VideoFrames ratio={ratio} clipKey={clipKey} scope={desk.scope} round={desk.round} artUrl={desk.artUrl}
      frameState={state} setMode={(role,mode)=>patch({frameState:{...state,[role]:{mode}}})}
      enableTail={()=>patch({preset:'pair'})} beforePlan={()=>desk.flush(clipKey)} previousTail={previousTail}
      promote={async(role,asset,preferred)=>!!await workspace.sync(videoFrameSync(cut,role,asset.id,preferred,shot?.shotId))}
      firstIds={cut.firstIds} lastIds={cut.lastIds} candidates={cut.candidates??[]} multiOnly={cloud&&!strict} strict={cloud&&strict} still={stillId}
      setStill={setStill} linkImage={linkImage||undefined} full={refs.length>=capacity}
      assets={desk.assets} refs={refs} pair={pair} wait={wait} refresh={desk.refresh}
      open={role=>desk.open(clipKey,false,role)} put={(asset,role)=>desk.putFrame(cut,asset,role)}/>
    <div className="va-line" data-frame-slot="still" tabIndex={-1}>
      <b>成片静帧</b>
      {stillId&&<><a href={assetUrl(stillId)} target="_blank" rel="noreferrer">查看静帧</a>
        <button disabled={desk.busy} onClick={()=>setStill(stillId,true)}>设为静帧并同步为本镜优先配图</button>
        <button disabled={desk.busy} onClick={()=>setStill(null)}>撤下静帧</button></>}
      {refs.some(r=>r.role==='first'&&r.id!==stillId)&&<button disabled={desk.busy} onClick={()=>setStill(refs.find(r=>r.role==='first')!.id)}>
        {stillId?'用首帧替换静帧':'用首帧作静帧'}</button>}
    </div>
    <small>{stillId?'无已选视频时用指定静帧试排和合片。':'首尾帧仅用于视频生成。无已选视频时按原配图试排和合片，缺图处为黑场。'}</small>
    {previous&&(!cloud||strict)&&<button disabled={refs.length===limit&&!refs.some(r=>r.role==='first')} onClick={()=>void inherit()}>取上一镜已选视频末帧作为首帧</button>}
    {refs.map((r,i)=>{
      const a=desk.assets.find(a=>a.id===r.id);
      return <div className="va-ref" key={r.id} draggable onDragStart={e=>e.dataTransfer.setData('text/plain',String(i))}
        onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();const from=Number(e.dataTransfer.getData('text/plain'));if(refs[from])move(from,i);}}>
        {a?.mime.startsWith('image/')?<a href={assetUrl(r.id)} target="_blank" rel="noreferrer"><img src={assetUrl(r.id)} alt={a.name}/></a>:<span>{a?.category}</span>}
        <span title={a?.name}>{a&&<small>{{character:'人物',outfit:'服装',scene:'场景',keyframe:'关键帧',video:'动作',audio:'音频'}[a.category]}{a.characterKey?' · '+a.characterKey:''}</small>}{a?.name??'素材失效'}</span>
        <select aria-label="参考用途" disabled={!a?.mime.startsWith('image/')||cloud&&!strict} value={r.role} onChange={e=>setRole(i,e.target.value as VideoRef['role'])}>
          {!strict&&<option value="reference">参考</option>}<option value="first">首帧</option>{(cloud||preset==='pair'||preset==='rebound'||r.role==='last')&&<option value="last">尾帧</option>}</select>
        <button disabled={!i} aria-label="前移参考" onClick={()=>move(i,i-1)}>↑</button><button aria-label="移除参考" onClick={()=>patch({refs:refs.filter(x=>x!==r)})}>×</button>
      </div>;
    })}
    <details><summary>提示词与高级参数{prompt!==clip.prompt?' · 已修改':''}</summary>
      {prompt!==clip.prompt&&<small>生成使用下方草稿，分镜定稿保持原文。</small>}
      <textarea aria-label="视频提示词" maxLength={12000} value={prompt} rows={5} onChange={e=>patch({prompt:e.target.value})}/>
      <small>{prompt.length} / 12000 · 同步只改本镜，已有成图保留</small>
      <VideoPromptActions prompt={prompt} save={savePrompt}/>
      {!!d.alternatePrompts?.length&&<details><summary>合并前保留的其他手改稿 · {d.alternatePrompts.length}</summary>
        {d.alternatePrompts.map((text,i)=><section key={i}><p>{text}</p><button onClick={()=>patch({prompt:text})}>恢复到视频草稿</button></section>)}
      </details>}
      <button onClick={()=>patch({prompt:clip.prompt})}>恢复分镜提示词</button>
      {!cloud&&<label>种子 · 留空随机<input type="number" min="0" max="2147483647" value={d.seed??''} onChange={e=>patch({seed:e.target.value?Math.min(2147483647,Math.max(0,Math.floor(+e.target.value))):undefined})}/></label>}
    </details>
    {!cloud&&<VideoRevision cut={cut} scope={desk.scope} draft={d} save={savePrompt}/>}
    <small>时间轴 {clip.durationMs/1000} 秒 · 请求 {seconds} 秒 · 默认原速裁尾</small>
    {cloud&&<small>将向火山方舟发送所选素材与提示词，可能计费。音频最长 15 秒。</small>}
    {(issue||error)&&<small role="alert">{issue||error}</small>}
    <button className="sc-primary" disabled={desk.busy||checking||!!issue} onClick={()=>void submit()}>{checking?'检查中…':cloud?'发送到云端生成':'生成本地视频'}</button>
    </fieldset>
    {desk.saving[clipKey]?.startsWith('保存失败')&&<button onClick={()=>patch({})}>重试保存</button>}
    {cut.takes.length>0&&<h4>版本记录 · {cut.takes.length}</h4>}
    <TakeComparison takes={cut.takes} disabled={desk.busy||!!cut.selected?.locked} select={id=>void desk.command('select',{id})}/>
    {[...cut.takes].reverse().map((t,i)=><TakeCard key={t.id} t={t} index={cut.takes.length-i-1} desk={desk} restore={restore}/>)}
  </section>;
}

export function Batch({desk,overview=false}:{desk:Desk;overview?:boolean}){
  const [message,note]=useState(''),[busy,lock]=useState(false);
  const active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  const submit=async(retry:boolean)=>{
    const jobs=desk.cuts.flatMap((cut,i)=>{
      const d=desk.draft(cut);
      if(cut.takes.some(t=>t.output||running(t))||!!cut.takes.length!==retry||d.engine!=='h3'||problem(desk,cut,d))return [];
      return [{cut,d,i}];
    });
    if(!jobs.length){note('没有符合条件的本地镜头。请核对首帧、预设和版本状态。');return;}
    const available=Math.max(0,12-desk.cuts.flatMap(c=>c.takes).filter(running).length);
    const queue=jobs.slice(0,available);
    if(!queue.length){note('队列已满，请稍后再试');return;}
    const summary=queue.map(({i})=>i+1).join('、');
    if(!window.confirm('仅提交本地 H3 镜头 '+summary+'，共 '+queue.length+' 条。将占用 GPU，可能卸载声音模型。其余镜头不提交。'))return;
    lock(true);
    const failed:number[]=[];
    try{
      const status=await api.inspect();
      if(!status.ffmpeg||status.h3!=='节点及模型已就绪')throw Error(!status.ffmpeg?'请配置 FFmpeg':status.h3);
      for(const {cut,d,i} of queue){
        if(!active.current)break;
        if(d.quality==='refine'&&status.anime!=='节点及模型已就绪'){failed.push(i+1);continue;}
        try{await api.video({action:'generate',scope:desk.scope,...submission(desk,cut,d)});}
        catch{failed.push(i+1);}
      }
      note(failed.length?'未确认提交：第 '+failed.join('、')+' 镜。请刷新核对。':'本地任务已提交');
    }catch(e){note((e as Error).message);}finally{lock(false);desk.refresh();}
  };
  return <details><summary>{overview?'只补缺失视频':'本地批量制作'}</summary>
    <small>仅处理参考齐全、没有成片的本地镜头。每次最多 12 条，离开面板将停止后续提交。</small>
    <button disabled={busy||!desk.loaded||desk.producing} onClick={()=>void submit(false)}>生成待拍镜头</button>{' '}
    <button disabled={busy||!desk.loaded||desk.producing} onClick={()=>void submit(true)}>重试未出片镜头</button>
    <small role="status">{message}</small>
  </details>;
}
export function VideoWorkspace({clock,selected,focus,go,children,needsSave,loading,playing,locateRequest}:{
  clock:number;selected:string;focus:(key:string)=>void;go:()=>void;children:React.ReactNode;needsSave:boolean;loading:boolean;playing:boolean;locateRequest?:GapTarget;
}){
  const desk=useContext(VideoContext);
  const [filter,show]=useState('全部');
  const [editing,pin]=useState('');
  const list=useRef<HTMLElement>(null);
  const located=useRef<GapTarget>();
  const current=desk?.cuts.find(c=>c.key===desk.focused)??desk?.cuts.find(c=>c.clip.startMs<=clock&&clock<c.clip.startMs+c.clip.durationMs);
  const cut=current??desk?.cuts.findLast(c=>c.clip.startMs<=clock)??desk?.cuts.find(c=>c.clip.beatIds.includes(selected))??desk?.cuts[0];
  useVideoEffect(()=>{
    if(locateRequest?.clipKey){show('全部');pin('');}
  },[locateRequest]);
  useEffect(()=>{
    const button=list.current?.querySelector<HTMLElement>('[aria-current=true]');
    if(button&&locateRequest&&located.current!==locateRequest&&locateRequest.clipKey===cut?.key){
      located.current=locateRequest;
      button.focus({preventScroll:true});
    }
    if(button)button.scrollIntoView({block:'nearest',inline:'nearest'});
  },[cut?.key,locateRequest,filter]);
  if(!desk)return <p>视频制作需要本机管理员权限。</p>;
  if(needsSave||!cut)return <div className="va-empty">
    <h3>{needsSave?'先保存本幕':loading?'正在读取分镜…':'还没有定稿镜头'}</h3>
    <p>{needsSave?'请先在段落编辑中保存修改，再为当前版本制作视频。':'已有配图可以直接配音导出。需要动态镜头时，可编写分镜或在上方选择整幕自动制作。'}</p>
    {!needsSave&&!loading&&<><div>{children}</div><ExportButton/> </>}
    {desk.note&&<small role="alert">{desk.note}</small>}
    <button onClick={go}>{needsSave?'返回段落编辑':'去编写分镜'}</button>
  </div>;
  const beats=desk.act?.content.beats.filter(b=>cut.clip.beatIds.includes(b.id))??[];
  const index=desk.cuts.indexOf(cut);
  const editor=desk.cuts.find(c=>c.key===editing)??cut;
  const shot=videoShot(cut,desk.workspace?.projection,desk.workspace?.activeShotId);
  function jump(key:string){pin('');focus(key);}
  const firstRef=desk.draft(cut).refs.find(r=>r.role==='first');
  const firstImage=current&&firstRef&&desk.assets.find(a=>a.id===firstRef.id&&a.mime.startsWith('image/'));
  const pinnedStill=!!desk.stills?.[cut.key]&&!cut.selected;
  const previewFirst=firstImage&&!cut.selected&&!playing&&!pinnedStill;
  return <><div className="va-work">
    <nav className="va-list" aria-label="视频镜头" ref={list}>
      <div className="va-line"><b>选用 {desk.cuts.filter(c=>c.selected).length}/{desk.cuts.length}</b>
        <select aria-label="筛选镜头" value={filter} onChange={e=>show(e.target.value)}>
          {['全部','待生成','生成中','已出片','失败','已锁定'].map(x=><option key={x}>{x}</option>)}
        </select>
      </div>
      <div className="va-shots">{desk.cuts.map((c,i)=>{
        const draft=desk.draft(c);
        const first=draft.refs.find(r=>r.role==='first');
        const image=(!c.selected&&desk.stills?.[c.key])||first?.id;
        const status=c.selected?.locked?'已锁定':c.takes.length?c.label:
          desk.stills?.[c.key]?'已指定静帧':referenceProblem(draft,desk.assets)||(first?'关键帧就绪':'仅脚本');
        if(filter!=='全部'&&filter!==status&&!(filter==='待生成'&&!c.takes.length)&&
          !(filter==='已出片'&&c.takes.some(t=>t.output))&&!(filter==='失败'&&c.takes.at(-1)?.status==='failed')&&
          !(filter==='生成中'&&c.takes.some(running)))return null;
        return <button key={c.key} aria-current={c.key===cut.key} onClick={()=>jump(c.key)}>
          {image?<img src={assetUrl(image)} loading="lazy" alt=""/>:<span>{String(i+1).padStart(2,'0')}</span>}
          <div><b>镜 {i+1} · {c.clip.durationMs/1000}s</b><VideoSource desk={desk} cut={c}/><small>{status} · {c.takes.length} 版</small></div>
        </button>;
      })}</div>
      <Batch desk={desk}/>
    </nav>
    <section className="va-monitor">
      <div className="va-line"><b>第 {index+1} 镜　{previewFirst?'首帧参考 · 未指定静帧':current&&pinnedStill?'成片静帧':current&&cut.selected?'已选视频':current?'舞台预览':'镜头间隔'}</b>
        <button disabled={!index} onClick={()=>jump(desk.cuts[index-1]!.key)}>上一镜</button>
        <button disabled={index===desk.cuts.length-1} onClick={()=>jump(desk.cuts[index+1]!.key)}>下一镜</button>
      </div>
      <VideoSource desk={desk} cut={cut}/>
      <div className="va-screen">{current&&pinnedStill?<img src={assetUrl(desk.stills[cut.key]!)} alt="本镜成片静帧"/>:
        previewFirst?<img src={assetUrl(firstImage.id)} alt={'本镜首帧 · '+firstImage.name}/>:children}</div>
      {cut.clip.summary!==beats?.[0]?.text&&<p>{cut.clip.summary}</p>}
      {beats.map(b=><p key={b.id}><small>段 {desk.act!.content.beats.indexOf(b)+1}　{b.speaker}</small> {b.text}</p>)}
      <div className="va-line">
        <button onClick={go}>查看分镜脚本</button>
        {shot&&<button onClick={()=>desk.workspace.go({groupId:shot.groupId,shotId:shot.shotId,cutId:cut.cutId,
          recordId:shot.preferredArtId,atMs:shot.cuts.find(c=>c.cutId===cut.cutId)?.ranges[0]?.startMs??cut.clip.startMs},'art')}>查看本镜配图</button>}
      </div>
    </section>
    <aside className="va-settings" key={editor.key} aria-label="本镜设置">
      <div className="va-line va-pin"><b>编辑第 {desk.cuts.indexOf(editor)+1} 镜</b>
        <button aria-pressed={!!editing} onClick={()=>pin(editing?'':editor.key)}>{editing?'跟随舞台':'固定编辑此镜'}</button></div>
      <div onFocusCapture={()=>{if(playing&&!editing)pin(editor.key);}}>
        <VideoStrip clipKey={editor.key} clip={editor.clip}/>
      </div>
      {desk.note&&<p role="alert">{desk.note}</p>}
    </aside>
  </div></>;
}

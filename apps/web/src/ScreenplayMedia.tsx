import {StageVideo,VideoContext} from './VideoDesk.tsx';
import {assetUrl} from './assetClient.ts';
import {pictureLinks} from './shotPictures.ts';
import {ShotContext} from './useShotWorkspace.ts';
import {followArt,reuseArtHistory} from './artClient.ts';
import React,{createContext,useContext,useEffect,useRef,useState} from 'react';
import {baseLabel} from './voiceJobPresentation.ts';
import {authFetch} from './authClient.ts';
import {createVoiceClient,type VoicePartition,type RvcModel,type VoiceJob} from './voiceClient.ts';
import {createVoiceLibraryClient,type VoiceLibraryProfile,type VoiceLibrarySample} from './voiceLibraryClient.ts';
import type {ArtRecord,ArtState} from '../../../packages/core/public/art.ts';
import {byPerformanceTime,type ScreenplayAct,type ScreenplayH3Clip,type ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import {bindDialogue,verifiedActJob,hasBreathCue,countReady,matchStill,speakerBinding,audioWindows,speechRateProblem,type Timeline} from './screenplaySync.ts';
import {createVoicePlayback,stageClock} from './voicePlayback.ts';
import {scoreRequest} from './voiceScoreClient.ts';

const voice=createVoiceClient(authFetch);
type Scope={sessionId:string;partition:VoicePartition;messageId:number;voiceMix?:{id:string;durationMs:number};scoreStatus?:'loading'|'ready'|'error';scoreVersion?:number;scoreChanged?:boolean;refreshScore?:()=>void};
type Cast=Awaited<ReturnType<typeof voice.bindings>>;
type BreathLookup=(beat:ScriptBeat,beats:ScriptBeat[])=>VoiceLibrarySample|undefined;
export type Media=Scope & Cast & {clipKeys?:string[];clips?:Map<string,ScreenplayH3Clip>;sourceDigest?:string;beats?:ScriptBeat[];
  revision:number;records:ArtRecord[];profiles:Pick<VoiceLibraryProfile,'id'|'name'|'rvcModelId'|'canRender'>[];models:RvcModel[];
  autoBindSpeakers:(speakers:string[],signal?:AbortSignal)=>ReturnType<typeof bindDialogue>;
  breath:BreathLookup;
  loading:boolean;error:string;artError:string;refresh:()=>void;more:()=>void;hasMore:boolean};
export const StageContext=createContext<Media|undefined>(undefined);
const artUrl=(scope:Scope)=>'/api/session/'+encodeURIComponent(scope.sessionId)+'/art';
async function get<T>(url:string,signal:AbortSignal):Promise<T>{
  const response=await authFetch(url,{signal});
  if(!response.ok)throw Error('素材暂不可用');
  return response.json();
}

export async function prepareRehearsal(scope:Scope,act:ScreenplayAct,voiceId:string|undefined,signal:AbortSignal){
  const {sessionId,partition,messageId}=scope;
  if(!act.revision||act.messageId!==messageId)throw Error('screenplay-stale');
  signal.throwIfAborted();
  const client=createVoiceClient((path,init)=>authFetch(path,{...init,signal}));
  const source=await client.source(sessionId,partition,messageId,{screenplay:act,signal});
  signal.throwIfAborted();
  if(!voiceId){
    const current=await verifiedActJob(client,await client.jobs(sessionId,partition,messageId,signal),act,source,signal);
    signal.throwIfAborted();
    if(current)return current;
    throw Error('请先绑定可用的角色或旁白声线，或启用外部底音。');
  }
  // The screenplay digest excludes casting. Only the server can reuse an identical render.
  const selection={digest:source.digest,paragraphs:source.paragraphs.map(p=>p.index)};
  const {job}=await client.submit(sessionId,partition,messageId,voiceId,selection,undefined,act);
  signal.throwIfAborted();
  return job;
}

export function useStageMedia(scope:Scope,revision:number,active:boolean){
  const {sessionId,partition,messageId}=scope;
  const [records,setRecords]=useState<ArtRecord[]>([]);
  const [cast,setCast]=useState<Cast>({characters:[],bindings:[]});
  const [backend,setBackend]=useState('voicestudio'),[confirmed,confirmBackend]=useState(false);
  const [models,setModels]=useState<RvcModel[]>([]);
  const [profiles,setProfiles]=useState<VoiceLibraryProfile[]>([]);
  const [cursor,setCursor]=useState<string>();
  const [next,setNext]=useState<string>();
  const [version,reload]=useState(0);
  const [pending,setPending]=useState(true);
  const [loadingPage,setLoadingPage]=useState(true);
  const [error,setError]=useState(''),[pageError,pageReport]=useState('');
  const [artError,artReport]=useState('');
  const [artVersion,refreshArt]=useState(0);
  useEffect(()=>{setRecords([]);artReport('');},[sessionId,partition,messageId,revision]);
  useEffect(()=>followArt({sessionId,partition,messageId},()=>refreshArt(v=>v+1)),[sessionId,partition,messageId]);
  useEffect(()=>{
    if(!active){setRecords([]);return;}
    const c=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    let history:ArtRecord[]=[];
    let bindingVersion:number|undefined;
    async function update(){
      try{
        const data=await get<ArtState>(artUrl(scope)+'?partition='+partition+'&messageId='+messageId,c.signal);
        const cursor=data.nextBefore;
        let before=cursor;
        if(cursor!==undefined&&reuseArtHistory(history,cursor,bindingVersion,data.bindingVersion)){
          data.records.push(...history.filter(r=>r.created<cursor));
          before=undefined;
        }
        while(before!==undefined&&!c.signal.aborted){
          const page=await get<ArtState>(artUrl(scope)+'?partition='+partition+'&messageId='+messageId+'&before='+before,c.signal);
          if(page.bindingVersion!==data.bindingVersion){if(!c.signal.aborted)refreshArt(v=>v+1);return;}
          data.records.push(...page.records);before=page.nextBefore;
        }
        if(!c.signal.aborted){bindingVersion=data.bindingVersion;history=data.records;setRecords(data.records);artReport('');}
      }catch{if(!c.signal.aborted){artReport('配图刷新失败，将自动重试。已有图片可能不是最新状态。');}}
      if(!c.signal.aborted)timer=setTimeout(update,8000);
    }
    void update();
    return ()=>{clearTimeout(timer);c.abort();};
  },[sessionId,partition,messageId,revision,active,artVersion]);
  useEffect(()=>{
    if(!active)return;
    const c=new AbortController();
    const client=createVoiceClient((path,init)=>authFetch(path,{...init,signal:c.signal}));
    setPending(true);setError('');confirmBackend(false);
    const refreshBackend=()=>{setCursor(undefined);reload(n=>n+1);};
    window.addEventListener('voice-library-changed',refreshBackend);
    window.addEventListener('voice-tts-changed',refreshBackend);
    void Promise.allSettled([client.bindings(sessionId,partition,true),client.rvcModels(),client.backend()]).then(([bindings,rvc,engine])=>{
      if(!c.signal.aborted)setBackend(engine.status==='fulfilled'?engine.value:'voicestudio');
      if(c.signal.aborted)return;
      confirmBackend(engine.status==='fulfilled');
      setCast(bindings.status==='fulfilled'?bindings.value:{characters:[],bindings:[]});
      setModels(rvc.status==='fulfilled'?rvc.value:[]);
      setError(bindings.status==='rejected'?bindings.reason?.message||'绑定读取失败':
        rvc.status==='rejected'?rvc.reason?.message||'RVC 读取失败':'');
      setPending(false);
    });
    return ()=>{c.abort();window.removeEventListener('voice-library-changed',refreshBackend);window.removeEventListener('voice-tts-changed',refreshBackend);};
  },[sessionId,partition,active,version]);
  useEffect(()=>{
    if(!active)return;
    const c=new AbortController();
    setLoadingPage(true);pageReport('');
    if(!cursor){setProfiles([]);setNext(undefined);}
    const library=createVoiceLibraryClient((path,init)=>authFetch(path,{...init,signal:c.signal}));
    library.profiles('',cursor).then(page=>{
      if(c.signal.aborted)return;
      setProfiles(old=>cursor?[...new Map([...old,...page.items].map(p=>[p.id,p])).values()]:page.items);
      setNext(page.nextCursor??undefined);
    }).catch(e=>{if(!c.signal.aborted)pageReport(e.message||'档案读取失败');})
      .finally(()=>{if(!c.signal.aborted)setLoadingPage(false);});
    return ()=>c.abort();
  },[cursor,active,version]);
  const originals=useRef(new Map<string,VoiceLibrarySample[]>());
  const liveCast=useRef(cast);
  useEffect(()=>{
    if(!active)return;
    liveCast.current=cast;
    const c=new AbortController(),clips=new Map<string,VoiceLibrarySample[]>();
    originals.current=clips;
    const client=createVoiceLibraryClient((path,init)=>authFetch(path,{...init,signal:c.signal}));
    const ids=new Set(cast.bindings.map(b=>b.voiceId).filter(id=>id.startsWith('voice_asmr_')));
    for(const id of ids){
      void client.samples(id).then(page=>{
        if(!c.signal.aborted)clips.set(id,page.items.filter(s=>s.track==='ja-original'&&s.language==='ja'&&s.status==='ready'&&s.breathClip===true));
      }).catch(()=>{/* The secondary track is optional. */});
    }
    return ()=>{c.abort();clips.clear();};
  },[cast,active]);
  const breath:BreathLookup=(beat,beats)=>{
    const {characters,bindings}=liveCast.current;
    const voiceOf=(b:ScriptBeat)=>speakerBinding(b.speaker,characters,bindings)?.voiceId;
    const speakers=beat.speaker.trim()?[beat]:beats.filter(b=>b.kind==='dialogue');
    const ids=new Set(speakers.map(voiceOf));
    if(ids.size!==1)return;
    const [id]=ids;
    if(!id)return;
    const pool=originals.current.get(id);
    if(pool?.length)return pool[beats.indexOf(beat)%pool.length];
  };
  async function autoBindSpeakers(speakers:string[],signal?:AbortSignal){
    const library=createVoiceLibraryClient(authFetch);
    const client=createVoiceClient((path,init)=>authFetch(path,{...init,signal}));
    const [fresh,engine]=await Promise.all([client.bindings(sessionId,partition,true),client.backend(signal)]);
    signal?.throwIfAborted();
    const all=new Map<string,VoiceLibraryProfile>();
    const seen=new Set<string>();
    let after:string|undefined;
    do{
      const page=await library.profiles('',after,signal);
      signal?.throwIfAborted();
      for(const p of page.items)all.set(p.id,p);
      after=page.nextCursor??undefined;
      if(after&&seen.has(after))throw Error('声音库分页异常，请刷新。');
      if(after)seen.add(after);
    }while(after);
    const external=engine!=='voicestudio';
    const choices:Media['profiles']=[...all.values()];
    if(external)choices.push(...virtual);
    try{
      return await bindDialogue(speakers,fresh.characters,fresh.bindings,choices,(character,id,revision)=>{
        signal?.throwIfAborted();
        return client.bind(sessionId,partition,character,id,revision);
      },external);
    }finally{if(!signal?.aborted){setCursor(undefined);reload(n=>n+1);}}
  }
  const bound:Media['profiles']=cast.bindings.flatMap(b=>b.voiceName
    ? [{...profiles.find(p=>p.id===b.voiceId),id:b.voiceId,name:b.voiceName,rvcModelId:b.rvcModelId}] : []);
  const virtual:Media['profiles']=backend==='voicestudio'?[]:[
    {id:'tts_base',name:'中文基础声线 · '+baseLabel(backend),canRender:true},
    ...models.map(m=>({id:'tts_'+m.id,name:'底音 + '+(m.name??m.id),rvcModelId:m.id,canRender:true}))
  ];
  return {...scope,...cast,engine:confirmed?backend:'unknown',autoBindSpeakers,breath,records,revision,artError,loading:pending||loadingPage,error:error||pageError,profiles:[...new Map([...virtual,...profiles,...bound].map(p=>[p.id,p])).values()],models,hasMore:!!next,more:()=>setCursor(next),
    refresh:()=>{setPending(true);setCursor(undefined);reload(n=>n+1);}};
}

export function StageStill({ids,ms,beats,playing=false}:{playing?:boolean;ids:string[];ms:number;beats?:ScriptBeat[]}){
  const stage=useContext(StageContext);
  const workspace=useContext(ShotContext);
  const videos=useContext(VideoContext);
  const [failed,skip]=useState<string[]>([]);
  useEffect(()=>{skip([]);},[stage?.records]);
  const records=stage?.records.filter(r=>!failed.includes(r.id)&&(!r.clipKey||!stage.clipKeys||stage.clipKeys.includes(r.clipKey)));
  const links=videos?.pictures??pictureLinks(workspace?.projection?.shots??[],stage?.records
    .filter(r=>r.revision===stage.revision&&(!r.sourceDigest||r.sourceDigest===stage.sourceDigest))
    .map(row=>({row,number:''}))??[],videos,stage?.beats??beats);
  const matches=links.filter(item=>!(item.use==='art'&&item.candidate)&&!failed.includes(item.id)&&(!ids.length||item.beatIds.some(id=>ids.includes(id)))&&
    item.ranges.some(r=>r.startMs<=ms&&ms<r.endMs));
  const first=matches[0];
  const projected=matches.find(item=>item.shotId===workspace?.activeShotId&&item.use===first?.use&&item.preferred===first.preferred)??first;
  const record=projected?projected.row:stage && records && matchStill(records,stage.messageId,stage.revision,ids,ms,
    {beats:stage.beats??beats,clips:stage.clips,sourceDigest:stage.sourceDigest});
  const asset=projected?.asset;
  const url=!asset&&stage&&record&&artUrl(stage)+'/'+encodeURIComponent(record.id)+'/image?partition='+stage.partition;
  const [image,show]=useState<{url:string;src:string}>();
  useEffect(()=>{
    if(!url){show(undefined);return;}
    const c=new AbortController();
    get<{dataUrl:string}>(url,c.signal).then(data=>{
      if(c.signal.aborted)return;
      if(/^data:image\/(?:jpeg|png|webp);base64,/u.test(data.dataUrl))show({url,src:data.dataUrl});
      else skip(prev=>[...prev,record!.id]);
    }).catch(()=>{if(!c.signal.aborted)skip(prev=>[...prev,record!.id]);});
    return ()=>c.abort();
  },[url]);
  if(!stage)return null;
  const speakers=new Set(beats?.filter(b=>ids.includes(b.id)&&b.kind==='dialogue' && b.speaker.trim()).map(b=>b.speaker.trim()));
  return <>
    {stage.artError && <small role="status">{stage.artError}</small>}
    <StageVideo playing={playing} ms={ms} fallback={asset?<img className="va-stage" src={assetUrl(asset.id)} alt={asset.name}
      onError={()=>skip(prev=>[...prev,projected.id])}/>:image && url===image.url ? <img className="va-stage"
      src={image.src} alt={record?.title} onError={()=>skip(prev=>[...prev,record!.id])}/>:<small>{url?'正在载入画面…':'暂无画面 · 可前往「分镜配图」为选段绘制'}</small>}/>
    {[...speakers].map(name=>{
      const binding=speakerBinding(name,stage.characters,stage.bindings);
      const profile=stage.profiles.find(p=>p.id===binding?.voiceId);
      const model=stage.models.find(m=>m.id===profile?.rvcModelId);
      return <div key={name}>{name} · {profile?.name??binding?.voiceId??'未绑定'}{profile?.rvcModelId && ' · RVC '+(model?.name??model?.modelId??profile.rvcModelId)}</div>;
    })}
  </>;
}

export function QuickBinding({speaker}:{speaker:string}){
  const stage=useContext(StageContext)!;
  const binding=speakerBinding(speaker.trim(),stage.characters,stage.bindings);
  const profile=stage.profiles.find(p=>p.id===binding?.voiceId);
  const [busy,setBusy]=useState(false),[note,report]=useState('');
  const saving=useRef(false);
  async function change(work:()=>Promise<unknown>){
    if(saving.current||stage.loading)return;
    saving.current=true;setBusy(true);report('');
    try{await work();window.dispatchEvent(new CustomEvent('voice-library-changed'));report('已保存，下次合成生效。');}
    catch(e){report((e as Error).message);}
    finally{stage.refresh();saving.current=false;setBusy(false);}
  }
  return <details><summary>角色音色快捷绑定 · {speaker||'角色待定'}</summary>
    {stage.error && <p role="alert">{stage.error}</p>}
    <button type="button" disabled={stage.loading||busy} onClick={stage.refresh}>刷新绑定与档案</button>
    <small role="status">{stage.loading?'读取档案中…':note}</small>
    {!binding?<p>请先选择唯一的会话角色。</p>:<fieldset disabled={busy||stage.loading}>
      <label>角色声音<select value={binding.voiceId??''} onChange={e=>{
        const id=e.target.value;
        void change(()=>voice.bind(stage.sessionId,stage.partition,binding.characterId,id,binding.revision));
      }}>
        <option disabled value="">选择声音档案</option>
        {!profile && binding.voiceId && <option value={binding.voiceId}>{binding.voiceId}</option>}
        {stage.profiles.map(p=><option key={p.id} value={p.id} disabled={p.canRender===false}>{p.name}</option>)}
      </select></label>
      {stage.hasMore && <button type="button" onClick={stage.more}>更多档案</button>}
      {profile && !profile.id.startsWith('tts_') && <label>RVC（影响共用此档案的角色）<select value={profile.rvcModelId??''}
        onChange={e=>{const id=e.target.value;void change(()=>voice.setPackRvc(profile.id,id||null,{
          sessionId:stage.sessionId,partition:stage.partition,characterId:binding.characterId,
          revision:binding.revision,rvcModelId:profile.rvcModelId??null,
        }));}}>
        <option value="">关闭转换</option>
        {profile.rvcModelId&&!stage.models.some(m=>m.id===profile.rvcModelId)&&
          <option disabled value={profile.rvcModelId}>当前模型不可用 · {profile.rvcModelId}</option>}
        {stage.models.map(m=><option key={m.id} value={m.id}>{m.name||m.modelId}</option>)}
      </select></label>}

    </fieldset>}
  </details>;
}

export function runStage(scope:Scope,act:ScreenplayAct|undefined,start:number,duration:number,
  tick:(time:number)=>void,label:(value:string)=>void,breath?:BreathLookup,preferred?:VoiceJob,nativeAt?:(ms:number)=>boolean,motion?:(moving:boolean)=>void){
  const {sessionId,partition,messageId}=scope;
  const c=new AbortController();
  let stop:(()=>void)|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let main:HTMLAudioElement|undefined;
  let moving=false;
  const move=(value:boolean)=>{moving=value;motion?.(value);};
  const triggered=new Set<string>();
  let overlay:{beat:ScriptBeat;dispose:()=>void}|undefined;
  let silentMode=false;
  function stopOverlay(){overlay?.dispose();overlay=undefined;}
  function updateOverlay(ms:number){
    const native=!!nativeAt?.(ms);
    if(main)main.muted=native;
    if(main?.muted||!moving){stopOverlay();triggered.clear();return;}
    if(!act||!breath||silentMode||c.signal.aborted||ms>=duration)return;
    const beats=act.content.beats;
    const inside=(b:ScriptBeat)=>b.startMs<=ms&&ms<b.startMs+b.durationMs;
    if(overlay&&!inside(overlay.beat))stopOverlay();
    for(const beat of beats){
      if(!inside(beat)||triggered.has(beat.id)||!hasBreathCue(beat))continue;
      const sample=breath(beat,beats);
      if(!sample)continue;
      triggered.add(beat.id);
      stopOverlay();
      const controller=new AbortController(),audio=new Audio();
      audio.volume=0.55;
      const library=createVoiceLibraryClient((path,init)=>authFetch(path,{...init,signal:controller.signal}));
      const player=createVoicePlayback(()=>library.audio(sample.voiceId,sample.sampleId,sample.revision),audio);
      const dispose=()=>{
        if(controller.signal.aborted)return;
        controller.abort();audio.onerror=audio.onended=null;player.dispose();
        if(overlay?.beat===beat)overlay=undefined;
      };
      overlay={beat,dispose};
      audio.onerror=audio.onended=dispose;
      void player.play(sample.sampleId,0,()=>Math.max(0,position-beat.startMs)/1000).catch(dispose);
      break;
    }
  }
  function cancel(){
    if(c.signal.aborted)return;
    c.abort();clearTimeout(timer);stopOverlay();stop?.();
  }
  function silent(reason='静音试排'){
    if(c.signal.aborted)return;
    clearTimeout(timer);stop?.();
    silentMode=true;stopOverlay();label(reason);
    stop=stageClock(new Audio(),async()=>new Blob(),[],position,duration,advance,()=>{},move);
  }
  let position=start;
  function advance(ms:number){
    if(c.signal.aborted)return;
    position=ms;tick(ms);
    try{updateOverlay(ms);}catch{/* Never interrupt the main clock. */}
    if(ms>=duration)cancel();
  }
  async function begin(){
    if(!act?.revision||act.messageId!==messageId)return silent('未保存 · 静音试排');
    if(scope.voiceMix&&!preferred){
      const {id,durationMs}=scope.voiceMix;
      if(!Number.isFinite(durationMs)||durationMs<=0)return silent('混音时长无效，请重新发布 · 静音');
      label('核对已发布混音…');
      const latest=await scoreRequest({sessionId,partition,messageId,sourceDigest:act.sourceDigest,revision:act.revision},'state',{},c.signal);
      if(c.signal.aborted)return;
      if(latest.mix?.id!==id||latest.mix.durationMs!==durationMs)
        return silent('混音已撤销或更换，请刷新本幕 · 静音');
      label('声音演绎 · 已发布混音');
      main=new Audio();
      main.muted=!!nativeAt?.(start);
      stop=stageClock(main,async()=>{
        const response=await authFetch('/api/media/'+encodeURIComponent(id),{signal:c.signal});
        if(!response.ok)throw Error('混音不可用');
        const blob=await response.blob();
        if(!blob.size)throw Error('混音文件为空');
        return blob;
      },[{start:0,end:durationMs,from:0,to:1}],start,duration,advance,()=>{
        silentMode=true;stopOverlay();label('混音不可用，请重新发布 · 静音');
      },move);
      return;
    }
    label('读取配音…');
    const [source,jobs]=await Promise.all([
      voice.source(sessionId,partition,messageId,{screenplay:act,signal:c.signal}),
      preferred?Promise.resolve([]):voice.jobs(sessionId,partition,messageId,c.signal),
    ]);
    if(c.signal.aborted)return;
    const spoken=act.content.beats.filter(b=>b.kind==='dialogue'||b.kind==='narration').sort(byPerformanceTime);
    const index=spoken.findIndex(b=>b.startMs+b.durationMs>start);
    if(index<0)return silent('后续无对白或旁白 · 静音');
    let job=preferred??await verifiedActJob(voice,jobs,act,source,c.signal);
    if(c.signal.aborted)return;
    const deadline=Date.now()+3600000;
    if(job){
      const jobId=job.id;
      while(job&&(job.status==='queued'||job.status==='running'&&!job.segmentLengths?.length)){
        if(job.messageId!==messageId||job.screenplayDigest!==source.digest||Date.now()>deadline)
          return silent('配音版本已变化或等待超时 · 静音');
        label('等待分段配音…');
        await new Promise<void>(resolve=>{
          const done=()=>{c.signal.removeEventListener('abort',done);resolve();};
          c.signal.addEventListener('abort',done,{once:true});
          timer=setTimeout(done,750);
        });
        if(c.signal.aborted)return;
        job=await voice.job(jobId,sessionId,partition,c.signal);
        if(c.signal.aborted)return;
      }
    }
    if(!job)return silent(jobs.length?'缺少可对齐的当前整幕配音，请重新配音或发布混音 · 静音':'本幕暂无配音 · 静音');
    const jobId=job.id;
    const path='/api/voice/jobs/'+encodeURIComponent(jobId);
    const beats=act.content.beats;
    let assetId:string|undefined;
    async function offsets(current:VoiceJob){
      if(current.performance||current.renderVersion!==10)throw Error('需要当前版本的整幕配音或已发布混音');
      if(current.status==='waiting-resource')throw Error('等待显存，请在声音工坊重试配音');
      if(current.status==='waiting-runtime')throw Error('请在声音控制窗启用推理');
      if(current.status==='waiting-source')throw Error('请先恢复会话再试排');
      if(current.messageId!==messageId||current.screenplayDigest!==source.digest||
        current.status!=='running' && current.status!=='ready')throw Error('配音版本已变化');
      if(current.status==='ready' && !current.assetId)throw Error('配音成品缺失');
      const mix=current.status==='ready' && current.assetId;
      const timeline=mix?(await get<{timeline:Timeline}>(path+'/timeline',c.signal)).timeline:undefined;
      const result=audioWindows(beats,source,current,timeline,true);
      if(!result.length)throw Error('无法核对配音时间轴');
      if(timeline?.sampleRate){
        const reason=speechRateProblem(result,timeline.totalFrames*1000/timeline.sampleRate);
        if(reason)throw Error(reason);
      }
      if(mix)assetId=mix;
      return result;
    }
    const windows=await offsets(job);
    if(c.signal.aborted)return;
    const describe=(current:VoiceJob)=>{
      const waiting=windows.some(w=>w.waiting&&w.start<=position&&position<w.end);
      const completed=countReady(current),total=current.segmentLengths?.length;
      label((assetId?'成品配音':waiting||!completed?'等待分段配音…':'分段配音')+
        (!assetId&&total?' · 已完成 '+completed+'/'+total:'')+
        (job.screenplayParagraphs && job.screenplayParagraphs.length<spoken.length?' · 仅选段':''));
    };
    describe(job);
    // Replace offsets only between windows. An in-flight segment continues
    // on its own WAV until its boundary, with no rewind or double playback.
    let muted=false;
    async function poll(){
      try{
        if(Date.now()>deadline)throw Error('等待配音超过 1 小时，请查看声音工坊的任务进度');
        const current=await voice.job(jobId,sessionId,partition,c.signal);
        if(c.signal.aborted||muted)return;
        const updated=await offsets(current);
        if(c.signal.aborted||muted)return;
        if(updated.length!==windows.length||updated.some((w,i)=>w.start!==windows[i]!.start||w.end!==windows[i]!.end))
          throw Error('配音时间轴已变化');
        windows.splice(0,windows.length,...updated);
        describe(current);
        if(!assetId)timer=setTimeout(poll,1000);
      }catch(e){if(!muted)silent((e instanceof Error?e.message:'配音已失效或读取失败')+' · 静音');}
    }
    if(!assetId)timer=setTimeout(poll,1000);
    let mixBlob:Promise<Blob>|undefined;
    main=new Audio();
    main.muted=!!nativeAt?.(start);
    stop=stageClock(main,async segment=>{
      if(segment===undefined)return mixBlob??=voice.asset(assetId!,c.signal);
      const response=await authFetch(path+'/segments/'+segment+'/audio',{signal:c.signal});
      if(!response.ok)throw Error('片段不可用');
      const blob=await response.blob();
      if(!blob.size||!/^audio\/(?:wav|wave|x-wav)(?:;|$)/iu.test(blob.type))throw Error('片段格式无效');
      return blob;
    },windows,start,duration,advance,()=>{
      muted=true;silentMode=true;stopOverlay();clearTimeout(timer);
      if(!c.signal.aborted)label('配音不可用或等待超时 · 静音');
    },move,()=>new Audio());
  }
  void begin().catch(e=>silent((e instanceof Error?e.message:'配音读取失败')+' · 静音'));
  return cancel;
}

import React,{useEffect,useRef,useState} from 'react';
import {NodeMeter} from './VideoMonitor.tsx';
import {authFetch} from './authClient.ts';
import {artStylesUrl,request,type Library} from './artClient.ts';
import {assetClient,assetUrl} from './assetClient.ts';
import {createVoiceLibraryClient} from './voiceLibraryClient.ts';
import {createVoiceClient,type VoiceSourcePreview} from './voiceClient.ts';
import type {useStageMedia} from './ScreenplayMedia.tsx';
import type {ScreenplayAct} from '../../../packages/core/public/screenplay.ts';
import {artFeedVersion} from '../../../packages/core/public/art-coverage.ts';
import {trackChoice,receiptChanges,type AudioStatus} from './videoSoundtrack.ts';
import type {ExportReceipt,AudioPlan,LookSource,MediaScope,ProductionOptions,ProductionPlan,ProductionState} from '../../../packages/core/public/video.ts';
const api=assetClient(authFetch);
type Profile={id:string;name:string;canRender?:boolean;rvcModelId?:string|null};
type Props={cast:LookSource[];scope:MediaScope;profiles:Profile[];voice?:string;state?:ProductionState;
  act?:ScreenplayAct;media?:ReturnType<typeof useStageMedia>;mix?:{id:string;durationMs:number};audioNote?:string;
  audioStatus?:AudioStatus;receipts?:ExportReceipt[];refreshAudio?:()=>void;
  currentBreaths?:()=>AudioPlan['breaths'];
  disabled:boolean;refresh:()=>void;reloadScripts:()=>void;resetDrafts:()=>void};
export function ActProduction({cast,scope,profiles,voice,state,disabled,refresh,reloadScripts,resetDrafts,mix,media,act,audioNote,currentBreaths,audioStatus,refreshAudio,receipts}:Props){
  const [open,show]=useState(false),[library,load]=useState<Library>();
  const [error,warn]=useState(''),[busy,wait]=useState(false);
  const [trackOverride,chooseTrack]=useState<string>();
  const [form,configure]=useState<ProductionOptions>(state?.options??{
    scripts:true,quality:'standard',ratio:'16:9',export:true,inherit:false,allowGaps:false,voiceJob:voice});
  const audioState={mix,jobId:voice,audioStatus,scoreChanged:media?.scoreChanged,
    spoken:act?.content.beats.some(b=>b.kind==='dialogue'||b.kind==='narration')};
  const {selected:track,unresolved,message}=trackChoice(audioState,trackOverride);
  const options:ProductionOptions={...form,mixId:track.startsWith('mix:')?track.slice(4):undefined,
    voiceId:track.startsWith('profile:')?track.slice(8):undefined,
    voiceJob:track.startsWith('job:')?track.slice(4):undefined};
  const [plan,review]=useState<ProductionPlan>();
  const [reviewedTrack,markTrack]=useState<string>();
  const [reviewedArt,markArt]=useState<string>();
  const artKey=artFeedVersion(media?.records??[]);
  const ready=reviewedTrack===track&&reviewedArt===artKey;
  const recheck=state?.status==='paused'?state.recheck:undefined;
  const last=receipts?.find(r=>r.id===state?.output);
  const changes=last?receiptChanges(last,audioState):[];
  const dialog=useRef<HTMLDialogElement>(null);
  const running=state?.status==='running'||state?.status==='stopping';
  const scripts=state?.scripts;
  const pins=options.pins??[];
  const editPin=(id:string,changes:Partial<LookSource>)=>patch({pins:pins.map(p=>p.id===id?{...p,...changes}:p)});
  const [breaths,chooseBreaths]=useState<AudioPlan['breaths']>([]);
  const [query,search]=useState(''),[matches,found]=useState<Profile[]>([]),[cursor,next]=useState<string>();
  const [choice,choose]=useState<Profile>(),[finding,loading]=useState(false),[libraryIssue,issue]=useState('');
  const [projection,project]=useState<VoiceSourcePreview>();
  const searchAbort=useRef<AbortController>();
  function loadProfiles(value:string,after?:string){
    searchAbort.current?.abort();
    const c=searchAbort.current=new AbortController();
    loading(true);issue('');
    void createVoiceLibraryClient(authFetch).profiles(value,after,c.signal).then(page=>{
      if(c.signal.aborted)return;
      found(old=>after?[...old,...page.items]:page.items);
      next(page.nextCursor??undefined);
    }).catch(()=>{if(!c.signal.aborted)issue('档案读取失败，请重试');})
      .finally(()=>{if(!c.signal.aborted)loading(false);});
  }
  useEffect(()=>{
    if(!open)return;
    const timer=setTimeout(()=>loadProfiles(query),250);
    return ()=>{clearTimeout(timer);searchAbort.current?.abort();};
  },[query,open]);
  useEffect(()=>{
    project(undefined);
    if(!open||!act||!options.voiceId)return;
    const c=new AbortController();
    void createVoiceClient(authFetch).source(scope.sessionId,scope.partition,scope.messageId,{
      screenplay:act,voiceId:options.voiceId,signal:c.signal,
    }).then(result=>{if(!c.signal.aborted)project(result);}).catch(()=>{});
    return ()=>c.abort();
  },[options.voiceId,open,act,media?.bindings]);
  const filter=query.toLocaleLowerCase().trim();
  const allProfiles=new Map([...profiles,...matches,...(choice?[choice]:[])].map(p=>[p.id,p]));
  const candidates=[...allProfiles.values()].filter(p=>p.id===options.voiceId||
    p.canRender!==false&&(!filter||p.name.toLocaleLowerCase().includes(filter)||matches.some(m=>m.id===p.id)));
  const selectedProfile=options.voiceId&&allProfiles.get(options.voiceId);
  const staleAudio=!!options.voiceId&&(!selectedProfile||selectedProfile.canRender===false)||!!options.mixId&&options.mixId!==mix?.id||!!options.voiceJob&&options.voiceJob!==voice&&options.voiceJob!==state?.voiceJob;
  const oldJob=state?.voiceJob&&state.voiceJob!==voice?state.voiceJob:undefined;
  useEffect(()=>{if(scripts)reloadScripts();},[state?.id,scripts]);
  useEffect(()=>{
    if(!open)return;
    dialog.current?.showModal();
    const controller=new AbortController();
    request<Library>(artStylesUrl(scope.sessionId,scope.partition),controller.signal).then(lib=>{
      if(!controller.signal.aborted&&lib.styles)load(lib);
    }).catch(()=>{if(!controller.signal.aborted)load({enabled:false,styles:[],reason:'无法读取画风库，可使用已有素材。'});});
    return ()=>controller.abort();
  },[open]);
  function patch(changes:Partial<ProductionOptions>){configure({...options,...changes});review(undefined);warn('');}
  async function action(kind:'productionPlan'|'produce'|'pauseProduction'){
    if(busy)return;
    wait(true);warn('');
    try{
      if(kind==='productionPlan'){
        review(undefined);
        markTrack(track);
        markArt(artKey);
        review(await api.video<ProductionPlan>({action:kind,scope,production:options}));
      }else{
        await api.video({action:kind,scope,production:kind==='produce'?options:undefined,signature:plan?.signature});
        if(kind==='produce'){resetDrafts();review(undefined);show(false);}
        refresh();
      }
    }catch(e){warn((e as Error).message);review(undefined);refresh();}
    finally{wait(false);}
  }
  return <div className="va-production">
    <button className="sc-primary" disabled={disabled||busy||running} onClick={()=>{
      const base={...(state?.options??options),framesOnly:undefined};
      if(state?.options.framesOnly){base.scripts=true;base.export=true;}
      chooseTrack(undefined);refreshAudio?.();
      const clips=currentBreaths?.()??[];
      chooseBreaths(clips);
      configure({...base,allowGaps:false,breaths:clips.length?clips:undefined});
      review(undefined);warn('');show(true);
    }}>{recheck&&!state?.options.framesOnly?'核对清单并续做':state&&!running&&!state.options.framesOnly?'检查并续做':'整幕自动制作'}</button>
    {state&&<>
      <strong>{{running:'制作中',stopping:'将在步骤结束后暂停',failed:'未完成',paused:'已暂停',done:'已完成'}[state.status]} · {state.completed}/{state.total} 镜</strong>
      <span>{state.step}　脚本 {state.scripts} 批 · 补图 {state.images} 张 · 新片 {state.rendered} 条</span>
      {state.progress&&<NodeMeter event={state.progress}/>}
      {running&&<button disabled={busy||state.status==='stopping'} onClick={()=>void action('pauseProduction')}>暂停整幕</button>}
      {state.output&&<><a target="_blank" rel="noreferrer" href={assetUrl(state.output)}>上次自动成片</a>
        <a href={assetUrl(state.output)} download={last?.name??'整幕.mp4'}>下载上次 MP4</a>
        {!last?<small>历史版本待核对</small>:!!changes.length&&<small className="sc-invalid">{changes.join('、')}，当前修改尚未合片。</small>}</>}
      {state.status==='failed'&&state.options?.export&&<small className="sc-invalid" role="alert">本次自动制作未生成新片，先前成片可在记录中查看。</small>}
      {state.detail&&<small role="status">{state.detail}</small>}
      {recheck&&<small role="status">二次预检 · 匹配配图 {recheck.matchedImages??0} 张 · 还需补图 {recheck.images+(state.options.framesOnly?0:recheck.missing)} 张 · 待生成视频 {recheck.videos} 条
        {recheck.issues.length>0&&' · '+recheck.issues.join('。')}</small>}
      {!!state.failures.length&&<details><summary>检查 {state.failures.length} 个未完成镜头</summary>
        {state.failures.map((f,i)=><p key={i}>{f}</p>)}</details>}
    </>}
    {!open&&error&&<span role="alert">{error}</span>}
    {open&&<dialog className="va-export va-produce" ref={dialog} onClose={()=>show(false)}>
      <h3>整幕自动制作 · 本地 H3</h3>
      <p>先按剧本时间预估已有配图可用的镜头。补写分镜后会再核对配图和外观锁，超出清单就暂停，等你确认。切回正文后队列继续，连续两镜失败会停止。</p>
      {recheck&&!plan&&<p role="status">上次二次预检后已暂停。已写好的镜头会保留，请按当前素材重新预检。
        {recheck.issues.join('。')}</p>}
      <fieldset disabled={busy||running}>
        <label><input type="checkbox" checked={options.scripts} onChange={e=>patch({scripts:e.target.checked})}/> 用当前文本模型为未覆盖段落编写并选用分镜</label>
        {(!!cast.length||!!pins.length)&&<details className="va-pins">
          <summary>跨镜外观锁 · {pins.length?pins.length+' 人':'可选'}</summary>
          <small>按段落说话人及文字、分镜中的姓名匹配待制作镜头，含本次补写。保留已有单镜锁。保存后在单镜面板解除。</small>
          <label>新增人物<select value="" disabled={pins.length>=8} onChange={e=>{
            const p=cast.find(c=>c.id===e.target.value);
            if(p)patch({pins:[...pins,{id:p.id,name:p.name,appearance:p.appearance,outfit:p.outfit}]});
          }}>
            <option value="">选择人物</option>
            {cast.filter(c=>!pins.some(p=>p.id===c.id)).map(p=><option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
          </select></label>
          {pins.map(p=><section key={p.id}>
            <b>{p.name}</b> <button onClick={()=>patch({pins:pins.filter(a=>a.id!==p.id)})}>移除本次指定</button>
            <label>外观<input maxLength={700} value={p.appearance} onChange={e=>editPin(p.id,{appearance:e.target.value})}/></label>
            <label>服饰<input maxLength={600} value={p.outfit} onChange={e=>editPin(p.id,{outfit:e.target.value})}/></label>
          </section>)}
        </details>}
        <label>缺失首尾帧
          <select value={options.styleId??''} onChange={e=>patch({styleId:e.target.value||undefined})}>
            <option value="">不出图 · 只用现有素材</option>
            {library?.styles.map(style=><option key={style.id} value={style.id}>{style.name} · {style.workflow}</option>)}
          </select></label>
        {library?.reason&&<small>{library.reason}</small>}
        <label><input type="checkbox" checked={options.inherit} onChange={e=>patch({inherit:e.target.checked})}/> 已确认相邻镜头场景连续，缺首帧时提取上一镜末帧</label>
        <label>配音
          <select aria-label="配音" value={track} onChange={e=>{
            chooseTrack(e.target.value);
            const [type,id]=e.target.value.split(':');
            if(type==='profile'&&id)choose(allProfiles.get(id));
            patch({mixId:type==='mix'?id:undefined,voiceJob:type==='job'?id:undefined,voiceId:type==='profile'?id:undefined});
          }}>
            {unresolved&&<option disabled value="?">待核对，请选择音轨</option>}
            <option value="">不含对白人声</option>
            {staleAudio&&<option value={track} disabled>音轨已变化，请重新选择</option>}
            {mix&&<option value={'mix:'+mix.id}>声音演绎 · 已发布混音 {mix.id.slice(-8)}</option>}
            {voice&&<option value={'job:'+voice}>当前整幕配音 · {voice.slice(-8)}</option>}
            {oldJob&&<option value={'job:'+oldJob}>上次制作配音 · {oldJob.slice(-8)}</option>}
            {options.voiceId&&!selectedProfile&&<option value={track} disabled>档案待核对</option>}
            {candidates.map(p=><option key={p.id} value={'profile:'+p.id}>默认声线 · {p.name}</option>)}
          </select></label>
        {message&&<p role="status">{message} <button onClick={()=>{review(undefined);refreshAudio?.();}}>重新核对音轨</button></p>}
        {oldJob&&options.voiceJob===oldJob?<small role="status">上次制作的配音可能使用旧的角色绑定。要使用当前绑定，请改选默认声线。</small>:
          !voice&&!mix&&audioNote&&<small>{audioNote}</small>}
        <label>搜索声线<input type="search" style={{minWidth:0,flex:1}} value={query} placeholder="按档案名搜索，在上方选择" onChange={e=>{
          search(e.target.value);found([]);next(undefined);
        }}/></label>
        {finding?<small>查询档案中…</small>:libraryIssue?<button onClick={()=>loadProfiles(query)}>{libraryIssue}</button>:
          <>{filter&&!candidates.some(p=>p.id!==options.voiceId)&&<small>没有其他匹配档案</small>}
            {cursor&&<button onClick={()=>loadProfiles(query,cursor)}>加载更多声线</button>}</>}
        {options.voiceId&&<section>
          <strong>配音分工</strong>
          <p>优先使用角色绑定，未绑定时使用{selectedProfile?'「'+selectedProfile.name+'」':'所选默认声线'}。可在段落编辑中调整角色绑定。</p>
          {projection?.reading?.speakers?.map(p=>{
            const profile=allProfiles.get(p.voiceId??options.voiceId!);
            const model=media?.models.find(m=>m.id===profile?.rvcModelId);
            return <div key={p.id}>{p.name} · {p.bound?p.voiceName??p.voiceId:'默认声线'}
              {profile?.rvcModelId?' · RVC '+(model?.name??profile.rvcModelId):''}</div>;
          })??<small>暂未核对配音分工，请先检查角色绑定。</small>}
          {projection?.paragraphs.some(p=>p.unresolved)&&<p role="status">存在无法唯一识别的说话人，请先检查剧本中的人物名称。</p>}
        </section>}
        {!!breaths.length&&<label><input type="checkbox" checked={!!options.breaths?.length}
          onChange={e=>patch({breaths:e.target.checked?breaths:undefined})}/> 合片时叠加气声 {breaths.length} 段</label>}
        {staleAudio&&<small role="alert">音轨已变化，请重新选择配音后预检。</small>}
        <label>新片质量<select value={options.quality} onChange={e=>patch({quality:e.target.value as ProductionOptions['quality']})}>
          <option value="preview">初采预演</option><option value="standard">标准双采</option><option value="refine">双采及超分</option>
        </select></label>
        <label>新片默认及导出画幅<select value={options.ratio} onChange={e=>patch({ratio:e.target.value as ProductionOptions['ratio']})}>
          {['16:9','9:16','1:1'].map(v=><option key={v}>{v}</option>)}</select></label>
        <label><input type="checkbox" checked={options.export} onChange={e=>patch({export:e.target.checked})}/> 全部就绪后合成 MP4 · 720p / 30 fps</label>
        {options.export&&<label><input type="checkbox" checked={options.allowGaps} onChange={e=>patch({allowGaps:e.target.checked})}/> 允许缺画面区间导出黑场（默认停下核对）</label>}
      </fieldset>
      {plan&&reviewedTrack!==track&&<p role="status">音轨已变化，请重新预检。</p>}
      {plan&&reviewedArt!==artKey&&<p role="status">配图或覆盖范围已变化，请重新预检。</p>}
      {plan&&ready&&<section><b>预计 {(plan.duration/1000).toFixed(1)} 秒 · 复用 {plan.reuse} 镜</b>
        <p>补写 {plan.scripts} 批（{plan.newClips} 条） · 匹配已有配图 {plan.matchedImages??0} 张 · 提取末帧 {plan.inherited??0} 张 · 最多补图 {plan.images} 张</p>
        <p>生成 {plan.videos} 条视频 · {options.mixId?'复用已发布混音':options.voiceId?'按角色绑定配音，命中相同版本时复用':options.voiceJob?'复用配音':'不配音'}{options.export&&options.breaths?.length?' · 叠加气声 '+options.breaths.length+' 段':''}</p>
        {!!pins.length&&<p>按姓名锁定 · {pins.map(p=>p.name).join('、')}</p>}
        <small>编写、补图规划、看图纠偏和声音服务可能调用配置的模型并计费。视频仅使用本机 GPU，制作期间会与声音服务共享显存。</small>
        {plan.issues.map((line,i)=><p className="sc-invalid" key={i}>{line}</p>)}</section>}
      {error&&<p role="alert">{error}</p>}
      <div className="va-line"><button disabled={busy} onClick={()=>show(false)}>返回</button>
        <button disabled={busy||disabled||staleAudio||unresolved} onClick={()=>void action('productionPlan')}>预检制作清单</button>
        <button disabled={busy||disabled||staleAudio||unresolved||!ready||!plan||!!plan.issues.length} className="sc-primary" onClick={()=>void action('produce')}>确认并开始</button></div>
    </dialog>}
  </div>;
}

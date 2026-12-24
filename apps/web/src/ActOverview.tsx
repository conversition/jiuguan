import React,{useContext,useEffect,useRef,useState} from 'react';
import {byPerformanceTime,type ActContent} from '../../../packages/core/public/screenplay.ts';
import type {ProductionOptions,ProductionPlan} from '../../../packages/core/public/video.ts';
import {sequenceLabel} from './screenplayTiming.ts';
import {artFeedVersion} from '../../../packages/core/public/art-coverage.ts';
import type {VoiceScore} from '../../../packages/core/public/voice-performance.ts';
import {actReadiness,type ReadinessGap} from './actReadiness.ts';
import {ShotContext} from './useShotWorkspace.ts';
import {assetClient,assetUrl} from './assetClient.ts';
import {artStylesUrl,request,type Library} from './artClient.ts';
import {authFetch} from './authClient.ts';
import {trackChoice,trackLabel} from './videoSoundtrack.ts';
import {VideoContext,ProductionTools,ExportButton,Batch} from './VideoDesk.tsx';
import {CropPreview} from './CropPreview.tsx';
import './act-overview.css';

type Desk=NonNullable<React.ContextType<typeof VideoContext>>;
type Props={
  simple?:boolean;openFilm?:()=>void;
  content:ActContent;round:number;revision:number;needsSave:boolean;save:()=>void;locked:boolean;invalid:boolean;
  score?:VoiceScore;voiceDrafts:number;scriptError:string;loading:boolean;reloadScripts:()=>void;
  navigate:(where:'text'|'art'|'script'|'voice'|'video'|'fill',beat?:string,key?:string)=>void;
};
const api=assetClient(authFetch);
const filters=['全部','待处理','缺图','缺配音','失败','已选用'] as const;
const stamp=(ms:number)=>Math.floor(ms/60000)+':'+((ms%60000)/1000).toFixed(1).padStart(4,'0');
const errorText=(e:unknown)=>e instanceof Error?e.message:'请重新检查服务状态';
const seconds=(ms:number)=>String(ms/1000);
const progress=(ms:number,total:number)=>seconds(ms)+' / '+seconds(total)+' 秒 · '+(total?Math.floor(ms*1000/total)/10:0)+'%';
type OpenGap=(kind:'h3'|'art',gap?:ReadinessGap)=>void;

function FrameThumb({id,role,ratio}:{id:string;role:string;ratio:React.ComponentProps<typeof CropPreview>['ratio']}){
  const [failed,fail]=useState(false);
  return failed?<span title={role+'缩略图暂不可用'}>{role}待查</span>:
    <CropPreview ratio={ratio} src={assetUrl(id)} alt={role} onError={()=>fail(true)}/>;
}

function FillFrames({desk,available}:{desk:Desk;available:number}){
  const [lib,load]=useState<Library>(),[style,choose]=useState(''),[busy,setBusy]=useState(false);
  const [plan,review]=useState<ProductionPlan>(),[error,report]=useState('');
  const [reviewedArt,markArt]=useState<string>();
  const artKey=artFeedVersion(desk.stageMedia.records??[]);
  const stale=!!plan&&reviewedArt!==artKey;
  const dialog=useRef<HTMLDialogElement>(null),loader=useRef<AbortController>();
  const {scope}=desk;
  useEffect(()=>()=>loader.current?.abort(),[]);
  function open(){
    const c=loader.current=new AbortController();
    load(undefined);choose('');review(undefined);report('');
    dialog.current?.showModal();
    request<Library>(artStylesUrl(scope.sessionId,scope.partition),c.signal)
      .then(v=>{if(!c.signal.aborted)load(v);}).catch(e=>{if(!c.signal.aborted)report(errorText(e));});
  }
  async function check(start:boolean){
    if(busy||!style)return;
    const production:ProductionOptions={framesOnly:true,styleId:style,scripts:false,export:false,inherit:false,allowGaps:false,quality:'standard',ratio:desk.production?.options.ratio??'16:9'};
    setBusy(true);report('');
    try{
      if(start){
        if(!plan||stale||plan.issues.length||!plan.images||blocked)return;
        await api.video({action:'produce',scope,production,signature:plan.signature});
        desk.resetDrafts();desk.refresh();dialog.current?.close();
      }else{
        review(undefined);markArt(artKey);
        review(await api.video<ProductionPlan>({action:'productionPlan',scope,production}));
      }
    }catch(e){report(errorText(e));review(undefined);desk.refresh();}
    finally{setBusy(false);}
  }
  const blocked=desk.busy||!desk.loaded||!available||desk.cuts.some(c=>desk.saving[c.key]&&desk.saving[c.key]!=='草稿已保存');
  return <><button onClick={open} disabled={blocked}>只补缺图 · {available} 镜</button>
    <dialog className="ao-frame-plan" ref={dialog} onCancel={e=>{if(busy)e.preventDefault();}} onClose={()=>loader.current?.abort()}>
      <h3>补齐本地 H3 关键帧</h3>
      <p>只处理没有成片的待拍镜头。保留已有参考、锁定和排队任务。补图会调用配图规划和本机 ComfyUI，可能切换显存占用。不会生成视频、配音或改写剧本。</p>
      <p>优先沿用各镜草稿画幅，未设置时采用 {desk.production?.options.ratio??'16:9'}。请将人物和道具放在中心安全裁切区内。</p>
      <label>画风与工作流
        <select value={style} disabled={!lib?.enabled||busy} onChange={e=>{choose(e.target.value);review(undefined);}}>
          <option value="">{lib?'请选择画风':'读取画风库…'}</option>
          {lib?.styles.map(s=><option key={s.id} value={s.id}>{s.name} · {s.workflow}</option>)}
        </select>
      </label>
      {lib&&(!lib.enabled||!lib.styles.length)&&<p>{lib.reason||'暂无画风，请在分镜配图中配置画风库。'}</p>}
      {stale?<p role="status">配图或覆盖范围已变化，请重新预检。</p>:
        plan&&<p>预计补图 {plan.images} 张，完成后留在镜头参考中。{plan.issues.join('。')}</p>}
      {error&&<p role="alert">{error}</p>}
      <div className="ao-actions"><button disabled={busy} onClick={()=>dialog.current?.close()}>取消</button>
        <button className="sc-primary" disabled={!style||blocked||busy||(!stale&&!!plan?.issues.length)}
          onClick={()=>void check(!!plan&&!stale)}>{busy?'处理中…':plan&&!stale?'确认只补图':'预检缺帧'}</button></div>
    </dialog></>;
}

function Guide({summary,desk,navigate,voiceDrafts,openGap}:{
  summary:ReturnType<typeof actReadiness>;desk:Desk;navigate:Props['navigate'];voiceDrafts:number;openGap:OpenGap;
}){
  const {rows,gaps,artGaps,coverage,spoken,missingVoices,selected}=summary;
  const {mix,jobId,audioStatus,stageMedia,stills}=desk;
  // A chosen still can supply the final picture. Reference frames cannot.
  const missing=rows.filter(r=>!r.picked&&!stills?.[r.cut.key]);
  const stillCount=rows.length-selected-missing.length;
  const shot=missing.find(r=>r.failed)??missing.find(r=>!r.active)??missing[0]??rows[0];
  const picture=!shot?'可直接按段落配图，无需先编分镜':'已选视频 '+selected+' 镜 · 指定静帧 '+stillCount+' 镜'+
    (missing.length?' · 待选画面 '+missing.length+' 镜 · 第 '+(shot.index+1)+' 镜 · '+shot.status:'');
  const track=trackChoice({mix,jobId,audioStatus,scoreChanged:stageMedia.scoreChanged,spoken:!!spoken.length});
  const voiceNote=track.message||(voiceDrafts?'表演调整待保存':mix?'已发布混音':jobId?'已配整幕':'本幕无台词');
  const next=gaps.length?1:missing.length?2:track.unresolved||voiceDrafts?3:undefined;
  function step(index:number,title:string,note:string,label:string,open?:()=>void){
    return <li aria-current={next===index?'step':undefined}>
      <span className="ao-number" aria-hidden="true">0{index}</span>
      <div><strong>{title}</strong><small>{note}</small></div>
      {open&&<button onClick={open}>{label} →</button>}
    </li>;
  }
  return <ol className="ao-guide" aria-label="本幕制作步骤">
    {step(1,'分镜',coverage?progress(coverage.h3Ms,coverage.totalMs)+(gaps.length?' · '+gaps.length+' 处待编':''):
      gaps.length?'还有 '+gaps.length+' 段未编分镜':'所有段落均已关联分镜',
      gaps.length?'编写分镜':'查看分镜',()=>openGap('h3',gaps[0]))}
    {step(2,'画面',picture+(coverage?' · 配图 '+progress(coverage.artMs,coverage.totalMs):''),
      !shot?'按段配图':missing.length?'第 '+(shot.index+1)+' 镜':'查看画面',
      shot?()=>navigate('video',undefined,shot.cut.key):()=>openGap('art',artGaps[0]??gaps[0]))}
    {step(3,'声音 · 可选',voiceNote,'核对声音',()=>navigate('voice',missingVoices[0]?.id??spoken[0]?.id))}
  </ol>;
}

export default function ActOverview({openFilm,simple=false,content,round,revision,needsSave,save,locked,invalid,score,scriptError,loading,voiceDrafts,navigate,reloadScripts}:Props){
  const desk=useContext(VideoContext);
  const workspace=useContext(ShotContext);
  const [filter,select]=useState<typeof filters[number]>('全部');
  const [partial,expand]=useState(false);
  const beats=[...content.beats].sort(byPerformanceTime);
  const duration=Math.max(...beats.map(b=>b.startMs+b.durationMs),0);
  const title=<div className="ao-title"><small>第 {round} 幕　·　{stamp(duration)}　·　{beats.length} 段{(simple||workspace?.projection)&&!needsSave&&!!revision?'　·　剧本 v'+revision:''}</small>
    <h2>{content.heading||'未命名场景'}</h2></div>;
  if(needsSave||!desk?.saved)return <section className="ao-empty">{title}<p>请先保存本幕，再核对对应版本的分镜、配音和成片。</p>
    <button onClick={()=>navigate('text')}>{simple?'检查段落':'返回段落编辑'}</button>{' '}
    <button disabled={locked} onClick={()=>navigate('art')}>分镜配图</button>
    <button className="sc-primary" disabled={locked||invalid||!needsSave} onClick={save}>保存本幕</button></section>;
  const refresh=()=>{reloadScripts();desk.refreshAudio();void workspace?.refresh();};
  if(loading||scriptError||!desk.loaded)return <section className="ao-empty">{title}
    <p role="status">{scriptError||desk.note||'正在核对本幕定稿与制作记录…'}</p>
    <button onClick={refresh}>重新读取</button></section>;
  const {cuts,assets,mix,jobId,stills,stageMedia,audioStatus,receipts}=desk;
  const audioUnknown=audioStatus==='error'||audioStatus==='loading';
  const whole=!audioUnknown&&(!!mix&&!stageMedia.scoreChanged||!!jobId&&!score?.lines.length);
  const summary=actReadiness(beats,cuts,desk.draft,assets,score,whole,workspace?.projection);
  const {rows,gaps,artGaps,coverage,slots,spoken,missingVoices,selected,canFill,failed}=summary;
  const openGap:OpenGap=(kind,gap)=>{
    if(workspace&&gap?.shotId){
      const {groupId,shotId,cutId,startMs}=gap;
      workspace.go({groupId,shotId,cutId,atMs:startMs},kind);
    }else navigate(kind==='h3'?'script':'art',gap?.id);
  };
  function missingIntervals(kind:'h3'|'art',list:ReadinessGap[]){
    if(!list.length)return null;
    return <details className="ao-gaps" open={kind==='h3'&&!simple&&!cuts.length||undefined}>
      <summary>{kind==='h3'?'待编分镜':'待配图'} · {list.length} 处</summary>
      <div>{list.map(gap=>{
        const label=gap.groupId&&gap.shotId?workspace?.label(gap.shotId):undefined;
        const text=(label?label+' · ':'')+'第 '+(beats.indexOf(gap.beat)+1)+' 段 · 缺 '+seconds(gap.durationMs)+' 秒 · '+
          seconds(gap.startMs)+'–'+seconds(gap.endMs)+' 秒　'+gap.beat.text.slice(0,40);
        return <button key={JSON.stringify([gap.shotId,gap.id,gap.startMs])} onClick={()=>openGap(kind,gap)}
          aria-label={(kind==='h3'?'编写分镜':'补配图')+' · '+text} title={text}>{text}</button>;
      })}</div>
    </details>;
  }
  const firstMissing=missingVoices[0];
  const receipt=receipts?.[0];
  const changes=receipt?.changes??[];
  const openVoice=(id?:string)=>navigate('voice',id??firstMissing?.id??spoken[0]?.id);
  const jump=(key:string)=>navigate('video',undefined,key);
  const nextFrame=rows.find(r=>r.needsImage),nextVideo=rows.find(r=>!r.picked);
  const action=(label:string,fn:()=>void)=><button className="ao-next" onClick={fn}>{label} →</button>;
  const next=gaps.length?action('编写第 '+(beats.indexOf(gaps[0]!.beat)+1)+' 段分镜',()=>openGap('h3',gaps[0])):
    nextFrame?action('核对第 '+(nextFrame.index+1)+' 镜参考',()=>jump(nextFrame.cut.key)):
    spoken.length&&(!whole||stageMedia.scoreChanged)?action('核对本幕声音',()=>openVoice()):
    nextVideo?action('查看第 '+(nextVideo.index+1)+' 镜',()=>jump(nextVideo.cut.key)):null;
  const badSaves=rows.filter(r=>desk.saving[r.cut.key]?.startsWith('保存失败'));
  const shown=rows.filter(r=>{
    switch(filter){
      case '待处理':return !r.picked||r.voiceGap;
      case '缺图':return r.needsImage;
      case '缺配音':return !!score&&r.voiceGap;
      case '失败':return r.failed;
      case '已选用':return r.picked;
      default:return true;
    }
  });
  function meter(label:string,n:number,total:number,note:string,fn:()=>void){
    return <button className="ao-meter" onClick={fn}><span>{label}</span><strong>{note}</strong>
      <i><b style={{width:(total?100*n/total:0)+'%'}}/></i></button>;
  }
  const voiced=whole?spoken.length:spoken.length-missingVoices.length;
  return <section className="ao" data-simple={simple||undefined} aria-label="整幕制作总览">
    <header>{title}<div className="ao-actions">{simple?<button onClick={()=>navigate('text')}>编辑剧本</button>:next}<button onClick={()=>navigate('art')}>分镜配图</button><button onClick={refresh}>刷新进度</button></div></header>
    {simple?<Guide summary={summary} desk={desk} navigate={navigate} voiceDrafts={voiceDrafts} openGap={openGap}/>:<div className="ao-meters">
      {coverage?<>{meter('分镜覆盖',coverage.h3Ms,coverage.totalMs,progress(coverage.h3Ms,coverage.totalMs),()=>openGap('h3',gaps[0]))}
        {meter('配图覆盖',coverage.artMs,coverage.totalMs,progress(coverage.artMs,coverage.totalMs),()=>openGap('art',artGaps[0]))}</>:<>
        {meter('剧本',1,1,'已保存 v'+revision,()=>navigate('text'))}
        {meter('分镜覆盖',beats.length-new Set(gaps.map(g=>g.id)).size,beats.length,gaps.length?gaps.length+' 处待编':'已覆盖',()=>openGap('h3',gaps[0]))}</>}
      {meter('待拍参考帧',slots.filter(Boolean).length,slots.length,slots.length?slots.filter(Boolean).length+' / '+slots.length:cuts.length?'无需补图':'待定稿',()=>select('缺图'))}
      {meter('对白与旁白',audioUnknown?0:voiced,spoken.length,!spoken.length?'无台词':audioUnknown?audioStatus==='error'?'核对失败':'读取中':whole?mix?'已发布':'整幕配音':voiced+' / '+spoken.length+' 句',()=>openVoice())}
      {meter('已选视频',selected,cuts.length,selected+' / '+cuts.length+' 镜',()=>select('已选用'))}
      {meter('成片',receipt&&!changes.length?1:0,1,!receipt?'未导出':changes.length?'有改动':'已导出 v'+receipt.version,()=>document.getElementById('ao-outputs')?.scrollIntoView({block:'nearest'}))}
    </div>}
    <div className="ao-actions ao-controls">
      {simple&&<button aria-expanded={partial} onClick={()=>expand(!partial)}>{partial?'收起补齐操作':'按需补齐'}</button>}
      <div className="ao-partial" hidden={simple&&!partial}>
        <FillFrames desk={desk} available={canFill}/>
        <button disabled={!missingVoices.length||!score||desk.busy} title={score?.reusable?'可在声音演绎先核对旧录音，减少需要生成的句数':undefined} onClick={()=>navigate('fill',firstMissing?.id)}>只补缺句 · {score?missingVoices.length:'待核对'}</button>
        <Batch desk={desk} overview/>
      </div>
      <ProductionTools reloadScripts={reloadScripts}/>
    </div>
    <div className="ao-notices" role="status">
      {desk.note&&<span>{desk.note}</span>}
      {badSaves.map(r=><button key={r.cut.key} onClick={()=>jump(r.cut.key)}>第 {r.index+1} 镜草稿保存失败，前往重试</button>)}
      {score?.reusable&&<button onClick={()=>openVoice()}>核对旧修订的 {score.reusable.count} 句录音</button>}
      {(voiceDrafts>0||stageMedia.scoreChanged)&&<button onClick={()=>openVoice()}>{voiceDrafts?voiceDrafts+' 句表演暂存中':'逐句调整待发布'} · 去核对</button>}
      {audioUnknown&&<span>{desk.audioNote||'正在核对声音'}</span>}
      {whole&&missingVoices.length>0&&<span>已有整幕音轨。补缺句只用于另做逐句编排。</span>}
      {failed>0&&<button onClick={()=>simple?jump(rows.find(r=>r.failed)!.cut.key):select('失败')}>查看 {failed} 镜失败</button>}
    </div>
    {missingIntervals('h3',gaps)}
    {missingIntervals('art',artGaps)}
    {!simple&&rows.length>0&&<>
      <div className="ao-tabs" role="group" aria-label="筛选镜头">{filters.map(f=><button key={f} aria-pressed={filter===f} onClick={()=>select(f)}>{f}</button>)}
        <small>显示 {shown.length} / {rows.length} 镜</small></div>
      <div className="ao-list"><div className="ao-grid ao-labels"><span>镜头和时间</span><span>分镜定稿</span><span>首帧 · 尾帧</span><span>配音</span><span>视频选用</span></div>
        {!shown.length&&<p>{filter==='缺配音'&&!score?'配音信息尚未读到，请先刷新进度。':'没有符合当前筛选的镜头。'}</p>}
        {shown.map(r=>{
          const key=r.cut.key,clip=r.cut.clip,still=stills?.[key];
          return <article key={key} className="ao-grid">
            <button className="ao-id" onClick={()=>jump(key)}><strong>镜 {String(r.index+1).padStart(2,'0')}</strong>
              <small>{stamp(clip.startMs)} – {stamp(clip.startMs+clip.durationMs)}</small></button>
            <button className="ao-script" onClick={()=>workspace?.projection&&(r.cut.cutId||clip.cutId)?
              workspace.go({cutId:r.cut.cutId??clip.cutId,atMs:clip.startMs},'h3'):navigate('script',clip.beatIds[0],key)} title={r.brief}>
              <span>{r.brief}</span><small>段落 {clip.beatIds.map(id=>beats.findIndex(b=>b.id===id)+1).join('、')} · 查看定稿</small></button>
            <button className="ao-frames" onClick={()=>jump(key)} title={r.issue||'查看本镜参考'}>
              {[r.first,r.last].map((a,i)=>a?<FrameThumb ratio={desk.draft(r.cut).ratio} key={i+a.id} id={a.id} role={i?'尾帧':'首帧'}/>:
                <span key={i}>{(i?r.emptyLast:r.emptyFirst)?'留空':(i?r.needLast:r.needFirst)?i?'缺尾':'缺首':'—'}</span>)}
              {[r.first,r.last].map((a,i)=>a?.sequence&&<small key={i}>{i?'尾':'首'} · {sequenceLabel(a.sequence)}</small>)}
              <small>{desk.draft(r.cut).ratio} 中心安全区{still&&' · 指定静帧'}</small></button>
            <button className="ao-state" disabled={!r.speakerId} onClick={()=>openVoice(r.speakerId)}>
              <small>声音</small>{r.speakerId&&audioUnknown?'待核对':r.cast}</button>
            <button className="ao-state" data-level={r.failed?'bad':r.picked?'ok':''} onClick={()=>jump(key)}>
              <small>视频</small>{r.status}</button>
          </article>;
        })}
      </div>
    </>}
    <footer id="ao-outputs">
      <div><strong>{receipt?'上次成片 v'+receipt.version:'本幕导出'}</strong>
        <small>{receipt?[trackLabel(receipt),...changes].join(' · '):'导出前检查画面覆盖和音轨'}</small></div>
      <div className="ao-actions"><ExportButton/>
        {openFilm&&<button disabled={locked} onClick={openFilm}>多轨配乐与跨幕合片 →</button>}
      </div>
    </footer>
  </section>;
}

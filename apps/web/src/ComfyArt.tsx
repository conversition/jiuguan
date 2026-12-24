import {applyMossRoute,routeDenoise,type MossDefaults,mossOptions,type MossOptions} from '../../../packages/core/public/art.ts';
import {AssetButton} from './AssetDrawer.tsx';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {ART_CANVAS_PRESETS,type ArtCanvasPreset,promptLimits, validateAnima, type ArtRecord, type ArtServiceState, type ArtStage, type ArtState} from '../../../packages/core/public/art.ts';
import {authClient} from './authClient.ts';
import type {ServerHistoryMessage} from './messageHistory.ts';
import {Copy} from './Copy.tsx';
import {timecode} from './ScriptTimeline.tsx';
import {cancelArtRender,activeArt,deleteArtRecord,announceArt,artError,artPartitionQuery,artStylesUrl,bodyRecords,artPools,galleryIndex,isArtImage,request,sessionArtUrl,type Library} from './artClient.ts';
import {ArtRevisionEditor} from './ArtRevisionEditor.tsx';
import {VisionFeedback} from './VisionFeedbackModal.tsx';
import {CharacterFeaturePanel} from './CharacterFeaturePanel.tsx';
import './comfy-art.css';

const serviceUrl='/api/screenplay/art/service';
const actions={start:'启动服务',free:'释放显存',stop:'停止服务'};
type Action=keyof typeof actions;
type Partition='nsf'|'nsfw';
export const ArtPartition=React.createContext<Partition|undefined>(undefined);
const serviceListeners=new Set<(state:ArtServiceState)=>void>();

/** Both entry points control the same local process. Starting it is always explicit. */
export function ArtService({locked=false}:{locked?:boolean}) {
  const [service,setService]=useState<ArtServiceState>();
  const [pending,busy]=useState<Action|'refresh'>();
  const [error,warn]=useState('');
  const controller=useRef<AbortController>();
  const auth=authClient.state;
  const admin=auth.phase==='local-only' || (auth.phase==='authenticated' && auth.auth.device.scopes.includes('admin'));
  async function run(action?:Action) {
    if(controller.current || (action && !admin))return;
    const c=new AbortController();
    controller.current=c;
    busy(action ?? 'refresh');warn('');
    try {
      const next=await request<ArtServiceState>(serviceUrl,c.signal,action && {action});
      if(!c.signal.aborted){
        if(action)serviceListeners.forEach(receive=>receive(next));
        else setService(next);
      }
    } catch(e) {
      if(!c.signal.aborted){warn(artError(e));setService(undefined);}
    } finally {
      if(controller.current===c){controller.current=undefined;busy(undefined);}
    }
  }
  useEffect(()=>{
    serviceListeners.add(setService);
    return ()=>{serviceListeners.delete(setService);controller.current?.abort();controller.current=undefined;};
  },[]);
  useEffect(()=>{void run();},[locked]);
  useEffect(()=>{
    if(!service?.busy || !service.online || locked)return;
    const timer=window.setTimeout(()=>void run(),5000);
    return ()=>window.clearTimeout(timer);
  },[service,locked]);
  const status=!service?'状态未知':!service.enabled?'未配置':!service.online?'离线':
    service.busy || locked?'工作中':!service.gpu?'未检测到 GPU':'空闲';
  return <section className="art-service" aria-label="ComfyUI 服务">
    <div className="art-line">
      <strong>ComfyUI</strong>
      <span role="status">{pending ? (pending==='refresh'?'正在查询…':actions[pending]+'中…') : status}</span>
      {service?.online && service.freeMiB!==undefined && <small>可用显存 {(service.freeMiB/1024).toFixed(1)} GiB</small>}
      <button type="button" disabled={!!pending} onClick={()=>void run()}>刷新状态</button>
    </div>
    {admin ? <div className="art-line">
      <div className="art-toggle" role="group" aria-label="ComfyUI 启停">
        <button type="button" aria-pressed={!!service?.online} disabled={!!pending || locked || !service?.canStart || service.online || service.busy} onClick={()=>void run('start')}>启动服务</button>
        <button type="button" aria-pressed={service?.online===false} disabled={!!pending || locked || !service?.managed || service.busy} onClick={()=>void run('stop')}>停止服务</button>
      </div>
      <button type="button" disabled={!!pending || locked || !service?.online || service.busy} onClick={()=>void run('free')}>释放显存</button>
    </div> : <small>管理本机服务与释放显存需要管理员权限。</small>}
    {error && <small role="alert">{error}</small>}
    {service?.reason && <small>{service.reason}</small>}
    {service?.notice && <small role="status">{service.notice}</small>}
    {service?.enabled && !service.online && <small>{service.canStart?'出图前请先启动服务。':'请先在本机启动 ComfyUI。'}</small>}
    {service?.online && <small>{service.managed?'酒馆启动的服务，空闲时可停止。':'外部服务请在启动处停止。'}释放显存会卸载共享模型。</small>}
  </section>;
}

const statusText={queued:'排队中',planning:'规划画面中',rendering:'出图中',succeeded:'已完成',failed:'未完成',cancelled:'已取消'};
const stageName={moss:'MOSS',krea2:'Krea2',anima:'Anima',single:'单阶段'};
const stageStatus={prepared:'待提交',queued:'已提交',done:'已完成'};

function Prompt({row}:{row:ArtStage}) {
  const title=stageName[row.stage];
  return <div className="art-prompt">
    <div className="art-line"><strong>{title}</strong><small>{stageStatus[row.status]} · 种子 {row.seed}
      {row.denoise!==undefined && ' · 降噪 '+row.denoise}</small></div>
    {row.artistChain && <small>画风串 · {row.artistChain}</small>}
    <pre>{row.positive}</pre><Copy label={'复制 '+title+' 正向'} text={row.positive}/>
    {row.negative && <><pre>{row.negative}</pre><Copy label={'复制 '+title+' 负向'} text={row.negative}/></>}
  </div>;
}

const canvasLabels:Record<ArtCanvasPreset,string>={
  recipe:'跟随画风配方',auto:'自动选择',square:'方形 1:1 · 1024×1024',
  'landscape-16-9':'横屏 16:9 · 1280×720','landscape-3-2':'横屏 3:2 · 1248×832','landscape-4-3':'横屏 4:3 · 1152×864',
  'portrait-3-4':'竖屏 3:4 · 864×1152','portrait-2-3':'竖屏 2:3 · 832×1248','portrait-9-16':'竖屏 9:16 · 720×1280',
  'paipi-landscape':'Paipi 横屏 · 1344×768','paipi-portrait':'Paipi 竖屏 · 768×1344'
};

export function MossControls({value,change,disabled,planning=false,defaults}:{
  defaults?:MossDefaults;
  value:MossOptions; change:(next:MossOptions)=>void; disabled?:boolean; planning?:boolean;
}){
  const route=value.mossRoute??'A';
  function slider(key:'kreaDenoise'|'animaDenoise',title:string,fallback:number){
    const level=value[key]??fallback;
    return <label>{title} {level.toFixed(2)}
      <input type="range" min="0.05" max="0.95" step="0.01" value={level}
        onChange={e=>change({...value,[key]:Number(e.target.value)})}/>
    </label>;
  }
  return <fieldset className="sc-row" disabled={disabled}>
    <label>路线<select value={route} onChange={e=>change({...value,
      ...applyMossRoute(value,{mossRoute:e.target.value==='A'?'A':'B'},defaults)})}>
      <option value="A">A 构图还原 (MOSS→Anima)</option>
      <option value="B">B 美学增强 (MOSS→Krea2→Anima)</option>
    </select></label>
    {route==='B'&&slider('kreaDenoise','Krea2 二采降噪',defaults?.defaultKreaDenoise??.60)}
    {slider('animaDenoise','Anima 收尾降噪',routeDenoise(route,defaults))}
    <label>MOSS 步数<select value={value.mossSteps??20} onChange={e=>change({...value,mossSteps:Number(e.target.value) as 20|50})}>
      <option value={20}>20 步快出</option><option value={50}>50 步精绘</option>
    </select></label>
    <label>预设<select value={value.mossPreset??'random'} onChange={e=>change({...value,mossPreset:e.target.value as MossOptions['mossPreset']})}>
      <option value="random">随机 (A2/B2)</option><option>A2</option><option>B2</option>
    </select></label>
    {planning&&<label><input type="checkbox" checked={!!value.freeCreation}
      onChange={e=>change({...value,freeCreation:e.target.checked})}/>开启自由创作（融入 K2/V6 随机词）</label>}
    {value.creativeHints&&<small>本镜已冻结 · {value.creativeHints}</small>}
  </fieldset>;
}

export function CanvasSelect({value='recipe',disabled,change}:{value?:ArtCanvasPreset;disabled:boolean;change:(value:ArtCanvasPreset)=>void}){
  return <label>配图画幅<select aria-label="配图画幅" value={value} disabled={disabled}
    onChange={e=>change(e.target.value as ArtCanvasPreset)}>
    {ART_CANVAS_PRESETS.map(key=><option key={key} value={key}>{canvasLabels[key]}</option>)}
  </select></label>;
}
export function SavedImage({url,row,eager,partition,thumbnail}:{thumbnail?:boolean;url:string;row:ArtRecord;eager:boolean;partition?:Partition}) {
  const [visible,show]=useState(eager);
  const [data,image]=useState('');
  const [failed,fail]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(visible)return;
    if(eager || typeof IntersectionObserver==='undefined' || !root.current){show(true);return;}
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(entry=>entry.isIntersecting))show(true);
    },{rootMargin:'150px'});
    observer.observe(root.current);
    return ()=>observer.disconnect();
  },[visible,eager]);
  useEffect(()=>{
    if(!visible || failed)return;
    const c=new AbortController();
    const imageUrl=url+'/'+encodeURIComponent(row.id)+'/image'+(partition?'?partition='+partition:'');
    void request<{dataUrl:string}>(imageUrl,c.signal)
      .then(({dataUrl})=>{
        if(!c.signal.aborted){if(isArtImage(dataUrl))image(dataUrl);else fail(true);}
      }).catch(()=>{if(!c.signal.aborted)fail(true);});
    return ()=>c.abort();
  },[visible,failed,url,row.id,partition]);
  if(thumbnail)return <span className="sc-thumbnail" ref={root}>{data&&<img src={data} alt={row.title}/>}</span>;
  return <div className="art-image" ref={root}>
    {failed ? <button type="button" onClick={()=>fail(false)}>重新读取图片</button> : data ? <>
      <img src={data} loading="lazy" alt={row.title || '第 '+row.round+' 幕配图'}/>
      <a href={data} download={'第'+row.round+'幕-'+row.id+'.'+data.slice(11,data.indexOf(';'))}>保存图片</a>
    </> : <small>正在读取图片…</small>}
  </div>;
}

const queuedListeners=new Set<(url:string)=>void>();
type PanelPrompt={positive_prompt:string;negative_prompt:string;fragile_anchors?:string};
type ActionProps={sessionId?:string;drawLabel?:string;url:string;messageId:number;partition?:Partition;row?:ArtRecord;panel?:PanelPrompt};
export function ArtActions(props:ActionProps) {
  if (props.row && activeArt(props.row)) return <small role="status">{statusText[props.row.status]}</small>;
  if (props.row?.kind==='script' && (!props.row.prompts || !props.row.styleId)) return <small>此记录缺少原始提示词，请从本幕重新规划。</small>;
  return <ArtEditor key={[props.url,props.partition,props.messageId,props.row?.id,props.panel&&JSON.stringify(props.panel)].join(':')} {...props}/>;
}

function BodyMoss({initial,save,disabled}:{initial:MossOptions;save:(options:MossOptions)=>void;disabled:boolean}){
  const [value,change]=useState(initial);
  return <><MossControls planning value={value} change={change} disabled={disabled}/>
    <button disabled={disabled} onClick={()=>save(value)}>应用本次会话参数</button></>;
}

function ArtEditor({sessionId,drawLabel,url,messageId,partition,row,panel}:ActionProps) {
  const [pending,busy]=useState(false);
  const [note,report]=useState('');
  const [positive,write]=useState(row?.prompts?.positive??'');
  const [negative,exclude]=useState(row?.prompts?.negative??'');
  const original=row?.prompts;
  const [anima,tag]=useState(()=>!panel && original?.anima && !validateAnima(original.anima,original.positive).length?original.anima:'');
  const [options,tune]=useState<MossOptions>(()=>mossOptions(row??{}));
  const sameBase=options.mossSteps===row?.mossSteps&&options.mossPreset===row?.mossPreset;
  const [denoise,level]=useState(row?.prompts?.denoise??.27);
  const needsTags=!!(row?.base||original?.anima||row?.workflow.includes('Anima'));
  const submitting=useRef(false);
  async function submit(mode:'draw'|'edit'|'refine'|'moss') {
    if(submitting.current)return;
    if(!panel && needsTags && mode!=='draw' && (original||positive.trim()||anima.trim())){
      const issue=validateAnima(anima,mode==='refine'?original?.positive:positive)[0];
      if(issue){report(issue.message);return;}
    }
    submitting.current=true;
    busy(true);report('');
    try {
      const payload=panel?{positive_prompt:panel.positive_prompt,negative_prompt:panel.negative_prompt,
        fragile_anchors:panel.fragile_anchors,...(anima.trim()?{anima}:{})}:
        {...options,recordId:row?.id,...(mode==='draw'?{}:{negative,anima,denoise:row?.base&&!row.mossBase?denoise:undefined,
          ...(mode==='refine'?{refine:true}:mode==='moss'?{positive,reuseMoss:true}:{positive})})};
      await request(url+'/'+messageId+'/render'+artPartitionQuery(partition),new AbortController().signal,payload);
      if(sessionId)announceArt(sessionId,partition,messageId);
      else queuedListeners.forEach(notify=>notify(url));
      report('已排队，可在配图记录查看进度。');
    } catch(error) {report(artError(error));} finally {submitting.current=false;busy(false);}
  }
  const tags=<label>Anima 标签（{anima.length}/{promptLimits.anima}）
    <textarea maxLength={promptLimits.anima} value={anima} placeholder="使用 Anima 时请填英文逗号标签，如 rain, red scarf" onChange={event=>tag(event.target.value)}/>
    <small>含 Anima 的画风手填正向时，需另填至少两个英文标签。单阶段可留空。</small>
  </label>;
  return <div className="art-actions">
    {panel && tags}
    {row?.mossRoute&&<MossControls value={options} change={tune} disabled={pending}/>}
    <button type="button" disabled={pending} onClick={()=>void submit('draw')}>{panel?'送往 ComfyUI 出图':!row?'生成配图':row.hasImage?drawLabel??'重绘':'重试配图'}</button>
    {!panel && <details><summary>微调提示词{row?.base?' · 重跑二采':''}</summary>
      <label>正向（{positive.length}/{promptLimits.krea}）<textarea rows={3} maxLength={promptLimits.krea} value={positive} placeholder={original?'请填写正向画面描述':'留空由视觉导演选帧'} onChange={event=>write(event.target.value)}/></label>
      <label>负向<textarea maxLength={promptLimits.negative} value={negative} onChange={event=>exclude(event.target.value)}/></label>
      {(!row||needsTags) && tags}
      {row?.base&&!row.mossBase && <label>降噪 {denoise.toFixed(2)}<input type="range" min="0.18" max="0.36" step="0.01" value={denoise} onChange={event=>level(Number(event.target.value))}/></label>}
      <button type="button" disabled={pending} onClick={()=>void submit('edit')}>改词重绘</button>
      {row?.mossBase&&sameBase&&<button type="button" disabled={pending} onClick={()=>void submit('moss')}>保留 MOSS 构图，重跑 {options.mossRoute==='A'?'Anima':'Krea2 + Anima'}</button>}
      {row?.originalPositive&&<button type="button" disabled={pending} onClick={()=>write(row.originalPositive!)}>恢复纠偏前正向</button>}
      {row?.originalAnima&&<button type="button" disabled={pending} onClick={()=>tag(row.originalAnima!)}>恢复纠偏前标签</button>}
      {row?.base&&row.mossBase&&options.mossRoute!=='A'&&positive!==original?.positive&&<small>正向已改，请从 Krea2 重跑。</small>}
      {row?.base&&!row.mossBase && positive!==original?.positive && <small>仅重跑 Anima 会沿用原底图，正向改动只在改词重绘时生效。</small>}
      {row?.base && sameBase && options.mossRoute!=='A' && options.kreaDenoise===row.kreaDenoise && <button type="button" disabled={pending||!!row.mossBase&&positive!==original?.positive} onClick={()=>void submit('refine')}>保留 Krea2 底图，仅重跑 Anima 二采</button>}
    </details>}
    {!panel && row?.hasImage && original && row.styleId && <ArtRevisionEditor options={options}
      url={url+'/'+messageId+'/revise'+artPartitionQuery(partition)} row={row} disabled={pending}
      prompts={{positive,negative,anima:needsTags?anima:undefined}}
      refresh={()=>{
        if(sessionId)announceArt(sessionId,partition,messageId);
        else queuedListeners.forEach(notify=>notify(url));
      }}/>}
    {note && <small role="status">{note}</small>}
  </div>;
}

export function DeleteArtButton({row,sessionId,partition,locked}:{
  row:ArtRecord;sessionId?:string;partition?:Partition;locked?:boolean
}){
  const [deleting,setDeleting]=useState(false);
  const [error,setError]=useState('');
  if(!sessionId||!partition)return null;
  return <>
    <button type="button" className="danger" disabled={locked||deleting||activeArt(row)} onClick={async()=>{
      if(!window.confirm('确定删除「'+(row.title||row.styleName)+'」？'+
        (row.preferred?'这张图已被优先采用。':'')+(row.sequence?'这会移除序列中的这张图。':'')+'删除后无法恢复。'))return;
      setDeleting(true);setError('');
      try {await deleteArtRecord(sessionId,row.id,partition,new AbortController().signal);}
      catch(e){setError(artError(e));}
      finally{setDeleting(false);}
    }}>{deleting?'删除中…':'删除'}</button>
    {error&&<small role="alert">{error}</small>}
  </>;
}

function StopArtButton({row,sessionId,partition}:{row:ArtRecord;sessionId?:string;partition?:Partition}){
  const [error,setError]=useState('');
  if(!sessionId||!activeArt(row))return null;
  return <><button type="button" onClick={e=>{
    e.preventDefault();
    void cancelArtRender(sessionId,partition,row.id).catch(err=>setError(artError(err)));
  }}>停止出图</button>{error&&<small role="alert">{error}</small>}</>;
}

export function BodyIllustration({sessionId,rows,latest,partition,actions}:{
  sessionId:string;rows:ArtRecord[];latest:boolean;partition:Partition;actions?:(shown:ArtRecord)=>React.ReactNode
}) {
  const slot=JSON.stringify([sessionId,partition,rows[0]?.messageId]);
  const [selection,pick]=useState(()=>({slot,id:rows[galleryIndex(slot,rows.length,false,rows.findIndex(r=>r.preferred))]?.id}));
  const selected=rows.findIndex(r=>selection.slot===slot&&r.id===selection.id);
  const index=selected>=0?selected:Math.max(0,rows.findIndex(r=>r.preferred));
  const row=rows[index]!;
  const [viewed,expand]=useState(false);
  return <figure className="art-body">
    {row.hasImage && <SavedImage key={row.id} url={sessionArtUrl(sessionId)} partition={partition} row={row} eager={latest}/>}
    <figcaption>
      <span>{row.kind==='body'?'正文配图':'剧本演绎 · 第'+row.round+'幕'} · {row.styleName} {row.title}{!row.hasImage && ' · '+statusText[row.status]}</span>
      <StopArtButton row={row} sessionId={sessionId} partition={partition}/>
      {rows.length>1 && <button type="button" onClick={()=>pick({slot,id:rows[galleryIndex(slot,rows.length,true,index)]!.id})}>随机换一张 {index+1}/{rows.length}</button>}
      {row.warnings?.length ? <small>{row.warnings.join(' ')}</small> : null}
      {row.error && <small>{row.error}</small>}
      {!!row.stages.length && <details onToggle={e=>{if(e.currentTarget.open)expand(true);}}><summary>查看出图提示词</summary>
        {viewed && row.stages.map(stage=><Prompt key={stage.stage} row={stage}/>)}
      </details>}
      <VisionFeedback key={'vision'+row.id+partition+sessionId} row={row} sessionId={sessionId} partition={partition}/>
      {actions?.(row)}
      <DeleteArtButton key={row.id} row={row} sessionId={sessionId} partition={partition}/>
    </figcaption>
  </figure>;
}

function HistoryRow({row,url,partition,sessionId}:{row:ArtRecord;url:string;partition?:Partition;sessionId?:string}) {
  const [viewed,expand]=useState(false);
  return <details onToggle={e=>{if(e.currentTarget.open)expand(true);}}>
    <summary>第 {row.round} 幕 · {row.kind==='body'?'正文':'剧本'}{row.atMs!==undefined && ' '+timecode(row.atMs)}
      {' · '+row.styleName+' · '+statusText[row.status]}{row.preferred?' · 已优先':row.candidate?' · 修订候选':''}
      <StopArtButton row={row} sessionId={sessionId} partition={partition}/>
      <small>{new Date(row.created).toLocaleString('zh-CN')}　{row.title}{row.canvas&&' · '+row.canvas.width+'×'+row.canvas.height}</small>
    </summary>
    {viewed && <>
      <small>工作流 · {row.workflow}{row.revision!==undefined && ' · 剧本 v'+row.revision}</small>
      {sessionId&&partition&&<VisionFeedback key={sessionId+partition+row.id} row={row} sessionId={sessionId} partition={partition}/>}
      <DeleteArtButton row={row} sessionId={sessionId} partition={partition}/>
      <ArtActions sessionId={sessionId} url={url} messageId={row.messageId} partition={partition} row={row}/>
      {row.warnings?.length ? <small>{row.warnings.join(' ')}</small> : null}
      {row.error && <small role="alert">{row.error}</small>}
      {row.hasImage && <SavedImage row={row} url={url} partition={partition} eager/>}
      {row.stages.length ? row.stages.map(stage=><Prompt key={stage.stage} row={stage}/>) :
        <small>暂无阶段提示词。</small>}
    </>}
  </details>;
}

/** Poll metadata only. The server enqueues the body render after the turn commits.
 * A new message may be visible a few seconds before the first record. */
function useArtFeed(url:string,version:unknown,history?:ServerHistoryMessage[],act?:number,partition?:Partition,sessionId?:string) {
  const query=act ? url+'?messageId='+act+(partition?'&partition='+partition:'') : url && url+artPartitionQuery(partition);
  const scope=useRef(query);
  scope.current=query;
  const [view,setView]=useState<{query:string;state?:ArtState;error?:string;history?:ServerHistoryMessage[]}>({query:''});
  const deleted=useMemo(()=>new Set<string>(),[query]);
  const [revision,update]=useState(0);
  useEffect(()=>{
    const queued=(target:string)=>{if (target===url) update(value=>value+1);};
    const changed=(event:Event)=>{
      const detail=(event as CustomEvent).detail;
      if(detail && sessionArtUrl(detail.sessionId)===url && detail.partition===partition &&
        (!act || detail.deletedId || detail.messageId===undefined || detail.messageId===act)){
        if(detail.deletedId){
          deleted.add(detail.deletedId);
          setView(prev=>prev.state?{...prev,state:{...prev.state,records:prev.state.records.filter(r=>!deleted.has(r.id))}}:prev);
        }
        update(value=>value+1);
      }
    };
    queuedListeners.add(queued);
    window.addEventListener('art-feed-updated',changed);
    return ()=>{queuedListeners.delete(queued);window.removeEventListener('art-feed-updated',changed);};
  },[url,act,partition,deleted]);
  const refresh=()=>update(n=>n+1);
  const saved=(state:ArtState)=>{
    if(scope.current!==query)return;
    setView(prev=>prev.query===query && prev.state ?
      {...prev,state:{...prev.state,...mossOptions(state),enabled:state.enabled,styleId:state.styleId,aspectPreset:state.aspectPreset,canvas:state.canvas,visionRefinement:state.visionRefinement}} : prev);
    refresh();
  };
  useEffect(()=>{
    if(!query){setView({query:''});return;}
    const latest=history?.findLast(m=>m.role==='assistant' && m.round>0)?.id;
    const c=new AbortController();
    let timer:number;
    let checks=0,failures=0;
    async function poll() {
      try {
        const state=await request<ArtState>(query,c.signal);
        if(c.signal.aborted || scope.current!==query)return;
        if(!Array.isArray(state?.records))throw new Error();
        state.records=state.records.filter(r=>!deleted.has(r.id));
        failures=0;
        setView(prev=>{
          // Preserve memoized message rows while a different illustration is running.
          if(prev.query===query && prev.state && prev.state.bindingVersion===state.bindingVersion) {
            const finished=new Map(prev.state.records.filter(r=>!activeArt(r)).map(r=>[r.id,r]));
            return {query,history,state:{...state,records:state.records.map(r=>{
              const old=finished.get(r.id);
              return old&&old.adoptionVersion===r.adoptionVersion&&old.preferred===r.preferred&&old.candidate===r.candidate?old:r;
            })}};
          }
          return {query,history,state};
        });
        const waiting=latest && state.enabled && !bodyRecords(state.records).has(latest) && checks++<3;
        if(waiting || state.records.some(activeArt))timer=window.setTimeout(poll,waiting?2000:4000);
      } catch(e) {
        if(c.signal.aborted || scope.current!==query)return;
        setView(prev=>({...(prev.query===query ? prev : {query}),error:artError(e)}));
        if(++failures<3)timer=window.setTimeout(poll,5000);
      }
    }
    void poll();
    return ()=>{c.abort();window.clearTimeout(timer);};
  },[query,history,version,revision]);
  const current=view.query===query ? view : undefined;
  return {sessionId,url,query,partition,deleted,revision,state:current?.state,history:current?.history,error:current?.error,refresh,saved};
}
type Feed=ReturnType<typeof useArtFeed>;

function History({feed,title}:{feed:Feed;title:string}) {
  const {state,error,query,url}=feed;
  const [extra,append]=useState<ArtState>();
  useEffect(()=>{
    if(feed.deleted?.size)append(prev=>prev&&{...prev,records:prev.records.filter(r=>!feed.deleted.has(r.id))});
  },[feed.revision,feed.deleted]);
  const [cursor,load]=useState<number>();
  const [problem,warn]=useState('');
  useEffect(()=>{append(undefined);load(undefined);warn('');},[query,state?.nextBefore,state?.bindingVersion]);
  useEffect(()=>{
    if(cursor===undefined)return;
    const c=new AbortController();
    void request<ArtState>(query+(query.includes('?')?'&':'?')+'before='+cursor,c.signal).then(page=>{
      if(!c.signal.aborted)append(prev=>({...page,records:[...(prev?.records ?? []),...page.records.filter(r=>!feed.deleted?.has(r.id))]}));
    }).catch(e=>{if(!c.signal.aborted)warn(artError(e));}).finally(()=>{if(!c.signal.aborted)load(undefined);});
    return ()=>c.abort();
  },[cursor,query,state?.bindingVersion]);
  const before=extra ? extra.nextBefore : state?.nextBefore;
  const rows=[...new Map([...(extra?.records.filter(r=>!feed.deleted?.has(r.id)) ?? []),...(state?.records ?? [])].map(row=>[row.id,row])).values()]
    .sort((a,b)=>b.created-a.created);
  return <section className="art-history" aria-label={title}>
    <div className="art-line"><strong>{title}</strong><button type="button" onClick={feed.refresh}>刷新记录</button></div>
    {(error || problem) && <small role="alert">{error || problem}</small>}
    {!error && !rows.length && <small>{state?'还没有出图记录。':'正在读取记录…'}</small>}
    {rows.map(row=><HistoryRow key={row.id} row={row} url={url} sessionId={feed.sessionId} partition={feed.partition}/>)}
    {before!==undefined && <button type="button" disabled={cursor!==undefined} onClick={()=>{warn('');load(before);}}>查看更早记录</button>}
  </section>;
}

export function ActArtHistory({sessionId,messageId,version,partition}:{sessionId:string;messageId:number;version:unknown;partition?:Partition}) {
  const feed=useArtFeed(sessionArtUrl(sessionId),version,undefined,messageId,partition,sessionId);
  const previous=useRef<{query:string;pending:Set<string>}>();
  useEffect(()=>{
    if(!feed.state)return;
    const pending=previous.current?.query===feed.query?previous.current.pending:undefined;
    previous.current={query:feed.query,pending:new Set(feed.state.records.filter(activeArt).map(r=>r.id))};
    if(pending?.size && feed.state.records.some(r=>r.kind==='script' && r.status==='succeeded' && r.hasImage && pending.has(r.id)))
      announceArt(sessionId,partition,messageId);
  },[feed.state,feed.query,sessionId,messageId,partition]);
  return <History title="本幕出图记录" feed={feed}/>;
}

export function useBodyArt(sessionId:string|null,history:ServerHistoryMessage[]|undefined,viewKey:string,partition:Partition) {
  const feed=useArtFeed(sessionId ? sessionArtUrl(sessionId) : '',viewKey,history,undefined,partition,sessionId??undefined);
  const records=useMemo(()=>bodyRecords(feed.state?.records ?? []),[feed.state]);
  const pools=useMemo(()=>artPools(feed.state?.records ?? []),[feed.state]);
  // An edited/regenerated turn can reuse chat_log.id. Keep showing unchanged
  // illustrations, but never attach one to new prose until the server revalidates it.
  const source=useMemo(()=>new Map(feed.history?.map(m=>[m.id,m.content])),[feed.history]);
  const illustration=(id:number,content:string)=>source.get(id)===content ? records.get(id) : undefined;
  const gallery=(id:number,content:string)=>source.get(id)===content ? pools.get(id) : undefined;
  return {feed:{...feed,stylesUrl:sessionId?artStylesUrl(sessionId,partition):undefined},illustration,gallery};
}

export function ComfyDock({feed,open,onOpenChange}:{feed:Feed & {stylesUrl?:string};open:boolean;onOpenChange:(open:boolean)=>void}) {
  const trigger=useRef<HTMLButtonElement>(null);
  const [library,load]=useState<Library>();
  const [version,refresh]=useState(0);
  const [libraryError,report]=useState('');
  const [saving,busy]=useState(false);
  const [error,warn]=useState('');
  const pending=useRef<AbortController>();
  const {state}=feed;
  const styleId=state?.styleId || library?.styles[0]?.id || '';
  const style=library?.enabled ? library.styles.find(s=>s.id===styleId) : undefined;
  const active=state?.enabled ?? false;
  const working=state?.records.some(activeArt) ?? false;
  const label=feed.error?'待刷新':!state?'…':working?'出图中':active?'已开启':'已关闭';
  useEffect(()=>{
    if(!open||!feed.url)return;
    const c=new AbortController();
    report('');load(undefined);
    void request<Library>(feed.stylesUrl??'/api/screenplay/art/styles',c.signal).then(data=>{
      if(!Array.isArray(data?.styles))throw new Error();
      if(!c.signal.aborted)load(data);
    }).catch(e=>{if(!c.signal.aborted)report(artError(e));});
    return ()=>c.abort();
  },[open,version,feed.url,feed.stylesUrl]);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function save(enabled:boolean,id:string,visionRefinement=state?.visionRefinement,aspectPreset=state?.aspectPreset,options:MossOptions=id===state?.styleId?mossOptions(state??{}):{}) {
    if(!state || pending.current)return;
    const c=new AbortController();
    pending.current=c;
    busy(true);warn('');
    try {
      const next=await request<ArtState>(feed.query,c.signal,{...options,enabled,styleId:id,visionRefinement,aspectPreset},'PUT');
      if(!c.signal.aborted)feed.saved(next);
    } catch(e) {
      if(!c.signal.aborted)warn(artError(e));
    } finally {
      pending.current=undefined;
      if(!c.signal.aborted)busy(false);
    }
  }
  const close=()=>{onOpenChange(false);trigger.current?.focus();};
  return <div className="art-dock" onKeyDown={event=>{
    if(open && event.key==='Escape'){event.stopPropagation();close();}
  }}>
    <button className="art-orb chat-tool-trigger" type="button" ref={trigger} aria-expanded={open}
      aria-label={'ComfyUI 配图，正文自动配图'+(active?'已开启':'已关闭')} title="ComfyUI 配图"
      aria-controls="comfy-panel" data-enabled={active} onClick={()=>onOpenChange(!open)}>
      <strong>配图</strong><small>{label}</small>
    </button>
    {open && <section id="comfy-panel" className="workshop-panel chat-tool-panel" aria-label="ComfyUI 配图">
      <header className="workshop-header">
        <AssetButton/><div><h2>ComfyUI 配图</h2><p>当前会话 · {feed.partition?.toUpperCase()}</p></div>
        <button type="button" onClick={close} aria-label="收起配图">收起</button>
      </header>
      <div className="workshop-body">
        <section className="art-auto">
          <div className="art-line">
            <h3>正文自动配图</h3>
            <button type="button" role="switch" aria-label="正文自动配图" aria-checked={active}
              disabled={saving || !state || (!active && !style)}
              onClick={()=>void save(!active,active ? state?.styleId ?? '' : styleId)}>
              {saving?'保存中…':active?'已开启':'已关闭'}
            </button>
          </div>
          <p>每条新回复保存后，调用文本模型选帧与写词，本机出一张图。请先启动服务，离线时跳过配图。</p>
          <div className="art-line">
            <label htmlFor="body-art-style">画风与工作流</label>
            <button type="button" disabled={saving} onClick={()=>refresh(n=>n+1)}>刷新画风</button>
          </div>
          {library?.enabled && library.styles.length ? <select id="body-art-style" value={styleId}
            disabled={saving || !state} onChange={event=>void save(active,event.target.value)}>
            {!style && <option value={styleId} disabled>原画风不可用，请重新选择</option>}
            {library.styles.map(s=><option key={s.id} value={s.id}>{s.name} · {s.supportsCaption?'A / B':s.pipeline==='moss'?'三阶段':s.workflow}{s.rating && ' · '+s.rating.toUpperCase()}</option>)}
          </select> : !libraryError && <small>{library ? '请按 art-library/README.md 配置画风卡和工作流。' : '正在读取画风库…'}</small>}
          {library?.reason && <small>{library.reason}</small>}
          <CanvasSelect value={state?.aspectPreset} disabled={saving||!state||!style} change={v=>void save(active,styleId,state?.visionRefinement,v)}/>
          {(!state?.aspectPreset||state.aspectPreset==='recipe')&&style?.canvas&&<small>配方尺寸 {style.canvas.width}×{style.canvas.height}</small>}
          {state?.aspectPreset==='auto'&&state.canvas&&<small>正文画幅 {state.canvas.width}×{state.canvas.height}</small>}
          {style?.supportsCaption&&state&&<BodyMoss key={feed.query+style.id} initial={mossOptions(state)} disabled={saving}
            save={options=>void save(active,styleId,state.visionRefinement,state.aspectPreset,options)}/>}
          {style && !style.supportsCaption&&style.pipeline==='moss' && <small>MOSS 构图 → Krea2 转绘 → Anima 收尾</small>}
          <label><input type="checkbox" checked={!!state?.visionRefinement} disabled={saving||!state}
            onChange={event=>void save(active,styleId,event.target.checked)}/> 双采看图纠偏</label>
          <small>开启后，手动双采会把一采缩略图发给当前视觉模型核对动作，仅允许补充光影细节。后台自动配图不发送缩略图。</small>
          {active && <small>关闭或更换画风会取消尚未提交的自动配图。已开始的绘制会继续，服务保持原状。</small>}
          {(error || libraryError) && <small role="alert">{error || libraryError}</small>}
        </section>
        {feed.sessionId&&feed.partition&&<VisionFeedback key={'memo'+feed.query} sessionId={feed.sessionId} partition={feed.partition}/>}
        {feed.sessionId&&<CharacterFeaturePanel key={feed.query} sessionId={feed.sessionId} partition={feed.partition} disabled={saving}/>}
        <ArtService locked={working}/>
        <History title="本会话出图记录" feed={feed}/>
      </div>
    </section>}
  </div>;
}

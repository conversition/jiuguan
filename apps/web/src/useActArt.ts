import {suggestedTargets} from './shotPictures.ts';
import {validateMoss,promptLimits} from '../../../packages/core/public/art-prompts.ts';
import {applyMossRoute,mossOptions,type MossOptions} from '../../../packages/core/public/art.ts';
import {useEffect, useRef, useState} from 'react';
import {videoArtPreset,type Take} from '../../../packages/core/public/video.ts';
import {ART_CANVAS_PRESETS,type ArtCanvasPreset} from '../../../packages/core/public/art.ts';
import type {ArtSceneLock,ArtOutlineShot,SceneVisualMemo,CharacterVisualModule,ArtShotScale,ArtBindingUpdate,ArtFrame,ArtPlan,ArtPlanRequest,ArtRecord,RevisionPreview} from '../../../packages/core/public/art.ts';
import {h3ShotVisual,type ScreenplayAct,type ScriptMaterial} from '../../../packages/core/public/screenplay.ts';
import {mappedShots} from '../../../packages/core/public/screenplay-handoff.ts';
import {resolveSelection,selectionLabel} from '../../../packages/core/public/beat-selection.ts';
import type {SelectionController} from './useBeatSelection.ts';
import type {ShotWorkspace} from './useShotWorkspace.ts';
import {flushVideoEdits} from './videoClient.ts';
import type {ShotChangeResult,ShotProjection} from '../../../packages/core/public/shot-projection.ts';
import {intersectSpans,mergeRanges,spansForWindow,type ShotGroup} from '../../../packages/core/public/shot-groups.ts';
import {readSceneLock,saveSceneLock,listSceneMemos,planOutline,distillActAtmosphere,followArt,readArtModules,cancelArtRender,announceArt,ArtError,artError,artPartitionQuery,isArtImage,lostArtPlan,sessionArtUrl,request,type Library} from './artClient.ts';

export type ArtSource = {url:string; stylesUrl?:string; partition?:'nsf'|'nsfw'; sessionId:string; messageId:number; sourceDigest:string; revision:number};
export type ArtOptions = {
  workspace?:ShotWorkspace;
  single?:{ratio:Take['ratio'];clip:string;role:'first'|'last';beforePlan?:()=>Promise<void>;choose:(recordId:string,preferred?:boolean)=>void};
  source:ArtSource; shots:number; disabled:boolean; visible:boolean; invalid?:boolean;
  editor?:SelectionController; rows?:ScriptMaterial[]; records?:ArtRecord[];
  save?:()=>Promise<ScreenplayAct|undefined>;
};
type Frame = ArtFrame & {proposalId?:string;moduleStatus?:string;mossHeader?:string;edits?:Partial<Record<'positive'|'negative'|'anima'|'moss',string>>;denoise?:number;beatEdited?:boolean;h3Visual?:string};
type Plan = Omit<ArtPlan,'frames'> & {frames:Frame[];revision:number;range:string;offset:number;selectionKey?:string;sourceDigest:string;direct?:boolean};
type Lease = {serverTime?:number;expires?:number};
function localDeadline({expires,serverTime}:Lease){
  return serverTime!==undefined&&expires!==undefined?Date.now()+Math.max(0,expires-serverTime):expires;
}
type ImageResult = MossOptions & Lease & {dataUrl:string; seed:number; recordId:string};
type Phase = 'library'|'outline'|'planning'|'revising'|'rendering'|'binding'|'syncing';
export const groupSize=12;

function letter(index:number):string {
  return (index>=26?letter(Math.floor(index/26)-1):'')+String.fromCharCode(65+index%26);
}
export function actImages(source:ArtSource,records:ArtRecord[]) {
  return records.filter(r=>r.messageId===source.messageId&&r.kind==='script'&&r.status==='succeeded'&&r.hasImage&&
    r.revision===source.revision&&(!r.sourceDigest||r.sourceDigest===source.sourceDigest))
    .sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id))
    .map((row,i)=>({row,number:letter(i)}));
}
export type ActImage=ReturnType<typeof actImages>[number];

/** Never broaden a priority change to the rest of a long paragraph. For an
 * unadopted variant, use its original window only as a suggested destination. */
export function pictureTargets(row:ArtRecord,ordered:SelectionController['ordered'],shots:ShotProjection[]){
  const active=shots.flatMap(shot=>{
    const ranges=mergeRanges(shot.art.filter(a=>a.recordId===row.id&&a.use==='art').flatMap(a=>a.ranges));
    const spans=intersectSpans(shot.spans,ranges.flatMap(range=>spansForWindow(ordered,range,row.beatIds)));
    return spans.length?[{shot,spans,bound:true}]:[];
  });
  if(active.length)return active;
  return suggestedTargets(row,ordered,shots);
}

export function shotStyle(group:ShotGroup,shot:ShotGroup['shots'][number],fallback:string){
  return shot.delta.envelope?.styleId||group.envelope.styleId||fallback;
}

const emptyLock:ArtSceneLock={locked:false,roomShell:'',anchorProps:'',lightRig:'',avoidDrift:''};
type SceneState={
  key:string; lock:ArtSceneLock; memos:SceneVisualMemo[]; stored:boolean; error?:string;
  edits?:Partial<ArtSceneLock>; writing?:Promise<void>; reading?:Promise<void>; timer?:number;
};
// A lock belongs to the session partition. An act change cancels planning, never an outstanding lock save.
function useSceneLock({sessionId,partition,messageId}:ArtSource,visible:boolean){
  const key=JSON.stringify([sessionId,partition]);
  const ref=useRef<SceneState>();
  const [,refresh]=useState(0);
  if(ref.current?.key!==key)ref.current={key,lock:emptyLock,memos:[],stored:false};
  const state=ref.current;
  const update=()=>{if(ref.current===state)refresh(i=>i+1);};
  function save(){
    if(state.timer!==undefined){window.clearTimeout(state.timer);state.timer=undefined;}
    if(state.writing)return state.writing;
    if(!state.edits)return;
    state.writing=(async()=>{
      await state.reading;
      while(state.edits){
        const edits=state.edits;
        const lock=state.lock;
        try{
          await saveSceneLock(sessionId,partition,lock,AbortSignal.timeout(15000));
          state.stored=true;
          state.error=undefined;
          if(state.edits===edits)state.edits=undefined;
        }catch(e){
          state.error='片场锁未保存 · '+artError(e);
          if(state.edits===edits)break;
        }
      }
      state.writing=undefined;
      update();
      if(!state.edits)announceArt(sessionId,partition);
    })();
    return state.writing;
  }
  function editScene(patch:Partial<ArtSceneLock>,typing=false){
    state.lock={...state.lock,...patch};
    state.edits={...state.edits,...patch};
    update();
    if(typing&&window.setTimeout){
      window.clearTimeout(state.timer);
      state.timer=window.setTimeout(save,400);
    }else return save();
  }
  function reload(signal:AbortSignal){
    if(state.writing)return;
    const reading=readSceneLock(sessionId,partition,signal).then(lock=>{
      if(signal.aborted||state.reading!==reading)return;
      state.stored=!!lock;
      state.lock={...(lock??emptyLock),...state.edits};
      if(!state.edits)state.error=undefined;
      update();
    }).catch(e=>{
      if(!signal.aborted&&state.reading===reading){state.error='片场锁读取失败 · '+artError(e);update();}
    });
    state.reading=reading;
    return reading;
  }
  useEffect(()=>{
    let controller:AbortController;
    function load(){
      controller?.abort();
      const {signal}=controller=new AbortController();
      void reload(signal);
      void listSceneMemos({sessionId,partition},signal).then(items=>{
        if(!signal.aborted){state.memos=items;update();}
      }).catch(()=>{/* Manual direction remains available without memos. */});
    }
    load();
    const stop=followArt({sessionId,partition,messageId},load);
    return ()=>{stop();controller.abort();void save();};
  },[key,messageId,visible]);
  async function flush(initialize=false){
    await state.reading;
    if(initialize&&!state.stored&&!state.error&&!state.edits)state.edits={};
    await save();
    return state.lock;
  }
  return {sceneLock:state.lock,memos:state.memos,sceneError:state.error,sceneStored:state.stored,
    editScene,flush,reload,retryScene:()=>state.edits?save():reload(AbortSignal.timeout(15000))};
}

// Full-prompt edits and AI revisions can replace the prefix. Never reintroduce a stale header.
export function splitPositive(frame:ArtFrame,positive:string){
  const header=frame.assetHeader;
  if(header&&positive.startsWith(header+'\n\n'))return {assetHeader:header,shotBody:positive.slice(header.length+2)};
  if(header&&positive===header)return {assetHeader:header,shotBody:''};
  const separator=positive.indexOf('\n\n');
  if(header&&separator>0)return {assetHeader:positive.slice(0,separator),shotBody:positive.slice(separator+2)};
  return {assetHeader:'',shotBody:positive};
}
function mossLines(value:string){
  return value.split(/\r?\n/).map(line=>line.trim()).filter(line=>
    /^[\x20-\x7e]+$/.test(line)&&!/(?:[<>]|\b(?:error|exception|failed|traceback|unavailable|timeout)\b)/i.test(line)&&
    !validateMoss(line).some(i=>i.severity==='error')).join('\n');
}
function compose(frame:Frame,assetHeader:string,shotBody:string){
  const positive=[assetHeader,shotBody].filter(Boolean).join('\n\n');
  return {...frame,assetHeader,shotBody,positive,edits:{...frame.edits,positive}};
}

// This hook belongs to the act. Tab switches never cancel the job or refresh a ticket.
export function useActArt({source,shots,disabled,invalid,visible,editor,rows=[],records=[],single,save,workspace}:ArtOptions){
  const scope=JSON.stringify([source.sessionId,source.partition,source.messageId,source.url,single?.clip,single?.role,single?.ratio]);
  const activeScope=useRef(scope);
  const studio=useSceneLock(source,visible);
  const [sceneOpen,openScene]=useState(false);
  const [sheet,setSheet]=useState<{key:string;shots:ArtOutlineShot[]}>();
  const [library,load]=useState<Library>();
  const canvasKey='script-art-aspect:'+source.partition+':'+source.sessionId;
  const savedAspect=():ArtCanvasPreset=>{
    if(single)return videoArtPreset[single.ratio];
    try{
      const saved=localStorage.getItem(canvasKey);
      return ART_CANVAS_PRESETS.find(v=>v===saved)??'recipe';
    }catch{return 'recipe';}
  };
  const [aspectPreset,setAspect]=useState<ArtCanvasPreset>(savedAspect);
  function changeAspect(value:ArtCanvasPreset){
    setAspect(value);
    if(!single)try{localStorage.setItem(canvasKey,value);}catch{/* Private browsing may block storage. */}
  }
  const [styleId,pick]=useState('');
  const [mossSettings,setMossSettings]=useState<MossOptions>({mossRoute:'A'});
  const [mode,setMode]=useState<ArtPlanRequest['mode']>(single?'board':'beats');
  const [distribution,setDistribution]=useState<'perGroup'|'perBeat'|'sequence'>('perGroup');
  const [sequenceCount,setSequenceCount]=useState<number>();
  const [direction,chooseDirection]=useState<string>();
  const [start,page]=useState(0);
  const [instruction,write]=useState('');
  const [anchorRecordId,setRawAnchor]=useState('');
  const [anchorMode,setAnchorMode]=useState<'auto'|'custom'|'cleared'>('auto');
  function setAnchor(id:string){setAnchorMode(id?'custom':'cleared');setRawAnchor(id);}
  function restoreAnchor(){setAnchorMode('auto');}
  const [atmosphere,setAtmosphere]=useState({environment:'',lighting:'',avoid:''});
  const [sessionRecords,setSessionRecords]=useState<ArtRecord[]>([]);
  const [browseAnchors,setBrowseAnchors]=useState(false);
  useEffect(()=>{
    if(!browseAnchors)return;
    const controller=new AbortController();
    async function loadHistory(){
      const params=new URLSearchParams();
      if(source.partition)params.set('partition',source.partition);
      const rows:ArtRecord[]=[];
      do{
        const page=await request<{records:ArtRecord[];nextBefore?:number}>(sessionArtUrl(source.sessionId)+'?'+params,controller.signal);
        if(controller.signal.aborted)return;
        rows.push(...page.records.filter(r=>r.messageId!==source.messageId&&r.status==='succeeded'&&r.prompts?.positive));
        if(!page.nextBefore)break;
        params.set('before',String(page.nextBefore));
      }while(!controller.signal.aborted);
      setSessionRecords(rows);
    }
    void loadHistory().catch(e=>{if(!controller.signal.aborted)warn(artError(e));});
    return ()=>controller.abort();
  },[browseAnchors,scope]);
  const anchors=[...records.filter(r=>r.status==='succeeded'&&r.prompts?.positive),...sessionRecords];
  const [contextPolicy,setContext]=useState<NonNullable<ArtPlanRequest['contextPolicy']>>('same-scene');
  const [explicitContext,setExplicit]=useState('');
  const [precision,setPrecision]=useState<NonNullable<ArtPlanRequest['precision']>>('fine');
  const missingContext=mode==='beats'&&contextPolicy==='explicit'&&!explicitContext.trim();
  const [draft,preview]=useState<Plan>();
  const plan=activeScope.current===scope?draft:undefined;
  const consumed=useRef(new Set<string>());
  const [results,show]=useState<Map<string,ImageResult|null>>(new Map());
  useEffect(()=>{
    if(typeof window==='undefined'||!window.addEventListener)return;
    const deleted=(event:Event)=>{
      const detail=(event as CustomEvent).detail;
      if(detail?.deletedId&&detail.sessionId===source.sessionId&&detail.partition===source.partition)
        show(previous=>new Map([...previous].filter(([,slot])=>slot?.recordId!==detail.deletedId)));
    };
    window.addEventListener('art-feed-updated',deleted);
    return ()=>window.removeEventListener('art-feed-updated',deleted);
  },[source.sessionId,source.partition]);
  const [reuseBackup,setReuseBackup]=useState<{replacement:string;plan:Plan;styleId:string;settings:MossOptions;
    results:Map<string,ImageResult|null>;consumed:Set<string>}>();
  const canUndoReuse=!!reuseBackup&&reuseBackup.replacement===plan?.planId;
  function undoReuse(){
    if(locked||!canUndoReuse||!reuseBackup)return;
    pick(reuseBackup.styleId);setMossSettings(reuseBackup.settings);
    consumed.current=reuseBackup.consumed;
    show(reuseBackup.results);preview(reuseBackup.plan);setReuseBackup(undefined);warn('');
  }
  const [phase,busy]=useState<Phase>();
  const [current,focus]=useState('');
  const [error,warn]=useState('');
  const pending=useRef<AbortController>();
  const style=library?.styles.find(s=>s.id===styleId);
  const locked=disabled || !!phase || !!workspace?.busy;
  const remaining=plan?.frames.filter(f=>!results.has(f.id)) ?? [];
  const images=actImages(source,records);
  const older=records.filter(r=>r.messageId===source.messageId&&r.kind==='script'&&r.status==='succeeded'&&r.hasImage&&
    (r.revision!==source.revision||!!r.sourceDigest&&r.sourceDigest!==source.sourceDigest));
  const {selection,ordered}=editor??{};
  const total=mode==='best'?1:mode==='board'?shots:
    distribution==='sequence'?(selection?.groups.length===1?sequenceCount??1:0):
    (distribution==='perBeat'?selection?.beats:selection?.groups)?.length??0;
  const offset=start<total?start:0;
  const directions=selection&&ordered&&!save?rows.filter(r=>mappedShots(r,ordered,selection.beatIds).length):[];
  const directionId=direction===''?'':directions.find(r=>r.id===direction)?.id??(directions.length===1?directions[0]!.id:undefined);
  const needsChoice=mode==='beats'&&directions.length>1&&directionId===undefined;
  const selectionKey=JSON.stringify(selection?.beatIds);
  const selectedIds=new Set(selection?.beatIds??[]);
  const bestConfirmed=!single?(
    images.find(x=>x.row.id===workspace?.activeShot?.preferredArtId&&x.row.prompts?.positive)?.row??
    images.map(x=>x.row).filter(r=>r.preferred&&r.prompts?.positive&&r.beatIds?.some(id=>selectedIds.has(id))).at(-1)
    ??images.map(x=>x.row).filter(r=>r.preferred&&r.prompts?.positive).at(-1)
    ??images.map(x=>x.row).filter(r=>r.prompts?.positive&&r.beatIds?.some(id=>selectedIds.has(id))).at(-1)
  ):undefined;
  const exactConfirmedHits=(()=>{
    if(single)return [];
    const usable=images.map(x=>x.row).filter(r=>r.prompts?.positive);
    if(mode==='beats')return usable.filter(r=>r.preferred&&r.beatIds?.some(id=>selectedIds.has(id)));
    if(mode==='best')return usable.filter(r=>r.preferred).slice(-1);
    const byShot=new Map<string,ArtRecord>();
    for(const r of usable.filter(item=>item.origin==='board'||item.preferred)){
      const k=r.clipKey&&r.shotIndex!==undefined?r.clipKey+':'+r.shotIndex:r.id;
      const prev=byShot.get(k);
      if(!prev||(!prev.preferred&&r.preferred)||prev.preferred===r.preferred&&r.created>=prev.created)byShot.set(k,r);
    }
    return [...byShot.values()];
  })();
  useEffect(()=>{
    if(single||anchorMode!=='auto')return;
    if(bestConfirmed&&anchorRecordId!==bestConfirmed.id)setRawAnchor(bestConfirmed.id);
    else if(!bestConfirmed&&anchorRecordId&&!anchors.some(r=>r.id===anchorRecordId))setRawAnchor('');
  },[scope,selectionKey,records,sessionRecords,anchorMode,single,bestConfirmed?.id]);
  const sheetKey=(layout=distribution)=>JSON.stringify([scope,mode,offset,mode==='beats'?[selectionKey,layout,sequenceCount]:shots]);
  const outline=sheet?.key===sheetKey()?sheet.shots:undefined;
  function setOutline(shots?:ArtOutlineShot[],layout=distribution){
    setSheet(shots?{key:sheetKey(layout),shots}:undefined);
  }
  const [characters,setCharacters]=useState<CharacterVisualModule[]>([]);
  const [shotScale,setShotScale]=useState<ArtShotScale>('auto');
  const [override,setCast]=useState<string[]>();
  useEffect(()=>{
    if(!visible)return;
    let pending:AbortController;
    function update(){
      pending?.abort();
      const {signal}=pending=new AbortController();
      void readArtModules(source.sessionId,source.partition,signal).then(({modules})=>{
        if(!signal.aborted)setCharacters(modules.filter(m=>m.enabled));
      }).catch(()=>{/* Planning still works with automatic detection. */});
    }
    update();
    const unsubscribe=followArt({sessionId:source.sessionId,partition:source.partition},update);
    return ()=>{pending.abort();unsubscribe();};
  },[visible,scope]);
  useEffect(()=>{setCast(undefined);},[mode,selectionKey]);
  const scene=mode==='beats'?selection?.beats.map(b=>b.speaker+' '+b.text).join('\n'):'';
  const matched=characters.filter(c=>[c.name,...c.aliases].some(name=>name&&scene?.includes(name)));
  const lead=characters.find(c=>c.role==='main')??(characters.length===1?characters[0]:undefined);
  const suggested=matched.length?matched.map(c=>c.id):lead?[lead.id]:undefined;
  const chosen=override?.filter(id=>characters.some(c=>c.id===id));
  const castIds=override?.length===0||chosen?.length?chosen:suggested;
  const selectionChanged=!!plan?.selectionKey&&plan.selectionKey!==selectionKey;
  const [,refreshTime]=useState(0);
  useEffect(()=>{
    if(!plan||!plan.expires||Date.now()>=plan.expires||!window.setTimeout)return;
    const timer=window.setTimeout(()=>refreshTime(i=>i+1),plan.expires-Date.now()+1);
    return ()=>window.clearTimeout(timer);
  },[plan?.expires]);
  const stale=!!plan&&(plan.direct||selectionChanged||!!save||source.sourceDigest!==plan.sourceDigest||source.revision!==plan.revision||Date.now()>=plan.expires);
  function renew(lease:Lease){
    const expires=localDeadline(lease);
    if(expires!==undefined)preview(prev=>prev&&prev.planId===plan?.planId?{...prev,expires}:prev);
  }
  function expired(){
    preview(prev=>prev&&prev.planId===plan?.planId?{...prev,direct:true}:prev);
  }
  const dirty=plan?.frames.some(f=>!results.get(f.id)&&(f.edits||f.proposalId||f.denoise!==undefined));
  const discard=()=>!dirty||window.confirm('还有未生成的提示词修改，确定放弃这些修改吗？');
  const announce=(version?:number)=>announceArt(source.sessionId,source.partition,source.messageId,version);
  function change(next:typeof mode){setMode(next);page(0);}
  function distribute(next:typeof distribution){setDistribution(next);page(0);}
  function clear(){if(discard()){preview(undefined);show(new Map());warn('');}}
  async function work(stage:Phase,run:(signal:AbortSignal)=>Promise<void>) {
    if(pending.current)return;
    const c=new AbortController();
    pending.current=c;
    busy(stage);warn('');
    try {await run(c.signal);}
    catch(e) {
      if(!c.signal.aborted)warn(artError(e));
    } finally {
      if(pending.current===c){pending.current=undefined;busy(undefined);focus('');}
    }
  }
  function cancel() {
    pending.current?.abort();
    pending.current=undefined;busy(undefined);focus('');
    if(phase==='rendering'){
      warn('已向 ComfyUI 发送停止指令。');
      void cancelArtRender(source.sessionId,source.partition).catch(e=>warn(artError(e)));
    }else warn('已取消。');
  }
  function refresh() {
    void work('library',async signal=>{
      const next=await request<Library>(source.stylesUrl??'/api/screenplay/art/styles',signal);
      if(!signal.aborted){load(next);pick(next.styles[0]?.id ?? '');}
    });
  }
  useEffect(()=>{
    if(activeScope.current!==scope){
      activeScope.current=scope;
      setReuseBackup(undefined);preview(undefined);show(new Map());warn('');busy(undefined);focus('');load(undefined);pick('');
      setSessionRecords([]);setBrowseAnchors(false);setAnchorMode('auto');setRawAnchor('');setAtmosphere({environment:'',lighting:'',avoid:''});
      setCharacters([]);setCast(undefined);setShotScale('auto');
      setAspect(savedAspect());setMode(single?'board':'beats');page(0);chooseDirection(undefined);
      setDistribution('perGroup');setSequenceCount(undefined);write('');setExplicit('');setContext('same-scene');setPrecision('fine');
      if(visible)refresh();
    }
    return ()=>{pending.current?.abort();pending.current=undefined;};
  },[scope]);
  useEffect(()=>{if(visible&&!library)refresh();},[visible]);
  useEffect(()=>{page(0);chooseDirection(undefined);},[selectionKey]);
  useEffect(()=>{setSheet(undefined);},[scope]);
  function resetScene(){
    setAtmosphere({environment:'',lighting:'',avoid:''});
    setAnchor('');
    void studio.editScene({...emptyLock,lastHandoff:undefined,sharedSeed:undefined,memoIds:undefined,cameraCurve:undefined,moodCurve:undefined});
  }
  function applyPicture(action:'lock'|'handoff',row?:ArtRecord,frame?:Frame,image?:ImageResult){
    const direction=row?.direction??frame?.direction;
    const context=direction?.context;
    const positive=row?.prompts?.positive||frame?.positive||row?.stages?.find(s=>s.stage==='krea2'||s.stage==='single')?.positive||'';
    if(action==='lock'){
      const first=positive.split('\n\n')[0]??'';
      const header=frame?.assetHeader||(first.includes('\n')&&first!==positive?first:'');
      const lines=header.split('\n');
      const lightPattern=/light|shadow|glow|sunset|lamp|光|灯/i;
      const light=lines.length>2?lines.slice(2).join('\n'):lines[1]&&lightPattern.test(lines[1])?lines[1]:'';
      const lighting=light||direction?.lightPath||context?.lighting||direction?.continuity?.keyLight||
        positive.split(/(?<=[.!?])\s+|\n/).find(line=>lightPattern.test(line));
      openScene(true);
      setAnchor('');
      setAtmosphere({environment:'',lighting:'',avoid:''});
      void studio.editScene({locked:true,roomShell:lines[0]||context?.location||first,
        anchorProps:(lines[1]!==light&&lines[1])||context?.props?.join(', ')||direction?.continuity?.props?.join(', ')||'',
        lightRig:lighting||'',avoidDrift:studio.sceneLock.avoidDrift});
    }else{
      const title=row?.title??frame?.title;
      const summary=[direction?.framing,direction?.focus,direction?.action,frame?.shotBody||positive||title].filter(Boolean).join(' · ').slice(0,1200);
      void studio.editScene({lastHandoff:{title,summary,recordId:image?.recordId??row?.id,
        seed:image?.seed??row?.stages?.at(-1)?.seed??row?.base?.seed}});
    }
  }
  function distill(){
    void work('planning',async signal=>{
      const act=save?await save():source;
      if(!act||signal.aborted)return;
      const {sourceDigest,revision}=act;
      const result=await distillActAtmosphere(source.sessionId,source.messageId,{sourceDigest,revision},signal,source.partition);
      if(signal.aborted)return;
      const {environment='',lighting='',avoid='',roomShell=environment,anchorProps='',lightRig=lighting,avoidDrift=avoid}=result;
      setAtmosphere({environment,lighting,avoid});
      openScene(true);
      await studio.editScene({roomShell,anchorProps,lightRig,avoidDrift});
    });
  }
  function prepare(step:'direct'|'outline'|'expand'='direct') {
    if(invalid||locked||missingContext||!style||!library?.enabled||needsChoice||(mode==='beats'?!total:!shots)||!discard())return;
    void work(step==='outline'?'outline':'planning',async signal=>{
      if(single?.beforePlan)await single.beforePlan();
      const act=save?await save():source;
      if(!act||signal.aborted||act.messageId!==undefined&&act.messageId!==source.messageId)return;
      const {sourceDigest,revision}=act;
      const {locked:fixed,cameraCurve,moodCurve,memoIds,sharedSeed}=await studio.flush();
      if(signal.aborted)return;
      const sequence=step==='outline'&&mode==='beats'&&distribution==='perGroup'&&selection?.groups.length===1;
      if(sequence)distribute('sequence');
      const payload:ArtPlanRequest={...(style?.supportsCaption?mossSettings:{}),castIds,shotScale,sourceDigest,revision,styleId,aspectPreset,instruction:instruction.trim(),
        cameraCurve,moodCurve,memoIds,sharedSeed,outline:step==='expand'?outline:undefined,
        ...(anchorRecordId?{anchorRecordId}:{}),
        ...(!fixed&&Object.values(atmosphere).some(t=>t.trim())?{atmosphere:Object.fromEntries(Object.entries(atmosphere).filter(([,v])=>v.trim()))}:{}),
        ...(precision==='quick'?{precision}:{}),
        ...(mode==='beats'&&contextPolicy!=='same-scene'?{contextPolicy,...(contextPolicy==='explicit'?{explicitContext:explicitContext.trim()}:{})}:{}),
        ...(mode==='beats'?{mode,beatIds:selection!.beatIds,distribution:sequence?'sequence':distribution,directionId,
          ...((sequence||distribution==='sequence')&&sequenceCount?{sequenceCount}:{}),...(offset?{offset}:{})}:
          mode==='board'?{mode,offset,...(single?{single:{clip:single.clip,role:single.role}}:{})}:{mode})};
      if(step==='outline'){
        const data=await planOutline(source.sessionId,source.messageId,payload,signal,source.partition);
        if(!signal.aborted)setOutline(data.shots,payload.mode==='beats'?payload.distribution:undefined);
        return;
      }
      const data=await request<ArtPlan>(source.url+'/art/plan'+artPartitionQuery(source.partition),signal,payload);
      if(signal.aborted)return;
      const range=ordered?selectionLabel(ordered,resolveSelection(ordered,data.frames.flatMap(f=>f.beatIds))):'';
      consumed.current.clear();
      show(new Map());preview({...data,expires:localDeadline(data)??data.expires,sourceDigest,revision,range,offset,selectionKey:mode==='beats'?selectionKey:undefined});
    });
  }
  function syncModules(){
    if(locked||!plan)return;
    void work('syncing',async signal=>{
      const frames=plan.frames.filter(f=>!results.get(f.id)).map(f=>({
        ...mossOptions(f),id:f.id,positive:f.positive,negative:f.negative,anima:f.anima,moss:f.moss,boxes:f.boxes,moduleTags:f.moduleTags,moduleLines:f.moduleLines,
        direction:{sceneOutfit:f.direction?.sceneOutfit,castIds:f.direction?.castIds,shotScale:f.direction?.shotScale,
          pose:f.direction?.pose,focus:f.direction?.focus,framing:f.direction?.framing,context:f.direction?.context}
      }));
      const response=await request<{frames:ArtFrame[]}>(sessionArtUrl(source.sessionId)+'/modules/apply'+artPartitionQuery(source.partition),signal,{frames});
      if(signal.aborted)return;
      const updated=new Map(response.frames.map(f=>[f.id,f]));
      preview({...plan,direct:true,frames:plan.frames.map(frame=>{
        const next=updated.get(frame.id);
        if(!next)return frame;
        const channels=[(next.moss!==frame.moss||JSON.stringify(next.boxes)!==JSON.stringify(frame.boxes))&&'MOSS',
          next.positive!==frame.positive&&(frame.mossRoute==='A'?'Krea2（备用）':'Krea2'),next.anima!==frame.anima&&'Anima'].filter(Boolean);
        return {...frame,...next,...splitPositive(frame,next.positive),direction:frame.direction,
          moduleStatus:channels.length?'角色特征已同步 · '+channels.join(' / '):'角色特征已核对，无变化',
          edits:{positive:next.positive,negative:next.negative,anima:next.anima,moss:next.moss}};
      })});
    });
  }
  function editDrafts(transform:(frame:Frame)=>Frame){
    preview(prev=>prev&&({...prev,frames:prev.frames.map(f=>results.get(f.id)?f:transform(f))}));
  }
  function syncH3Draft(keys:string[],nextKey:string,shot:number,prompt:string,updateArt:boolean){
    if(single||!plan)return;
    const visual=updateArt?h3ShotVisual(prompt,shot):'';
    preview(prev=>{
      if(!prev||prev.planId!==plan.planId||prev.sourceDigest!==source.sourceDigest||prev.revision!==source.revision)return prev;
      const frames=prev.frames.map(f=>{
        if(!f.clipKey||!keys.includes(f.clipKey)||!['board','best'].includes(f.origin)||results.get(f.id)||consumed.current.has(f.id))return f;
        const linked={...f,clipKey:nextKey};
        // The old server ticket retired with the original clip. Rebind all of
        // its draft frames, but change prose only for the chosen sub-shot.
        if(!visual||f.shotIndex!==shot||f.beatEdited)return linked;
        const {assetHeader,shotBody}=splitPositive(f,f.positive);
        const prior=f.h3Visual??'';
        const at=prior?shotBody.lastIndexOf(prior):-1;
        let body=visual;
        if(at>=0)body=shotBody.slice(0,at)+visual+shotBody.slice(at+prior.length);
        else if(f.edits?.positive!==undefined&&shotBody)body=shotBody.endsWith(visual)?shotBody:shotBody+'\n\n'+visual;
        const next={...compose(linked,assetHeader,body),h3Visual:visual};
        if(!f.moss)return next;
        const line=mossLines(visual),old=mossLines(prior);
        const index=old?f.moss.lastIndexOf(old):-1;
        const notice='H3 画面已更新，请核对 MOSS 构图描述。';
        const replaced=index>=0?f.moss.slice(0,index)+line+f.moss.slice(index+old.length):
          f.moss.endsWith(line)?f.moss:f.moss+'\n'+line;
        if(!line||replaced.length>promptLimits.moss||validateMoss(replaced).some(i=>i.severity==='error'))
          return {...next,warnings:[...new Set([...f.warnings??[],notice])]};
        return {...next,moss:replaced,edits:{...next.edits,moss:replaced},
          ...(index<0?{warnings:[...new Set([...f.warnings??[],notice])]}:{})};
      });
      return frames.some((f,i)=>f!==prev.frames[i])?{...prev,direct:true,frames}:prev;
    });
  }
  function editParts(id:string,header:string,body:string){
    editDrafts(f=>f.id===id?compose(f,header,body):f);
  }
  function syncHeader(header:string){
    editDrafts(f=>{
      const next=compose(f,header,f.shotBody??splitPositive(f,f.positive).shotBody);
      if(style?.pipeline!=='moss'||!f.moss)return next;
      const clean=mossLines(header);
      if(!clean)return next;
      const body=f.mossHeader&&f.moss===f.mossHeader?'':f.mossHeader&&f.moss.startsWith(f.mossHeader+'\n')?
        f.moss.slice(f.mossHeader.length+1).trimStart():f.moss;
      const moss=body===clean||body.startsWith(clean+'\n')?body:[clean,body].filter(Boolean).join('\n');
      if(moss.length>promptLimits.moss||validateMoss(moss).some(i=>i.severity==='error'))return next;
      return {...next,moss,mossHeader:clean,edits:{...next.edits,moss}};
    });
  }
  function syncMoss(value:MossOptions){
    const {mossSteps=style?.mossSteps??20,mossPreset='random'}=value;
    editDrafts(f=>({...f,...applyMossRoute({}, {mossRoute:value.mossRoute??'A',...mossOptions(value)},style),mossSteps,mossPreset,edits:{...f.edits}}));
  }
  function syncDenoise(denoise:number){
    editDrafts(f=>({...f,denoise}));
  }
  function reuseConfirmed(rowsToLoad?:ArtRecord[]){
    if(locked||invalid||single)return;
    const chosen=rowsToLoad?.length?rowsToLoad:exactConfirmedHits;
    if(!chosen.length)return;
    const restored=library?.styles.find(s=>s.id===chosen[0]?.styleId)??style;
    if(!restored)return;
    const needsAnima=restored.pipeline==='moss'||(restored.pipeline==='pair'&&restored.stages?.includes('anima'));
    const compatible=chosen.filter(row=>{
      const p=row.prompts;
      const original=library?.styles.find(s=>s.id===row.styleId);
      return p?.positive&&(!original||original.pipeline===restored.pipeline)&&
        (restored.pipeline==='moss')===!!p.layout?.moss&&!!needsAnima===!!p.anima?.trim();
    });
    const first=compatible[0];
    if(!first){warn('所选记录没有与当前画风兼容的提示词。');return;}
    pick(restored.id);
    if(restored.supportsCaption)setMossSettings({...mossOptions(first),...applyMossRoute({},first,restored)});
    const lockHeader=[studio.sceneLock.roomShell,studio.sceneLock.anchorProps,studio.sceneLock.lightRig].filter(Boolean).join('\n');
    const id=(prefix:string)=>typeof crypto!=='undefined'&&crypto.randomUUID?crypto.randomUUID():prefix+'-'+Date.now()+'-'+Math.random().toString(16).slice(2);
    const frames:Frame[]=compatible.map((row,i)=>{
      const p=row.prompts!;
      const split=splitPositive({assetHeader:lockHeader&&p.positive.startsWith(lockHeader)?lockHeader:undefined} as ArtFrame,p.positive);
      const beatIds=row.beatIds?.length?row.beatIds:(selection?.beatIds??[]);
      const origin=row.origin==='best'||row.origin==='board'||row.origin==='beats'?row.origin:'beats';
      return {
        id:id('frame-'+i),
        title:row.title||'确认分镜 '+(i+1),
        origin,
        beatIds,
        atMs:row.atMs??(ordered?.find(b=>beatIds.includes(b.id))?.startMs??0),
        ...(origin!=='beats'?{clipKey:row.clipKey,shotIndex:row.shotIndex}:{}),sequence:row.sequence,
        ...(restored.supportsCaption?{...mossOptions(row),...applyMossRoute({},row,restored)}:{}),direction:row.direction,
        positive:p.positive,negative:p.negative,anima:needsAnima?p.anima:undefined,denoise:restored.denoise?p.denoise:undefined,
        ...(p.layout?{moss:p.layout.moss,boxes:restored?.supportsCaption?[]:p.layout.boxes??[]}:{}),
        ...(split.assetHeader?{assetHeader:split.assetHeader}:{}),
        shotBody:split.shotBody,
        seed:row.stages?.at(-1)?.seed??row.base?.seed??studio.sceneLock.sharedSeed,
        edits:{moss:p.layout?.moss,positive:p.positive,negative:p.negative,...(p.anima!==undefined?{anima:p.anima}:{})},
      };
    });
    const replacement=id('confirmed');
    setReuseBackup(plan?{replacement,plan,styleId,settings:mossSettings,results,consumed:new Set(consumed.current)}:undefined);
    warn(chosen.length===compatible.length?'':'已跳过 '+(chosen.length-compatible.length)+' 条与画风分路不兼容的记录。');
    const range=ordered?selectionLabel(ordered,resolveSelection(ordered,frames.flatMap(f=>f.beatIds))):'';
    consumed.current.clear();
    show(new Map());
    preview({
      direct:true,planId:replacement,sourceDigest:source.sourceDigest,revision:source.revision,
      aspectPreset:first.aspectPreset??aspectPreset,
      canvas:first.canvas??restored?.canvas,
      frames,expires:Date.now()+2*3600_000,serverTime:Date.now(),
      range,offset:0,selectionKey:mode==='beats'?selectionKey:undefined,
    });
  }
  function rebindDraft(frameId:string,nextBeatIds:string[]){
    const resolved=ordered?resolveSelection(ordered,nextBeatIds):undefined;
    const beatIds=resolved?.beatIds.length?resolved.beatIds:nextBeatIds;
    if(!beatIds.length)return;
    editDrafts(f=>f.id!==frameId?f:{
      ...f,beatIds,atMs:resolved?.beats[0]?.startMs??f.atMs,
      sequence:undefined,beatEdited:true,
    });
  }
  function propagateDrafts(reference:{frameId?:string;recordId?:string;title?:string;positive:string;negative?:string;anima?:string;moss?:string;boxes?:ArtFrame['boxes']},extraInstruction?:string){
    if(locked||invalid||!plan)return;
    const targets=plan.frames.filter(f=>!results.get(f.id)&&f.id!==reference.frameId);
    if(!targets.length)return;
    void work('revising',async signal=>{
      for(const target of targets){
        if(signal.aborted)return;
        focus(target.id);
        const useDirect=!!stale||!!plan.direct||consumed.current.has(target.id);
        try{
          const result=await request<RevisionPreview>(source.url+'/art/revise'+artPartitionQuery(source.partition),signal,{
            ...(useDirect?{direct:true,title:target.title,canvas:plan.canvas}:{planId:plan.planId,frameId:target.id,previousProposalId:target.proposalId}),
            positive:target.positive,negative:target.negative,anima:target.anima,
            mossRoute:target.mossRoute,moss:target.moss,boxes:target.boxes,
            ...(extraInstruction?.trim()?{instruction:extraInstruction.trim()}:{}),
            ...(reference.recordId?{referenceRecordId:reference.recordId}:
              {referencePrompts:{title:reference.title,positive:reference.positive,negative:reference.negative,anima:reference.anima,moss:reference.moss,boxes:reference.boxes}}),
          });
          if(signal.aborted)return;
          if(!result.direct)renew(result);
          const {positive,negative,anima,layout}=result.prompts;
          preview(prev=>prev&&({...prev,frames:prev.frames.map(item=>item.id!==target.id?item:{
            ...item,...splitPositive(item,positive),
            ...(result.direct?{}:{proposalId:result.proposalId}),
            direction:result.direction,positive,negative,anima,edits:{positive,negative,anima,moss:layout?.moss},warnings:result.warnings,
            ...(layout?{moss:layout.moss,boxes:layout.boxes}:{}),
          })}));
        }catch(error){
          if(signal.aborted)return;
          const notice='本镜顺改未完成，已保留原稿。'+artError(error);
          preview(prev=>prev&&({...prev,frames:prev.frames.map(f=>f.id===target.id?
            {...f,warnings:[...new Set([...f.warnings??[],notice])]}:f)}));
        }
      }
    });
  }
  function render(frames:Frame[]) {
    if(locked || invalid || !plan)return;
    void work('rendering',async signal=>{
      const act=save?await save():source;
      if(!act||signal.aborted||act.messageId!==undefined&&act.messageId!==source.messageId)return;
      const {sharedSeed}=await studio.flush(!single);
      let deadline=plan.expires;
      for(const frame of frames) {
        if(signal.aborted || results.get(frame.id))continue;
        focus(frame.id);show(prev=>new Map(prev).set(frame.id,null));
        const target={...mossOptions(frame),planId:plan.planId,frameId:frame.id,seed:sharedSeed??frame.seed};
        const boxes=style?.pipeline==='moss'?(style.supportsCaption?[]:frame.boxes??[]):undefined;
        const moss=style?.pipeline==='moss'?frame.moss:undefined;
        const {positive,negative,anima,beatIds,title,direction,sequence,clipKey,shotIndex,frameRole,atMs,origin,denoise}=frame;
        const payload=consumed.current.has(frame.id)||stale||!!frame.beatEdited||Date.now()>=deadline
          ? {...target,direct:true,sourceDigest:act.sourceDigest,revision:act.revision,styleId,canvas:plan.canvas,aspectPreset:plan.aspectPreset??aspectPreset,
              assetHeader:frame.assetHeader,shotBody:frame.shotBody,directorNote:frame.directorNote,
              positive,negative,anima,moss,boxes,beatIds,title,direction:direction&&{
                castIds:direction.castIds,shotScale:direction.shotScale,camera:direction.camera,focus:direction.focus,framing:direction.framing,context:{visibility:direction.context?.visibility}
              },sequence,clipKey,shotIndex,frameRole,atMs,origin,denoise}
          : {...target,...frame.edits,moss,boxes,proposalId:frame.proposalId,denoise};
        let result:ImageResult;
        try{
          result=await request<ImageResult>(source.url+'/art/render'+artPartitionQuery(source.partition),signal,payload);
        }catch(e){
          // An expired response may also mean this ticket was consumed. Never retry blindly.
          if(!signal.aborted&&lostArtPlan(e))expired();
          throw e;
        }
        if(signal.aborted)return;
        if(!('direct' in payload)){
          deadline=localDeadline(result)??deadline;
          renew(result);
        }
        if(!isArtImage(result.dataUrl))throw new ArtError('返回的图片格式无法预览。');
        if(result.mossPreset)editDrafts(f=>f.id===frame.id?{...f,...mossOptions(result)}:f);
        consumed.current.add(frame.id);
        show(prev=>new Map(prev).set(frame.id,result));
        announce();
      }
    });
  }
  function renderShots(group:ShotGroup,targets:ShotGroup['shots'],anotherVersion=false){
    if(locked||invalid||save||!targets.length)return;
    void work('rendering',async signal=>{
      // Group tickets are deduplicated by content and seed. Only an explicit
      // new version may change an otherwise identical render request.
      const seed=anotherVersion?Math.floor(Math.random()*0x100000000):studio.sceneLock.sharedSeed;
      for(const shot of targets){
        if(signal.aborted)return;
        focus(shot.shotId);
        const payload={sourceDigest:source.sourceDigest,revision:source.revision,groupId:group.groupId,
          ...(library?.styles.find(s=>s.id===shotStyle(group,shot,styleId))?.supportsCaption?mossSettings:{}),shotId:shot.shotId,styleId:shotStyle(group,shot,styleId),seed};
        await request<ImageResult>(source.url+'/art/render'+artPartitionQuery(source.partition),signal,payload);
        if(!signal.aborted)announce();
      }
    });
  }
  function bind(row:ArtRecord,beatIds:string[],preferred?:boolean,done?:()=>void,adoptSequence=false,reassign=false){
    if(locked||save||!beatIds.length)return;
    void work('binding',async signal=>{
      if(workspace?.projection&&editor&&!adoptSequence&&!reassign){
        const targets=pictureTargets(row,editor.ordered,workspace.projection.shots)
          .map(({shot,spans})=>({groupId:shot.groupId,shotId:shot.shotId,spans}));
        if(!targets.length)throw new ArtError('请在「调整覆盖」中选择目标子镜。');
        if(await workspace.adopt({action:'art',recordId:row.id,preferred,targets}))done?.();
        return;
      }
      const payload:ArtBindingUpdate={sourceDigest:source.sourceDigest,revision:source.revision,
        recordId:row.id,beatIds,expectedVersion:row.bindingVersion??0,preferred,
        ...(adoptSequence?{adoptSequence}:{}),
        ...(reassign?{reassign:true}:{}),
        ...(preferred?{expectedAdoptionVersion:row.adoptionVersion??0}:{})};
      try{
        if(workspace)await flushVideoEdits(source);
        const result=await request<{bindingVersion:number}&ShotChangeResult>(source.url+'/art/bindings'+artPartitionQuery(source.partition),signal,payload,'PUT');
        if(!signal.aborted){
          if(workspace&&result.projection)workspace.apply(result);
          else announce(adoptSequence?undefined:result.bindingVersion);
          done?.();
        }
      }catch(e){if(!signal.aborted)announce();throw e;}
    });
  }
  return {source,aspectPreset,changeAspect,single,shots,invalid,editor,images,older,library,styleId,pick,style,mode,change,sequenceCount,setSequenceCount,distribution,distribute,offset,page,total,
    anchors,setBrowseAnchors,anchorRecordId,setAnchor,anchorMode,restoreAnchor,exactConfirmedHits,reuseConfirmed,canUndoReuse,undoReuse,rebindDraft,propagateDrafts,atmosphere,setAtmosphere,distill,
    ...studio,sceneOpen,openScene,resetScene,applyPicture,outline,setOutline,editParts,syncHeader,syncDenoise,syncMoss,mossSettings,setMossSettings,syncH3Draft,
    characters,castIds,setCast,shotScale,setShotScale,
    instruction,write,plan,preview,renew,expired,syncModules,results,isConsumed:(id:string)=>consumed.current.has(id),phase,current,error,locked,remaining,cancel,refresh,prepare,render,clear,stale,selectionChanged,dirty,
    contextPolicy,setContext,explicitContext,setExplicit,precision,setPrecision,missingContext,
    directions,directionId,chooseDirection,needsChoice,saveNeeded:!!save,bind,workspace,renderShots};
}
export type ActArt=ReturnType<typeof useActArt>;

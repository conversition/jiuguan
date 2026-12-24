import {createContext,useContext,useEffect,useRef,useState} from 'react';
import type {ShotProjection,ShotProjectionResult,ShotChangeResult} from '../../../packages/core/public/shot-projection.ts';
import type {ShotGroup,TimeRange} from '../../../packages/core/public/shot-groups.ts';
import {announceArt,shotClient,type ShotSnapshot,type ShotUpdate} from './artClient.ts';
import type {ArtSource} from './useActArt.ts';
import {flushVideoEdits} from './videoClient.ts';

export type ShotLocation={groupId?:string;shotId?:string;cutId?:string;recordId?:string;atMs?:number;role?:'first'|'last'|'still'};
type Panel='h3'|'art'|'video';
type Notice={text:string;retry?:boolean;action?:string;run?:()=>void};
type Body=Record<string,unknown>;
type View={groups:ShotGroup[];mapRevision:number;projection:ShotProjectionResult};
const contains=(ranges:TimeRange[],ms?:number)=>ms!==undefined&&ranges.some(r=>r.startMs<=ms&&ms<r.endMs);
const number=(i:number)=>String(i+1).padStart(2,'0');
export function shotLabel(groups:ShotGroup[],shotId:string){
  const group=groups.find(g=>g.shots.some(s=>s.shotId===shotId));
  return group?'G'+number(group.order)+' / S'+number(group.shots.findIndex(s=>s.shotId===shotId)):'未分组';
}
export function locateShot(shots:ShotProjection[],target:ShotLocation):ShotLocation{
  const {groupId,shotId,recordId,cutId,atMs}=target;
  const candidates=shots.filter(s=>(!groupId||s.groupId===groupId)&&(!shotId||s.shotId===shotId)&&
    (!cutId||s.cuts.some(c=>c.cutId===cutId)));
  const shot=candidates.find(s=>contains(s.ranges,atMs)&&(!recordId||s.art.some(a=>a.recordId===recordId)))??
    candidates.find(s=>s.art.some(a=>a.recordId===recordId))??candidates.find(s=>contains(s.ranges,atMs))??candidates[0];
  if(!shot)return target;
  const ms=contains(shot.ranges,atMs)?atMs:shot.art.find(a=>a.recordId===recordId)?.ranges[0]?.startMs??shot.ranges[0]?.startMs;
  const cut=cutId?shot.cuts.find(c=>c.cutId===cutId):shot.cuts.find(c=>contains(c.ranges,ms));
  return {...target,groupId:shot.groupId,shotId:shot.shotId,cutId:cut?.cutId,recordId:recordId??shot.preferredArtId,
    atMs:cut&&!contains(cut.ranges,ms)?cut.ranges[0]?.startMs:ms};
}
export function changeSummary(r:ShotChangeResult){
  return ['已同步 '+r.changedShotIds.length+' 镜',r.updatedAutomaticFrames.length&&'自动更新 '+r.updatedAutomaticFrames.length+' 帧',
    r.preservedManualFrames.length&&'保留手选槽位 '+r.preservedManualFrames.length+' 个',
    r.stalePromptShots.length&&r.stalePromptShots.length+' 镜提示词待核对',
    r.staleImageShots.length&&r.staleImageShots.length+' 镜待绘制'].filter(Boolean).join(' · ');
}
export function projectedView({map,groups,shots,coverage}:ShotSnapshot):View{
  return {groups,mapRevision:map.mapRevision,projection:{shots,coverage}};
}
export function applyChange(view:View|undefined,result:ShotChangeResult):View{
  return {groups:view?.groups??[],mapRevision:result.mapRevision,projection:result.projection};
}

export function useShotWorkspace({source,enabled,clock,beatId,refreshKey,navigate,reload}:{
  source:ArtSource;enabled:boolean;clock:number;beatId:string;refreshKey:string;
  navigate:(position:ShotLocation,panel?:Panel)=>void;reload:()=>void;
}){
  const [view,setView]=useState<View>();
  const [selection,select]=useState<ShotLocation>();
  const [notice,notify]=useState<Notice>();
  const [epoch,advance]=useState(0);
  const [busy,wait]=useState(false);
  const current=useRef<AbortController>();
  const write=useRef<AbortController>();
  const latest=useRef<View>();
  const scope=JSON.stringify([source.url,source.partition,source.sourceDigest,source.revision]);
  const live=useRef('');
  const {groups=[],projection,mapRevision=0}=enabled&&live.current===scope?view??{}:{};
  const shots=projection?.shots??[];
  const aligned=(s:ShotProjection)=>contains(s.ranges,clock);
  const activeShot=shots.find(s=>aligned(s)&&s.shotId===selection?.shotId)??
    shots.find(s=>aligned(s)&&s.spans.some(p=>p.beatId===beatId))??shots.find(aligned)??
    shots.find(s=>s.spans.some(p=>p.beatId===beatId));
  const activeGroup=groups.find(g=>g.groupId===activeShot?.groupId);
  const activeCut=activeShot?.cuts.find(c=>c.cutId===selection?.cutId&&contains(c.ranges,clock))??
    activeShot?.cuts.find(c=>contains(c.ranges,clock));
  function go(target:ShotLocation,panel?:Panel){
    const position=locateShot(latest.current?.projection.shots??[],target);
    select(position);navigate(position,panel);
  }
  function install(next:View){
    latest.current=next;
    setView(next);
  }
  function failure(err:unknown){
    notify({text:err instanceof Error?err.message:'镜头同步失败，请重试。',retry:true});
  }
  async function refresh(){
    if(!enabled||scope!==live.current)return;
    current.current?.abort();
    const c=current.current=new AbortController();
    try{
      const result=await shotClient(source,c.signal).read();
      if(c.signal.aborted)return;
      if(result.revision!==source.revision||result.sourceDigest!==source.sourceDigest)throw Error('本幕已更新，请重新载入。');
      install(projectedView(result));
      notify(n=>n?.retry?undefined:n);
    }catch(err){if(!c.signal.aborted)failure(err);}
  }
  useEffect(()=>{
    live.current=scope;
    setView(undefined);latest.current=undefined;select(undefined);notify(undefined);wait(false);
    return ()=>{live.current='';current.current?.abort();write.current?.abort();write.current=undefined;};
  },[scope]);
  useEffect(()=>{
    if(enabled)void refresh();
    return ()=>current.current?.abort();
  },[enabled,scope,refreshKey]);
  function changed(){
    advance(n=>n+1);
    reload();
  }
  async function mutate<T>(work:(client:ReturnType<typeof shotClient>)=>Promise<T>,done:(value:T)=>void){
    if(!enabled||scope!==live.current||write.current)return;
    const c=write.current=new AbortController();
    wait(true);
    try{
      await flushVideoEdits(source);
      if(c.signal.aborted)return;
      const result=await work(shotClient(source,c.signal));
      if(c.signal.aborted)return;
      current.current?.abort();
      done(result);
      return result;
    }catch(err){if(!c.signal.aborted)failure(err);}
    finally{if(write.current===c){write.current=undefined;wait(false);}}
  }
  function apply(result:ShotUpdate,body?:Body){
    const old=latest.current;
    if(live.current!==scope)return;
    current.current?.abort();
    install(applyChange(old,result));
    const note:Notice={text:changeSummary(result)};
    if(body?.updateArt&&result.updatedArtShots?.length)note.text+=' · 已更新 '+result.updatedArtShots.length+' 镜未绘制草稿';
    const slots=result.preservedManualFrames.flatMap(key=>{
      const at=key.lastIndexOf(':'),role=key.slice(at+1),cutId=key.slice(0,at);
      return at>0&&(role==='first'||role==='last')&&result.changedCutIds.includes(cutId)?[{cutId,role}]:[];
    });
    if(slots.length&&body?.action!=='followFrames'){
      note.action='同时替换固定帧';
      note.run=()=>void sync({action:'followFrames',slots});
    }else if(body?.action==='artRefs'&&body.shotId){
      const shot=old?.projection.shots.find(s=>s.shotId===body.shotId);
      if(shot){
        note.action='撤销';
        note.run=()=>void sync({action:'artRefs',shotId:shot.shotId,artRefs:shot.artRefs??{mode:'follow-preferred'}});
      }
    }else if((body?.action==='prompt'||body?.action==='h3'||body?.action==='handoff')&&result.changedCutIds.length===1&&!body.updateArt){
      const id=result.changedCutIds[0];
      const prior=old?.projection.shots.flatMap(s=>s.cuts).find(c=>c.cutId===id)?.source;
      if(prior&&result.projection.shots.some(s=>s.cuts.some(c=>c.cutId===id))){
        note.action='撤销';
        note.run=()=>void adopt({action:'h3',cutId:id,...prior});
      }
    }
    notify(note);changed();
    announceArt(source.sessionId,source.partition,source.messageId);
    if(!old||body?.updateArt)void refresh();
  }
  function adopt(body:Body){return mutate(client=>client.adopt(body),r=>apply(r,body));}
  function sync(body:Body){return mutate(client=>client.sync(body),r=>apply(r,body));}
  function create(body:Body){
    return mutate(client=>client.create(body),result=>{
      install(projectedView(result));
      const group=result.groups.at(-1)!;
      notify({text:'已建立 '+group.title+' · '+group.shots.length+' 镜'});
      changed();go({groupId:group.groupId});
    });
  }
  function patch(groupId:string,body:Body){
    return mutate(client=>client.patch(groupId,body),result=>{
      install(projectedView(result));changed();
      notify({text:'已更新组结构与镜头覆盖'});
    });
  }
  function compile(body:Body){
    return mutate(client=>client.compile(body),result=>{
      const old=latest.current;
      if(old)install({...old,groups:old.groups.map(g=>g.groupId===result.group.groupId?result.group:g)});
      notify({text:(body.polish?'润色':'本地编译')+'完成 · '+result.compiled.length+' 镜草稿 · 保留 '+result.skipped.length+' 镜成图'+
        (result.failures.length?' · '+result.failures[0]!.reason:'')});
      void refresh();
    });
  }
  return {groups,projection,mapRevision,activeGroup,activeShot,activeGroupId:activeGroup?.groupId,
    activeShotId:activeShot?.shotId,activeCutId:activeCut?.cutId,atMs:clock,
    recordId:selection?.shotId===activeShot?.shotId?selection?.recordId??activeShot?.preferredArtId:activeShot?.preferredArtId,
    frameTarget:selection?.role?selection:undefined,
    epoch,busy,go,apply,create,patch,compile,adopt,sync,refresh,notice,dismiss:()=>notify(undefined),
    label:(id:string)=>shotLabel(groups,id)};
}
export type ShotWorkspace=ReturnType<typeof useShotWorkspace>;
export const ShotContext=createContext<ShotWorkspace|undefined>(undefined);
export function useShots(){
  const value=useContext(ShotContext);
  if(!value)throw Error('缺少本幕镜头工作区');
  return value;
}

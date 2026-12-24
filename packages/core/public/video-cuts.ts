import type {Asset,FrameBinding,FrameState,Take,VideoDraft,VideoRef,MediaScope} from './video.ts';
import type {ShotProjectionResult} from './shot-projection.ts';
import {artMatcher,covers,inArtScope} from './art-coverage.ts';
import type {ScreenplayAct,ScreenplayH3Clip} from './screenplay.ts';
export type Cut={key:string;cutId?:string;clip:ScreenplayH3Clip;refs:VideoRef[];takes:Take[];selected?:Take;label:string;
  manualIds?:ReadonlySet<string>;legacyEditor?:boolean;
  candidates?:Asset[];firstIds?:string[];lastIds?:string[];artIds?:ReadonlySet<string>};
/** Never replace, demote or reorder an existing slot. */
export function addMissingRefs(current:VideoRef[],matches:VideoRef[],limit:number){
  const result=current.slice();
  for(const ref of matches){
    if(result.length>=limit)break;
    if(result.some(r=>r.id===ref.id||ref.role!=='reference'&&ref.role===r.role))continue;
    result.push(ref);
  }
  return result;
}
/** A manually chosen opening can free the best automatic picture for the
 * closing frame (and vice versa). Never promote an occupied reference. */
export function missingFrameRefs(cut:Cut,current:VideoRef[],pair:boolean){
  const used=new Set(current.map(r=>r.id));
  const matches:VideoRef[]=[];
  for(const role of ['first','last'] as const){
    if(role==='last'&&!pair||current.some(r=>r.role===role))continue;
    const ids=role==='first'?cut.firstIds:cut.lastIds;
    const id=ids?.find(id=>!used.has(id))??cut.refs.find(r=>r.role===role&&!used.has(r.id))?.id;
    if(id){matches.push({id,role});used.add(id);}
  }
  return matches;
}
/** Old saved manual drafts intentionally froze the whole refs list. Keep
 * that choice, while a new frameState can lock either slot independently. */
export function frameStateFor(d:VideoDraft,cut:Cut):FrameState{
  const cutId=cut.cutId??cut.key;
  if(d.frameState)return {...d.frameState,cutId:cut.cutId??d.frameState.cutId};
  const manual=d.engine!=='h3'||(d.manualRefs??d.refs.some(ref=>
    !cut.refs.some(r=>r.role===ref.role&&r.id===ref.id)));
  const slot=(role:'first'|'last'):FrameBinding=>{
    const id=d.refs.find(r=>r.role===role)?.id;
    if(id&&(manual||cut.manualIds?.has(id)&&!cut.artIds?.has(id)))return {mode:'pinned',assetId:id};
    return {mode:manual?'empty':'auto'};
  };
  return {cutId,first:slot('first'),last:slot('last'),references:d.refs.filter(r=>r.role==='reference')};
}

/** Legacy editor patches refs while echoing the previous frame state. Translate
 * only slots that actually changed, including an explicit removal. */
export function editFrameRefs(previous:FrameState,refs:VideoRef[]):FrameState{
  function slot(role:'first'|'last'):FrameBinding{
    const assetId=refs.find(r=>r.role===role)?.id;
    if(assetId===previous[role].assetId)return previous[role];
    return assetId?{mode:'pinned',assetId}:{mode:'empty'};
  }
  return {...previous,first:slot('first'),last:slot('last'),references:refs.filter(r=>r.role==='reference')};
}

export function resolveVideoRefs(d:VideoDraft,cut:Cut):VideoDraft{
  if(d.engine!=='h3'&&!d.frameState)return d;
  // The original video editor patches refs on a copy of the last response.
  // Preview those pending edits before its debounced save reaches the server.
  const state=cut.legacyEditor&&d.manualRefs&&d.frameState?editFrameRefs(d.frameState,d.refs):frameStateFor(d,cut);
  const pair=d.engine!=='h3'||d.preset==='pair'||d.preset==='rebound';
  const slots=['first','last'] as const;
  const refs:VideoRef[]=[];
  // Reserve explicit choices first. A pinned tail wins even when it happens to
  // be the top opening suggestion in this revision.
  const used=new Set(slots.flatMap(role=>state[role].mode==='pinned'&&state[role].assetId?[state[role].assetId!]:[]));
  state.references=state.references.filter(r=>!used.has(r.id)&&(
    d.manualRefs||!cut.artIds?.has(r.id)||cut.candidates?.some(a=>a.id===r.id)));
  for(const r of state.references)used.add(r.id);
  for(const role of slots){
    const binding=state[role];
    if(binding.mode==='auto'){
      const ids=role==='first'?cut.firstIds:cut.lastIds;
      const assetId=role==='last'&&!pair?undefined:ids?.find(id=>!used.has(id))??
        cut.refs.find(r=>r.role===role&&!used.has(r.id))?.id;
      state[role]=assetId?{mode:'auto',assetId}:{mode:'auto'};
    }
    const id=state[role].assetId;
    if(id&&(pair||role==='first')&&binding.mode!=='empty'){
      refs.push({role,id});used.add(id);
    }
  }
  return {...d,frameState:state,refs:addMissingRefs(refs,state.references,8)};
}

type CutOptions={projection?:ShotProjectionResult;scope?:Pick<MediaScope,'sessionId'|'partition'>;linkNext?:boolean};
export function prepareCuts(rows:{key:string;clip:ScreenplayH3Clip}[],act:ScreenplayAct,available:Asset[],takes:Take[],
  cast:{name:string;id:string}[],options:CutOptions={}):Cut[]{
  const scoped=act as ScreenplayAct&Partial<MediaScope>;
  const owner=options.scope??(scoped.sessionId&&scoped.partition?{sessionId:scoped.sessionId,partition:scoped.partition}:undefined);
  const assets=available.filter(a=>!a.artId&&(!a.sessionId||inArtScope(a,owner)));
  const frames=available.filter(a=>a.artId&&inArtScope(a,owner));
  const manualIds=new Set([...assets,...frames.filter(a=>a.frameRole)].map(a=>a.id));
  const artIds=new Set(frames.filter(a=>!a.frameRole).map(a=>a.id));
  const projection=options.projection;
  const match=projection?undefined:artMatcher(frames,act,owner);
  const byArt=new Map(frames.map(a=>[a.artId,a]));
  const byId=new Map([...assets,...frames].map(a=>[a.id,a]));
  const matches=rows.map(({key,clip})=>{
    if(match)return match(key,clip);
    const start=clip.startMs,end=start+clip.durationMs;
    const relevant=projection!.shots.filter(s=>s.spans.some(p=>clip.beatIds.includes(p.beatId))&&
      (!clip.cutId||s.cuts.some(c=>c.cutId===clip.cutId)));
    const items=relevant.flatMap(s=>s.art).flatMap(item=>{
      const asset=(item.assetId&&byId.get(item.assetId))||byArt.get(item.recordId);
      // An explicitly pinned frame may still be an unadopted illustration.
      if(!asset||!asset.mime.startsWith('image/')||!asset.size||item.use==='art'&&(asset.bindingVersion??0)<0||
        !item.ranges.some(r=>r.startMs<end&&r.endMs>start))return [];
      artIds.add(asset.id);
      return [{item,asset}];
    });
    function ranked(role?:'first'|'last'){
      const at=role==='last'?end-1:start;
      const eligible=items.filter(({item})=>role?item.ranges.some(r=>covers(r,at))&&
        (item.use===role||item.use==='art'):true);
      // Stable sort retains the projection order for ties.
      eligible.sort((a,b)=>Number(b.item.use===role)-Number(a.item.use===role)||
        Number(b.item.preferred)-Number(a.item.preferred));
      return [...new Set(eligible.map(m=>m.asset))];
    }
    return {opening:ranked('first'),ending:ranked('last'),candidates:ranked()};
  });
  return rows.map(({clip,key},i)=>{
    const refs:VideoRef[]=[];
    const {candidates,opening,ending}=matches[i]!;
    function add(a?:Asset,role:VideoRef['role']='reference'){
      if(a&&refs.length<8&&!refs.some(r=>r.id===a.id))refs.push({id:a.id,role});
    }
    const first=opening[0],next=rows[i+1];
    add(first,'first');
    // Scene continuity is an explicit choice. Never borrow across a gap or overlap.
    if(options.linkNext&&next&&clip.startMs+clip.durationMs===next.clip.startMs){
      const linked=matches[i+1]!.opening[0];
      if(linked&&!ending.some(a=>a.id===linked.id))ending.push(linked);
    }
    add(ending.find(a=>a.id!==first?.id),'last');
    const beats=act.content.beats.filter(b=>clip.beatIds.includes(b.id));
    const names=new Set(beats.map(b=>b.speaker.trim()).filter(Boolean));
    const text=beats.map(b=>b.text).join(' ')+clip.prompt;
    for(const c of cast)if(text.includes(c.name))names.add(c.name);
    for(const name of names){
      const id=cast.find(c=>c.name===name)?.id;
      const matches=(k:string)=>k===name||k===id;
      add((id?assets.find(a=>a.defaults?.includes('id:'+id))??assets.find(a=>a.defaults?.includes(id)):undefined)
        ??assets.find(a=>a.defaults?.includes('name:'+name))??assets.find(a=>a.defaults?.includes(name))??assets.find(a=>a.category==='character'&&(matches(a.characterKey??'')||a.name.includes(name))));
      add(assets.find(a=>a.category==='outfit'&&(matches(a.characterKey??'')||a.name.includes(name))));
    }
    add(assets.find(a=>a.category==='scene'&&[a.scene,a.name.replace(/\.[^.]+$/,'')].some(name=>name&&(act.content.heading+' '+text).includes(name))));
    const versions=takes.filter(t=>t.clip===key||t.clip===clip.cutId),selected=versions.find(t=>t.selected),latest=versions.at(-1);
    const label=latest&&['running','queued'].includes(latest.status)?'生成中':selected||versions.some(t=>t.output)?'已出片':
      latest?.status==='failed'?'失败':first?'关键帧就绪':'仅脚本';
    return {clip,key,cutId:clip.cutId,refs,takes:versions,selected,label,candidates,artIds,manualIds,
      legacyEditor:!!options.scope&&!projection,
      firstIds:opening.map(a=>a.id),lastIds:ending.map(a=>a.id)};
  });
}

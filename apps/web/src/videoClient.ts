import {editFrameRefs,frameStateFor,resolveVideoRefs,type Cut} from '../../../packages/core/public/video-cuts.ts';
import type {MediaScope,VideoDraft} from '../../../packages/core/public/video.ts';
import type {ShotProjectionResult} from '../../../packages/core/public/shot-projection.ts';
import {covers} from '../../../packages/core/public/art-coverage.ts';
export {prepareCuts,type Cut} from '../../../packages/core/public/video-cuts.ts';
export function videoAt(cuts:Cut[],ms:number,focused?:string){
  const pinned=focused&&cuts.find(c=>c.key===focused&&c.selected?.output&&covers(c.clip,ms));
  return pinned||cuts.find(c=>c.selected?.output&&covers(c.clip,ms));
}

// Drain the current act's debounce queue before a script/art write can move
// the source key or replace a slot. Never wait on unrelated sessions.
type Scope=Pick<MediaScope,'sessionId'|'messageId'>&{partition?:string};
const flushers=new Map<string,()=>Promise<void>>();
const scopeKey=({sessionId,messageId,partition}:Scope)=>JSON.stringify([sessionId,partition,messageId]);
export function registerVideoFlush(scope:Scope,flush:()=>Promise<void>){
  const key=scopeKey(scope);
  flushers.set(key,flush);
  return ()=>{if(flushers.get(key)===flush)flushers.delete(key);};
}
export async function flushVideoEdits(scope:Scope){
  await flushers.get(scopeKey(scope))?.();
}

export function activeVideoEntries<T>(cuts:readonly Pick<Cut,'key'>[],entries:Record<string,T>):Record<string,T>{
  const active=new Set(cuts.map(c=>c.key));
  return Object.fromEntries(Object.entries(entries).filter(([key])=>active.has(key)));
}

export function patchVideoDraft(cut:Cut,draft:VideoDraft,patch:Partial<VideoDraft>){
  const next={...draft,...patch};
  if(patch.prompt!==undefined){
    next.manualPrompt=patch.prompt!==cut.clip.prompt;
    next.promptChanged=false;
  }
  if(patch.refs&&!patch.frameState){
    const state=frameStateFor(draft,cut);
    const edited=editFrameRefs(state,patch.refs);
    // A single-frame preset hides the closing slot. Do not interpret that
    // absence as a request to clear a pinned tail or disable auto-follow.
    if(next.engine==='h3'&&!patch.refs.some(r=>r.role==='last')&&(
      !['pair','rebound'].includes(next.preset)||!['pair','rebound'].includes(draft.preset)))edited.last=state.last;
    if(next.engine!=='h3'&&!next.strict)edited.first=edited.last={mode:'empty'};
    next.frameState=edited;
    next.manualRefs=patch.manualRefs??(draft.manualRefs||JSON.stringify(edited.references)!==JSON.stringify(state.references));
  }
  return resolveVideoRefs(next,{...cut,legacyEditor:false});
}

export function videoShot(cut:Cut,projection?:ShotProjectionResult,activeShotId?:string){
  const shots=projection?.shots.filter(s=>s.cuts.some(c=>c.source&&
    (cut.cutId?c.cutId===cut.cutId:c.source.materialId+':'+c.source.clipIndex===cut.key)));
  return shots?.find(s=>s.shotId===activeShotId)??shots?.[0];
}

export function videoTarget(cut:Cut,shotId?:string){
  return {shotId,...(cut.cutId?{cutId:cut.cutId}:{clipKey:cut.key})};
}

export function videoPromptSync(cut:Cut,prompt:string,updateArt:boolean,shotId?:string){
  return {...videoTarget(cut,shotId),action:'prompt',prompt,updateArt};
}

export function videoFrameSync(cut:Cut,role:'first'|'last'|'still',assetId:string,preferred:boolean,shotId?:string){
  return {...videoTarget(cut,shotId),action:role==='still'?'still':'frame',role,assetId,preferred};
}

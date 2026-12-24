import type {ScreenplayH3Clip, ScriptBeat} from '../../../packages/core/public/screenplay.ts';

export type ProductionTarget = {messageId:number;round:number};
export type ProductionLayout = 'simple'|'professional';
// This is a display preference. No act, message, session or material goes in storage.
export function readLayout(key?:string):ProductionLayout|undefined {
  if(!key)return;
  try {
    const mode=localStorage.getItem(key);
    if(mode==='simple'||mode==='professional')return mode;
  } catch { /* Storage may be blocked in a private window. */ }
}
export function rememberLayout(mode:ProductionLayout,key?:string) {
  if(!key)return;
  try { localStorage.setItem(key,mode); } catch { /* Keep the in-memory choice. */ }
}

export type GapTarget = {atMs:number;clipKey?:string;beatId?:string};
type Shot = {key:string;clip:ScreenplayH3Clip};
const covers=(item:{startMs:number;durationMs:number},ms:number)=>item.startMs<=ms&&ms<item.startMs+item.durationMs;

// Only bind to identities from the checked plan. An empty interval can be a
// deliberate pause, and an older server may only have supplied a timestamp.
export function resolveExportPosition(position:GapTarget,beats:ScriptBeat[],shots:Shot[],duration:number){
  const {atMs,clipKey,beatId}=position;
  if(!Number.isSafeInteger(atMs)||atMs<0||atMs>=duration)return;
  const shot=clipKey?shots.find(s=>s.key===clipKey&&covers(s.clip,atMs)):undefined;
  if(clipKey&&!shot)return;
  const beat=beatId?beats.find(b=>b.id===beatId&&covers(b,atMs)):
    shot&&beats.find(b=>shot.clip.beatIds.includes(b.id)&&covers(b,atMs));
  if(beatId&&(!beat||shot&&!shot.clip.beatIds.includes(beat.id)))return;
  const tab=shot?'video':beat?'script':'text';
  return {tab,atMs,shot,beat} as const;
}

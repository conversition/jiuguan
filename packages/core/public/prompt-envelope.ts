import type {ArtCanvasDimensions,ArtPrecision,CharacterVisualModule} from './art.ts';

export interface StylePolicy {
  mode:'clean'|'original'|'custom';
  preservedTerms?:string[];
  excludedTerms?:string[];
}

export interface Presence {
  entityId:string;
  role:'primary'|'secondary'|'background'|'offscreen';
  focus:'sharp'|'soft'|'defocused';
  detail:'full'|'recognizable'|'silhouette'|'none';
  position?:string;
  action?:string;
  gaze?:string;
  /** Explicit normalized screen rectangle and near-white SVG depth. */
  bbox?:[number,number,number,number];
  depth?:number;
}

export interface GroupEnvelope {
  styleId?:string;
  styleTrigger?:string;
  style_trigger?:string;
  stylePolicy?:StylePolicy;
  precision?:ArtPrecision;
  canvas?:ArtCanvasDimensions;
  set?:{
    roomShell?:string; windowDirection?:string; doorDirection?:string;
    anchorProps?:string; lightRig?:string; avoidDrift?:string; lampTemperatureK?:number; contrastStops?:number;
    props?:Record<string,{name?:string;position?:string;material?:string}>;
    [field:string]:unknown;
  };
  cast?:CharacterVisualModule[];
  camera?:{axis?:string;movement?:string;lensMm?:number;focusDistanceM?:number|number[]};
  [field:string]:unknown;
}

export function presenceCharacter(cast:GroupEnvelope['cast'],id:string){
  return cast?.find(c=>c.id===id)??cast?.find(c=>c.name===id)??
    cast?.find(c=>c.aliases?.includes(id)||!!c.danbooruTag&&c.danbooruTag===id);
}

export interface ShotDelta {
  /** Sparse local overrides, shared by the still compiler and H3 direction. */
  envelope?:GroupEnvelope;
  videoPrompt?:string;
  primary?:string;
  presence?:Presence[];
  action?:string;
  framing?:string;
  focalLengthMm?:number;
  focusDistanceM?:number;
  exposureDelta?:number;
  /** Fragment IDs, channel names or per-entity appearance overrides. */
  manualOverrides?:Record<string,unknown>;
  [field:string]:unknown;
}

export function effectiveEnvelope(shared:GroupEnvelope,delta?:ShotDelta) {
  return delta?.envelope?mergePromptFields(shared,delta.envelope):shared;
}

export interface PromptFragment {
  id:string;
  source:'style'|'group'|'shot'|'manual';
  dependsOn:string[];
  text:string;
  manual:boolean;
}

/** Dot paths below group and shot correspond to the persisted envelope and delta. */
export function changedPromptFields(before:unknown,after:unknown,path=''):string[] {
  if(Object.is(before,after))return [];
  if(before&&after&&typeof before==='object'&&typeof after==='object'&&Array.isArray(before)===Array.isArray(after)){
    const keys=new Set([...Object.keys(before),...Object.keys(after)]);
    return [...keys].flatMap(k=>changedPromptFields((before as Record<string,unknown>)[k],
      (after as Record<string,unknown>)[k],path?path+'.'+k:k));
  }
  return [path];
}

export interface FragmentRecipe extends Pick<PromptFragment,'id'|'source'|'dependsOn'> {
  write:()=>string;
}

export function dependsOnChange(dependencies:readonly string[],changes:readonly string[]){
  return dependencies.some(d=>changes.some(k=>!k||d===k||d.startsWith(k+'.')||k.startsWith(d+'.')));
}

/** Lazy writers keep unrelated polished sentences verbatim. Freehand inserts
 * remain beside their preceding fragment even when a generated clause vanishes. */
export function recompileFragments(prior:readonly PromptFragment[],recipes:readonly FragmentRecipe[],changes:readonly string[]){
  const existing=new Map(prior.map(f=>[f.id,f]));
  const generated=new Set(recipes.map(r=>r.id));
  const inserts=new Map<string,PromptFragment[]>();
  let anchor='';
  for(const f of prior){
    if(generated.has(f.id))anchor=f.id;
    else if(f.manual){
      if(!inserts.has(anchor))inserts.set(anchor,[]);
      inserts.get(anchor)!.push(f);
    }
  }
  const result=[...inserts.get('')??[]];
  for(const {id,source,dependsOn,write} of recipes){
    const old=existing.get(id);
    const reuse=old&&(old.manual||(
      old.dependsOn.join('\n')===dependsOn.join('\n')&&!dependsOnChange(dependsOn,changes)));
    result.push(reuse?old:{id,source,dependsOn,text:write(),manual:false},...inserts.get(id)??[]);
  }
  return result;
}

/** PATCH merges structured fields recursively. Ordered lists are replacements. */
export function mergePromptFields<T extends Record<string,unknown>>(prior:T,patch:Partial<T>):T {
  const result={...prior,...patch};
  for(const k of Object.keys(patch)){
    const a=prior[k],b=patch[k];
    if(a&&b&&typeof a==='object'&&typeof b==='object'&&!Array.isArray(a)&&!Array.isArray(b))
      Object.assign(result,{[k]:mergePromptFields(a as Record<string,unknown>,b as Record<string,unknown>)});
  }
  return result;
}

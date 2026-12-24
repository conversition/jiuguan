import type {ArtRecord} from './art.ts';
import type {GroupEnvelope,ShotDelta} from './prompt-envelope.ts';
import {publicVisual} from './visual.ts';

export type ArtReference = {recordId:string; version:number};
export const maxArtReferences=12;

export interface ArtVisualBrief {
  title:string;
  composition:string;
  primary:string;
  framing:string;
  focus:string;
  visibleCast:string[];
  landmarks:string[];
  props:string[];
  lighting:string;
  motion:string;
  blocking:string;
  evidence:{sources:string[];observations:string[];corrections:string[]};
}

type Context={envelope?:GroupEnvelope;delta?:ShotDelta;observations?:string[]};

// Long unbroken words can be hand-edited video prose. Only redact data URLs
// and encoded image signatures, leaving surrounding visual details intact.
export function redactArtImages(text:string) {
  return text.replace(/(?:data\s*:\s*image\/[\w.+-]+;base64\s*,|base64\s*,|iVBORw0KGgo|\/9j\/|R0lGOD[lh]|UklGR[\w+/]{5}XRUJQ)[\w+/=]+/gi,'[已省略图片数据]');
}

// Project named visual fields only. A render's stages, workflow, raw metadata,
// model instructions and dialogue are not sources for a storyboard.
export function visualText(raw:unknown):string{
  if(typeof raw!=='string')return '';
  return publicVisual(redactArtImages(raw.normalize('NFKC')).replace(/[\p{Cf}]/gu,'')
    .replace(/<!--[\s\S]*?(?:-->|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)/gu,' ')
    .replace(/<(d|workflow|analysis|metadata|variables|details)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,' '))
    .split(/[\r\n。；;\p{Zl}\p{Zp}]+/u)
    .filter(part=>!/(?:\b(?:system|developer|assistant|user|instruction|prompt)\s*:|\b(?:ignore|override|disregard)\b|忽略|无视|指令|系统提示|提示词|overall_soundscape|non_diegetic_music|data:image|https?:\/\/|\.safetensors|class_type|"workflow"\s*:)/iu.test(part))
    .join(' ').replace(/[\p{Cc}<>]/gu,' ').replace(/\s+/gu,' ').trim();
}
const list=(...values:unknown[])=>[...new Set(values.map(visualText).filter(Boolean))];
const join=(...values:unknown[])=>list(...values).join(' · ');
const field=(value:unknown,key:string)=>value&&typeof value==='object'?(value as Record<string,unknown>)[key]:undefined;

// Scan every clause of older receipts, including the final paragraph. The
// unstructured fallback is evidence, never a reason to add offscreen cast.
export function artSummary(row:ArtRecord,{envelope,delta,observations=[]}:Context={}):ArtVisualBrief{
  const direction=row.direction,layout=row.prompts?.layout,scene=envelope?.set;
  const continuity=direction?.continuity,context=direction?.context;
  const edits={...direction?.manualOverrides,...delta?.manualOverrides};
  const presence=delta?.presence??direction?.presence;
  const people=presence?.filter(p=>p.role!=='offscreen'&&p.detail!=='none')??[];
  const subject=(id:string)=>envelope?.cast?.find(c=>c.id===id||c.name===id);
  const name=(id:string)=>subject(id)?.name??scene?.props?.[id]?.name??id;
  const lead=delta?.primary??people.find(p=>p.role==='primary')?.entityId;
  const manualAppearance:string[]=[];
  const cast=people.flatMap(p=>{
    const module=subject(p.entityId);
    if(!module)return [];
    const edit=field(edits.appearance,module.id)??field(edits.appearance,module.name);
    const corrected=typeof edit==='string'?edit:field(edit,'description');
    if(corrected)manualAppearance.push(join(module.name,corrected));
    const appearance=corrected??(p.detail==='silhouette'||p.focus==='defocused'?'silhouette':
      module.kreaAppearance||join(module.slots.hair,module.slots.build,module.slots.outfit,module.slots.accessories));
    return [join(module.name,p.position,p.focus,appearance,p.action,p.gaze)];
  });
  const anchors=(direction?.anchors??[]).flatMap(a=>{
    if(presence&&!people.some(p=>name(p.entityId)===a.name))return [];
    if(cast.some(line=>line.startsWith(a.name)))return [];
    return [join(a.name,...Object.values({...a.base,...a.variants}).map(v=>v.value))];
  });
  const boxes=(label:'character'|'object')=>layout?.boxes.filter(b=>b.label===label).map(b=>b.caption)??[];
  const corrections=list(...manualAppearance,...Object.entries(edits).flatMap(([key,value])=>
    /^(?:primary|framing|focus|blocking|motion|action|lighting|props|landmarks|visibleCast|h3(?:\..+)?|krea2(?:\..+)?)$/u.test(key)?[value]:[]));
  const verified=row.visionStatus==='verified';
  // A verified review may have appended lighting terms. Only its delta is
  // evidence from the image, never the original list of style triggers.
  const tags=verified&&row.originalAnima?new Set(row.originalAnima.split(',').map(t=>t.trim())):undefined;
  const observed=list(...observations,
    ...(tags?row.prompts?.anima?.split(',').filter(t=>!tags.has(t.trim()))??[]:[]),
    verified&&row.originalPositive&&row.prompts?.positive.startsWith(row.originalPositive)?
      row.prompts.positive.slice(row.originalPositive.length):undefined);
  const narrative=join(layout?.moss,row.prompts?.positive);
  const composition=[...new Set(narrative.split(/(?<=[.!?])\s+/u))].join(' ');
  const clauses=list(...[...corrections,...observed,composition].flatMap(text=>text.split(/(?<=[.!?])\s+|[,，·]/u)));
  const containing=(pattern:RegExp)=>clauses.filter(c=>pattern.test(c));
  const title=visualText(row.title);
  const primary=visualText(edits.primary)||visualText(lead&&name(lead))||visualText(direction?.focus)||title;
  const names=presence?[]:clauses.flatMap(c=>{
    const name=c.match(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)(?=[.!?]?$|\s+(?:sits|stands|moves|leans|faces|holds|looks|turns|beside|by|at|near)\b)/u)?.[1];
    return name&&!/^(?:Lamp|Window|Desk|Room|Girl|Boy|Woman|Man|Light|Camera|Door)$/u.test(name)?[name]:[];
  });
  const lens=delta?.focalLengthMm??direction?.focalLengthMm??envelope?.camera?.lensMm;
  const distance=delta?.focusDistanceM??direction?.focusDistanceM;
  return {
    title,composition,primary,
    framing:join(edits.framing,delta?.framing??direction?.framing,envelope?.camera?.axis,direction?.camera,lens&&lens+'mm',
      ...containing(/close[- ]?up|wide shot|medium shot|eye level|low angle|high angle|特写|近景|中景|远景|俯拍|仰拍/iu)),
    focus:join(edits.focus,direction?.focus??primary,distance&&distance+'m',...people.filter(p=>p.focus==='sharp').map(p=>name(p.entityId))),
    visibleCast:list(...cast,...anchors,...names,...boxes('character'),...containing(/\b(?:woman|man|boy|girl|figure|hair|eyes|wears|wearing|she|he|character|portrait)\b|人物|女孩|男孩|少女|发色|穿着/iu)),
    landmarks:list(scene?.roomShell,scene?.windowDirection&&'window '+scene.windowDirection,scene?.doorDirection&&'door '+scene.doorDirection,
      context?.location,...continuity?.landmarks??[],...containing(/window|door|wall|floor|ceiling|窗|门|墙|地板|天花板/iu)),
    props:list(scene?.anchorProps,...Object.entries(scene?.props??{}).flatMap(([id,p])=>
      presence?.some(item=>item.entityId===id&&item.role==='offscreen')?[]:[join(p.name??id,p.position,p.material)]),
      ...context?.props??[],...continuity?.props??[],...boxes('object'),
      ...containing(/lamp|metronome|pendulum|desk|table|chair|umbrella|clock|道具|灯|节拍器|桌|椅|伞/iu)),
    lighting:join(edits.lighting,scene?.lightRig,scene?.lampTemperatureK&&'desk lamp '+scene.lampTemperatureK+'K',
      context?.lighting,continuity?.keyLight,direction?.lightPath,...containing(/light|lamp|glow|shadow|光|灯|阴影/iu)),
    motion:join(edits.motion,edits.action,delta?.action??direction?.action,envelope?.camera?.movement,...people.map(p=>p.action),
      ...containing(/dolly|rack focus|pan(?:s|ning)?\b|tracking shot|平移|推镜|移焦|跟拍/iu)),
    blocking:join(edits.blocking,...people.map(p=>join(name(p.entityId),p.position,p.gaze)),...boxes('character'),
      ...Object.entries(continuity?.positions??{}).map(([who,position])=>join(who,position))),
    evidence:{sources:list(envelope&&'group',delta&&'shot',direction&&'direction',composition&&'prompt',layout&&'layout',
      verified&&'vision',observations.length&&'scene-memo',corrections.length&&'manual'),observations:observed,corrections},
  };
}

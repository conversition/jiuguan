import {sceneClothing} from './art-direction.ts';
import {describe} from './art-anchors.ts';
import {z} from 'zod';
import type {ArtCharacterSessionState as State, CharacterVisualModule as Character, ArtRegexRule, ArtFrame, VisualAnchor, FrameDirection, Presence} from '../../packages/core/public/art.ts';
import {presenceSchema} from './art-envelope.ts';
import {visualSpoiler} from '../../packages/core/public/visual.ts';
import {validateAnima, validateMoss, lockWarnings, promptLimits,layerSuggestions} from './art-prompt-validation.ts';
import {joinPromptTags} from '../../packages/core/public/art-prompts.ts';

const id=z.string().regex(/^[\w-]{1,128}$/);
const field=(n:number)=>z.string().max(n).trim().max(n).refine(s=>!visualSpoiler.test(s)&&
  !/[<>\0]|[a-z]:[\\/]|\\\\[^()]+\\|(?:^|\s)\/(?:[^/\s]+\/)+|\.\.[\\/]/i.test(s));

// Permit a single quantified atom. Bound its repetitions so a failing suffix
// cannot scan the rest of the prompt at every possible starting position.
function compile(pattern:string,flags='g'){
  if(!pattern||/[\r\n\u2028\u2029]/.test(pattern)||pattern.length>96||!/^[gimu]*$/.test(flags))throw Error('正则格式无效');
  const tokens=pattern.match(/\\.|[^\n]/g)??[];
  let quantified=false,range=false;
  const source=tokens.map(t=>{
    if(t.startsWith('\\')&&!/^\\[dDsSwWtnr\\.^$|?*+()[\]{}\/-]$/.test(t))
      throw Error('不支持反向引用、零宽断言或复杂转义');
    if(t==='['){
      if(range)throw Error('不支持嵌套字符类');
      range=true;
    }
    if(t===']'){
      if(!range)throw Error('字符类不匹配');
      range=false;
    }
    if(!range&&'(){}|'.includes(t))throw Error('不支持分组、分支和花括号量词');
    if(!range&&'+*?'.includes(t)){
      if(quantified)throw Error('每条规则最多使用一个量词');
      quantified=true;
      return t==='?'?t:t==='+'?'{1,64}':'{0,64}';
    }
    return t;
  }).join('');
  if(range||new Set(flags).size!==flags.length)throw Error('正则格式无效');
  const re=new RegExp(source,flags);
  if(re.test(''))throw Error('正则不能匹配空串');
  re.lastIndex=0;
  return re;
}
const rule=z.strictObject({id,label:field(80).optional(),pattern:field(96),replacement:field(256),flags:z.string().max(4).optional(),enabled:z.boolean()})
  .refine(r=>{try{compile(r.pattern,r.flags);return true;}catch{return false;}});
const rules=z.array(rule).max(16);
const slot=field(256).optional();
const character=z.strictObject({
  id,name:field(80).pipe(z.string().min(1)),aliases:z.array(field(80).pipe(z.string().min(1))).max(24),
  role:z.enum(['main','supporting','npc']),confirmed:z.boolean(),enabled:z.boolean(),
  slot:z.enum(['auto','left','center','right','foreground','background']),
  lockOutfit:z.boolean().optional(),danbooruTag:field(180),featureTags:z.array(field(128)).max(64),kreaAppearance:field(1200),
  slots:z.strictObject({identity:slot,hair:slot,eyes:slot,build:slot,outfit:slot,accessories:slot}),regexRules:rules.optional(),
});
const sceneText=z.string().refine(s=>!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|[a-z]:[\\/]|\\\\[^\\]+\\|\.\.[\\/]/i.test(s));
export const sceneLockSchema=z.object({
  locked:z.boolean(),roomShell:sceneText,anchorProps:sceneText,lightRig:sceneText,avoidDrift:sceneText,
  lensMm:z.number().positive().optional(),focusDistanceM:z.union([z.number().positive(),z.array(z.number().positive())]).optional(),
  cameraCurve:z.enum(['auto','dolly-in','rack-focus','pan','pull-out','hold']).optional(),
  moodCurve:z.enum(['auto','cold-suspense','cold-to-warm','chiaroscuro']).optional(),
  memoIds:z.array(z.string()).optional(),sharedSeed:z.number().int().min(0).max(0xffffffff).optional(),
  lastHandoff:z.object({recordId:z.string().optional(),title:sceneText.optional(),summary:sceneText,seed:z.number().int().min(0).max(0xffffffff).optional()}).optional(),
});
const stateSchema=z.strictObject({sceneLock:sceneLockSchema.optional(),compositionMode:z.enum(['auto','solo','pair','group']),modules:z.array(character).max(64),regexRules:rules})
  .refine(s=>{
    const owners=s.modules.flatMap(c=>[c.name,...c.aliases].map(n=>n.normalize('NFKC').toLowerCase()));
    return new Set(s.modules.map(c=>c.id)).size===s.modules.length&&new Set(owners).size===owners.length;
  });
export function parseModules(value:unknown):State{
  const state=stateSchema.parse(value);
  const {sceneLock,...modules}=state;
  if(Buffer.byteLength(JSON.stringify(modules))>256*1024)throw Error('角色模块过大');
  return sceneLock?state:modules;
}
// Bound cumulative work across rules, channels and frames, including long failing suffixes.
type Budget={remaining:number};
export function replaceSafely(text:string,rules:ArtRegexRule[],budget:Budget={remaining:32_000_000}){
  if(text.length>16384||rules.length>144)throw Error('替换内容过长');
  for(const r of rules){
    if(!r.enabled)continue;
    const re=compile(r.pattern,r.flags);
    const repetitions=re.source.includes(',64}')?64:1;
    if((budget.remaining-=text.length*re.source.length*repetitions)<0)throw Error('正则替换工作量超限');
    let length=text.length,matched=false;
    // Protect native section delimiters, LoRA selectors and paragraph boundaries.
    text=text.split(/(<[^<>]*>|\r?\n)/g).map((part,i)=>i%2||matched&&!re.global?part:part.replace(re,m=>{
      matched=true;
      length+=r.replacement.length-m.length;
      if(length>16384)throw Error('替换内容过长');
      return r.replacement;
    })).join('');
  }
  return text;
}
const unique=(values:string[])=>[...new Set(values.filter(Boolean))];
const tag=(s:string)=>s.trim().replace(/[_\s]+/g,' ').replace(/\\?([()])/g,'\\$1');
export function cleanModuleTags(s:string){
  return unique(s.split(/[,，]/).map(t=>/^<(?:lora|lyco):/i.test(t.trim())||/^\(.*:[\d.]+\)$/.test(t.trim())?t.trim():tag(t))).join(', ');
}
function withAppearance(c:Character){
  const generated=describe(c.slots);
  return {...c,kreaAppearance:c.kreaAppearance||generated.kreaAppearance,
    featureTags:c.featureTags.length?c.featureTags:generated.featureTags};
}
const enabled=(state:State)=>state.modules.filter(c=>c.enabled&&c.confirmed).map(withAppearance);
const keys={identity:'identity_gender',hair:'hair_style',eyes:'eye_traits',build:'body_build',outfit:'base_outfit',accessories:'signature_props'};
const names=(c:Character)=>[c.name,...c.aliases];
const clothing=/(?:^|[\s_-])(?:shirt|blouse|uniform|skirt|dress|jacket|coat|boots?|shoes|pantyhose|stockings|socks|hoodie|sweater|pants|jeans|shorts|cardigan|blazer|kimono|sailor_fuku|serafuku)\b/i;
function forScene(c:Character,sceneOutfit:boolean){
  if(!sceneOutfit||c.lockOutfit)return c;
  const {outfit,...slots}=c.slots;
  const keep=(s:string)=>!clothing.test(s)&&(!outfit||s.trim()!==outfit);
  return {...c,slots,featureTags:c.featureTags.filter(keep),kreaAppearance:c.kreaAppearance.split(/[,，]/).filter(keep).join(', ')};
}
export function mergeAnchors(original:VisualAnchor[],state:State,sceneOutfit:boolean|string=false):VisualAnchor[]{
  const result=[...original];
  for(const item of enabled(state)){
    const c=forScene(item,typeof sceneOutfit==='string'?sceneClothing.test(sceneOutfit):sceneOutfit);
    const matches=result.filter(a=>[a.name,...a.aliases??[]].some(n=>names(c).includes(n)));
    if(matches.length>1||matches[0]?.source==='module')throw Error('角色别名冲突');
    const index=matches.length?result.indexOf(matches[0]!):-1;
    const prior=result[index],source='module';
    const base={...prior?.base};
    if(c!==item){
      delete base.base_outfit;
      delete base.appearance;
      delete base.features;
    }
    for(const [key,value] of Object.entries({...c.slots,appearance:c.kreaAppearance,features:c.featureTags.join(', ')})){
      if(value)base[keys[key as keyof typeof keys]??key]={value,source,locked:true};
    }
    const characterTag=c.danbooruTag||prior?.characterTag;
    const anchor={name:c.name,aliases:unique([...c.aliases,...(prior?[prior.name,...prior.aliases??[]]:[])]).filter(n=>n!==c.name),
      base,variants:prior?.variants??{},provisional:false,source,...(characterTag?{characterTag}:{})};
    if(index<0)result.push(anchor);else result[index]=anchor;
  }
  return result;
}
export function orderedCast(state:State,ids:string[]){
  const byId=new Map(state.modules.filter(c=>c.enabled).map(c=>[c.id,c]));
  return unique(ids).flatMap(id=>{
    const c=byId.get(id);
    // An explicit choice is local to this batch and never changes saved confirmations.
    return c?[withAppearance({...c,confirmed:true})]:[];
  });
}
const owner=(c:Character,p:Presence)=>p.entityId===c.id||names(c).includes(p.entityId);
const inFrame=(p:Presence)=>p.role!=='offscreen'&&p.detail!=='none';
function presenceOf(d:FrameDirection|undefined,c:Character){
  return d?.presence?.find(p=>owner(c,p)&&inFrame(p));
}
function selected(state:State,d?:FrameDirection,explicit:string[]=[]){
  if(d?.presence){
    const ids=d.presence.filter(inFrame).flatMap(p=>{
      const c=state.modules.find(item=>owner(item,p));
      return c?[c.id]:[];
    });
    return orderedCast(state,ids);
  }
  const present=new Set([...explicit,...d?.context?.revealable??[],...d?.context?.visibility?.map(v=>v.name)??[]]);
  if(d?.castIds)return orderedCast(state,d.castIds);
  const active=enabled(state);
  const matched=active.filter(c=>names(c).some(n=>present.has(n)));
  if(!matched.length){
    const named=[...present,...d?.context?.present??[]].some(name=>name&&!/^(?:匿名人物\d*|她|他|少女|少年|年轻女人|女人|男人|主角|原文主体|she|he|girl|boy)$/i.test(name));
    if(named||d?.pose==='object')return [];
    const lead=active.find(c=>c.role==='main')??(active.length===1?active[0]:undefined);
    return lead?[lead]:[];
  }
  return matched
    .sort((a,b)=>Number(b.role==='main')-Number(a.role==='main'))
    .slice(0,state.compositionMode==='solo'?1:state.compositionMode==='pair'?2:8);
}
// A prop close-up can have distant figures without being a wide shot.
function backgroundCast(d:FrameDirection|undefined,positive=''){
  if(d?.shotScale==='distant'||d?.pose==='object')return true;
  const focus=d?.focus?.split(/[（(，,]/)[0]??'';
  if(!focus||/动作与接触点|人物|面部|脸|眼|表情|\b(?:face|eyes?|portrait|expression|hands?)\b/i.test(focus))return false;
  const view=[d?.framing,d?.focus,positive].join(' ');
  if(!/远处|远端|远景|剪影|虚焦|虚化|失焦|模糊|\b(?:distant|silhouettes?|out[ -]of[ -]focus|blurred|veiled)\b/i.test(view))return false;
  const prop=/前景|道具|物件|微距|受光边缘|材质|\b(?:foreground|prop|object|macro)\b/i.test(focus)
    ||d?.context?.props?.some(p=>focus.includes(p));
  return prop||/前景|微距|人物剪影|\b(?:foreground|macro|silhouettes?|(?:distant|out[ -]of[ -]focus|blurred) (?:figures?|woman|girl|man|boy))\b/i.test(view);
}
function position(c:Character,i:number,n:number,background:boolean){
  if(background)return 'distant background'+(c.slot==='left'||c.slot==='right'?' '+c.slot:'');
  return c.slot!=='auto'?c.slot:n===1?'center':n===2?i?'right':'left':i===0?'foreground':i===1?'center':'background';
}
function screenPosition(value:string|undefined,fallback:string){
  if(!value)return fallback;
  if(!validateMoss(value,'character').some(item=>item.severity==='error'))return value;
  const depth=/后景|背景|远处|后方/.test(value)?'background':/前景|前方/.test(value)?'foreground':'';
  const side=/左/.test(value)?'left':/右/.test(value)?'right':/中央|中间/.test(value)?'center':'';
  return [depth,side].filter(Boolean).join(' ')||fallback;
}
export function composeDirection(d:FrameDirection,state:State){
  const cast=selected(state,d).map(c=>forScene(c,!!d.sceneOutfit));
  if(d.presence){
    // A long shot and a prop close-up can both contain a sharp foreground and
    // an indistinct figure. Only expose each entity's own level of detail.
    const modules=cast.map(c=>projectCharacter(c,presenceOf(d,c)!,d.manualOverrides));
    d.anchors=mergeAnchors([],{...state,modules});
    if(!cast.length){
      d.pose='object';
      d.composition='Scenery and objects only.';
    }
    return placeCast(d,state,cast);
  }
  if(d.castIds){
    const existing=d.anchors;
    d.anchors=mergeAnchors([],{...state,modules:cast}).map(a=>existing.find(b=>b.source==='module'&&b.name===a.name)??a);
    const names=cast.map(c=>c.name);
    if(d.context)Object.assign(d.context,{present:names,visible:names,revealable:names,
      visibility:names.map(name=>d.context!.visibility?.find(v=>v.name===name)??{name,identityRevealed:true,visibility:'clear',position:''})});
    if(!cast.length){
      Object.assign(d,{pose:'object',composition:'Scenery and objects only. No people.',action:'Still environment',focus:'Environment and props',support:'Object contact surfaces'});
      return d;
    }
  }
  if(d.shotScale==='distant'){
    d.foreground='Foreground props and deep environment occupy over 70% of the frame';
    d.focus='Environment, small distant silhouettes';
    if(d.pose==='closeup'||d.pose==='bust')d.pose='standing';
  }
  d.anchors=d.anchors.filter(a=>a.source!=='module'||cast.some(c=>c.name===a.name));
  if(!cast.length)return d;
  d.anchors=mergeAnchors(d.anchors,{...state,modules:cast.filter(c=>!d.anchors.some(a=>a.source==='module'&&a.name===c.name))});
  return placeCast(d,state,cast);
}
// An outline or focus pull can change screen placement after the cast was locked.
export function placeCast(d:FrameDirection,state:State,cast=selected(state,d)){
  if(!cast.length)return d;
  if(d.presence){
    d.composition=cast.map(c=>{
      const p=presenceOf(d,c)!;
      return [c.name,p.role,p.focus,p.detail,p.position,p.action,p.gaze].filter(Boolean).join(' ');
    }).join(', ');
    return d;
  }
  const n=cast.length,background=backgroundCast(d);
  const at=(c:Character,i:number)=>position(c,i,n,background);
  const rule=d.shotScale==='distant'?'Wide shot, small distant silhouettes with visible posture.':
    background?'Keep the foreground prop in focus. Show only hair, clothing and posture on distant silhouettes.':
    n===1?'One subject. Integrate visible hair, clothing and signature details into the action at the chosen focal plane.':
    n===2?'Two subjects. Separate appearance paragraphs. Bind each limb and contact to its owner. Separate MOSS boxes with In sharp contrast, NO cross-over.':
    'Group. Lead in foreground, supporting cast behind. Separate depth-ordered MOSS boxes with isolated features.';
  d.composition=rule+' '+cast.map((c,i)=>c.name+' '+at(c,i)).join(', ');
  for(const [i,c] of cast.entries()){
    const v=d.context?.visibility?.find(v=>v.name===c.name);
    if(v)v.position=at(c,i);
  }
  return d;
}
const colorTags=/^(?:light |dark |pale )?(?:black|white|brown|blond[e]?|silver|grey|gray|blue|red|pink|purple|yellow|green|orange|gold(?:en)?|aqua|violet|teal) (hair|eyes)$/i;
const traits=(c:Character)=>unique([...Object.values(c.slots),...c.featureTags].filter((s):s is string=>!!s&&/^[\x20-\x7e]+$/.test(s)).map(tag));
type Projected=Character&{manualDescription?:string};
function appearance(c:Projected,moss=false){
  if(!moss&&c.manualDescription!==undefined)return c.manualDescription;
  return unique([...c.kreaAppearance.split(/[,，]/).map(s=>s.trim()),...traits(c)]
    .filter(s=>/^[\x20-\x7e]+$/.test(s)&&(!moss||!validateMoss(s).length))).join(', ');
}
// Record only the managed tags. Subsequent sync can replace them while
// leaving the user's scenery, LoRA tokens and unrelated edits untouched.
const macro=/\b(?:eyes?|pupils?|blush|eyelashes|portrait|close[ -]?up|upper body|looking at viewer|face|facial|expression|smile|lips?|eyebrows?|earrings?|necklace|glasses|hairclip|hair ornament|hair ribbon|choker|headphones|hairband|gloves|scarf|beret|hat)\b/i;
function wideCharacter(c:Character){
  const {hair,build,outfit}=c.slots;
  const safe=(s:string)=>!macro.test(tag(s));
  const featureTags=c.featureTags.filter(t=>safe(t)&&/hair|braid|ponytail|twintails|bangs|skin|petite|tall|slender|muscular|uniform|dress|shirt|blouse|skirt|jacket|coat|hoodie|cardigan|sweater|blazer|pants|shorts|kimono/i.test(t));
  const visible=(s?:string)=>s?.split(/[,，]/).filter(safe).join(', ');
  return {...c,slots:{hair:visible(hair),build:visible(build),outfit:visible(outfit)},featureTags,
    kreaAppearance:c.kreaAppearance.split(/[,，]/).filter(s=>safe(s)&&/hair|wearing|dressed|dress|coat|uniform|clothes|clothing|hoodie|shirt|skirt|silhouette/i.test(s)).join(', ')};
}
const appearanceEdit=z.union([z.string().transform(description=>({description,tags:undefined})),
  z.object({description:z.string().optional(),tags:z.array(z.string()).optional()})]);
function projectCharacter(c:Character,p:Presence,overrides?:FrameDirection['manualOverrides']):Projected{
  const silhouette=p.focus==='defocused'||p.detail==='silhouette';
  let scoped:Character=p.role==='primary'&&p.detail==='full'&&p.focus==='sharp'?c:wideCharacter(c);
  // Compact group snapshots may supply only English slot values.
  const {hair,eyes,build,outfit,accessories}=scoped.slots;
  const extra=[hair,eyes,build,outfit,accessories].flatMap(s=>s?.split(/[,，]/)??[])
    .filter(s=>/^[a-z0-9_ -]+$/i.test(s)&&s.trim().split(/\s+/).length<=6);
  if(silhouette)extra.push('backlit silhouette','face in shadow');
  scoped={...scoped,featureTags:joinPromptTags([...scoped.featureTags,...extra]).split(', ').filter(Boolean)};
  const manual=overrides?.appearance as Record<string,unknown>|undefined;
  if(!manual)return scoped;
  const edit=appearanceEdit.safeParse(manual[p.entityId]??manual[c.id]??manual[c.name]);
  if(!edit.success)return scoped;
  return {...scoped,manualDescription:edit.data.description,kreaAppearance:edit.data.description??scoped.kreaAppearance,
    ...(edit.data.tags?{danbooruTag:'',featureTags:edit.data.tags}:{})};
}
/** The structured compiler and the existing draft sync use the same projection. */
export function appearanceForPresence(module:Character,p:Presence,overrides?:FrameDirection['manualOverrides']){
  if(!inFrame(p))return {description:'',tags:[]};
  const c=projectCharacter(withAppearance(module),p,overrides);
  return {description:appearance(c),tags:unique([c.danbooruTag,...c.featureTags])};
}
function wideText(text:string){
  return text.replace(/\b\w+_\w+\b/g,word=>macro.test(tag(word))?'':word)
    .replace(/\b(?:extreme[ -])?(?:close[ -]?up|portrait|upper[ -]body)(?: shot)?\b/gi,'wide shot')
    .replace(/\blooking at (?:the )?viewer\b/gi,'')
    .replace(/\b(?:without|with no)\s+(?:visible\s+|clear\s+)?(?:eyes?|pupils?|facial expressions?|face)(?:\s*,\s*)?/gi,'')
    .replace(/(?<![a-z-])(?:(?:blue|green|red|gold|yellow|brown|purple|bright|large|dark|violet|amber|pink|black|silver) )?(?:eyes?(?!-level)|pupils?|eyelashes|blush|facial expressions?|face|smile|earrings?|glasses|necklace|choker)(?![a-z-])/gi,'')
    .replace(/\b(and|or)\s+(?=(?:remain|stay|are|veiled|hidden|obscured)\b)/gi,'')
    .replace(/,\s*,/g,',').replace(/ {2,}/g,' ').trim();
}
type Draft=Pick<ArtFrame,'mossRoute'|'positive'|'negative'|'anima'|'moss'|'boxes'|'direction'|'moduleTags'|'moduleLines'|'warnings'>;
type Boxes=NonNullable<ArtFrame['boxes']>;
function replaceFigures(boxes:Boxes,figures:Boxes,limit=Infinity){
  // Keep room and partition anchors ahead of the figures.
  const first=boxes.findIndex(b=>b.label==='character');
  const objects=boxes.filter(b=>b.label==='object').slice(0,Math.max(0,limit-figures.length));
  objects.splice(first<0?objects.length:first,0,...figures);
  return objects;
}
export function applyCharacterModulesToPrompts<T extends Draft>(frame:T,state:State,manual=true,budget:Budget={remaining:32_000_000}):T{
  const marked=[frame.positive,frame.moss,frame.anima].join(' ');
  const direction=frame.direction;
  const explicit=!manual?[]:
    enabled(state).filter(c=>names(c).some(name=>marked.includes('{{char:'+name+'}}'))).map(c=>c.name);
  const emptyScene=/(?:^|,)\s*no[ _]humans\s*(?:,|$)/i.test(frame.anima??'');
  const layered=!!direction?.presence;
  const distant=!layered&&direction?.shotScale==='distant';
  const unbind=(s:string)=>!frame.moduleLines?s:s.split('\n').filter(line=>!frame.moduleLines!.includes(line)).join('\n');
  const positive=unbind(frame.positive);
  const original=!layered&&emptyScene&&!explicit.length&&!direction?.castIds?[]:selected(state,direction,explicit);
  const scenery=layered?!original.length:
    direction?.castIds?.length===0||(!original.length&&distant&&(emptyScene||direction?.pose==='object'));
  const background=layered?!original.some(c=>presenceOf(direction,c)?.role==='primary'):backgroundCast(direction,positive);
  const scoped=original.map(c=>forScene(c,direction?.sceneOutfit??sceneClothing.test(marked)));
  const cast=scoped.map(c=>{
    const p=presenceOf(direction,c);
    return p?projectCharacter(c,p,direction?.manualOverrides):background?wideCharacter(c):c;
  });
  const n=cast.length;
  const rules=[...state.regexRules,...cast.flatMap(c=>c.regexRules??[])].filter(r=>r.enabled);
  if(!n&&!rules.length&&!frame.moduleTags&&!distant&&!scenery&&!direction?.manualOverrides)return frame;
  const expand=(s:string,anima=false,moss=false)=>{
    let size=s.length;
    const replaced=s.replace(/\{\{char:([^{}]+)\}\}/g,(original,name:string)=>{
      const c=cast.find(c=>names(c).includes(name.trim()));
      const value=c?anima?[c.danbooruTag,...c.featureTags].join(', '):appearance(c,moss):layered?'':original;
      if((size+=value.length-original.length)>16384)throw Error('占位符展开过长');
      return value;
    });
    const next=replaceSafely(replaced,rules,budget);
    return moss&&validateMoss(next,'character').some(i=>i.severity==='error')?replaced:next;
  };
  const result={...frame,positive:expand(positive),negative:replaceSafely(frame.negative,rules,budget)};
  const people=cast.map((c,i)=>{
    const p=presenceOf(direction,c);
    return {c,p,at:screenPosition(p?.position,position(c,i,n,p?p.role==='background':background)),description:appearance(c)};
  });
  const covered=(text:string,c:Character,desc:string)=>{
    const lower=text.toLowerCase();
    const named=names(c).some(name=>lower.includes(name.toLowerCase()))||(c.danbooruTag&&lower.includes(c.danbooruTag.toLowerCase().replace(/_/g,' ')))||(c.danbooruTag&&lower.includes(c.danbooruTag.toLowerCase()));
    const tokens=desc.split(/[,，]/).map(s=>s.trim().toLowerCase()).filter(Boolean);
    return named&&tokens.length>0&&tokens.every(t=>lower.includes(t)||t.split(/\s+/).every(w=>lower.includes(w)));
  };
  const passages=n>1?result.positive.split(/\n+/):[result.positive];
  const paragraph=people.flatMap(({at,c,description},i)=>
    !description||passages.some(p=>covered(p,c,description))?[]:'Subject '+(i+1)+' ('+at+'): '+description+'.');
  function supplement(text:string,lines:string[]){
    return [text,...lines].filter(Boolean).join('\n');
  }
  if(n||frame.moduleTags){
    result.moduleLines=[...paragraph];
    result.positive=supplement(result.positive,paragraph);
  }
  if(n||frame.moduleTags)result.moduleTags=unique(cast.flatMap(c=>[c.danbooruTag,...c.featureTags]));
  if(frame.anima!==undefined&&!n&&!frame.moduleTags)result.anima=expand(frame.anima,true);
  else if(frame.anima!==undefined){
    const genders=original.map(c=>[c.slots.identity,c.kreaAppearance,...c.featureTags].join(' '));
    const male=genders.filter(s=>/男|少年|\b(?:male|man|boy|1boy)\b/i.test(s)).length;
    const female=genders.filter(s=>/女|\b(?:female|woman|girl|1girl)\b/i.test(s)).length;
    const hinted=Number(/\b(\d+)boys?\b/i.exec(frame.anima)?.[1]??0);
    const boys=Math.max(male,Math.min(n-female,hinted));
    const counts=n&&(!background||distant)?[n>boys?(n-boys)+(n-boys===1?'girl':'girls'):'',boys?boys+(boys===1?'boy':'boys'):'',n===1?'solo':'']:[];
    const previous=new Set(frame.moduleTags?.map(tag));
    if(layered)for(const c of state.modules.filter(c=>direction?.presence?.some(p=>owner(c,p)))){
      for(const t of [c.danbooruTag,...c.featureTags])previous.add(tag(t));
    }
    const retained=frame.anima.split(/[,，]/).filter(t=>!previous.has(tag(t))).join(',');
    const hasColor=(part:'hair'|'eyes')=>cast.some(c=>c.danbooruTag||
      appearance(c).split(', ').some(t=>colorTags.exec(t)?.[1]?.toLowerCase()===part));
    const colors={hair:hasColor('hair'),eyes:background||layered||hasColor('eyes')};
    const scene=layerSuggestions(expand(retained,true).split(/[,，]/),direction).filter(t=>{
      const part=colorTags.exec(tag(t))?.[1]?.toLowerCase();
      return !(part==='hair'||part==='eyes')||!colors[part];
    });
    const seen=new Set<string>();
    result.anima=[...counts,...(distant?[...cast.map(c=>c.danbooruTag),'wide_shot','distant','small_figure']:[]),...[...result.moduleTags??[],...scene]
      .filter(t=>!n||!/^(?:solo|no[ _]humans|\d+\+?[ _]?(?:girls?|boys?))$/i.test(t.trim()))]
      .map(t=>t.trim()).filter(t=>{
        const key=tag(t);
        if(!key||seen.has(key))return false;
        seen.add(key);
        return true;
      }).join(', ');
  }
  if(frame.moss!==undefined){
    let caption=frame.moss;
    // Older Caption drafts placed bound subjects on one line.
    if(frame.mossRoute)for(const line of frame.moduleLines??[]){
      if(line.includes(' subject: ')&&caption.startsWith(line+' '))caption=caption.slice(line.length+1);
    }
    result.moss=expand(unbind(caption),false,true);
    const boxes=(frame.mossRoute?[]:frame.boxes??[]).map(b=>({...b,caption:expand(b.caption,false,true)}));
    if(!frame.mossRoute&&n===1&&appearance(cast[0]!,true)){
      const line='Subject 1 ('+people[0]!.at+'): '+appearance(cast[0]!,true)+'.';
      result.moduleLines!.push(line);
      result.moss=supplement(result.moss,[line]);
    }
    result.boxes=boxes;
    for(const box of boxes){
      if(box.label!=='character')continue;
      const prior=frame.moduleLines?.find(line=>line.includes('In sharp contrast, NO ')&&box.caption.startsWith(line));
      if(prior)box.caption=box.caption.slice(prior.length).trimStart();
    }
    if(frame.mossRoute){
      const subjects=people.map(({p,c,at})=>{
        const action=p?.action&&!validateMoss(p.action,'character').some(issue=>issue.severity==='error')?p.action:undefined;
        const details=[appearance(c,true),action].filter(Boolean).join(', ');
        return details?at+' subject: '+details+'.':'';
      }).filter(Boolean);
      result.moduleLines?.push(...subjects);
      result.moss=[...subjects,result.moss].join('\n');
    }else if(n===1&&layered){
      const {p,c}=people[0]!;
      const box=boxes.find(b=>b.label==='character');
      const bbox=p?.bbox??box?.bbox;
      if(p&&p.role!=='offscreen'&&bbox){
        const caption=appearance(c,true)||box?.caption||'Figure';
        result.boxes=replaceFigures(boxes,[{label:'character',bbox,caption,role:p.role,depth:p.depth??box?.depth}]);
      }
    }else if(n===1&&result.boxes.filter(b=>b.label==='character').length>1)
      result.boxes=result.boxes.filter(b=>b.label==='object');
    if(!frame.mossRoute&&n>1){
      const order=['left','foreground','center','background','right'];
      const ordered=people.slice().sort((a,b)=>order.indexOf(a.at)-order.indexOf(b.at));
      const planned=boxes.filter(b=>b.label==='character');
      const characters=ordered.map(({at,c,p},i)=>{
        const description=appearance(c,true);
        const named=planned.findIndex(b=>names(c).some(name=>b.caption.includes(name)));
        const located=planned.findIndex(b=>b.caption.toLowerCase().includes(at));
        const [box]=planned.splice(named>=0?named:located>=0?located:0,1);
        const own=new Set(traits(c));
        const other=layered?[]:unique(cast.flatMap(o=>o===c?[]:traits(o)).filter(t=>!own.has(t)&&!validateMoss(t,'character').length)).slice(0,5);
        const prefix=at+' subject'+(description?', '+description:'')+'. In sharp contrast, NO '+(other.join(', ')||'shared clothing or merged limbs')+'.';
        result.moduleLines!.push(prefix);
        const action=p?.action&&!validateMoss(p.action,'character').some(item=>item.severity==='error')?p.action:undefined;
        const caption=[prefix,p?action:box?.caption].filter(Boolean).join(' ');
        const bbox:[number,number,number,number]=[Math.floor(1000*i/n)+5,at==='background'?150:35,Math.floor(1000*(i+1)/n)-5,at==='background'?680:965];
        return {...box,label:'character' as const,caption,bbox:p?.bbox??box?.bbox??bbox,
          ...(p&&p.role!=='offscreen'?{role:p.role,depth:p.depth??box?.depth}:{})};
      }).sort((a,b)=>{
        if(a.depth!==undefined&&b.depth!==undefined)return a.depth-b.depth;
        const depth=(caption:string)=>caption.startsWith('foreground')?0:caption.startsWith('background')?2:1;
        return depth(b.caption)-depth(a.caption);
      });
      result.boxes=replaceFigures(boxes,characters);
    }else if(frame.moduleTags){
      result.boxes=result.boxes.filter(b=>b.label==='object'||b.caption);
    }
  }
  if(scenery){
    result.boxes=result.boxes?.filter(b=>b.label==='object');
    const environment=(s:string)=>s.split(/(?<=[.!?])\s+|\n/).filter(line=>!/\b(?:girls?|boys?|woman|man|people|she|he|person|figure|subject \d+)\b/i.test(line)).join(' ');
    result.positive='Unoccupied scenery and objects. '+environment(result.positive.replace(/^(?:Wide shot, )?Unoccupied scenery and objects\. ?/,''));
    if(result.moss)result.moss=environment(result.moss)||'Empty environment';
    if(result.anima!==undefined)result.anima=['no_humans',...layerSuggestions(result.anima.split(','),direction).filter(t=>
      !/\b(?:solo|no humans|\d*\+?(?:girls?|boys?)|sitting|standing|hair|eyes|person|small figure|looking at viewer)\b/i.test(tag(t))&&
      !state.modules.some(c=>[c.danbooruTag,...(layered?c.featureTags:[])].some(v=>tag(v)===tag(t))))].join(', ');
  }
  if(distant){
    const wide=(s:string)=>'Wide shot, '+wideText(s).replace(/^wide shot[,. ]*/i,'');
    result.positive=wide(result.positive);
    if(result.anima!==undefined){
      const tags=result.anima.split(',').map(t=>t.trim()).filter(t=>t&&!macro.test(tag(t)));
      if(!n)tags.unshift(...(scenery?['no_humans','wide_shot','distant']:['wide_shot','distant','small_figure']));
      if(direction.pose==='seated'&&!scenery&&!tags.includes('sitting'))tags.push('sitting');
      result.anima=unique(tags).join(', ');
    }
    if(result.moss){
      result.moss=wide(result.moss);
      const boxes=result.boxes??[],planned=boxes.filter(b=>b.label==='character');
      const count=n||planned.length;
      const figures=Array.from({length:count},(_,i)=>{
        const box=planned[i],b=box?.bbox;
        const x=count===1?(cast[i]?.slot==='left'?80:700):Math.floor(900*i/count)+40;
        const bbox:[number,number,number,number]=b&&b[2]-b[0]<=350&&b[3]-b[1]<=450?b:[x,280,x+Math.min(210,Math.floor(880/count)),620];
        const caption=wideText(box?.caption||'')||'Small distant figure, '+(people[i]?.description||'silhouette');
        return {label:'character' as const,bbox,caption};
      });
      if(!frame.mossRoute)result.boxes=replaceFigures(boxes,figures,8);
    }
  }
  const manualOverrides=direction?.manualOverrides;
  if(typeof manualOverrides?.positive==='string')result.positive=manualOverrides.positive;
  else if(typeof manualOverrides?.krea2==='string')result.positive=manualOverrides.krea2;
  if(typeof manualOverrides?.negative==='string')result.negative=manualOverrides.negative;
  if(typeof manualOverrides?.anima==='string'&&result.anima!==undefined)result.anima=manualOverrides.anima;
  if(typeof manualOverrides?.moss==='string'&&result.moss!==undefined)result.moss=manualOverrides.moss;
  if(result.positive.length>promptLimits.krea||!result.positive.trim()||result.negative.length>promptLimits.negative||
    (result.moss?.length??0)>promptLimits.moss||(result.boxes?.length??0)>8||result.boxes?.some(b=>b.caption.length>768))
    throw Error('同步后的提示词或布局超限，请精简角色特征');
  if(manual){
    // The editor sends framing and context without the current module locks.
    const anchors=mergeAnchors([],{...state,modules:cast});
    if(Array.isArray(direction?.anchors))anchors.push(...direction.anchors.slice(0,128));
    const layout=result.moss&&result.boxes?{moss:result.moss,boxes:result.boxes}:undefined;
    const warnings=lockWarnings(anchors,{...result,layout},{anima:frame.anima});
    if(warnings.length){
      const prior=Array.isArray(frame.warnings)?frame.warnings:[];
      result.warnings=[...new Set([...prior,...warnings.map(w=>w.message)])];
    }
  }
  return result;
}

const draft=z.object({moduleLines:z.array(z.string().max(8192)).max(16).optional(),moduleTags:z.array(z.string().max(512)).max(520).optional(),positive:z.string().max(8192),negative:z.string().max(1600),anima:z.string().max(4096).optional(),
  moss:z.string().max(2048).optional(),boxes:z.array(z.object({caption:z.string().max(768),label:z.enum(['character','object'])}).passthrough()).max(8).optional(),
  direction:z.object({pose:z.string().optional(),presence:z.array(presenceSchema).optional(),context:z.object({revealable:z.array(z.string().max(128)).max(128),visibility:z.array(z.object({
    name:z.string().max(128),visibility:z.string(),identityRevealed:z.boolean()}).passthrough()).max(128).optional()}).passthrough().optional()}).passthrough().optional()}).passthrough();
export function applyDraft(body:unknown,state:State){
  const {frames}=z.strictObject({frames:z.array(draft).min(1).max(12)}).parse(body);
  const budget={remaining:64_000_000};
  return {frames:frames.map(raw=>{
    const frame=applyCharacterModulesToPrompts(raw as unknown as ArtFrame,state,true,budget);
    const issues=[...frame.anima===undefined?[]:validateAnima(frame.anima,frame.positive),
      ...frame.moss===undefined?[]:validateMoss(frame.moss),...frame.boxes?.flatMap(b=>validateMoss(b.caption,b.label))??[]];
    if(issues.some(i=>i.severity==='error'))throw Error('同步后提示词不符合画风约束');
    return frame;
  })};
}

export const visualLabels = {
  identity_gender:'性别与年龄感', hair_style:'发色与发型', eye_traits:'瞳色与眼神', body_build:'身高与体型',
  base_outfit:'常服', signature_props:'标志性饰品', current_outfit:'当前穿着', body_condition:'身体状况',
  posture_and_props:'姿态与持物', visible_expression:'神态',
} as const;
export type VisualKey=keyof typeof visualLabels;
export const visualKeys=Object.keys(visualLabels) as VisualKey[];
export const isVisual=(s:string):s is VisualKey=>Object.hasOwn(visualLabels,s);
export const fixed=(key:VisualKey)=>visualKeys.indexOf(key)<6;
export type VisualRow={characterId:string;name:string;kind:string;cells:Partial<Record<VisualKey,{value:string;source:string;locked:boolean}>>};
const aliases:Record<VisualKey,string>={
 identity_gender:'性别|年龄|年龄感|gender|age',hair_style:'发色|发型|头发|髪色|hair|hair_color|hairstyle',
 eye_traits:'眼睛|瞳色|眼色|眼神|眸色|eye_color|eyes',body_build:'身高|体型|身材|种族|体貌|外貌|height|build',
 base_outfit:'常服|默认装束|日常服装|默认服装|惯常穿着',signature_props:'饰品|配饰|随身物件|标志物|accessories',
 current_outfit:'穿着|着装|服装|衣着|服饰|衣服|换装|装束|outfit|clothing',body_condition:'身体状态|伤势|伤情|健康状况|体征|condition|injury',
 posture_and_props:'姿态|姿势|手持|持物|手持物|posture|props',visible_expression:'表情|神情|情绪|神态|expression',
};
const lookup=new Map(visualKeys.flatMap(k=>[k,visualLabels[k],...aliases[k].split('|')].map(a=>[a,k] as const)));
export function visualKey(field:string){return lookup.get(field.trim().toLowerCase());}
// Keep line labels until callers have checked the entire profile for spoilers.
// Keep other syntax (e.g. LoRA and MOSS tags) intact for prompt editors.
// Pass the same stack when one source has been split into ordered fragments.
const privateTag=/<(\/?)(secret|hidden|private|prompt|system(?:[_-](?:prompt|instructions?))?|instructions?|script|think(?:ing)?|developer|assistant|tool)\b[^>]*>/giu;
export function balancedPrivateBlocks(raw:unknown){
 if(typeof raw!=='string')return false;
 const stack:string[]=[];
 for(const match of raw.matchAll(privateTag)){
  const tag=match[2]!.toLowerCase();
  if(match[1]){
   if(stack.pop()!==tag)return false;
  }else if(!match[0].endsWith('/>'))stack.push(tag);
 }
 return stack.length===0;
}
export function stripPrivateBlocks(raw:unknown,hidden:string[]=[]){
 if(typeof raw!=='string')return '';
 let visible='',offset=0;
 for(const match of raw.matchAll(privateTag)){
  if(!hidden.length)visible+=raw.slice(offset,match.index)+'\n';
  const tag=match[2]!.toLowerCase();
  if(match[1]){if(hidden.at(-1)===tag)hidden.pop();}
  else if(!match[0].endsWith('/>'))hidden.push(tag);
  offset=match.index+match[0].length;
 }
 if(!hidden.length)visible+=raw.slice(offset);
 return visible;
}
export function stripPrivateMarkup(raw:unknown){
 return stripPrivateBlocks(raw).replace(/<[^>]*>/gu,' ');
}
export function publicVisual(raw:unknown){
 return stripPrivateMarkup(raw).split(/\r?\n/).filter(line=>!/隐藏|秘密|私密|系统指令|忽略.*指令|secret|hidden|private|system prompt|ignore previous/i.test(line)).join('\n').trim();
}
export const visualSpoiler=/非公开|不公开|未公开|仅当前提|尚未公开|未解锁|保密|真实姓名|本名|真实形态|未揭露|身份未明|unrevealed|not public|non[ _-]?public|true[_ -]?(?:form|name|identity)|真身|真名|真实身份|未揭示|剧透|暗线|伪装|幕后|揭晓|隐藏|秘密|私密|secret|hidden|private|spoiler/i;
// Reject a gated entry before its content can contribute even an alias.
export function publicVisualEntry(row:{key:string;comment:string;content:string;fields?:string|null},blocked?:(s:string)=>boolean){
 if(!row.content||!row.key||[row.key,row.comment,row.content,row.fields??''].some(s=>visualSpoiler.test(s)||blocked?.(s)))return false;
 return publicVisualFields(row.fields);
}
export function publicVisualFields(fields?:string|null){
 if(!fields)return true;
 try{
  const f=JSON.parse(fields);
  return !!f&&typeof f==='object'&&!Array.isArray(f)&&f.enabled!==false&&!f.use_regex&&
    !f.precondition&&!f.sceneTags?.length&&!f.conditional&&!(f.selective&&f.secondary_keys?.length);
 }catch{return false;}
}
export function visualValue(raw:unknown){
 const v=publicVisual(raw).trim();
 return /^(?:未知|不详|未提及|未说明|null|unknown|不明|暂无信息|无变化|不变|同上|未描述|未设定|n\/a|[-—]+)$/iu.test(v)?'':v.slice(0,200);
}
export function extractVisual(text:string){
 const result:Partial<Record<VisualKey,string>>={};
 for(const m of publicVisual(text).matchAll(/(?:^|[\n，,；;。|{【\-])[ \t*"'“]*([\p{L}_]{1,32})[】”"'* \t]*[:：=][ \t*"“]*([^\n，,；;。|}"”]+)/gmu)){
  const key=visualKey(m[1]!); const value=visualValue(m[2]!.replace(/\*+$/,''));
  if(key && value)result[key]=[...new Set([result[key],value].filter(Boolean))].join('，').slice(0,200);
 }
 return result;
}
export function visualContext(row:VisualRow,traits:string){
 const format=(profile:boolean)=>visualKeys.filter(k=>fixed(k)===profile && row.cells[k])
  .map(k=>visualLabels[k]+'：'+row.cells[k]!.value);
 const immutableAppearance=[...format(true),publicVisual(traits).slice(0,480)].filter(Boolean).join('；');
 const current=format(false);
 if(!row.cells.current_outfit && row.cells.base_outfit)current.unshift('当前穿着（沿用常服）：'+row.cells.base_outfit.value);
 return {immutableAppearance,currentBodyAndOutfit:current.join('；')};
}

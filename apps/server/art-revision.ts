import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {ArtVision,ArtPromptSet,FrameDirection,RevisionPreview} from '../../packages/core/public/art.ts';
import {cleanTagLine,cleanNarrative,promptLimits,validateAnima,validateMoss,validateComposition,lockWarnings,layerSuggestions} from './art-prompt-validation.ts';
import {mergePromptFields} from '../../packages/core/public/prompt-envelope.ts';
import {requestScreenplayJson} from './screenplay-model.ts';
import {redactArtImages} from '../../packages/core/public/art-reference.ts';
import {stripPrivateBlocks} from '../../packages/core/public/visual.ts';
import {presenceSchema,stylePolicySchema,layerSchema} from './art-envelope.ts';

const uuid=z.string().uuid();
const axis=z.number().int().min(0).max(1000);
const layoutFields={
  moss:z.string().min(1).max(promptLimits.moss).optional(),
  boxes:z.array(z.object({
    label:z.enum(['object','character']),caption:z.string().min(1).max(768),
    ...layerSchema,
    bbox:z.tuple([axis,axis,axis,axis]).refine(([x,y,r,b])=>r-x>=4&&b-y>=4)
  })).max(8).optional(),
};
const referencePrompts=z.strictObject({...layoutFields,
  title:z.string().max(120).optional(),
  positive:z.string().min(1).max(promptLimits.krea),
  negative:z.string().max(promptLimits.negative).optional(),
  anima:z.string().max(promptLimits.anima).optional(),
});
function revisionText(text:string){
  const visible=stripPrivateBlocks(text);
  requireValid(!/<lora:/i.test(visible),'模型不能添加 LoRA。');
  return visible.replace(/[<>]/g,'').trim();
}
const pose=z.enum(['object','standing','seated','leaning','bust','closeup','interaction']);
export const revisionDirectionLimit=2000;
const short=z.string().max(revisionDirectionLimit);
const names=z.array(z.string());
const visible=z.enum(['offscreen','obscured','silhouette','partial','clear']);
const visibility=z.array(z.object({name:z.string(),visibility:visible,position:z.string().optional(),
  identityRevealed:z.boolean().optional(),maskedTerms:names.optional()}));
const anchorField=z.preprocess(value=>typeof value==='string'?{value}:value,z.object({
  value:z.string(),source:z.string().optional(),locked:z.boolean().optional()}));
const anchorFields=z.record(z.string(),anchorField);
const anchor=z.object({name:z.string(),aliases:names.optional(),source:z.string().optional(),
  provisional:z.boolean().optional(),characterTag:z.string().optional(),base:anchorFields.optional(),variants:anchorFields.optional()});
const directionPatch=z.object({action:short,focus:short,framing:short,camera:short,foreground:short,
  support:short,lightPath:short,values:short,palette:short,pose,composition:short,
  shotScale:z.enum(['distant','medium','close']),focalLengthMm:z.number().positive(),focusDistanceM:z.number().positive(),
  anchors:z.array(anchor),castIds:names,sceneOutfit:z.boolean(),presence:z.array(presenceSchema),
  manualOverrides:z.record(z.string(),z.unknown()),
  visibility:z.union([visibility,visible]),
  context:z.object({location:short,lighting:short,props:names,visible:names,present:names,revealable:names,visibility}).partial(),
}).partial();
function normalizeDirection(rawDir:unknown){
  // Models often echo the entire director's brief. Keep meaningful fields and
  // ignore unsupported or empty hints independently of the paragraph edits.
  const delta:Record<string,unknown>={};
  if(!rawDir||typeof rawDir!=='object')return delta;
  for(const [key,value] of Object.entries(rawDir)){
    if(!Object.hasOwn(directionPatch.shape,key))continue;
    const schema=directionPatch.shape[key as keyof typeof directionPatch.shape];
    const next=typeof value==='string'?stripPrivateBlocks(value).replace(/[<>]/g,'').trim().slice(0,revisionDirectionLimit):value;
    if(next!==''&&next!=null&&schema.safeParse(next).success)delta[key]=next;
  }
  return delta;
}
export const revisionDirection=z.preprocess(normalizeDirection,directionPatch);
type DirectionEdit=z.infer<typeof revisionDirection>;
export function mergeRevisionDirection(prior:FrameDirection,edit:DirectionEdit):FrameDirection{
  const {visibility,context,anchors,manualOverrides,...rest}=edit;
  const next={...prior,...rest};
  if(manualOverrides)next.manualOverrides=mergePromptFields(prior.manualOverrides??{},manualOverrides);
  if(anchors)next.anchors=anchors.map(item=>{
    const old=prior.anchors.find(a=>a.name===item.name);
    const fields=(key:'base'|'variants')=>{
      const result={...old?.[key]};
      for(const [k,field] of Object.entries(item[key]??{})){
        result[k]={source:field.source??result[k]?.source??'revision',locked:field.locked??result[k]?.locked??false,value:field.value};
      }
      return result;
    };
    return {source:'revision',provisional:false,...old,...item,base:fields('base'),variants:fields('variants')};
  });
  const subject=next.anchors[0]?.name??prior.context?.visibility?.[0]?.name;
  const rows=typeof visibility==='string'?(subject?[{name:subject,visibility}]:undefined):visibility??context?.visibility;
  if(context||rows){
    const {visibility:_,...fields}=context??{};
    const updated={location:'',lighting:'',props:[],visible:[],present:[],revealable:[],...prior.context,...fields};
    if(rows&&!isDeepStrictEqual(rows,prior.context?.visibility)){
      updated.visibility=rows.map(row=>{
        const previous=prior.context?.visibility?.find(v=>v.name===row.name);
        return {position:'',...previous,...row,identityRevealed:row.identityRevealed??
          (row.visibility==='clear'||!!previous?.identityRevealed)};
      });
      const names=updated.visibility.filter(v=>v.visibility!=='offscreen').map(v=>v.name);
      updated.visible=fields.visible??names;
      updated.present=fields.present??names;
      updated.revealable=fields.revealable??updated.visibility.filter(v=>v.identityRevealed).map(v=>v.name);
    }
    next.context=updated;
  }
  return next;
}
const level=z.number().min(.05).max(.95).optional();
export const mossFields={
  mossRoute:z.enum(['A','B']).optional(),mossSteps:z.union([z.literal(20),z.literal(50)]).optional(),
  mossPreset:z.enum(['random','A2','B2']).optional(),mossSeed:z.number().int().safe().nonnegative().optional(),
  kreaDenoise:level,animaDenoise:level,freeCreation:z.boolean().optional(),creativeHints:z.string().max(1024).optional(),
};
const input=z.strictObject({...mossFields,...layoutFields,
  reuseMoss:z.boolean().optional(),visionRefinement:z.boolean().optional(),localProbe:z.boolean().optional(),
  direction:revisionDirection.optional(),stylePolicy:stylePolicySchema.optional(),
  instruction:z.string().trim().max(promptLimits.instruction).optional(),
  positive:z.string().max(promptLimits.krea).optional(),negative:z.string().max(promptLimits.negative).optional(),
  anima:z.string().max(promptLimits.anima).optional(),reuseBase:z.boolean().optional(),
  referenceRecordId:uuid.optional(),
  referencePrompts:referencePrompts.optional(),
});
export const draftRevision=input.extend({
  planId:uuid.optional(),frameId:uuid.optional(),previousProposalId:uuid.optional(),
  direct:z.boolean().optional(),title:z.string().max(120).optional(),
  canvas:z.strictObject({width:z.number().int().min(256).max(2048),height:z.number().int().min(256).max(2048)}).optional(),
}).refine(v=>!!(v.planId&&v.frameId)||!!(v.direct&&v.positive!==undefined),'请指定要修订的草稿。');
export const historyRevision=z.union([input.extend({recordId:uuid}),
  z.strictObject({...mossFields,action:z.enum(['render','restore']),recordId:uuid,proposalId:uuid}),
  z.strictObject({action:z.literal('adopt'),recordId:uuid,expectedAdoptionVersion:z.number().int().nonnegative().safe().default(0)})]);
const index=z.number().int().nonnegative();
const intent=z.object({
  direction:revisionDirection,
  paragraphs:z.array(index).max(64),
  changes:z.array(z.string()).default([]).transform(values=>{
    const notes=values.map(text=>stripPrivateBlocks(text).replace(/[<>]/g,'').trim().slice(0,revisionDirectionLimit)).filter(Boolean);
    return notes.length?notes:['按要求调整画面'];
  }),
});
const tags=z.array(z.string().trim().min(1).max(160).regex(/^[^<>,，\r\n]+$/)).max(128).default([]);
const rewrite=z.object({
  paragraphs:z.array(z.object({index,text:z.string()
    .transform(text=>cleanNarrative(revisionText(text).replace(/[\r\n]+/g,' ')))
    .pipe(z.string().min(1).max(promptLimits.krea))})).default([]),
  add:tags,remove:tags,
  layout:z.object({moss:z.string().min(1).max(promptLimits.moss),boxes:layoutFields.boxes.optional()}).optional()
});
export type ArtReferencePrompts=z.infer<typeof referencePrompts>;
type Source={mossRoute?:'A'|'B';direction:FrameDirection;prompts:ArtPromptSet;frameId?:string;recordId?:string;reference?:ArtReferencePrompts};
export type ArtModel=Parameters<typeof requestScreenplayJson>[0]&{
  artVision?:boolean|((signal:AbortSignal)=>Promise<boolean>);
};
export async function visionReviewer(provider:ArtModel,signal:AbortSignal){
  try{
    const allowed=typeof provider.artVision==='function'?await provider.artVision(signal):provider.artVision;
    if(allowed===true)return {artVision:true,complete:provider.complete.bind(provider)};
  }catch{/* No image request when model discovery fails. */}
}
// Only text belongs in planning and revision requests, including imported context.
export function artTextJson(data:unknown){
  return JSON.stringify(data,(key,value)=>{
    if(/^(?:maskedTerms|image(?:_?url)?|input_image|dataUrl|preview|thumbnail|base64|imageBytes|mossBase|base|probe)$/i.test(key)&&
      !(key==='base'&&value&&typeof value==='object'&&!('job' in value)))return undefined;
    return typeof value==='string'?redactArtImages(stripPrivateBlocks(value)):value;
  });
}
export class RevisionError extends Error {}
function requireValid(ok:unknown,message:string):asserts ok {
  if(!ok)throw new RevisionError(message);
}

// The direction snapshot stays immutable. Warn about prose/tag edits too, since
// a renderer may follow the changed prompt even when the snapshot did not change.
function continuityWarnings(source:Source,direction:FrameDirection,prompts:ArtPromptSet,instruction?:string){
  const shared=source.direction.continuity;
  if(!shared)return;
  const fields=new Set<string>();
  // Compare the changed words per channel. Unchanged descriptions elsewhere in
  // the paragraph (and directional words in a gaze) are not world edits.
  const normalize=(s:string)=>s.toLowerCase()
    .replace(/目光|眼光|眼神|视线|眼睛看/g,'视线')
    .replace(/(?:视线|望|看|瞥)(?:朝|向|往)?[左右][侧边方]?/g,'视线')
    .replace(/\b(?:looks?|looking|gaze[sd]?|glanc(?:e[sd]?|ing)|eyes?)(?:\s+(?:turns?|shift[s]?|to|the|towards?))*\s+(?:left|right)\b/g,'gaze');
  const channels=(p:ArtPromptSet,d:FrameDirection)=>[p.positive,p.negative,p.anima,p.layout?.moss,
    p.layout?.boxes.map(b=>b.caption).join(', '),d.action,d.support,d.foreground].map(v=>normalize(v??''));
  const old=channels(source.prompts,source.direction),next=channels(prompts,direction);
  const changed=(values:string[])=>values.some(v=>v&&old.some((s,i)=>
    s.split(normalize(v)).length!==next[i]!.split(normalize(v)).length));
  const delta=[normalize(instruction??'')];
  const words=(s:string)=>s.match(/[a-z0-9]+|[\u3400-\u9fff]/g)??[];
  for(const [i,prior] of old.entries()){
    const current=next[i]!;
    if(prior===current)continue;
    const counts=new Map<string,number>();
    for(const w of words(prior))counts.set(w,(counts.get(w)??0)-1);
    for(const w of words(current))counts.set(w,(counts.get(w)??0)+1);
    for(const [word,n] of counts)if(n)delta.push(word);
    // A changed modifier can leave the shared noun intact (blue -> red coat).
    const attributes=(s:string):string[]=>s.match(/\b(?:black|white|red|blue|green|golden?|brown|silver|pink|yellow|purple|dark|pale|warm|cool|cold|bright|dim|soft|hard|long|short|left|right)\s+(?:hair|eyes?|coat|shirt|dress|skirt|jacket|light(?:ing)?|lamp|shadow|umbrella|book|vase|cup|table|desk)\b/g)??[];
    const a=attributes(prior),b=attributes(current);
    delta.push(...a.filter(v=>!b.includes(v)),...b.filter(v=>!a.includes(v)));
  }
  const text=delta.join(' ');
  if(changed([shared.keyLight])||direction.lightPath!==source.direction.lightPath||direction.palette!==source.direction.palette||
    direction.values!==source.direction.values||/光|色温|照明|灯|\b(?:back|key|sun|moon|spot|day)?light(?:ing)?\b|lamp|shadow|\d+k\b/i.test(text))fields.add('主光源与色温');
  if(/发色|发型|衣|裙|换装|服装|外貌|外观|瞳|肤色|hair|eyes? colou?r|(?:blue|red|brown|green|gold|black|purple) eyes?|dress|clothing|coat|shirt|uniform|outfit|jacket|skirt|scarf|costume/i.test(text)||
    changed(shared.anchors.flatMap(a=>[...Object.values(a.base),...Object.values(a.variants)].map(f=>f.value))))fields.add('人物外貌与服装');
  if(changed(shared.landmarks)||/地标|背景|landmark|background/i.test(text))fields.add('场景地标');
  if(changed(shared.props)||shared.props.some(p=>p&&text.includes(normalize(p)))||
    /道具|物件|雨伞|茶杯|花瓶|props?|umbrella|book|vase|cup|table|desk|chair|sword/i.test(text))fields.add('共享道具');
  if(changed(Object.values(shared.positions))||/站位|位置|移到|移至|左侧|右侧|左右|\b(left|right|position|center|centre|behind|beside)\b/i.test(text))fields.add('空间位置');
  if(direction.support!==source.direction.support||direction.foreground!==source.direction.foreground||
    /环境|场景|上下文|context|setting/i.test(text))fields.add('场景上下文');
  if(fields.size)return ['跨镜连续性提醒：本次修改可能影响'+[...fields].join('、')+'。仅修改本镜，请同步检查同序列其他镜头。'];
}

// Image output is untrusted. It cannot write direction, layout, negative prompts or replace user tags.
const lighting=['soft lighting','rim light','diffused light','soft shadows','ambient light','reflected light',
  'subtle highlights','controlled highlights','shadow detail','balanced exposure','subtle shading','soft edges'];
export async function glance(provider:ArtModel,signal:AbortSignal,preview:string,prompts:ArtPromptSet,
    direction?:FrameDirection,instruction='',callIndex=1,assertCurrent:()=>void=()=>{}):Promise<ArtVision>{
  if(provider.artVision!==true)return {visionStatus:'unsupported'};
  const tags=prompts.anima??'';
  const skipped:ArtVision={visionStatus:'skipped'};
  const conflict=(reason:string):ArtVision=>({visionStatus:'conflict',visionConflicts:[reason]});
  try {
    assertCurrent();
    signal.throwIfAborted();
    const reply=await provider.complete({messages:[{role:'user',content:[
      {type:'text',text:'Compare the image with the intended action and edits. Preserve every existing tag. Respect subject focus and visibility. Return only comma-separated English tags, adding relevant light/detail corrections from '+lighting.join(', ')+'. Return CONFLICT if pose, identity or edits disagree. '+artTextJson({tags,presence:direction?.presence,action:direction?.action,lightPath:direction?.lightPath,values:direction?.values,instruction,positive:prompts.positive})},
      {type:'image_url',image_url:{url:'data:image/jpeg;base64,'+preview,detail:'low'}}
    ]}],max_tokens:300,temperature:.2},AbortSignal.any([signal,AbortSignal.timeout(20000)]),
      {lane:'storyboard',callIndex,maxTransportAttempts:1,transportTimeoutMs:20000,beforeDispatch:assertCurrent,beforeAdapterDispatch:assertCurrent});
    assertCurrent();
    signal.throwIfAborted();
    if (reply.finishReason!=='stop' || reply.toolCalls?.length || typeof reply.content!=='string' || reply.content.length>promptLimits.anima) return skipped;
    // Validate the raw response. Stripping markup first could turn a refusal,
    // reasoning block or malformed template into apparent tags.
    if(reply.content.trim()==='CONFLICT')return conflict('画面与人物、动作或修改目标不一致，保留原设定。');
    const parts=reply.content.split(',').map(part=>part.trim());
    if (!parts.length || parts.some(part=>!/[a-z]/i.test(part) || !/^[a-z0-9_!.()\\'-]+(?: [a-z0-9_!.()\\'-]+){0,6}$/i.test(part)
      || /^(?:sorry|i|we|cannot|unable|please|as an ai|no image|image input)\b/i.test(part))) return skipped;

    const proposed=cleanTagLine(reply.content);
    const original=cleanTagLine(tags).split(', ').filter(Boolean);
    const next=proposed.split(', ');
    if(original.some(t=>!next.includes(t)))return conflict('视觉建议删除了原有标签，保留动作和手改目标。');
    const added=layerSuggestions([...new Set(next.filter(t=>!original.includes(t)))],direction);
    if(added.some(t=>!lighting.includes(t)))return conflict('建议超出光影细节范围，保留原人物、动作和手改标签。');
    if(added.length&&(direction?.continuity?.keyLight||direction?.context?.lighting||
      direction?.lightPath&&direction.lightPath!=='场景主光从侧后方照向焦点，投影反向'||
      direction?.values&&direction.values!=='焦点亮部、主体中间调、远景暗部'||
      /光|暗|亮|曝光|阴影|高调|低调|灯|明度|反差|剪影|light|shadow|dark|bright|exposure|contrast|highlight|silhouette|low.key|high.key|chiaroscuro|sunlit|shad(?:e|ing)|edges|backlit|noir/i.test(
        [instruction,tags,prompts.negative,prompts.positive,prompts.layout?.moss].join(' '))))
      return conflict('已有明确光影设定，未覆盖原明暗目标。');
    const originalPositive=prompts.positive;
    const revised=tags?[...original,...added].join(', '):prompts.positive+'\n\n'+added.join(', ')+'.';
    if(added.length){
      if(tags?validateAnima(revised,prompts.positive).some(i=>i.severity==='error'):revised.length>promptLimits.krea)return skipped;
      if(tags)prompts.anima=revised;
      else prompts.positive=revised;
    }
    return {visionStatus:'verified',...(added.length?(tags?{originalAnima:tags}:{originalPositive}):{})};
  }catch{return skipped;}
}

export class ArtRevisionService {
  private previews=new Map<string,{scope:string;expires:number;preview:RevisionPreview;manual?:ArtPromptSet}>();
  renewDraft(planId:string,expires:number){
    const now=Date.now();
    for(const entry of this.previews.values()){
      const frameId=entry.preview.frameId;
      if(frameId&&entry.scope===JSON.stringify([planId,frameId])&&entry.expires>now)entry.expires=expires;
    }
  }
  restore(id:string,scope:string){
    this.read(id,scope);
    const manual=this.previews.get(id)?.manual;
    requireValid(manual,'该提案没有可退回的原稿。');
    this.previews.delete(id);
    return manual;
  }
  read(id:string,scope:string){
    const entry=this.previews.get(id);
    requireValid(entry&&entry.scope===scope&&entry.expires>Date.now(),'修订已失效，请重新预览。');
    return entry.preview;
  }
  take(id:string,scope:string){
    const result=this.read(id,scope);
    this.previews.delete(id);
    return result;
  }
  async propose(scope:string,source:Source,edit:z.input<typeof input>,client:()=>ArtModel,current:()=>void,signal:AbortSignal,
    inspect?:(preview:boolean)=>Promise<{probe:RevisionPreview['probe'];preview?:string}>){
    const {instruction:rawInstructionInput,positive,negative,anima,direction:manualDirection,stylePolicy}=input.parse(edit);
    const editInput={instruction:rawInstructionInput};
    const rawInstruction=stripPrivateBlocks(editInput.instruction).trim();
    const instruction=rawInstruction||(source.reference?'按参考镜头最新提示词中的场景材质、主辅光色调、共享道具与人物服饰状态顺应修订本镜，同时保留本镜原有的景别、机位、站位与动作推进。':'');
    let reuseBase=edit.reuseBase??false;
    requireValid(!(reuseBase&&edit.reuseMoss),'只能保留一种底图。');
    const old=source.prompts;
    requireValid(anima===undefined||old.anima!==undefined,'此画风不支持 Anima。');
    const prompts={...old,positive:positive===undefined||positive===old.positive?old.positive:cleanNarrative(positive),
      negative:negative??old.negative,anima:anima===undefined?old.anima:cleanTagLine(anima)};
    if(old.layout)prompts.layout={moss:edit.moss??old.layout.moss,boxes:source.mossRoute?[]:edit.boxes??old.layout.boxes};
    if(stylePolicy)prompts.stylePolicy=stylePolicy;
    let direction=manualDirection?mergeRevisionDirection(source.direction,manualDirection):source.direction;
    const parts=stripPrivateBlocks(prompts.positive).split(/((?:\r?\n)+)/);
    const changes:string[]=[];
    const manual={...prompts};
    let provider:ArtModel|undefined;
    if(instruction)provider=client();
    else if(edit.visionRefinement)try{provider=client();}catch{current();}
    const notices:string[]=[];
    let vision:ArtVision={};
    let probe:RevisionPreview['probe'];
    if(instruction){
      let callIndex=0;
      const ask=async(system:string,data:unknown)=>{
        current();
        const result=await requestScreenplayJson({complete:(req,sig,options)=>
          provider!.complete(req,sig,{...options,callIndex:callIndex++})},signal,system,
          artTextJson(data),
          callIndex===0?4096:old.layout?14336:old.anima?8192:6144,'storyboard',true);
        current();
        return result;
      };
      const plan=intent.safeParse(await ask(
        '仅返回 JSON {"direction":{"action":"..."},"paragraphs":[0],"changes":["中文修改理由"]}。按 instruction 局部修订。direction 可改 action/focus/framing/camera/foreground/support/lightPath/values/palette/pose（object standing seated leaning bust closeup interaction）、shotScale、anchors、context.visibility 与 presence。允许按要求揭示面部、改变服装、姿态、入画程度或主次，保持画幅。仅列受影响的英文段落下标，从0开始。'+
        (source.reference?'若提供 referenceAnchor，将其视为本组最新的光影、房间结构、材质纹理、道具形态与人物穿搭基准，将当前镜中受影响的段落纳入 paragraphs 顺应同步，但保留当前镜原有的景别、机位与瞬间动作。':''),
        {instruction,direction,moss:prompts.layout?.moss,boxes:prompts.layout?.boxes,paragraphs:parts.filter((_,i)=>i%2===0),anima:prompts.anima,...(source.reference?{referenceAnchor:source.reference}:{})}));
      requireValid(plan.success,'请检查模型返回的方向和段落下标。');
      // A model may echo manual overrides, but only a direct edit writes them.
      const {manualOverrides:_,...delta}=plan.data.direction;
      const affected=new Set(plan.data.paragraphs);
      requireValid(affected.size===plan.data.paragraphs.length,'修订段落重复。');
      requireValid([...affected].every(i=>2*i<parts.length),'修订段落越界。');
      direction=mergeRevisionDirection(direction,delta);
      if(manualDirection)direction=mergeRevisionDirection(direction,manualDirection);
      const result=rewrite.safeParse(await ask(
        '仅返回 JSON {"paragraphs":[{"index":0,"text":"完整英文段落"}],"add":["looking left"],"remove":["looking right"]}。只返回指定范围内实际改写的段落，每个下标最多一次，不分行，保持旧稿风格，按最新 direction 调整人物可见性、服装与取景。Anima 只独立增删英文短标签，不写句子。禁止添加 LoRA。'+
        (source.reference?'若提供 referenceAnchor，使改写段落与 Anima 标签在光影、材质质感、道具外观与人物穿搭上对齐 referenceAnchor，同时保留本镜自身的景别、机位与瞬间动作（不要复制成同一帧）。':'')+
        (old.layout?'参考对齐和画面变更必须同步改写 layout.moss，保留本镜动作和视角，勿照抄参考。':'')+
        (source.mossRoute?'返回 layout:{moss:连续英文 Caption,boxes:[]}，包含动作与接触关系。':old.layout?'同步返回完整 layout:{moss:英文无器材质量词的构图描述,boxes:[{label:character或object,caption:英文,bbox:[x,y,right,bottom]}]}，坐标0–1000。保留仍适用的框与 role、depth，背景与建筑分隔 object 框排在人物和道具框之前。':'不要返回 layout。'),
        {instruction,direction,paragraphs:[...affected].map(index=>({index,text:parts[index*2]})),anima:prompts.anima,layout:prompts.layout,...(source.reference?{referenceAnchor:source.reference}:{})}));
      requireValid(result.success,'局部改写格式无效。');
      const patch=result.data;
      requireValid(patch.paragraphs.length||patch.add.length||patch.remove.length||patch.layout||
        !isDeepStrictEqual(direction,source.direction),'模型未返回任何修改。');
      for(const {index,text} of patch.paragraphs){
        requireValid(affected.delete(index),'模型改写了未授权段落。');
        parts[2*index]=text;
      }
      prompts.positive=parts.join('');
      if(old.anima!==undefined){
        const remove=new Set(patch.remove.map(t=>t.toLowerCase()));
        const original=new Set(cleanTagLine(old.anima??'').split(', ').map(t=>t.toLowerCase()));
        const supplied=cleanTagLine(prompts.anima??'').split(', ');
        const kept=supplied.filter(t=>!original.has(t.toLowerCase())||!remove.has(t.toLowerCase()));
        const seen=new Set(kept.map(t=>t.toLowerCase()));
        for(const tag of patch.add){
          if(!seen.has(tag.toLowerCase())&&!original.has(tag.toLowerCase()))kept.push(tag);
          seen.add(tag.toLowerCase());
        }
        if(patch.add.length||patch.remove.length)prompts.anima=kept.join(', ');
      }
      const prior=prompts.layout;
      if(prior&&(source.reference||patch.paragraphs.length||patch.add.length||patch.remove.length||!isDeepStrictEqual(direction,source.direction))&&
        (!patch.layout||patch.layout.moss.trim()===prior.moss.trim())){
        const correction=rewrite.safeParse(await ask(
          '仅返回 JSON {"layout":{"moss":"同步修订后的英文构图描述"}}。按修改后的画面和参考镜同步光色、人物、道具，保留本镜机位和动作，不添加 LoRA。'+
          (source.mossRoute?'boxes 固定为 []。':'框变化时返回完整 boxes，否则省略。'),
          {instruction,direction,positive:prompts.positive,anima:prompts.anima,layout:prior,referenceAnchor:source.reference}).catch(error=>{
            current();
            if(signal.aborted)throw error;
            return undefined;
          }));
        const layout=correction.data?.layout;
        if(layout&&layout.moss.trim()!==prior.moss.trim()&&
          ![layout.moss,...(layout.boxes??[]).map(b=>b.caption)].some(v=>/<lora:/i.test(v))&&
          ![...validateMoss(layout.moss),...(layout.boxes??[]).flatMap(b=>validateMoss(b.caption,b.label))].some(i=>i.severity==='error')){
          patch.layout={...layout,boxes:layout.boxes??patch.layout?.boxes};
        }else{
          patch.layout=undefined;
          notices.push('本次微调保留原 MOSS 构图，可按需手动微调。');
        }
      }
      if(patch.layout){
        requireValid(old.layout,'此画风不支持 MOSS 构图。');
        requireValid(![patch.layout.moss,...(patch.layout.boxes??[]).map(box=>box.caption)].some(text=>/<lora:/i.test(text)),'模型不能添加 LoRA。');
        prompts.layout={moss:patch.layout.moss,boxes:source.mossRoute?[]:patch.layout.boxes??prior?.boxes??[]};
      }
      changes.push(...plan.data.changes);
    }
    const structural=(['pose','framing','camera','foreground','action','support','focus','focalLengthMm','focusDistanceM',
      'shotScale','castIds','presence'] as const).some(key=>!isDeepStrictEqual(direction[key],source.direction[key]))||
      !isDeepStrictEqual(direction.context?.visibility,source.direction.context?.visibility);
    if(structural)direction={...direction,geometryVersion:(source.direction.geometryVersion??0)+1};
    let probeFailed=false;
    if(edit.localProbe||edit.visionRefinement){
      requireValid(inspect&&source.recordId,'主动看图需要已保存的成图。');
      const reviewer=edit.visionRefinement===true&&provider?await visionReviewer(provider,signal):undefined;
      const allowed=!!reviewer;
      if(edit.visionRefinement&&!allowed)vision={visionStatus:'unsupported'};
      if(allowed||edit.localProbe){
        current();
        let image:Awaited<ReturnType<typeof inspect>>|undefined;
        try{image=await inspect(allowed);}catch{/* Keep local paths and decoder diagnostics private. */}
        current();
        probe=image?.probe;
        probeFailed=!probe;
        if(allowed)vision=image?.preview?await glance(reviewer,signal,image.preview,prompts,direction,instruction,2,current):{visionStatus:'skipped'};
      }
    }
    requireValid(prompts.positive.trim()&&prompts.positive.length<=promptLimits.krea,'请检查正向长度。');
    const issues=old.anima!==undefined?validateAnima(prompts.anima??'',prompts.positive):[];
    if(prompts.layout){
      issues.push(...validateMoss(prompts.layout.moss));
      for(const box of prompts.layout.boxes)issues.push(...validateMoss(box.caption,box.label));
    }
    issues.push(...validateComposition({...prompts,...prompts.layout,direction}));
    const error=issues.find(i=>i.severity==='error');
    if(error)throw new RevisionError(error.message);
    issues.push(...lockWarnings(direction.anchors,prompts,old));
    const original=old.positive.split(/(?:\r?\n)+/);
    const revised=prompts.positive.split(/(?:\r?\n)+/);
    const krea=Array.from({length:Math.max(original.length,revised.length)},(_,i)=>i)
      .filter(i=>original[i]!==revised[i]).map(i=>(source.mossRoute==='A'?'备用描述第 ':'Krea2 第 ')+(i+1)+' 段');
    if(!isDeepStrictEqual(old.layout,prompts.layout))changes.push('MOSS 构图');
    if(old.negative!==prompts.negative)changes.push('负向词');
    if(old.anima!==prompts.anima)changes.push('Anima 标签');
    changes.push(...krea);
    const deferred=!isDeepStrictEqual(direction,source.direction)?[...krea,'导演调整']:krea;
    let reuseMoss=edit.reuseMoss;
    if(reuseMoss)requireValid(old.layout,'此画风没有 MOSS 构图。');
    if(old.layout&&(reuseBase||reuseMoss)){
      if(!isDeepStrictEqual(old.layout,prompts.layout)
        ||direction.geometryVersion!==source.direction.geometryVersion||direction.pose!==source.direction.pose){
        reuseBase=reuseMoss=false;
        changes.push('构图已变化，将从 MOSS 全重绘。');
      }else if(reuseBase&&(krea.length||!isDeepStrictEqual(old.stylePolicy,prompts.stylePolicy)||
          !isDeepStrictEqual(direction.anchors,source.direction.anchors)||direction.lightPath!==source.direction.lightPath||
          direction.palette!==source.direction.palette||direction.values!==source.direction.values)){
        reuseBase=false;
        reuseMoss=true;
        changes.push(source.mossRoute==='A'?'保留 MOSS，仅重跑 Anima。':'Krea2 描述或光影已变化，保留 MOSS 重跑后两阶段。');
      }
    }
    const effectScope=reuseBase?{immediate:['Anima 标签及负向词'],deferred}:
      {immediate:[...(prompts.layout&&!reuseMoss?['MOSS 构图']:[]),...(source.mossRoute==='A'?[]:krea),...(old.anima?['Anima 标签']:[]),'负向词'],deferred:source.mossRoute==='A'?krea:[]};
    const crossShot=continuityWarnings(source,direction,prompts,instruction);
    const preview:RevisionPreview={...source,...vision,probe,...(crossShot?{continuityWarnings:crossShot}:{}),proposalId:randomUUID(),direction,prompts,changes,reuseBase,reuseMoss,effectScope,
      warnings:[...notices,...issues.map(i=>i.message),...probeFailed?['本地图片诊断不可用，请检查图片大小、格式和 Pillow。已保留文本修订。']:[],...vision.visionStatus==='unsupported'?['当前模型不支持视觉识别或能力未确认，未发送图片。']:[]]};
    current();
    for(const [id,item] of this.previews)if(item.expires<=Date.now()||this.previews.size>=128)this.previews.delete(id);
    this.previews.set(preview.proposalId,{scope,expires:Date.now()+(source.frameId?120:20)*60_000,preview,manual:edit.visionRefinement?manual:undefined});
    return preview;
  }
}

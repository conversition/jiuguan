import {lora,type PromptDiagnostic} from '../../packages/core/public/art-prompts.ts';
import {stripPrivateBlocks} from '../../packages/core/public/visual.ts';
import type {ArtPromptSet,VisualAnchor,FrameDirection,Presence} from '../../packages/core/public/art.ts';
export {cleanTagLine,promptLimits,validateAnima,type PromptDiagnostic} from '../../packages/core/public/art-prompts.ts';

const trimEdges=(text:string)=>text.replace(/^[,\s，]+|[,\s，]+$/gu,'');
export function cleanNarrative(value:string) {
  return trimEdges(stripPrivateBlocks(value).replace(/\r\n?/g,'\n').replace(/<[^<>]*>|[<>]/g, token=>token.match(lora)?.[0]??' ')
    .replace(/[\x00-\x09\x0b-\x1f]/g,' ').split('\n')
    .map(line=>line.trim().replace(/\s+/g,' ')).join('\n')
    .replace(/\n{3,}/g,'\n\n'));
}
export function cleanCaption(value:string) {
  return cleanNarrative(value.replace(lora,' ')).replace(/\s+/g,' ');
}
// Preserve native section delimiters and expose unknown markup to validation.
export function cleanMossCaption(value:string) {
  return trimEdges(value.replace(/\s+/g,' '));
}

export {validateMoss} from '../../packages/core/public/art-prompts.ts';

// A different angle may omit or repeat a trait. Only flag explicit exclusions
// or removal of an exact tag, never an ordinary mention of hair, eyes or face.
export function lockWarnings(anchors:VisualAnchor[]|undefined,prompts:ArtPromptSet,old?:Partial<ArtPromptSet>):PromptDiagnostic[]{
  if(!Array.isArray(anchors)||!anchors.length)return [];
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[_\s-]+/g,' ').trim();
  const text=(p:Partial<ArtPromptSet>)=>normalize([p.positive,p.anima,p.layout?.moss,
    ...p.layout?.boxes.map(b=>b.caption.split(/in sharp contrast, no /i)[0])??[]].join('\n'));
  const tags=(s='')=>new Set(s.split(/[,，]/).map(normalize));
  const before=old?text(old):'',after=text(prompts);
  const prior=tags(old?.negative),next=tags(prompts.negative);
  const kept=tags(prompts.anima),original=tags(old?.anima);
  for(const anchor of anchors){
    // A synced draft can carry a partial direction from an older editor.
    for(const field of [...Object.values(anchor?.base??{}),...Object.values(anchor?.variants??{})]){
      if(!field?.locked||typeof field.value!=='string')continue;
      for(const term of field.value.split(/[,，]/).map(normalize).filter(Boolean)){
        const removal=['no ','without ','not ','remove ','replace ','去掉','移除','删除','替换','不要'].some(prefix=>
          after.includes(prefix+term)&&!before.includes(prefix+term));
        if(removal||next.has(term)&&!prior.has(term)||original.has(term)&&!kept.has(term))
          return [{severity:'warning',message:'提示词可能排除了锁定外貌，请核对角色特征。'}];
      }
    }
  }
  return [];
}

// Apply only to machine suggestions. Hand-authored tags are merged separately
// so a creator can intentionally put a face or a gaze back into a shot.
export function layerSuggestions(tags:string[],direction?:Pick<FrameDirection,'presence'|'pose'>){
  if(!direction?.presence)return tags;
  const normalize=(s:string)=>s.trim().toLowerCase().replace(/[_ ]+/g,' ');
  const hidden=new Set(direction.presence.filter(p=>p.role==='offscreen'||p.detail==='none').map(p=>normalize(p.entityId)));
  const face=direction.pose!=='object'&&direction.presence.some(p=>p.role==='primary'&&p.detail==='full'&&p.focus==='sharp');
  return tags.filter(t=>{
    const term=normalize(t);
    if(hidden.has(term))return false;
    return face||!/(?:^|\s)(?:eyes?|pupils?|blush|eyelashes|face|portrait|looking at viewer|solo|\d+\+? ?(?:girls?|boys?))(?:\s|$)/i.test(term);
  });
}

type Composition={
  positive?:string; moss?:string; anima?:string;
  direction?:{pose?:string;action?:string;support?:string;camera?:string;values?:string;presence?:Presence[]};
  boxes?:{label:'character'|'object';caption:string;bbox?:number[];role?:Presence['role'];depth?:number}[];
};
export function validateComposition(frame:Composition):PromptDiagnostic[] {
  const issues:PromptDiagnostic[]=[];
  const warn=(message:string)=>issues.push({severity:'warning',message});
  const text=[frame.positive,frame.moss,frame.anima,frame.direction?.camera,frame.direction?.values].join(' ').replace(/[_-]/g,' ');
  if(/\b(?:no halo|empty dark|no wall)\b/i.test(frame.moss??''))
    warn('建议使用实际背景或明度渐变占位，避免否定词诱发多余的光环或墙面。');
  if(/\bhigh key\b/i.test(text)&&/\blow key\b/i.test(text))
    warn('高调和低调同时出现，请限定局部明度或统一全局基调。');
  const camera=text.replace(/\b(?:high|low) angle (?:(?:key|fill|rim) )?(?:light(?:ing)?|sun(?:light)?|beams?|rays?)\b/gi,' ');
  if(/\b(?:bird'?s eye|high angle|(?:view|shot|camera|seen|viewed|framed) from above)\b/i.test(camera)&&
     /\b(?:worm'?s eye|low angle|(?:view|shot|camera|seen|viewed|framed) from below)\b/i.test(camera))
    warn('俯拍和仰拍机位冲突，请核对单镜视角与光线方向。');
  const people=(frame.boxes??[]).filter(box=>box.label==='character');
  if(frame.direction?.pose==='object'||(!frame.direction?.pose&&!people.length&&frame.boxes?.length)){
    if(people.some(p=>p.role==='primary'||(!p.role&&!frame.direction?.presence)))warn('道具镜头含人物框，请核对前景焦点。');
    const evidence=[text,frame.direction?.action,frame.direction?.support,...(frame.boxes??[]).map(box=>box.caption)].join(' ');
    if(!/\b(?:on|atop|rests?|resting|mounted|supported|held|hangs?|hanging|suspended|floating|ground|floor|table|desk|shelf|surface|anchored|perched|leaning|fastened|attached|pinned|standing|sits?|sitting)\b|桌|地面|托住|悬挂|支撑|承托面/i.test(evidence))
      warn('道具缺少物理支撑描述，请明确落点、接触面或悬挂关系。');
  }
  if(people.length>1){
    const overlap=people.some(({bbox:a,depth},i)=>people.slice(i+1).some(({bbox:b,depth:other})=>a&&b&&
      (depth===undefined||other===undefined||depth===other)&&
      Math.min(a[2],b[2])>Math.max(a[0],b[0])&&Math.min(a[3],b[3])>Math.max(a[1],b[1])));
    const isolated=/\b(?:in (?:sharp )?contrast|separate|isolated|distinct|only|unlike)\b/i;
    if(overlap||(people.some(box=>!box.bbox)&&!isolated.test(frame.moss??'')&&!people.some(box=>isolated.test(box.caption))))
      warn('多人框重叠或缺少空间隔离标记，请分别限定位置和服饰颜色，接触处注明遮挡顺序。');
  }
  return issues;
}

export function stageNegatives(extra:string) {
  const merge=(base:string)=>[...new Set((base+', '+extra).split(',').map(t=>t.trim()).filter(Boolean))].join(', ');
  return {
    mossNegative:'misaligned regions, duplicated subjects, unintended lettering',
    negative:merge('distorted perspective, broken geometry, inconsistent lighting'),
    animaNegative:merge('bad anatomy, bad hands, extra fingers, missing fingers, fused fingers, extra limbs, malformed limbs'),
  };
}

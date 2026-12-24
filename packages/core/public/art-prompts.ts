export const promptLimits = {krea:8192, anima:4096, moss:2048, instruction:2000, negative:1600} as const;
export const lora=/<lora:[\p{L}\d_ .()+\\/-]+(?::[+-]?(?:\d+(?:\.\d+)?|\.\d+)){1,2}>/giu;
export function cleanTagLine(value:string) {
  return value.split(/[,，]/).map(tag=>tag.trim().replace(/\s+/g,' ')).filter(Boolean).join(', ');
}

/** First spelling wins, including a creator's explicit weights. */
export function joinPromptTags(parts:readonly string[]) {
  const seen=new Set<string>();
  return cleanTagLine(parts.join(', ')).split(', ').filter(term=>{
    const key=term.toLowerCase().replace(/[_ ]+/g,' ');
    if(!key||seen.has(key))return false;
    seen.add(key);
    return true;
  }).join(', ');
}

export type PromptDiagnostic={severity:'error'|'warning';message:string};

// Test clauses, not substrings of names, weighted tags or recipe identifiers.
const sentenceStart=/^(?:i|you|she|he|it|they|we|there|this|these|here|sorry|please|cannot|unable)(?:\s|['’])/i;
const finiteVerb=/\s(?:is|are|was|were|has|have|had|stands|walks|looks|holds|wears|sits|runs|smiles|waves|gazes|leans|turns|falls|shines|flows|rests|waits|moves|reaches|opens|closes|carries|faces|stares|watches|dances|laughs|cries|glows|shimmers|drifts|rises|sets|blows|breaks|pours|fills|casts|draws|lifts|sleeps|flies|plays|reads|sings|rides|lies|hides|arrives|jumps|approaches|enters|leaves|stops|fades|shows|depicts|captures|will|would|could|should|cannot)(?:\s|$)/i;
function sentence(words:string) {
  if (sentenceStart.test(words)) return true;
  const count=words.split(' ').length;
  if (/^(?:the|an?)\s/i.test(words) && (count>=4 || /^\S+ \S+ [a-z]+(?:s|ed)$/i.test(words))) return true;
  if (/^(?:girls|boys|children|people|birds|clouds|trees|waves|lights|stars) (?:walk|run|play|sing|smile|dance|fly|drift|sway|break|shine|glow|fade|move|fall|gather)\b/i.test(words)) return true;
  // "sea waves" and "two faces" are noun tags. Check ambiguous final verbs
  // only after a likely subject, while still catching "the train arrives".
  if (!finiteVerb.test(words)) return false;
  if (!/ (?:waves|faces|leaves|flies|looks|stands|sets|falls)$/i.test(words)) return true;
  return /(?:^| )(?:1?girl|1?boy|woman|man|child|person|figure|traveler|rain|sun|light|wind|water|train|snow|camera|image) /i.test(words);
}
export function invalidTag(tag:string) {
  const words=tag.replace(/^\(+|(?::[\d.]+)?\)+$/g,'');
  if (!/[a-z]/i.test(words) || /^(?:null|true|false|undefined)$/i.test(words)
    || /[\p{Script=Han}\p{Surrogate}。！？；?;]/u.test(words)) return true;
  // Keep title punctuation (including escaped series qualifiers), initials
  // and decimal weights. A sentence-ending period is never a tag delimiter.
  const plain=words.replace(/\b(dr|mr|mrs|ms|prof|st|jr|sr|[a-z])\.(?=[ _a-z])/gi,'$1')
    .replace(/(?<=[a-z0-9])!+(?=$|[ _\\)])/gi,'');
  return /!|\.(?!\d)/.test(plain) || plain.split(' ').length>7 || sentence(plain);
}
export function validateAnima(value:string,positive?:string):PromptDiagnostic[] {
  const fail=(message:string):PromptDiagnostic[]=>[{severity:'error',message:'Anima '+message}];
  const cleaned=cleanTagLine(value);
  if (value.length>promptLimits.anima || cleaned.length>promptLimits.anima) return fail('标签超过 '+promptLimits.anima+' 字符。');
  const content=value.replace(lora,' ');
  const line=cleanTagLine(content);
  if (positive && line.toLowerCase()===cleanTagLine(positive.replace(lora,' ')).toLowerCase()) return fail('标签不能直接复制 Krea2 正向。');
  if (/[<>{}\[\]"\x00-\x08\x0b\x0c\x0e-\x1f\x60]/.test(content) || content.includes('~~~'))
    return fail('仅接受标签，请移除思考块、模板或 JSON。');
  const tags=line.split(', ');
  if (tags.length<2 || tags.some(invalidTag)) return fail('需要至少两个逗号分隔的英文短标签，不能使用自然语言句子。');
  return [];
}

const quality=/(?<![\w-])(?:masterpiece|(?:best|high|highest|top|amazing)[ _-]+quality|very[ _-]+aesthetic|(?:ultra|highly)[ _-]*detailed|absurdres|award[ _-]+winning)(?![\w-])/i;
const gear=/\b(?:octane(?:[ _-]*render)?|unreal[ _-]*engine\d*|ue[45]|blender[ _-]+cycles|cinema[ _-]*4d|v[ _-]?ray|redshift|3d[ _-]+render(?:ing)?|ray[ _-]+tracing|rendered[ _-]+in|cycles[ _-]+render|subsurface[ _-]+scattering|dslr|contax|portra\d*|pro[ _-]*400h|polaroid|canon[ _-]+(?:eos\w*|[a-z]?\d+\w*)|nikon|leica|hasselblad|sony[ _-]+(?:a|alpha|α)[ _-]*\d+\w*|eos[ _-]*[a-z]?\d+\w*|f\/\d+)\b/i;
const negative=/(?<![\w-])(?:censored|mosaic[ _-]+censoring|bar[ _-]+censor|(?:worst|low|poor)[ _-]+quality|bad[ _-]+(?:anatomy|hands)|(?:extra|missing|fused)[ _-]+(?:fingers|limbs)|low[ _-]*res(?:olution)?|cosplay(?:ers?)?)(?![\w-])|コスプレ/i;
const isolatedGear=/^(?:\d+(?:\.\d+)?\s*mm|blender|canon|sony|fuji(?:film)?|iso[ _-]*\d+)$/i;
const isolatedNegative=/^(?:watermark|signature|blurry|jpeg[ _-]+artifacts?)$/i;
const franchises=/\b(?:blue archive|genshin impact|pokemon|nintendo|naruto|honkai|arknights|fate\/grand order)\b/i;
const sections=/<\|\/?(?:background_setting|layout|character_list)\|>/g;
export function validateMoss(value:string, label?:'character'|'object'):PromptDiagnostic[] {
  const issues:PromptDiagnostic[]=[];
  const error=(message:string)=>issues.push({severity:'error',message:'MOSS '+message});
  const warn=(message:string)=>issues.push({severity:'warning',message:'MOSS '+message});
  const caption=value.replace(sections,' ').replace(lora,' ');
  if (!/[a-z]/i.test(caption) || /[<>\x00-\x08\x0b\x0c\x0e-\x1f]/.test(caption)) error('需要英文画面描述，请移除非 MOSS 标记。');
  const scene=caption.replace(/\b(?:speech bubble|dialogue bubble|font|typography|lettering)\s*(?:(?:reads|says|text|with text)\s*)?[:=：]?\s*(?:"[^"]*"|“[^”]*”|'[^']*'|「[^」]*」)/gi,' ');
  if (quality.test(scene)) error('正向请移除质量词。');
  // A bare focal length is a camera setting. "25mm ribbon" is a prop.
  const terms=scene.split(',').map(term=>term.trim().replace(/^\(|(?::[+-]?[\d.]+)?\)$|\.$/g,'').trim());
  if (gear.test(scene) || terms.some(term=>isolatedGear.test(term))
    || /\b\d+(?:\.\d+)?\s*mm[ -]+(?:(?:prime|zoom|portrait|macro|wide-angle|film) )?(?:lens|shot|camera)\b|\b(?:shot (?:on|at|with)|focal length[:=]?)\s+\d+\s*mm\b/i.test(scene))
    error('正向请移除渲染器、相机或镜头参数。');
  if (negative.test(scene)||terms.some(term=>isolatedNegative.test(term)))
    error('请移除正向中的负面标签或 cosplay 词。');
  if (label!=='character' && franchises.test(scene)) error('作品名只应出现在人物框中。');
  if (/[\p{Script=Han}\u3000-\u303f\uff01-\uff65“”‘’…—]/u.test(scene))
    error('请使用英文和半角标点，中文仅可用于明确声明的气泡或字体引文。');
  if (/(?<![\w-])(?:tiny|huge)(?![\w-])/i.test(scene)) warn('建议用同景物体描述相对大小。');
  if (/(?<![\w-])(?:4k|8k)(?![\w-])/i.test(scene)) warn('建议省略分辨率声明。');
  return issues;
}

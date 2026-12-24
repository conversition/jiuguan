/** One editable performance draft per committed assistant message. Times are
 * editorial estimates within this act, never measured VoiceStudio samples. */
export interface ScriptBeat {
  id: string;
  kind: 'action' | 'dialogue' | 'narration' | 'sound';
  speaker: string;
  cue: string;
  text: string;
  startMs: number;
  durationMs: number;
}
export interface ActContent { heading: string; beats: ScriptBeat[] }
export type ScreenplayEditMode = 'polish' | 'reflow';
export interface ProposalResult {
  candidate: ActContent;
  /** Selection IDs in performance order, independent of subsequent UI focus. */
  changeSummary?: {
    mode: ScreenplayEditMode;
    originalBeatIds: string[];
    replacementBeatIds: string[];
    shiftedBeatIds: string[];
    deltaMs: number;
    oldCount: number;
    newCount: number;
  };
}
export interface ScreenplayH3Clip {
  /** Present on projected clips. The immutable source key can change on adoption. */
  cutId?:string;
  /** Optional relative timeline for structured takes. Existing clips keep their original timecodes. */
  spans?: import('./shot-groups.ts').BeatSpan[];
  beatIds: string[];
  startMs: number;
  durationMs: number;
  targetDurationMs: number;
  summary: string;
  sound?: string;
  prompt: string;
  /** Editorial positions in the act. H3 cut tags are relative to the clip. */
  shots?: {beatIds:string[]; startMs:number; durationMs:number; summary:string; sound:string}[];
}
export interface ScreenplayExample { title:string; content:ActContent; clip:ScreenplayH3Clip }
/** Rewrite and manual review share exact boundaries. Director imports can
 * wrap the three H3 fields in one JSON line instead of separate paragraphs. */
export function h3PromptPart(prompt:string,shot:number){
  const header=/["']?\bintegrated_multimodal_description\b["']?\s*[:：]\s*/iu.exec(prompt);
  const sound=/["']?\b(?:overall_soundscape|non_diegetic_music)\b["']?\s*[:：]/iu.exec(prompt);
  let from=header?header.index+header[0].length:0;
  let description=prompt.slice(from,sound?.index).trimEnd();
  if(header&&sound){
    description=description.replace(/,\s*$/u,'').trimEnd();
    const quote=description[0];
    if((quote==='"'||quote==="'")&&description.endsWith(quote)){
      from++;
      description=description.slice(1,-1);
    }
  }
  const marks=Array.from(description.matchAll(/\[Shot\s+(\d+)\]\s*/giu));
  const marker=marks[shot-1];
  const start=marker?marker.index+marker[0].length:0;
  const text=description.slice(start,marks[shot]?.index).trimEnd();
  return {prefix:prompt.slice(0,from+start),text,suffix:prompt.slice(from+start+text.length),markers:marks.map(m=>Number(m[1]))};
}
/** Copy only the selected visual prose to a still-image draft. The complete
 * material (including dialogue, timing and music) remains in the H3 library. */
export function h3ShotVisual(prompt:string,shot:number){
  return h3PromptPart(prompt,shot).text
    .replace(/^At \d+:\d+\.\d+,\s*(?:the camera cuts to\s+)?/iu,'')
    .replace(/From [\d.]+ to [\d.]+ seconds,\s*/giu,'')
    .replace(/(?:Hold the final composition|Continue the same motion) until [\d.]+ seconds\./giu,'')
    .replace(/(?:\(S\d+\) says[^:<>]*:\s*)?<d>[\s\S]*?<\/d>/giu,'')
    .replace(/\s+/gu,' ').trim();
}
export type RehearsalKind = 'storyboard' | 'video-prompt' | 'creative' | 'h3';
/** A public, per-shot projection of a validated director result. Only an
 * existing H3 video prompt may populate prompt. Older archives are text only. */
export interface ScriptSourceShot {
  panel: number;
  summary: string;
  durationMs?: number;
  action?: string;
  camera?: string;
  blocking?: string;
  sound?: string;
  prompt?: string;
  sourceText?: string;
}
export interface ScriptReference { id: string; title: string; text: string; shots?: ScriptSourceShot[] }
export interface ScriptMaterial {
  adoption?:{state:'full'|'partial'|'none'; adopted:number; total:number; clipIndices:number[]};
  activeClips?:{key:string;clipIndex?:number;clip:ScreenplayH3Clip}[];
  /** Confirmed shot-to-beat annotations. Never inserted into chat or spoken lines. */
  direction?: import('./screenplay-handoff.ts').DirectionMap;
  /** Identifies a previously accepted direct import without duplicating its take. */
  directKey?: string;
  id: string;
  kind: RehearsalKind;
  created: number;
  revision: number;
  selection: string;
  beatIds: string[];
  state: 'pending' | 'ready' | 'unavailable';
  match: 'current' | 'unassigned' | 'stale';
  items: ScriptReference[];
  clips: ScreenplayH3Clip[];
  preferred: boolean;
  instruction?: string;
  referenceId?: string;
  referenceTitle?: string;
}
export interface ScreenplayAct {
  messageId: number;
  sourceDigest: string;
  revision: number;
  content: ActContent;
}
export type {BeatSpan, ShotGroup, StoryShot, ActiveCut, ShotArtBinding, ActShotMap} from './shot-groups.ts';
export const MAX_ACT_MS = 86_400_000;
export function byPerformanceTime(a: ScriptBeat, b: ScriptBeat): number {
  return a.startMs - b.startMs;
}

/** Saving sorts by start time. Equal-time beats retain their author-defined order. */
export function sameActContent(a:ActContent,b:ActContent):boolean{
  if(a===b)return true;
  if(a.heading!==b.heading||a.beats.length!==b.beats.length)return false;
  const left=[...a.beats].sort(byPerformanceTime),right=[...b.beats].sort(byPerformanceTime);
  return left.every((v,i)=>{
    const w=right[i]!;
    return v.id===w.id&&v.kind===w.kind&&v.text===w.text&&v.speaker===w.speaker&&v.cue===w.cue&&
      v.startMs===w.startMs&&v.durationMs===w.durationMs;
  });
}

const literary=/((?:轻声|低声|柔声|小声地?|轻轻|笑着|淡淡|缓缓|冷冷|低低|沉声|悄声)?(?:说道|说着|问道|答道|回答|笑道|喊道|低语道|低语|呢喃|开口|道|说|问|答)|(?:微微|轻轻|缓缓)?(?:颔首|点头|摇头|一笑))[，,：:\s]*$/u;
export const nameKey=(s:string)=>s.normalize('NFKC').trim().toLowerCase();

// A whole subject is required. A name at the end of an object or a compound
// clause ("林晚看着小林") is not sufficient evidence of the speaker.
export function literaryLead(before:string,names:readonly string[]|ReadonlyMap<string,string>){
  const verb=literary.exec(before);
  if(!verb)return;
  const subject=nameKey(before.slice(0,verb.index).split(/[。！？!?；;]/u).at(-1)!);
  const matches='has' in names ? (names.has(subject)?[subject]:[]) : names.filter(n=>subject && nameKey(n)===subject);
  return {name:matches.length===1?matches[0]:undefined,cue:verb[1]!.replace(/(?:说道|说着|问道|答道|回答|喊道|道|说|问|答)$/u,'')};
}

export function castIndex(cast:readonly string[],people:readonly {name:string;aliases?:readonly string[]}[]){
  const owners=new Map<string,string>();
  function add(label:string,name:string){
    const key=nameKey(label);
    if(!key || !name.trim() || label.length>80 || name.length>80)return;
    owners.set(key,owners.has(key)&&owners.get(key)!==name?'':name);
  }
  for(const name of cast)add(name,name);
  for(const {name,aliases} of people){
    add(name,name);
    for(const alias of aliases??[])add(alias,name);
  }
  return owners;
}

// A longer name (even a shared alias) shields shorter ones. Labels remain
// literal, including punctuation used by regular expressions.
export function castMentions(owners:ReadonlyMap<string,string>){
  type Node={children:Map<string,Node>;owner?:string};
  const root:Node={children:new Map()};
  for(const [label,owner] of owners){
    let node=root;
    for(const ch of label){
      let child=node.children.get(ch);
      if(!child){child={children:new Map()};node.children.set(ch,child);}
      node=child;
    }
    node.owner=owner;
  }
  const word=(ch:string|undefined)=>!!ch && /[\p{L}\p{N}\p{M}_]/u.test(ch) && !/\p{Script=Han}/u.test(ch);
  return (value:string)=>{
    const text=Array.from(nameKey(value));
    const result=new Set<string>();
    for(let i=0;i<text.length;i++){
      let node:Node|undefined=root,end=i,owner='';
      for(let j=i;j<text.length;j++){
        node=node.children.get(text[j]!);
        if(!node)break;
        if(node.owner!==undefined){owner=node.owner;end=j;}
      }
      if(owner && !(word(text[i-1])&&word(text[i])) && !(word(text[end])&&word(text[end+1])))result.add(owner);
      i=end;
    }
    return result;
  };
}

// Scan balanced pairs once, including same-style nested Chinese quotes.
// An unclosed outer quote stays prose, and an empty pair consumes no beat.
export function* dialogueQuotes(line:string){
  const pairs=new Map([['“','”'],['「','」'],['『','』'],['"','"'],['‘','’']]);
  const stack:string[]=[];
  let start=0;
  for(let i=0;i<line.length;i++){
    const ch=line[i]!;
    if(ch==='"' && line[i-1]==='\\')continue;
    if(ch===stack.at(-1)){
      stack.pop();
      if(!stack.length)yield {start,end:i+1,text:line.slice(start+1,i).trim()};
    }else if(pairs.has(ch)){
      if(!stack.length)start=i;
      stack.push(pairs.get(ch)!);
    }
  }
}

type LinePart=Pick<ScriptBeat,'kind'|'speaker'|'cue'|'text'>;
export function parseProseLine(line:string,owners:ReadonlyMap<string,string>):LinePart[]{
  const result:LinePart[]=[];
  const put=(kind:LinePart['kind'],text:string,speaker='',cue='')=>{
    if(text.trim())result.push({kind,text:text.trim(),speaker,cue});
  };
  const quotes=[...dialogueQuotes(line)];
  // Preserve existing explicit "姓名轻声说：" cue lines as one beat. A
  // literary lead with a gesture or 道 remains a separate stage direction.
  const cueOnly=(label:string,speaker?:string)=>!!speaker && !/[。！？!?；;]/u.test(label) && /(?:说着|回答|说|问|答)$/u.test(label);
  let offset=0;
  const named=/^(.{1,80}?)[：:]\s*(.*)$/u.exec(line);
  if(named && (!quotes.length || named[1]!.length<quotes[0]!.start)){
    const label=named[1]!.trim(),body=named[2]!.trim();
    if(!quotes.length && /^[“「『"‘]/u.test(body)){
      put('action',line);
      return result;
    }
    const known=owners.has(nameKey(label));
    const info=!known && /^(.+?)[（(]([^()（）]{1,60})[）)]$/u.exec(label);
    const name=info?info[1]!.trim():label;
    const kind=/^(?:音效|环境声|音乐|声音)$/u.test(name)?'sound'
      :/^(?:旁白|画外音)$/u.test(name)?'narration':name==='动作'?'action':'dialogue';
    const direct=owners.get(nameKey(name));
    if(kind!=='dialogue'||direct!==undefined||(!literary.test(name)&&/^[\p{L}\d·]{1,16}$/u.test(name)
      && (!quotes.length || info || !owners.size))){
      const pair=quotes[0];
      const speaker=kind==='dialogue'?(direct??(name==='角色待定'?'':name)):'';
      if(kind==='dialogue' && pair && !line.slice(named[1]!.length+1,pair.start).trim()){
        put(kind,pair.text,speaker,info?info[2]:'');
        offset=pair.end;
      }else{
        const text=pair && quotes.length===1 && line.slice(pair.start,pair.end)===body?pair.text:body;
        put(kind,text,speaker,info?info[2]:'');
        return result;
      }
    }
    if(!quotes.length && literary.test(name)){
      const lead=literaryLead(name,owners);
      const speaker=lead?.name?owners.get(lead.name):'';
      if(!cueOnly(label,speaker))put('action',label);
      put('dialogue',body,speaker,lead?.cue);
      return result;
    }
  }
  for(const q of quotes){
    if(q.start<offset)continue;
    const before=line.slice(offset,q.start).trim();
    const label=before.replace(/[：:]\s*$/u,'').trim();
    const direct=owners.get(nameKey(label));
    const lead=direct===undefined && literary.test(before)?literaryLead(before,owners):undefined;
    const speaker=direct??(lead?.name?owners.get(lead.name):'');
    if(direct===undefined && !(q.text && /[：:]$/u.test(before) && cueOnly(label,speaker)))put('action',before);
    put('dialogue',q.text,speaker,lead?.cue);
    offset=q.end;
  }
  put('action',line.slice(offset));
  return result;
}

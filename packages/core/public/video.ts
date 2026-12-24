export const categories=['character','outfit','scene','keyframe','video','audio'] as const;
export type Category=typeof categories[number];
export type MediaScope={sessionId:string;partition:'nsf'|'nsfw';messageId:number;revision:number;sourceDigest:string};
export type Asset={voiceMix?:boolean;id:string;name:string;category:Category;mime:string;size:number;characterKey?:string;defaults?:string[];
  /** Supplied from the render receipt when projecting artwork, never part of the file fingerprint. */
  created?:number;
  sequence?:import('./art.ts').ArtSequenceSlot;
  originalFrameRole?:'first'|'last';originalClipKey?:string;originalSequence?:import('./art.ts').ArtSequenceSlot;
  spans?:import('./shot-groups.ts').BeatSpan[];preferredSpans?:import('./shot-groups.ts').BeatSpan[];
  origin?:import('./art.ts').ArtOrigin;shotIndex?:number;sourceDigest?:string;bindingVersion?:number;preferred?:boolean;
  sessionId?:string;partition?:string;act?:number;messageId?:number;revision?:number;atMs?:number;artId?:string;
  beatIds?:string[];clipKey?:string;frameRole?:'first'|'last';scene?:string;takeId?:string;identity?:string};
export type VideoRef={id:string;role:'first'|'last'|'reference'};
/** An auto asset is a cache of the last projection. Only pinned assets are inputs. */
export type FrameBinding={mode:'auto'|'pinned'|'empty';assetId?:string};
export type FrameState={cutId:string;first:FrameBinding;last:FrameBinding;references:VideoRef[]};
export type Engine='h3'|'seedance'|'fast';
export type Preset='close'|'pair'|'turn'|'rebound';
export const videoArtPreset={'16:9':'landscape-16-9','9:16':'portrait-9-16','1:1':'square'} as const;
export type OutputFormat={ratio:'16:9'|'9:16'|'1:1';height:720|1080;fps:24|25|30};
export type ExportReceipt={
  id:string;name:string;version:number;created:number;automatic:boolean;format:OutputFormat;
  audio:AudioPlan;duration:number;black:number;scoreVersion?:number;publishedId?:string;
  cuts:{clip:string;takeId:string;assetId:string;inMs:number;outMs?:number;fit:boolean}[];
  frames:{assetId:string;start:number;duration:number}[];changes:string[];
};
/** Half-open gap ranges in the actual mux plan. Old servers return start times only. */
export type CoverageGap={startMs:number;endMs:number;clipKeys:string[];beatIds:string[]};
export type Coverage={signature?:string;duration:number;video:number;still:number;black:number;gaps:number[];gapRanges?:CoverageGap[];unselected:string[]};
export type RenderProgress={stage:string;at:number;connected?:boolean;node?:string;name?:string;value?:number;max?:number;frame?:number;frames?:number};
export type GpuMeter={online:boolean;devices:{index:number;usedMiB:number;totalMiB:number;freeMiB:number}[];queue?:number;at:number};
export type Take={looks?:ShotLook[];progress?:RenderProgress;seed?:number;upscaleSource?:string;quality?:'preview'|'standard'|'refine';finished?:number;jobId?:string;locked?:boolean;inMs?:number;outMs?:number;fit?:boolean;id:string;scope:string;clip:string;prompt:string;engine:Engine;refs:VideoRef[];preset:Preset;
  duration:number;status:'queued'|'running'|'ready'|'failed'|'cancelled';error?:string;selected?:boolean;output?:string;remote?:string;
  ratio:'16:9'|'9:16'|'1:1';resolution:'480p'|'720p'|'1080p';created:number};
export type VideoDraft=Pick<Take,'engine'|'prompt'|'refs'|'preset'|'ratio'|'resolution'|'quality'|'seed'> & {
  audio:boolean;strict:boolean;frameState?:FrameState;manualPrompt?:boolean;promptChanged?:boolean;
  /** Other hand-edited versions retained when multiple cuts become one. */
  alternatePrompts?:string[];
  /** Compatibility for clients saving an edited refs array. */
  manualRefs?:boolean;
};
export function referenceProblem(t:Pick<Take,'engine'|'preset'|'resolution'|'refs'>,assets:Pick<Asset,'id'|'mime'|'size'>[],voice=false){
  const media=t.refs.map(r=>assets.find(a=>a.id===r.id));
  const first=t.refs.filter(r=>r.role==='first').length,last=t.refs.filter(r=>r.role==='last').length;
  if(media.some(a=>!a))return '有参考素材已失效，请移除或重新选择';
  if(new Set(t.refs.map(r=>r.id)).size!==media.length || first>1 || last>1)return '参考重复，请检查首尾帧';
  if(media.length+Number(voice)>8)return '最多使用 8 份参考，对齐人声占用一份';
  if(t.refs.some((r,i)=>r.role!=='reference'&&!media[i]?.mime.startsWith('image/')))return '首尾帧必须为图片';
  const videos=media.filter(a=>a?.mime.startsWith('video/')).length;
  const audio=media.filter(a=>a?.mime.startsWith('audio/')).length+Number(voice);
  if(t.engine==='h3'){
    if(audio)return '本地镜头不使用人声参考，请移除音频';
    if(videos>3)return '本地最多使用 3 段视频';
    if(!first && !(t.preset==='turn'&&videos))return t.preset==='turn'?'请添加首帧或转头参考视频':'请添加首帧';
    const pair=['pair','rebound'].includes(t.preset);
    if(pair&&!last)return '此预设需要尾帧，请选择另一张图';
    if(!pair&&last)return '该预设不使用尾帧，请改为普通参考或切换预设';
  }else{
    if(t.engine==='fast'&&t.resolution==='1080p')return 'Fast 最高支持 720p';
    if(last&&!first)return '使用尾帧时还需要首帧';
    if(first&&(media.length!==first+last||voice))return '严格首尾帧不能与普通参考或音轨混用';
    if(audio&&!media.some(a=>!a?.mime.startsWith('audio/')))return '人声参考需要搭配图片或视频';
    if(audio>3||videos>3)return '视频和音频各最多 3 份';
    if(media.reduce((n,a)=>n+(a?.size??0),0)>48*1024**2)return '云端参考合计超过 48 MiB';
  }
  return '';
}
export function playbackWindow(t:Pick<Take,'inMs'|'outMs'|'fit'>,sourceMs:number,slotMs:number){
  const start=Math.max(0,Math.min(t.inMs??0,sourceMs));
  const end=Math.min(t.outMs??sourceMs,sourceMs);
  const rate=t.fit?Math.max(.25,Math.min(4,(end-start)/slotMs)):1;
  return {start,end,rate};
}
export type AudioPlan={jobId?:string;mixId?:string;breaths:{beatId:string;voiceId:string;sampleId:string;revision:number}[]};

export type LookSource={id:string;name:string;appearance:string;outfit:string;historical?:boolean};
export type ShotLook=LookSource&{portrait?:string;wardrobe?:string};
export type LookMap=Record<string,ShotLook[]>;
export function continuityRefs(refs:VideoRef[],looks:ShotLook[],assets:Asset[]){
  if(!looks.length)return refs;
  const fixed=new Set(looks.flatMap(l=>[l.portrait,l.wardrobe]).filter((v):v is string=>!!v));
  const result=refs.filter(r=>{
    if(r.role!=='reference')return true;
    if(fixed.has(r.id))return false;
    const a=assets.find(item=>item.id===r.id);
    return !a||!looks.some(l=>(a.characterKey===l.name||a.characterKey===l.id)&&
      ((l.portrait&&a.category==='character')||(l.wardrobe&&a.category==='outfit')));
  });
  for(const id of fixed)if(!result.some(r=>r.id===id))result.push({id,role:'reference'});
  return result;
}
export function continuityPrompt(prompt:string,looks:ShotLook[]){
  if(!looks.length)return prompt;
  const marker=prompt.search(/\n\s*(?:overall_soundscape|non_diegetic_music):/iu);
  const pos=marker<0?prompt.length:marker;
  const lines=looks.map(l=>[l.name,l.appearance,l.outfit].filter(Boolean).join(' / '));
  return prompt.slice(0,pos)+' Keep the following cast appearance and wardrobe consistent throughout: '+lines.join('; ')+'.'+prompt.slice(pos);
}

export type ProductionOptions={framesOnly?:boolean;mixId?:string;breaths?:AudioPlan['breaths'];pins?:LookSource[];scripts:boolean;styleId?:string;voiceId?:string;voiceJob?:string;quality:'preview'|'standard'|'refine';ratio:Take['ratio'];export:boolean;inherit:boolean;allowGaps:boolean};
export type ProductionPlan={signature:string;scripts:number;newClips:number;images:number;videos:number;reuse:number;missing:number;issues:string[];duration:number;audio:boolean;
  h3Gaps?:import('./shot-groups.ts').TimeRange[];artGaps?:import('./shot-groups.ts').TimeRange[];
  matchedImages?:number;inherited?:number};
export type ProductionState={progress?:RenderProgress;recheck?:ProductionPlan;id:string;status:'running'|'stopping'|'paused'|'done'|'failed';step:string;detail?:string;completed:number;total:number;
  options:ProductionOptions;started:number;updated:number;output?:string;voiceJob?:string;scripts:number;images:number;rendered:number;failures:string[]};

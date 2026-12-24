import {byPerformanceTime,type ScriptBeat} from './screenplay.ts';
type VoiceSourcePreview={digest:string;paragraphs:readonly {index:number;text:string}[]};
type VoiceJob={status:string;screenplayDigest?:string;screenplayParagraphs?:readonly number[];segmentLengths?:readonly number[];readySegments?:number;segmentsReady?:number;assetId?:string};
const countReady=(job:VoiceJob)=>job.readySegments??job.segmentsReady??0;
export type Timeline={sampleRate?:number;totalFrames:number;segments:{segmentIndex?:number;startFrame:number;endFrame:number}[]};
export type Window={beatId?:string;start:number;end:number;from:number;to:number;segment?:number;waiting?:boolean};
// Shared between HTMLAudioElement and MP4 muxing. Never clip syllables to make a slot fit.
export const minSpeechRate=0.25, maxSpeechRate=4;
export function speechRateSupported(rate:number){
  return Number.isFinite(rate)&&rate>=minSpeechRate-1e-6&&rate<=maxSpeechRate+1e-6;
}
export function speechRateProblem(windows:Window[],totalMs:number){
  for(const w of windows){
    const span=w.end-w.start,ms=(w.to-w.from)*totalMs,rate=ms/span;
    if(!speechRateSupported(rate)){
      const at=(w.start/1000).toFixed(2);
      return at+' 秒处配音需要 '+rate.toFixed(2)+' 倍速，超出 0.25–4 倍范围。请按录音时长调整对应段落后再试';
    }
  }
  return '';
}
// Intersect paragraph and segment ranges in normalized text space. Audio fractions
// are measured against the final mix or the individual progressive WAV.
export function audioWindows(beats:ScriptBeat[],source:VoiceSourcePreview,job:VoiceJob,timeline?:Timeline,includeWaiting=false):Window[]{
  if(!source.digest.startsWith('screenplay:v1:') || job.screenplayDigest!==source.digest || !['ready','running'].includes(job.status))return [];
  const spoken=beats.filter(b=>['dialogue','narration'].includes(b.kind)).sort(byPerformanceTime);
  const indexes=job.screenplayParagraphs??spoken.map((_,i)=>i);
  if(!indexes.length||spoken.length!==source.paragraphs.length||
    indexes.some((i,k)=>!Number.isSafeInteger(i)||!spoken[i]||source.paragraphs[i]?.index!==i||
      k>0&&indexes[k-1]!>=i))return [];
  const sizes=indexes.map(i=>source.paragraphs[i]?.text.replace(/\s/g,'').length??0);
  if(sizes.some(n=>!n))return [];
  const mix=job.status==='ready' && !!job.assetId;
  const total=sizes.reduce((a,b)=>a+b,0);
  const lengths=job.segmentLengths;
  if(!mix && (!Number.isSafeInteger(countReady(job))||countReady(job)<0||countReady(job)>(lengths?.length??0)))return [];
  if(!lengths?.length||lengths.some(n=>!Number.isSafeInteger(n)||n<=0)||lengths.reduce((a,b)=>a+b,0)!==total)return [];
  if(mix && (!timeline||!Number.isSafeInteger(timeline.totalFrames)||timeline.totalFrames<=0||
    !Array.isArray(timeline.segments)||timeline.segments.length!==lengths.length||timeline.segments.some((s,i)=>
      !s || (s.segmentIndex!==undefined&&s.segmentIndex!==i)|| !Number.isSafeInteger(s.startFrame)||!Number.isSafeInteger(s.endFrame)||
      s.startFrame<(timeline.segments[i-1]?.endFrame??0)||s.endFrame<=s.startFrame||s.endFrame>timeline.totalFrames)))return [];
  const frames=mix?timeline:undefined;
  const result:Window[]=[];
  let pos=0,segmentStart=0,k=0;
  for(const [i,index] of indexes.entries()){
    const beat=spoken[index]!,size=sizes[i]!;
    while(k<lengths.length && segmentStart<pos+size){
      const length=lengths[k]!,stop=segmentStart+length;
      const a=Math.max(segmentStart,pos),b=Math.min(stop,pos+size);
      const f=frames?.segments[k];
      const fraction=(n:number)=>f ? (f.startFrame+(f.endFrame-f.startFrame)*(n-segmentStart)/length)/frames!.totalFrames : (n-segmentStart)/length;
      const time=(n:number)=>beat.startMs+beat.durationMs*(n-pos)/size;
      const waiting=!mix && k>=countReady(job);
      if(!waiting||includeWaiting)result.push({beatId:beat.id,start:time(a),end:time(b),from:fraction(a),to:fraction(b),
        segment:mix?undefined:k,...(waiting?{waiting:true}:{})});
      if(stop>pos+size)break;
      k++;segmentStart=stop;
    }
    pos+=size;
  }
  return result;
}

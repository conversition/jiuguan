import {maxFilmClips,type FilmProbe,type FilmSource,type FilmTimelinePlan} from '../../packages/core/public/film.ts';
import {playbackWindow,type ExportReceipt} from '../../packages/core/public/video.ts';
import {ensure} from './media-assets.ts';
import type {Visual} from './video-mux.ts';
import {isCurrentExport} from './video-receipts.ts';

type Frame=Visual&{assetId:string;pinned?:boolean};
export type ActTimeline={visuals:Frame[];receipts:ExportReceipt[]};

// A selected video can overlap another cut. Match muxArgs' first-covering
// precedence, keeping the original in-point when just a suffix is visible.
function windows(visuals:Frame[],duration:number){
  const edges=[...new Set([0,duration,...visuals.flatMap(v=>[v.start,v.start+v.duration])])]
    .filter(ms=>ms>=0&&ms<=duration).sort((a,b)=>a-b);
  const spans:{frame:Frame;startMs:number;durationMs:number}[]=[];
  for(let i=1;i<edges.length;i++){
    const startMs=edges[i-1]!,end=edges[i]!;
    const frame=visuals.find(v=>v.start<=startMs&&startMs<v.start+v.duration);
    if(!frame)continue;
    const last=spans.at(-1);
    if(last?.frame===frame&&last.startMs+last.durationMs===startMs)last.durationMs=end-last.startMs;
    else spans.push({frame,startMs,durationMs:end-startMs});
  }
  return spans;
}

export async function filmTimeline({visuals,receipts}:ActTimeline,durationMs:number,mixId:string|undefined,
  source:(id:string)=>Promise<FilmSource&FilmProbe>):Promise<FilmTimelinePlan>{
  const spans=windows(visuals,durationMs);
  const receipt=receipts.find(r=>isCurrentExport(r,durationMs,mixId));
  const items:FilmTimelinePlan['items']=[];
  let special=spans.length>maxFilmClips?'片段超过 '+maxFilmClips+' 个':
    spans.some(v=>!v.frame.still&&v.durationMs<100)?'含短于 100 毫秒的视频':
    receipt?.audio.breaths?.length||receipt?.audio.jobId?'成片含单幕处理的音轨':'';
  for(const {frame,startMs,durationMs:span} of spans){
    if(special)break;
    const media=await source(frame.assetId);
    if(frame.still){
      ensure(media.mime.startsWith('image/'),'静帧素材已变化');
      items.push({kind:frame.pinned?'pinned':'art',source:media,startMs,durationMs:span,inMs:0});
    }else{
      ensure(media.hasVideo&&media.mime.startsWith('video/'),'视频选片已变化');
      const w=playbackWindow(frame,media.durationMs,frame.duration);
      const inMs=w.start+startMs-frame.start;
      if(w.rate!==1||inMs+span>w.end)special='视频含变速或末帧延展';
      else items.push({kind:'video',source:media,startMs,durationMs:span,inMs});
    }
  }
  let notice:string|undefined;
  if(special){
    ensure(receipt,special+'，请先按当前画面导出单幕成片，再导入多轨。');
    const media=await source(receipt.id);
    ensure(media.kind==='export'&&media.hasVideo,'单幕成片已失效，请重新导出');
    items.length=0;
    items.push({kind:'export',source:media,startMs:0,durationMs:Math.min(durationMs,media.durationMs),inMs:0});
    const includesVoice=!!(receipt.audio.mixId||receipt.audio.jobId);
    if(includesVoice)ensure(media.hasAudio,'单幕成片缺少音轨，请重新导出');
    notice=special+'，将使用已导出的本幕成片。'+(includesVoice?'保留片内对白，不再叠加混音。':'');
    if(includesVoice)mixId=undefined;
  }
  if(mixId){
    const media=await source(mixId);
    ensure(media.kind==='mix'&&media.hasAudio,'发布的对白音轨已变化');
    items.push({kind:'mix',source:media,startMs:0,durationMs:Math.min(durationMs,media.durationMs),inMs:0});
  }
  return {durationMs,items,notice};
}

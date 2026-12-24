import {
  filmTracks,visualTrack,maxFilmClips,maxFilmMs,filmDuration,
  type FilmClip,type FilmProject,type FilmSource,type FilmTrack,type FilmTimelinePlan
} from '../../../packages/core/public/film.ts';
import type {ShotProjectionResult} from '../../../packages/core/public/shot-projection.ts';

export function emptyFilm():FilmProject{
  const tracks=Object.fromEntries(filmTracks.map(t=>[t,{gain:1,muted:false}])) as FilmProject['tracks'];
  return {name:'未命名影片',format:{ratio:'16:9',height:720,fps:30},tracks,clips:[]};
}
export const filmStamp=(ms:number)=>{
  const s=Math.floor(ms/1000);
  return Math.floor(s/60).toString().padStart(2,'0')+':'+String(s%60).padStart(2,'0')+'.'+String(Math.floor(ms%1000)).padStart(3,'0');
};
export function pictureOrder(project:FilmProject){
  return project.clips.filter(c=>c.track==='picture').sort((a,b)=>a.startMs-b.startMs);
}
export function sourceLabel(s:FilmSource){
  const kind={export:'单幕成片',take:'视频',mix:'混音',still:'画面',upload:'导入'}[s.kind];
  return (s.act?'第 '+s.act+' 幕 · ':'')+kind+(s.revision?' v'+s.revision:'')+' · '+s.name;
}
export function newClip(s:FilmSource,track:FilmTrack,startMs:number,endMs:number,id:string):FilmClip{
  const image=s.mime.startsWith('image/');
  if(s.durationMs===undefined||!Number.isSafeInteger(s.durationMs)||(!image&&s.durationMs<100))throw new Error('未取得可用的素材时长。');
  if(visualTrack(track)?!image&&!s.hasVideo:!s.hasAudio)throw new Error(visualTrack(track)?'素材没有画面。':'素材没有可用的音轨。');
  const bed=track==='ambient'||track==='bgm';
  const durationMs=image?3000:bed&&endMs-startMs>=100?endMs-startMs:s.durationMs;
  const fade=bed?Math.min(500,Math.floor(durationMs/4)):0;
  return {id,assetId:s.id,track,startMs,durationMs,inMs:0,loop:bed&&durationMs>s.durationMs,
    gain:track==='bgm' ? 0.24 : track==='ambient' ? 0.36 : 1,muted:track==='overlay',
    x:track==='overlay' ? 0.94 : 0.5,y:track==='overlay' ? 0.1 : 0.5,scale:track==='overlay' ? 0.35 : 1,
    opacity:1,fadeInMs:fade,fadeOutMs:fade};
}
export function appendSources(project:FilmProject,items:FilmSource[],track:FilmTrack,ms:number,id:()=>string){
  if(project.clips.length+items.length>maxFilmClips)throw new Error('工程最多容纳 '+maxFilmClips+' 个片段。');
  const clips=[...project.clips];
  let at=track==='picture'?pictureOrder(project).reduce((end,c)=>Math.max(end,c.startMs+c.durationMs),project.endMs??0):ms;
  for(const item of items){
    const next=newClip(item,track,at,filmDuration(project),id());
    if(visualTrack(track)&&clips.some(c=>c.track===track&&c.startMs<at+next.durationMs&&c.startMs+c.durationMs>at))
      throw new Error('当前时间已有叠加画面。请移动播放头再加入。');
    at+=next.durationMs;
    if(at>maxFilmMs)throw new Error('时间轴超过一小时，请缩短片段或拆分工程。');
    clips.push(next);
  }
  return {...project,clips};
}

/** The mux coalesces adjacent identical stills. Keep the same pixels, but
 * give the editor an independent segment at each shot boundary. A projection
 * never fills a gap or alters a selected take, export or soundtrack. */
export function projectActTimeline(plan:FilmTimelinePlan,projection?:ShotProjectionResult):FilmTimelinePlan{
  if(!projection)return plan;
  const edges=[...new Set(projection.shots.flatMap(shot=>shot.ranges.flatMap(r=>[r.startMs,r.endMs])))].sort((a,b)=>a-b);
  return {...plan,items:plan.items.flatMap(item=>{
    if(item.kind!=='art'&&item.kind!=='pinned')return [item];
    const end=item.startMs+item.durationMs;
    const points=[item.startMs,...edges.filter(at=>at>item.startMs&&at<end),end];
    return points.slice(1).map((until,i)=>({...item,startMs:points[i]!,durationMs:until-points[i]!}));
  })};
}

/** Add the act in one undo step. Preserve holes, repeated stills and source
 * in-points. The next act starts after all tracks of the previous one. */
export function appendActTimeline(project:FilmProject,plan:FilmTimelinePlan,id:()=>string):FilmProject{
  const base=filmDuration(project),end=base+plan.durationMs;
  if(!plan.items.length)throw new Error('请选择要导入的片段。');
  if(project.clips.length+plan.items.length>maxFilmClips)throw new Error('工程最多容纳 '+maxFilmClips+' 个片段。');
  if(end>maxFilmMs)throw new Error('时间轴超过一小时，请缩短片段或拆分工程。');
  const clips=[...project.clips];
  let pictureEnd=0;
  for(const {kind,source,startMs,durationMs,inMs} of plan.items){
    const track=kind==='mix'?'dialogue':'picture';
    if(![startMs,durationMs,inMs].every(Number.isSafeInteger)||startMs<0||durationMs<(source.mime.startsWith('image/')?1:100)||inMs<0||
      startMs+durationMs>plan.durationMs||
      (source.mime.startsWith('image/')?inMs!==0:inMs+durationMs>(source.durationMs??0)))
      throw new Error('本幕素材时长或入点已变化，请重新预览。');
    if(track==='picture'){
      if(startMs<pictureEnd)throw new Error('本幕画面时间重叠，请重新预览。');
      pictureEnd=startMs+durationMs;
    }
    const clip=newClip(source,track,base+startMs,end,id());
    // The single-act mux always discards a raw take's native audio.
    clips.push({...clip,inMs,durationMs,muted:kind==='video'});
  }
  const next={...project,clips};
  if(filmDuration(next)<end)next.endMs=end;
  return next;
}

// Exchange neighboring shots, retaining their intervening gap. The score and
// overlays stay at their absolute time, even when the two durations differ.
export function movePicture(project:FilmProject,id:string,direction:-1|1){
  const order=pictureOrder(project);
  const index=order.findIndex(c=>c.id===id);
  if(index<0||!order[index+direction])return project;
  const a=order[Math.min(index,index+direction)]!,b=order[Math.max(index,index+direction)]!;
  return {...project,clips:project.clips.map(c=>c===a?{...a,startMs:b.startMs+b.durationMs-a.durationMs}:
    c===b?{...b,startMs:a.startMs}:c)};
}
export function playbackAt(c:FilmClip,ms:number,source?:FilmSource){
  const elapsed=ms-c.startMs;
  const loopLength=(source?.durationMs??0)-c.inMs;
  const timeMs=c.inMs+(c.loop&&loopLength>0?elapsed%loopLength:elapsed);
  const envelope=Math.max(0,Math.min(1,c.fadeInMs?elapsed/c.fadeInMs:1,
    c.fadeOutMs?(c.durationMs-elapsed)/c.fadeOutMs:1));
  const iteration=c.loop&&loopLength>0?Math.floor(elapsed/loopLength):0;
  return {timeMs,envelope,iteration};
}

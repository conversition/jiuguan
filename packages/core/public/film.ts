import type {Asset, MediaScope, OutputFormat} from './video.ts';

export const filmTracks=['picture','overlay','dialogue','ambient','foley','bgm'] as const;
export type FilmTrack=typeof filmTracks[number];
export const filmLabels:Record<FilmTrack,string>={picture:'主画面',overlay:'叠加画面',dialogue:'对白',ambient:'环境音',foley:'拟音',bgm:'BGM'};
export const maxFilmClips=128;
export const maxFilmMs=3600000;
export const visualTrack=(track:FilmTrack)=>track==='picture'||track==='overlay';
export type FilmClip={
  id:string;assetId:string;track:FilmTrack;startMs:number;durationMs:number;inMs:number;
  gain:number;fadeInMs:number;fadeOutMs:number;loop:boolean;muted:boolean;
  x:number;y:number;scale:number;opacity:number;
};
export type FilmProject={
  name:string;format:OutputFormat;clips:FilmClip[];
  /** Preserve an imported act's trailing black interval without stretching its last still. */
  endMs?:number;
  tracks:Record<FilmTrack,{muted:boolean;gain:number}>;
};
export type FilmProbe={durationMs:number;hasAudio:boolean;hasVideo:boolean};
export type FilmSource=Pick<Asset,'id'|'name'|'mime'|'act'|'messageId'|'revision'|'size'>&Partial<FilmProbe>&{
  kind:'export'|'take'|'still'|'mix'|'upload';
};
export type FilmVersion={version:number;name:string;created:number;durationMs:number;clips:number};
export type FilmOutput={id:string;name:string;version:number;created:number;durationMs:number};
export type FilmJob={
  id:string;version:number;status:'running'|'ready'|'failed'|'cancelled';progressMs:number;
  durationMs:number;error?:string;outputId?:string;
};
export type FilmState={
  version:number;project?:FilmProject;versions:FilmVersion[];sources:FilmSource[];outputs:FilmOutput[];job?:FilmJob;
};
export type FilmTimelineItem={
  kind:'video'|'pinned'|'art'|'mix'|'export';
  source:FilmSource;
  startMs:number;durationMs:number;inMs:number;
};
/** Final visible windows in act time. Local file paths never leave the server. */
export type FilmTimelinePlan={durationMs:number;items:FilmTimelineItem[];notice?:string};
export type FilmRequest={scope:MediaScope}&(
  |{action:'filmState';version?:number}
  |{action:'filmTimeline'}
  |{action:'filmProbe';assetId:string}
  |{action:'filmSave';project:FilmProject;expectedVersion:number}
  |{action:'filmRender';version:number;allowGaps:boolean}
  |{action:'filmStatus'}
  |{action:'filmCancel';id:string}
);
export const filmDuration=(project:FilmProject)=>project.clips.reduce((end,c)=>Math.max(end,c.startMs+c.durationMs),project.endMs??0);

// Require explicit confirmation for uncovered main-picture intervals. A movable,
// translucent overlay cannot guarantee full coverage of the underlying canvas.
export function filmGaps(project:FilmProject){
  const gaps:{startMs:number;endMs:number}[]=[];
  let cursor=0;
  if(!project.tracks.picture.muted){
    for(const c of project.clips.filter(c=>c.track==='picture'&&c.opacity>0).sort((a,b)=>a.startMs-b.startMs)){
      if(c.startMs>cursor)gaps.push({startMs:cursor,endMs:c.startMs});
      cursor=Math.max(cursor,c.startMs+c.durationMs);
    }
  }
  const end=filmDuration(project);
  if(cursor<end)gaps.push({startMs:cursor,endMs:end});
  return gaps;
}

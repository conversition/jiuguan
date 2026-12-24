import type {ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import type {Cut} from '../../../packages/core/public/video-cuts.ts';
import {referenceProblem,type VideoDraft,type Asset} from '../../../packages/core/public/video.ts';
import type {VoiceScore} from '../../../packages/core/public/voice-performance.ts';
import {clipBeatSpans,subtractSpans,type TimeRange} from '../../../packages/core/public/shot-groups.ts';
import type {ShotProjectionResult} from '../../../packages/core/public/shot-projection.ts';

export type ReadinessGap=TimeRange & {
  id:string;beat:ScriptBeat;durationMs:number;groupId?:string;shotId?:string;cutId?:string;
};

const lengthMs=(ranges:TimeRange[])=>ranges.reduce((n,r)=>n+r.endMs-r.startMs,0);

function projectedGaps(beats:ScriptBeat[],projection:ShotProjectionResult,kind:'h3'|'art'):ReadinessGap[]{
  const byId=new Map(beats.map(b=>[b.id,b]));
  // Whole-act coverage is a union. Keep each shot's own holes addressable,
  // even when a simultaneous line or a neighbouring shot shares a beat ID.
  return projection.shots.flatMap(shot=>shot.coverage[kind].gaps.flatMap(({startMs,endMs})=>{
    const span=shot.spans.find(s=>{
      const b=byId.get(s.beatId);
      return b&&b.startMs+s.fromMs<=startMs&&startMs<b.startMs+s.toMs;
    });
    if(!span)return [];
    const cut=shot.cuts.find(c=>c.ranges.some(r=>r.startMs<=startMs&&startMs<r.endMs));
    return [{id:span.beatId,beat:byId.get(span.beatId)!,startMs,endMs,durationMs:endMs-startMs,
      groupId:shot.groupId,shotId:shot.shotId,cutId:cut?.cutId}];
  })).sort((a,b)=>a.startMs-b.startMs);
}

function legacyGaps(beats:ScriptBeat[],cuts:Cut[]):ReadinessGap[]{
  const covered=cuts.flatMap(c=>clipBeatSpans(beats,c.clip));
  return beats.flatMap(beat=>subtractSpans([{beatId:beat.id,fromMs:0,toMs:beat.durationMs}],covered)
    .map(({fromMs,toMs})=>({id:beat.id,beat,startMs:beat.startMs+fromMs,endMs:beat.startMs+toMs,durationMs:toMs-fromMs})));
}

export function actReadiness(beats:ScriptBeat[],cuts:Cut[],draft:(c:Cut)=>VideoDraft,
  assets:Asset[],score?:VoiceScore,whole=false,projection?:ShotProjectionResult){
  const spoken=beats.filter(b=>b.kind==='dialogue'||b.kind==='narration');
  const voiced=new Set(score?.lines.map(l=>l.beatId));
  const gaps=projection?projectedGaps(beats,projection,'h3'):legacyGaps(beats,cuts);
  const artGaps=projection?projectedGaps(beats,projection,'art'):[];
  const coverage=projection&&{totalMs:lengthMs(projection.coverage.ranges),
    h3Ms:lengthMs(projection.coverage.h3.covered),artMs:lengthMs(projection.coverage.art.covered)};
  const byId=new Map(assets.map(a=>[a.id,a]));
  const rows=cuts.map((cut,index)=>{
    const d=draft(cut);
    const lines=spoken.filter(b=>cut.clip.beatIds.includes(b.id));
    const missing=lines.filter(b=>!voiced.has(b.id));
    const cast=lines.length===0?'无对白':whole?'整幕音轨':!score?'待核对':(lines.length-missing.length)+' / '+lines.length+' 句';
    const voiceGap=!!missing.length&&!whole;
    const active=cut.takes.find(t=>t.status==='running'||t.status==='queued');
    const picked=!!cut.selected?.output;
    const ready=cut.takes.some(t=>t.status==='ready'&&t.output);
    const failed=!picked&&!ready&&!active&&cut.takes.some(t=>t.status==='failed');
    const frame=(role:'first'|'last')=>{
      const ref=d.refs.find(r=>r.role===role);
      return ref?byId.get(ref.id):undefined;
    };
    const first=frame('first'),last=frame('last');
    const emptyFirst=d.frameState?.first.mode==='empty',emptyLast=d.frameState?.last.mode==='empty';
    const needFirst=!emptyFirst&&(d.engine==='h3'?!(d.preset==='turn'&&d.refs.some(r=>byId.get(r.id)?.category==='video')):d.strict||!!last);
    const needLast=!emptyLast&&d.engine==='h3'&&['pair','rebound'].includes(d.preset);
    const frameGap=needFirst&&!first||needLast&&!last;
    const issue=referenceProblem(d,assets);
    const waiting=!picked&&!ready&&!active;
    const needsImage=waiting&&frameGap;
    const canFill=needsImage&&d.engine==='h3'&&!cut.takes.some(t=>t.locked);
    const status=picked?cut.selected!.locked?'已锁定':'已选用':active?active.status==='running'?'生成中':'排队中':
      ready?'待选片':failed?'失败':issue?'检查参考':'待生成';
    return {cut,index,first,last,needFirst,needLast,emptyFirst,emptyLast,issue,frameGap,waiting,canFill,needsImage,picked,failed,active,status,cast,voiceGap,
      speakerId:(missing[0]??lines[0])?.id,
      brief:cut.clip.summary||beats.find(b=>cut.clip.beatIds.includes(b.id))?.text||'未命名镜头'};
  });
  const slots=rows.filter(r=>r.waiting).flatMap(r=>[...(r.needFirst?[!!r.first]:[]),...(r.needLast?[!!r.last]:[])]);
  return {rows,gaps,artGaps,coverage,spoken,slots,missingVoices:spoken.filter(b=>!voiced.has(b.id)),selected:rows.filter(r=>r.picked).length,
    canFill:rows.filter(r=>r.canFill).length,failed:rows.filter(r=>r.failed).length};
}

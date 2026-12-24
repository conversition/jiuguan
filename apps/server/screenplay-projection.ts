import type {ScreenplayAct, ScreenplayH3Clip, ScriptMaterial} from '../../packages/core/public/screenplay.ts';
import {absoluteSpans,clipBeatSpans,intersectSpans,subtractSpans,
  type ActShotMap,type BeatSpan} from '../../packages/core/public/shot-groups.ts';
import type {ShotProjectionResult} from '../../packages/core/public/shot-projection.ts';

export function windowClip(act:ScreenplayAct,clip:ScreenplayH3Clip,spans:BeatSpan[],cutId:string):ScreenplayH3Clip|undefined {
  const beats=act.content.beats;
  const parts=intersectSpans(clipBeatSpans(beats,clip),spans);
  const ranges=absoluteSpans(beats,parts);
  if(!ranges.length)return;
  const startMs=ranges[0]!.startMs,durationMs=ranges.at(-1)!.endMs-startMs;
  const beatIds=[...new Set(parts.map(p=>p.beatId))];
  const shots=clip.shots?.flatMap(shot=>{
    const from=Math.max(startMs,shot.startMs),to=Math.min(startMs+durationMs,shot.startMs+shot.durationMs);
    const ids=shot.beatIds.filter(id=>beatIds.includes(id));
    return from<to&&ids.length?[{...shot,beatIds:ids,startMs:from,durationMs:to-from}]:[];
  });
  const targetDurationMs=durationMs===clip.durationMs?clip.targetDurationMs:Math.max(4000,durationMs);
  return {...clip,cutId,startMs,durationMs,targetDurationMs,beatIds,spans:parts,
    ...shots?{shots:shots.length?shots:undefined}:{}};
}

/** Keep the original clips available for undo. Only expose active intervals
 * to legacy consumers when a material has been partially superseded. */
export function projectActiveMaterials(act:ScreenplayAct,materials:ScriptMaterial[],map?:ActShotMap){
  if(!map)return materials;
  const bySource=new Map<string,ActShotMap['cuts']>();
  for(const cut of map.cuts)if(cut.source){
    const id=cut.source.materialId;
    if(!bySource.has(id))bySource.set(id,[]);
    bySource.get(id)!.push(cut);
  }
  for(const row of materials){
    if(row.kind!=='h3'||row.match!=='current')continue;
    const indices=new Set<number>(),keys=new Set<string>();
    const adopted=bySource.get(row.id)??[];
    row.activeClips=adopted.flatMap(cut=>{
      const i=cut.source!.clipIndex,original=row.clips[i];
      const clip=original&&windowClip(act,original,cut.spans,cut.cutId);
      if(!clip)return [];
      const source=row.id+':'+i,key=keys.has(source)?cut.cutId:source;
      keys.add(key);
      indices.add(i);
      return [{key,clipIndex:i,clip}];
    });
    const full=indices.size===row.clips.length&&row.clips.every((clip,i)=>
      !subtractSpans(clipBeatSpans(act.content.beats,clip),adopted.filter(c=>c.source!.clipIndex===i).flatMap(c=>c.spans)).length);
    row.preferred=full;
    row.adoption={state:full?'full':indices.size?'partial':'none',adopted:indices.size,total:row.clips.length,clipIndices:[...indices]};
  }
  return materials;
}

/** Source pointers are historical identifiers. Use only windows that the
 * projection resolved against a current H3 and an actual editorial span. */
export function projectedClips(act:ScreenplayAct,projection:ShotProjectionResult & {map:ActShotMap},materials:ScriptMaterial[]){
  const live=new Set(projection.shots.flatMap(s=>s.cuts.filter(c=>c.source).map(c=>c.cutId)));
  const rows=new Map(materials.map(m=>[m.id,m]));
  const clips=new Map<string,ScreenplayH3Clip>();
  for(const cut of projection.map.cuts){
    if(!cut.source||!live.has(cut.cutId))continue;
    const {materialId,clipIndex}=cut.source;
    const original=rows.get(materialId)?.clips[clipIndex];
    const clip=original&&windowClip(act,original,cut.spans,cut.cutId);
    const key=materialId+':'+clipIndex;
    if(clip)clips.set(clips.has(key)?cut.cutId:key,clip);
  }
  return clips;
}

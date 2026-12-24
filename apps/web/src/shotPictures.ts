import type {ArtRecord} from '../../../packages/core/public/art.ts';
import type {ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import {absoluteSpans,intersectSpans,spansForWindow,type TimeRange} from '../../../packages/core/public/shot-groups.ts';
import type {ShotProjection} from '../../../packages/core/public/shot-projection.ts';
import type {Asset,VideoDraft} from '../../../packages/core/public/video.ts';
import type {Cut} from '../../../packages/core/public/video-cuts.ts';
import type {ActImage} from './useActArt.ts';

type Use=ShotProjection['art'][number]['use'];
type Desk={cuts:Cut[];assets:Asset[];stills:Record<string,string>;draft:(cut:Cut)=>VideoDraft};
type Window={beatIds:string[];startMs:number;durationMs:number;cutId?:string};
export type PictureLink={
  id:string;row?:ArtRecord;number?:string;asset?:Asset;use:Use;preferred:boolean;candidate?:boolean;
  shotId?:string;groupId?:string;cutId?:string;beatIds:string[];ranges:TimeRange[];
};
const uses={art:'配图',still:'静帧',first:'首帧',last:'尾帧'};
const revision=(item:PictureLink)=>item.use==='art'&&item.candidate;
export const useLabel=(item:PictureLink)=>revision(item)?'修订候选':item.use==='art'&&item.preferred?'优先配图':uses[item.use];
const priority={art:0,still:1,first:2,last:3};
const rank=(item:PictureLink)=>revision(item)?4:item.use==='art'&&item.preferred?-1:priority[item.use];
const overlaps=(range:TimeRange,window:Window)=>range.startMs<window.startMs+window.durationMs&&range.endMs>window.startMs;

export function suggestedTargets(row:ArtRecord,ordered:ScriptBeat[],shots:ShotProjection[]){
  return shots.flatMap(shot=>{
    const ids=row.beatIds?.length?row.beatIds:undefined;
    let proposed=row.spans;
    if(!proposed&&row.sequence)proposed=spansForWindow(ordered,row.sequence,ids);
    if(!proposed){
      proposed=row.sourceShot?.spans;
      if(row.clipKey){
        const cuts=shot.cuts.filter(c=>c.cutId===row.clipKey||c.source&&c.source.materialId+':'+c.source.clipIndex===row.clipKey);
        if(!cuts.length)return [];
        const cutSpans=cuts.flatMap(c=>c.ranges.flatMap(r=>spansForWindow(ordered,r,ids)));
        proposed=proposed?intersectSpans(proposed,cutSpans):cutSpans;
      }
      proposed??=shot.spans.filter(p=>ids?.includes(p.beatId));
    }
    const spans=intersectSpans(shot.spans,proposed);
    return spans.length?[{shot,spans,bound:false}]:[];
  });
}

const eligible=(row:ArtRecord)=>row.kind==='script'&&row.status==='succeeded'&&row.hasImage&&
  !row.frameRole&&row.origin!=='single'&&row.bindingVersion!==-1;

/** Resolve render IDs and asset IDs to the same picture. Keep each role's
 * destination until after filtering to the requested beat / sub-shot. */
export function pictureLinks(shots:ShotProjection[]|undefined,images:ActImage[],desk?:Desk,beats:ScriptBeat[]=[]){
  const records=new Map(images.map(i=>[i.row.id,i]));
  const linked=new Map(images.filter(i=>i.row.linkedAssetId).map(i=>[i.row.linkedAssetId,i]));
  const assets=new Map(desk?.assets.map(a=>[a.id,a]));
  const byArt=new Map(desk?.assets.filter(a=>a.artId).map(a=>[a.artId,a]));
  const cuts=new Map(desk?.cuts.map(c=>{
    const draft=desk.draft(c);
    const slot=(role:'first'|'last')=>{
      const state=draft.frameState?.[role];
      if(state?.mode==='empty')return null;
      return draft.refs.find(r=>r.role===role)?.id??state?.assetId;
    };
    return [c.cutId??c.clip.cutId??c.key,{cut:c,first:slot('first'),last:slot('last'),still:desk.stills?.[c.key]}] as const;
  }));
  const result:PictureLink[]=[];
  function add(recordId:string|undefined,assetId:string|undefined,link:Omit<PictureLink,'id'|'row'|'number'|'asset'>){
    const asset=(assetId?assets.get(assetId):undefined)??byArt.get(recordId);
    const image=records.get(recordId??asset?.artId??'')??(assetId?linked.get(assetId)??records.get(assetId):undefined);
    if(!image&&!asset)return;
    result.push({...link,id:image?.row.id??asset!.id,row:image?.row,number:image?.number,asset});
  }
  // Before the workspace has loaded, show the scoped, effective receipts.
  // Once loaded, the projection owns coverage, including explicit removals.
  function addReceipt(row:ArtRecord){
    const spans=row.spans??row.sourceShot?.spans;
    add(row.id,row.linkedAssetId,{beatIds:row.beatIds??spans?.map(p=>p.beatId)??[],
      ranges:row.sequence?[row.sequence]:spans?absoluteSpans(beats,spans):[],
      use:'art',candidate:row.candidate,preferred:!row.candidate&&!!row.preferred});
  }
  if(!shots)for(const {row} of images)if(!row.candidate&&eligible(row))addReceipt(row);
  const windows=new Map<string,Pick<PictureLink,'shotId'|'groupId'|'beatIds'|'ranges'>[]>();
  const assigned=new Set<string>();
  for(const shot of shots??[]){
    const {groupId,shotId}=shot;
    const beatIds=[...new Set(shot.spans.map(p=>p.beatId))];
    for(const {cutId,ranges} of shot.cuts){
      if(!windows.has(cutId))windows.set(cutId,[]);
      windows.get(cutId)!.push({groupId,shotId,beatIds,ranges});
    }
    for(const item of shot.art){
      const window=shot.cuts.find(c=>c.ranges.some(r=>item.ranges.some(a=>a.startMs<r.endMs&&a.endMs>r.startMs)));
      // The live draft includes unsaved slot edits, empty slots and restored
      // automatic choices. Older projects may have only a map association.
      if(item.use!=='art'&&window){
        const id=cuts.get(window.cutId)?.[item.use];
        if(id===null||id&&id!==item.assetId&&id!==item.recordId&&assets.get(id)?.artId!==item.recordId)continue;
        assigned.add(window.cutId+':'+item.use);
      }
      add(item.recordId,item.assetId,{...item,groupId,shotId,beatIds,cutId:window?.cutId});
    }
  }
  for(const [key,video] of cuts){
    const {cut}=video;
    const {startMs,durationMs,beatIds}=cut.clip;
    const locations=windows.get(key)??[{beatIds,ranges:[{startMs,endMs:startMs+durationMs}]}];
    for(const use of ['first','last','still'] as const){
      const id=video[use];
      if(!id||assigned.has(key+':'+use))continue;
      for(const location of locations)add(undefined,id,{...location,cutId:cut.cutId??cut.clip.cutId,use,preferred:false});
    }
  }
  // Suggested windows are navigation only. Explicit roles and live slots win.
  const bound=new Set([...result.map(l=>l.id),...(shots??[]).flatMap(s=>s.art.map(a=>a.recordId))]);
  for(const {row} of images){
    if(!row.candidate||!eligible(row)||bound.has(row.id))continue;
    if(!shots){addReceipt(row);continue;}
    for(const {shot,spans} of suggestedTargets(row,beats,shots)){
      const ranges=beats.length?absoluteSpans(beats,spans):shot.ranges;
      const cut=shot.cuts.find(c=>c.ranges.some(r=>ranges.some(a=>a.startMs<r.endMs&&a.endMs>r.startMs)));
      add(row.id,row.linkedAssetId,{groupId:shot.groupId,shotId:shot.shotId,cutId:cut?.cutId,
        beatIds:[...new Set(spans.map(p=>p.beatId))],ranges,use:'art',candidate:true,preferred:false});
    }
  }
  return result.sort((a,b)=>rank(a)-rank(b));
}

export function inWindow(links:PictureLink[],window:Window){
  return links.flatMap(l=>{
    if(window.cutId&&l.cutId&&l.cutId!==window.cutId&&l.use!=='art'||!l.beatIds.some(id=>window.beatIds.includes(id)))return [];
    const ranges=l.ranges.filter(r=>overlaps(r,window)).map(r=>({
      startMs:Math.max(r.startMs,window.startMs),endMs:Math.min(r.endMs,window.startMs+window.durationMs),
    }));
    if(l.ranges.length&&!ranges.length)return [];
    return [{...l,ranges,cutId:window.cutId??l.cutId}];
  });
}

export function groupedPictures(links:PictureLink[]){
  const pictures=new Map<string,PictureLink[]>();
  for(const link of links){
    const list=pictures.get(link.id)??[];
    if(!list.some(l=>l.use===link.use))list.push(link);
    pictures.set(link.id,list);
  }
  return [...pictures.values()];
}

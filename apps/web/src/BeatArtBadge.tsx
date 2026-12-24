import React,{createContext,useContext} from 'react';
import {SavedImage} from './ComfyArt.tsx';
import {sessionArtUrl} from './artClient.ts';
import {assetUrl} from './assetClient.ts';
import type {ArtSource} from './useActArt.ts';
import type {ShotProjection} from '../../../packages/core/public/shot-projection.ts';
import type {ShotWorkspace} from './useShotWorkspace.ts';
import {shotDuration} from './ShotGroupBar.tsx';
import {groupedPictures,inWindow,useLabel,type PictureLink} from './shotPictures.ts';

type Props={
  links:PictureLink[];source:ArtSource;workspace:ShotWorkspace;
  open?:(id:string)=>void;preview?:(ids:string[])=>void;disabled?:boolean;
};
export const PictureContext=createContext<Props|undefined>(undefined);

export function ShotPictures({shot,label,close}:{
  shot:Parameters<typeof inWindow>[1];label?:string;close?:()=>void;
}){
  const props=useContext(PictureContext);
  if(!props)return null;
  const links=inWindow(props.links,shot);
  return <div className="sc-shot-pictures">
    {label&&<small>{label}</small>}
    {links.length?<BeatArtBadge {...props} links={links} close={close}/>:<small>暂无关联画面</small>}
  </div>;
}

export function BeatArtBadge({links,source,workspace,open,preview,disabled,close}:Props&{close?:()=>void}){
  function visit(item:PictureLink){
    const {shotId,groupId,cutId,use,ranges,row}=item;
    preview?.([]);close?.();
    if(!shotId&&!cutId&&row){open?.(row.id);return;}
    workspace.go({shotId,groupId,cutId,recordId:row?.id,atMs:ranges[0]?.startMs,
      role:use==='art'?undefined:use},use==='art'?'art':'video');
  }
  if(!links.length)return null;
  return <div className="sc-art-badges">
    {groupedPictures(links).map(items=>{
      const first=items[0]!;
      const {id,row,number,asset}=first;
      const name=number?'图 '+number:asset?.name??'素材图';
      const title=name+' · '+items.map(useLabel).join(' / ');
      return <div key={id} className="sc-art-badge" role="group" aria-label={title}
        onPointerEnter={()=>preview?.(first.beatIds)} onPointerLeave={()=>preview?.([])}
        onFocus={()=>preview?.(first.beatIds)} onBlur={()=>preview?.([])}>
        <button type="button" disabled={disabled} aria-label={'查看'+title} title={row?.title??asset?.name}
          onClick={()=>visit(first)}>
          {asset?<span className="sc-thumbnail"><img loading="lazy" src={assetUrl(asset.id)} alt={asset.name}/></span>:
            row&&<SavedImage url={sessionArtUrl(source.sessionId)} partition={source.partition} row={row} eager={false} thumbnail/>}
          <span>{name}</span>
        </button>
        <span className="sc-picture-roles">{items.map(item=>
          <button type="button" key={item.use} disabled={disabled} data-use={item.use}
            aria-label={'查看'+name+'的'+useLabel(item)} onClick={()=>visit(item)}>{useLabel(item)}</button>
        )}</span>
      </div>;
    })}
  </div>;
}

export function ShotPoints({shots,...props}:Props&{shots:ShotProjection[]}){
  const {go,activeShotId,label}=props.workspace;
  return <div className="sg-points" role="group" aria-label="细化子镜">
    {shots.map(s=>{
      const links=props.links.filter(l=>l.shotId===s.shotId);
      const gap=s.coverage.art.gaps.length>0,script=s.coverage.h3.gaps.length>0;
      const status=(script?'待编分镜':'已定稿')+' · '+(gap?'配图有缺口':'配图完整');
      const code=s.groupId?label(s.shotId):'未分组 · '+(s.ranges[0]!.startMs/1000)+'s';
      const ms=shotDuration(s.ranges);
      return <div className="sg-point" key={s.shotId}>
        <button aria-pressed={activeShotId===s.shotId} title={code+' · '+status}
          aria-label={code+' · '+ms/1000+' 秒 · '+status} disabled={props.disabled||!ms}
          onClick={()=>go({groupId:s.groupId,shotId:s.shotId,recordId:s.preferredArtId})}>
          {code}　{ms/1000}s　{!gap&&!script?'✓':links.length||s.coverage.h3.covered.length?'●':'○'}
        </button>
        <BeatArtBadge {...props} links={links}/>
      </div>;
    })}
  </div>;
}

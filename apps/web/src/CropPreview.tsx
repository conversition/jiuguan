import React,{useState} from 'react';
import type {Take} from '../../../packages/core/public/video.ts';

export function safeCrop(w:number,h:number,ratio:Take['ratio']){
  const aspect=ratio==='16:9'?16/9:ratio==='9:16'?9/16:1;
  const width=Math.min(w,h*aspect),height=Math.min(h,w/aspect);
  return {x:(w-width)/2,y:(h-height)/2,width,height};
}

// SVG and object-fit:contain use the same centred viewport, even on resize.
export function CropPreview({src,alt,ratio,onError}:{src:string;alt:string;onError?:()=>void;ratio:Take['ratio']}){
  const [size,measure]=useState<{src:string;w:number;h:number}>();
  const {w,h}=size?.src===src?size:{w:0,h:0};
  return <span className="va-crop" title={ratio+' 中心安全裁切区'}>
    <img loading="lazy" src={src} alt={alt} onError={onError}
      onLoad={({currentTarget:img})=>measure({src,w:img.naturalWidth,h:img.naturalHeight})}/>
    {!!w&&!!h&&<svg aria-hidden="true" viewBox={'0 0 '+w+' '+h}>
      <rect {...safeCrop(w,h,ratio)}
        vectorEffect="non-scaling-stroke" stroke="#8fffe4" strokeWidth="2" fill="none"/>
    </svg>}
  </span>;
}

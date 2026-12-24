import React,{useState} from 'react';
import {artDimensions,type CharacterVisualModule} from '../../../packages/core/public/art.ts';
import type {GroupEnvelope,StylePolicy} from '../../../packages/core/public/prompt-envelope.ts';
import type {ActArt} from './useActArt.ts';

export function pipelineLabel(style:NonNullable<ActArt['style']>){
  if(style.supportsCaption)return 'MOSS 双路 A/B（推荐）';
  if(style.pipeline==='moss')return 'MOSS 三阶段（SVG）';
  return style.pipeline==='pair'&&style.stages?.includes('anima')?'Krea2 + Anima 双采':'单阶段';
}

type Props={
  art:Pick<ActArt,'characters'|'styleId'|'library'|'sceneLock'>;
  value:GroupEnvelope;
  change:(next:GroupEnvelope)=>void;
  moving:boolean;
};

export function Measurement({title,value,placeholder,positive=false,change}:{
  title:string;value?:number;placeholder?:string;positive?:boolean;change:(n?:number)=>void;
}){
  return <label>{title}<input type="number" min={positive?0.001:undefined} step="any" placeholder={placeholder}
    value={value??''} onChange={e=>change(e.target.value===''?undefined:e.target.valueAsNumber)}/></label>;
}

// Keep the comma the user just typed; normalize only when leaving the field.
function Terms({title,values=[],change}:{title:string;values?:string[];change:(items:string[])=>void}){
  const [typing,setTyping]=useState<string>();
  return <label>{title}<textarea rows={2} placeholder="用逗号或换行分隔" value={typing??values.join(', ')}
    onBlur={()=>setTyping(undefined)} onChange={e=>{
      setTyping(e.target.value);
      change(e.target.value.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean));
    }}/></label>;
}

export function AddEntity({title,taken,add}:{title:string;taken:string[];add:(name:string)=>void}){
  const [text,input]=useState('');
  const name=text.trim(),duplicate=taken.includes(name);
  function submit(){
    if(!name||duplicate)return;
    add(name);
    input('');
  }
  return <div className="se-add">
    <input aria-label={title+'名称'} placeholder={title+'名称'} value={text} onChange={e=>input(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();submit();}}}/>
    <button type="button" disabled={!name||duplicate} onClick={submit}>{duplicate?'已添加':'＋ '+title}</button>
  </div>;
}

function newActor(name:string):CharacterVisualModule{
  return {id:name,name,aliases:[],role:'main',confirmed:false,enabled:true,slot:'auto',
    danbooruTag:'',featureTags:[],kreaAppearance:'',slots:{}};
}

const sizes=Object.values(artDimensions).map(([w,h])=>w+' × '+h);
export function GroupEnvelopeEditor({value,change,art,moving}:Props){
  const {stylePolicy:policy={mode:'clean'},set={},cast=[],camera={},canvas}=value;
  const styles=art.library?.styles??[];
  const current=styles.find(s=>s.id===(value.styleId||art.styleId));
  const size=canvas?canvas.width+' × '+canvas.height:'';
  const props=set.props??{},taken=[...Object.keys(props),...cast.flatMap(c=>[c.id,c.name])];
  const edit=(fields:Partial<GroupEnvelope>)=>change({...value,...fields});
  const scene=(fields:GroupEnvelope['set'])=>edit({set:{...set,...fields}});
  const optics=(fields:GroupEnvelope['camera'])=>edit({camera:{...camera,...fields}});
  const actor=(id:string,fields:Partial<CharacterVisualModule>)=>
    edit({cast:cast.map(c=>c.id===id?{...c,...fields}:c)});
  const track=camera.focusDistanceM;
  const points=Array.isArray(track)?track:track?[track]:[];
  function focus(values:number[]){optics({focusDistanceM:values.length>1?values:values[0]});}
  const lock=art.sceneLock;
  return <>
    <label>画风卡<select value={value.styleId??''} onChange={e=>edit({styleId:e.target.value||undefined})}>
      <option value="">跟随配图页{!value.styleId&&current?' · '+current.name:''}</option>
      {value.styleId&&!current&&<option value={value.styleId}>{value.styleId} · 未载入</option>}
      {styles.map(s=><option key={s.id} value={s.id}>{pipelineLabel(s)} · {s.name}</option>)}
    </select></label>
    <div className="se-grid">
      <label>画风净化<select value={policy.mode} onChange={e=>edit({stylePolicy:{...policy,mode:e.target.value as StylePolicy['mode']}})}>
        <option value="clean">仅画风（默认）</option>
        <option value="original">完整沿用原配方</option>
        <option value="custom">自定义保留与排除</option>
      </select></label>
      <label>画幅<select value={size} onChange={e=>{
        const [width,height]=e.target.value.split(' × ').map(Number);
        edit({canvas:width?{width,height}:undefined});
      }}>
        <option value="">按配方</option>
        {size&&!sizes.includes(size)&&<option>{size}</option>}
        {sizes.map(s=><option key={s}>{s}</option>)}
      </select></label>
    </div>
    {policy.mode==='custom'&&<div className="se-grid">
      <Terms title="保留词" values={policy.preservedTerms} change={preservedTerms=>edit({stylePolicy:{...policy,preservedTerms}})}/>
      <Terms title="排除词" values={policy.excludedTerms} change={excludedTerms=>edit({stylePolicy:{...policy,excludedTerms}})}/>
    </div>}
    <details className="se-sub">
      <summary>画风触发词与写作精度</summary>
      <label>附加画风词<textarea rows={2} value={value.styleTrigger??value.style_trigger??''}
        onChange={e=>edit({styleTrigger:e.target.value})}/></label>
      <label>编译精度<select value={value.precision??'fine'} onChange={e=>edit({precision:e.target.value as GroupEnvelope['precision']})}>
        <option value="fine">精细导演</option><option value="quick">快速</option>
      </select></label>
    </details>
    <div className="se-heading"><strong>共享片场</strong>
      {(lock.roomShell||lock.lightRig||lock.anchorProps||lock.avoidDrift)&&<button type="button" onClick={()=>scene({
        roomShell:lock.roomShell||set.roomShell,lightRig:lock.lightRig||set.lightRig,anchorProps:lock.anchorProps||set.anchorProps,
        avoidDrift:lock.avoidDrift||set.avoidDrift,
      })}>带入本场片场锁</button>}
    </div>
    <label>空间壳<textarea rows={2} value={set.roomShell??''} placeholder="狭长出租屋" onChange={e=>scene({roomShell:e.target.value})}/></label>
    <div className="se-grid">
      <label>门的位置<input value={set.doorDirection??''} onChange={e=>scene({doorDirection:e.target.value})}/></label>
      <label>窗的位置<input value={set.windowDirection??''} onChange={e=>scene({windowDirection:e.target.value})}/></label>
    </div>
    <label>冷暖主辅光<textarea rows={2} placeholder="左侧冷月光，桌面暖台灯" value={set.lightRig??''} onChange={e=>scene({lightRig:e.target.value})}/></label>
    <div className="se-grid">
      <Measurement title="灯温（K）" positive value={set.lampTemperatureK} change={lampTemperatureK=>scene({lampTemperatureK})}/>
      <Measurement title="主辅光档差" value={set.contrastStops} change={contrastStops=>scene({contrastStops})}/>
    </div>
    <label>陈设位置<input value={set.anchorProps??''} onChange={e=>scene({anchorProps:e.target.value})}/></label>
    <label>反漂移排除（负向）<textarea rows={2} value={set.avoidDrift??''} onChange={e=>scene({avoidDrift:e.target.value})}/></label>
    <div className="se-heading"><strong>固定道具 · {Object.keys(props).length}</strong><small>在下方分配主次</small></div>
    {Object.entries(props).map(([id,prop])=><div key={id} className="se-asset">
      <div className="se-heading"><b>{prop.name||id}</b>
        <button type="button" onClick={()=>{const next={...props};delete next[id];scene({props:next});}}>移出片场</button></div>
      <div className="se-grid">
        <label>固定位置<input value={prop.position??''} onChange={e=>scene({props:{...props,[id]:{...prop,position:e.target.value}}})}/></label>
        <label>材质<input value={prop.material??''} onChange={e=>scene({props:{...props,[id]:{...prop,material:e.target.value}}})}/></label>
      </div>
    </div>)}
    <AddEntity title="道具" taken={taken} add={name=>scene({props:{...props,[name]:{name}}})}/>
    <details className="se-sub">
      <summary>角色基准造型 · {cast.length}</summary>
      {cast.map(c=><div key={c.id} className="se-asset">
        <div className="se-heading"><b>{c.name}</b>
          <button type="button" onClick={()=>edit({cast:cast.filter(x=>x.id!==c.id)})}>移出本组</button></div>
        <label>基准造型（英文）<textarea rows={2} value={c.kreaAppearance} onChange={e=>actor(c.id,{kreaAppearance:e.target.value})}/></label>
        <div className="se-grid">
          {(['hair','eyes','outfit','accessories'] as const).map((k,i)=><label key={k}>{['发型','眼睛','服装','配饰'][i]}
            <input value={c.slots[k]??''} onChange={e=>actor(c.id,{slots:{...c.slots,[k]:e.target.value}})}/></label>)}
        </div>
        <Terms title="特征标签" values={c.featureTags} change={featureTags=>actor(c.id,{featureTags})}/>
      </div>)}
      {art.characters.length>0&&<label>带入角色模块<select value="" onChange={e=>{
        const selected=art.characters.find(c=>c.id===e.target.value);
        if(selected)edit({cast:[...cast,selected]});
      }}><option value="">选择角色…</option>{art.characters.map(c=><option key={c.id} disabled={taken.includes(c.id)||taken.includes(c.name)}
        value={c.id}>{c.name}</option>)}</select></label>}
      <AddEntity title="角色" taken={taken} add={name=>edit({cast:[...cast,newActor(name)]})}/>
    </details>
    <div className="se-heading"><strong>摄影轴线与移焦</strong>
      <button type="button" onClick={()=>optics({lensMm:50,movement:'dolly-in'})}>50 mm 同轴推进</button></div>
    <label>轴线<input value={camera.axis??''} placeholder="沿桌边向窗台" onChange={e=>optics({axis:e.target.value})}/></label>
    <div className="se-grid">
      <label>运镜<select value={camera.movement??''} onChange={e=>optics({movement:e.target.value||undefined})}>
        <option value="">按组模式{moving?' · 缓推':''}</option>
        <option value="dolly-in">同轴推进</option><option value="hold">固定机位</option>
        <option value="rack-focus">移焦</option><option value="pan">平摇</option><option value="pull-out">拉远</option>
      </select></label>
      <Measurement title="固定焦段（mm）" positive placeholder="50" value={camera.lensMm} change={lensMm=>optics({lensMm})}/>
    </div>
    <label>对焦距离（米）</label>
    <div className="se-track">
      {points.map((n,i)=><React.Fragment key={i}>
        {i>0&&<span>→</span>}<input type="number" min="0.001" step="any" value={Number.isFinite(n)?n:''} aria-label={'第 '+(i+1)+' 个距离点（米）'}
          onChange={e=>focus(points.map((v,j)=>i===j?e.target.valueAsNumber:v))}/>
      </React.Fragment>)}
      <button type="button" onClick={()=>focus([...points,(points.at(-1)||0)+1])}>＋ 距离点</button>
      {points.length>0&&<button type="button" onClick={()=>focus(points.slice(0,-1))}>减去末点</button>}
    </div>
    <small>{points.length>1?'按镜序插值，焦段保持独立。':points.length?'固定对焦距离。':'多个距离点可在组内依次移焦。'}</small>
  </>;
}

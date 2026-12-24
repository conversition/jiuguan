import React from 'react';
import {presenceCharacter,type GroupEnvelope,type Presence,type ShotDelta} from '../../../packages/core/public/prompt-envelope.ts';
import {AddEntity,Measurement} from './GroupEnvelopeEditor.tsx';
import {assignRole,entities,roles} from './shotEdits.ts';

const captions={primary:'★ 主视觉',secondary:'○ 次陪衬',background:'× 降权虚化',offscreen:'× 未入画'};
const channels:Record<string,string>={positive:'Krea2 正向',negative:'负向',anima:'Anima 标签',moss:'MOSS 构图',h3:'H3 分镜'};

export function ShotFocusEditor({value,envelope,change}:{
  value:ShotDelta;envelope:GroupEnvelope;change:(next:ShotDelta)=>void;
}){
  const rows=entities(envelope,value);
  const edit=(patch:Partial<ShotDelta>)=>change({...value,...patch});
  function arrange(presence:Presence[]){
    edit({presence,primary:presence.find(p=>p.role==='primary')?.entityId});
  }
  const castMember=(row:Presence)=>presenceCharacter(envelope.cast,row.entityId);
  function preset(role:'offscreen'|'background'|'primary',id?:string){
    const next=id?assignRole(rows,id,role):rows.map(r=>castMember(r)?{...r,role,...roles[role]}:r);
    const prop=next.find(r=>r.role==='secondary'&&!castMember(r));
    arrange(prop&&!next.some(r=>r.role==='primary')?assignRole(next,prop.entityId,'primary'):next);
  }
  const patchRow=(id:string,patch:Partial<Presence>)=>arrange(rows.map(r=>r.entityId===id?{...r,...patch}:r));
  const manual=value.manualOverrides??{};
  const inputs={...channels};
  for(const [key,text] of Object.entries(manual))if(typeof text==='string'&&!(key in channels))inputs[key]=key;
  function write(key:string,text:string){
    const overrides={...manual};
    if(text)overrides[key]=text;
    else delete overrides[key];
    edit({manualOverrides:Object.keys(overrides).length?overrides:undefined});
  }
  return <>
    <button type="button" onClick={()=>preset('offscreen')}>无人空镜</button>
    {rows.length===0&&<small>从上方添加共享道具或角色，也可直接添加本镜实体。</small>}
    {rows.map(row=>{
      const {entityId:id,role}=row;
      const prop=envelope.set?.props?.[id];
      const actor=castMember(row);
      const label=prop?.name||actor?.name||id;
      return <div key={id} className="se-entity" data-role={role}>
        <div className="se-heading">
          <b>{label}</b>
          <select value={role} aria-label={label+' · 主次关系'}
            onChange={e=>arrange(assignRole(rows,id,e.target.value as Presence['role']))}>
            {(Object.keys(captions) as Presence['role'][]).map(key=><option key={key} value={key}>{captions[key]}</option>)}
          </select>
          {actor&&<>
            <button type="button" onClick={()=>preset('background',id)}>剪影·步入显露</button>
            <button type="button" onClick={()=>preset('primary',id)}>清晰人物</button>
          </>}
        </div>
        <details className="se-attributes">
          <summary>{actor||prop?'来自组包裹':'本镜新增'}{row.position||prop?.position?' · '+(row.position||prop?.position):''}
            {prop?.material?' · '+prop.material:''}{row.action?' · '+row.action:''}</summary>
          {role!=='offscreen'&&<>
            <div className="se-grid">
              <label>焦点<select value={row.focus} onChange={e=>patchRow(id,{focus:e.target.value as Presence['focus']})}>
                <option value="sharp">清晰</option><option value="soft">浅虚</option><option value="defocused">失焦</option>
              </select></label>
              <label>细节<select value={row.detail} onChange={e=>patchRow(id,{detail:e.target.value as Presence['detail']})}>
                <option value="full">完整</option><option value="recognizable">可辨</option><option value="silhouette">剪影</option>
              </select></label>
              <label>画面位置<input value={row.position??''} placeholder={prop?.position||'跟随片场'}
                onChange={e=>patchRow(id,{position:e.target.value||undefined})}/></label>
              <label>动作<input value={row.action??''} onChange={e=>patchRow(id,{action:e.target.value})}/></label>
            </div>
            {actor&&<label>视线<input value={row.gaze??''} onChange={e=>patchRow(id,{gaze:e.target.value})}/></label>}
          </>}
          {!actor&&!prop&&<button type="button" onClick={()=>arrange(rows.filter(r=>r!==row))}>移除本镜实体</button>}
        </details>
      </div>;
    })}
    <AddEntity title="本镜实体" taken={rows.map(r=>r.entityId)} add={entityId=>{
      const role=rows.some(r=>r.role==='primary')?'secondary':'primary';
      arrange([...rows,{entityId,role,...roles[role]}]);
    }}/>
    <label>本段动作<textarea rows={2} value={value.action??''} placeholder="摆杆向左，接近最高点"
      onChange={e=>edit({action:e.target.value})}/></label>
    <label>构图微调<input list="shot-framing" value={value.framing??''} placeholder="前景特写" onChange={e=>edit({framing:e.target.value})}/></label>
    <datalist id="shot-framing">
      {['extreme close-up','close-up','medium shot','wide shot'].map(s=><option key={s} value={s}/>)}
    </datalist>
    {value.videoPrompt!==undefined&&<label>视频回写 · 待绘画面说明
      <textarea rows={3} value={value.videoPrompt} onChange={e=>edit({videoPrompt:e.target.value})}/>
      <button type="button" onClick={()=>edit({videoPrompt:undefined})}>移除画面说明</button>
    </label>}
    <details className="se-sub">
      <summary>本镜独立摄影参数{value.focalLengthMm||value.focusDistanceM||value.exposureDelta!==undefined?' · 已调整':''}</summary>
      <div className="se-grid">
        <Measurement title="焦段（mm）" positive value={value.focalLengthMm} placeholder={String(envelope.camera?.lensMm??50)}
          change={focalLengthMm=>edit({focalLengthMm})}/>
        <Measurement title="对焦距离（米）" positive value={value.focusDistanceM} placeholder="跟随组轨迹"
          change={focusDistanceM=>edit({focusDistanceM})}/>
        <Measurement title="曝光补偿（档）" value={value.exposureDelta} placeholder="0" change={exposureDelta=>edit({exposureDelta})}/>
      </div>
    </details>
    <details className="se-sub">
      <summary>本段手改保留 · {Object.keys(manual).length} 项</summary>
      <small>填写后整路覆盖自动稿，清空恢复跟随。顺改不会擦除手写内容。</small>
      {Object.entries(inputs).map(([key,title])=><label key={key}>{title}
        <textarea rows={key==='positive'||key==='h3'?4:2} placeholder="沿用编译稿"
          value={typeof manual[key]==='string'?manual[key]:''} onChange={e=>write(key,e.target.value)}/></label>)}
    </details>
  </>;
}

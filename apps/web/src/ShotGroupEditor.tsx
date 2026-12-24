import React,{useState} from 'react';
import type {ActArt} from './useActArt.ts';
import {GroupEnvelopeEditor} from './GroupEnvelopeEditor.tsx';
import {ShotFocusEditor} from './ShotFocusEditor.tsx';
import {removeDeparted,shotCompileBody,shotEdit,type ApplyScope,type ShotDraft,type ShotEdit} from './shotEdits.ts';
import {useShots} from './useShotWorkspace.ts';
import './shot-editors.css';

type Props={art:Pick<ActArt,'source'|'characters'|'styleId'|'library'|'sceneLock'>};
type Preview=Awaited<ReturnType<ReturnType<typeof useShots>['compile']>>;
const categories:Record<string,string>={styleId:'画风卡',styleTrigger:'画风词',style_trigger:'画风词',stylePolicy:'净化策略',
  canvas:'画幅',precision:'精度',camera:'摄影参数',cast:'造型',set:'片场'};

export function ShotGroupEditor({art}:Props){
  const {sessionId,partition,messageId,sourceDigest,revision}=art.source;
  return <Editor key={JSON.stringify([sessionId,partition,messageId,sourceDigest,revision])} art={art}/>;
}

function RenameGroup({id,title}:{id:string;title:string}){
  const {patch,busy}=useShots();
  const [text,input]=useState<string>();
  if(text===undefined)return <button type="button" onClick={()=>input(title)}>改名</button>;
  const rename=async()=>{
    if(await patch(id,{action:'update',title:text.trim()}))input(undefined);
  };
  return <div className="se-add">
    <input aria-label="组名称" value={text} disabled={busy} onChange={e=>input(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&text.trim())void rename();}}/>
    <button type="button" disabled={busy||!text.trim()} onClick={()=>void rename()}>保存组名</button>
    <button type="button" onClick={()=>input(undefined)}>取消</button>
  </div>;
}

function Editor({art}:Props){
  const {groups,activeGroup:group,activeShotId,projection,busy,go,compile,label}=useShots();
  const [drafts,setDrafts]=useState<Record<string,ShotDraft>>({});
  const [result,preview]=useState<Preview>();
  const shot=group?.shots.find(item=>item.shotId===activeShotId);
  if(!group||!shot)return null;
  const {shotId}=shot;
  const draft=drafts[shotId];
  const edit=shotEdit(group,shot,draft);
  const {envelope,delta}=edit;
  const update=(next:ShotEdit)=>setDrafts({...drafts,[shotId]:{base:shotEdit(group,shot),edit:next}});
  function reset(){
    setDrafts(all=>{
      if(all[shotId]!==draft)return all;
      const next={...all};
      delete next[shotId];
      return next;
    });
  }
  const save=async(scope:ApplyScope)=>{
    const response=await compile(shotCompileBody(group,shot,edit,scope));
    if(response){preview(response);reset();}
  };
  const distance=envelope.camera?.focusDistanceM;
  const invalid=[envelope.set?.lampTemperatureK,envelope.camera?.lensMm,delta.focalLengthMm,delta.focusDistanceM,
    ...(Array.isArray(distance)?distance:[distance])].some(n=>n!==undefined&&!(n>0));
  const shown=result?.group.groupId===group.groupId&&result.group.revision===group.revision?result:undefined;
  const compiled=shown?.compiled.find(c=>c.shotId===shotId);
  const rendered=projection?.shots.some(p=>p.shotId===shotId&&p.art.some(a=>a.use==='art'));
  const local=Object.keys(shot.delta.envelope??{}).map(key=>categories[key]??key).join('、');
  return <section className="se-panel" aria-label="组包裹与子镜细化">
    <div className="se-nav">
      <div className="se-heading">
        <select aria-label="切换镜头组" value={group.groupId} onChange={e=>go({groupId:e.target.value})}>
          {groups.map(g=><option key={g.groupId} value={g.groupId}>G{String(g.order+1).padStart(2,'0')} · {g.title}</option>)}
        </select>
        <RenameGroup key={group.groupId} id={group.groupId} title={group.title}/>
      </div>
      <div className="se-points" role="group" aria-label="组内子镜">
        {group.shots.map(s=><button type="button" key={s.shotId} aria-pressed={s===shot}
          title={label(s.shotId)+(drafts[s.shotId]?' · 待应用':'')} onClick={()=>go({groupId:group.groupId,shotId:s.shotId})}>
          {label(s.shotId).split('/').at(-1)?.trim()}{drafts[s.shotId]?' •':''}</button>)}
      </div>
      <small>{label(shotId)} · {group.mode==='single'?'一镜一组':group.mode==='move'?'连镜推进':'组内切镜'}
        {rendered?' · 已出图，保留原图':''}</small>
    </div>
    <fieldset key={shotId} disabled={busy}>
      <details className="se-layer" open>
        <summary>① 外层包裹 <small>{local?'含本镜调整':'一组共享'}</small></summary>
        {local&&<div className="se-heading">
          <small>本镜覆盖 · {local}</small>
          {!draft&&<button type="button" onClick={()=>void save('inherit')}>恢复组包裹</button>}
        </div>}
        <GroupEnvelopeEditor value={envelope} art={art} moving={group.mode==='move'}
          change={next=>update({envelope:next,delta:removeDeparted(envelope,next,delta)})}/>
        <div className="se-actions">
          <button type="button" disabled={invalid} onClick={()=>void save('shot')}>仅本镜</button>
          <button type="button" disabled={invalid} onClick={()=>void save('following')}>本镜及后续</button>
          <button className="sc-primary" type="button" disabled={invalid} onClick={()=>void save('group')}>应用整组（零 AI 同步未出图）</button>
          <button type="button" title="将本镜已有的外层调整也写入本组，保留各镜动作、构图和手改词"
            disabled={invalid} onClick={()=>void save('promote')}>以此镜修正本组片场</button>
        </div>
        <small>范围只影响外层。本段细化随同保存，仅在本镜生效。</small>
      </details>
      <details className="se-layer" open>
        <summary>② 段落 / 子镜细化 <small>{label(shotId)}</small></summary>
        <ShotFocusEditor value={delta} envelope={envelope} change={next=>update({envelope,delta:next})}/>
      </details>
      <div className="se-save">
        <small role="status">{invalid?'焦段、距离和色温需大于零。':draft?'有修改待应用':'零 AI · 不提交绘制'}</small>
        {draft&&<button type="button" onClick={reset}>还原</button>}
        <button type="button" className="sc-primary" disabled={invalid} onClick={()=>void save('shot')}>保存本镜并编译</button>
      </div>
    </fieldset>
    {compiled&&<details className="se-preview">
      <summary>{draft?'上次编译稿':'查看编译稿'} · {label(shotId)}</summary>
      {compiled.warnings.map((w,i)=><p className="sc-invalid" key={i}>{w}</p>)}
      {Object.entries({'Krea2':compiled.prompts.positive,'Anima':compiled.prompts.anima,'MOSS':compiled.prompts.layout?.moss,
        'H3':compiled.h3,'负向':compiled.prompts.negative}).map(([name,value])=>value&&<details key={name}>
          <summary>{name}</summary><p>{value}</p>
        </details>)}
    </details>}
    {!!shot.fragments?.some(f=>f.manual)&&<details className="se-preview">
      <summary>已保留的手改句</summary>
      {shot.fragments.filter(f=>f.manual).map(f=><p key={f.id}><strong>{f.id}</strong>　{f.text}</p>)}
    </details>}
  </section>;
}

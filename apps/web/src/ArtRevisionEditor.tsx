import React,{useState,useRef,useEffect} from 'react';
import {type MossOptions,promptLimits,type ArtRecord,type ArtPromptSet,type RevisionPreview} from '../../../packages/core/public/art.ts';
import {artError,lostArtPlan,request} from './artClient.ts';

export type RevisionReference={
  key:string;label:string;recordId?:string;
  prompts?:{title?:string;positive:string;negative?:string;anima?:string}&Partial<ArtPromptSet['layout']>;
};
type Props={options?:MossOptions;url:string;disabled:boolean;prompts:ArtPromptSet&Partial<NonNullable<ArtPromptSet['layout']>>;references?:RevisionReference[]}&(
  | {row:ArtRecord;refresh:()=>void}
  | {renew:(value:RevisionPreview)=>void;expired:()=>void;planId:string;frameId:string;previousProposalId?:string;
      directFallback?:{title?:string;canvas?:{width:number;height:number};stale?:boolean};apply:(result:RevisionPreview)=>void}
);

/** Manual fields live alongside the editor so both workflows share the same text. */
export function ArtRevisionEditor(props:Props){
  const {url,prompts:{positive,negative,anima},references=[]}=props;
  const {moss,boxes}=props.prompts.layout??props.prompts;
  const row='row' in props?props.row:undefined;
  const target='row' in props?{recordId:props.row.id}:{planId:props.planId,frameId:props.frameId,previousProposalId:props.previousProposalId};
  const [instruction,write]=useState('');
  const [refKey,setRefKey]=useState('');
  const [visionRefinement,look]=useState(false);
  const [localProbe,inspect]=useState(false);
  const [reuseMoss,keepMoss]=useState(false);
  const [reuseBase,retain]=useState(false);
  const [notice,report]=useState('');
  const [busy,wait]=useState(false);
  const [preview,show]=useState<{source:string;proposal:RevisionPreview}>();
  const pending=useRef<AbortController>();
  const identity=JSON.stringify([url,target,row?.bindingVersion]);
  useEffect(()=>{
    write('');setRefKey('');retain(false);look(false);inspect(false);keepMoss(!!row?.mossBase);report('');show(undefined);wait(false);
    return ()=>{pending.current?.abort();pending.current=undefined;};
  },[identity]);
  const reference=references.find(item=>item.key===refKey);
  const direct='planId' in props&&!!props.directFallback?.stale;
  const draft={url,target,positive,negative,anima,moss,boxes,options:props.options,reference,instruction,refKey,direct,reuseBase,reuseMoss,visionRefinement,localProbe};
  const source=JSON.stringify(draft);
  const proposal=preview?.source===source?preview.proposal:undefined;
  const disabled=props.disabled||busy;
  async function submit(action:'preview'|'render'|'adopt'|'restore'){
    if(disabled||pending.current||(action==='render'||action==='restore')&&!proposal)return;
    const c=pending.current=new AbortController();
    wait(true);report('');
    try{
      if(action==='preview'){
        show(undefined);
        const bodyBase=direct&&'planId' in props
          ? {direct:true,title:props.directFallback?.title,canvas:props.directFallback?.canvas}
          : target;
        const body={
          ...bodyBase,...props.options,moss,boxes,
          instruction:instruction.trim(),positive,negative,anima,reuseBase,reuseMoss,visionRefinement,localProbe,
          ...(reference?.recordId?{referenceRecordId:reference.recordId}:
            reference?.prompts?{referencePrompts:reference.prompts}:{}),
        };
        const result=await request<RevisionPreview>(url,c.signal,body);
        if(!c.signal.aborted){
          if('planId' in props&&!result.direct)props.renew(result);
          show({source,proposal:result});
        }
      }else if(action==='restore'){
        const result=await request<RevisionPreview>(url,c.signal,{...target,action,proposalId:proposal!.proposalId});
        if(!c.signal.aborted){
          write('');look(false);inspect(false);retain(false);keepMoss(false);
          show({source:JSON.stringify({...draft,instruction:'',reuseBase:false,reuseMoss:false,visionRefinement:false,localProbe:false}),proposal:result});
          report('已退回原设定与手改标签，可直接生成候选。');
        }
      }else if('row' in props){
        await request(url,c.signal,{...target,action,...(action==='render'?{...props.options,proposalId:proposal!.proposalId}:
          {expectedAdoptionVersion:row?.adoptionVersion??0})});
        if(!c.signal.aborted){
          props.refresh();
          show(undefined);write('');look(false);inspect(false);retain(false);keepMoss(!!row?.mossBase);
          report(action==='render'?(row?.frameRole?'已提交，请在视频首尾帧候选中手动选用。':row?.kind==='script'&&row.origin!=='single'?'已提交。出图后可从对应段落的「修订候选」打开新版并采用。':'候选已提交，请在配图记录中查看并采用。'):'已设为优先配图。');
        }
      }
    }catch(e){
      if(!c.signal.aborted){
        if(action==='adopt'&&'row' in props)props.refresh();
        if('planId' in props&&lostArtPlan(e))props.expired();
        report(artError(e));
      }
    }
    finally{if(pending.current===c){pending.current=undefined;wait(false);}}
  }
  const original=positive.split(/(?:\r?\n)+/);
  const manual=!!row&&(positive!==row.prompts?.positive||negative!==row.prompts?.negative||anima!==row.prompts?.anima);
  const status=proposal?proposal.visionStatus:row?.visionStatus;
  const diagnostic=proposal?.probe;
  return <details className="art-revision">
    <summary>AI 定向修订{row?.candidate?' · 候选版':''}</summary>
    {row&&!row.frameRole&&row.origin!=='single'&&row.bindingVersion!==-1&&(row.kind==='body'||!!row.beatIds?.length)&&
      <button type="button" disabled={disabled||row.preferred} onClick={()=>void submit('adopt')}>{row.preferred?'已设为优先':'采用当前图片为优先配图'}</button>}
    {!!references.length&&<label>参照镜头 / 已出图（可选）
      <select aria-label="参照镜头" disabled={disabled} value={refKey} onChange={e=>setRefKey(e.target.value)}>
        <option value="">仅按当前镜修改</option>
        {references.map(item=><option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
    </label>}
    <label>修改要求
      <textarea disabled={disabled} maxLength={promptLimits.instruction} value={instruction} placeholder="视线改向左边，袖口沾灰，其余保持原样" onChange={e=>write(e.target.value)}/>
    </label>
    {row?.hasImage&&<>
      <label><input type="checkbox" disabled={disabled} name="visionRefinement" checked={visionRefinement} onChange={e=>look(e.target.checked)}/>对照当前成图修订（主动看图）</label>
      <label><input type="checkbox" disabled={disabled} checked={localProbe} onChange={e=>inspect(e.target.checked)}/>本地明暗诊断（仅本机统计）</label>
    </>}
    {status&&<small role="status">视觉核验 · {({verified:'已核验',conflict:'有冲突',unsupported:'当前模型不支持视觉识别',skipped:'已跳过'})[status]}</small>}
    {(proposal??row)?.visionConflicts?.map((reason,i)=><small role="alert" key={i}>{reason}</small>)}
    {diagnostic&&<small>平均明度 {diagnostic.mean.toFixed(2)} · 暗部 {(100*diagnostic.dark).toFixed(1)}% · 近白 {(100*diagnostic.nw).toFixed(1)}% · {diagnostic.labels.join('、')||'无明显曝光异常'}</small>}
    {row?.mossBase&&<label><input type="checkbox" name="reuseMoss" disabled={disabled} checked={reuseMoss} onChange={e=>{keepMoss(e.target.checked);if(e.target.checked)retain(false);}}/>保留 MOSS 构图，重跑 {props.options?.mossRoute==='A'?'Anima':'Krea2 + Anima'}</label>}
    {row?.base&&props.options?.mossRoute!=='A'&&<label><input type="checkbox" disabled={disabled} name="reuseBase" checked={reuseBase} onChange={e=>{retain(e.target.checked);if(e.target.checked)keepMoss(false);}}/>保留底图，仅重跑 Anima</label>}
    {row?.mossBase&&<small>修改构图、步数或预设将全重绘。{props.options?.mossRoute==='A'?'A 路线跳过 Krea2。':'仅改 Anima 降噪时优先复用 Krea2 底图。'}</small>}
    {reuseBase&&!row?.mossBase&&<small>本次只应用 Anima 标签和负向词。Krea2 正向与导演调整保存在候选中，下次全重绘生效。</small>}
    <small>{visionRefinement?'预览会发送压缩成图给当前视觉模型。':'预览不发送图片。'}预览不会提交出图。</small>
    <button type="button" disabled={disabled||(!manual&&!instruction.trim()&&!reference&&!visionRefinement&&!localProbe&&!reuseMoss&&!reuseBase)} onClick={()=>void submit('preview')}>
      {visionRefinement?'预览看图修订':reference&&!instruction.trim()?'按参考镜预览改写':localProbe&&!instruction.trim()?'查看本地诊断':manual&&!instruction.trim()?'预览手动改词':'预览 AI 改写'}
    </button>
    {busy&&<small role="status">正在处理…</small>}
    {notice&&<small role="status">{notice}</small>}
    {proposal&&<section>
      {!!proposal.continuityWarnings?.length&&<aside role="alert">
        <strong>跨镜连续性提醒</strong>
        {proposal.continuityWarnings.map((warning,i)=><p key={i}>{warning}</p>)}
        <small>此次只修改当前镜，请核对同序列其他镜的服装、道具、站位与主光。</small>
      </aside>}
      {proposal.changes.map((change,i)=><p key={i}>{change}</p>)}
      {proposal.prompts.positive.split(/(?:\r?\n)+/).map((text,i)=>text!==original[i]&&<details key={i}>
        <summary>正向第 {i+1} 段改动</summary>
        <pre><del>{original[i]}</del></pre><pre><ins>{text}</ins></pre>
      </details>)}
      {proposal.prompts.anima&&<pre>Anima · {proposal.prompts.anima}</pre>}
      {proposal.prompts.negative!==negative&&<pre>负向 · {proposal.prompts.negative}</pre>}
      {proposal.prompts.layout&&<details open={proposal.prompts.layout.moss!==moss}>
        <summary>MOSS 构图 · {proposal.reuseMoss||proposal.reuseBase?'沿用底图':'本次生效'}</summary>
        <pre>修订前 · {moss}</pre><pre>修订后 · {proposal.prompts.layout.moss}</pre>
      </details>}
      <small>本次生效 · {proposal.effectScope.immediate.join('、')||'无'}</small>
      {!!proposal.effectScope.deferred.length&&<small>下次全重绘生效 · {proposal.effectScope.deferred.join('、')}</small>}
      {proposal.warnings.map((warning,i)=><small role="alert" key={i}>{warning}</small>)}
      {visionRefinement&&<button type="button" disabled={disabled} onClick={()=>void submit('restore')}>退回原设定与手改标签</button>}
      {'row' in props?<button type="button" disabled={disabled} onClick={()=>void submit('render')}>
        {proposal.visionStatus==='verified'?'采纳纠偏 · ':''}{proposal.reuseMoss?'保留 MOSS 生成候选':proposal.reuseBase?'仅重跑 Anima 生成候选':'全重绘生成候选'}
      </button>:<button type="button" disabled={disabled} onClick={()=>{props.apply(proposal);show(undefined);write('');}}>应用到草稿</button>}
    </section>}
  </details>;
}

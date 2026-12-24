import React,{useEffect,useRef,useState} from 'react';
import {visionLimits,type ArtCharacterSessionState,type ArtRecord,type ArtVisionFeedbackCharacter,
  type ArtVisionFeedbackProposal,type SceneVisualMemo,type CharacterVisualModule} from '../../../packages/core/public/art.ts';
import {announceArt,request,visualUrl,requestVisionFeedback,listSceneMemos,saveSceneMemo,patchSceneMemo,
  deleteSceneMemo,promoteSceneMemoToWorldbook,type VisualScope} from './artClient.ts';

type Modules=ArtCharacterSessionState&{version:string};
type Run=(work:(signal:AbortSignal)=>Promise<string>)=>void;
const split=(s:string)=>s.split(/[,，]/).map(t=>t.trim()).filter(Boolean);
const fields={hair:'头发',eyes:'眼睛',build:'体型',outfit:'穿着',accessories:'配饰'} as const;

export function CharacterDiff({candidate,state,save}:{candidate:ArtVisionFeedbackCharacter;state:Modules;
  save:(next:CharacterVisualModule,sync:string[],commit:()=>void)=>void}){
  const [draft,set]=useState(candidate);
  const [sync,toggle]=useState(false);
  const [tags,edit]=useState(candidate.featureTags?.join(', ')??'');
  const original=state.modules.find(m=>m.id===draft.moduleId);
  function apply(){
    const base:CharacterVisualModule=original??{id:crypto.randomUUID(),name:draft.name,aliases:[],role:'supporting',
      confirmed:true,enabled:true,slot:'auto',danbooruTag:'',featureTags:[],slots:{},kreaAppearance:''};
    const slots=Object.fromEntries(Object.entries(draft.slots).filter(([,v])=>v?.trim()));
    save({...base,slots:{...base.slots,...slots},featureTags:tags.trim()?split(tags):base.featureTags,
      kreaAppearance:draft.kreaAppearance?.trim()||base.kreaAppearance},sync?Object.keys(slots):[],()=>set({...draft,moduleId:base.id}));
  }
  return <section>
    <label>{candidate.name} · 写入角色<select value={draft.moduleId??''} onChange={e=>set({...draft,moduleId:e.target.value})}>
      <option value="">新建为 {draft.name}</option>
      {state.modules.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}
    </select></label>
    <small>留空沿用原值。标签填写后替换原列表。</small>
    {(Object.keys(fields) as Array<keyof typeof fields>).map(k=><label key={k}>{fields[k]} · 原值 {original?.slots[k]||'无'}
      <input maxLength={visionLimits.slot} value={draft.slots[k]??''} onChange={e=>set({...draft,slots:{...draft.slots,[k]:e.target.value}})}/></label>)}
    <label>Krea 外貌 · 原值 {original?.kreaAppearance||'无'}<textarea maxLength={1200} value={draft.kreaAppearance??''}
      onChange={e=>set({...draft,kreaAppearance:e.target.value})}/></label>
    <label>特征标签 · 原值 {original?.featureTags.join(', ')||'无'}<input value={tags} onChange={e=>edit(e.target.value)}/></label>
    <label><input type="checkbox" disabled={!candidate.characterId} checked={sync} onChange={e=>toggle(e.target.checked)}/>同步公开体态字段到角色档案</label>
    <button type="button" onClick={apply}>应用角色外貌</button>
  </section>;
}

export function MemoEditor({scope,memo,proposal,artId,run,change}:{scope:VisualScope;memo?:SceneVisualMemo;
  proposal?:ArtVisionFeedbackProposal;artId?:string;run:Run;change:(m?:SceneVisualMemo)=>void}){
  const initial=memo??proposal!.scene;
  const [sceneLabel,label]=useState(initial.sceneLabel);
  const [content,edit]=useState(initial.content);
  const [isGlobal,global]=useState(!!memo?.isGlobal);
  const savedLore=memo?.lore??proposal?.lore;
  const [title,name]=useState(savedLore?.title??(sceneLabel||'视觉设定'));
  const [keys,keywords]=useState(savedLore?.keys.join(', ')??sceneLabel);
  const [archive,write]=useState(savedLore?.content);
  return <section>
    <h3>同场景视觉备忘 · {memo?(memo.active?'已启用':'已停用'):'待保存'}</h3>
    <label>本分区全局启用<input type="checkbox" checked={isGlobal} onChange={e=>global(e.target.checked)}/></label>
    <label>场景名（完全匹配，留空不注入）<input disabled={isGlobal} maxLength={80} value={sceneLabel} onChange={e=>label(e.target.value)}/></label>
    <label>布局、光线、道具和氛围<textarea rows={4} maxLength={1200} value={content} onChange={e=>edit(e.target.value)}/></label>
    <button type="button" disabled={!content.trim()} onClick={()=>run(async signal=>{
      const patch={sceneLabel:isGlobal?'':sceneLabel.trim(),content:content.trim(),isGlobal};
      change(memo?{...memo,...patch,...await patchSceneMemo(scope,memo.id,{...patch,expectedUpdated:memo.updated},signal)}
        :await saveSceneMemo(scope,{...patch,artId},signal));
      return '备忘已保存';
    })}>保存备忘</button>
    {memo&&<>
      <button type="button" onClick={()=>run(async signal=>{
        change({...memo,...await patchSceneMemo(scope,memo.id,{active:!memo.active,expectedUpdated:memo.updated},signal)});return memo.active?'已停用':'已启用';
      })}>{memo.active?'停用':'启用'}</button>
      <button type="button" onClick={()=>{if(window.confirm('删除此备忘？已归档的世界书条目会保留。'))run(async signal=>{
        await deleteSceneMemo(scope,memo.id,signal);change();return '备忘已删除';
      });}}>删除备忘</button>
    </>}
    <details><summary>可选归档世界书{memo?.promotedLoreUid?' · 已归档':''}</summary>
      <small>先保存备忘，再确认归档。世界书按关键词检索，不受场景开关限制。</small>
      <label>标题<input value={title} maxLength={80} onChange={e=>name(e.target.value)}/></label>
      <label>关键词（逗号分隔）<input value={keys} onChange={e=>keywords(e.target.value)}/></label>
      <label>公开内容<textarea value={archive??content} maxLength={1200} onChange={e=>write(e.target.value)}/></label>
      <button type="button" disabled={!memo||!title.trim()||!split(keys).length||!(archive??content).trim()} onClick={()=>memo&&run(async signal=>{
        const lore={title:title.trim(),keys:[...new Set(split(keys))],content:(archive??content).trim()};
        const receipt=await promoteSceneMemoToWorldbook(scope,memo.id,{...lore,expectedUpdated:memo.updated,expectedRevision:memo.revision},signal);
        change({...memo,lore,...receipt});
        return receipt.warning??'已归档到「视觉设定补充」';
      })}>{memo?.promotedLoreUid?'更新世界书':'归档到世界书'}</button>
    </details>
  </section>;
}

export function VisionFeedback({row,...scope}:VisualScope&{row?:ArtRecord}){
  const dialog=useRef<HTMLDialogElement>(null);
  const pending=useRef<AbortController>();
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  const [status,report]=useState('');
  const [proposal,review]=useState<ArtVisionFeedbackProposal>();
  const [state,set]=useState<Modules>();
  const [memos,list]=useState<SceneVisualMemo[]>([]);
  useEffect(()=>()=>pending.current?.abort(),[]);
  if(row&&(!row.hasImage||row.status!=='succeeded'))return null;
  const run:Run=async work=>{
    if(pending.current)return;
    const controller=pending.current=new AbortController();
    wait(true);fail('');report('');
    try{const message=await work(controller.signal);if(!controller.signal.aborted)report(message);}
    catch(e){if(!controller.signal.aborted)fail(e instanceof Error?e.message:'操作失败');}
    finally{if(pending.current===controller){pending.current=undefined;wait(false);}}
  };
  const url=visualUrl(scope,'modules');
  function cancel(){
    pending.current?.abort();
    pending.current=undefined;
    wait(false);
  }
  function open(){
    dialog.current?.showModal();
    list([]);review(undefined);set(undefined);
    run(async signal=>{
      if(!row){
        const all=await listSceneMemos(scope,signal);
        signal.throwIfAborted();
        list(all);return all.length?'最多使用最近更新的四条匹配备忘。':'暂无备忘，请从已完成的配图发起识图。';
      }
      const result=await requestVisionFeedback(scope,row.id,signal);
      const {modules,compositionMode,regexRules,version}=await request<Modules>(url,signal);
      signal.throwIfAborted();
      if(version!==result.version)throw Error('识图期间角色特征已更改，请重新识图。');
      set({modules,compositionMode,regexRules,version});review(result);
      return '请逐项确认。当前尚未写入任何设定。';
    });
  }
  return <>
    <button type="button" aria-haspopup="dialog" title={row?'将此图发送给当前视觉模型，识图后由你确认写入':undefined} onClick={open}>
      {row?'通过并识图补设定':'同场景视觉备忘'}</button>
    <dialog className="vision-review" ref={dialog} aria-label="视觉设定" onCancel={cancel}>
      <header><strong>{row?'识图补设定':'同场景视觉备忘'}</strong>
        <button type="button" onClick={()=>{cancel();dialog.current?.close();}}>关闭</button>
        {busy&&row&&!proposal&&<button type="button" onClick={cancel}>取消识图</button>}
        <div role="status">{busy?'处理中…':status}</div>{error&&<div role="alert">{error}</div>}
      </header>
      <fieldset disabled={busy}>
        {proposal&&state?<><h3>角色外貌差异</h3>
          {!proposal.characters.length&&<small>未发现可补充的外貌特征。</small>}
          {proposal.characters.map((c,i)=><CharacterDiff key={i} candidate={c} state={state} save={(next,fields,commit)=>run(async signal=>{
            const modules=state.modules.some(m=>m.id===next.id)?state.modules.map(m=>m.id===next.id?next:m):[...state.modules,next];
            const {synced,...saved}=await request<Modules&{synced?:{applied:number;skippedProtected:number}}>(url,signal,{...state,modules,
              syncVisuals:fields.length?{moduleId:next.id,fields,characterId:c.characterId,entityVersion:c.entityVersion}:undefined},'PUT');
            announceArt(scope.sessionId,scope.partition);
            signal.throwIfAborted();
            commit();set(saved);return '角色外貌已应用'+(synced===undefined?'':'，同步 '+synced.applied+' 项，跳过受保护字段 '+synced.skippedProtected+' 项。');
          })}/>)}
          <MemoEditor scope={scope} proposal={proposal} memo={memos[0]} artId={row?.id} run={run} change={m=>list(m?[m]:[])}/>
        </>:memos.map(m=><MemoEditor key={m.id} scope={scope} memo={m} run={run}
          change={next=>list(prev=>prev.flatMap(item=>{
            if(item.id===m.id)return next?[next]:[];
            // A successful promotion advances the shared book revision for every editor.
            return next?.revision&&next.revision!==m.revision?[{...item,revision:next.revision}]:[item];
          }))}/>)}
      </fieldset>
    </dialog>
  </>;
}

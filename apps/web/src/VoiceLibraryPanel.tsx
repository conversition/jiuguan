import React, {useEffect, useRef, useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceLibraryClient, type AsmrSource, type VoiceLibraryClient, type VoiceLibraryPage, type VoiceLibraryProfile, type VoiceLibrarySample, type VoiceProfileLanguageMode, type VoiceStoragePage,type VoiceStorageOverview,type RvcStoragePage,type TrainingStoragePage} from './voiceLibraryClient.ts';

function notifyLibraryChanged(){window.dispatchEvent(new CustomEvent('voice-library-changed'));}
const defaultClient = createVoiceLibraryClient(authFetch);
const labels: Record<string,string> = {neutral:'自然',excited:'兴奋',happy:'兴奋',sad:'悲伤',angry:'生气',normal:'正常',gentle:'温柔',whisper:'耳语',ready:'可用',trial:'试用（未验证）','needs-review':'待核对',rejected:'已排除',archived:'已归档'};
type CursorStack = Array<string | undefined>;
export function formatVoiceStorageBytes(bytes:number) {
  if(bytes<1024)return `${bytes} B`;
  const units=['KiB','MiB','GiB','TiB','PiB'];let amount=bytes/1024,index=0;
  while(amount>=1024&&index<units.length-1){amount/=1024;index++;}
  return `${Number(amount.toFixed(2))} ${units[index]}`;
}
export function voiceLibraryProfileStatus(profile:VoiceLibraryProfile) {
  if(profile.canRender===false)return '待准备';
  if(profile.isDraft)return profile.canRender===true?'可试用':'状态待确认';
  return '可用';
}

/** Library metadata edits create a new immutable sample revision. */
type Delivery='neutral'|'gentle'|'whisper'|'excited'|'sad'|'angry';
type LibraryProps={
  libraryRevision?:number;
  initialProfile?:VoiceLibraryProfile;
  client?:VoiceLibraryClient;
  onProfileDeleted?:(id:string)=>void;
  onProfileRenamed?:(profile:VoiceLibraryProfile)=>void;
  disabled?:boolean;
  onPage?:(profiles:VoiceLibraryProfile[])=>void;
  onUse?:(profile:VoiceLibraryProfile,firstOnly:boolean)=>void;
  onAssign?:(profile:VoiceLibraryProfile,characterId:string)=>void;
  cast?:Array<{id:string;name:string}>;
  trialReady?:boolean;
  rvcModels?:Array<{id:string;name?:string}>;
  selectedPackDelivery?:(id:string)=>Delivery|undefined;
  selectedPackRvcId?:(id:string)=>string|null|undefined;
  onSaveDelivery?:(id:string,delivery:Delivery)=>void|Promise<void>;
  onSetRvc?:(id:string,modelId:string)=>void|Promise<void>;
};
export function VoiceLibraryPanel({libraryRevision,initialProfile,client=defaultClient,onProfileDeleted,onProfileRenamed,onPage,onUse,onAssign,cast,trialReady,disabled,rvcModels=[],selectedPackDelivery,selectedPackRvcId,onSaveDelivery,onSetRvc}:LibraryProps) {
  const detail=useRef<HTMLElement|null>(null);
  const focusProfile=useRef(initialProfile?.id);
  const [input,setInput]=useState(''), [query,setQuery]=useState(''), [pages,setPages]=useState<CursorStack>([undefined]);
  const [list,setList]=useState<VoiceLibraryPage<VoiceLibraryProfile> | null>(null), [listError,setListError]=useState(''), [loading,setLoading]=useState(true);
  const [selected,setSelected]=useState<VoiceLibraryProfile | null>(initialProfile??null), [samplePages,setSamplePages]=useState<CursorStack>([undefined]);
  const pinned=useRef(selected);
  pinned.current=initialProfile?.id===selected?.id?selected:null;
  const [samples,setSamples]=useState<VoiceLibraryPage<VoiceLibrarySample> | null>(null), [sampleError,setSampleError]=useState(''), [sampleLoading,setSampleLoading]=useState(false);
  const [retouching,setRetouching]=useState(false);
  const viewAction=useRef(0);
  function resetSampleView(){
    viewAction.current++;audioAction.current++;clearAudio();
    setAudioUrl('');setSampleError('');setEditing(null);setDraft(null);setSamples(null);
    setSaving(false);setRetouching(false);
  }
  const [sources,setSources]=useState<AsmrSource[]>([]);
  const [showSamples,setShowSamples]=useState(!!initialProfile);
  const [audioUrl,setAudioUrl]=useState(''); const audioAction=useRef(0);
  const preview=useRef(''),player=useRef<HTMLAudioElement|null>(null);
  function stopPlayer(){
    const audio=player.current;
    if(audio){audio.pause();audio.removeAttribute('src');audio.load();}
  }
  // React clears DOM refs before passive unmount cleanups run.
  const attachPlayer=useRef((node:HTMLAudioElement|null)=>{
    if(!node)stopPlayer();
    player.current=node;
  }).current;
  function clearAudio(){
    stopPlayer();
    if(preview.current)URL.revokeObjectURL(preview.current);
    preview.current='';
  }
  const deleting=useRef(false);
  const [editing,setEditing]=useState<VoiceLibrarySample|null>(null),[draft,setDraft]=useState<VoiceLibrarySample|null>(null),[saving,setSaving]=useState(false),[sampleRefresh,setSampleRefresh]=useState(0);
  const [speakerConfirmed,setSpeakerConfirmed]=useState(false),[overlapConfirmed,setOverlapConfirmed]=useState(false);
  const [renaming,setRenaming]=useState(false),[profileName,setProfileName]=useState(''),[renameSaving,setRenameSaving]=useState(false),[renameError,setRenameError]=useState(''),[listRevision,setListRevision]=useState(0);
  const [languageMode,setLanguageMode]=useState<VoiceProfileLanguageMode|null>(null),[languageError,setLanguageError]=useState(''),[languageSaving,setLanguageSaving]=useState(false);
  const languageAction=useRef(0);
  const [storage,setStorage]=useState<VoiceStoragePage|null>(null),[storageError,setStorageError]=useState(''),[storageLoading,setStorageLoading]=useState(false),[storagePages,setStoragePages]=useState<CursorStack>([undefined]);
  const storageAction=useRef(0);
  const [overview,setOverview]=useState<VoiceStorageOverview|null>(null),[overviewError,setOverviewError]=useState(''),[overviewLoading,setOverviewLoading]=useState(false),[overviewPages,setOverviewPages]=useState<CursorStack>([undefined]);
  const overviewAction=useRef(0);
  const [rvcStorage,setRvcStorage]=useState<RvcStoragePage|null>(null),[rvcError,setRvcError]=useState(''),[rvcLoading,setRvcLoading]=useState(false),[rvcPages,setRvcPages]=useState<CursorStack>([undefined]);
  const [trainingStorage,setTrainingStorage]=useState<TrainingStoragePage|null>(null),[trainingError,setTrainingError]=useState(''),[trainingLoading,setTrainingLoading]=useState(false),[trainingPages,setTrainingPages]=useState<CursorStack>([undefined]);
  const rvcAction=useRef(0),trainingAction=useRef(0);
  const profileRevision=useRef(0);
  const renameTarget=useRef<VoiceLibraryProfile|null>(null);
  const [change,setChange]=useState<{id:string;patch:Partial<VoiceLibraryProfile>}|null>(null);
  const [changeError,setChangeError]=useState('');
  const locked=disabled||renameSaving||!!change;
  const pending=change?.id===selected?.id?change?.patch:undefined;
  async function saveSetting(id:string,patch:Partial<VoiceLibraryProfile>,save:()=>void|Promise<void>){
    if(locked)return;
    setChange({id,patch});setChangeError('');
    try{
      await save();notifyLibraryChanged();
      profileRevision.current++;
      const apply=(profile:VoiceLibraryProfile)=>profile.id===id?{...profile,...patch}:profile;
      setSelected(old=>old&&apply(old));
      setList(old=>old&&{...old,items:old.items.map(apply)});
    }catch(error){setChangeError(error instanceof Error?error.message:'档案保存失败');}
    finally{setChange(null);}
  }
  const overrideRvc=selected&&selectedPackRvcId?.(selected.id);
  const selectedRvc=pending&&'rvcModelId' in pending?pending.rvcModelId:overrideRvc===undefined?selected?.rvcModelId:overrideRvc;
  useEffect(()=>{
    if(!loading&&focusProfile.current&&focusProfile.current===selected?.id){
      detail.current?.focus({preventScroll:true});
      detail.current?.scrollIntoView?.({block:'start'});
      focusProfile.current=undefined;
    }
  },[selected?.id,loading]);
  useEffect(()=>()=>{viewAction.current++;audioAction.current++;storageAction.current++;},[]);
  useEffect(()=>()=>{languageAction.current++;},[]);
  useEffect(()=>()=>{overviewAction.current++;rvcAction.current++;trainingAction.current++;},[]);
  useEffect(()=>()=>clearAudio(),[]);
  useEffect(()=>{
    const request=new AbortController();
    let current=true,inFlight=false; setLoading(true); setListError(''); setList(null);
    const refresh=async()=>{if(inFlight)return;inFlight=true;
      const revision=profileRevision.current;
      try{
        const value=await client.profiles(query,pages.at(-1),request.signal);
        if(current&&revision===profileRevision.current){
          setList(value);setListError('');
          const pin=pinned.current;
          onPage?.(pin&&!value.items.some(item=>item.id===pin.id)?[pin,...value.items]:value.items);
          setSelected(old=>old?value.items.find(profile=>profile.id===old.id)??old:old);
        }
      }
      catch(error){if(current&&revision===profileRevision.current)setListError(error instanceof Error?error.message:'角色声音库暂不可用。');}
      finally{inFlight=false;if(current)setLoading(false);}};
    void refresh();const timer=setInterval(()=>void refresh(),5000);
    return()=>{current=false;clearInterval(timer);request.abort();};
  },[client,query,pages,listRevision,onPage,libraryRevision]);
  useEffect(()=>{
    if(!selected||!showSamples){setSamples(null);setSampleError('');setSampleLoading(false);return;}
    let current=true; setSampleLoading(true); setSampleError(''); setSamples(null);
    client.samples(selected.id,samplePages.at(-1)).then(value=>{if(current)setSamples(value);}).catch(error=>{if(current)setSampleError(error instanceof Error?error.message:'声音样本暂不可用。');}).finally(()=>{if(current)setSampleLoading(false);});
    return()=>{current=false;};
  },[client,selected?.id,showSamples,samplePages,sampleRefresh]);
  useEffect(()=>{
    let current=true;
    setSources([]);
    if(showSamples&&selected?.id.startsWith('voice_asmr_')){
      client.asmrCandidates(selected.id).then(items=>{if(current)setSources(items);})
        .catch(()=>{if(current)setSampleError('原声候选暂不可用。');});
    }
    return ()=>{current=false;};
  },[client,selected?.id,showSamples,sampleRefresh]);
  useEffect(()=>{const action=++languageAction.current;setLanguageMode(null);setLanguageError('');setLanguageSaving(false);if(!selected)return;
    client.languageMode(selected.id).then(mode=>{if(action===languageAction.current)setLanguageMode(mode);}).catch(error=>{if(action===languageAction.current)setLanguageError(error instanceof Error?error.message:'语言模式暂不可用。');});
    return()=>{languageAction.current++;};
  },[client,selected?.id]);
  const choose=(profile:VoiceLibraryProfile)=>{setChangeError('');resetSampleView();storageAction.current++;if(selected?.id!==profile.id)languageAction.current++;setStorage(null);setStorageError('');setStorageLoading(false);setStoragePages([undefined]);setSamplePages([undefined]);setShowSamples(profile.id.startsWith('voice_asmr_'));setSampleRefresh(n=>n+1);setRenaming(false);setRenameError('');setSelected(profile);};
  async function changeLanguageMode(next:VoiceProfileLanguageMode){if(!selected||!languageMode||languageSaving||next===languageMode)return;const action=languageAction.current,id=selected.id;setLanguageSaving(true);setLanguageError('');
    try{const mode=await client.setLanguageMode(id,next,languageMode);if(action===languageAction.current)setLanguageMode(mode);}
    catch(error){if(action===languageAction.current)setLanguageError(error instanceof Error?error.message:'语言模式保存失败。');}
    finally{if(action===languageAction.current)setLanguageSaving(false);}}
  async function loadStorage(cursor?:string,reset=false){if(!selected)return;const action=++storageAction.current;setStorageLoading(true);setStorageError('');
    try{const result=await client.storage(selected.id,cursor);if(action===storageAction.current){setStorage(result);if(reset)setStoragePages([undefined]);}}
    catch(error){if(action===storageAction.current)setStorageError(error instanceof Error?error.message:'空间统计暂不可用。');}
    finally{if(action===storageAction.current)setStorageLoading(false);}}
  async function loadOverview(cursor?:string,reset=false){const action=++overviewAction.current;setOverviewLoading(true);setOverviewError('');
    try{const result=await client.storageOverview(cursor);if(action===overviewAction.current){setOverview(result);if(reset)setOverviewPages([undefined]);}}
    catch(error){if(action===overviewAction.current)setOverviewError(error instanceof Error?error.message:'空间概览暂不可用。');}
    finally{if(action===overviewAction.current)setOverviewLoading(false);}}
  async function loadRvcStorage(cursor?:string,reset=false){const action=++rvcAction.current;setRvcLoading(true);setRvcError('');
    try{const result=await client.rvcStorage(cursor);if(action===rvcAction.current){setRvcStorage(result);if(reset)setRvcPages([undefined]);}}
    catch(error){if(action===rvcAction.current)setRvcError(error instanceof Error?error.message:'RVC 空间统计暂不可用。');}
    finally{if(action===rvcAction.current)setRvcLoading(false);}}
  async function loadTrainingStorage(cursor?:string,reset=false){const action=++trainingAction.current;setTrainingLoading(true);setTrainingError('');
    try{const result=await client.trainingStorage(cursor);if(action===trainingAction.current){setTrainingStorage(result);if(reset)setTrainingPages([undefined]);}}
    catch(error){if(action===trainingAction.current){setTrainingStorage(null);setTrainingError(error instanceof Error?error.message:'训练准备空间统计暂不可用。');}}
    finally{if(action===trainingAction.current)setTrainingLoading(false);}}
  async function deleteProfile(){
    if(!selected||locked||saving||retouching||languageSaving||deleting.current)return;
    if(!window.confirm('确认删除「'+selected.name+'」的声音档案？将解除角色绑定并清理未引用的参考音频，保留历史朗读快照。此操作无法撤销。'))return;
    deleting.current=true;setRenameSaving(true);setChangeError('');
    try{
      const result=await client.deleteProfile(selected.id);
      profileRevision.current++;storageAction.current++;languageAction.current++;pinned.current=null;
      setStorage(null);setStorageLoading(false);setStorageError('');
      resetSampleView();setSelected(null);setPages([undefined]);setListRevision(n=>n+1);
      onProfileDeleted?.(selected.id);notifyLibraryChanged();
      if(result.cleanupFailures)window.alert('档案已删除，部分文件未能清理，请检查声音库目录。');
    }catch(error){setChangeError(error instanceof Error?error.message:'删除档案失败。');}
    finally{deleting.current=false;setRenameSaving(false);}
  }
  async function renameProfile(){if(!selected||locked||!profileName.trim())return;const current=renameTarget.current??selected;setRenameSaving(true);setRenameError('');
    try{const changed=await client.rename(current,profileName),merged={...changed,canRender:changed.canRender??current.canRender};profileRevision.current++;setSelected(old=>old?.id===merged.id?merged:old);setListRevision(v=>v+1);setRenaming(false);onProfileRenamed?.(merged);notifyLibraryChanged();}
    catch(error){setRenameError(error instanceof Error?error.message:'角色声音改名失败。');}finally{setRenameSaving(false);}}
  async function listen(sample:VoiceLibrarySample){
    const action=++audioAction.current;clearAudio();setAudioUrl('');setSampleError('');
    try {const blob=sample.status==='ready'?await client.audio(sample.voiceId,sample.sampleId,sample.revision):await client.reviewAudio(sample.voiceId,sample.sampleId,sample.revision);if(action===audioAction.current)setAudioUrl(preview.current=URL.createObjectURL(blob));}
    catch(error){if(action===audioAction.current)setSampleError(error instanceof Error?error.message:'参考录音不可用。');}
  }
  async function saveSample(){
    const view=viewAction.current;
    if(!editing||!draft||saving||retouching||draft.status==='ready'&&editing.status!=='ready'&&(!speakerConfirmed||!overlapConfirmed))return;setSaving(true);setSampleError('');
    try {await client.reviseSample(editing,{referenceText:draft.referenceText,language:draft.language,emotion:draft.emotion,delivery:draft.delivery,status:draft.status,isDefault:draft.isDefault,
      ...(draft.status==='ready'&&editing.status!=='ready'?{speakerConfirmed,overlapClearConfirmed:overlapConfirmed}:{})});
      notifyLibraryChanged();
      if(view!==viewAction.current)return;
      resetSampleView();setSampleRefresh(value=>value+1);setListRevision(n=>n+1);}
    catch(error){if(view===viewAction.current)setSampleError(error instanceof Error?error.message:'声音样本保存失败。');}finally{if(view===viewAction.current)setSaving(false);}
  }
  return <section className="workshop-section" aria-label="角色声音库">
    <h3>角色声音库</h3>
    <details><summary>全局声音空间概览</summary>
      <p>这是部分文件大小统计，不是磁盘总占用或可释放空间。原件、分段缓存、未登记的训练资料及其他模型未计入。</p>
      <button type="button" disabled={overviewLoading} onClick={()=>void loadOverview(undefined,true)}>查看全局空间</button>
      {overviewLoading&&<p role="status">正在统计…</p>}{overviewError&&<p role="alert">{overviewError}</p>}
      {overview&&<><p>按配置路径统计的 VoiceStudio 两个主要共享权重：{overview.model.available?`${formatVoiceStorageBytes(overview.model.bytes)}（${overview.model.files} 个文件，缺失 ${overview.model.missingFiles}，待核实 ${overview.model.unknownFiles}）`:'暂不可核实'}。不归入任何角色。</p>
        <p>已登记生成音频（本页）：{formatVoiceStorageBytes(overview.generated.bytes)}，{overview.generated.files} 个文件；缺失 {overview.generated.missingFiles}，文件身份或链接待核实 {overview.generated.unknownFiles}。音频归属未统计，多角色朗读无法准确归入单个角色。</p>
        <p>按任务分页，跨页及不同类别可能存在硬链接，不能直接相加。</p><div className="workshop-actions">
          <button type="button" disabled={overviewLoading||overviewPages.length===1} onClick={()=>{const pages=overviewPages.slice(0,-1);setOverviewPages(pages);void loadOverview(pages.at(-1));}}>全局上一页</button>
          <button type="button" disabled={overviewLoading||!overview.generated.nextCursor} onClick={()=>{if(overview.generated.nextCursor){setOverviewPages(old=>[...old,overview.generated.nextCursor!]);void loadOverview(overview.generated.nextCursor);}}}>全局下一页</button>
        </div></>}
      <details><summary>已登记 RVC 模型空间</summary>
        <p>按登记路径统计模型与索引的文件长度，角色归属未知；未重新校验文件内容。跨页或类别可能共享文件，数字不能直接相加。</p>
        <button type="button" disabled={rvcLoading} onClick={()=>void loadRvcStorage(undefined,true)}>查看 RVC 空间</button>
        {rvcLoading&&<p role="status">正在统计…</p>}{rvcError&&<p role="alert">{rvcError}</p>}
        {rvcStorage&&<><p>本页模型 {formatVoiceStorageBytes(rvcStorage.modelBytes)} · 索引 {formatVoiceStorageBytes(rvcStorage.indexBytes)} · 缺失 {rvcStorage.missingFiles} · 待核实 {rvcStorage.unknownFiles}</p><div className="workshop-actions">
          <button type="button" disabled={rvcLoading||rvcPages.length===1} onClick={()=>{const pages=rvcPages.slice(0,-1);setRvcPages(pages);void loadRvcStorage(pages.at(-1));}}>RVC 上一页</button>
          <button type="button" disabled={rvcLoading||!rvcStorage.nextCursor} onClick={()=>{if(rvcStorage.nextCursor){setRvcPages(old=>[...old,rvcStorage.nextCursor!]);void loadRvcStorage(rvcStorage.nextCursor);}}}>RVC 下一页</button></div></>}
      </details>
      <details><summary>最近一次训练准备空间</summary>
        <p>仅统计最近一次已登记准备清单中的切片，角色归属未知；不是完整训练素材或训练模型大小，历史产物及内容校验未覆盖。</p>
        <button type="button" disabled={trainingLoading} onClick={()=>void loadTrainingStorage(undefined,true)}>查看训练准备空间</button>
        {trainingLoading&&<p role="status">正在统计…</p>}{trainingError&&<p role="alert">{trainingError}</p>}
        {trainingStorage&&!trainingStorage.available&&<p>当前没有可核实的已登记准备结果；不代表没有历史产物。</p>}
        {trainingStorage?.available&&<><p>本页切片 {formatVoiceStorageBytes(trainingStorage.bytes)} · 缺失 {trainingStorage.missingFiles} · 待核实 {trainingStorage.unknownFiles}；跨页可能共享文件，不能直接相加。</p><div className="workshop-actions">
          <button type="button" disabled={trainingLoading||trainingPages.length===1} onClick={()=>{const pages=trainingPages.slice(0,-1);setTrainingPages(pages);void loadTrainingStorage(pages.at(-1));}}>训练上一页</button>
          <button type="button" disabled={trainingLoading||!trainingStorage.nextCursor} onClick={()=>{if(trainingStorage.nextCursor){setTrainingPages(old=>[...old,trainingStorage.nextCursor!]);void loadTrainingStorage(trainingStorage.nextCursor);}}}>训练下一页</button></div></>}
      </details>
    </details>
    <form onSubmit={event=>{event.preventDefault();if(change||renameSaving)return;resetSampleView();setSelected(null);setPages([undefined]);setQuery(input.trim());}}>
      <label>搜索角色<input value={input} maxLength={100} onChange={event=>setInput(event.target.value)} placeholder="输入角色名称开头" /></label>
      <button type="submit" disabled={!!change||renameSaving}>搜索</button>
    </form>
    {loading&&<p role="status">正在读取角色声音库…</p>}
    {listError&&<p role="alert">{listError}</p>}
    {list&&!list.items.length&&<p>没有找到角色声音。</p>}
    {list&&<><ul>{list.items.map(profile=><li key={profile.id}>
      <button type="button" disabled={!!change||renameSaving} aria-pressed={selected?.id===profile.id} onClick={()=>choose(profile)}>{profile.name}（{voiceLibraryProfileStatus(profile)}）</button>
    </li>)}</ul><div className="workshop-actions">
      <button type="button" disabled={!!change||renameSaving||loading||pages.length===1} onClick={()=>setPages(old=>old.slice(0,-1))}>上一页</button>
      <button type="button" disabled={!!change||renameSaving||loading||!list.nextCursor} onClick={()=>list.nextCursor&&setPages(old=>[...old,list.nextCursor!])}>下一页</button>
    </div></>}
    {selected&&<section aria-label="角色声音详情" ref={detail} tabIndex={-1}><h4>{selected.name}</h4>
      {initialProfile?.id===selected.id&&<p role="status">已选中提纯档案，可在下方试听中文参考。语气为自动估计。</p>}
      {onUse&&(selected.canRender??!selected.isDraft)&&<>
        <div className="workshop-actions">
          <button type="button" disabled={locked} onClick={()=>onUse(selected,false)}>用于本次朗读</button>
          <button type="button" disabled={locked||!trialReady} onClick={()=>onUse(selected,true)}>只选首段试读</button>
          {onAssign&&cast?.length&&<label className="voice-assign">绑定给
            <select aria-label="绑定给会话人物" disabled={locked} value="" onChange={event=>{
              const role=cast.find(c=>c.id===event.target.value);
              if(role&&window.confirm('将「'+selected.name+'」绑定给本会话的「'+role.name+'」？后续朗读也将采用此绑定。'))onAssign(selected,role.id);
            }}>
              <option value="">选择人物</option>
              {cast.map(c=><option key={c.id} value={c.id}>{c.name} · {c.id}</option>)}
            </select>
          </label>}
        </div>
        <small>试读会切到段落朗读，确认后才生成。已绑定的人物仍沿用指定声音。</small>
      </>}
      {!renaming&&<button type="button" disabled={locked||saving||retouching||languageSaving} onClick={()=>void deleteProfile()}>删除档案</button>}
      {!renaming?<button type="button" disabled={locked} onClick={()=>{renameTarget.current=selected;setProfileName(selected.name);setRenameError('');setRenaming(true);}}>修改名称</button>:<div><label>角色声音名称<input maxLength={100} value={profileName} onChange={e=>setProfileName(e.target.value)} /></label><button type="button" disabled={locked||!profileName.trim()} onClick={()=>void renameProfile()}>保存名称</button><button type="button" disabled={renameSaving} onClick={()=>{setRenaming(false);setRenameError('');}}>取消改名</button>{renameError&&<p role="alert">{renameError}</p>}</div>}
      <div className="tts-fields">
        {onSaveDelivery?<label>默认语气<select disabled={locked} value={pending?.defaultDelivery??selectedPackDelivery?.(selected.id)??selected.defaultDelivery}
          onChange={e=>{const value=e.target.value as Delivery;void saveSetting(selected.id,{defaultDelivery:value},()=>onSaveDelivery(selected.id,value));}}>
          {['neutral','gentle','whisper','excited','sad','angry'].map(value=><option key={value} value={value}>{labels[value]}</option>)}
        </select></label>:<p>默认语气：{labels[selected.defaultDelivery]??selected.defaultDelivery}</p>}
        {onSetRvc&&<label>绑定 RVC 模型<select disabled={locked}
          value={selectedRvc??''} onChange={e=>{const value=e.target.value;void saveSetting(selected.id,{rvcModelId:value||null},()=>onSetRvc(selected.id,value));}}>
          <option value="">不使用 RVC</option>
          {selectedRvc&&!rvcModels.some(model=>model.id===selectedRvc)&&<option value={selectedRvc}>已绑定模型（暂不可用）</option>}
          {rvcModels.map(model=><option key={model.id} value={model.id}>{model.name??model.id}</option>)}
        </select></label>}
      </div>
      {change&&<p role="status">正在保存档案设置…</p>}
      {changeError&&<p role="alert">{changeError}</p>}
      <p>档案状态：{voiceLibraryProfileStatus(selected)}</p>
      {selected.id.startsWith('voice_asmr_')?<p>中文参考用于朗读。原声可试听，也可在剧本试排时叠播。</p>:<><label>参考语言与朗读语言 <select value={languageMode??''} disabled={locked||!languageMode||languageSaving} onChange={e=>void changeLanguageMode(e.target.value as VoiceProfileLanguageMode)}>
        {!languageMode&&<option value="">正在读取或不可用</option>}<option value="ja-to-zh">日语参考 → 中文朗读</option><option value="zh-to-zh">中文参考 → 中文朗读</option>
      </select></label>
      <p>设置用于之后的新朗读。日语参考会先试读一句中文，首次使用某种语气需要多等一会儿。旧档案可补充带原文转写的参考录音以启用语言选择。</p>
      {languageError&&<p role="alert">{languageError}</p>}</>}
      {selected.canRender===false&&<p>尚无可用于朗读的参考录音。处理可能尚未开始或遇到异常，请在导入任务中查看进度。</p>}
      {selected.isDraft&&selected.canRender===true&&<p>已有参考录音可供朗读试用；可在使用中评价语气，其他录音可能仍在处理。</p>}

      <section aria-label="声音档案空间"><h4>档案空间</h4>
        <p>当前为部分空间统计：仅包括已登记的原件和参考音频。旧录音、上传分块、生成音频、训练资料和模型尚未计入；这不是完整占用，也不是可释放空间。</p>
        <button type="button" disabled={storageLoading} onClick={()=>void loadStorage(undefined,true)}>查看空间</button>
        {storageLoading&&<p role="status">正在统计…</p>}{storageError&&<p role="alert">{storageError}</p>}
        {storage&&<><p>本页原件 {formatVoiceStorageBytes(storage.originalBytes)} · 参考 {formatVoiceStorageBytes(storage.referenceBytes)} · 已知共享 {formatVoiceStorageBytes(storage.sharedBytes)} · 归属待核实 {formatVoiceStorageBytes(storage.unknownOwnershipBytes)} · 缺失 {storage.missingAssets} 项</p>
          <p>按文件分页；同一文件可能跨类别或跨页出现，数字不能直接相加。已知共享与归属待核实均不代表可清理容量。</p><div className="workshop-actions">
          <button type="button" disabled={storageLoading||storagePages.length===1} onClick={()=>{const pages=storagePages.slice(0,-1);setStoragePages(pages);void loadStorage(pages.at(-1));}}>上一页</button>
          <button type="button" disabled={storageLoading||!storage.nextCursor} onClick={()=>{if(storage.nextCursor){setStoragePages(old=>[...old,storage.nextCursor!]);void loadStorage(storage.nextCursor);}}}>下一页</button></div></>}
      </section>
      <details open={showSamples} onToggle={event=>{const open=event.currentTarget.open;setShowSamples(open);if(!open)resetSampleView();}}>
      <summary>高级：录音样本和编辑</summary>
      {showSamples&&<><h4>录音样本</h4>
      {sampleLoading&&<p role="status">正在读取样本…</p>}
      {sampleError&&<p role="alert">{sampleError}</p>}
      {samples&&!samples.items.length&&<p>暂无已登记的样本。</p>}
      {samples&&<>{([
        ['zh-refined','① 中文主声线（精修版）'],
        ['ja-original','② ASMR 原声气声 / 拟声库（直截）'],
        [undefined,'其他样本'],
      ] as const).map(([track,title])=>{
        const items=samples.items.filter(sample=>sample.track===track);
        const heading=selected.id.startsWith('voice_asmr_')?title:track==='ja-original'?'日语参考':track==='zh-refined'?'中文参考':title;
        return items.length>0&&<section key={title} aria-label={heading}><h4>{heading}</h4>
        {track==='ja-original'&&selected.id.startsWith('voice_asmr_')&&<p>气声片段可在试排中叠播，不作为自动朗读的合成参考。</p>}
        <ul>{items.map((sample,index)=><li key={sample.sampleId}>
        {track==='ja-original'&&selected.id.startsWith('voice_asmr_')?`原声 ${index+1} · ${sample.referenceText}`:<>
        {sample.emotion ? labels[sample.emotion] : '情绪未知'} · {sample.delivery ? labels[sample.delivery] : '表达未知'}</>} · {labels[sample.status]}{sample.isDefault?' · 默认':''}{sample.track==='zh-refined'?' · 中文优化版':sample.track==='ja-original'?' · 日语原声':''}{sample.language?` · ${sample.language}`:''}
        <button type="button" onClick={()=>void listen(sample)}>试听</button>
        <small> · 版本 {sample.revision}</small>
        {sample.status==='ready'&&sample.track==='zh-refined'&&sources.some(c=>c.sampleId===sample.sampleId)&&
          <Retouch key={sample.sampleId+':'+sample.revision} sample={sample} client={client} disabled={!!disabled||saving||!!editing||retouching}
            onStart={()=>{const view=viewAction.current,action=audioAction.current;setRetouching(true);
              return ()=>{if(view!==viewAction.current)return null;setRetouching(false);return action===audioAction.current;};}}
            choices={sources.filter(c=>c.sampleId===sample.sampleId)} onDone={(next,preview)=>{
              setSampleRefresh(n=>n+1);setListRevision(n=>n+1);
              storageAction.current++;setStorage(null);setStorageLoading(false);
              if(preview)void listen(next);
            }}/>}
        {!sample.sampleId.startsWith('legacy_')&&<button type="button" disabled={disabled||saving||retouching} onClick={()=>{setSampleError('');setEditing(sample);setDraft({...sample});setSpeakerConfirmed(false);setOverlapConfirmed(false);}}>编辑</button>}
      </li>)}</ul></section>;
      })}<div className="workshop-actions">
        <button type="button" disabled={sampleLoading||saving||samplePages.length===1} onClick={()=>{resetSampleView();setSamplePages(old=>old.slice(0,-1));}}>样本上一页</button>
        <button type="button" disabled={sampleLoading||saving||!samples.nextCursor} onClick={()=>{resetSampleView();setSamplePages(old=>[...old,samples.nextCursor!]);}}>样本下一页</button>
      </div></>}
      {editing&&draft&&<section aria-label="编辑声音样本"><h4>编辑声音样本</h4><p>保存会创建新版本；已有朗读任务继续使用原版本。</p>
        <label className="workshop-field">录音原文<input maxLength={editing.voiceId.startsWith('voice_asmr_')&&editing.track==='ja-original'?512:2000} value={draft.referenceText} onChange={e=>setDraft({...draft,referenceText:e.target.value})} /></label>
        <fieldset disabled={editing.voiceId.startsWith('voice_asmr_')&&editing.track==='ja-original'}>
        <legend>样本语言与语气</legend>
        <label className="workshop-field">语言（可留空）<input disabled={editing.voiceId.startsWith('voice_asmr_')&&editing.language==='zh-CN'} maxLength={35} value={draft.language??''} onChange={e=>setDraft({...draft,language:e.target.value||null})} /></label>
        <label>情绪<select value={draft.emotion??''} onChange={e=>setDraft({...draft,emotion:(e.target.value||null) as VoiceLibrarySample['emotion']})}><option value="">未知</option>{['neutral','happy','sad','angry'].map(value=><option key={value} value={value}>{labels[value]}</option>)}</select></label>
        <label>说话方式<select value={draft.delivery??''} onChange={e=>setDraft({...draft,delivery:(e.target.value||null) as VoiceLibrarySample['delivery']})}><option value="">未知</option>{['normal','gentle','whisper'].map(value=><option key={value} value={value}>{labels[value]}</option>)}</select></label>
        </fieldset>
        <label>状态<select value={draft.status} onChange={e=>{const status=e.target.value as VoiceLibrarySample['status'];setDraft({...draft,status,isDefault:(status==='ready'||status==='trial')&&draft.isDefault});}}>{(editing.status==='trial'?['trial','ready','needs-review','rejected','archived']:['ready','needs-review','rejected','archived']).map(value=><option key={value} value={value}>{labels[value]}</option>)}</select></label>
        <label><input type="checkbox" checked={draft.isDefault} disabled={(editing.voiceId.startsWith('voice_asmr_')&&editing.track==='ja-original')||(draft.status!=='ready'&&draft.status!=='trial')} onChange={e=>setDraft({...draft,isDefault:e.target.checked})} />作为角色默认参考</label>
        {draft.status==='ready'&&editing.status!=='ready'&&<><label><input type="checkbox" checked={speakerConfirmed} onChange={e=>setSpeakerConfirmed(e.target.checked)} />已确认是此角色的声音</label><label><input type="checkbox" checked={overlapConfirmed} onChange={e=>setOverlapConfirmed(e.target.checked)} />已确认没有其他人同时说话</label></>}
        <div className="workshop-actions"><button type="button" disabled={!!disabled||saving||retouching||draft.status==='ready'&&editing.status!=='ready'&&(!speakerConfirmed||!overlapConfirmed)} onClick={()=>void saveSample()}>保存样本</button><button type="button" disabled={saving} onClick={()=>{setEditing(null);setDraft(null);}}>取消</button></div>
      </section>}
      {audioUrl&&<audio ref={attachPlayer} src={audioUrl} controls aria-label="参考录音试听" />}
      </>}
      </details>
    </section>}
  </section>;
}

function Retouch({sample,choices,client,disabled,onStart,onDone}:{
  sample:VoiceLibrarySample;choices:AsmrSource[];client:VoiceLibraryClient;disabled:boolean;onStart:()=>()=>boolean|null;onDone:(next:VoiceLibrarySample,preview:boolean)=>void;
}){
  const [source,setSource]=useState(choices[0]!);
  const [instruction,setInstruction]=useState(source.lastInstruct);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const action=useRef<AbortController|null>(null);
  useEffect(()=>()=>action.current?.abort(),[]);
  async function redraw(){
    if(busy||disabled||action.current)return;
    const request=action.current=new AbortController();
    const finish=onStart();
    setBusy(true);setError('');
    try{
      const next=await client.retouch(sample,{candidateIndex:source.candidateIndex,instructText:instruction},request.signal);notifyLibraryChanged();
      if(!request.signal.aborted){const preview=finish();if(preview!==null)onDone(next,preview);}
    }catch(e){if(!request.signal.aborted){finish();setError(e instanceof Error?e.message:'精修失败。');}}
    finally{if(!request.signal.aborted){action.current=null;setBusy(false);}}
  }
  return <details>
    <summary>精修重抽 · {labels[source.bucket]}</summary>
    <fieldset disabled={busy||disabled}>
      <small>重抽将卸载已驻留的 VoiceStudio 和 RVC 模型，保留旧版样本。</small>
      <label>日语原声<select value={source.candidateIndex} onChange={e=>{
        const next=choices.find(c=>c.candidateIndex===Number(e.target.value))!;
        setSource(next);setInstruction(next.lastInstruct);setError('');
      }}>{choices.map(c=><option key={c.candidateIndex} value={c.candidateIndex}>候选 {c.candidateIndex+1}</option>)}</select></label>
      <p lang="ja">{source.promptText}</p>
      {source.bucket==='whisper'&&source.promptText==='はぁ……んっ……'&&<small>可能为无文字时的合成提示，未经逐字核对。</small>}
      <label>风格指令<input maxLength={512} value={instruction} onChange={e=>setInstruction(e.target.value)}/></label>
      <button type="button" disabled={!instruction.trim()} onClick={()=>void redraw()}>{busy?'合成与回听中…':'按指令重抽这一条'}</button>
    </fieldset>
    {error&&<p role="alert">{error}</p>}
  </details>;
}

import React,{useEffect,useState,useRef} from 'react';
import type {ArtCharacterSessionState as State,ArtRegexRule as Rule,CharacterVisualModule as Character} from '../../../packages/core/public/art.ts';
import {announceArt,followArt,artError,artPartitionQuery,request,sessionArtUrl} from './artClient.ts';

type Tag={tag:string;translation:string;category:0|4;postCount:number};
type Props={sessionId:string;partition?:'nsf'|'nsfw';disabled:boolean};
const fields={identity:'身份',hair:'头发',eyes:'眼睛',build:'体型与肤色',outfit:'服饰',accessories:'配饰'};
const split=(value:string)=>value.split(/[,，、]/).map(v=>v.trim()).filter(Boolean);
const id=()=>Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');

function Rules({rules,change,title}:{rules:Rule[];change:(next:Rule[])=>void;title:string}){
  return <details><summary>{title} · {rules.length}</summary>
    <small>支持 gimu 标志和单个 + * ? 量词，不支持分组、分支与次数范围。</small>
    {rules.map(rule=>{
      const patch=(value:Partial<Rule>)=>change(rules.map(r=>r===rule?{...r,...value}:r));
      return <fieldset key={rule.id}>
        <label><input type="checkbox" checked={rule.enabled} onChange={e=>patch({enabled:e.target.checked})}/>启用</label>
        <input aria-label="规则名称" placeholder="规则名称" value={rule.label??''} onChange={e=>patch({label:e.target.value})}/>
        <input aria-label="正则表达式" placeholder="匹配表达式" value={rule.pattern} onChange={e=>patch({pattern:e.target.value})}/>
        <input aria-label="正则标志" placeholder="gimu" value={rule.flags??''} onChange={e=>patch({flags:e.target.value})}/>
        <input aria-label="替换文本" placeholder="替换文本，留空则删除" value={rule.replacement} onChange={e=>patch({replacement:e.target.value})}/>
        <button type="button" onClick={()=>change(rules.filter(r=>r!==rule))}>移除规则</button>
      </fieldset>;
    })}
    <button type="button" onClick={()=>change([...rules,{id:id(),pattern:'',replacement:'',flags:'gi',enabled:true}])}>新增规则</button>
  </details>;
}

function Gallery({insert}:{insert:(tag:Tag)=>void}){
  const [query,search]=useState('');
  const [kind,filter]=useState('all');
  const [items,setItems]=useState<Tag[]>([]);
  const [notice,report]=useState('');
  useEffect(()=>{
    const c=new AbortController();
    setItems([]);report('');
    if(!query.trim())return;
    report('检索中…');
    const timer=window.setTimeout(async()=>{
      try{
        const url='/api/art/danbooru/search?q='+encodeURIComponent(query.trim())+'&kind='+kind+'&limit=20';
        const result=await request<{items:Tag[]}>(url,c.signal);
        if(!c.signal.aborted){setItems(result.items);report(result.items.length?'':'本地图库没有匹配项，可手填标签。');}
      }catch(e){if(!c.signal.aborted)report(artError(e));}
    },250);
    return ()=>{window.clearTimeout(timer);c.abort();};
  },[query,kind]);
  return <div>
    <label>Danbooru 画廊<input type="search" value={query} maxLength={96} placeholder="丰川祥子、蓝发、耳机…" onChange={e=>search(e.target.value)}/></label>
    <select aria-label="标签种类" value={kind} onChange={e=>filter(e.target.value)}>
      <option value="all">全部标签</option><option value="character">角色</option><option value="feature">特征</option>
    </select>
    <small role="status">{notice}</small>
    <div className="feature-hits">{items.map(t=><button type="button" key={t.category+t.tag} onClick={()=>insert(t)}>
      {t.category===4?'角色':'特征'} · {t.translation} {t.tag}
    </button>)}</div>
  </div>;
}

function CharacterEditor({value,change,refineUrl}:{refineUrl:string;value:Character;change:(patch:Partial<Character>)=>void}){
  const [tags,setTags]=useState(value.featureTags.join(', '));
  const [aliases,setAliases]=useState(value.aliases.join(', '));
  const [notes,setNotes]=useState('');
  const [status,report]=useState('');
  const pending=useRef<AbortController>();
  const latest=useRef(value);
  latest.current=value;
  useEffect(()=>()=>pending.current?.abort(),[refineUrl]);
  const previous=useRef<Pick<Character,'slots'|'kreaAppearance'>&{tag:string}>();
  async function enrich(tag:string,ai=false,online=false){
    pending.current?.abort();
    const controller=pending.current=new AbortController();
    const {signal}=controller;
    if(!ai)change({danbooruTag:tag});
    report(ai?'AI 正在整理外貌…':online?'正在读取 Danbooru 帖子…':'正在查询 V6 角色库与 Danbooru…');
    try{
      const data=await request<Pick<Character,'slots'|'featureTags'|'kreaAppearance'>&{ok?:boolean;source?:string;reason?:string}>(
        ai?refineUrl:'/api/art/danbooru/character-traits?tag='+encodeURIComponent(tag)+(online?'&mode=online':''),signal,ai?{...value,notes}:undefined);
      if(signal.aborted)return;
      if(data.ok===false){
        const reason=data.reason??'';
        report(reason==='empty'?'请先填写角色 tag':
          reason==='not-found'?(online?'Danbooru 暂未找到该词条的公开帖子':'V6 库与 Danbooru 暂未找到该词条的公开独照特征，可直接补充中文后点 AI 整理'):
          reason==='http-403'||reason==='http-429'?'Danbooru 接口限流或拒绝访问，请稍试或用 AI 整理':
          reason==='network'?'未能连接 Danbooru（请检查代理或网络），仍可使用词条或点 AI 整理':
          reason==='no-traits'?'已找到帖子，但未提取到稳定外貌特征，可点 AI 整理':
          'Danbooru 返回异常（'+reason+'），可点 AI 整理');
        return;
      }
      const prior=online&&previous.current?.tag===tag?previous.current:undefined;
      const current=latest.current;
      const slots={...data.slots};
      if(!ai)for(const k of Object.keys(fields) as (keyof typeof fields)[]){
        if(current.slots[k]?.trim()&&prior?.slots[k]!==current.slots[k])slots[k]=current.slots[k];
      }
      const featureTags=ai?data.featureTags:[...new Set([...current.featureTags,...data.featureTags])];
      setTags(featureTags.join(', '));
      change({slots,featureTags,kreaAppearance:ai||prior?.kreaAppearance===current.kreaAppearance?data.kreaAppearance:current.kreaAppearance||data.kreaAppearance,enabled:true,confirmed:true});
      previous.current=ai?undefined:{tag,slots:data.slots,kreaAppearance:data.kreaAppearance};
      const source=data.source==='v6'?'V6 角色库':data.source==='v6+danbooru'?'V6 角色库与 Danbooru 帖子':'Danbooru 帖子';
      report(ai?'英文定稿已填入，可核对并保存':'已从 '+source+' 提取 '+data.featureTags.length+' 项特征，可直接保存或点 AI 润色');
    }catch(e){
      if(!signal.aborted)report(artError(e));
    }
  }
  function updateTags(text:string){setTags(text);change({featureTags:split(text)});}
  return <>
    <label>角色名<input value={value.name} onChange={e=>change({name:e.target.value})}/></label>
    <label>别名（逗号分隔）<input value={aliases} onChange={e=>{setAliases(e.target.value);change({aliases:split(e.target.value)});}}/></label>
    <div className="art-line">
      <label>戏份<select value={value.role} onChange={e=>change({role:e.target.value as Character['role']})}>
        <option value="main">主角</option><option value="supporting">配角</option><option value="npc">NPC</option>
      </select></label>
      <label>站位<select value={value.slot} onChange={e=>change({slot:e.target.value as Character['slot']})}>
        <option value="auto">自动</option><option value="left">左</option><option value="center">中</option><option value="right">右</option>
        <option value="foreground">前景</option><option value="background">背景</option>
      </select></label>
    </div>
    <Gallery insert={t=>t.category===4?void enrich(t.tag):updateTags([...new Set([...split(tags),t.tag])].join(', '))}/>
    <div className="art-line">
      <label>角色 tag<input value={value.danbooruTag} onChange={e=>{pending.current?.abort();report('');change({danbooruTag:e.target.value});}}/></label>
      <button type="button" onClick={()=>void enrich(value.danbooruTag)}>提取外貌特征（优先 V6）</button>
      {value.danbooruTag&&<button type="button" onClick={()=>void enrich(value.danbooruTag,false,true)}><small>改从 Danbooru 联网抓取</small></button>}
    </div>
    <label>补充中文特征说明（可选）<textarea rows={2} value={notes} onChange={e=>setNotes(e.target.value)}/></label>
    <button type="button" onClick={()=>void enrich(value.danbooruTag,true)}>AI 整理并译为英文定稿</button>
    {status&&<small role="status">{status}</small>}
    {value.danbooruTag&&!value.kreaAppearance&&!Object.values(value.slots).some(Boolean)&&
      <small>已选 Danbooru 词条：出图将直接把该角色词条置顶并在规划中自动展开外貌</small>}
    <label>Anima 特征标签<textarea value={tags} onChange={e=>updateTags(e.target.value)}/></label>
    <label>Krea2 外貌段<textarea rows={3} value={value.kreaAppearance} onChange={e=>change({kreaAppearance:e.target.value})}/></label>
    <small>中文分槽会在出图时自动补充可识别的英文特征。草稿可用 {'{{char:'+value.name+'}}'} 标记插入位置。</small>
    {(Object.keys(fields) as (keyof typeof fields)[]).map(k=><label key={k}>{fields[k]}
      <input value={value.slots[k]??''} onChange={e=>change({slots:{...value.slots,[k]:e.target.value}})}/>
    </label>)}
    <Rules title="角色正则替换" rules={value.regexRules??[]} change={regexRules=>change({regexRules})}/>
  </>;
}

export function CharacterFeaturePanel({sessionId,partition,disabled}:Props){
  const url=sessionArtUrl(sessionId)+'/modules'+artPartitionQuery(partition);
  const [state,set]=useState<State>();
  const [selected,select]=useState('');
  const [busy,wait]=useState(false);
  const [notice,report]=useState('');
  const pending=useRef<AbortController>();
  const version=useRef<string>();
  const saved=useRef<State>();
  const reload=useRef(false);
  useEffect(()=>{
    set(undefined);select('');report('');wait(false);version.current=undefined;saved.current=undefined;reload.current=false;
    return ()=>{pending.current?.abort();pending.current=undefined;};
  },[url]);
  useEffect(()=>followArt({sessionId,partition},()=>{
    if(pending.current){reload.current=true;return;}
    if(state!==saved.current){report('有未保存的修改，请核对后重新加载已保存版本。');return;}
    void load();
  }),[sessionId,partition,state]);
  async function load(extract=false){
    if(pending.current)return;
    const controller=pending.current=new AbortController();
    wait(true);report('');
    try{
      const {modules,compositionMode,regexRules,suggestions,version:stamp}=await request<State&{suggestions:Character[];version?:string}>(url,controller.signal);
      if(controller.signal.aborted)return;
      if(!extract)version.current=stamp;
      if(!extract){
        saved.current={modules,compositionMode,regexRules};
        set(saved.current);
        return;
      }
      const current=state?.modules??modules;
      const added=suggestions.filter(s=>!current.some(m=>m.id===s.id||m.name===s.name));
      set({...state!,modules:[...current,...added]});
      if(added.length)select(added[0]!.id);
      report(added.length?'新增 '+added.length+' 个待确认角色。':'没有新增角色，已有编辑保持不变。');
     }catch(e){if(!controller.signal.aborted)report(artError(e));}
    finally{
      if(pending.current===controller){
        pending.current=undefined;wait(false);
        if(reload.current){
          reload.current=false;
          if(!extract)void load();
        }
      }
    }
  }
  async function save(){
    if(!state||pending.current||disabled)return;
    const controller=pending.current=new AbortController();
    wait(true);report('');
    try{
      const {version:stamp,...next}=await request<State&{version?:string}>(url,controller.signal,{...state,version:version.current},'PUT');
      if(controller.signal.aborted)return;
      announceArt(sessionId,partition);
      reload.current=false;
      saved.current=next;
      version.current=stamp;
      set(next);
      report('角色特征已保存。本会话将使用勾选并确认的角色。');
    }catch(e){if(!controller.signal.aborted)report(artError(e)+' 请检查重名、空名称、标签长度和正则格式。');}
    finally{if(pending.current===controller){pending.current=undefined;wait(false);}}
  }
  const current=state?.modules.find(c=>c.id===selected)??state?.modules[0];
  function patch(c:Character,change:Partial<Character>){
    set(prev=>prev&&({...prev,modules:prev.modules.map(m=>m.id===c.id?{...m,...change}:m)}));
  }
  return <details className="art-features" onToggle={e=>{if(e.currentTarget.open&&!state&&!busy)void load();}}>
    <summary>角色特征模块与 Danbooru 点选</summary>
    {state&&<fieldset disabled={busy||disabled} onChange={()=>report('有修改待保存')}>
      <small>勾选启用和确认两项后保存，即可用于配图。草稿同步只读取已保存的特征。</small>
      <label>构图人数<select value={state.compositionMode} onChange={e=>set({...state,compositionMode:e.target.value as State['compositionMode']})}>
        <option value="auto">自动</option><option value="solo">单人</option><option value="pair">双人</option><option value="group">多人</option>
      </select></label>
      <button type="button" onClick={()=>void load(true)}>从角色卡/剧本正则提取</button>
      <button type="button" onClick={()=>{
        const key=id();
        set({...state,modules:[...state.modules,{id:key,name:'',enabled:true,confirmed:false,slot:'auto',role:'main',aliases:[],featureTags:[],danbooruTag:'',kreaAppearance:'',slots:{}}]});
        select(key);
      }}>添加角色</button>
      {state.modules.map(c=><div className="art-line" key={c.id}>
        <label><input type="checkbox" checked={c.enabled} onChange={e=>patch(c,e.target.checked?{enabled:true,confirmed:true}:{enabled:false})}/>启用</label>
        <button type="button" aria-pressed={current===c} onClick={()=>select(c.id)}>{c.name||'未命名'}</button>
        <label><input type="checkbox" checked={c.confirmed} onChange={e=>patch(c,{confirmed:e.target.checked})}/>确认</label>
        <label><input type="checkbox" checked={!!c.lockOutfit} onChange={e=>patch(c,{lockOutfit:e.target.checked})}/>锁死默认服饰（不勾则优先服从剧情当场穿着）</label>
      </div>)}
      {current&&<fieldset><legend>{current.name||'新角色'}</legend>
        <CharacterEditor refineUrl={sessionArtUrl(sessionId)+'/modules/refine-character'+artPartitionQuery(partition)} key={current.id+':'+version.current} value={current} change={change=>patch(current,{...change,confirmed:true,enabled:true})}/>
        <button type="button" onClick={()=>set({...state,modules:state.modules.filter(m=>m!==current)})}>移除此角色</button>
      </fieldset>}
      <Rules title="通用正则替换" rules={state.regexRules} change={regexRules=>set({...state,regexRules})}/>
      <button type="button" onClick={()=>{if(window.confirm('重新加载会覆盖未保存的角色编辑，继续吗？'))void load();}}>重新加载已保存版本</button>
      <button type="button" className="sc-primary" onClick={()=>void save()}>确认并保存角色特征</button>
    </fieldset>}
    <small role="status">{busy?'处理中…':notice}</small>
  </details>;
}

import {request} from './artClient.ts';
import type {ArtServiceState} from '../../../packages/core/public/art.ts';
import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {authClient,authFetch} from './authClient.ts';
import {assetClient,assetUrl} from './assetClient.ts';
import type {Asset,Category} from '../../../packages/core/public/video.ts';
import './video.css';

const api=assetClient(authFetch);
const tabs=['全部','人物服饰','场景','关键帧','视频','音频'];
export function canManageMedia(){
  const auth=authClient?.state;
  return auth?.phase==='local-only'||auth?.phase==='authenticated'&&auth.auth.device.scopes.includes('admin');
}
export function AssetButton(){
  const [open,set]=useState(false);
  if(!canManageMedia())return null;
  return <><button type="button" onClick={()=>set(true)}>📦 视觉资产库</button>{open&&<AssetDrawer close={()=>set(false)}/>}</>;
}
export function AssetDrawer({close,pick,target,characters=[],refresh,settings}:{settings?:boolean;close:()=>void;target?:string;pick?:(a:Asset)=>string|undefined;characters?:{id:string;name:string}[];refresh?:()=>void}){
  const [data,set]=useState<Awaited<ReturnType<typeof api.list>>>(),[tab,filter]=useState(0),[query,search]=useState('');
  const [category,kind]=useState<Category>('character'),[characterKey,bind]=useState(''),[path,folder]=useState('');
  const [note,report]=useState(''),[busy,lock]=useState(false),[version,reload]=useState(0);
  const [portraitId,identify]=useState(''),[problem,reject]=useState('');
  const [checks,display]=useState<string[]>([]),[checking,check]=useState(false);
  async function inspect(start=false){
    check(true);
    try{
      const service=await request<ArtServiceState>('/api/screenplay/art/service',new AbortController().signal,start?{action:'start'}:undefined).catch(()=>undefined);
      const info=await api.inspect();
      display(['ComfyUI · '+(!service?'状态未知':service.online?'在线':service.canStart?'离线，可启动':'请检查本机启动配置'),
        'CUDA · '+(service?.gpu?'可用，空闲显存 '+(service.freeMiB??'未知')+' MiB':'未检测到'),
        'H3 · '+info.h3,'AnimeSharp · '+info.anime,'FFmpeg · '+(info.ffmpeg?'可用':'缺少 libx264 或未安装'),'Seedance API Key · '+info.key]);
    }catch(e){report((e as Error).message);}finally{check(false);}
  }
  const secret=useRef<HTMLInputElement>(null),panel=useRef<HTMLElement>(null);
  const requestId=useRef(0);
  async function fetchPage(before?:number){
    const id=++requestId.current;
    try{
      const result=await api.list(tab,query,before);
      if(id===requestId.current)set(old=>before?{...result,assets:[...old?.assets??[],...result.assets]}:result);
    }catch(e){if(id===requestId.current)report((e as Error).message);}
  }
  useEffect(()=>{
    set(undefined);
    const timer=setTimeout(()=>void fetchPage(),query?200:0);
    return ()=>{clearTimeout(timer);requestId.current++;};
  },[query,tab,version]);
  async function run(work:()=>Promise<string>){
    lock(true);report('');
    try{report(await work());reload(v=>v+1);refresh?.();}
    catch(e){report((e as Error).message);}finally{lock(false);}
  }
  useEffect(()=>{panel.current?.focus();},[]);
  function upload(files:File[]){
    if(!busy&&files.length)void run(async()=>{
      for(const f of files)await api.upload(f,category,characterKey);
      return '已处理 '+files.length+' 份素材';
    });
  }
  const items=data?.assets??[];
  return createPortal(<div className="va-shade" onMouseDown={e=>{if(e.target===e.currentTarget)close();}}>
    <aside className="va-drawer" ref={panel} tabIndex={-1} aria-label="视觉资产库" onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape')close();}}
      onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();upload([...e.dataTransfer.files]);}}>
      <header><strong>📦 视觉资产库</strong><small>{target}</small><button onClick={close}>收起 ×</button></header>
      {problem&&<strong role="alert">{problem}</strong>}
      <nav>{tabs.map((name,i)=><button key={name} aria-pressed={tab===i} onClick={()=>{filter(i);}}>{name}</button>)}</nav>
      <input type="search" maxLength={256} value={query} placeholder="搜索文件、角色或场景" onChange={e=>search(e.target.value)}/>
      <div className="va-line">
        <select aria-label="入库类别" value={category} onChange={e=>{const c=e.target.value as Category;kind(c);folder('');}}>
          <option value="character">人物设定</option><option value="outfit">服饰</option><option value="scene">场景</option><option value="keyframe">关键帧</option>
        </select>
        <input list="va-cast" placeholder="绑定角色名（可选）" value={characterKey} onChange={e=>bind(e.target.value)}/>
        <datalist id="va-cast">{characters.map(c=><option key={c.id} value={c.name}/>)}</datalist>
      </div>
      <label>默认图作用域 <select value={portraitId} onChange={e=>identify(e.target.value)}>
        <option value="">全局角色名 · 同名共享</option>
        {characters.map(c=><option value={c.id} key={c.id}>当前角色 ID · {c.name}（{c.id}）</option>)}
      </select></label>
      <label className="va-drop">拖入素材或选择文件 · 音视频自动分类<input type="file" multiple disabled={busy} accept=".jpg,.jpeg,.png,.webp,.mp4,.webm,.wav,.mp3" onChange={e=>{upload([...(e.target.files??[])]);e.target.value='';}}/></label>
      <div className="va-line"><input aria-label="本机目录" value={path} onChange={e=>folder(e.target.value)}/>
        <button disabled={busy} onClick={()=>void run(async()=>'已处理 '+(await api.update({action:'scan',path,category,characterKey:characterKey||undefined})).count+' 份素材')}>导入本地素材目录</button></div>
      <details open={settings} onToggle={e=>{if(e.currentTarget.open)void inspect();}}><summary>视频设置 · {data?.hasKey?'已配置云端':'设置 Seedance API Key'}</summary>
        <div className="va-line"><button disabled={checking} onClick={()=>void inspect()}>{checking?'自检中…':'刷新自检'}</button>
          <button disabled={checking} onClick={()=>void inspect(true)}>启动 ComfyUI</button></div>
        <ul>{checks.map(item=><li key={item}>{item}</li>)}</ul><p>{data?.template} · {data?.valid?'模板已就绪':'请检查 JG_H3_TEMPLATE'}</p>
        <div className="va-line"><input ref={secret} type="password" autoComplete="off" placeholder="火山方舟 API Key"/>
          <button disabled={busy} onClick={()=>void run(async()=>{const value=secret.current!.value;secret.current!.value='';await api.update({action:'key',value});void inspect();return '已用 Windows 当前账户加密保存';})}>加密保存</button></div>
      </details>
      <small role="status">{busy?'处理中…':note||(data?'已显示 '+items.length+' 份素材':'正在读取素材…')}</small>
      <div className="va-grid">{items.map(a=><article key={a.id}>
        {a.category==='video'?<video controls preload="metadata" src={assetUrl(a.id)}/>:a.category==='audio'?<audio controls preload="none" src={assetUrl(a.id)}/>:<img loading="lazy" src={assetUrl(a.id)} alt={a.name}/>}
        <a download={a.name} href={assetUrl(a.id)}>{a.name}</a>
        <small>{[a.characterKey,a.scene,...(a.defaults??[]).map(k=>(k.startsWith('id:')?'角色 ID '+k.slice(3):k.startsWith('name:')?'全局名 '+k.slice(5):'旧版绑定 '+k)+' · 默认')].filter(Boolean).join(' / ')}</small>
        {pick&&<button onClick={()=>{const error=pick(a);if(error){reject(error);panel.current?.scrollTo(0,0);}else close();}}>填入当前参考</button>}
        {a.mime.startsWith('image/')&&<button disabled={busy} onClick={()=>void run(async()=>{
          const key=portraitId||characterKey.trim()||a.characterKey;
          if(!key||key.includes('、'))throw Error('请先填写上方绑定角色名');
          await api.update({action:'portrait',scope:portraitId?'id':'name',id:a.id,key});return '已设为 '+key+' 的默认视觉图';
        })}>设为角色默认图</button>}
      </article>)}</div>
      {data?.nextBefore&&<button onClick={()=>void fetchPage(data.nextBefore)}>加载更多</button>}
    </aside>
  </div>,document.body);
}

import React,{useEffect,useMemo,useRef,useState} from 'react';
import {filmTracks,filmLabels,visualTrack,type FilmTrack,type FilmProject,type FilmSource} from '../../../packages/core/public/film.ts';
import {movePicture,sourceLabel,filmStamp,pictureOrder} from './filmProject.ts';
import {assetUrl} from './assetClient.ts';
import {filmSounds,renderFilmSound} from './filmSounds.ts';

type Props={
  project:FilmProject;sources:FilmSource[];round:number;clock:number;disabled:boolean;selected:string;
  change:(p:FilmProject)=>void;locate:(id:string,ms:number)=>void;
  add:(items:FilmSource[],track:FilmTrack)=>Promise<boolean>;upload:(file:File)=>Promise<FilmSource|undefined>;
  pause:()=>void;
};
function LocalSound({sound,disabled,pause,upload,add}:Pick<Props,'disabled'|'pause'|'upload'|'add'>&{sound:typeof filmSounds[number]}){
  const [sample,ready]=useState<{file:File;url:string}>();
  const audio=useRef<HTMLAudioElement>(null);
  useEffect(()=>{
    const file=new File([renderFilmSound(sound.id)],sound.name+'.wav',{type:'audio/wav'});
    const url=URL.createObjectURL(file);
    ready({file,url});
    return ()=>URL.revokeObjectURL(url);
  },[sound]);
  return <>
    <small>本地合成试听，不调用模型。加入时在公共素材库保存一份 WAV。</small>
    {sample&&<div className="film-row">
      <audio ref={audio} onPlay={pause} controls src={sample.url}/>
      <button disabled={disabled} className="sc-primary" onClick={async()=>{
        audio.current?.pause();
        const item=await upload(sample.file);
        if(item)await add([item],sound.track);
      }}>保存并加入{filmLabels[sound.track]}</button>
    </div>}
  </>;
}

export default function FilmShelf({project,sources,round,clock,disabled,selected,change,locate,add,upload,pause}:Props){
  const [tab,show]=useState<'acts'|'source'|'order'>(sources.some(s=>s.kind==='export')?'acts':'source');
  const [track,pick]=useState<FilmTrack>('picture');
  const [query,search]=useState(''),[chosen,choose]=useState(''),[ids,check]=useState<string[]>([]);
  const [limit,more]=useState(40);
  const file=useRef<HTMLInputElement>(null);
  const all=useMemo(()=>new Map(sources.map(s=>[s.id,s])),[sources]);
  const images=useMemo(()=>pictureOrder(project),[project]);
  const exports=useMemo(()=>sources.filter(s=>s.kind==='export').sort((a,b)=>(a.act??0)-(b.act??0)),[sources]);
  const batch=useMemo(()=>exports.filter(s=>ids.includes(s.id)),[exports,ids]);
  // Keep the full library out of the 30 Hz playhead update.
  const list=useMemo(()=>{
    const search=query.trim().toLowerCase();
    if(tab==='order')return [];
    const choices=tab==='acts'?exports:sources.filter(s=>visualTrack(track)?
      !s.mime.startsWith('audio/'):!s.mime.startsWith('image/')&&s.hasAudio!==false);
    return search?choices.filter(s=>sourceLabel(s).toLowerCase().includes(search)):choices;
  },[sources,tab,track,query,exports]);
  const options=useMemo(()=>tab==='source'&&list.length>0?<optgroup label="素材库">
    {list.map(s=><option key={s.id} value={s.id}>{sourceLabel(s)}</option>)}
  </optgroup>:null,[list,tab]);
  const palette=filmSounds.filter(s=>s.track===track&&s.name.includes(query.trim()));
  const sound=palette.find(s=>'local:'+s.id===chosen);
  const source=useMemo(()=>sound?undefined:list.find(s=>s.id===chosen)??list[0],[sound,list,chosen]);
  function mode(next:typeof tab){show(next);search('');more(40);}
  async function receive(f:File){
    const item=await upload(f);
    if(!item)return;
    mode('source');choose(item.id);
    if(item.mime.startsWith('audio/')&&visualTrack(track))pick('bgm');
    else if(item.mime.startsWith('image/')&&!visualTrack(track))pick('picture');
  }
  return <section className="film-shelf" aria-label="素材与幕序">
    <div className="film-row film-switch" role="group" aria-label="素材视图">
      <button aria-pressed={tab==='acts'} onClick={()=>mode('acts')}>跨幕选片</button>
      <button aria-pressed={tab==='source'} onClick={()=>mode('source')}>素材与配乐</button>
      <button aria-pressed={tab==='order'} onClick={()=>mode('order')}>主画面顺序 · {images.length}</button>
    </div>
    {tab==='order'?<>
      <small>调换相邻画面时自带原声随画面移动。其余轨道保持时间位置。</small>
      <div className="film-items">{!images.length&&<p>主画面为空。请先选择单幕成片或从素材区加入画面。</p>}
        {images.map((c,i)=>{
          const s=all.get(c.assetId);
          return <div className="film-row" key={c.id}>
            <button aria-pressed={selected===c.id} className="film-file" onClick={()=>locate(c.id,c.startMs)}>
              {i+1}　{filmStamp(c.startMs)}　{s?sourceLabel(s):'来源已失效'}</button>
            {([-1,1] as const).map(d=><button key={d} aria-label={'第 '+(i+1)+' 项'+(d<0?'前移':'后移')} disabled={disabled||!images[i+d]} onClick={()=>{
              const next=movePicture(project,c.id,d);change(next);locate(c.id,next.clips.find(v=>v.id===c.id)!.startMs);
            }}>{d<0?'↑':'↓'}</button>)}
          </div>;
        })}
      </div>
    </>:<>
      <div className="film-row">
        <input className="film-search" type="search" aria-label="搜索当前素材" value={query} placeholder="搜索幕号或文件名"
          onChange={e=>{search(e.target.value);more(40);}}/>
        {tab==='source'&&<>
          <input hidden ref={file} type="file" accept=".png,.webp,.jpg,.jpeg,.wav,.mp3,.mp4,.webm"
            onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void receive(f);}}/>
          <button disabled={disabled} onClick={()=>file.current?.click()}>导入到公共素材库</button>
        </>}
      </div>
      {tab==='acts'?<>
        <small>勾选已导出的单幕 MP4，按幕号接到主画面末尾，保留原声。不同版本分别选择。</small>
        <div className="film-items">
          {!list.length&&<p>{exports.length?'未找到该幕。':'还没有单幕成片。可去制作总览导出 MP4，或直接使用视频、配图和音乐。'}</p>}
          {list.slice(0,limit).map(s=><label key={s.id} className="film-act">
            <input type="checkbox" checked={ids.includes(s.id)} disabled={disabled} onChange={e=>
              check(e.target.checked?[...ids,s.id]:ids.filter(id=>id!==s.id))}/>
            <span>{s.act===round?'本幕 · ':''}{sourceLabel(s)}</span>
            {images.some(c=>c.assetId===s.id)&&<small>已加入</small>}
          </label>)}
          {list.length>limit&&<button onClick={()=>more(n=>n+40)}>显示更多 · 剩余 {list.length-limit}</button>}
        </div>
        <div className="film-row">
          <button className="sc-primary" disabled={disabled||!batch.length} onClick={async()=>{
            if(await add(batch,'picture')){check([]);mode('order');}
          }}>按幕序追加 · {batch.length}</button>
          {batch.length>0&&<button disabled={disabled} onClick={()=>check([])}>清空勾选</button>}
        </div>
      </>:<>
        <small>支持 WAV、MP3、MP4、WebM、PNG、JPEG 和 WebP。导入的文件在本机各会话共享，单个最大 256 MiB。</small>
        <div className="film-row">
          <label>加入轨道 <select disabled={disabled} aria-label="目标轨道" value={track} onChange={e=>{pick(e.target.value as FilmTrack);choose('');search('');}}>
            {filmTracks.map(t=><option key={t} value={t}>{filmLabels[t]}</option>)}
          </select></label>
          <small>{track==='picture'?'追加至主画面末尾':'起点 '+filmStamp(clock)}</small>
        </div>
        {!!(list.length||palette.length)&&<select disabled={disabled} aria-label="选择素材" className="film-source"
          value={sound?'local:'+sound.id:source?.id??''} onChange={e=>choose(e.target.value)}>
          {!list.length&&<option disabled value="">选择本地合成声音</option>}
          {!!palette.length&&<optgroup label="本地合成 · 可试听">
            {palette.map(s=><option key={s.id} value={'local:'+s.id}>{s.name}</option>)}
          </optgroup>}
          {options}
        </select>}
        {sound?<LocalSound key={sound.id} sound={sound} disabled={disabled} upload={upload} add={add} pause={pause}/>:source?
          <div className="film-row">
            {source.mime.startsWith('audio/')?<audio onPlay={pause} controls preload="none" src={assetUrl(source.id)}/>:
              <a href={assetUrl(source.id)} target="_blank" rel="noreferrer">查看素材 ↗</a>}
            <button disabled={disabled} className="sc-primary" onClick={()=>void add([source],track)}>加入{filmLabels[track]}</button>
          </div>
        :!palette.length&&<p>暂无匹配素材。可在上方导入文件。</p>}
        {track==='dialogue'&&images.some(c=>!c.muted&&all.get(c.assetId)?.hasAudio)&&
          <small>主画面已有原声。若重复播放对白，请选中对应画面并勾选「静音原声」。</small>}
        {!!palette.length&&!sound&&<small>在素材下拉框中也可以选择本地合成的{filmLabels[track]}。</small>}
        {(track==='bgm'||track==='ambient')&&<small>默认铺至当前片尾，短音频自动循环，可在片段参数中调整。</small>}
      </>}
    </>}
  </section>;
}

import React,{useState} from 'react';
import type {LookSource,LookMap,Asset} from '../../../packages/core/public/video.ts';
import type {Cut} from './videoClient.ts';

type Props={cuts:Cut[];current:Cut;cast:LookSource[];looks:LookMap;assets:Asset[];busy:boolean;
  command:(action:string,params:object)=>Promise<void>};
export function VideoLooks(props:Props){
  const {current,cast,looks}=props;
  const existing=looks[current.key]??[];
  const [person,choose]=useState('');
  const people=[...cast,...existing.filter(l=>!cast.some(c=>c.id===l.id))];
  const owner=people.find(c=>c.id===person)??people.find(c=>c.id===existing[0]?.id)??people[0];
  return <details className="va-looks">
    <summary>跨镜外观锁 · {existing.map(c=>c.name).join('、')||'未锁定'}</summary>
    {owner?<><select aria-label="连续性人物" value={owner.id} onChange={e=>choose(e.target.value)}>
      {people.map(p=><option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
    </select>
    <LookEditor key={JSON.stringify([owner.id,existing])} {...props} owner={owner}/>
    </>:<small>本幕还没有可选人物，请先在人物表登记或在剧本标明说话人。</small>}
  </details>;
}
function LookEditor({owner,current,looks,cuts,assets,busy,command}:Props&{owner:LookSource}){
  const saved=looks[current.key]?.find(l=>l.id===owner.id);
  const [appearance,describe]=useState(saved?.appearance??owner.appearance);
  const [outfit,dress]=useState(saved?.outfit??owner.outfit);
  const [portrait,face]=useState(saved?.portrait??''),[wardrobe,suit]=useState(saved?.wardrobe??'');
  const [chosen,pick]=useState([current.key]);
  const valid=chosen.filter(key=>cuts.some(c=>c.key===key));
  const images=assets.filter(a=>a.mime.startsWith('image/')&&(!a.characterKey||[owner.id,owner.name].includes(a.characterKey)));
  function apply(remove:boolean){
    if(!valid.length||!window.confirm((remove?'解除':'保存')+'「'+owner.name+'」在 '+valid.length+' 个片段的外观锁？只影响后续制作，已有成片不会重做。'))return;
    void command('continuity',{continuity:{id:owner.id,clips:valid,value:remove?null:{appearance,outfit,portrait:portrait||undefined,wardrobe:wardrobe||undefined}}});
  }
  return <>
    <small>{saved?'正在编辑已锁快照':owner.historical?'历史幕无当时体态快照，请按原剧本填写。':'来自公开人物表，可调整本幕快照。'} 只影响选中片段的配图描述和本地 H3，不改写人物表。</small>
    <label>固定外观<textarea rows={2} maxLength={700} value={appearance} onChange={e=>describe(e.target.value.replace(/[\r\n]+/g,' '))}/></label>
    <label>服装与道具<textarea rows={2} maxLength={600} value={outfit} onChange={e=>dress(e.target.value.replace(/[\r\n]+/g,' '))}/></label>
    {(['character','outfit'] as const).map(category=>{
      const id=category==='character'?portrait:wardrobe,asset=assets.find(a=>a.id===id);
      return <label key={category}>{category==='character'?'人物参考':'服装参考'}
        <select value={id} onChange={e=>(category==='character'?face:suit)(e.target.value)}>
          <option value="">不指定图片</option>
          {images.filter(a=>a.category===category).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
        </select>{asset&&<img src={'/api/media/'+encodeURIComponent(asset.id)} alt={asset.name}/>}
      </label>;
    })}
    <small>图片用于 H3 参考，占用参考槽。云端制作需先解除本镜锁。</small>
    <div className="va-line"><button onClick={()=>pick(cuts.filter(c=>c.key===current.key||c.clip.summary.includes(owner.name)||c.clip.prompt.includes(owner.name)).map(c=>c.key))}>匹配提名镜头</button>
      <button onClick={()=>pick(cuts.map(c=>c.key))}>全幕</button><button onClick={()=>pick([current.key])}>仅此镜</button></div>
    <div className="va-look-grid">{cuts.map((c,i)=><button key={c.key} title={c.clip.summary} aria-pressed={chosen.includes(c.key)}
      onClick={()=>pick(old=>old.includes(c.key)?old.filter(k=>k!==c.key):[...old,c.key])}>
      {i+1}{looks[c.key]?.some(l=>l.id===owner.id)?' 🔒':''}</button>)}</div>
    <div className="va-line"><button disabled={busy||!valid.length||!(appearance.trim()||outfit.trim()||portrait||wardrobe)} onClick={()=>apply(false)}>锁定所选 {valid.length} 镜</button>
      <button disabled={busy||!valid.some(k=>looks[k]?.some(l=>l.id===owner.id))} onClick={()=>apply(true)}>解除所选</button></div>
  </>;
}

import {useState} from 'react';
import {fixed, visualKeys, visualLabels, type VisualKey, type VisualRow} from '../../../packages/core/public/visual.ts';
import {authFetch} from './authClient.ts';
import './visualTable.css';

const sources:Record<string,string>={card:'卡内设定',lore:'世界书',user:'手动锁定'};
export function VisualTable({sessionId,rows,refresh}:{sessionId:string;rows:VisualRow[];refresh:()=>unknown}){
  const [id,select]=useState('');
  const [edit,start]=useState<VisualKey>();
  const [draft,write]=useState('');
  const [busy,wait]=useState(false);
  const [note,notify]=useState('');
  const row=rows.find(r=>r.characterId===id)??rows.find(r=>r.kind==='protagonist')??rows[0];

  async function update(field?:VisualKey,value:string|null=null){
    if(busy)return;
    wait(true);
    notify(field?'保存中…':'正在核对角色卡与世界书…');
    try{
      const path=field?encodeURIComponent(row!.characterId)+'/visual':'visual-sync';
      const res=await authFetch('/api/session/'+encodeURIComponent(sessionId)+'/characters/'+path,{
        method:field?'PUT':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(field?{field,value}:{}),
      });
      const data=await res.json();
      if(!res.ok){notify(data.error||'操作失败，请检查权限');return;}
      start(undefined);
      await refresh();
      notify(field?(value===null?'已解锁，恢复剧情记录':'已锁定，解锁后可跟随剧情更新'):
        '补充 '+data.changed+' 项'+(data.deferred?'，散文解析暂未完成':''));
    }catch{notify('操作未确认，请刷新状态表核对');}
    finally{wait(false);}
  }
  return <details className="visual-table">
    <summary>角色体态表 · {rows.length} 人</summary>
    <div>
      {row && <select aria-label="查看人物体态" disabled={busy} value={row.characterId} onChange={e=>{select(e.target.value);start(undefined);notify('');}}>
        {rows.map(r=><option key={r.characterId} value={r.characterId}>{r.name}{r.kind==='protagonist'?' · 主角':''}</option>)}
      </select>}
      <button type="button" disabled={busy||!!edit} onClick={()=>void update()}>从世界书/角色卡重扫体态表</button>
    </div>
    <small role="status">{note}</small>
    {!row && <p>还没有可识别的人物。挂载人物设定后可重新扫描。</p>}
    {row && [true,false].map(profile=><table key={String(profile)}>
      <caption>{profile?'固定体貌':'当前身体与着装'}</caption>
      <tbody>{visualKeys.filter(k=>fixed(k)===profile).map(k=>{
        const cell=row.cells[k];
        const inherited=k==='current_outfit'&&!cell?row.cells.base_outfit:undefined;
        return <tr key={k}><th scope="row">{visualLabels[k]}</th>
          {edit===k?<td colSpan={2}>
            <textarea aria-label={visualLabels[k]} maxLength={200} value={draft} onChange={e=>write(e.target.value)} disabled={busy}/>
            <button type="button" disabled={busy||!draft.trim()} onClick={()=>void update(k,draft.trim())}>保存并锁定</button>
            <button type="button" disabled={busy} onClick={()=>start(undefined)}>取消</button>
          </td>:<>
            <td>{cell?.value??inherited?.value??'—'}<small>{cell?sources[cell.source]??'剧情更新':inherited?'沿用常服':''}</small></td>
            <td>
              <button type="button" disabled={busy||!!edit} onClick={()=>{start(k);write(cell?.value??inherited?.value??'');notify('');}}>编辑</button>
              {cell?.locked && <button type="button" disabled={busy||!!edit} onClick={()=>void update(k)}>解锁</button>}
            </td>
          </>}
        </tr>;
      })}</tbody>
    </table>)}
  </details>;
}

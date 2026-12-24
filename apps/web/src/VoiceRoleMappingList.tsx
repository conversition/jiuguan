import React,{useEffect,useState} from 'react';
import {authFetch} from './authClient.ts';
import {createVoiceRoleMappingClient,type VoiceRoleMapping} from './voiceRoleMappingClient.ts';
const client=createVoiceRoleMappingClient(authFetch);

export function VoiceRoleMappingList({jobId,refresh,onRevoked}:{jobId:string;refresh:number;onRevoked():void}) {
  const [cursors,setCursors]=useState<Array<string|undefined>>([undefined]);
  const [page,setPage]=useState<{items:VoiceRoleMapping[];nextCursor:string|null}|null>(null);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[reload,setReload]=useState(0);
  useEffect(()=>{let live=true;setPage(null);setError('');void client.list(jobId,cursors.at(-1)).then(value=>{if(live)setPage(value);}).catch(e=>{if(live)setError(e instanceof Error?e.message:'目录建议不可用');});return()=>{live=false;};},[jobId,cursors,refresh,reload]);
  async function revoke(item:VoiceRoleMapping){if(busy)return;setBusy(true);setError('');try{await client.write(jobId,item.directory,null,item.revision);onRevoked();setReload(n=>n+1);}catch(e){setError(e instanceof Error?e.message:'撤销失败');}finally{setBusy(false);}}
  return <div><p className="workshop-note">此导入任务的持久目录建议只预选角色，不确认身份或排除重叠；撤销不改变已保存的样本。</p>
    {error&&<p role="alert">{error} <button type="button" onClick={()=>setReload(n=>n+1)}>刷新建议</button></p>}
    {page&&<><ul>{page.items.map(item=><li key={item.directory}>{item.directory} → {item.voiceId??'已撤销'} {item.voiceId&&<button type="button" disabled={busy} onClick={()=>void revoke(item)}>撤销建议</button>}</li>)}</ul>
      <div className="workshop-actions"><button type="button" disabled={cursors.length===1} onClick={()=>setCursors(old=>old.slice(0,-1))}>目录建议上一页</button><button type="button" disabled={!page.nextCursor} onClick={()=>page.nextCursor&&setCursors(old=>[...old,page.nextCursor!])}>目录建议下一页</button></div></>}
  </div>;
}

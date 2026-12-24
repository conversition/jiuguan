import {voiceDirectoryOptions} from './voiceDirectoryMapping.ts';

export interface VoiceRoleMapping {jobId:string;directory:string;voiceId:string|null;revision:number;updatedAt:number}
type Fetcher=(path:string,init?:RequestInit)=>Promise<Response>;
// Must match the server's worst-case escaped JSON and base64url bound.
const MAX_MAPPING_CURSOR_LENGTH=Math.ceil((2048*6+128+7)*4/3);
const obj=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const valid=(value:unknown,jobId:string):value is VoiceRoleMapping=>obj(value)&&value.jobId===jobId&&typeof value.directory==='string'
  && voiceDirectoryOptions(`${value.directory}/x`).includes(value.directory)&&value.directory.length<=2048
  &&(value.voiceId===null||typeof value.voiceId==='string'&&!!value.voiceId)&&Number.isSafeInteger(value.revision)&&Number(value.revision)>0&&Number.isSafeInteger(value.updatedAt);
export class VoiceMappingConflict extends Error {constructor(){super('目录建议已被其他操作修改，请刷新后重新核对。');}}
export function createVoiceRoleMappingClient(fetcher:Fetcher) {
  async function request(jobId:string,suffix:string,init?:RequestInit) {
    const response=await fetcher(`/api/voice/imports/${encodeURIComponent(jobId)}/role-mappings${suffix}`,init);
    const data:unknown=await response.json().catch(()=>null);
    if(!response.ok){if(response.status===409&&obj(data)&&data.code==='voice-mapping-conflict')throw new VoiceMappingConflict();throw new Error(`目录角色建议暂不可用（HTTP ${response.status}）`);}
    if(!obj(data))throw new Error('目录角色建议响应不完整');return data;
  }
  function mapping(value:unknown,jobId:string):VoiceRoleMapping|null {if(value===null)return null;if(!valid(value,jobId))throw new Error('目录角色建议响应不完整');return value;}
  return {
    async list(jobId:string,cursor?:string) {const query=new URLSearchParams({limit:'50'});if(cursor)query.set('cursor',cursor);const result=await request(jobId,`?${query}`);
      if(!Array.isArray(result.items)||result.items.length>50||!result.items.every(item=>valid(item,jobId))||!(result.nextCursor===null||typeof result.nextCursor==='string'&&result.nextCursor.length>0&&result.nextCursor.length<=MAX_MAPPING_CURSOR_LENGTH))throw new Error('目录角色建议响应不完整');
      return {items:result.items as VoiceRoleMapping[],nextCursor:result.nextCursor as string|null};},
    async resolve(jobId:string,fileId:string,path:string) {const query=new URLSearchParams({fileId});const result=await request(jobId,`/resolve?${query}`);const item=mapping(result.mapping,jobId);
      if(item&&(!item.voiceId||!voiceDirectoryOptions(path).includes(item.directory)))throw new Error('目录角色建议不属于当前录音');return item;},
    async exact(jobId:string,directory:string) {const result=await request(jobId,'/exact',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({directory})});const item=mapping(result.mapping,jobId);
      if(item&&item.directory!==directory)throw new Error('目录角色建议响应不完整');return item;},
    async write(jobId:string,directory:string,voiceId:string|null,expectedRevision:number) {
      const response=await request(jobId,'',{method:voiceId===null?'DELETE':'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({directory,...(voiceId===null?{}:{voiceId}),expectedRevision})});
      const result=mapping(response.mapping,jobId);if(!result||result.directory!==directory||result.voiceId!==voiceId||result.revision<expectedRevision)throw new Error('目录角色建议响应不完整');return result;
    },
  };
}

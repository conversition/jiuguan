/** Per-device receipts store only hashes, flags and counts. No job or live
 * database is authoritative for what has been delivered to another device. */
import {createHash,randomUUID} from 'node:crypto';
import {createWriteStream,createReadStream,existsSync,lstatSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {z} from 'zod';
import {pipeline} from 'node:stream/promises';
import {copyFile,rename} from 'node:fs/promises';
import {check,describe,scanPack,type Entry,type Delta} from './session-pack-archive.ts';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const receipt=z.strictObject({
  version:hex,local:hex,groups:z.record(z.string(),hex),round:z.number().int().nonnegative(),
  profiles:z.boolean(),art:z.boolean(),pg:hex.optional(),sqlite:hex.optional(),assets:z.array(hex).max(100000)
});
export type Receipt=z.infer<typeof receipt>;
const ledger=z.strictObject({anchor:hex,sent:z.array(hex).max(10).optional(),history:z.array(receipt).min(1).max(12)});
export type Ledger=z.infer<typeof ledger>;
export type SyncView={
  kind:'full'|'delta';state:'export'|'new'|'same'|'update'|'conflict';version:string;base?:string;
  localVersion?:string;round:number;localRound?:number;changed:string[];reusedBytes:number;
  canPair?:boolean;incomingSize?:number;backupSize?:number;backupName?:string;
};
const file=(root:string,sid:string)=>join(root,'.jg-receipts-'+digest(sid)+'.json');
export function readLedger(root:string,sid:string):Ledger|undefined{
  const path=file(root,sid);
  if(!existsSync(path))return;
  const st=lstatSync(path);
  check(st.isFile()&&st.nlink===1&&st.size<=96*1024**2,'同步记录文件异常');
  const result=ledger.safeParse(JSON.parse(readFileSync(path,'utf8')));
  check(result.success&&result.data.history.some(r=>r.version===result.data.anchor),'同步记录已损坏，请先检查本机数据');
  return result.data;
}
export function forgetLedger(root:string,sid:string){
  rmSync(file(root,sid),{force:true});
}
export function remember(root:string,sid:string,r:Receipt,advance:boolean){
  const prior=readLedger(root,sid);
  // Sending an update is not an acknowledgement. Until a return transfer,
  // produce cumulative deltas against the last imported/full checkpoint.
  const anchor=advance||!prior?r.version:prior.anchor;
  const rows=[r,...(prior?.history??[]).filter(p=>p.version!==r.version)];
  const base=rows.find(p=>p.version===anchor)!;
  const history=[base,...rows.filter(p=>p!==base).slice(0,11)];
  const sent=advance?[]:[...new Set([r.version,...prior?.sent??[]])].slice(0,10);
  const path=file(root,sid),temp=path+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(temp,JSON.stringify(ledger.parse({anchor,history,sent})),{flag:'wx',mode:0o600,flush:true});
    renameSync(temp,path);
  }finally{rmSync(temp,{force:true});}
}
const objectKey=(f:Entry)=>digest(JSON.stringify([f.name,f.hash,f.size]));
function reusable(name:string){
  return name.startsWith('attachments/')||name.startsWith('media-assets/')&&!name.endsWith('.jsonl')||
    name.startsWith('voice/')&&!name.endsWith('.json')||name.startsWith('extras/art/bases/')||
    /^(cards|presets|worldbooks)\//.test(name);
}
function group(table:string){
  if(['memory_meta','chat_log','round_ledger','turn_job_outcome','session_control'].includes(table))return '对话与设置';
  if(/^(script|creative|director)/.test(table))return '剧本与导演';
  if(/^(video|film|takes|voice_score)/.test(table))return '剪辑与合片';
  if(/^(art|portrait|assets)/.test(table))return '画面与素材';
  if(/^(lore|session_lore|worldbook)/.test(table))return '世界书';
  return '记忆与人物';
}
export type Capture={files:Entry[];receipt:Receipt};
export async function measure(root:string,sid:string,profiles:boolean):Promise<Capture>{
  const files=await scanPack(root);
  const buckets=new Map<string,string[]>();
  function push(key:string,value:unknown){
    const list=buckets.get(key)??[];
    list.push(digest(JSON.stringify(value)));
    buckets.set(key,list);
  }
  const vectors=createHash('sha256');
  let round=0,vectorRows=0;
  for(const f of files){
    const name=f.name;
    if(name==='vectors.bin')continue; // accelerators may differ across devices
    if(name==='conversation.jsonl'||name==='media-assets/records.jsonl'){
      let table='',columns:string[]=[];
      const stream=createReadStream(join(root,name),{encoding:'utf8'});
      try{
        for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
          const data=JSON.parse(line);
          if(name!=='conversation.jsonl'){
            const [t,row]=data;
            if(t==='art_renders')delete row.owner;
            push(group(t),[t,row]);continue;
          }
          if(!line.startsWith(' ')){[table,columns]=data;continue;}
          if(table==='vec_memory'){vectors.update(line+'\n');vectorRows++;continue;}
          if(['sqlite_sequence','idx_entity','vec_index_build','worldbook_preparation_entry_cache_v1'].includes(table))continue;
          const row=Object.fromEntries(columns.map((key,i)=>[key,data[i]]));
          if(table==='chat_log'&&row.role==='assistant')round=Math.max(round,Number(row.round));
          if(table==='memory_meta'){
            const cfg=JSON.parse(row.config);
            delete cfg._portableCardV1;delete cfg._portableStyleV1;
            row.config=cfg;
          }
          if(table==='session_control')delete row.updated_at;
          push(group(table),[table,row]);
        }
      }finally{stream.destroy();}
    }else{
      const key=name.startsWith('media-assets/')?'画面与素材':name.startsWith('voice/')?'声音':
        name.startsWith('attachments/')?'消息图片':name.startsWith('extras/art/')?'画风工作流':'卡片、世界书与预设';
      push(key,[name,f.hash]);
    }
  }
  const groups=Object.fromEntries([...buckets.keys()].sort().map(key=>[key,digest(buckets.get(key)!.sort().join(''))]));
  const version=digest(JSON.stringify(['jg-sync-v1',sid,groups]));
  const assets=files.filter(f=>reusable(f.name)).map(objectKey);
  const art=files.some(f=>f.name.startsWith('extras/art/'));
  const sqlite=vectorRows?vectors.digest('hex'):undefined;
  const pg=files.find(f=>f.name==='vectors.bin')?.hash;
  return {files,receipt:{profiles,art,groups,round,version,local:version,assets,sqlite,pg}};
}
export function compare(a:Receipt,b:Receipt){
  return [...new Set([...Object.keys(a.groups),...Object.keys(b.groups)])].filter(k=>a.groups[k]!==b.groups[k]);
}
export function omitFrom(base:Receipt,files:Entry[]):Delta{
  const known=new Set(base.assets);
  const all=new Set(files.map(f=>f.hash));
  for(const f of files)if(!known.has(objectKey(f)))all.delete(f.hash);
  return {base:base.version,omit:[...all]};
}
export function verifyReuse(base:Receipt,delta:Delta,uploaded:Entry[],local:Entry[]){
  const keys=new Set(base.assets),available=new Set(local.map(objectKey)),omit=new Set(delta.omit);
  for(const f of uploaded){
    if(!omit.has(f.hash))continue;
    const key=objectKey(f);
    check(reusable(f.name)&&keys.has(key)&&available.has(key),'本机已缺少或修改了基线素材，请在发送端改用完整包');
  }
}
export function reused(files:Entry[],delta?:Delta){
  const keys=new Set(delta?.omit);
  return files.reduce((sum,f)=>sum+(keys.delete(f.hash)?f.size:0),0);
}

// Preserve the table header, so missing optional local caches can be rebuilt.
// No business rows may come from the recipient, even if a package is forged.
async function* rows(path:string){
  const stream=createReadStream(path,{encoding:'utf8'});
  try{for await(const line of createInterface({input:stream,crlfDelay:Infinity}))yield line;}
  finally{stream.destroy();}
}
async function spliceVectors(root:string,local?:string){
  const path=join(root,'conversation.jsonl'),next=path+'.tmp';
  async function* rewrite(){
    let vector=false;
    for await(const line of rows(path)){
      if(!line.startsWith(' ')){
        vector=JSON.parse(line)[0]==='vec_memory';
        yield line+'\n';
        if(vector&&local){
          let select=false,matched=false;
          for await(const other of rows(join(local,'conversation.jsonl'))){
            if(!other.startsWith(' ')){
              if(select)break;
              if(other===line)matched=select=true;
            }else if(select)yield other+'\n';
          }
          check(matched,'本机向量缓存结构不匹配，请改用完整包');
        }
      }else if(!vector)yield line+'\n';
    }
  }
  await pipeline(rewrite(),createWriteStream(next,{flags:'wx',mode:0o600}));
  await rename(next,path);
}
export async function compactVectors(root:string,base:Receipt,snapshot:Capture,d:Delta){
  let files=snapshot.files,saved=0;
  const {receipt:r}=snapshot;
  if(r.pg&&r.pg===base.pg){
    d.pg=r.pg;
    saved+=files.find(f=>f.name==='vectors.bin')!.size;
    files=files.filter(f=>f.name!=='vectors.bin');
  }
  if(r.sqlite&&r.sqlite===base.sqlite){
    d.sqlite=r.sqlite;
    await spliceVectors(root);
    const slim=await describe(root,'conversation.jsonl');
    saved+=files.find(f=>f.name===slim.name)!.size-slim.size;
    files=files.map(f=>f.name===slim.name?slim:f);
  }
  return {files,saved};
}
export async function expandVectors(stage:string,current:string,d:Delta,base:Receipt,here:Capture){
  let saved=0;
  if(d.pg){
    check(base.pg===d.pg&&!existsSync(join(stage,'vectors.bin')),'向量基线不匹配');
    if(here.receipt.pg===d.pg){
      await copyFile(join(current,'vectors.bin'),join(stage,'vectors.bin'),1);
      saved+=here.files.find(f=>f.name==='vectors.bin')!.size;
    }
  }
  if(d.sqlite){
    check(base.sqlite===d.sqlite,'本地向量版本不匹配');
    if(here.receipt.sqlite===d.sqlite){
      const size=()=>lstatSync(join(stage,'conversation.jsonl')).size;
      const before=size();
      await spliceVectors(stage,current);
      saved+=size()-before;
    }
  }
  return saved;
}

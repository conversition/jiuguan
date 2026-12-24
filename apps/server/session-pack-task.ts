import {parentPort,workerData} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {mkdir,stat,rm,rename,open} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,lstatSync,realpathSync,createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {transferArtExtras} from './session-pack-art.ts';
import {check,unseal,readPack,writePack,seal,sessionKey,type PackInfo,type Delta} from './session-pack-archive.ts';
import {writeReader} from './session-pack-reader.ts';
import {transferMedia} from './session-pack-media.ts';
import {transferVoice} from './session-pack-voice.ts';
import {exportMemory,restoreMemory,confirmRevision,screenSecrets} from './session-pack-memory.ts';
import {compactVectors,expandVectors,compare,measure,remember,readLedger,verifyReuse,omitFrom,reused,type Receipt,type SyncView} from './session-pack-sync.ts';
import {exportVectors,importVectors,stageVectorUpdate} from './session-pack-vector.ts';
import {planPublication,publish,type Roots} from './session-pack-publish.ts';

export type PackTask=Roots&{work:string}&(
  {action:'export';sessionId:string;profiles:boolean;delta?:boolean;art?:boolean;reader?:boolean;password:string}|
  {action:'inspect';password:string}|
  {action:'commit';info:PackInfo&{sync?:SyncView};expected?:string;replace?:boolean}
);
export type PackResult={status:'preview'|'done'|'download';info:PackInfo&{sync?:SyncView};size?:number;readerSize?:number};
function flush(root:string,sessionId:string){
  for(const name of [sessionId+'.db','screenplays.sqlite','art-renders.sqlite','media-assets/index.sqlite',
    'director-creative.sqlite','voice/voice.sqlite','voice/voice-auto.sqlite']){
    const path=join(root,name);
    if(!existsSync(path))continue;
    const db=new DatabaseSync(path);
    try{
      check(db.prepare('PRAGMA integrity_check').get()?.integrity_check==='ok','恢复数据库校验失败');
      check(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy===0,'数据库正在写入');
    }finally{db.close();}
  }
}
// Keep only a read-only handle, never a long read transaction or a write
// lock. If an editor saves during capture, keep its change and retry the export.
async function stableCapture<T>(data:string,voice:string,capture:()=>Promise<T>):Promise<T>{
  const open:DatabaseSync[]=[],checks:Array<()=>boolean>=[];
  try{
    for(const path of ['screenplays.sqlite','director-creative.sqlite','art-renders.sqlite','media-assets/index.sqlite']
      .map(name=>join(data,name)).concat(['voice.sqlite','voice-auto.sqlite'].map(name=>join(voice,'voice',name)))){
      if(!existsSync(path)){checks.push(()=>!existsSync(path));continue;}
      const st=lstatSync(path,{bigint:true});
      check(st.isFile()&&st.nlink===1n,'制作库文件路径异常');
      const db=new DatabaseSync(path,{readOnly:true});open.push(db);
      const version=()=>db.prepare('PRAGMA data_version').get()?.data_version;
      const seen=version();
      checks.push(()=>existsSync(path)&&lstatSync(path,{bigint:true}).ino===st.ino&&version()===seen);
    }
    const result=await capture();
    check(checks.every(f=>f()),'打包时剧本或音画库发生了变动，请等保存完成后重新导出。');
    return result;
  }finally{for(const db of open)db.close();}
}

async function inspectMetadata(stage:string){
  for(const name of ['media-assets/records.jsonl','voice/session-voice-v1.json']){
    const file=join(stage,name);
    if(!existsSync(file))continue;
    const input=createReadStream(file,{encoding:'utf8'});
    try{for await(const line of createInterface({input,crlfDelay:Infinity}))screenSecrets(line);}
    finally{input.destroy();}
  }
}

async function capture(t:Roots,stage:string,sessionId:string,profiles:boolean,art:boolean,
  progress:(step:string)=>void,withPG=true){
  const {data,voice}=t;
  check(resolve(data,sessionId+'.db')===realpathSync.native(join(data,sessionId+'.db')),'会话路径无效');
  const warnings:string[]=[];
  const option={target:stage,sessionId,warnings,importing:false};
  await mkdir(stage);
  const counts=await stableCapture(data,voice,async()=>{
    progress('核对正文、记忆和原始资源');
    const {counts,revision}=await exportMemory(data,stage,sessionId,warnings);
    progress('收集剧本、图片与影片依赖');
    Object.assign(counts,await transferMedia({...option,source:data}));
    counts.artStyles=art?await transferArtExtras({...option,source:data}):0;
    progress('收集声音与演绎记录');
    Object.assign(counts,await transferVoice({...option,source:voice,includeProfiles:profiles}));
    await inspectMetadata(stage);
    if(withPG){
      progress('核对本会话向量索引');
      Object.assign(counts,await exportVectors(data,stage,sessionId,warnings));
    }
    confirmRevision(data,sessionId,revision);
    return counts;
  });
  const info={sessionId,created:Date.now(),profiles,counts,warnings:[...new Set(warnings)]};
  return {info,...await measure(stage,sessionId,profiles)};
}
const remove=(dir:string)=>rm(dir,{recursive:true,force:true,maxRetries:3});
const quiet=()=>{};
function oldVersion(t:Roots,sid:string,base?:string){
  const log=readLedger(t.data,sid);
  return log?.history.find(r=>r.version===(base??log.anchor));
}
function watch(t:Roots,sid:string){
  const names=[sid+'.db','screenplays.sqlite','director-creative.sqlite','art-renders.sqlite','media-assets/index.sqlite'];
  const dbs:DatabaseSync[]=[],checks:(()=>boolean)[]=[];
  const close=()=>dbs.forEach(db=>db.close());
  try{
    for(const path of names.map(n=>join(t.data,n)).concat(['voice.sqlite','voice-auto.sqlite'].map(n=>join(t.voice,'voice',n)))){
      if(!existsSync(path))continue;
      const st=lstatSync(path,{bigint:true});
      check(st.isFile()&&st.nlink===1n);
      const db=new DatabaseSync(path,{readOnly:true});dbs.push(db);
      const version=()=>db.prepare('PRAGMA data_version').get()?.data_version;
      const seen=version();
      checks.push(()=>version()===seen&&lstatSync(path,{bigint:true}).ino===st.ino);
    }
    return {close,verify:()=>check(checks.every(fn=>fn()),'同步期间本机产生了新修改，请重新检查两端进度。')};
  }catch(e){close();throw e;}
}

export async function runPack(t:PackTask,progress:(stage:string)=>void=quiet):Promise<PackResult>{
  const {work,data}=t;
  const stage=join(work,'records'),target=join(work,'restored'),zip=join(work,'plain.zip'),payload=join(work,'project.jgsession');
  if(t.action==='export'){
    const sessionId=sessionKey.parse(t.sessionId);
    const prior=oldVersion(t,sessionId);
    if(t.delta)check(prior,'还没有同步基线。请先导出完整包并在另一台电脑导入。');
    const {info,files,receipt}=await capture(t,stage,sessionId,t.profiles,!!t.art,progress);
    const delta=t.delta&&prior?omitFrom(prior,files):undefined;
    const sync:SyncView={kind:delta?'delta':'full',state:'export',version:receipt.version,base:delta?.base,
      round:receipt.round,changed:prior?compare(prior,receipt):Object.keys(receipt.groups),reusedBytes:reused(files,delta)};
    let wire=files;
    if(prior&&delta){
      delta.previous=readLedger(data,sessionId)?.sent;
      const compact=await compactVectors(stage,prior,{receipt,files},delta);
      wire=compact.files;
      sync.reusedBytes+=compact.saved;
    }
    progress('按内容去重并写入 ZIP64');
    await writePack(stage,t.password?zip:payload,info,progress,{files:wire,delta});
    if(t.password){progress('保护会话包');await seal(zip,payload,t.password);}
    let readerSize:number|undefined;
    if(t.reader){
      progress('生成独立阅读副本');
      await writeReader(stage,sessionId);
      const reader=join(work,'reader.html');
      await rename(join(stage,'reader.html'),reader);
      readerSize=(await stat(reader)).size;
    }
    await remove(stage);
    if(t.password)await rm(zip,{force:true,maxRetries:3});
    remember(data,sessionId,receipt,!delta);
    return {status:'download',info:{...info,sync},size:(await stat(payload)).size,readerSize};
  }
  if(t.action==='inspect'){
    progress('验证会话包与每个文件');
    await mkdir(stage);await mkdir(target);
    let delta:Delta|undefined,base:Receipt|undefined;
    const current=join(work,'local');
    let local:Awaited<ReturnType<typeof capture>>|undefined;
    const info=await readPack(await unseal(payload,zip,t.password),stage,progress,async(meta,d,files)=>{
      delta=d;
      const sid=meta.sessionId;
      base=oldVersion(t,sid,d.base);
      check(base&&existsSync(join(data,sid+'.db')),'找不到此更新包对应的共同版本，请让发送端提供最新完整包。');
      local=await capture(t,current,sid,base.profiles,base.art,progress,!!d.pg);
      verifyReuse(base,d,files,local.files);
      return current;
    });
    if(existsSync(zip))await rm(zip,{force:true,maxRetries:3});
    const {sessionId,profiles}=info;
    const warnings=[...info.warnings];
    const vectorReuse=delta&&base&&local?await expandVectors(stage,current,delta,base,local):0;
    const option={source:stage,target,sessionId,warnings,importing:true};
    progress('预演恢复正文和回合记录');
    const counts=await restoreMemory(stage,target,sessionId,warnings);
    progress('预演剧本、音画和素材库');
    Object.assign(counts,await transferMedia(option));
    counts.artStyles=await transferArtExtras(option);
    Object.assign(counts,await transferVoice({...option,includeProfiles:profiles}));
    await inspectMetadata(stage);
    for(const [key,value] of Object.entries(counts))check(info.counts[key]===value,'导入数量与清单不一致 · '+key);
    flush(target,sessionId);
    const {receipt,files}=await measure(stage,sessionId,profiles);
    if(delta?.sqlite&&delta.sqlite!==receipt.sqlite){
      const db=new DatabaseSync(join(target,sessionId+'.db'));
      try{db.exec("INSERT OR REPLACE INTO vec_index_build(build_id,source,status,created_at) VALUES('portable-vector-rebuild','portable','pending',0)");}
      finally{db.close();}
      warnings.push('本机缺少可复用的记忆向量，打开会话后按需重建。');
    }
    const sync:SyncView={kind:delta?'delta':'full',state:'new',version:receipt.version,round:receipt.round,
      base:delta?.base,reusedBytes:reused(files,delta)+vectorReuse,changed:Object.keys(receipt.groups)};
    if(existsSync(join(data,sessionId+'.db'))){
      const prior=oldVersion(t,sessionId,delta?.base);
      local??=await capture(t,current,sessionId,prior?.profiles??profiles,prior?.art??receipt.art,progress,false);
      const here=local.receipt;
      const same=oldVersion(t,sessionId,receipt.version);
      sync.localVersion=here.version;
      sync.localRound=here.round;
      sync.changed=compare(here,receipt);
      const latest=oldVersion(t,sessionId);
      const direct=base?.local===here.version;
      // Only a locally accepted intermediate in this sender's cumulative series
      // may advance. An edit on either device invalidates that equality.
      const chained=latest&&latest.local===here.version&&delta?.previous?.includes(latest.version);
      sync.state=here.version===receipt.version||same?.local===here.version?'same':
        delta&&(direct||chained)?'update':'conflict';
      if(sync.state==='same'&&!delta&&!same)sync.canPair=true;
      if(sync.state==='conflict'){
        progress('整理对方的独立副本');
        const incoming=join(work,'incoming.jgsession');
        await writePack(stage,incoming,info,progress,{files});
        sync.incomingSize=(await stat(incoming)).size;
      }
      await remove(current);
    }else await planPublication(t,target,sessionId);
    return {status:'preview',info:{...info,sync,warnings:[...new Set(warnings)]},size:(await stat(payload)).size};
  }
  const {sync,...meta}=t.info;
  const {sessionId:sid}=meta;
  check(sync,'请先预览会话包');
  if(sync.state==='same'){
    // Upgraded peers can establish a checkpoint without closing an open
    // conversation or publishing even one row from the incoming archive.
    if(sync.canPair){
      check(sync.kind==='full'&&sync.localVersion===sync.version&&t.expected===sync.version,'请重新核对同步基线');
      progress('核对并登记共同版本');
      const prior=oldVersion(t,sid);
      const incoming=await measure(stage,sid,meta.profiles);
      const here=await capture(t,join(work,'pair'),sid,prior?.profiles??meta.profiles,prior?.art??incoming.receipt.art,progress,false);
      check(here.receipt.version===sync.version&&incoming.receipt.version===sync.version,'本机进度已变化，请重新检查会话包。');
      remember(data,sid,incoming.receipt,true);
    }
    return {status:'done',info:t.info};
  }
  const {receipt}=await measure(stage,sid,meta.profiles);
  check(receipt.version===sync.version,'预演副本已变化，请重新导入');
  let counts:Record<string,number>={};
  if(sync.state==='new'){
    progress('检查目标文件与共享素材冲突');
    const plan=await planPublication(t,target,sid);
    progress('核验模型并恢复向量');
    let rollback:(()=>Promise<void>)|undefined;
    try{
      counts=await importVectors(stage,target,sid,meta.warnings,undo=>{rollback=undo;});
      flush(target,sid);
      progress('发布已校验的会话工程');
      publish(t,target,sid,plan);
    }catch(e){
      await rollback?.();
      throw e;
    }
  }else{
    check(sync.state==='update'||sync.state==='conflict');
    check(sync.localVersion&&t.expected===sync.localVersion,'请重新核对本机版本并确认更新');
    check(sync.state!=='conflict'||t.replace===true,'两端均有改动，请先选择保留方案');
    progress('重新核对本机进度');
    const before=oldVersion(t,sid,sync.base);
    const current=join(work,'before');
    const witness=watch(t,sid);
    try{
      const here=await capture(t,current,sid,before?.profiles??meta.profiles,before?.art??receipt.art,progress);
      check(here.receipt.version===sync.localVersion,'检查后本机进度已改变，未覆盖。请重新检查会话包。');
      if(sync.state==='update')check(before?.local===sync.localVersion||oldVersion(t,sid)?.local===sync.localVersion,'共同版本已变化，请重新检查');
      const {planUpdate,publishUpdate}=await import('./session-pack-update.ts');
      const n=await stageVectorUpdate(data,target,sid,meta.warnings);
      counts={sqliteVectors:n,pgChunks:0,pgAliases:0};
      flush(target,sid);
      const plan=await planUpdate(t,target,sid);
      witness.verify();
      progress('备份本机原会话和创作工程');
      const folder=join(data,'session-backups');
      await mkdir(folder,{recursive:true});
      check(lstatSync(folder).isDirectory()&&resolve(folder)===realpathSync.native(folder),'备份目录异常');
      const name='before-'+Date.now()+'-'+randomUUID()+'.jgsession';
      const backup=join(folder,name),pending=join(work,'backup.jgsession');
      // An earlier checkpoint may have omitted recipes. Include the outgoing
      // session's existing recipes before changing its local archive.
      if(receipt.art&&!here.receipt.art&&before?.art===false){
        here.info.counts.artStyles=await transferArtExtras({source:data,target:current,sessionId:sid,importing:false,warnings:here.info.warnings});
        here.files=(await measure(current,sid,here.info.profiles)).files;
      }
      await writePack(current,pending,here.info,progress,{files:here.files});
      const handle=await open(pending,'r+');
      try{await handle.sync();}finally{await handle.close();}
      await rename(pending,backup);
      sync.backupName=name;sync.backupSize=(await stat(backup)).size;
      progress('更新本机会话和创作项目');
      publishUpdate(t,target,sid,plan,witness.verify);
    }finally{witness.close();}
    progress('核对更新后的本机向量');
    try{counts=await importVectors(stage,data,sid,meta.warnings,undefined,true);}
    catch{meta.warnings.push('会话已更新。向量索引将在打开会话后按需重建。');}
  }
  // Imported rows may carry local-only defaults, new ownership or archived
  // playback data. Match the sender's version to the actual published state.
  progress('登记双端共同版本');
  try{
    const local=await capture(t,join(work,'published'),sid,meta.profiles,receipt.art,quiet,false);
    remember(data,sid,{...receipt,local:local.receipt.version},true);
  }catch{
    meta.warnings.push('会话已恢复，暂未登记同步基线。请在本机重新导出完整包再同步。');
  }
  return {status:'done',info:{...meta,sync,counts:{...meta.counts,...counts},warnings:[...new Set(meta.warnings)]}};
}

// All expensive SQLite scans and archive work stay off the HTTP event loop.
if(parentPort&&workerData?.type==='session-pack-v1'){
  const port=parentPort;
  void runPack(workerData.task,stage=>port.postMessage({stage})).then(
    result=>port.postMessage({result}),
    e=>port.postMessage({error:e instanceof Error&&/^[\u4e00-\u9fff]/.test(e.message)?e.message.slice(0,380):
      e?.code==='ENOSPC'?'可用磁盘空间不足':'数据不可读取、版本不兼容或校验失败，请检查文件和本机存储。'})
  );
}

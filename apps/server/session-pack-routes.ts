import {Worker} from 'node:worker_threads';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {realpathSync,createReadStream,createWriteStream} from 'node:fs';
import {mkdtemp,rm,writeFile,lstat,readFile} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {join,relative} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {check,packLimit,sessionKey,type PackInfo} from './session-pack-archive.ts';
import type {PackTask,PackResult} from './session-pack-task.ts';

type Context={
  data:string;voice:string;device:string;
  allowed:(id:string)=>boolean;active:(id:string)=>boolean;claim:(id:string,update:boolean)=>()=>void;
};
type Job={id:string;dir:string;device:string;status:'uploaded'|'working'|'failed'|PackResult['status'];
  stage:string;size?:number;readerSize?:number;info?:PackResult['info'];error?:string;worker?:Worker;committing?:boolean;timer?:NodeJS.Timeout;};
const jobs=new Map<string,Job>();
const password=z.string().max(256).refine(p=>!p||p.length>=8).default('');
const id=z.string().uuid();
const command=z.discriminatedUnion('action',[
  z.object({action:z.literal('export'),sessionId:sessionKey,delta:z.boolean().optional(),profiles:z.boolean().default(false),art:z.boolean().default(false),reader:z.boolean().default(false),password}).strict(),
  z.object({action:z.literal('inspect'),id,password}).strict(),
  z.object({action:z.literal('commit'),id,expected:z.string().regex(/^[a-f0-9]{64}$/).optional(),replace:z.literal(true).optional()}).strict(),
  z.object({action:z.literal('cancel'),id}).strict()
]);
export async function cleanPreviousTransfers(root:string,names:string[]){
  for(const name of names){
    if(!/^\.session-pack-[A-Za-z0-9]{6}$/.test(name))continue;
    const dir=join(root,name),marker=join(dir,'.owner');
    if(!((await lstat(dir)).isDirectory()))continue;
    const st=await lstat(marker).catch(()=>null);
    if(!st?.isFile()||st.nlink!==1||st.size!==36)continue;
    const key=await readFile(marker,'utf8');
    if(!id.safeParse(key).success||jobs.has(key))continue;
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}

async function dispose(job:Job){
  if(job.committing)return;
  jobs.delete(job.id);
  clearTimeout(job.timer);
  if(job.worker)await job.worker.terminate();
  await rm(job.dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
}
function expire(job:Job){
  clearTimeout(job.timer);
  job.timer=setTimeout(()=>void dispose(job),60*60*1000).unref();
}
async function create(ctx:Context){
  check([...jobs.values()].filter(j=>j.status!=='failed'&&j.status!=='done').length<6,'暂存任务过多，请先关闭用完的会话包。');
  const dir=await mkdtemp(join(ctx.data,'.session-pack-'));
  const job:Job={dir,device:ctx.device,id:randomUUID(),stage:'等待检查',status:'uploaded'};
  await writeFile(join(dir,'.owner'),job.id,{flag:'wx',mode:0o600});
  jobs.set(job.id,job);expire(job);
  return job;
}
function get(ctx:Context,id:string){
  const job=jobs.get(id);
  check(job&&job.device===ctx.device,'会话包任务不存在或已过期');
  return job;
}
function start(job:Job,task:PackTask,ctx:Context){
  check(![...jobs.values()].some(j=>j.worker),'已有打包任务正在处理，请稍后再试。');
  const release=task.action==='commit'&&task.info.sync?.state!=='same'?ctx.claim(task.info.sessionId,!!task.info.sync?.localVersion):()=>{};
  try{
    const worker=new Worker(new URL(import.meta.url.endsWith('.ts')?'./session-pack-task.ts':'./session-pack-task.js',import.meta.url),{
      workerData:{type:'session-pack-v1',task},
      execArgv:import.meta.url.endsWith('.ts')?['--experimental-strip-types','--experimental-transform-types']:[]
    });
    job.worker=worker;job.status='working';job.stage='准备中';job.committing=task.action==='commit';
    clearTimeout(job.timer);
    const finish=(error?:string,result?:PackResult)=>{
      if(job.worker!==worker)return;
      job.worker=undefined;job.committing=false;release();
      if(!jobs.has(job.id))return;
      expire(job);
      if(result&&ctx.allowed(result.info.sessionId)){
        job.stage=result.status==='preview'?'已核对，等待确认':result.status==='done'?'导入完成':'已生成会话包';
        job.info=result.info;job.readerSize=result.readerSize;job.status=result.status;job.size=result.size??job.size;
      }else{
        job.status='failed';job.error=error??'无法完成迁移，请确认会话可用与版本兼容。';
      }
      if(job.status==='failed'||job.status==='done')void rm(job.dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
    };
    worker.on('message',message=>{
      if(message.stage)job.stage=message.stage;
      else finish(message.error,message.result);
    });
    worker.once('error',()=>finish('迁移进程出错，请检查版本和可用空间。'));
    worker.once('exit',()=>finish());
  }catch(e){release();throw e;}
}
export async function sessionPackRoute(ctx:Context,req:IncomingMessage,res:ServerResponse,path:string,
    read:()=>Promise<unknown>,send:(data:unknown,status?:number)=>void){
  res.setHeader('Cache-Control','private, no-store');
  try{
    if(req.method==='GET'){
      const [, , ,key,download]=path.split('/');
      const job=get(ctx,id.parse(key));
      if(job.info&&(!job.committing||download))check(ctx.allowed(job.info.sessionId),'会话已关闭或无法访问');
      if(download==='download'){
        check(job.info,'导出文件尚未就绪');
        const query=new URL(req.url!,'http://localhost').searchParams;
        const sync=job.info.sync;
        let source:string,filename:string,size:number|undefined;
        if(query.get('backup')==='1'){
          check(job.status==='done'&&sync?.backupName&&/^before-\d+-[a-f0-9-]{36}\.jgsession$/.test(sync.backupName));
          filename=sync.backupName;
          source=join(ctx.data,'session-backups',filename);
          size=sync.backupSize;
        }else if(query.get('incoming')==='1'){
          check(job.status==='preview'&&sync?.state==='conflict'&&sync.incomingSize);
          source=join(job.dir,'incoming.jgsession');
          size=sync.incomingSize;filename=job.info.sessionId+'-incoming.jgsession';
        }else{
          check(job.status==='download','导出文件尚未就绪');
          const reader=query.get('reader')==='1';
          if(reader)check(job.readerSize,'本次未生成阅读副本');
          source=join(job.dir,reader?'reader.html':'project.jgsession');
          filename=job.info.sessionId+(reader?'.html':sync?.kind==='delta'?'.jgdelta':'.jgsession');
          size=reader?job.readerSize:job.size;
        }
        const st=await lstat(source);
        check(size&&st.size===size&&st.isFile()&&st.nlink===1&&!relative(source,realpathSync.native(source)),'下载文件无效');
        clearTimeout(job.timer);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':size,
          'Content-Security-Policy':"default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
          'Content-Disposition':'attachment; filename="'+filename+'"','X-Content-Type-Options':'nosniff'});
        try{await pipeline(createReadStream(source),res);}
        finally{if(jobs.has(job.id))expire(job);}
        return;
      }
      return send({id:job.id,status:job.status,stage:job.stage,error:job.error,size:job.size,readerSize:job.readerSize,...job.info});
    }
    if(path.endsWith('/upload')){
      const size=Number(req.headers['content-length']);
      check(Number.isSafeInteger(size)&&size>52&&size<=packLimit+52,'请选择有效的会话包，最大 128 GiB。');
      const job=await create(ctx);
      clearTimeout(job.timer);
      let received=0;
      try{
        await pipeline(req,new Transform({transform(part,_enc,cb){
          received+=part.length;
          if(received>size)cb(new Error('包长错误'));else cb(null,part);
        }}),createWriteStream(join(job.dir,'project.jgsession'),{flags:'wx',mode:0o600}));
        check(received===size);expire(job);
        return send({id:job.id});
      }catch(e){await dispose(job);throw e;}
    }
    const input=command.parse(await read());
    const roots={data:ctx.data,voice:ctx.voice};
    if(input.action==='export'){
      check(ctx.allowed(input.sessionId)&&!ctx.active(input.sessionId),'请等待本轮对话完成后再导出。');
      const job=await create(ctx);
      try{start(job,{...input,...roots,work:job.dir},ctx);}catch(e){await dispose(job);throw e;}
      return send({id:job.id});
    }
    const job=get(ctx,input.id);
    if(input.action==='cancel'){
      check(!job.committing,'已进入发布阶段，不能中途取消');
      await dispose(job);
      return send({id:job.id});
    }
    if(input.action==='inspect'){
      check(job.status==='uploaded');
      start(job,{action:'inspect',...roots,work:job.dir,password:input.password},ctx);
    }else{
      check(job.status==='preview'&&job.info,'请先预览导入包');
      check(ctx.allowed(job.info.sessionId)&&!ctx.active(job.info.sessionId),'会话忙碌或已被删除，无法导入。');
      const view=job.info.sync;
      if(view?.state==='same'&&!view.canPair){
        job.status='done';job.stage='已是同一版本，未重复写入';
        void rm(job.dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
        return send({id:job.id});
      }
      if(view?.localVersion){
        check(input.expected===view.localVersion,'请重新核对本机进度');
        check(view.state!=='conflict'||input.replace===true,'本机和对方进度有冲突，请确认是否切换');
      }
      start(job,{action:'commit',...roots,work:job.dir,info:job.info,expected:input.expected,replace:input.replace},ctx);
    }
    return send({id:job.id});
  }catch(e){
    if(!req.complete)req.resume();
    if(!res.headersSent)return send({error:e instanceof Error&&/^[\u4e00-\u9fff]/.test(e.message)?e.message:'请核对会话包及参数。'},400);
  }
}

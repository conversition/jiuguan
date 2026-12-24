/** EXPERIMENTAL, NOT WIRED: do not expose this engine until the server supplies
 * an independently durable cost/usage authority (including restore/reconcile),
 * session deletion and rollback integration, snapshot inventory/restore checks,
 * real provider arbitration and process-wide lifecycle coverage. Its token
 * estimate is not a billing limit and its batch results are review-only. */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { estimateTokens } from '../../../packages/prompt/public/assembly.ts';
import type { LearningBatch, WorldbookBatchPlan } from './worldbook-batch-plan.ts';
type FragmentIndex = Omit<LearningBatch['fragments'][number], 'text'> & { textHash:string };
type StoredBatch = Omit<LearningBatch,'fragments'> & { fragments:FragmentIndex[] };
type StoredPlan = Omit<WorldbookBatchPlan,'batches'> & { batches:StoredBatch[] };
export interface LearningBinding {sessionId:string; partition:'nsf'|'nsfw'; historyEpoch:number; settingsRevision:number; providerBinding:string}

const Candidate=z.object({name:z.string().trim().min(1).max(128),summary:z.string().trim().min(1).max(4000),
  evidenceRefs:z.array(z.string().min(1).max(240)).min(1).max(32)}).strict();
const Output=z.object({candidates:z.array(Candidate).max(100)}).strict();
export const WORLDBOOK_LEARNING_PROMPT='从给定世界书片段提取其中明确出现的人物，严格只输出 JSON：{"candidates":[{"name":"人物名","summary":"基于片段的简短描述","evidenceRefs":["片段的ref"]}]}。没有人物则返回空数组。每个人物必须引用给定ref，不要推断身份、合并同名人物、编造来源或调用工具。';
export interface BatchExtractHost {
  /** Recheck all source revisions, session/partition, settings and provider binding. */
  current(input:{binding:LearningBinding;books:WorldbookBatchPlan['books']}):boolean;
  /** Resolve exact current source text without persisting the worldbook in this store. */
  readFragment(input:{binding:LearningBinding;fragment:FragmentIndex}):string;
  /** Host MUST enforce independent cost accounting and invoke beforeDispatch
   * immediately at the physical provider boundary, not when scheduling. */
  extract(input:{jobId:string;batch:LearningBatch;maxOutputTokens:number;beforeDispatch:()=>void;signal:AbortSignal}):Promise<{text:string;inputTokens:number|null;outputTokens:number|null;finishReason:string|null}>;
}
type Status='paused'|'running'|'completed'|'source-stale'|'reconciliation';
const safe=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const APP_ID=0x4a475742, SCHEMA_VERSION=1;
const DDL=`CREATE TABLE wb_learning_job(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,status TEXT NOT NULL,plan_json TEXT NOT NULL,
 plan_digest TEXT NOT NULL,binding_json TEXT NOT NULL,cursor INTEGER NOT NULL,max_calls INTEGER NOT NULL,max_tokens INTEGER NOT NULL,output_limit INTEGER NOT NULL,daily_limit INTEGER NOT NULL,
 spent_tokens INTEGER NOT NULL,dispatched INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE wb_learning_result(job_id TEXT NOT NULL,batch_index INTEGER NOT NULL,candidates TEXT NOT NULL,input_tokens INTEGER NOT NULL,output_tokens INTEGER NOT NULL,PRIMARY KEY(job_id,batch_index));
 CREATE TABLE wb_learning_artifact(job_id TEXT NOT NULL,batch_index INTEGER NOT NULL,raw TEXT NOT NULL,input_tokens INTEGER,output_tokens INTEGER,finish_reason TEXT,PRIMARY KEY(job_id,batch_index));
 CREATE TABLE wb_learning_usage(job_id TEXT NOT NULL,batch_index INTEGER NOT NULL,day TEXT NOT NULL,tokens INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(job_id,batch_index));`;
function schema(db:DatabaseSync){return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();}
/** Dedicated store; one server owns it under the existing data-directory process
 * lock. Each invocation performs at most one physical call. Unknown dispatched
 * outcomes are retained for reconciliation and never automatically replayed. */
export class WorldbookBatchEngine {
  #db:DatabaseSync; #host:BatchExtractHost; #controllers=new Map<string,AbortController>();
  #pending=new Map<string,{sessionId:string;done:Promise<void>;finish:()=>void}>(); #quiescing=new Set<string>(); #closed=false;
  constructor(path:string,host:BatchExtractHost){
    this.#host=host;this.#db=new DatabaseSync(path);
    try{
      const version=Number(this.#db.prepare('PRAGMA user_version').get()?.user_version),application=Number(this.#db.prepare('PRAGMA application_id').get()?.application_id);
      if(version===0&&application===0&&!schema(this.#db).length){this.#db.exec(`BEGIN IMMEDIATE;${DDL}PRAGMA application_id=${APP_ID};PRAGMA user_version=${SCHEMA_VERSION};COMMIT;`);}
      else if(version!==SCHEMA_VERSION||application!==APP_ID)throw Error('worldbook-learning-storage-invalid');
      const reference=new DatabaseSync(':memory:');try{reference.exec(DDL);if(JSON.stringify(schema(this.#db))!==JSON.stringify(schema(reference)))throw Error('worldbook-learning-storage-invalid');}finally{reference.close();}
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000;
        UPDATE wb_learning_job SET status=CASE WHEN dispatched=1 THEN 'reconciliation' ELSE 'paused' END,updated_at=unixepoch()*1000 WHERE status='running';`);
    }catch(error){this.#db.close();throw error;}
  }
  start(input:{binding:LearningBinding;plan:WorldbookBatchPlan;maxCalls:number;maxTokens:number;outputLimit:number;dailyLimit:number}) {
    const binding=input.binding, sessionId=binding?.sessionId;
    if(!sessionId||this.#closed||this.#quiescing.has(sessionId)||!safe.test(sessionId)||!['nsf','nsfw'].includes(binding.partition)||!Number.isSafeInteger(binding.historyEpoch)||binding.historyEpoch<0||!Number.isSafeInteger(binding.settingsRevision)||binding.settingsRevision<0||typeof binding.providerBinding!=='string'||!binding.providerBinding||binding.providerBinding.length>240||!input.plan||input.plan.version!==1||!input.plan.coverage?.complete||!/^sha256:[0-9a-f]{64}$/u.test(input.plan.digest)
      ||!Array.isArray(input.plan.batches)||!input.plan.batches.length||input.plan.batches.length>16384
      ||![input.maxCalls,input.maxTokens,input.outputLimit,input.dailyLimit].every(Number.isSafeInteger)||input.maxCalls<1||input.maxCalls>1000
      ||input.maxTokens<1||input.maxTokens>100000000||input.dailyLimit<1||input.dailyLimit>100000000||input.outputLimit<1||input.outputLimit>16000)throw Error('worldbook-learning-input-invalid');
    const {digest,...base}=input.plan;
    if(`sha256:${createHash('sha256').update(JSON.stringify(base)).digest('hex')}`!==digest)throw Error('worldbook-learning-plan-invalid');
    if(!this.#host.current({binding,books:input.plan.books}))throw Error('worldbook-learning-source-stale');
    const indexed:StoredPlan={...input.plan,batches:input.plan.batches.map(batch=>({...batch,fragments:batch.fragments.map(({text,...fragment})=>({...fragment,textHash:createHash('sha256').update(text).digest('hex')}))}))};
    const id='wbl_'+randomUUID().replaceAll('-',''),now=Date.now(),raw=JSON.stringify(indexed);
    const indexDigest='sha256:'+createHash('sha256').update(raw).digest('hex');
    this.#db.prepare('INSERT INTO wb_learning_job VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,sessionId,'paused',raw,indexDigest,JSON.stringify(binding),0,input.maxCalls,input.maxTokens,input.outputLimit,input.dailyLimit,0,0,now,now);
    return this.get(sessionId,id);
  }
  get(sessionId:string,id:string){if(!safe.test(sessionId)||!safe.test(id))return null;
    const row=this.#db.prepare('SELECT id,session_id,status,plan_json,plan_digest,cursor,max_calls,max_tokens,spent_tokens,updated_at FROM wb_learning_job WHERE session_id=? AND id=?').get(sessionId,id) as any;
    if(!row)return null;if('sha256:'+createHash('sha256').update(row.plan_json).digest('hex')!==row.plan_digest)throw Error('worldbook-learning-plan-invalid');const plan=JSON.parse(row.plan_json) as StoredPlan;
    return {id:row.id,sessionId:row.session_id,status:row.status as Status,completedBatches:row.cursor,totalBatches:plan.batches.length,totalEntries:plan.totalEntries,maxCalls:row.max_calls,maxTokens:row.max_tokens,spentTokens:row.spent_tokens,updatedAt:row.updated_at};
  }
  results(sessionId:string,id:string){if(!this.get(sessionId,id))return null;return this.#db.prepare('SELECT batch_index,candidates,input_tokens,output_tokens FROM wb_learning_result WHERE job_id=? ORDER BY batch_index').all(id).map((row:any)=>({batchIndex:row.batch_index,candidates:JSON.parse(row.candidates),inputTokens:row.input_tokens,outputTokens:row.output_tokens}));}
  artifacts(sessionId:string,id:string){if(!this.get(sessionId,id))return null;return this.#db.prepare('SELECT batch_index,raw,input_tokens,output_tokens,finish_reason FROM wb_learning_artifact WHERE job_id=? ORDER BY batch_index').all(id);}
  async next(sessionId:string,id:string){
    const row=this.#db.prepare('SELECT * FROM wb_learning_job WHERE session_id=? AND id=?').get(sessionId,id) as any;
    if(this.#closed||this.#quiescing.has(sessionId)||!row||row.status!=='paused')throw Error('worldbook-learning-not-ready');
    if('sha256:'+createHash('sha256').update(row.plan_json).digest('hex')!==row.plan_digest)throw Error('worldbook-learning-plan-invalid');
    const plan=JSON.parse(row.plan_json) as StoredPlan,binding=JSON.parse(row.binding_json) as LearningBinding,stored=plan.batches[row.cursor];
    const reservedInput=(stored?.estimatedTokens??0)+estimateTokens(WORLDBOOK_LEARNING_PROMPT)+512;
    const current=()=>binding.sessionId===sessionId&&this.#host.current({binding,books:plan.books});
    const stale=()=>{this.#db.prepare("UPDATE wb_learning_job SET status='source-stale',updated_at=? WHERE id=? AND status='paused'").run(Date.now(),id);throw Error('worldbook-learning-source-stale');};
    if(!stored||!current())return stale();
    let batch:LearningBatch;
    try{batch={...stored,fragments:stored.fragments.map(fragment=>{const text=this.#host.readFragment({binding,fragment});if(typeof text!=='string'||createHash('sha256').update(text).digest('hex')!==fragment.textHash||text.length!==fragment.end-fragment.start)throw Error('worldbook-learning-source-stale');const {textHash:_,...rest}=fragment;return {...rest,text};})};}catch{return stale();}
    if(!batch||row.cursor>=row.max_calls||row.spent_tokens+reservedInput+row.output_limit>row.max_tokens)throw Error('worldbook-learning-budget-exhausted');
    if(!current()){this.#db.prepare("UPDATE wb_learning_job SET status='source-stale',updated_at=? WHERE id=? AND status='paused'").run(Date.now(),id);throw Error('worldbook-learning-source-stale');}
    const changed=this.#db.prepare("UPDATE wb_learning_job SET status='running',dispatched=0,updated_at=? WHERE id=? AND session_id=? AND status='paused' AND cursor=?").run(Date.now(),id,sessionId,row.cursor);
    if(!changed.changes)throw Error('worldbook-learning-not-ready');
    const controller=new AbortController();this.#controllers.set(id,controller);let dispatched=false;
    let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});this.#pending.set(id,{sessionId,done,finish});
    try{
      const result=await this.#host.extract({jobId:id,batch,maxOutputTokens:row.output_limit,signal:controller.signal,beforeDispatch:()=>{
        if(dispatched||controller.signal.aborted||!current())throw Error('worldbook-learning-source-stale');
        const day=new Date().toISOString().slice(0,10),reservation=reservedInput+row.output_limit;
        this.#db.exec('BEGIN IMMEDIATE');try{
          const spent=Number((this.#db.prepare('SELECT coalesce(sum(tokens),0) AS n FROM wb_learning_usage WHERE day=?').get(day) as any).n);
          if(spent+reservation>row.daily_limit)throw Error('worldbook-learning-daily-budget-exhausted');
          const changed=this.#db.prepare("UPDATE wb_learning_job SET dispatched=1 WHERE id=? AND status='running' AND dispatched=0 AND cursor=?").run(id,row.cursor);
          if(!changed.changes)throw Error('worldbook-learning-not-ready');
          this.#db.prepare('INSERT INTO wb_learning_usage VALUES(?,?,?,?,?)').run(id,row.cursor,day,reservation,'reserved');this.#db.exec('COMMIT');dispatched=true;
        }catch(error){this.#db.exec('ROLLBACK');throw error;}
      }});
      if(!dispatched)throw Error('worldbook-learning-dispatch-fence-missing');
      if(typeof result.text!=='string'||Buffer.byteLength(result.text,'utf8')>2000000)throw Error('worldbook-learning-response-invalid');
      this.#db.prepare('INSERT INTO wb_learning_artifact VALUES(?,?,?,?,?,?)').run(id,row.cursor,result.text,
        Number.isSafeInteger(result.inputTokens)&&result.inputTokens!>=0?result.inputTokens:null,
        Number.isSafeInteger(result.outputTokens)&&result.outputTokens!>=0?result.outputTokens:null,result.finishReason);
      if(Number.isSafeInteger(result.inputTokens)&&result.inputTokens!>=0&&Number.isSafeInteger(result.outputTokens)&&result.outputTokens!>=0)
        this.#db.prepare("UPDATE wb_learning_usage SET tokens=?,state='settled' WHERE job_id=? AND batch_index=? AND state='reserved'").run(result.inputTokens!+result.outputTokens!,id,row.cursor);
      if(controller.signal.aborted||!current())throw Error('worldbook-learning-source-stale');
      if(!Number.isSafeInteger(result.inputTokens)||!Number.isSafeInteger(result.outputTokens)||result.inputTokens!<0||result.outputTokens!<0||result.finishReason!=='stop'||Buffer.byteLength(result.text,'utf8')>2000000)throw Error('worldbook-learning-response-invalid');
      const value=Output.parse(JSON.parse(result.text)),refs=new Set(batch.fragments.map(f=>f.ref));
      if(value.candidates.some(c=>c.evidenceRefs.some(ref=>!refs.has(ref))))throw Error('worldbook-learning-evidence-invalid');
      const cost=result.inputTokens!+result.outputTokens!,status=row.cursor+1===plan.batches.length?'completed':'paused';
      this.#db.exec('BEGIN IMMEDIATE');try{
        const current=this.#db.prepare("SELECT status,cursor,dispatched FROM wb_learning_job WHERE id=?").get(id) as any;
        if(!current||current.status!=='running'||current.cursor!==row.cursor||current.dispatched!==1||!this.#host.current({binding,books:plan.books}))throw Error('worldbook-learning-source-stale');
        this.#db.prepare('INSERT INTO wb_learning_result VALUES(?,?,?,?,?)').run(id,row.cursor,JSON.stringify(value.candidates),result.inputTokens!,result.outputTokens!);
        this.#db.prepare('UPDATE wb_learning_job SET status=?,cursor=cursor+1,spent_tokens=spent_tokens+?,dispatched=0,updated_at=? WHERE id=?').run(status,cost,Date.now(),id);this.#db.exec('COMMIT');
      }catch(e){this.#db.exec('ROLLBACK');throw e;}
      return this.get(sessionId,id);
    }catch(error){this.#db.prepare("UPDATE wb_learning_job SET status=?,updated_at=? WHERE id=? AND status='running'").run(dispatched?'reconciliation':'paused',Date.now(),id);throw error;
    }finally{this.#controllers.delete(id);this.#pending.delete(id);finish();}
  }
  async quiesceSession(sessionId:string){
    if(!safe.test(sessionId))throw Error('worldbook-learning-input-invalid');
    this.#quiescing.add(sessionId);
    const jobs=[...this.#pending.entries()].filter(([,p])=>p.sessionId===sessionId);
    for(const [id] of jobs)this.#controllers.get(id)?.abort();
    await Promise.allSettled(jobs.map(([,p])=>p.done));
  }
  activateSession(sessionId:string){if(this.#closed||!safe.test(sessionId))throw Error('worldbook-learning-input-invalid');this.#quiescing.delete(sessionId);}
  deleteSession(sessionId:string){
    if(!safe.test(sessionId))throw Error('worldbook-learning-input-invalid');
    const jobs=this.#db.prepare('SELECT id FROM wb_learning_job WHERE session_id=?').all(sessionId) as Array<{id:string}>;
    if(jobs.some(job=>this.#controllers.has(job.id)))throw Error('worldbook-learning-busy');
    this.#db.exec('BEGIN IMMEDIATE');try{
      this.#db.prepare('DELETE FROM wb_learning_artifact WHERE job_id IN (SELECT id FROM wb_learning_job WHERE session_id=?)').run(sessionId);
      this.#db.prepare('DELETE FROM wb_learning_result WHERE job_id IN (SELECT id FROM wb_learning_job WHERE session_id=?)').run(sessionId);
      for(const job of jobs)this.#db.prepare("UPDATE wb_learning_usage SET job_id='tomb_'||lower(hex(randomblob(16))) WHERE job_id=?").run(job.id);
      this.#db.prepare('DELETE FROM wb_learning_job WHERE session_id=?').run(sessionId);this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  async close(){this.#closed=true;for(const controller of this.#controllers.values())controller.abort();await Promise.allSettled([...this.#pending.values()].map(p=>p.done));this.#db.close();}
}

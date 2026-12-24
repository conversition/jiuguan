import { randomUUID } from 'node:crypto';
import { ProviderRegistryError } from '../../../packages/proxy/public/provider-runtime.ts';
import { CharacterLearningStore, type CharacterLearningErrorCode, type DurableLearningRequest, type LearningClaim, type LearningEnqueue, type LearningJob, type LearningPhase } from './store.ts';

function safeFailure(error: unknown, dispatched: boolean): CharacterLearningErrorCode {
  const diagnostic = error instanceof ProviderRegistryError ? error.diagnosticCode : undefined;
  if (diagnostic === 'provider-timeout') return 'provider-timeout';
  if (diagnostic === 'provider-rate-limited') return 'provider-rate-limited';
  if (diagnostic === 'provider-upstream-unavailable') return 'provider-unavailable';
  if (diagnostic === 'provider-authentication-failed' || diagnostic === 'provider-request-invalid') return 'provider-rejected';
  const message = error instanceof Error ? error.message : '';
  if (['character-learning-source-forbidden','character-learning-worldbook-missing','character-learning-session-missing','character-learning-source-invalid',
    'character-learning-source-limit','character-learning-snapshot-invalid','character-learning-request-missing','character-learning-no-matching-worldbook-evidence'].includes(message)) return 'source-unavailable';
  if (['character-learning-source-stale','character-learning-snapshot-stale'].includes(message)) return 'source-stale';
  if (['character-learning-budget-exhausted','character-learning-budget-overrun','character-learning-usage-unknown'].includes(message)) return 'budget-exhausted';
  if (['character-learning-not-authorized','character-learning-binding-stale','character-learning-model-binding-stale','agent-provider-endpoint-stale'].includes(message)) return 'configuration-stale';
  return dispatched ? 'provider-outcome-unknown' : 'generation-failed';
}

/** Host-owned request preparation. No endpoint, credential or prompt comes from an HTTP job DTO. */
export interface CharacterLearningPreparedCall {
  requestDigest: string;
  inputTokens: number;
  outputTokens: number;
  dailyLimit: number;
}
export interface CharacterLearningModelPort {
  prepare(job: LearningJob, claim: LearningClaim): Promise<CharacterLearningPreparedCall>;
  prepareRepair?(job: LearningJob, claim: LearningClaim, original: string): Promise<CharacterLearningPreparedCall>;
  release?(jobId: string): void;
  /** Adapter must invoke the synchronous fence exactly once immediately before dispatch. */
  complete(input: { job: LearningJob; attemptId: string; signal: AbortSignal; beforeDispatch: () => void }): Promise<{
    text: string; usage: { inputTokens: number; outputTokens: number } | null; finishReason?: string;
  }>;
}
function parseRepairOriginal(text:string):unknown {
  const fenced=text.match(/^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/iu);
  return JSON.parse(fenced ? fenced[1]! : text);
}
/** Keep every substantive scalar at the same path; only null/empty containers
 * and the documented profile field labels can be normalized. */
function preservesCandidateScalars(original:string,repaired:string):boolean {
  try {
    const labels:Record<string,string>={'身份':'identity','身份与本质':'identity','外貌':'appearance','外貌特征':'appearance','性格':'personality','背景':'background','能力':'skills','超凡能力':'skills','目标':'goals','说话风格':'speechStyle'};
    const collect=(value:unknown,path:string,out:Map<string,string>)=>{
      if(Array.isArray(value)){value.forEach((x,i)=>collect(x,`${path}/${i}`,out));return;}
      if(value&&typeof value==='object'){for(const [key,x] of Object.entries(value))collect(x,`${path}/${key}`,out);return;}
      if(value!==null && value!==undefined && value!=='')out.set(path,JSON.stringify(/^\/profile\/\d+\/field$/u.test(path)&&typeof value==='string'?labels[value]??value:value));
    };
    const a=new Map<string,string>(),b=new Map<string,string>();collect(parseRepairOriginal(original),'',a);collect(JSON.parse(repaired),'',b);
    return a.size>0 && a.size===b.size && [...a].every(([path,value])=>b.get(path)===value);
  } catch{return false;}
}
export interface CharacterLearningValidator {
  /** Validates persisted response; it must not perform a model request or publish. */
  validate(input: { job: LearningJob; claim: LearningClaim; artifactId: string; text: string }): Promise<'needs-review' | 'ready-to-publish'>;
}

/** One explicitly woken worker. Host owns scheduling, authorization, and physical provider lifetime. */
export class CharacterLearningService {
  readonly #owner = `clw_${randomUUID().replaceAll('-', '')}`;
  readonly #active = new Map<string, Promise<void>>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #sessions = new Set<string>();
  readonly #recoveryTimer: ReturnType<typeof setInterval>;
  #closed = false;
  constructor(readonly store: CharacterLearningStore, readonly model: CharacterLearningModelPort,
    readonly validator: CharacterLearningValidator, readonly allowed: (sessionId: string) => boolean,
    private readonly requireSettingsFence = false) {
    this.#recoveryTimer = setInterval(() => { try { this.wake(); } catch { /* next sweep retries */ } }, 15000);
    this.#recoveryTimer.unref?.();
  }
  submit(input: LearningEnqueue): LearningJob {
    if (this.#closed || !this.allowed(input.sessionId)) throw new Error('character-learning-not-authorized');
    const job = this.store.enqueue(input); this.#sessions.add(input.sessionId); return job;
  }
  /** Production callers must use this path so an accepted request survives restart. */
  submitWithRequest(input: Omit<LearningEnqueue, 'requestDigest'>, request: DurableLearningRequest): LearningJob {
    if (this.#closed || !this.allowed(input.sessionId)) throw new Error('character-learning-not-authorized');
    const job = this.store.enqueueWithRequest(input, request); this.#sessions.add(input.sessionId); return job;
  }
  /** Host calls this only after the owning session has been securely resumed. */
  activateSession(sessionId: string): boolean {
    if (this.#closed || !this.allowed(sessionId)) return false;
    this.#sessions.add(sessionId);
    return this.wake();
  }
  wake(): boolean {
    if (this.#closed) return false;
    this.store.recoverExpired();
    let claim: LearningClaim | null = null;
    for (const sessionId of this.#sessions) {
      if (!this.allowed(sessionId)) continue;
      claim = this.store.claimNext(this.#owner,Date.now(),30000,sessionId);
      if (claim) break;
    }
    if (!claim) return false;
    const controller = new AbortController();
    this.#controllers.set(claim.jobId, controller);
    const promise = this.#run(claim, controller.signal).finally(() => {
      this.#active.delete(claim.jobId); this.#controllers.delete(claim.jobId);
      // Drain queued work after the current attempt settles, never while closing.
      if (!this.#closed) this.wake();
    });
    this.#active.set(claim.jobId, promise);
    return true;
  }
  async wait(jobId: string): Promise<void> { await this.#active.get(jobId); }
  async quiesceSession(sessionId: string): Promise<void> {
    this.#sessions.delete(sessionId);
    const pending: Promise<void>[] = [];
    for (const [jobId,promise] of this.#active) {
      if (this.store.get(jobId,sessionId)) { this.#controllers.get(jobId)?.abort(); pending.push(promise); }
    }
    await Promise.allSettled(pending);
  }
  async #run(claim: LearningClaim, signal: AbortSignal): Promise<void> {
    let attempt: string | undefined, dispatched = false, completed = false;
    let phase: LearningPhase = 'snapshot';
    const timer = setInterval(() => { try { this.store.heartbeat(claim); } catch { this.#controllers.get(claim.jobId)?.abort(); } }, 10000);
    timer.unref?.();
    try {
      const job = this.store.get(claim.jobId,claim.sessionId);
      if (!job || !this.allowed(claim.sessionId)) throw new Error('character-learning-not-authorized');
      const prepared = await this.model.prepare(job, claim);
      phase = 'generate';
      if (signal.aborted || !this.allowed(claim.sessionId)) throw new Error('character-learning-not-authorized');
      attempt = this.store.reserve(claim, { stage: 'generate', ...prepared });
      const result = await this.model.complete({ job, attemptId: attempt, signal, beforeDispatch: () => {
        if (signal.aborted || !this.allowed(claim.sessionId)) throw new Error('character-learning-not-authorized');
        this.store.dispatch(claim,attempt!,Date.now(),this.requireSettingsFence); dispatched = true;
      } });
      if (!dispatched) throw new Error('character-learning-dispatch-fence-missing');
      const artifactId = this.store.saveResponse(attempt,result.text); completed = true;
      this.store.settle(attempt,result.usage);
      phase = 'validate';
      const status = result.finishReason !== 'stop' ? 'needs-review'
        : await this.validator.validate({ job, claim, artifactId, text: result.text });
      const validation=this.store.readValidation(claim.sessionId,claim.jobId,artifactId);
      if(result.finishReason==='stop' && validation?.status==='invalid' && ['schema-invalid','json-invalid'].includes(validation.reason??'')
        && this.model.prepareRepair && (()=>{try{parseRepairOriginal(result.text);return true;}catch{return false;}})()) {
        let repairAttempt:string|undefined, repairDispatched=false, repairCompleted=false;
        try {
          const repair=await this.model.prepareRepair(job,claim,result.text);
          if(signal.aborted || !this.allowed(claim.sessionId)) throw new Error('character-learning-not-authorized');
          repairAttempt=this.store.reserve(claim,{stage:'validate',...repair,enforceJobCallLimit:true});
          const fixed=await this.model.complete({job,attemptId:repairAttempt,signal,beforeDispatch:()=>{
            if(signal.aborted||!this.allowed(claim.sessionId))throw new Error('character-learning-not-authorized');
            this.store.dispatch(claim,repairAttempt!,Date.now(),this.requireSettingsFence);repairDispatched=true;
          }});
          if(!repairDispatched)throw new Error('character-learning-dispatch-fence-missing');
          const fixedId=this.store.saveResponse(repairAttempt,fixed.text);repairCompleted=true;
          this.store.settle(repairAttempt,fixed.usage);
          if(fixed.finishReason==='stop' && preservesCandidateScalars(result.text,fixed.text))
            await this.validator.validate({job,claim,artifactId:fixedId,text:fixed.text});
          else this.store.recordValidation(claim,fixedId,{status:'invalid',reason:'source-invalid'});
        } catch(error) {
          if(repairAttempt && !repairDispatched)this.store.releaseUndispatched(claim,repairAttempt);
          if(repairAttempt && repairDispatched && !repairCompleted){
            this.store.settle(repairAttempt,null);
            this.store.recordFailure(claim,safeFailure(error,true),'validate',true);
            return;
          }
          // The original candidate and its validation remain available for review.
        }
      }
      if (signal.aborted || !this.allowed(claim.sessionId)) throw new Error('character-learning-not-authorized');
      this.store.advance(claim,'validate',status);
    } catch (error) {
      try {
        if (attempt && !dispatched) this.store.releaseUndispatched(claim,attempt);
        else if (attempt && !completed) this.store.settle(attempt,null);
        // Unknown dispatch outcomes are never automatically replayed.
        this.store.recordFailure(claim,safeFailure(error,dispatched && !completed),phase,dispatched && !completed);
      } catch { /* Stale worker is fenced; recovery owns the remaining transition. */ }
    } finally { clearInterval(timer); this.model.release?.(claim.jobId); }
  }
  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#recoveryTimer);
    for (const controller of this.#controllers.values()) controller.abort();
    await Promise.allSettled([...this.#active.values()]);
  }
}

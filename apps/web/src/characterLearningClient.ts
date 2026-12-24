import { isCharacterLearningSettings, isPublicCharacterLearningJob, type CharacterLearningSettings,
  type PublicCharacterLearningJob, type SubmitCharacterLearningJob } from '@jiuguan/mobile-contracts/character-learning';

type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
type Submission = Omit<SubmitCharacterLearningJob, 'requestKey'>;
export type CharacterLearningCapabilities = { generation: boolean; publication: boolean; reason?: string };
export type CharacterCandidateResult = { candidate: Record<string, unknown>; validation: { status: 'valid' | 'invalid'; reason?: string } | null; coverage: { eligible: number; selected: number; omittedLong: number; omittedBudget: number; unmatched?:number; rawEntries?:number; parsedEntries?:number; droppedEntries?:number; unselectedLayerEntries?:number } | null; adoption: {assetId:string;publishId:string}|null };
export type ReviewedAdoption = {proof:Record<string,unknown>;details:{name:string;originalFile:string;copyFile:string;uid:number;rows:number}};
const pending = new Map<string, string>();
const endpoint = (sessionId: string) => `/api/session/${encodeURIComponent(sessionId)}/character-learning`;
const safeReasons: Record<string, string> = {
  'character-learning-runtime-unavailable': '角色预览当前不可用，请检查服务和模型配置。',
  'character-learning-session-mode-unavailable': '无法读取会话模式，请先恢复会话。',
  'character-learning-settings-conflict': '设置已变化或不符合预览要求，请重新读取设置。',
  'character-learning-settings-invalid': '角色工坊设置无效，请检查世界书、模型和预算。',
  'character-learning-request-invalid': '创建要求无效，请检查输入后重试。',
  'character-learning-request-conflict': '任务无法创建，或请求与已有任务冲突。',
  'character-learning-candidate-not-found': '候选不存在或已不可用。',
  'session-deleting': '会话正在删除，暂时无法访问角色工坊。',
  'session-loading': '会话正在加载，请稍后重试。',
  'character-adoption-busy': '当前会话正在生成，请稍后重试。',
  'character-adoption-copy-mismatch': '所选副本与候选及原世界书不一致，请检查选择。',
  'character-adoption-stale': '候选、会话或世界书已变化，请重新准备。',
};

async function json(fetcher: Fetcher, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetcher(path, init);
  if (!response.ok) {
    let reason: unknown;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const row = body as Record<string, unknown>;
        const error = row.error && typeof row.error === 'object' && !Array.isArray(row.error) ? row.error as Record<string, unknown> : null;
        const details = error?.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details as Record<string, unknown> : null;
        reason = details?.reasonCode ?? row.code;
      }
    } catch { /* Never surface response text from an upstream error. */ }
    throw new Error(typeof reason === 'string' && Object.hasOwn(safeReasons, reason) ? safeReasons[reason]
      : response.status === 404 ? '角色工坊服务尚未启用或不可用' : `角色工坊请求失败（${response.status}）`);
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('角色工坊响应不完整');
  return body as Record<string, unknown>;
}

export function createCharacterLearningClient(fetcher: Fetcher, newKey: () => string = () => `web-${crypto.randomUUID()}`) {
  return {
    async settings(sessionId: string): Promise<{ settings: CharacterLearningSettings; capabilities: CharacterLearningCapabilities }> {
      const data = await json(fetcher, `${endpoint(sessionId)}/settings`);
      if (!isCharacterLearningSettings(data.settings)) throw new Error('角色工坊设置响应不完整');
      const c = data.capabilities;
      if (!c || typeof c !== 'object' || Array.isArray(c) || typeof (c as CharacterLearningCapabilities).generation !== 'boolean'
        || typeof (c as CharacterLearningCapabilities).publication !== 'boolean') throw new Error('角色工坊能力状态不完整');
      return { settings: data.settings, capabilities: c as CharacterLearningCapabilities };
    },
    async saveSettings(sessionId: string, expectedRevision: number, patch: Partial<CharacterLearningSettings>): Promise<CharacterLearningSettings> {
      const data = await json(fetcher, `${endpoint(sessionId)}/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision, patch }) });
      if (!isCharacterLearningSettings(data.settings)) throw new Error('角色工坊设置响应不完整');
      return data.settings;
    },
    async jobs(sessionId: string): Promise<PublicCharacterLearningJob[]> {
      const data = await json(fetcher, `${endpoint(sessionId)}/jobs`);
      if (!Array.isArray(data.jobs) || !data.jobs.every(isPublicCharacterLearningJob) || data.jobs.some(job => job.sessionId !== sessionId)) throw new Error('角色工坊任务响应不完整');
      return data.jobs;
    },
    async submit(sessionId: string, input: Submission): Promise<PublicCharacterLearningJob> {
      const signature = JSON.stringify([sessionId, input]);
      let requestKey = pending.get(signature);
      if (!requestKey) { requestKey = newKey(); pending.set(signature, requestKey); }
      const data = await json(fetcher, `${endpoint(sessionId)}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, requestKey }) });
      if (!isPublicCharacterLearningJob(data.job) || data.job.sessionId !== sessionId) throw new Error('角色工坊任务响应不完整');
      if (pending.get(signature) === requestKey) pending.delete(signature);
      return data.job;
    },
    async candidate(sessionId: string, jobId: string, candidateId: string): Promise<CharacterCandidateResult> {
      const data = await json(fetcher, `${endpoint(sessionId)}/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}`);
      if (!data.candidate || typeof data.candidate !== 'object' || Array.isArray(data.candidate)) throw new Error('角色候选响应不完整');
      const v = data.validation;
      const validation = v && typeof v === 'object' && !Array.isArray(v) && ['valid','invalid'].includes(String((v as {status?: unknown}).status))
        ? v as CharacterCandidateResult['validation'] : null;
      const c = data.coverage;
      const coverage = c && typeof c === 'object' && !Array.isArray(c)
        && ['eligible','selected','omittedLong','omittedBudget'].every(k => Number.isSafeInteger((c as Record<string, unknown>)[k]) && Number((c as Record<string, unknown>)[k]) >= 0)
        ? c as CharacterCandidateResult['coverage'] : null;
      const a=data.adoption;const adoption=a&&typeof a==='object'&&!Array.isArray(a)&&typeof (a as {assetId?:unknown}).assetId==='string'&&typeof (a as {publishId?:unknown}).publishId==='string'?a as {assetId:string;publishId:string}:null;
      return { candidate: data.candidate as Record<string, unknown>, validation, coverage, adoption };
    },
    async adoptReviewed(sessionId:string,jobId:string,candidateId:string,copyAssetId:string,proof?:Record<string,unknown>):Promise<Record<string,unknown>> {
      return json(fetcher,`${endpoint(sessionId)}/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/adopt-reviewed`,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:proof?'commit':'prepare',copyAssetId,...(proof?{proof}:{})})});
    },
    async command(sessionId: string, job: PublicCharacterLearningJob, command: 'pause' | 'resume' | 'cancel'): Promise<PublicCharacterLearningJob> {
      if (job.sessionId !== sessionId) throw new Error('任务不属于当前会话');
      const signature = JSON.stringify([sessionId, job.jobId, job.revision, command]);
      let requestKey = pending.get(signature);
      if (!requestKey) { requestKey = newKey(); pending.set(signature, requestKey); }
      const data = await json(fetcher, `${endpoint(sessionId)}/jobs/${encodeURIComponent(job.jobId)}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestKey, expectedJobRevision: job.revision, command }),
      });
      if (!isPublicCharacterLearningJob(data.job) || data.job.sessionId !== sessionId || data.job.jobId !== job.jobId) throw new Error('角色工坊任务响应不完整');
      if (pending.get(signature) === requestKey) pending.delete(signature);
      return data.job;
    },
  };
}

/** Never replace a newer job with a delayed poll response. */
export function mergeCharacterLearningJobs(previous: PublicCharacterLearningJob[], incoming: PublicCharacterLearningJob[]): PublicCharacterLearningJob[] {
  const old = new Map(previous.map(job => [job.jobId, job]));
  return incoming.map(job => { const current = old.get(job.jobId); return current && current.revision > job.revision ? current : job; });
}

import type { DatabaseSync } from 'node:sqlite';
import type { TurnJobExecutionRecord } from './turn-job-manager.ts';

export interface PolicyRecoverySource {
  readonly id: 'submitted-input' | 'history' | 'worldbooks' | 'longterm' | 'card' | 'preset' | 'skills';
  readonly kind: 'input' | 'history' | 'worldbook' | 'memory' | 'card' | 'preset' | 'skill';
  readonly label: string;
  readonly scope: 'failed-request' | 'current-session';
  readonly status: 'available' | 'metadata-only' | 'unavailable';
  readonly itemCount: number;
  readonly byteCount?: number;
  readonly firstRound?: number;
  readonly lastRound?: number;
  readonly reviewTarget: 'composer' | 'chat' | 'memory' | 'editor' | 'skills';
}

export interface PolicyRecoveryReview {
  readonly version: 1;
  readonly sessionId: string;
  readonly runId: string;
  readonly failedRound: number;
  readonly errorCode: 'provider_content_policy_rejected';
  readonly sourceScope: 'current-session-snapshot';
  readonly attribution: 'not-provided';
  readonly readOnly: true;
  readonly modelCalls: 0;
  readonly sources: readonly PolicyRecoverySource[];
  readonly limitations: readonly string[];
}

export class PolicyRecoveryReviewError extends Error {
  readonly code: 'not-found' | 'not-eligible' | 'source-unavailable';
  constructor(code: PolicyRecoveryReviewError['code']) {
    super(`policy-recovery-${code}`);
    this.name = 'PolicyRecoveryReviewError';
    this.code = code;
  }
}

const safeId = (value: unknown): value is string => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u.test(value);
const count = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new PolicyRecoveryReviewError('source-unavailable');
  return value;
};

/**
 * Local, content-free inventory, NOT a reconstruction of the rejected wire payload.
 * The caller must bind db to sessionId and enforce its existing session read access.
 * Do not resume/load a session to serve this view: initialization can perform writes.
 * One SELECT keeps these current-source aggregates in the same SQLite read snapshot.
 * No raw config, source text, asset names, paths, provider errors or credentials leave it.
 */
export function readPolicyRecoveryReview(input: Readonly<{
  sessionId: string;
  execution: Pick<TurnJobExecutionRecord, 'job' | 'requestBody'> | null;
  db: DatabaseSync;
}>): PolicyRecoveryReview {
  const { execution, sessionId, db } = input;
  if (!execution || !safeId(sessionId) || execution.job.sessionId !== sessionId
    || !safeId(execution.job.runId)) throw new PolicyRecoveryReviewError('not-found');
  const { job, requestBody } = execution;
  if (job.status !== 'failed' || job.error?.code !== 'provider_content_policy_rejected')
    throw new PolicyRecoveryReviewError('not-eligible');
  if (!Number.isSafeInteger(job.round) || Number(job.round) < 1)
    throw new PolicyRecoveryReviewError('source-unavailable');
  const failedRound = job.round!;
  let row: Record<string, unknown>;
  try {
    row = db.prepare(`WITH history AS (
      SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS bytes,
        MIN(round) AS first_round, MAX(round) AS last_round FROM chat_log WHERE round < ?
    ), lore AS (
      SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS bytes
        FROM lorebook_entry WHERE active = 1
    ), meta AS (
      SELECT longterm, CASE WHEN json_valid(config) THEN config ELSE '{}' END AS config,
        CASE WHEN json_valid(config) THEN 1 ELSE 0 END AS config_valid
        FROM memory_meta WHERE id = 1
    ) SELECT history.n AS history_count, history.bytes AS history_bytes,
      history.first_round, history.last_round, lore.n AS lore_count, lore.bytes AS lore_bytes,
      COALESCE((SELECT length(CAST(longterm AS BLOB)) FROM meta), 0) AS longterm_bytes,
      COALESCE((SELECT config_valid FROM meta), 0) AS config_valid,
      COALESCE((SELECT CASE WHEN json_type(config, '$.card') = 'text'
        AND length(json_extract(config, '$.card')) > 0 THEN 1 ELSE 0 END FROM meta), 0) AS card_configured,
      COALESCE((SELECT CASE WHEN json_type(config, '$.preset') = 'text'
        AND length(json_extract(config, '$.preset')) > 0 THEN 1 ELSE 0 END FROM meta), 0) AS preset_configured
      FROM history CROSS JOIN lore`).get(failedRound) as Record<string, unknown>;
  } catch {
    // SQLite errors may contain paths or source values; never publish their text.
    throw new PolicyRecoveryReviewError('source-unavailable');
  }
  const inputKnown = job.action === 'turn' && typeof requestBody.input === 'string';
  const historyCount = count(row.history_count);
  const longtermBytes = count(row.longterm_bytes);
  const configKnown = row.config_valid === 1;
  const sources: PolicyRecoverySource[] = [
    { id: 'submitted-input', kind: 'input', label: '失败任务提交的输入', scope: 'failed-request',
      status: inputKnown ? 'available' : 'unavailable', itemCount: inputKnown ? 1 : 0,
      ...(inputKnown ? { byteCount: Buffer.byteLength(requestBody.input as string, 'utf8') } : {}), reviewTarget: 'composer' },
    { id: 'history', kind: 'history', label: '当前保留的失败轮之前的历史', scope: 'current-session',
      status: 'available', itemCount: historyCount, byteCount: count(row.history_bytes),
      ...(historyCount ? { firstRound: count(row.first_round), lastRound: count(row.last_round) } : {}), reviewTarget: 'chat' },
    { id: 'worldbooks', kind: 'worldbook', label: '当前会话启用的世界书条目', scope: 'current-session',
      status: 'available', itemCount: count(row.lore_count), byteCount: count(row.lore_bytes), reviewTarget: 'memory' },
    { id: 'longterm', kind: 'memory', label: '当前长期记忆摘要', scope: 'current-session',
      status: 'available', itemCount: longtermBytes ? 1 : 0, byteCount: longtermBytes, reviewTarget: 'memory' },
    { id: 'card', kind: 'card', label: '当前角色卡配置记录（未读取正文）', scope: 'current-session',
      status: configKnown ? 'metadata-only' : 'unavailable', itemCount: count(row.card_configured), reviewTarget: 'editor' },
    { id: 'preset', kind: 'preset', label: '当前预设配置记录（未读取正文）', scope: 'current-session',
      status: configKnown ? 'metadata-only' : 'unavailable', itemCount: count(row.preset_configured), reviewTarget: 'editor' },
    { id: 'skills', kind: 'skill', label: '本轮技能与动态上下文（无完整出站快照）', scope: 'current-session',
      status: 'unavailable', itemCount: 0, reviewTarget: 'skills' },
  ];
  return {
    version: 1, sessionId, runId: job.runId, failedRound,
    errorCode: 'provider_content_policy_rejected', sourceScope: 'current-session-snapshot',
    attribution: 'not-provided', readOnly: true, modelCalls: 0, sources,
    limitations: [
      'provider-did-not-identify-source', 'actual-failed-payload-unavailable',
      'current-state-may-have-changed', 'available-sources-do-not-prove-inclusion',
      'asset-content-and-dynamic-context-not-inspected',
      ...(!inputKnown ? ['failed-input-snapshot-unavailable'] : []),
    ],
  };
}

import { isSafeOpaqueId } from './http.ts';

/** Browser-safe contract. It grants no authority to read or change a session. */
export const CHARACTER_LEARNING_KINDS = ['learn-worldbook', 'create-character', 'refresh-character', 'refresh-introduction'] as const;
export const CHARACTER_LEARNING_STATUSES = ['queued', 'running', 'paused', 'needs-review', 'ready-to-publish', 'publishing', 'succeeded', 'failed', 'cancelled', 'reconciliation'] as const;
export const CHARACTER_LEARNING_PHASES = ['snapshot', 'learn', 'retrieve', 'generate', 'validate', 'publish', 'index', 'done'] as const;
export type CharacterLearningJobKind = (typeof CHARACTER_LEARNING_KINDS)[number];
export type CharacterLearningStatus = (typeof CHARACTER_LEARNING_STATUSES)[number];
export type CharacterLearningPhase = (typeof CHARACTER_LEARNING_PHASES)[number];

export interface CharacterLearningSettings {
  schemaVersion: 'character-learning-settings-v1';
  revision: number;
  enabled: boolean;
  sourceAssetIds: string[];
  targetAssetId: string;
  publicationMode: 'auto-compatible' | 'review-all';
  autoLearnCommittedTurns: boolean;
  providerProfileId: string;
  maxConcurrent: 1;
  maxCallsPerJob: number;
  maxInputTokensPerCall: number;
  maxOutputTokensPerCall: number;
  maxDailyTokens: number;
  maxDailyCostMicrousd?: number;
}

export interface SubmitCharacterLearningJob {
  requestKey: string;
  expectedSettingsRevision: number;
  kind: CharacterLearningJobKind;
  instruction?: string;
  definitionId?: string;
}

export interface PublicCharacterLearningJob {
  schemaVersion: 'character-learning-job-v1';
  jobId: string;
  sessionId: string;
  revision: number;
  kind: CharacterLearningJobKind;
  status: CharacterLearningStatus;
  phase: CharacterLearningPhase;
  progress: { processedEntries: number; totalEntries: number };
  candidateIds: string[];
  publication?: { publishId: string; asset: 'pending' | 'written' | 'verified' | 'conflict'; session: 'pending' | 'written' | 'verified' | 'conflict'; index: 'pending' | 'ready' | 'degraded' };
  error?: { code: string; retryable: boolean; failedPhase: CharacterLearningPhase };
  usage: { inputTokens: number | null; outputTokens: number | null; costMicrousd: number | null; state: 'reserved' | 'settled' | 'unknown' | 'released'; overrun: boolean };
  createdAt: string;
  updatedAt: string;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) =>
  required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));
const nonnegative = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const positive = (v: unknown): v is number => nonnegative(v) && v > 0;
const member = (v: unknown, values: readonly string[]): v is string => typeof v === 'string' && values.includes(v);
const timestamp = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const nullableCount = (v: unknown) => v === null || nonnegative(v);

export function isCharacterLearningSettings(value: unknown): value is CharacterLearningSettings {
  if (!object(value) || !keys(value, ['schemaVersion', 'revision', 'enabled', 'sourceAssetIds', 'targetAssetId', 'publicationMode', 'autoLearnCommittedTurns', 'providerProfileId', 'maxConcurrent', 'maxCallsPerJob', 'maxInputTokensPerCall', 'maxOutputTokensPerCall', 'maxDailyTokens'], ['maxDailyCostMicrousd'])) return false;
  return value.schemaVersion === 'character-learning-settings-v1' && nonnegative(value.revision)
    && typeof value.enabled === 'boolean' && Array.isArray(value.sourceAssetIds) && value.sourceAssetIds.length <= 128
    && value.sourceAssetIds.every(v => isSafeOpaqueId(v)) && new Set(value.sourceAssetIds).size === value.sourceAssetIds.length
    && (isSafeOpaqueId(value.targetAssetId) || (!value.enabled && value.targetAssetId === '')) && member(value.publicationMode, ['auto-compatible', 'review-all'])
    && typeof value.autoLearnCommittedTurns === 'boolean' && (isSafeOpaqueId(value.providerProfileId) || (!value.enabled && value.providerProfileId === ''))
    && value.maxConcurrent === 1 && positive(value.maxCallsPerJob) && positive(value.maxInputTokensPerCall)
    && positive(value.maxOutputTokensPerCall) && positive(value.maxDailyTokens)
    && (value.maxDailyCostMicrousd === undefined || positive(value.maxDailyCostMicrousd));
}

export function isSubmitCharacterLearningJob(value: unknown): value is SubmitCharacterLearningJob {
  if (!object(value) || !keys(value, ['requestKey', 'expectedSettingsRevision', 'kind'], ['instruction', 'definitionId'])) return false;
  if (!isSafeOpaqueId(value.requestKey) || !nonnegative(value.expectedSettingsRevision) || !member(value.kind, CHARACTER_LEARNING_KINDS)) return false;
  if (value.instruction !== undefined && (typeof value.instruction !== 'string' || value.instruction.length > 12000)) return false;
  if (value.definitionId !== undefined && !isSafeOpaqueId(value.definitionId)) return false;
  return !['refresh-character', 'refresh-introduction'].includes(value.kind) || value.definitionId !== undefined;
}

export function isPublicCharacterLearningJob(value: unknown): value is PublicCharacterLearningJob {
  if (!object(value) || !keys(value, ['schemaVersion', 'jobId', 'sessionId', 'revision', 'kind', 'status', 'phase', 'progress', 'candidateIds', 'usage', 'createdAt', 'updatedAt'], ['publication', 'error'])) return false;
  if (value.schemaVersion !== 'character-learning-job-v1' || !isSafeOpaqueId(value.jobId) || !value.jobId.startsWith('clj_') || !isSafeOpaqueId(value.sessionId)
    || !nonnegative(value.revision) || !member(value.kind, CHARACTER_LEARNING_KINDS) || !member(value.status, CHARACTER_LEARNING_STATUSES)
    || !member(value.phase, CHARACTER_LEARNING_PHASES) || !timestamp(value.createdAt) || !timestamp(value.updatedAt)) return false;
  if (!object(value.progress) || !keys(value.progress, ['processedEntries', 'totalEntries']) || !nonnegative(value.progress.processedEntries)
    || !nonnegative(value.progress.totalEntries) || value.progress.processedEntries > value.progress.totalEntries) return false;
  if (!Array.isArray(value.candidateIds) || value.candidateIds.length > 128 || !value.candidateIds.every(id => isSafeOpaqueId(id) && id.startsWith('clc_'))) return false;
  const usage = value.usage;
  if (!object(usage) || !keys(usage, ['inputTokens', 'outputTokens', 'costMicrousd', 'state', 'overrun']) || !nullableCount(usage.inputTokens)
    || !nullableCount(usage.outputTokens) || !nullableCount(usage.costMicrousd) || !member(usage.state, ['reserved', 'settled', 'unknown', 'released']) || typeof usage.overrun !== 'boolean') return false;
  if (value.publication !== undefined) {
    const p = value.publication;
    if (!object(p) || !keys(p, ['publishId', 'asset', 'session', 'index']) || !isSafeOpaqueId(p.publishId) || !p.publishId.startsWith('clp_')
      || !member(p.asset, ['pending', 'written', 'verified', 'conflict']) || !member(p.session, ['pending', 'written', 'verified', 'conflict']) || !member(p.index, ['pending', 'ready', 'degraded'])) return false;
  }
  if (value.error !== undefined) {
    const e = value.error;
    if (!object(e) || !keys(e, ['code', 'retryable', 'failedPhase']) || !isSafeOpaqueId(e.code) || typeof e.retryable !== 'boolean' || !member(e.failedPhase, CHARACTER_LEARNING_PHASES)) return false;
  }
  return true;
}

import { WORLDBOOK_REPAIR_APPLICATION_ID, inspectWorldbookRepairSchema } from './worldbook-repair-control.ts';
import { DIRECTOR_CREATIVE_APPLICATION_ID, inspectDirectorCreativeSchema } from './director-creative-store.ts';
import { SCREENPLAY_APPLICATION_ID, inspectScreenplaySchema } from './screenplay.ts';
import { ART_APPLICATION_ID, inspectArtSchema } from './art-history.ts';
import { CHARACTER_LEARNING_APPLICATION_ID, CHARACTER_LEARNING_DB_FILE, inspectCharacterLearningSchema } from './character-learning/store.ts';
import { VOICE_DB_APPLICATION_ID } from './voice/service.ts';
import {asmrProfileId,asmrSampleId,validAsmrText,validAsmrCandidate,referencePinsSql,type AsmrCandidate} from './voice/library-store.ts';
import { VOICE_IMPORT_APPLICATION_ID, VOICE_IMPORT_SCHEMA_VERSION,verifyVoiceImportPlans } from './voice/import-service.ts';
import { VOICE_SPEAKER_APPLICATION_ID, VOICE_SPEAKER_SCHEMA_VERSION, SPEAKER_CPU, SPEAKER_CUDA, speakerFingerprint } from './voice/speaker-queue.ts';
import {VOICE_DIRECTORY_MAPPING_APPLICATION_ID,VOICE_DIRECTORY_MAPPING_SCHEMA_VERSION,normalizeVoiceMappingDirectory} from './voice/directory-mappings.ts';
import {VOICE_BATCH_PREPARATION_APPLICATION_ID,VOICE_BATCH_PREPARATION_SCHEMA_VERSION,validatePreparedCandidateRows} from './voice/batch-preparation.ts';
import {verifyTrialSources} from './voice/trial-library.ts';
import {verifyReferenceFeedback} from './voice/reference-feedback.ts';
import {verifyVoicePlaybackTimelines} from './voice/playback-timeline.ts';
import {verifyRenderV10Snapshots} from './voice/render-v10.ts';
import {verifyReadingCache} from './voice/reading-cache.ts';
import { VOICE_TRANSCRIPT_APPLICATION_ID, VOICE_TRANSCRIPT_SCHEMA_VERSION } from './voice/transcript-coordinator.ts';
import {validAudioExpression} from './voice/audio-expression.ts';
import { createHash } from 'node:crypto';
import { verifyRenderV8Bindings } from './voice/render-v8-store.ts';
import { verifyCandidateSources } from './voice/candidate-commit.ts';
import { VOICE_AUTO_APPLICATION_ID, VOICE_AUTO_SCHEMA_VERSION } from './voice/auto.ts';
import { DatabaseSync } from 'node:sqlite';
import { verifyVoiceManifestRows } from './voice/library-manifest.ts';
import { assertDurableCheckpointSchema } from './turn-durable-checkpoint.ts';
import { assertDeepseekRmbBudgetSchema } from './deepseek-rmb-budget.ts';
import { inspectToolResultBodyStorage } from '../../packages/memory/public/tool-result-body.ts';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AUTH_DB_APPLICATION_ID,
  AUTH_SCHEMA_VERSION,
  inspectAuthSchemaExactness,
} from '../../packages/server-auth/src/index.ts';
import { SCHEMA_VERSION as SESSION_SCHEMA_VERSION } from '../../packages/memory/src/schema.ts';
import {
  MemoryDb,
  SESSION_DIRECTOR_STORAGE_REQUIRED_COLUMNS,
  SESSION_STORAGE_PREDECESSOR_VERSION,
  SESSION_V17_PREDECESSOR_VERSION,
  SESSION_V16_STORAGE_REQUIRED_COLUMNS,
  inspectSessionAuthoritySchema,
  inspectRpChildAnalysisStorage,
  inspectSessionPredecessorV16Storage,
  inspectSessionPredecessorV17Storage,
} from '../../packages/memory/public/session-database.ts';
import {
  TURN_JOB_APPLICATION_ID,
  TURN_JOB_SCHEMA_VERSION,
} from './turn-job-manager.ts';
import {
  MAINTENANCE_JOB_APPLICATION_ID,
  MAINTENANCE_JOB_SCHEMA_VERSION,
  inspectMaintenanceProductionRouteReceiptSchema,
} from './maintenance-job-manager.ts';
import { MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE,
  MAINTENANCE_MEMORY_SKILL_OUTBOX_COLUMNS } from './maintenance-memory-skill-outbox.ts';
import { inspectMaintenanceMemoryDirectProposalSchema,
  MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE,
  MAINTENANCE_MEMORY_DIRECT_PROPOSAL_COLUMNS } from './maintenance-memory-direct-proposal.ts';
import {
  inspectMaintenanceSummarySkillSourceSchema,
  MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE,
  MAINTENANCE_SUMMARY_SKILL_SOURCE_COLUMNS,
} from './maintenance-summary-skill-source.ts';
import {
  INTERACTIVE_LEDGER_APPLICATION_ID,
  INTERACTIVE_LEDGER_SCHEMA_VERSION,
} from './interactive-call-ledger.ts';
import {
  MODEL_USAGE_APPLICATION_ID,
  MODEL_USAGE_SCHEMA_VERSION,
} from './model-usage-ledger.ts';
import {
  AGENT_ADMISSION_APPLICATION_ID,
  AGENT_ADMISSION_SCHEMA_VERSION,
} from './agent-admission-ledger.ts';
import {
  AGENT_LEARNING_APPLICATION_ID,
  AGENT_LEARNING_SCHEMA_VERSION,
} from './agent-learning-ledger.ts';
import {
  ARC_PROJECTION_APPLICATION_ID,
  ARC_PROJECTION_SCHEMA_VERSION,
} from './arc-projection-store.ts';
import {
  AGENT_CONTROL_APPLICATION_ID,
  AGENT_CONTROL_SCHEMA_VERSION,
  inspectAgentLaneOperatorOverrideSchema,
} from './agent-control-store.ts';
import { inspectAgentControlAuthoritySchema } from './agent-control-authority.ts';
import {
  AGENT_CLOSURE_APPLICATION_ID,
  AGENT_CLOSURE_SCHEMA_VERSION,
} from './agent-closure-store.ts';
import {
    AGENT_EVIDENCE_APPLICATION_ID,
    inspectAgentEvidenceSchema,
} from './agent-evidence-ledger.ts';
import {
    AGENT_SKILL_CANDIDATE_APPLICATION_ID, inspectAgentSkillCandidateSchema,
} from './agent-skill-candidate-store.ts';
import { STYLE_COMPILE_JOB_APPLICATION_ID, STYLE_COMPILE_JOB_SCHEMA_VERSION } from './skill-hub/style-compile-job-store.ts';
import {
  SnapshotCoordinatorError,
  type SnapshotComponentPlan,
  type SnapshotSqliteCaptureAdapter,
} from './snapshot-coordinator.ts';

const SESSION_V17_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...SESSION_V16_STORAGE_REQUIRED_COLUMNS,
  ...SESSION_DIRECTOR_STORAGE_REQUIRED_COLUMNS,
});

const TURN_JOB_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  session_lifecycle_claim: ['claim_id','session_id','owner_id','created_at'],
  character_publication_mode: ['id','mode'],
  turn_job: [
    'run_id', 'session_id', 'action', 'request_id', 'origin_device_id', 'status',
    'request_hash', 'request_json', 'round', 'created_at', 'updated_at', 'started_at',
    'finished_at', 'cancel_requested_at', 'commit_fence_at', 'lease_owner_instance_id',
    'lease_expires_at', 'lease_heartbeat_at', 'version', 'public_error_code',
    'assistant_message_id', 'result_revision',
  ],
  turn_job_idempotency: [
    'origin_device_id', 'action', 'session_id', 'key_digest', 'request_hash',
    'run_id', 'created_at', 'expires_at',
  ],
  turn_job_candidate: ['run_id','candidate','digest'],
  turn_job_repair_evidence: ['run_id','candidate_digest','original_candidate','evidence'],
});
const TURN_JOB_OPTIONAL_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  deepseek_rmb_run_v1: ['run_id','hard_microcny','rate_version','status'],
  deepseek_rmb_attempt_v1: ['run_id','attempt_id','model','request_digest','reserved_microcny','actual_microcny','status'],
  turn_private_checkpoint_v1: ['run_id','binding_json','sequence','expires_ms','nonce','ciphertext','tag'],
  turn_operation_budget_v3: ['operation_id','profile_digest','profile_json','status'],
  turn_operation_attempt_v3: ['operation_id','attempt_id','request_digest','model_id','reserved_input','reserved_output','reserved_cost','status','actual_input','actual_output','actual_cost','hold_id','provider_id'],
  turn_operation_hold_v3: ['operation_id','hold_id','calls','input_tokens','output_tokens','cost_microusd','status'],
});

const MAINTENANCE_JOB_V4_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  maintenance_settings: ['singleton', 'global_enabled', 'default_mode', 'updated_at'],
  maintenance_session_settings: ['session_id', 'enabled', 'updated_at'],
  maintenance_job: [
    'run_id', 'session_id', 'task_kind', 'source_revision', 'policy_version', 'parent_run_id',
    'trigger_kind', 'mode', 'status', 'attempt', 'created_at', 'updated_at', 'started_at',
    'finished_at', 'cancel_requested_at', 'lease_owner_instance_id', 'lease_expires_at',
    'error_code', 'budget_json', 'proposal_digest', 'proposal_disposition', 'diff_json',
  ],
  maintenance_outbox: ['outbox_id', 'job_run_id', 'available_at', 'claimed_at', 'delivered_at'],
  maintenance_pending_proposal: [
    'proposal_id', 'job_run_id', 'session_id', 'task_kind', 'source_revision',
    'proposal_digest', 'proposal_json', 'context_json', 'diff_json', 'status', 'revision',
    'created_at', 'updated_at', 'decided_at', 'decision_reason', 'receipt_json',
    'rollback_anchor_json',
  ],
});

const MAINTENANCE_JOB_V5_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...MAINTENANCE_JOB_V4_EXACT_COLUMNS,
  maintenance_job: [...MAINTENANCE_JOB_V4_EXACT_COLUMNS.maintenance_job, 'executor_route'],
});

const MAINTENANCE_JOB_V6_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...MAINTENANCE_JOB_V5_EXACT_COLUMNS,
  maintenance_pending_proposal: [...MAINTENANCE_JOB_V5_EXACT_COLUMNS.maintenance_pending_proposal, 'agent_loop_preparation_json'],
});

const MAINTENANCE_JOB_V7_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...MAINTENANCE_JOB_V6_EXACT_COLUMNS,
  maintenance_pending_proposal: [...MAINTENANCE_JOB_V6_EXACT_COLUMNS.maintenance_pending_proposal, 'agent_loop_publication_json'],
});

const MAINTENANCE_JOB_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...MAINTENANCE_JOB_V7_EXACT_COLUMNS,
  maintenance_production_route_receipt: [
    'run_id', 'claimed_at', 'receipt_digest', 'receipt_json',
  ],
});

const INTERACTIVE_LEDGER_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  interactive_tool_call: [
    'run_id', 'step_index', 'tool_call_id', 'args_hash', 'input_revision', 'tool_name',
    'tool_version', 'effect', 'status', 'result_chars', 'result_digest', 'elapsed_ms',
    'error_code', 'created_at', 'session_id',
  ],
});

const MODEL_USAGE_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  model_call_usage: [
    'call_id', 'run_id', 'parent_run_id', 'session_id', 'round', 'lane', 'call_index',
    'provider_id', 'model', 'transport', 'outcome', 'usage_source', 'prompt_tokens',
    'completion_tokens', 'total_tokens', 'cached_input_tokens', 'cache_write_tokens',
    'reasoning_tokens', 'cost_microusd', 'rate_card_id', 'finish_reason', 'error_code',
    'started_at', 'finished_at', 'elapsed_ms',
  ],
});
const MODEL_USAGE_V2_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  model_call_usage: [...MODEL_USAGE_EXACT_COLUMNS.model_call_usage!, 'upstream_status', 'failure_stage'],
});
const MODEL_USAGE_V3_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  model_call_usage: [...MODEL_USAGE_V2_EXACT_COLUMNS.model_call_usage!, 'uncached_input_tokens'],
});

const AGENT_ADMISSION_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  maintenance_admission_authority: ['singleton', 'generation', 'revision'],
  agent_admission_decision: [
    'decision_id', 'run_id', 'session_id', 'round', 'source_revision', 'policy_version',
    'verdict', 'score', 'hard_signals_json', 'reason_codes_json', 'routing_digest',
    'facts_digest', 'has_stable_revision', 'provider_supports_tool_protocol',
    'provider_reports_usage', 'has_explicit_verification_intent', 'has_variable_write_intent',
    'entity_evidence', 'ambiguous_entity_count', 'worldbook_evidence', 'worldbook_conflict_count', 'referenced_old_story',
    'high_confidence_recall_count', 'arc_evidence', 'dormant_arc_reference_count', 'platform_evidence',
    'evidence_novelty', 'prompt_budget_tokens', 'estimated_prompt_tokens',
    'final_reserve_tokens', 'minimum_final_reserve_tokens', 'semantic_route', 'created_at',
  ],
  maintenance_admission_decision: [
    'decision_id', 'parent_run_id', 'session_id', 'round', 'source_revision', 'task_kind',
    'policy_version', 'verdict', 'reason_codes_json', 'facts_digest', 'source_digest',
    'recent_success_digest', 'observation_digest', 'has_stable_revision', 'new_event_count', 'sample_count',
    'entity_signal_count', 'foreground_active', 'prior_state', 'same_source_succeeded',
    'cooldown_elapsed_ms', 'cooldown_required_ms', 'session_budget_remaining',
    'daily_budget_remaining', 'created_at',
  ],
  director_critic_shadow_decision: [
    'decision_id', 'run_id', 'session_id', 'round', 'source_revision', 'policy_version',
    'director_verdict', 'critic_verdict', 'director_score', 'critic_score',
    'reason_codes_json', 'facts_digest', 'routing_digest', 'has_stable_revision',
    'key_event_count', 'parallel_event_count', 'active_arc_count',
    'unresolved_dependency_count', 'evidence_gap_count', 'fact_reference_risk_count',
    'player_sovereignty_risk_count', 'duplicate_output', 'npc_knowledge_risk_count',
    'contract_issue_count', 'model_attempts', 'created_at',
  ],
  agent_runtime_lease_outcome: [
    'lease_id_digest', 'run_id', 'parent_run_id', 'session_id', 'source_revision',
    'lane', 'task_kind', 'policy_version', 'evidence_digests_json',
    'budget_profile_digest', 'tool_set_digest', 'outcome', 'reason_code',
    'model_calls_used', 'authorization_calls_used', 'provider_error_attempts_used',
    'provider_diagnostic_code',
    'input_tokens_used', 'output_tokens_used', 'cost_microusd_used',
    'wall_ms_used', 'started_at', 'finished_at',
  ],
});

function normalizeAgentAdmissionAuthorityTriggerSql(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function agentAdmissionAuthorityTriggerSql(
  name: string,
  operation: 'DELETE' | 'INSERT' | 'UPDATE',
): string {
  // sqlite_master removes IF NOT EXISTS and the final statement semicolon,
  // while preserving the trigger body. Compare the complete normalized text
  // so a disabled predicate or unreachable RAISE cannot masquerade as exact.
  return normalizeAgentAdmissionAuthorityTriggerSql(`
    CREATE TRIGGER ${name}
    AFTER ${operation} ON maintenance_admission_decision
    BEGIN
      UPDATE maintenance_admission_authority
      SET revision = revision + 1
      WHERE singleton = 1;
      SELECT CASE WHEN changes() <> 1
        THEN RAISE(ABORT, 'maintenance-admission-authority-invalid') END;
    END
  `);
}

const AGENT_ADMISSION_AUTHORITY_TRIGGERS = Object.freeze({
  maintenance_admission_authority_delete: agentAdmissionAuthorityTriggerSql(
    'maintenance_admission_authority_delete',
    'DELETE',
  ),
  maintenance_admission_authority_insert: agentAdmissionAuthorityTriggerSql(
    'maintenance_admission_authority_insert',
    'INSERT',
  ),
  maintenance_admission_authority_update: agentAdmissionAuthorityTriggerSql(
    'maintenance_admission_authority_update',
    'UPDATE',
  ),
} as const);

function inspectAgentAdmissionAuthoritySchema(db: DatabaseSync): void {
  const rows = db.prepare(`
    SELECT singleton,generation,revision FROM maintenance_admission_authority
  `).all() as Array<{ singleton: unknown; generation: unknown; revision: unknown }>;
  if (rows.length !== 1 || rows[0]?.singleton !== 1
    || typeof rows[0].generation !== 'string'
    || !/^maintenance-admission:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
      .test(rows[0].generation)
    || !Number.isSafeInteger(rows[0].revision) || Number(rows[0].revision) < 0) {
    throw new Error('agent admission authority 坐标不匹配');
  }
  const triggers = db.prepare(`
    SELECT name,sql FROM sqlite_master
    WHERE type='trigger' AND tbl_name='maintenance_admission_decision'
    ORDER BY name
  `).all() as Array<{ name: string; sql: string | null }>;
  const expected = Object.entries(AGENT_ADMISSION_AUTHORITY_TRIGGERS);
  if (triggers.length !== expected.length) {
    throw new Error('agent admission authority trigger 集合不匹配');
  }
  for (let index = 0; index < expected.length; index += 1) {
    const [name, expectedSql] = expected[index]!;
    const trigger = triggers[index];
    const sql = trigger?.sql
      ? normalizeAgentAdmissionAuthorityTriggerSql(trigger.sql)
      : '';
    if (trigger?.name !== name
      || sql !== expectedSql) {
      throw new Error('agent admission authority trigger 定义不匹配');
    }
  }
}

const AGENT_LEARNING_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  learning_event: [
    'event_id', 'payload_digest', 'run_id', 'session_id', 'card_id', 'content_mode',
    'event_kind', 'round', 'user_message_id', 'assistant_message_id', 'source_revision',
    'subject_digest', 'features_json', 'source_created_at', 'ingested_at',
  ],
});

const ARC_PROJECTION_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  arc_projection_action: [
    'id', 'session_id', 'run_id', 'source_revision', 'proposal_digest', 'provenance_digest',
    'action_index', 'action_kind', 'action_json', 'created_at',
  ],
  arc_projection_receipt: [
    'run_id', 'session_id', 'source_revision', 'proposal_digest', 'provenance_digest',
    'projection_json', 'created_at',
  ],
});

const AGENT_CONTROL_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  agent_control_authority: ['singleton', 'generation', 'revision'],
  agent_maintenance_route_control: [
    'singleton', 'cohort_generation', 'state', 'target_session_id', 'evidence_digest',
    'revision', 'updated_at',
  ],
  agent_asset_mutation_pending: ['singleton', 'mutation_id', 'started_at'],
  agent_lane_control: ['lane', 'desired_state', 'killed_reason', 'updated_at'],
  agent_capability_control: ['capability_id', 'killed_reason', 'updated_at'],
  agent_lane_evaluation: [
    'lane', 'suite_digest', 'evaluation_version', 'evidence_class', 'passed', 'captured_at',
    'recorded_at',
  ],
  agent_lane_daily: [
    'lane', 'day', 'qualifying_samples', 'provider_calls', 'provider_errors', 'invalid_calls',
    'p95_latency_ms', 'player_sovereignty_violations', 'unauthorized_or_stale_writes',
    'duplicate_writes', 'sensitive_audit_violations',
  ],
  agent_lane_daily_observation: [
    'lane', 'day', 'observation_version', 'provider_calls', 'provider_errors', 'invalid_calls',
    'player_sovereignty_violations', 'unauthorized_or_stale_writes', 'duplicate_writes',
    'sensitive_audit_violations',
  ],
  agent_lane_qualifying_sample: [
    'lane', 'observation_version', 'session_id', 'parent_run_id', 'day', 'created_at',
  ],
  agent_lane_latency_histogram: [
    'lane', 'observation_version', 'day', 'bucket_upper_ms', 'sample_count',
  ],
  agent_lane_authorization_window: [
    'lane', 'window_sequence', 'max_provider_calls', 'provider_calls',
    'reserved_provider_calls', 'provider_errors', 'invalid_calls', 'qualifying_samples',
    'status', 'opened_at', 'closed_at', 'superseded_at', 'superseded_reason',
    'worldbook_conflicts', 'transient_errors',
  ],
  agent_lane_authorization_window_latency: [
    'lane', 'window_sequence', 'bucket_upper_ms', 'sample_count',
  ],
  agent_lane_provider_reservation: [
    'reservation_digest', 'lane', 'window_sequence', 'idempotency_key_digest',
    'request_digest', 'lane_control_revision', 'reserved_provider_calls',
    'settled_provider_calls', 'status', 'created_at', 'deadline_at', 'started_at', 'settled_at',
  ],
  agent_lane_known_defect_correction: [
    'defect_id', 'lane', 'killed_reason', 'fixed_policy_revision',
    'source_control_revision', 'source_window_sequence', 'source_observation_version',
    'source_day', 'corrected_player_sovereignty_violations', 'evidence_digest', 'created_at',
  ],
  agent_lane_operator_override: [
    'override_id','lane','suppressed_kill_reason','source_control_revision',
    'superseded_window_sequence','superseded_max_provider_calls','superseded_provider_calls',
    'superseded_invalid_calls','superseded_qualifying_samples','opened_window_sequence',
    'opened_max_provider_calls','reopened_to','acknowledgement','created_at',
  ],
  maintenance_invalid_tool_diagnostic: [
    'window_sequence', 'task_kind', 'run_id', 'tool', 'rejection_code', 'run_failed',
    'occurrence_count', 'occurred_at',
  ],
  maintenance_protocol_run_outcome: [
    'event_sequence', 'window_sequence', 'incident_group', 'task_kind', 'run_id', 'outcome',
    'occurred_at',
  ],
});

const AGENT_CLOSURE_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  agent_closure_run: [
    'operation_id', 'contract_version', 'run_id', 'parent_run_id', 'session_id',
    'capability', 'lane', 'closure_kind', 'execution_class', 'source_revision',
    'policy_version', 'evidence_digest', 'current_stage', 'status',
    'next_required_event', 'consumed_count', 'production_closed', 'latest_reason_code',
    'revision', 'admitted_at', 'created_at', 'updated_at',
  ],
  agent_closure_event: [
    'event_id', 'operation_id', 'sequence', 'event_type', 'idempotency_key',
    'occurred_at', 'artifact_digest', 'evidence_ref', 'source_revision',
    'target_revision', 'consumer_run_id', 'context_block', 'reason_code',
    'item_count', 'token_count', 'effect_outcome', 'skill_attribution_json',
  ],
});

const STYLE_COMPILE_JOB_LEGACY_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    style_compile_job: [
        'job_id', 'session_id', 'content_mode', 'style_skill_id', 'round', 'source_revision',
        'explicit_request', 'state', 'attempts', 'owner', 'lease_expires_at', 'reason_code',
        'created_at', 'updated_at', 'availability_deferrals', 'not_before', 'run_id',
        'intent_packet_digest', 'execution_started_at', 'result_json',
    ],
    style_compile_job_schema: ['id', 'version'],
});

const STYLE_COMPILE_JOB_EXACT_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    ...STYLE_COMPILE_JOB_LEGACY_EXACT_COLUMNS,
    style_compile_pilot_budget: [
        'pilot_id_digest', 'policy_digest', 'max_calls', 'max_cost_microusd', 'expires_at', 'halted',
    ],
    style_compile_pilot_permit: [
        'reservation_digest', 'pilot_id_digest', 'reserved_cost_microusd', 'created_at',
    ],
});

function pragmaInteger(db: DatabaseSync, name: 'application_id' | 'user_version'): number {
  const row = db.prepare('PRAGMA ' + name).get() as Record<string, unknown> | undefined;
  const value = row?.[name];
  if (!Number.isSafeInteger(value)) throw new Error('无法读取 PRAGMA ' + name);
  return Number(value);
}

function integrityOk(db: DatabaseSync): boolean {
  const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: unknown }>;
  return rows.length === 1 && String(rows[0]?.integrity_check ?? '').toLowerCase() === 'ok';
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('内部表名非法');
  return (db.prepare('PRAGMA table_info(' + table + ')').all() as Array<{ name?: unknown }>)
    .map((row) => String(row.name ?? ''));
}

function sessionOrdinaryTableExists(db: DatabaseSync, table: string): boolean {
  const schema = db.prepare(
    'SELECT type,sql FROM sqlite_master WHERE name=? COLLATE NOCASE LIMIT 1',
  ).get(table) as { type?: unknown; sql?: unknown } | undefined;
  const listed = db.prepare(
    "SELECT type FROM pragma_table_list WHERE schema='main' AND name=? COLLATE NOCASE LIMIT 1",
  ).get(table) as { type?: unknown } | undefined;
  return schema?.type === 'table'
    && typeof schema.sql === 'string'
    && listed?.type === 'table'
    && !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(schema.sql);
}

function inspectSessionSchema(db: DatabaseSync, version: number): void {
  inspectRpChildAnalysisStorage(db);
  inspectToolResultBodyStorage(db);
  if (version === SESSION_STORAGE_PREDECESSOR_VERSION) {
    inspectSessionPredecessorV16Storage(db);
    return;
  }
  if (version === SESSION_V17_PREDECESSOR_VERSION) {
    inspectSessionPredecessorV17Storage(db);
    return;
  }
  if (version !== SESSION_SCHEMA_VERSION) throw new Error('session DB schema 版本不受支持');
  for (const [table, columns] of Object.entries(SESSION_V17_REQUIRED_COLUMNS)) {
    if (!sessionOrdinaryTableExists(db, table)) {
      throw new Error('session schema 缺少 ' + table + ' 必需普通表');
    }
    const actual = new Set(tableColumns(db, table));
    if (columns.some((column) => !actual.has(column))) {
      throw new Error('session schema 缺少 ' + table + ' 必需列');
    }
  }
  inspectSessionAuthoritySchema(db);
}

function inspectExactSchema(
  db: DatabaseSync,
  exact: Readonly<Record<string, readonly string[]>>,
  label: string,
  orderedColumns = true,
): void {
  const tables = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? ''));
  const expectedTables = Object.keys(exact).sort();
  if (tables.join(',') !== expectedTables.join(',')) throw new Error(label + ' 表集合不一致');
  for (const [table, expected] of Object.entries(exact)) {
    const actual = tableColumns(db, table);
    if ((orderedColumns ? actual : actual.sort()).join(',')
      !== (orderedColumns ? expected : [...expected].sort()).join(',')) {
      throw new Error(label + ' 表列不一致：' + table);
    }
  }
}

function inspectVoiceTranscripts(db: DatabaseSync): void {
  inspectExactSchema(db, {transcript_jobs:['id','fingerprint','job_id','file_id','source_digest','model_digest','script_digest','candidate_index','start_ms','end_ms','status','revision','result_json','error_code','created_at']}, 'voice transcript');
  const id = (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(x);
  const sha = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/u.test(x);
  const integer = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x);
  for (const row of db.prepare('SELECT * FROM transcript_jobs').iterate()) {
    if (!id(row.id) || !id(row.job_id) || !id(row.file_id) || !sha(row.fingerprint) || !sha(row.source_digest) || !sha(row.model_digest) || !sha(row.script_digest)
      || !integer(row.candidate_index) || Number(row.candidate_index) < 0 || Number(row.candidate_index) > 100000
      || !integer(row.start_ms) || !integer(row.end_ms) || Number(row.start_ms) < 0 || Number(row.end_ms) <= Number(row.start_ms) || Number(row.end_ms) - Number(row.start_ms) > 30000
      || !integer(row.revision) || Number(row.revision) < 1 || !integer(row.created_at) || Number(row.created_at) < 0
      || typeof row.status !== 'string' || !['queued','running','needs-review','failed','interrupted','cancelled'].includes(row.status)
      || !(row.error_code === null || typeof row.error_code === 'string' && /^voice-transcript-[a-z-]+$/u.test(row.error_code))) throw new Error('voice transcript 记录无效');
    const identity=[row.job_id,row.file_id,row.candidate_index,row.source_digest,row.start_ms,row.end_ms,row.model_digest,row.script_digest];
    const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const cudaFingerprint=createHash('sha256').update(JSON.stringify([...identity,'device:cuda'])).digest('hex');
    const device=row.fingerprint===fingerprint?'cpu':row.fingerprint===cudaFingerprint?'cuda':null;
    if (!device) throw new Error('voice transcript 来源指纹无效');
    if (row.result_json === null) {
      if (row.status === 'needs-review') throw new Error('voice transcript 缺少结果');
      continue;
    }
    if (typeof row.result_json !== 'string') throw new Error('voice transcript 结果无效');
    let result: Record<string, unknown>;
    try { result = JSON.parse(row.result_json) as Record<string, unknown>; } catch { throw new Error('voice transcript 结果无效'); }
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.schemaVersion !== 1 || result.sourceSha256 !== row.source_digest
      || result.modelSha256 !== row.model_digest || result.startMs !== row.start_ms || result.endMs !== row.end_ms
      || typeof result.text !== 'string' || result.text.length > 4000
      || !(result.language === null || typeof result.language === 'string' && /^[a-z-]{1,16}$/u.test(result.language))
      || result.transcriptSource !== 'whisper-machine' || result.humanVerified !== false || result.device !== device) throw new Error('voice transcript 结果无效');
    if(result.expression!==undefined&&!validAudioExpression(result.expression,{sourceDigest:String(row.source_digest),startMs:Number(row.start_ms),endMs:Number(row.end_ms)}))throw new Error('voice transcript 表达候选无效');
    if(result.expressionError!==undefined&&(typeof result.expressionError!=='string'||!/^voice-expression-[a-z-]+$/u.test(result.expressionError)))throw new Error('voice transcript 表达诊断无效');
    if(result.expressionIdentity!==undefined&&!sha(result.expressionIdentity))throw new Error('voice transcript 表达模型标识无效');
    if(result.expression!==undefined&&result.expressionError!==undefined)throw new Error('voice transcript 表达结果冲突');
  }
}

function inspectVoiceSpeakerRows(db: DatabaseSync, version: number): void {
  const validId=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
  const sha=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
  if(version>=2&&db.prepare('SELECT 1 FROM speaker_job_batches b LEFT JOIN speaker_jobs j ON j.id=b.job_id WHERE j.id IS NULL LIMIT 1').get())throw new Error('voice speaker 批次引用无效');
  for(const row of db.prepare('SELECT * FROM speaker_jobs').iterate()) {
    if(!validId(row.id)||!validId(row.job_id)||!validId(row.file_id)||!sha(row.source_digest)||!sha(row.model_digest)||!sha(row.fingerprint)
      ||typeof row.status!=='string'||!['queued','running','needs-review','failed','interrupted','cancelled'].includes(row.status)
      ||typeof row.revision!=='number'||!Number.isSafeInteger(row.revision)||row.revision<1||typeof row.windows_json!=='string')throw new Error('voice speaker 记录无效');
    let windows:Array<{id:string;startMs:number;endMs:number}>;
    try{windows=JSON.parse(row.windows_json);}catch{throw new Error('voice speaker 窗口无效');}
    if(!Array.isArray(windows)||!windows.length||windows.length>(version===1?128:100000)||windows.some(w=>!w||!validId(w.id)||!Number.isSafeInteger(w.startMs)||!Number.isSafeInteger(w.endMs)||w.startMs<0||w.endMs-w.startMs<1000||w.endMs-w.startMs>15000)||new Set(windows.map(w=>w.id)).size!==windows.length)throw new Error('voice speaker 窗口无效');
    const fingerprint=speakerFingerprint(row.job_id as string,row.file_id as string,row.source_digest as string,row.model_digest as string,row.windows_json,SPEAKER_CPU);
    const cudaFingerprint=speakerFingerprint(row.job_id as string,row.file_id as string,row.source_digest as string,row.model_digest as string,row.windows_json,SPEAKER_CUDA);
    const method=row.fingerprint===fingerprint?SPEAKER_CPU:row.fingerprint===cudaFingerprint?SPEAKER_CUDA:null;
    if(!method)throw new Error('voice speaker 来源指纹无效');
    const checkResult=(json:unknown, slice:typeof windows)=>{
      if(typeof json!=='string'||Buffer.byteLength(json)>512*1024)throw new Error('voice speaker 批次结果无效');
      let result:any;try{result=JSON.parse(json);}catch{throw new Error('voice speaker 批次结果无效');}
      if(!result||result.schemaVersion!==1||result.sourceSha256!==row.source_digest||result.modelSha256!==row.model_digest||result.method!==method||result.threshold!==0.70||result.thresholdCalibrated!==false||result.speakerIdentityVerified!==false||result.overlapDetectionPerformed!==false||result.transcriptProcessed!==false||!Array.isArray(result.windows)||result.windows.length!==slice.length
        ||result.windows.some((w:any,i:number)=>!w||w.id!==slice[i]?.id||w.startMs!==slice[i]?.startMs||w.endMs!==slice[i]?.endMs||w.status!=='needs-review'||w.overlap!=='unknown'||w.speakerIdentity!=='unknown'||w.expression!=='unknown'||!(w.clusterProposal===null||typeof w.clusterProposal==='string'&&/^proposal-\d{4}$/u.test(w.clusterProposal))))throw new Error('voice speaker 批次结果无效');
    };
    const count=Math.ceil(windows.length/128);
    const batches=version>=2?db.prepare('SELECT batch_index,result_json FROM speaker_job_batches WHERE job_id=? ORDER BY batch_index').all(row.id as string):[];
    if(count===1){if(batches.length)throw new Error('voice speaker 单批记录无效');if(row.status==='needs-review')checkResult(row.result_json,windows);else if(row.result_json!==null)checkResult(row.result_json,windows);}
    else {
      if(row.result_json!==null||row.status==='needs-review'&&batches.length!==count)throw new Error('voice speaker 批次不完整');
      for(const batch of batches){const index=batch.batch_index;if(typeof index!=='number'||!Number.isSafeInteger(index)||index<0||index>=count)throw new Error('voice speaker 批次编号无效');checkResult(batch.result_json,windows.slice(index*128,(index+1)*128));}
    }
  }
}

function inspectVoiceDirectoryMappings(db: DatabaseSync): void {
  inspectExactSchema(db,{voice_directory_mappings:['job_id','directory','voice_id','revision','updated_at']},'voice directory mapping');
  const columns=db.prepare('PRAGMA table_info(voice_directory_mappings)').all();
  const expected=[['job_id','TEXT',1,1],['directory','TEXT',1,2],['voice_id','TEXT',0,0],['revision','INTEGER',1,0],['updated_at','INTEGER',1,0]];
  if(columns.length!==expected.length||columns.some((col,i)=>col.name!==expected[i]![0]||col.type!==expected[i]![1]||col.notnull!==expected[i]![2]||col.pk!==expected[i]![3]||col.dflt_value!==null))throw new Error('voice directory mapping schema 无效');
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger') LIMIT 1").get())throw new Error('voice directory mapping 含不允许的对象');
  const id=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
  for(const row of db.prepare('SELECT * FROM voice_directory_mappings').iterate()) {
    let directoryValid=false;try{directoryValid=normalizeVoiceMappingDirectory(row.directory)===row.directory;}catch{}
    if(!id(row.job_id)||!directoryValid||!(row.voice_id===null||id(row.voice_id))||typeof row.revision!=='number'||!Number.isSafeInteger(row.revision)||row.revision<1||typeof row.updated_at!=='number'||!Number.isSafeInteger(row.updated_at)||row.updated_at<0)throw new Error('voice directory mapping 记录无效');
  }
}

function inspectRole(
  db: DatabaseSync,
  component: SnapshotComponentPlan,
): void {
  const applicationId = pragmaInteger(db, 'application_id');
  // Validate each screenplay generation in place. A snapshot of v1/v2 must
  // retain its original table set and version until the first writable use.
  const version = applicationId === SCREENPLAY_APPLICATION_ID
    ? inspectScreenplaySchema(db) : pragmaInteger(db, 'user_version');
  if (version !== component.schemaVersion) {
    throw new Error('SQLite 副本 user_version 与 inventory 不一致');
  }
  const isVoiceImport=component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase()==='voice/upload-staging/admission.sqlite';
  const isVoiceSpeaker=component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase()==='voice/upload-staging/speaker-jobs.sqlite';
  const isVoiceTranscript=component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase()==='voice/upload-staging/transcript-jobs.sqlite';
  const isVoiceMapping=component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase()==='voice/upload-staging/role-mappings.sqlite';
  const isVoiceBatch=component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase()==='voice/upload-staging/batch-preparation.sqlite';
  if ((isVoiceBatch&&(component.role!=='control-db'||applicationId!==VOICE_BATCH_PREPARATION_APPLICATION_ID||version!==VOICE_BATCH_PREPARATION_SCHEMA_VERSION))||(applicationId===VOICE_BATCH_PREPARATION_APPLICATION_ID&&!isVoiceBatch))throw new Error('voice batch preparation 路径或身份无效');
  if ((isVoiceMapping&&(component.role!=='control-db'||applicationId!==VOICE_DIRECTORY_MAPPING_APPLICATION_ID||version!==VOICE_DIRECTORY_MAPPING_SCHEMA_VERSION))||(applicationId===VOICE_DIRECTORY_MAPPING_APPLICATION_ID&&!isVoiceMapping))throw new Error('voice directory mapping 路径或身份无效');
  if (applicationId===VOICE_SPEAKER_APPLICATION_ID && !isVoiceSpeaker) throw new Error('voice speaker 数据库路径无效');
  if (isVoiceTranscript && (component.role!=='control-db' || applicationId!==VOICE_TRANSCRIPT_APPLICATION_ID || version!==VOICE_TRANSCRIPT_SCHEMA_VERSION))
    throw new Error('voice transcript 路径必须绑定正确 control-db');
  if (isVoiceSpeaker && (component.role!=='control-db' || applicationId!==VOICE_SPEAKER_APPLICATION_ID || (version!==1 && version!==VOICE_SPEAKER_SCHEMA_VERSION)))
    throw new Error('voice speaker 路径必须绑定正确 control-db');
  if (isVoiceImport && (component.role!=='control-db' || !((applicationId===VOICE_IMPORT_APPLICATION_ID && [1,VOICE_IMPORT_SCHEMA_VERSION].includes(version))||(applicationId===0 && version===0))))
    throw new Error('voice import 路径必须绑定正确 control-db');
  if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() === 'voice/voice.sqlite'
    && (component.role !== 'control-db' || applicationId !== VOICE_DB_APPLICATION_ID))
    throw new Error('voice 路径必须绑定正确 control-db');
  if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() === 'voice/voice-auto.sqlite'
    && (component.role !== 'control-db' || applicationId !== VOICE_AUTO_APPLICATION_ID))
    throw new Error('voice auto 路径必须绑定正确 control-db');
  if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() === CHARACTER_LEARNING_DB_FILE
    && (component.role !== 'control-db' || applicationId !== CHARACTER_LEARNING_APPLICATION_ID))
    throw new Error('character learning 路径必须绑定正确 control-db');
  // This reserved component cannot be replaced by another otherwise valid control/Session DB.
  if (component.role === 'session-db') {
    if (applicationId !== 0) throw new Error('session DB application_id 必须是 0');
    if (version !== SESSION_STORAGE_PREDECESSOR_VERSION && version !== SESSION_V17_PREDECESSOR_VERSION && version !== SESSION_SCHEMA_VERSION) {
      throw new Error('session DB schema 版本不受支持');
    }
    inspectSessionSchema(db, version);
    return;
  }
  if (component.role === 'control-db') {
    if(isVoiceBatch){validatePreparedCandidateRows(db);return;}
    if(isVoiceMapping){inspectVoiceDirectoryMappings(db);return;}
    if (applicationId === VOICE_TRANSCRIPT_APPLICATION_ID) {
      if (!isVoiceTranscript || version !== VOICE_TRANSCRIPT_SCHEMA_VERSION) throw new Error('voice transcript 数据库路径或版本无效');
      inspectVoiceTranscripts(db);
      return;
    }
    if (isVoiceSpeaker) {
      inspectExactSchema(db, {speaker_jobs:['id','fingerprint','job_id','file_id','source_digest','model_digest','windows_json','status','revision','result_json','error_code','created_at'],...(version>=2?{speaker_job_batches:['job_id','batch_index','result_json']}:{})},'voice speaker');
      inspectVoiceSpeakerRows(db,version);
      return;
    }
    if (isVoiceImport) {
      inspectExactSchema(db, {
        upload_files:['job_id','file_id','path','bytes','chunk_size'],
        upload_results:['job_id','file_id','digest','analysis_status','analysis_json','error_code'],
        ...(version>=2?{upload_plans:['job_id','plan_digest','created_at'],upload_plan_files:['job_id','file_id','fingerprint_version','chunk_fingerprint']}:{}),
      },'voice import');
      if (db.prepare(`SELECT 1 FROM upload_results r LEFT JOIN upload_files f ON f.job_id=r.job_id AND f.file_id=r.file_id
        WHERE f.job_id IS NULL OR length(r.digest)<>64 OR r.digest GLOB '*[^0-9a-f]*'
        OR r.analysis_status NOT IN ('not-started','queued','running','needs-review','failed','interrupted') LIMIT 1`).get())
        throw new Error('voice import 引用或状态无效');
      if(version>=2)verifyVoiceImportPlans(db);
      return;
    }
    if (applicationId === VOICE_AUTO_APPLICATION_ID) {
      if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() !== 'voice/voice-auto.sqlite' || (version !== 1 && version !== VOICE_AUTO_SCHEMA_VERSION))
        throw new Error('voice auto 数据库路径或版本无效');
      inspectExactSchema(db, { voice_auto_settings: ['session_id','partition','enabled','voice_id','revision','cursor','generation',
        ...(version === 2 ? ['baseline_epoch','baseline_runs'] : [])] }, 'voice auto');
      return;
    }
    if (applicationId === VOICE_DB_APPLICATION_ID) {
      if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() !== 'voice/voice.sqlite' || ![2,3,4,5,6,7,8,9,10].includes(version))
        throw new Error('voice 数据库路径或版本无效');
      const hasBindings = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_bindings'").get();
      const hasAsmr = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_asmr_candidates'").get();
      inspectExactSchema(db, {
        voice_packs: ['id','name','reference_text','created_at',...(version >= 5 ? ['default_delivery'] : [])],
        voice_jobs: ['id','session_id','partition','message_id','voice_id','source_digest','epoch','status','asset_id','error_code','created_at','updated_at','cast_json','cast_digest',...(version >= 4 ? ['source_kind'] : []),...(version >= 5 ? ['render_version','plan_json','plan_digest'] : [])],
        ...(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_preferences'").get()?{voice_preferences:['scope','value']}:{}),
        voice_segments: ['job_id','segment_index','text_digest','audio_digest','filename'],
        ...(version >= 3 ? { voice_auto_receipts: ['session_id','partition','position','job_id'] } : {}),
        ...(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_rvc_bindings'").get() ? { voice_rvc_bindings: ['voice_id','model_id'] } : {}),
        ...(hasBindings ? { voice_bindings: ['session_id','partition','character_id','voice_id','revision'] } : {}),
        ...(version >= 6 ? {
          ...(hasAsmr
            ? {voice_asmr_candidates:['voice_id','bucket','candidate_index','audio_digest','prompt_text','last_instruct','created_at','sample_id']} : {}),
          voice_library_drafts: ['id','name','created_at'],
          voice_library_samples: ['id','voice_id','current_revision','created_at'],
          voice_library_sample_revisions: ['sample_id','revision','audio_digest','reference_text','language','emotion','delivery','status','created_at'],
          voice_library_defaults: ['voice_id','sample_id'],
          voice_library_manifests: ['id','digest','payload_json','created_at'],
          voice_library_manifest_samples: ['manifest_id','ordinal','voice_id','sample_id','revision','audio_digest','sample_json'],
        } : {}),
        ...(version >= 7 ? {
          voice_render_v8_bindings:['job_id','manifest_id','library_digest','render_digest','plan_digest','snapshot_json','snapshot_digest'],
          voice_library_sample_sources:['source_key','sample_id','voice_id','job_id','file_id','source_digest','start_ms','end_ms','candidate_index','report_json','created_at'],
        } : {}),
        ...(version >= 8 ? {voice_library_trial_sources:['source_key','sample_id','source_json','created_at']} : {}),
        ...(version >= 9 ? {
          voice_feedback_aliases:['voice_id','alias','canonical_id'],
          voice_feedback_preferences:['voice_id','canonical_id','expression','state','revision'],
          voice_feedback_events:['event_id','request_hash','voice_id','canonical_id','expression','job_id','segment_index','attribution_json','action','prior_state','revision','created_at'],
          voice_feedback_rotations:['ticket','request_hash','voice_id','expression','canonical_id','sample_id','created_at'],
          voice_render_v10_snapshots:['job_id','snapshot_json','snapshot_digest','created_at'],
          voice_playback_timelines:['job_id','asset_id','snapshot_digest','sample_rate','total_frames'],
          voice_playback_timeline_segments:['job_id','segment_index','start_frame','end_frame'],
        } : {}),
        ...(version >= 10 ? {
          voice_reading_plans:['plan_key','session_id','partition','message_id','source_kind','paragraph_index','text_digest','characters_digest','protocol','revision','state','spans_json','pause_after_ms','route','job_id','error_code','dispatched_at','created_at','updated_at'],
          voice_reading_renders:['render_key','session_id','partition','message_id','source_digest','plan_keys_json','settings_digest','state','job_id','asset_id','asset_digest','duration_ms','error_code','created_at','updated_at'],
        } : {}),
      }, 'voice');
      if (version >= 6) {
        verifyVoiceManifestRows(db);
        if(db.prepare(`SELECT 1 FROM voice_library_samples s WHERE s.voice_id GLOB 'voice_asmr_*'
          AND NOT EXISTS(SELECT 1 FROM voice_library_sample_revisions r WHERE r.sample_id=s.id AND r.revision=1)
          LIMIT 1`).get())throw new Error('voice ASMR 缺少初始版本');
        const originals=db.prepare(`SELECT s.voice_id AS voiceId,s.id AS sampleId,r.audio_digest AS digest,
          r.reference_text AS text,r.language,r.emotion,r.delivery,d.sample_id AS defaultId,first.audio_digest AS originalDigest
          FROM voice_library_samples s JOIN voice_library_sample_revisions first ON first.sample_id=s.id AND first.revision=1
          JOIN voice_library_sample_revisions r ON r.sample_id=s.id
          LEFT JOIN voice_library_defaults d ON d.sample_id=s.id
          WHERE s.voice_id GLOB 'voice_asmr_*' AND first.language='ja'
          ${version>=7?'AND NOT EXISTS(SELECT 1 FROM voice_library_sample_sources m WHERE m.sample_id=s.id)':''}
          ${version>=8?'AND NOT EXISTS(SELECT 1 FROM voice_library_trial_sources t WHERE t.sample_id=s.id)':''}`).iterate();
        for(const row of originals){
          if(!asmrProfileId.test(String(row.voiceId))||!asmrSampleId.test(String(row.sampleId))||row.language!=='ja'||
            row.defaultId!==null||row.emotion!==null||row.delivery!==null||!validAsmrText(row.text)||
            row.digest!==row.originalDigest||!/^[a-f0-9]{64}$/.test(String(row.digest)))throw new Error('voice ASMR 原声无效');
        }
        if(hasAsmr){
          if(db.prepare(`SELECT 1 FROM voice_asmr_candidates GROUP BY sample_id HAVING count(DISTINCT bucket)>1
            UNION ALL SELECT 1 FROM voice_asmr_candidates GROUP BY voice_id,bucket HAVING count(DISTINCT sample_id)>1
            LIMIT 1`).get())throw new Error('voice ASMR 候选归属冲突');
          const rows=db.prepare(`SELECT c.voice_id AS voiceId,c.sample_id AS sampleId,s.voice_id AS owner,r.language AS sourceLanguage,
            c.bucket,c.candidate_index AS candidateIndex,c.audio_digest AS audioDigest,
            c.prompt_text AS promptText,c.last_instruct AS lastInstruct
            FROM voice_asmr_candidates c LEFT JOIN voice_packs p ON p.id=c.voice_id
            LEFT JOIN voice_library_samples s ON s.id=c.sample_id AND p.id IS NOT NULL
            LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=1`).iterate();
          for(const row of rows as Iterable<AsmrCandidate & {voiceId:string;sampleId:string;owner:string;sourceLanguage:string}>){
            if(row.sourceLanguage!=='zh-CN'||row.owner!==row.voiceId||!asmrProfileId.test(row.voiceId)||!asmrSampleId.test(row.sampleId)||!validAsmrCandidate(row))
              throw new Error('voice ASMR 候选来源无效');
          }
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('voice library foreign key 不完整');
        if (db.prepare(`WITH pins AS MATERIALIZED (${referencePinsSql(db)})
          SELECT 1 FROM voice_library_samples s
          LEFT JOIN voice_packs p ON p.id=s.voice_id LEFT JOIN voice_library_drafts d ON d.id=s.voice_id
          LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
          WHERE (p.id IS NULL AND d.id IS NULL AND NOT EXISTS(
            SELECT 1 FROM pins m
            JOIN voice_library_sample_revisions pinned ON pinned.sample_id=m.sample_id AND pinned.revision=m.revision
            WHERE m.sample_id=s.id AND m.voice_id=s.voice_id AND m.audio_digest=pinned.audio_digest
              AND NOT EXISTS(SELECT 1 FROM voice_library_defaults live WHERE live.sample_id=s.id)
          )) OR (p.id IS NOT NULL AND d.id IS NOT NULL) OR r.sample_id IS NULL
          UNION ALL
          SELECT 1 FROM pins m
          LEFT JOIN voice_library_samples s ON s.id=m.sample_id AND s.voice_id=m.voice_id
          LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=m.revision
          WHERE m.sample_id NOT GLOB 'legacy_*' AND (r.sample_id IS NULL OR r.audio_digest IS NOT m.audio_digest)
          LIMIT 1`).get())
          throw new Error('voice library 样本引用无效');
        if (db.prepare(`SELECT 1 FROM voice_library_defaults d LEFT JOIN voice_library_samples s ON s.id=d.sample_id
          LEFT JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
          WHERE s.id IS NULL OR s.voice_id<>d.voice_id OR (s.voice_id GLOB 'voice_asmr_*' AND r.language IS NOT 'zh-CN') OR r.status NOT IN ('ready','trial') LIMIT 1`).get())
          throw new Error('voice library 默认样本无效');
        if (db.prepare('SELECT 1 FROM voice_library_drafts d JOIN voice_packs p ON p.id=d.id LIMIT 1').get())
          throw new Error('voice library 角色重复');
      }
      if (version >= 7) {verifyCandidateSources(db);verifyRenderV8Bindings(db);}
      if (version >= 8) verifyTrialSources(db);
      if (version >= 9) {
        verifyReferenceFeedback(db);verifyRenderV10Snapshots(db);verifyVoicePlaybackTimelines(db);
      }
      if (version >= 10) verifyReadingCache(db);
      return;
    }
    if (applicationId === WORLDBOOK_REPAIR_APPLICATION_ID) {
      inspectWorldbookRepairSchema(db);
      return;
    }
    if (applicationId === STYLE_COMPILE_JOB_APPLICATION_ID) {
      if (version !== 4 && version !== STYLE_COMPILE_JOB_SCHEMA_VERSION) {
        throw new Error('style compile job schema 不是受支持版本');
      }
      // Legacy upgrades append columns; identical closed column sets need not share physical order.
      const exact = version === 4 ? STYLE_COMPILE_JOB_LEGACY_EXACT_COLUMNS : STYLE_COMPILE_JOB_EXACT_COLUMNS;
      inspectExactSchema(db, exact, 'style compile job', false);
      const schema = db.prepare('SELECT id,version FROM style_compile_job_schema LIMIT 2').all();
      if (schema.length !== 1 || schema[0]?.id !== 1 || schema[0]?.version !== version) {
        throw new Error('style compile job schema 元数据不匹配');
      }
      return;
    }
    if (applicationId === TURN_JOB_APPLICATION_ID) {
      if (version !== TURN_JOB_SCHEMA_VERSION) throw new Error('turn job schema 不是当前版本');
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name));
      const operation = ['turn_operation_budget_v3','turn_operation_attempt_v3','turn_operation_hold_v3'];
      if (operation.some(name => tables.has(name)) && !operation.every(name => tables.has(name))) throw new Error('turn operation schema 不完整');
      const deepseek = ['deepseek_rmb_run_v1','deepseek_rmb_attempt_v1'];
      if (deepseek.some(name => tables.has(name)) && !deepseek.every(name => tables.has(name))) throw new Error('deepseek rmb schema 不完整');
      const optional = Object.fromEntries(Object.entries(TURN_JOB_OPTIONAL_COLUMNS).filter(([name]) => tables.has(name)));
      inspectExactSchema(db, { ...TURN_JOB_EXACT_COLUMNS, ...optional }, 'turn job');
      const publicationTriggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('character_publication_mode','session_lifecycle_claim') ORDER BY name").all().map(row => row.name);
      if (JSON.stringify(publicationTriggers) !== JSON.stringify(['character_publication_mode_no_delete','character_publication_mode_no_downgrade']))
        throw new Error('turn job publication trigger 集合无效');
      for (const [kind,name,sql] of [
        ['table','session_lifecycle_claim', `CREATE TABLE session_lifecycle_claim (claim_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
          owner_id TEXT NOT NULL, created_at TEXT NOT NULL)`],
        ['table','character_publication_mode', `CREATE TABLE character_publication_mode (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL
          CHECK(mode IN ('preview-only','publication-required')))`],
        ['trigger','character_publication_mode_no_downgrade', `CREATE TRIGGER character_publication_mode_no_downgrade BEFORE UPDATE ON character_publication_mode
          WHEN OLD.mode='publication-required' AND NEW.mode<>'publication-required'
          BEGIN SELECT RAISE(ABORT,'character-publication-mode-downgrade'); END`],
        ['trigger','character_publication_mode_no_delete', `CREATE TRIGGER character_publication_mode_no_delete BEFORE DELETE ON character_publication_mode
          BEGIN SELECT RAISE(ABORT,'character-publication-mode-delete'); END`],
      ] as const) {
        const row = db.prepare('SELECT sql FROM sqlite_master WHERE type=? AND name=?').get(kind,name);
        const norm = (value: string) => {
          let quoted = false, out = '';
          for (let i=0; i<value.length; i++) { const ch=value[i]!;
            if (ch === "'") { out+=ch; if (quoted && value[i+1] === "'") out+=value[++i]; else quoted=!quoted; }
            else if (quoted) out+=ch; else if (!/\s/u.test(ch)) out+=ch.toLowerCase(); }
          return out;
        };
        if (typeof row?.sql !== 'string' || norm(row.sql) !== norm(sql)) throw new Error('turn job publication trigger 无效');
      }
      if (tables.has('turn_private_checkpoint_v1')) {
        assertDurableCheckpointSchema(db);
      }
      if (tables.has('deepseek_rmb_run_v1')) assertDeepseekRmbBudgetSchema(db);
      return;
    }
    if (applicationId === CHARACTER_LEARNING_APPLICATION_ID) {
      if (component.sourceRelativePath.replace(/\\/gu, '/').toLowerCase() !== CHARACTER_LEARNING_DB_FILE)
        throw new Error('character learning 数据库路径不匹配');
      inspectCharacterLearningSchema(db);
      return;
    }
    if (applicationId === MAINTENANCE_JOB_APPLICATION_ID) {
      if (![4, 5, 6, 7, MAINTENANCE_JOB_SCHEMA_VERSION].includes(version)) throw new Error('maintenance job schema 不是受支持版本');
      const hasSkillOutbox = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE);
      const hasDirectProposal = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE);
      const hasSummarySource = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?')
        .get(MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE);
      inspectExactSchema(db, {
        ...(version === 4 ? MAINTENANCE_JOB_V4_EXACT_COLUMNS
          : version === 5 ? MAINTENANCE_JOB_V5_EXACT_COLUMNS
            : version === 6 ? MAINTENANCE_JOB_V6_EXACT_COLUMNS
              : version === 7 ? MAINTENANCE_JOB_V7_EXACT_COLUMNS
                : MAINTENANCE_JOB_EXACT_COLUMNS),
        ...(hasSkillOutbox ? {
          [MAINTENANCE_MEMORY_SKILL_OUTBOX_TABLE]: MAINTENANCE_MEMORY_SKILL_OUTBOX_COLUMNS,
        } : {}),
        ...(hasDirectProposal ? {
          [MAINTENANCE_MEMORY_DIRECT_PROPOSAL_TABLE]: MAINTENANCE_MEMORY_DIRECT_PROPOSAL_COLUMNS,
        } : {}),
        ...(hasSummarySource ? {
          [MAINTENANCE_SUMMARY_SKILL_SOURCE_TABLE]: MAINTENANCE_SUMMARY_SKILL_SOURCE_COLUMNS,
        } : {}),
      }, 'maintenance job');
      if (hasDirectProposal) inspectMaintenanceMemoryDirectProposalSchema(db);
      if (hasSummarySource) inspectMaintenanceSummarySkillSourceSchema(db);
      if (version === MAINTENANCE_JOB_SCHEMA_VERSION) {
        inspectMaintenanceProductionRouteReceiptSchema(db);
      }
      return;
    }
    if (applicationId === INTERACTIVE_LEDGER_APPLICATION_ID) {
      if (version !== INTERACTIVE_LEDGER_SCHEMA_VERSION) throw new Error('interactive ledger schema 不是当前版本');
      inspectExactSchema(db, INTERACTIVE_LEDGER_EXACT_COLUMNS, 'interactive ledger');
      return;
    }
    if (applicationId === MODEL_USAGE_APPLICATION_ID) {
      if (version !== 1 && version !== 2 && version !== MODEL_USAGE_SCHEMA_VERSION) throw new Error('model usage schema 版本不支持');
      inspectExactSchema(db, version === 1 ? MODEL_USAGE_EXACT_COLUMNS : version === 2 ? MODEL_USAGE_V2_EXACT_COLUMNS : MODEL_USAGE_V3_EXACT_COLUMNS, 'model usage');
      return;
    }
    if (applicationId === AGENT_ADMISSION_APPLICATION_ID) {
      if (version !== AGENT_ADMISSION_SCHEMA_VERSION) throw new Error('agent admission schema 不是当前版本');
      inspectExactSchema(db, AGENT_ADMISSION_EXACT_COLUMNS, 'agent admission');
      inspectAgentAdmissionAuthoritySchema(db);
      return;
    }
    if (applicationId === AGENT_LEARNING_APPLICATION_ID) {
      if (version !== AGENT_LEARNING_SCHEMA_VERSION) throw new Error('agent learning schema 不是当前版本');
      inspectExactSchema(db, AGENT_LEARNING_EXACT_COLUMNS, 'agent learning');
      return;
    }
    if (applicationId === ARC_PROJECTION_APPLICATION_ID) {
      if (version !== ARC_PROJECTION_SCHEMA_VERSION) throw new Error('arc projection schema 不是当前版本');
      inspectExactSchema(db, ARC_PROJECTION_EXACT_COLUMNS, 'arc projection');
      return;
    }
    if (applicationId === AGENT_CONTROL_APPLICATION_ID) {
      if (![12, 13, AGENT_CONTROL_SCHEMA_VERSION].includes(version)) throw new Error('agent control schema 版本不支持');
      const columns = { ...AGENT_CONTROL_EXACT_COLUMNS,
        agent_lane_authorization_window: AGENT_CONTROL_EXACT_COLUMNS.agent_lane_authorization_window!.filter(value =>
          (version >= 13 || value !== 'worldbook_conflicts') && (version >= 14 || value !== 'transient_errors')),
      };
      inspectExactSchema(db, columns, 'agent control');
      inspectAgentControlAuthoritySchema(db);
      inspectAgentLaneOperatorOverrideSchema(db);
      return;
    }
    if (applicationId === AGENT_CLOSURE_APPLICATION_ID) {
      if (version !== 1 && version !== AGENT_CLOSURE_SCHEMA_VERSION) throw new Error('agent closure schema 版本不支持');
      const columns = version === 1 ? Object.fromEntries(Object.entries(AGENT_CLOSURE_EXACT_COLUMNS)
        .map(([table, fields]) => [table, fields.filter((field) => field !== 'skill_attribution_json')]))
        : AGENT_CLOSURE_EXACT_COLUMNS;
      inspectExactSchema(db, columns, 'agent closure');
      const foreignKeys = db.prepare('PRAGMA foreign_key_list(agent_closure_event)')
        .all() as Array<Record<string, unknown>>;
      if (foreignKeys.length !== 1
        || foreignKeys[0]?.table !== 'agent_closure_run'
        || foreignKeys[0]?.from !== 'operation_id'
        || foreignKeys[0]?.to !== 'operation_id'
        || String(foreignKeys[0]?.on_delete).toUpperCase() !== 'CASCADE') {
        throw new Error('agent closure foreign key 不匹配');
      }
      return;
    }
    if (applicationId === DIRECTOR_CREATIVE_APPLICATION_ID) {
        inspectDirectorCreativeSchema(db);
        return;
    }
    if (applicationId === ART_APPLICATION_ID) {
        inspectArtSchema(db);
        return;
    }
    if (applicationId === SCREENPLAY_APPLICATION_ID) return;
    if (applicationId === AGENT_EVIDENCE_APPLICATION_ID) {
        // The ledger owns its append-only checks and deletion fences, not just column names.
        inspectAgentEvidenceSchema(db);
        return;
    }
    if (applicationId === AGENT_SKILL_CANDIDATE_APPLICATION_ID) {
        inspectAgentSkillCandidateSchema(db);
        return;
    }
    throw new Error('control-db application_id 不匹配');
  }
  if (component.role === 'auth-db') {
    if (applicationId !== AUTH_DB_APPLICATION_ID) throw new Error('auth application_id 不匹配');
    if (version !== AUTH_SCHEMA_VERSION) throw new Error('auth schema 不是当前版本');
    const exactness = inspectAuthSchemaExactness(db);
    if (!exactness.ok) throw new Error('auth schema 不精确：' + exactness.detail);
    return;
  }
  throw new Error('SQLite adapter 只接受数据库 role');
}

/**
 * Prove that a frozen v16 artifact can be taken over by the current Session
 * owner without mutating the artifact itself. Column checks cannot cover every
 * SQLite object collision or virtual-table restriction exercised by real DDL.
 */
function probeSessionPredecessorOwnerMigration(sourcePath: string): void {
  let probeRoot: string | undefined;
  let migrated: MemoryDb | undefined;
  let primaryError: unknown;
  try {
    probeRoot = mkdtempSync(join(tmpdir(), 'jg-session-v16-owner-probe-'));
    const probePath = join(probeRoot, 'session.db');
    copyFileSync(sourcePath, probePath);
    // copyFile preserves a read-only source mode on Windows. The probe is an
    // isolated disposable owner candidate, so make only that copy writable.
    chmodSync(probePath, 0o600);
    migrated = new MemoryDb({ path: probePath });
    if (migrated.userVersion() !== SESSION_SCHEMA_VERSION) {
      throw new Error('session v16 owner probe 未迁移到当前版本');
    }
    inspectSessionAuthoritySchema(migrated.db);
  } catch (error) {
    primaryError = error;
  }

  // Close before recursive cleanup so Windows never retains the probe file.
  if (migrated?.db.isOpen) {
    try { migrated.close(); } catch (error) { primaryError ??= error; }
  }
  if (probeRoot !== undefined) {
    try { rmSync(probeRoot, { recursive: true, force: true }); } catch (error) {
      primaryError ??= error;
    }
  }
  if (primaryError !== undefined) throw primaryError;
}

/** 对已落盘的恢复/快照 SQLite 单文件执行只读完整性与角色结构验证。 */
export function verifySnapshotSqliteFile(
  component: SnapshotComponentPlan,
  path: string,
): void {
  const absolute = resolve(path);
  const stats = lstatSync(absolute);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 校验目标必须是普通文件');
  }
  if (existsSync(absolute + '-wal') || existsSync(absolute + '-shm')) {
    throw new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 校验目标不得携带 WAL/SHM');
  }
  const db = new DatabaseSync(absolute, { readOnly: true });
  try {
    if (!integrityOk(db)) throw new Error('SQLite 副本 integrity_check 非 ok');
    inspectRole(db, component);
  } catch (cause) {
    throw cause instanceof SnapshotCoordinatorError
      ? cause
      : new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 单文件完整性/结构校验失败', { cause });
  } finally {
    db.close();
  }
  if (component.role === 'session-db'
    && (component.schemaVersion === SESSION_STORAGE_PREDECESSOR_VERSION || component.schemaVersion === SESSION_V17_PREDECESSOR_VERSION)) {
    try {
      probeSessionPredecessorOwnerMigration(absolute);
    } catch (cause) {
      throw new SnapshotCoordinatorError(
        'snapshot-invalid',
        'Session 旧版本副本无法由当前 owner 完整迁移',
        { cause },
      );
    }
  }
}

function sqlString(value: string): string {
  return "'" + value.replace(/\\/g, '/').replace(/'/g, "''") + "'";
}

function cleanupOutput(destinationPath: string): void {
  rmSync(destinationPath, { force: true });
  rmSync(destinationPath + '-wal', { force: true });
  rmSync(destinationPath + '-shm', { force: true });
}

/** Snapshot copies are recovery artifacts, never reusable authorization windows. Source stays read-only. */
function sealStylePilotBudgetSnapshot(component: SnapshotComponentPlan, destinationPath: string): void {
    if (component.role !== 'control-db') return;
    const copy = new DatabaseSync(destinationPath);
    try {
        if (pragmaInteger(copy, 'application_id') !== STYLE_COMPILE_JOB_APPLICATION_ID) return;
        if (pragmaInteger(copy, 'user_version') !== STYLE_COMPILE_JOB_SCHEMA_VERSION) return;
        copy.exec('UPDATE style_compile_pilot_budget SET halted=1');
        if (copy.prepare('SELECT 1 FROM style_compile_pilot_budget WHERE halted IS NOT 1 LIMIT 1').get()) {
            throw new Error('style compile pilot snapshot seal failed');
        }
    } finally {
        copy.close();
    }
}

export class SqliteOnlineSnapshotAdapter implements SnapshotSqliteCaptureAdapter {
  captureOnline(input: {
    component: SnapshotComponentPlan;
    sourcePath: string;
    destinationPath: string;
  }): void {
    const sourcePath = resolve(input.sourcePath);
    const destinationPath = resolve(input.destinationPath);
    if (sourcePath === destinationPath) {
      throw new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 来源与目标路径非法');
    }
    const sourceStats = lstatSync(sourcePath);
    if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
      throw new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 来源必须是普通文件');
    }
    for (const path of [destinationPath, destinationPath + '-wal', destinationPath + '-shm']) {
      if (existsSync(path)) {
        throw new SnapshotCoordinatorError('snapshot-conflict', 'SQLite capture 目标或旁文件已存在');
      }
    }
    if (input.component.captureMode !== 'sqlite-online') {
      throw new SnapshotCoordinatorError('snapshot-invalid', 'SQLite adapter 拒绝非 sqlite-online 组件');
    }

    let source: DatabaseSync | undefined;
    try {
      source = new DatabaseSync(sourcePath, { readOnly: true });
      source.exec('PRAGMA busy_timeout = 250; VACUUM INTO ' + sqlString(destinationPath));
      source.close();
      source = undefined;

      if (existsSync(destinationPath + '-wal') || existsSync(destinationPath + '-shm')) {
        throw new Error('SQLite 在线副本产生 WAL/SHM 旁文件');
      }
      const outputStats = lstatSync(destinationPath);
      if (!outputStats.isFile() || outputStats.isSymbolicLink()) throw new Error('SQLite 在线副本不是普通文件');
      verifySnapshotSqliteFile(input.component, destinationPath);
      sealStylePilotBudgetSnapshot(input.component, destinationPath);
      verifySnapshotSqliteFile(input.component, destinationPath);
    } catch (cause) {
      try { source?.close(); } catch { /* 保留原始错误。 */ }
      cleanupOutput(destinationPath);
      throw cause instanceof SnapshotCoordinatorError
        ? cause
        : new SnapshotCoordinatorError('snapshot-invalid', 'SQLite 在线 capture/校验失败', { cause });
    }
  }
}

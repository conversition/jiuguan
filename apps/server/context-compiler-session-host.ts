import type { SessionArgs, ChatSession } from '../../packages/session/public/session.ts';
import type { ChatCompletionClient } from '../../packages/proxy/public/client.ts';
import type { ModelRuntimeProfile } from '../../packages/prompt/public/model-runtime-profile.ts';
import { sha256Digest } from '../../packages/memory/public/learning-outbox.ts';
import { CONTEXT_COMPILER_POLICY_VERSION, ContextCapsuleCache, buildContextCompilerModelRequest,
  buildContextCompilerRepairRequest, contextCompilerSourceDigest, parseContextCapsule, deduplicateOversizedContextCapsule, partitionContextCompilerSources }
  from '../../packages/harness/context-compiler.ts';
import { planContextCompilerBatches } from '../../packages/harness/context-compiler-batch.ts';
import { CONTEXT_COMPILER_INPUT_VERSION, parseContextCompilerInput, contextCompilerInputManifest }
  from '../../packages/agent-policy/public/context-compiler-input.ts';
import { admissionLimitsFromBudgetProfile, admissionLimitsFromGatewayBudgetProfileV3, agentToolSetDigest }
  from '../../packages/agent-policy/public/admission.ts';
import { agentBudgetProfileDigest, AGENT_GATEWAY_BUDGET_PROFILE_V3, normalizeAgentGatewayBudgetProfileV3,
  agentGatewayBudgetProfileDigestV3 } from '../../packages/agent-policy/public/budget-profile.ts';
import { createContextCompilerSkillLiveCall, createContextCompilerSkillLiveRecoveryCall } from './skill-hub/context-compiler-live.ts';
import { createContextCompilerSkillLiveBatchCall } from './skill-hub/context-compiler-batch-live.ts';
import { agentSkillLiveEnabled } from './skill-hub/live-request.ts';
import { createForegroundSkillHostAuthority } from './skill-hub/foreground-host-authority.ts';
import { parseContextCompilerRuntimeConfig, contextCompilerMaxRepairs, type ContextCompilerRuntimeConfig } from './context-compiler-runtime-config.ts';
import { contextCompilerFailureDiagnostic } from './context-compiler-failure.ts';
import { AdmittedModelGateway, estimateAdmittedRequestInputTokens, type AdmittedModelLeaseAudit } from './admitted-model-gateway.ts';
import type { AdmissionTicketBroker, AgentAdmissionLease } from './agent-admission-broker.ts';
import type { AgentClosureRecorder } from './agent-closure-recorder.ts';
import type { configuredModelUsageCostEstimator } from './model-usage-client.ts';
import type { createTurnOperationHost } from './turn-operation-host.ts';

type Selection = { readonly providerId: string; readonly model: string };
type Admission = NonNullable<SessionArgs['agentAdmission']>;
type CompilerCallbacks = Required<Pick<Admission, 'contextCompilerRequired' | 'contextCompilerSkillRequired' | 'compileContext'
  | 'prepareContextConsumption' | 'assertContextCompilerSkillCurrent' | 'observeContextConsumption'>>;

/** The live server owns these authorities and supplies the exact same objects to the isolated runtime. */
export interface ContextCompilerSessionDependencies {
  readonly env: NodeJS.ProcessEnv;
  readonly CONTEXT_CAPSULE_CACHE: ContextCapsuleCache;
  readonly AGENT_ADMISSION_BROKER: AdmissionTicketBroker;
  readonly AGENT_CLOSURE_STORE: object | null;
  readonly AGENT_CLOSURE_RECORDER: AgentClosureRecorder | null;
  readonly MODEL_USAGE_COST: NonNullable<ReturnType<typeof configuredModelUsageCostEstimator>>;
  readonly SKILL_CONSUMPTION_SCHEDULER: { schedule(id: string): void } | null;
  readonly sessions: ReadonlyMap<string, ChatSession>;
  readonly sessionDeletionAdmissionOpen: (id: string) => boolean;
  readonly agentModelBinding: () => { selection: Selection; client: ChatCompletionClient };
  readonly modelRuntimeProfileFor: (selection: Selection, client: ChatCompletionClient) => ModelRuntimeProfile;
  readonly contextCompilerRuntimeAllows: (config: ContextCompilerRuntimeConfig, sessionId: string) => boolean;
  readonly operationHost: () => ReturnType<typeof createTurnOperationHost> | undefined;
  readonly turnOperationClientForServer: (sessionId: string, runId: string | undefined,
    phase: 'compiler', client: ChatCompletionClient) => ChatCompletionClient;
  readonly foregroundSkillHostForSession: (sessionId: string, session: ChatSession,
    readEligibility: Parameters<typeof createForegroundSkillHostAuthority>[0]['readEligibility']) => ReturnType<typeof createForegroundSkillHostAuthority>;
  readonly arbitratedAgentClient: (client: ChatCompletionClient, selection: Selection, entry: 'context-compiler') => ChatCompletionClient;
  readonly recordAgentRuntimeLease: (entry: AdmittedModelLeaseAudit) => void;
  readonly parseContextCompilerRuntimeConfig: typeof parseContextCompilerRuntimeConfig;
  readonly partitionContextCompilerSources: typeof partitionContextCompilerSources;
  readonly createContextCompilerSkillLiveCall: typeof createContextCompilerSkillLiveCall;
}

/** Compiler request and its consumption proof share one exact-session state. */
export function createContextCompilerSessionHost(deps: ContextCompilerSessionDependencies, rawSessionId: string): CompilerCallbacks {
  const { CONTEXT_CAPSULE_CACHE, AGENT_ADMISSION_BROKER,
    AGENT_CLOSURE_STORE, AGENT_CLOSURE_RECORDER, MODEL_USAGE_COST, SKILL_CONSUMPTION_SCHEDULER, sessions,
    sessionDeletionAdmissionOpen, agentModelBinding, modelRuntimeProfileFor, contextCompilerRuntimeAllows,
    turnOperationClientForServer, foregroundSkillHostForSession, arbitratedAgentClient,
    recordAgentRuntimeLease, parseContextCompilerRuntimeConfig,
    partitionContextCompilerSources, createContextCompilerSkillLiveCall } = deps;
  let pendingContextSkill: ReturnType<typeof createContextCompilerSkillLiveCall> | ReturnType<typeof createContextCompilerSkillLiveRecoveryCall>
    | ReturnType<typeof createContextCompilerSkillLiveBatchCall> | null = null;
  let pendingContextSkillCurrent: (() => void) | null = null;
  return {
      contextCompilerRequired: () => {
        try { return contextCompilerRuntimeAllows(parseContextCompilerRuntimeConfig(deps.env), rawSessionId); }
        catch { throw new Error('context-compiler-skill-runtime-invalid'); }
      },
      contextCompilerSkillRequired: () => {
        if (!agentSkillLiveEnabled(deps.env)) return false;
        try { return contextCompilerRuntimeAllows(parseContextCompilerRuntimeConfig(deps.env), rawSessionId); }
        catch { throw new Error('context-compiler-skill-runtime-invalid'); }
      },
      compileContext: async (input) => {
        pendingContextSkill = null;
        pendingContextSkillCurrent = null;
        const skillLive = agentSkillLiveEnabled(deps.env);
        try {
          if (!contextCompilerRuntimeAllows(parseContextCompilerRuntimeConfig(deps.env), rawSessionId)) return null;
        } catch {
          throw new Error('context-compiler-skill-runtime-invalid');
        }
        // The callback is bound to one Session. An allowlist with several
        // sessions is not authority to compile one session's input as another.
        if (input.rawSessionId !== rawSessionId) {
          throw new Error('context-compiler-skill-source-invalid');
        }
        if (skillLive && !AGENT_CLOSURE_STORE) {
          throw new Error('context-compiler-skill-unavailable');
        }
        let live;
        let provider: Selection;
        let client: ChatCompletionClient;
        try {
          ({ selection: provider, client } = agentModelBinding());
        } catch {
          throw new Error('context-compiler-skill-model-unavailable');
        }
        try {
          live = parseContextCompilerRuntimeConfig(
            deps.env,
            modelRuntimeProfileFor(provider, client),
          );
        } catch {
          throw new Error('context-compiler-skill-runtime-invalid');
        }
        if (!contextCompilerRuntimeAllows(live, input.rawSessionId)
          || !live.budgetProfile || input.runId === 'missing-run') {
          throw new Error('context-compiler-skill-admission-denied');
        }
        const operationHost = deps.operationHost();
        const operationActive = Boolean(operationHost?.hasRun(input.runId));
        const recovery = operationActive;
        if (recovery && !skillLive) throw new Error('context-compiler-skill-live-required');
        const policyVersion = recovery ? 'p14-q9r-context-compiler-v2' : CONTEXT_COMPILER_POLICY_VERSION;
        const compilerBudget = recovery ? operationHost!.compilerBudget(input.runId) : null;
        // 有界循环的物理前提：1 次生成 + N 次修复都必须在父 operation 里预先预留过。
        // 原来写死 `< 2`，等于把循环长度钉死成 1 次修复，改 JG_CONTEXT_COMPILER_MAX_REPAIRS 也没用。
        const requiredCompilerCalls = 1 + contextCompilerMaxRepairs(deps.env);
        if (compilerBudget && compilerBudget.hold.calls < requiredCompilerCalls)
          throw new Error('context-compiler-repair-budget-unavailable');
        // 网关调用上限必须覆盖双批最坏情况（2 次生成 + N 次修复 + 1 次合并），
        // 原来写死 4，双批在 N=2 时需要 5 次，会被这一层悄悄挡回。
        // 必须判空后再取值：非 null 断言写在条件分支外会直接抛 TypeError。
        const recoveryCallCeiling = compilerBudget
          ? Math.min(requiredCompilerCalls + 2, compilerBudget.hold.calls)
          : 0;
        const recoveryProfile = compilerBudget ? normalizeAgentGatewayBudgetProfileV3({
          version: AGENT_GATEWAY_BUDGET_PROFILE_V3, lane: 'interactive', maxModelCalls: recoveryCallCeiling, maxToolCalls: 0,
          agentInputBudgetTokens: Math.min(compilerBudget.hold.inputTokens, live.budgetProfile.agentInputBudgetTokens * recoveryCallCeiling),
          agentOutputBudgetTokens: Math.min(compilerBudget.hold.outputTokens, live.budgetProfile.agentOutputBudgetTokens * recoveryCallCeiling),
          maxCostMicrousd: Math.min(compilerBudget.hold.costMicrousd, live.budgetProfile.maxCostMicrousd * recoveryCallCeiling),
          maxWallMs: live.budgetProfile.maxWallMs,
          providerContextWindowTokens: compilerBudget.binding.contextWindowTokens,
          maxRequestInputTokens: Math.min(live.budgetProfile.agentInputBudgetTokens, compilerBudget.binding.maxRequestInputTokens,
            compilerBudget.hold.inputTokens),
          maxRequestOutputTokens: Math.min(live.budgetProfile.agentOutputBudgetTokens, compilerBudget.binding.maxRequestOutputTokens,
            compilerBudget.hold.outputTokens),
          requestSafetyMarginTokens: compilerBudget.binding.requestSafetyMarginTokens,
        }) : null;
        const compilerInputLimit = recoveryProfile?.maxRequestInputTokens ?? live.budgetProfile.agentInputBudgetTokens;
        const compilerOutputLimit = recoveryProfile?.maxRequestOutputTokens ?? live.budgetProfile.agentOutputBudgetTokens;
        const baseProfileDigest = agentBudgetProfileDigest(live.budgetProfile);
        const profileDigest = recoveryProfile ? agentGatewayBudgetProfileDigestV3(recoveryProfile) : baseProfileDigest;
        let pendingAudit: AdmittedModelLeaseAudit | undefined;
        let failureStage: 'preparation' | 'gateway' | 'validation' | 'receipt' = 'preparation';
        let gatewayCallsStarted = 0;
        let responsesReceived = 0;
        let finishReason: string | null = null;
        const recordResponseDiagnostic = (response: { finishReason?: string | null }) => {
          responsesReceived++;
          finishReason = ['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(response.finishReason ?? '')
            ? response.finishReason! : 'unknown';
        };
        const execution = { mode: recovery ? 'operation-v3' : 'legacy-single-call', recoveryEnabled: recovery,
          policyVersion, maxModelCalls: recoveryProfile?.maxModelCalls ?? live.budgetProfile.maxModelCalls,
          maxWallMs: recoveryProfile?.maxWallMs ?? live.budgetProfile.maxWallMs,
          recoveryUnavailableReason: recovery ? null : !operationHost ? 'operation-host-unavailable' : 'operation-run-not-active',
          capacityRecovery: recovery ? 'bounded-one-attempt' : 'unavailable',
          localCapacityRecovery: recovery ? 'unavailable' : 'exact-duplicate-removal' };
        console.info('[context-compiler-mode]', JSON.stringify(execution));
        let preflightCapacityFailure: ReturnType<typeof contextCompilerFailureDiagnostic> | undefined;
        let auditRecorded = false;
        const recordPendingAudit = () => {
          if (!pendingAudit || auditRecorded) return false;
          auditRecorded = true;
          try { recordAgentRuntimeLease(pendingAudit); }
          catch { throw new Error('context-compiler-skill-audit-failed'); }
          return true;
        };
        let closureIdentity: {
          rawSessionId: string;
          runId: string;
          sourceRevision: string;
          sourceDigest: string;
          executionClass: 'operational-replay' | 'fixture';
          policyVersion?: 'p14-q9r-context-compiler-v1' | 'p14-q9r-context-compiler-v2';
        } | null = null;
        try {
          const capturedInput = parseContextCompilerInput({ version: CONTEXT_COMPILER_INPUT_VERSION,
            sources: input.sources, targetTokens: input.targetTokens });
          const sourceDigest = contextCompilerSourceDigest(capturedInput.sources);
          const sourceManifest = skillLive ? contextCompilerInputManifest(capturedInput) : null;
          closureIdentity = {
            rawSessionId: input.rawSessionId,
            runId: input.runId,
            sourceRevision: input.sourceRevision,
            sourceDigest,
            ...(recovery ? { policyVersion: 'p14-q9r-context-compiler-v2' as const } : {}),
            // Keep its closure in the non-production class until independently witnessed.
            executionClass: 'operational-replay',
          };
          AGENT_CLOSURE_RECORDER?.beginContextCompiler(closureIdentity);
          // Live attribution is per physical call. Until an attribution-aware cache is added,
          // it neither consumes nor populates the legacy (source-only) cache.
          const cached = skillLive || recovery ? null : CONTEXT_CAPSULE_CACHE.get(sourceDigest, capturedInput.targetTokens);
          if (cached) {
            AGENT_CLOSURE_RECORDER?.completeContextCompiler({
              ...closureIdentity,
              capsuleDigest: sha256Digest(JSON.stringify(cached)),
              cached: true,
            });
            return cached;
          }

          // One Provider call is the hard ceiling. Once enabled for this session,
          // oversized input fails instead of silently changing the execution path.
          const maxSourceTokens = Math.max(256, compilerInputLimit - 1_500);
          const batchPlan = recovery ? planContextCompilerBatches({ sources: capturedInput.sources,
            targetTokens: capturedInput.targetTokens, maxSourceTokens }) : null;
          const batches = batchPlan?.batches ?? partitionContextCompilerSources(capturedInput.sources, maxSourceTokens);
          if (!recovery && batches.length !== 1) {
            AGENT_CLOSURE_RECORDER?.failContextCompiler(closureIdentity, 'context-compiler-multi-batch');
            throw new Error('context-compiler-skill-input-budget-exhausted');
          }
          // 双批要多一次 compile 和一次 merge：2 次生成 + N 次修复 + 1 次合并。
          if (recovery && batches.length === 2 && compilerBudget!.hold.calls < requiredCompilerCalls + 2)
            throw new Error('context-compiler-repair-budget-unavailable');
          const compiled = buildContextCompilerModelRequest({
            sources: batches[0]!,
            targetTokens: capturedInput.targetTokens,
            maxInputTokens: compilerInputLimit,
            maxOutputTokens: compilerOutputLimit,
          });
          const tools: Record<string, unknown>[] = [];
          const session = sessions.get(rawSessionId);
          const recoveryTurn = recovery ? session?.readAgentSkillTurnContext(input.runId) : null;
          const assertRecoveryCurrent = () => {
            if (!recovery) return;
            operationHost!.assertCurrent(input.runId);
            const current = session?.readAgentSkillTurnContext(input.runId);
            if (input.signal?.aborted || !session || sessions.get(rawSessionId) !== session
              || !sessionDeletionAdmissionOpen(rawSessionId) || !recoveryTurn || !current
              || recoveryTurn.sessionId !== input.ticketSessionId || recoveryTurn.sourceRevision !== input.sourceRevision
              || current.sessionId !== recoveryTurn.sessionId || current.sourceRevision !== recoveryTurn.sourceRevision
              || current.contentMode !== recoveryTurn.contentMode || current.assetRevision !== recoveryTurn.assetRevision
              || current.worldbookSourceRevision !== recoveryTurn.worldbookSourceRevision)
              throw new Error('context-compiler-skill-source-stale');
          };
          assertRecoveryCurrent();
          if (skillLive && !session) throw new Error('context-compiler-skill-session-unavailable');
          const skillHost = skillLive && session ? foregroundSkillHostForSession(rawSessionId, session, (lease) => {
            const current = parseContextCompilerRuntimeConfig(deps.env, modelRuntimeProfileFor(provider, client));
            if (recovery) operationHost!.assertCurrent(input.runId);
            return { revision: sha256Digest(JSON.stringify(current.budgetProfile)),
              allowed: contextCompilerRuntimeAllows(current, rawSessionId)
                && Boolean(current.budgetProfile && agentBudgetProfileDigest(current.budgetProfile) === baseProfileDigest
                  && profileDigest === lease.budgetProfileDigest) };
          }) : null;
          const skillCall = skillLive && session ? (recovery ? createContextCompilerSkillLiveBatchCall({
            broker: AGENT_ADMISSION_BROKER,
            identity: closureIdentity, executionClass: closureIdentity.executionClass,
            authority: skillHost!.authority, sourceInput: { ...capturedInput, maxSourceTokens },
            maxInputTokens: compilerInputLimit, maxOutputTokens: compilerOutputLimit, model: provider.model,
            // 有界循环：默认 2 次修复（最多 3 次生成）。可用 JG_CONTEXT_COMPILER_MAX_REPAIRS 收窄或放宽到 0..4；
            // 每轮都从同一份回合预算里扣，不存在「多试几次就换到新额度」。
            maxRepairs: contextCompilerMaxRepairs(deps.env),
          }) : createContextCompilerSkillLiveCall({
            broker: AGENT_ADMISSION_BROKER, policyVersion,
            identity: closureIdentity, executionClass: closureIdentity.executionClass, authority: skillHost!.authority,
            sourceManifest: sourceManifest!, sourceRequest: { ...compiled.request, model: provider.model },
          })) : null;
          if (skillLive && (!skillHost || !skillCall)) throw new Error('context-compiler-skill-host-unavailable');
          let contextLease: AgentAdmissionLease | undefined;
          let permission: string | null = null;
          const assertCurrent = () => {
            if (recovery) operationHost!.assertCurrent(input.runId);
            if (!permission || !contextLease || !agentSkillLiveEnabled(deps.env) || !AGENT_CLOSURE_STORE
              || input.signal?.aborted || skillHost?.permissionSnapshot(contextLease) !== permission) {
              throw new Error('context-compiler-skill-source-stale');
            }
          };
          const gateway = new AdmittedModelGateway(AGENT_ADMISSION_BROKER,
            turnOperationClientForServer(rawSessionId, input.runId, 'compiler',
              arbitratedAgentClient(client, provider, 'context-compiler')), {
            estimateCostMicrousd: (usage, call) => MODEL_USAGE_COST(usage, call)?.costMicrousd,
            onLeaseClosed: (entry) => {
              if (!skillLive) { recordAgentRuntimeLease(entry); return; }
              if (pendingAudit || auditRecorded) throw new Error('context-compiler-skill-audit-failed');
              pendingAudit = entry;
            },
            auditRequired: true,
            ...(skillLive ? { prepareRequestRequired: true } : {}),
            ...(skillCall ? { async prepareRequest(candidate) {
              const prepared = await skillCall.prepareRequest(candidate);
              if (prepared) {
                if (recovery && candidate.request === undefined) throw new Error('context-compiler-repair-budget-unavailable');
                if (recovery && !contextLease) {
                  try {
                  const minimum = buildContextCompilerRepairRequest({ sources: batches[0]!,
                    targetTokens: capturedInput.targetTokens, maxInputTokens: compilerInputLimit, maxOutputTokens: compilerOutputLimit,
                    previousContent: '', issue: { code: 'context-capsule-json-invalid', path: '$' } }).request;
                  const first = estimateAdmittedRequestInputTokens(prepared.request);
                  const original = estimateAdmittedRequestInputTokens(candidate.request);
                  const extra = Math.max(0, first - original);
                  const minInput = estimateAdmittedRequestInputTokens(minimum) + extra;
                  const reserve = (tokens: number, messages: number) => tokens + Math.max(64, Math.ceil(tokens * 0.05)) + messages * 8;
                  const firstReserve = reserve(first, prepared.request.messages.length);
                  const repairReserve = reserve(minInput, minimum.messages.length
                    + Math.max(0, prepared.request.messages.length - candidate.request.messages.length));
                  const second = batches.length === 2 ? buildContextCompilerModelRequest({ sources: batches[1]!,
                    targetTokens: capturedInput.targetTokens, maxInputTokens: compilerInputLimit, maxOutputTokens: compilerOutputLimit }).request : null;
                  const secondInput = second ? estimateAdmittedRequestInputTokens(second) + extra : 0;
                  const secondReserve = second ? reserve(secondInput, second.messages.length
                    + Math.max(0, prepared.request.messages.length - candidate.request.messages.length)) : 0;
                  // The exact merge depends on validated batch responses; this is a lower bound
                  // only. The actual merge is independently checked before its own dispatch.
                  const mergeMinimum = second ? extra + 64 : 0;
                  const mergeReserve = second ? reserve(mergeMinimum, prepared.request.messages.length) : 0;
                  // 输出预留必须按真实最坏调用数算：单批 1+N，双批 2+N+1（两次生成 + N 次修复 + 一次合并）。
                  // 原来写死 4，N=2 时双批要 5 次，预留不够会在 dispatch 时被预算打回。
                  const callCount = second ? requiredCompilerCalls + 2 : requiredCompilerCalls;
                  const perOutput = candidate.request.max_tokens!;
                  const output = perOutput * callCount;
                  const cost = (inputTokens: number) => Number((BigInt(inputTokens) * BigInt(compilerBudget!.binding.inputMicrousdPerMillionTokens)
                    + BigInt(perOutput) * BigInt(compilerBudget!.binding.outputMicrousdPerMillionTokens) + 999_999n) / 1_000_000n);
                  if (minInput > recoveryProfile!.maxRequestInputTokens
                    || minInput + perOutput + recoveryProfile!.requestSafetyMarginTokens > recoveryProfile!.providerContextWindowTokens
                    || firstReserve + repairReserve + secondReserve + mergeReserve > compilerBudget!.hold.inputTokens || output > compilerBudget!.hold.outputTokens
                    || cost(firstReserve) + cost(repairReserve) + (second ? cost(secondReserve) + cost(mergeReserve) : 0) > compilerBudget!.hold.costMicrousd
                    || first + minInput + secondInput + mergeMinimum > recoveryProfile!.agentInputBudgetTokens
                    || output > recoveryProfile!.agentOutputBudgetTokens)
                    throw new Error('context-compiler-repair-budget-unavailable');
                  } catch (error) {
                    const diagnostic = contextCompilerFailureDiagnostic(error);
                    if (diagnostic.category === 'capacity') preflightCapacityFailure = diagnostic;
                    throw error;
                  }
                }
                contextLease = candidate.lease;
                permission = skillHost!.permissionSnapshot(contextLease);
                assertCurrent();
              }
              return prepared;
            }, authorizeDispatch: skillHost!.authorizeDispatch } : {}),
          });
          const ticket = AGENT_ADMISSION_BROKER.issue({
            runId: input.runId,
            parentRunId: input.runId,
            sessionId: input.ticketSessionId,
            sourceRevision: input.sourceRevision,
            lane: 'interactive',
            taskKind: 'context_compiler',
            policyVersion,
            modelId: provider.model,
            budgetProfileDigest: profileDigest,
            toolSetDigest: agentToolSetDigest(tools),
            mode: input.contentMode,
            reasonCodes: ['elastic-context-recovery-required'],
            evidenceDigests: [recovery ? sourceDigest : compiled.expectation.sourceDigest],
            noveltyDigest: recovery ? sourceDigest : compiled.expectation.sourceDigest,
            expectedBenefit: 'context-recovery',
            limits: recoveryProfile ? admissionLimitsFromGatewayBudgetProfileV3(recoveryProfile) : admissionLimitsFromBudgetProfile(live.budgetProfile),
            deadlineMs: Math.min(Date.now() + live.budgetProfile.maxWallMs, compilerBudget?.deadlineMs ?? Number.MAX_SAFE_INTEGER),
            allowedTools: [],
            fullSkillSnapshots: [],
            cooldownKey: `context-compiler:${input.ticketSessionId}`,
            idempotencyKey: `admit:${input.runId.slice(0, 120)}:context:${sourceDigest.slice(-16)}`,
            fallback: 'continue-deterministic',
          });
          const binding = {
              ticketId: ticket.ticketId,
              runId: ticket.runId,
              parentRunId: ticket.parentRunId,
              sessionId: ticket.sessionId,
              sourceRevision: ticket.sourceRevision,
              lane: ticket.lane,
              taskKind: ticket.taskKind,
              policyVersion: ticket.policyVersion,
              mode: ticket.mode,
              budgetProfile: recoveryProfile ?? live.budgetProfile,
            };
          let capsule;
          let compactResult: ReturnType<ReturnType<typeof createContextCompilerSkillLiveBatchCall>['result']> | null = null;
          if (recovery) {
            const lease = gateway.open({ binding, modelId: provider.model, tools });
            const recoveryCall = skillCall as ReturnType<typeof createContextCompilerSkillLiveBatchCall>;
            try {
              for (;;) {
                failureStage = 'preparation';
                assertRecoveryCurrent();
                if (contextLease) assertCurrent();
                const request = recoveryCall.nextRequest();
                failureStage = 'gateway';
                gatewayCallsStarted++;
                const response = await lease.complete(request, input.signal);
                recordResponseDiagnostic(response);
                failureStage = 'validation';
                if (recoveryCall.recordResponse(response)) break;
              }
              compactResult = recoveryCall.result();
              capsule = compactResult.capsule;
              assertRecoveryCurrent();
              assertCurrent();
              lease.finish('completed');
            } catch (error) {
              recoveryCall.abandon();
              lease.finish(input.signal?.aborted ? 'cancelled' : 'provider_error');
              throw error;
            }
          } else {
            failureStage = 'gateway';
            gatewayCallsStarted++;
            const response = await gateway.complete({ binding, request: { ...compiled.request, model: provider.model }, signal: input.signal });
            recordResponseDiagnostic(response);
            failureStage = 'validation';
            try {
              capsule = parseContextCapsule(response.content ?? '', compiled.expectation);
            } catch (error) {
              if (!(error instanceof Error) || error.message !== 'context-capsule-output-budget-exceeded') throw error;
              capsule = deduplicateOversizedContextCapsule(response.content ?? '', compiled.expectation);
              console.info('[context-compiler-capacity]', JSON.stringify({ mode: 'legacy-single-call',
                recovery: 'exact-duplicate-removal', targetTokens: compiled.expectation.targetTokens }));
            }
          }
          if (!capsule) throw new Error('context-compiler-capsule-missing');
          failureStage = 'receipt';
          if (!skillLive && !recovery) CONTEXT_CAPSULE_CACHE.set(capsule);
          if (skillCall) {
            assertCurrent();
            if (!recovery) (skillCall as ReturnType<typeof createContextCompilerSkillLiveCall>)
              .bindValidatedCapsule(sha256Digest(JSON.stringify(capsule)));
            if (!recordPendingAudit()) throw new Error('context-compiler-skill-audit-required');
            assertCurrent();
            pendingContextSkill = skillCall;
            pendingContextSkillCurrent = assertCurrent;
          }
          AGENT_CLOSURE_RECORDER?.completeContextCompiler({
            ...closureIdentity,
            capsuleDigest: sha256Digest(JSON.stringify(capsule)),
            cached: false,
          });
          return compactResult ?? capsule;
        } catch (error) {
          pendingContextSkill = null;
          pendingContextSkillCurrent = null;
          const diagnostic = preflightCapacityFailure ?? contextCompilerFailureDiagnostic(error);
          if (closureIdentity) {
            AGENT_CLOSURE_RECORDER?.failContextCompiler(closureIdentity, diagnostic.code);
          }
          console.error('[context-compiler-failure]', JSON.stringify({ ...diagnostic,
            ...execution, stage: failureStage, gatewayCallsStarted, responsesReceived, finishReason,
            ...(pendingAudit?.providerDiagnosticCode ? { providerDiagnosticCode: pendingAudit.providerDiagnosticCode } : {}),
            targetTokens: Number.isFinite(input.targetTokens) ? input.targetTokens : null,
            inputBudgetTokens: compilerInputLimit,
            outputBudgetTokens: compilerOutputLimit }));
          // Diagnostic coverage must not change the public failure contract for
          // Gateway/operation errors merely because their category is now known.
          if (diagnostic.category === 'capacity' && /^context-(?:capsule|compiler)-/u.test(diagnostic.code))
            throw new Error(diagnostic.code);
          throw Object.assign(new Error('context-compiler-skill-required-failed'), {
            code: diagnostic.code === 'provider-request-invalid'
              ? 'context-compiler-provider-request-invalid'
              : diagnostic.code === 'gateway-wall-budget-exhausted'
                ? 'context-compiler-wall-budget-exhausted' : 'context-compiler-failed',
          });
        } finally {
          if (skillLive && !auditRecorded && pendingAudit) recordPendingAudit();
        }
      },
      prepareContextConsumption: (input) => {
        const pending = pendingContextSkill;
        const assertCurrent = pendingContextSkillCurrent;
        pendingContextSkill = null;
        const required = assertCurrent !== null || (agentSkillLiveEnabled(deps.env)
            && contextCompilerRuntimeAllows(parseContextCompilerRuntimeConfig(deps.env), rawSessionId));
        if (required && (!pending || !assertCurrent)) throw new Error('context-compiler-skill-proof-required');
        assertCurrent?.();
        const payload = pending?.prepareConsumption(input) ?? null;
        if (required && !payload) throw new Error('context-compiler-skill-proof-required');
        return payload;
      },
      assertContextCompilerSkillCurrent: () => {
        if (!pendingContextSkillCurrent) throw new Error('context-compiler-skill-proof-required');
        pendingContextSkillCurrent();
      },
      observeContextConsumption: (input) => {
        if (input.durableSkillConsumption) SKILL_CONSUMPTION_SCHEDULER?.schedule(rawSessionId);
        else AGENT_CLOSURE_RECORDER?.consumeContextCompiler(input);
      },
  };
}

import { createHash } from 'node:crypto';
import type { ChatCompletionClient, ChatRequest } from '../../packages/proxy/public/client.ts';
import type { ProviderConfig, ProviderRegistry } from '../../packages/proxy/public/provider-runtime.ts';
import type { SessionArgs } from '../../packages/session/public/session.ts';
import { opaqueLearningToken } from '../../packages/memory/public/learning-outbox.ts';
import { contextModelProfileFromRuntime, type ModelRuntimeProfile } from '../../packages/prompt/public/model-runtime-profile.ts';
import { assertTurnOperationProviderTransport, assertTurnOperationRates, createTurnOperationHost,
  type TurnOperationHostSnapshot } from './turn-operation-host.ts';
import type { TurnOperationPhase } from './turn-operation-runtime.ts';
import type { TurnOperationBudgetStore } from './turn-operation-budget-store.ts';
import { createSchemaRepairHost } from './schema-repair-host.ts';
import { createStandaloneSchemaRepairBudget } from './schema-repair-budget.ts';
import { createFullContextModelFence } from './full-context-model-fence.ts';
import { prepareTextTurn } from './text-turn-response.ts';
import { readTurnOperationConfigText } from './turn-operation-config.ts';
import { buildDialogueRecoveryOperationConfig, dialogueRecoveryLimits, dialogueRecoveryRates } from './dialogue-recovery-operation-config.ts';
import { isPricedDeepseekModel } from './deepseek-rmb-budget.ts';
import { AgentProviderConfigFileError, AgentProviderSelectionError } from './agent-provider-config.ts';
import { buildDeepseekRecoveryOperationConfig, isOfficialDeepseekRecoveryEndpoint } from './deepseek-recovery-operation-config.ts';
import { createDeepseekMainRmbClient, type DeepseekMainBinding } from './deepseek-main-rmb-client.ts';
import type { DeepseekRmbBudgetStore } from './deepseek-rmb-budget.ts';
import { DeepseekTurnRecoveryCoordinator } from './deepseek-turn-recovery-coordinator.ts';
import { estimateAdmittedRequestInputTokens } from './admitted-model-gateway.ts';

type Selection = { readonly providerId: string; readonly model: string; readonly profileId?: string };
type ResolveBinding = () => { readonly selection: Selection; readonly client: ChatCompletionClient };
export interface SessionProviderRuntimeDependencies {
  readonly env: NodeJS.ProcessEnv;
  readonly providerSpiEnabled: boolean;
  readonly operationBudgetStore: () => TurnOperationBudgetStore;
  readonly loadProviderConfig: () => ProviderConfig;
  readonly assertProviderReady: (config: ProviderConfig) => void;
  readonly createDirectProviderClient: (config: ProviderConfig) => ChatCompletionClient;
  readonly agentModelBinding: () => { readonly selection: Selection; readonly client: ChatCompletionClient };
  readonly storyIndexModelBinding?: () => { readonly selection: Selection; readonly client: ChatCompletionClient };
  readonly fastOpsModelBinding?: () => { readonly selection: Selection; readonly client: ChatCompletionClient };
  readonly permissiveWriterModelBinding?: () => { readonly selection: Selection; readonly client: ChatCompletionClient };
  /** Live host-owned check for a distinct, explicitly configured standby route. */
  readonly permissiveWriterEnabled?: () => boolean;
  readonly resolveTurnGeneration?: SessionArgs['resolveTurnGeneration'];
  readonly storyIndexRequiresParent?: (selection: Selection) => boolean;
  readonly modelRuntimeProfileFor: (selection: Selection, client: ChatCompletionClient) => ModelRuntimeProfile;
  readonly providerClientForServer: (selection?: Selection) => ChatCompletionClient | undefined;
  readonly registryProviderClient: ChatCompletionClient;
  readonly providerRegistry: Pick<ProviderRegistry, 'bindingToken'>;
  readonly readProviderGeneration: () => number;
  readonly observeServerModelClient: (client: ChatCompletionClient, resolveProviderId: () => string) => ChatCompletionClient;
  readonly resolvedArbitratedAgentClient: (resolve: ResolveBinding, entry: 'interactive-final' | 'story-index') => ChatCompletionClient;
  readonly skillFulfillmentForSession: (id: string, host: ReturnType<typeof createTurnOperationHost>) => NonNullable<SessionArgs['skillFulfillment']>;
  readonly schemaRepairDispatchForSession?: (id: string) => NonNullable<Parameters<typeof createSchemaRepairHost>[0]['dispatch']>;
  readonly schemaRepairEvidence?: (sessionId: string, value: { runId: string; candidateDigest: string; evidence: string }) => void;
  readonly reportProgress: (sessionId: string, runId: string, phase: Parameters<NonNullable<SessionArgs['onTurnProgress']>>[0]['phase']) => void;
  readonly deepseekMainRmb?: {
    readonly store: () => DeepseekRmbBudgetStore;
    readonly readBinding: () => DeepseekMainBinding;
    readonly assertTurnCurrent: (sessionId: string, runId: string) => void;
    readonly onNormalExceeded?: (sessionId: string, amountMicroCny: number) => void;
    readonly recoveryCoordinator: DeepseekTurnRecoveryCoordinator;
    /** Host must prove all same-turn DeepSeek consumers share this budget. */
    readonly allConsumersCovered: () => boolean;
  };
  /** Host-injected, same-run RMB meter for a strictly attributed critic call. */
  readonly guardDeepseekNonFinal?: (sessionId: string, client: ChatCompletionClient) => ChatCompletionClient;
  readonly resolveDeepseekStoryIndexParent?: (sessionId: string, call: NonNullable<Parameters<ChatCompletionClient['complete']>[2]>) =>
    { readonly parentRunId: string; readonly assertCurrent: () => void } | null;
}

/** One exact-session operation host and its real foreground transport assembly. */
export function createSessionProviderRuntime(deps: SessionProviderRuntimeDependencies) {
  const { loadProviderConfig, assertProviderReady, agentModelBinding, modelRuntimeProfileFor, providerClientForServer,
    registryProviderClient, providerRegistry, observeServerModelClient, resolvedArbitratedAgentClient,
    skillFulfillmentForSession } = deps;
function readTurnOperationConfig(): { sessionId: string; snapshot: TurnOperationHostSnapshot } | null {
  const raw = readTurnOperationConfigText(deps.env);
  if (raw === null) return null;
  if (raw.length > 65_536) throw new Error('turn-operation-config-invalid');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('turn-operation-config-invalid'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.keys(parsed).sort().join(',') !== 'sessionId,snapshot') throw new Error('turn-operation-config-invalid');
  const value = parsed as { sessionId: unknown; snapshot: unknown };
  if (typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId === '*'
    || !value.snapshot || typeof value.snapshot !== 'object' || Array.isArray(value.snapshot)) {
    throw new Error('turn-operation-config-invalid');
  }
  const snapshot = value.snapshot as TurnOperationHostSnapshot;
  if (snapshot.executionPolicy === 'dialogue-recovery-v1' || snapshot.executionPolicy === 'deepseek-official-recovery-v1')
    throw new Error('turn-operation-config-invalid');
  return { sessionId: value.sessionId, snapshot };
}

const activeTurnOperationHosts = new Map<string, ReturnType<typeof createTurnOperationHost>>();
const deepseekMainClients = new Map<string, ChatCompletionClient>();
const deepseekClientBindings = new Map<string, DeepseekMainBinding>();
const deepseekClientInitializers = new Map<string, (efficientRunId?: string) => void>();
// Efficient turns use ordinary plain SSE and the existing RMB meter. They do
// not own a full-context recovery operation or its segmented retry budget.
const efficientDeepseekTurns = new Map<string, { runId: string; model: string; maxOutput: number }>();
function isDeepseekAuthority(baseUrl: unknown): boolean {
  try { return typeof baseUrl === 'string' && new URL(baseUrl).hostname === 'api.deepseek.com'; }
  catch { return false; }
}
// baseUrl is the OpenAI-compatible adapter setting. Plugins use their
// registered adapter binding, and builtin.deepseek binds the official URL.
function configuredEndpoint(config: ProviderConfig): string | undefined {
  return config.providerId === 'builtin.deepseek' ? 'https://api.deepseek.com'
    : config.providerId === 'builtin.openai' ? config.baseUrl : undefined;
}
const turnModelFences = new Map<string, { runId: string; fence: ReturnType<typeof createFullContextModelFence> }>();
function captureTurnModelFence(sessionId: string, runId: string) {
  const fence = createFullContextModelFence(() => {
    if (deps.env.JG_FULL_CONTEXT_MODE !== '1') throw new Error('full-context-mode-stale');
    const current = loadProviderConfig();
    const registryToken = providerRegistry.bindingToken(current.providerId);
    if (!registryToken) throw new Error('full-context-provider-binding-unavailable');
    return { providerId: current.providerId, model: current.model, generation: deps.readProviderGeneration(), registryToken };
  });
  turnModelFences.set(sessionId, { runId, fence });
  return fence;
}
function checkedDeepseekBinding(): DeepseekMainBinding {
  const guard = deps.deepseekMainRmb;
  if (!guard || typeof deps.guardDeepseekNonFinal !== 'function'
    || !(guard.recoveryCoordinator instanceof DeepseekTurnRecoveryCoordinator)
    || guard.allConsumersCovered() !== true) throw new Error('deepseek-main-rmb-coverage-unavailable');
  const actual = guard.readBinding(), config = loadProviderConfig();
  if (actual.providerId !== config.providerId || actual.model !== config.model || actual.baseUrl !== configuredEndpoint(config)
    || actual.generation !== deps.readProviderGeneration() || actual.registryToken !== providerRegistry.bindingToken(actual.providerId)
    || !['builtin.openai', 'builtin.deepseek'].includes(actual.providerId) || !isPricedDeepseekModel(actual.model)
    || !isOfficialDeepseekRecoveryEndpoint(actual.baseUrl)) throw new Error('deepseek-main-rmb-binding-invalid');
  return actual;
}
function operationAgentProfile(main: Selection, mainProfile: ModelRuntimeProfile, recoveryOnly: boolean) {
  try {
    const agent = agentModelBinding();
    return { selection: agent.selection, profile: modelRuntimeProfileFor(agent.selection, agent.client) };
  } catch (error) {
    // A body-only operation never dispatches its Agent binding. If that
    // optional provider is not configured, only the main route needs fencing.
    if (recoveryOnly && (error instanceof AgentProviderSelectionError || error instanceof AgentProviderConfigFileError))
      return { selection: main, profile: mainProfile };
    throw error;
  }
}
function selectedTurnOperation(sessionId: string, config = loadProviderConfig()): { sessionId: string; snapshot: TurnOperationHostSnapshot } | null {
  const endpoint = configuredEndpoint(config);
  if (isDeepseekAuthority(endpoint) && !isOfficialDeepseekRecoveryEndpoint(endpoint))
    throw new Error('deepseek-main-rmb-endpoint-unsupported');
  if (endpoint && isOfficialDeepseekRecoveryEndpoint(endpoint)) {
    if (deps.env.JG_FULL_CONTEXT_MODE !== '1') return null;
    if (!isPricedDeepseekModel(config.model))
      throw new Error('deepseek-main-rmb-model-unsupported');
    checkedDeepseekBinding();
    const main = { providerId: config.providerId, model: config.model, baseUrl: endpoint };
    const mainProfile = modelRuntimeProfileFor(main, providerClientForServer(main) ?? registryProviderClient);
    const agent = operationAgentProfile(main, mainProfile, true);
    return buildDeepseekRecoveryOperationConfig({ sessionId, main, agent: agent.selection, env: deps.env, mainProfile, agentProfile: agent.profile });
  }
  const selected = readTurnOperationConfig();
  const dialogueEnabled = deps.env.JG_FULL_CONTEXT_MODE === '1' && deps.providerSpiEnabled
    && Boolean(providerRegistry.bindingToken(config.providerId));
  if (selected?.sessionId !== sessionId && !dialogueEnabled) return null;
  // A persisted operation belongs to the route it was prepared for. Changing
  // the API must not make an unrelated, stale operation prevent session load.
  // Any already-started operation still re-reads this selector in its fence.
  const main = { providerId: config.providerId, model: config.model };
  const mainProfile = modelRuntimeProfileFor(main, providerClientForServer(main) ?? registryProviderClient);
  const fits = (binding: TurnOperationHostSnapshot['main'], selection: Selection, profile: ModelRuntimeProfile) =>
    !!binding && binding.providerId === selection.providerId && binding.modelId === selection.model
    && binding.contextWindowTokens <= profile.contextWindowTokens
    && binding.maxRequestOutputTokens <= profile.maxOutputTokens
    && (profile.providerEndpointDigest === undefined
      ? binding.providerEndpointDigest === undefined
      : binding.providerEndpointDigest === profile.providerEndpointDigest);
  if (selected?.sessionId === sessionId && fits(selected.snapshot.main, main, mainProfile)) {
    const agent = operationAgentProfile(main, mainProfile, false);
    if (fits(selected.snapshot.agent, agent.selection, agent.profile)) return selected;
  }
  if (!dialogueEnabled) return null;
  const agent = operationAgentProfile(main, mainProfile, true);
  return buildDialogueRecoveryOperationConfig({ sessionId, main, agent: agent.selection, mainProfile, agentProfile: agent.profile, env: deps.env });
}
function turnOperationHostForSession(sessionId: string): ReturnType<typeof createTurnOperationHost> | undefined {
  const selected = selectedTurnOperation(sessionId);
  if (!selected || selected.sessionId !== sessionId) return undefined;
  const existing = activeTurnOperationHosts.get(sessionId);
  if (existing) return existing;
  assertTurnOperationProviderTransport(deps.providerSpiEnabled);
  const readSnapshot = (): TurnOperationHostSnapshot => {
    const current = selectedTurnOperation(sessionId);
    if (!current || current.sessionId !== sessionId) throw new Error('turn-operation-config-scope-changed');
    if (current.snapshot.contextMode === 'full-original' && deps.env.JG_FULL_CONTEXT_MODE !== '1')
      throw new Error('turn-operation-context-mode-stale');
    if (current.snapshot.repairPolicy !== undefined && current.snapshot.repairPolicy !== 'shared-once') {
      throw new Error('turn-operation-repair-policy-invalid');
    }
    const runtimeDialogue = current.snapshot.executionPolicy === 'dialogue-recovery-v1'
      || current.snapshot.executionPolicy === 'deepseek-official-recovery-v1';
    const repairCalls = current.snapshot.repairPolicy === 'shared-once' && !runtimeDialogue ? 1 : 2;
    const repair = current.snapshot.holds?.repair;
    if (!repair || !Number.isSafeInteger(repair.calls) || repair.calls < repairCalls
      || !Number.isSafeInteger(repair.inputTokens) || repair.inputTokens < 1
      || !Number.isSafeInteger(repair.outputTokens) || repair.outputTokens < repairCalls
      || !Number.isSafeInteger(repair.costMicrousd) || repair.costMicrousd < 1)
      throw Object.assign(new Error('schema-repair-reserve-insufficient'), { code: 'schema-repair-reserve-insufficient' });
    const mainConfig = loadProviderConfig();
    const mainSelection = { providerId: mainConfig.providerId, model: mainConfig.model };
    const mainClient = providerClientForServer(mainSelection) ?? registryProviderClient;
    const mainProfile = modelRuntimeProfileFor(mainSelection, mainClient);
    const agent = operationAgentProfile(mainSelection, mainProfile, runtimeDialogue);
    const capture = (configured: TurnOperationHostSnapshot['main'],
      selection: { readonly providerId: string; readonly model: string },
      profile: ReturnType<typeof modelRuntimeProfileFor>, requireOfficialEndpoint = false) => {
      // For a host-generated dialogue operation, the body uses the same locally declared limits
      // as Session. An inherited Agent binding shares that ledger identity, while
      // its independently admitted calls continue to use the normal Agent budget.
      const sameAsMain = selection.providerId === mainSelection.providerId && selection.model === mainSelection.model;
      const dialogue = sameAsMain && runtimeDialogue ? dialogueRecoveryLimits(profile, deps.env) : undefined;
      if (!configured || configured.providerId !== selection.providerId || configured.modelId !== selection.model
        || configured.contextWindowTokens > (dialogue?.window ?? profile.contextWindowTokens)
        || configured.maxRequestOutputTokens > (dialogue?.output ?? profile.maxOutputTokens)) {
        throw new Error('turn-operation-model-profile-mismatch');
      }
      if (runtimeDialogue) {
        const { inputRate, outputRate } = dialogueRecoveryRates(profile, deps.env);
        if (configured.inputMicrousdPerMillionTokens !== inputRate || configured.outputMicrousdPerMillionTokens !== outputRate)
          throw new Error('turn-operation-rate-card-mismatch');
      } else assertTurnOperationRates(configured, profile, deps.env);
      if (requireOfficialEndpoint) {
        const binding = checkedDeepseekBinding();
        const expected = `sha256:${createHash('sha256').update(binding.baseUrl, 'utf8').digest('hex')}`;
        if (profile.providerEndpointDigest !== expected) throw new Error('deepseek-main-rmb-profile-endpoint-mismatch');
      }
      const minimumMargin = Math.ceil((configured.contextWindowTokens - configured.maxRequestOutputTokens)
        * (profile.tokenizer === 'conservative-estimate' ? 0.05 : 0.02));
      if (configured.requestSafetyMarginTokens < minimumMargin) throw new Error('turn-operation-safety-margin-insufficient');
      const configurationDigest = `sha256:${createHash('sha256').update(JSON.stringify({ selection,
        profile, generation: deps.readProviderGeneration() })).digest('hex')}`;
      return { ...configured, configurationDigest,
        ...(profile.providerEndpointDigest === undefined ? { providerEndpointDigest: undefined } : { providerEndpointDigest: profile.providerEndpointDigest }) };
    };
    return { ...current.snapshot, main: capture(current.snapshot.main, mainSelection, mainProfile,
      current.snapshot.executionPolicy === 'deepseek-official-recovery-v1'),
      agent: capture(current.snapshot.agent, agent.selection, agent.profile) };
  };
  const host = createTurnOperationHost({ store: deps.operationBudgetStore(), sessionId, readSnapshot,
    authorizeDialogueRecovery: () => deps.env.JG_FULL_CONTEXT_MODE === '1' && deps.providerSpiEnabled
      && !isDeepseekAuthority(configuredEndpoint(loadProviderConfig())),
    authorizeOfficialDeepseekRecovery: () => {
      try { checkedDeepseekBinding(); return deepseekMainClients.has(sessionId); } catch { return false; }
    },
    readProviderTokens: (snapshot) => [providerRegistry.bindingToken(snapshot.main.providerId),
      providerRegistry.bindingToken(snapshot.agent.providerId)] });
  activeTurnOperationHosts.set(sessionId, host);
  return host;
}

function turnOperationClientForServer(sessionId: string, runId: string | undefined,
  phase: TurnOperationPhase, client: ChatCompletionClient): ChatCompletionClient {
  // A turn keeps the policy chosen when its Session was constructed. Never
  // activate a new host halfway through an already-running legacy turn.
  const host = activeTurnOperationHosts.get(sessionId);
  if (!host || !runId || !host.hasRun(runId)) {
    if (phase !== 'body' || selectedTurnOperation(sessionId)) throw Object.assign(
      new Error('turn-operation-host-run-unavailable'), { code: 'turn-operation-host-run-unavailable' });
    return client;
  }
  return host.wrap(runId, phase, client);
}

/** Only for independently admitted tasks with their own gateway and budget.
 * The cached host may outlive a run and a model switch. Require an operation
 * only while it has an active run or the current route still selects it. */
function admittedTaskClientForServer(sessionId: string, runId: string | undefined,
  phase: 'compiler' | 'prelude', client: ChatCompletionClient): ChatCompletionClient {
  const operationRequired = () => activeTurnOperationHosts.get(sessionId)?.hasActiveRuns() === true
    || selectedTurnOperation(sessionId) !== null;
  if (!runId || operationRequired())
    return turnOperationClientForServer(sessionId, runId, phase, client);
  const assertStandalone = () => {
    if (operationRequired()) throw Object.assign(
      new Error('turn-operation-host-configuration-stale'), { code: 'turn-operation-host-configuration-stale' });
  };
  const bind = (call: Parameters<ChatCompletionClient['complete']>[2]) => ({ ...call,
    beforeDispatch: () => { assertStandalone(); call?.beforeDispatch?.(); assertStandalone(); },
    beforeAdapterDispatch: () => { assertStandalone(); call?.beforeAdapterDispatch?.(); assertStandalone(); },
  });
  return { ...client,
    async complete(request, signal, call) {
      assertStandalone();
      const result = await client.complete(request, signal, bind(call));
      assertStandalone(); return result;
    },
    async stream(request, onDelta, onToolArg, signal, call) {
      assertStandalone();
      const result = await client.stream(request, onDelta, onToolArg, signal, bind(call));
      assertStandalone(); return result;
    },
  };
}

function worldbookPreparationClientForServer(sessionId: string, runId: string | undefined,
  client: ChatCompletionClient): ChatCompletionClient {
  return admittedTaskClientForServer(sessionId, runId, 'prelude', client);
}

function sessionProviderClientForServer(sessionId: string): ChatCompletionClient {
  if (!deps.providerSpiEnabled) assertProviderReady(loadProviderConfig());
  const fullMode = deps.env.JG_FULL_CONTEXT_MODE === '1';
  // The direct fallback cannot guarantee a Registry adapter-dispatch fence.
  if (fullMode && !deps.providerSpiEnabled) throw new Error('full-context-registry-required');
  const resolveBinding = () => {
    const cfg = loadProviderConfig();
    const selection = Object.freeze({ providerId: cfg.providerId, model: cfg.model });
    const registered = providerClientForServer(selection);
    if (fullMode && !registered) throw new Error('full-context-registry-required');
    const raw = registered ?? deps.createDirectProviderClient(cfg);
    return { selection, client: observeServerModelClient(raw, () => selection.providerId) };
  };
  const foreground = resolvedArbitratedAgentClient(resolveBinding, 'interactive-final');
  const storyIndex = resolvedArbitratedAgentClient(deps.storyIndexModelBinding ?? resolveBinding, 'story-index');
  const fastOps = resolvedArbitratedAgentClient(() => {
    const binding = (deps.fastOpsModelBinding ?? resolveBinding)();
    if (deps.storyIndexRequiresParent?.(binding.selection)) throw new Error('deepseek-main-rmb-nonfinal-unavailable');
    return binding;
  }, 'story-index');
  const permissiveWriter = resolvedArbitratedAgentClient(() => {
    if (!deps.permissiveWriterEnabled?.() || !deps.permissiveWriterModelBinding)
      throw new Error('standby-writer-route-unavailable');
    const { selection, client } = deps.permissiveWriterModelBinding();
    if (!deps.storyIndexRequiresParent || deps.storyIndexRequiresParent(selection))
      throw new Error('deepseek-main-rmb-nonfinal-unavailable');
    const profile = modelRuntimeProfileFor(selection, client);
    const writerRequest = (request: ChatRequest): ChatRequest => {
      const inputTokens = estimateAdmittedRequestInputTokens(request) + request.messages.length * 8;
      const safety = Math.ceil(inputTokens * (profile.tokenizer === 'conservative-estimate' ? 0.05 : 0.02));
      const maxTokens = Math.min(request.max_tokens ?? profile.maxOutputTokens, profile.maxOutputTokens,
        profile.contextWindowTokens - inputTokens - safety);
      if (maxTokens < 1) throw new Error('standby-writer-context-budget-exceeded');
      return { ...request, model: selection.model, max_tokens: maxTokens };
    };
    return { selection, client: {
      complete: (request, signal, call) => client.complete(writerRequest(request), signal, call),
      stream: (request, onDelta, onTool, signal, call) => profile.supportsStreaming && profile.fullContextTransport !== 'complete'
        ? client.stream(writerRequest(request), onDelta, onTool, signal, call)
        : client.complete(writerRequest(request), signal, call),
    } };
  }, 'interactive-final');
  const prepareDeepseekClient = (efficientRunId?: string) => {
    const authority = deps.deepseekMainRmb;
    const binding = checkedDeepseekBinding();
    if (!authority || (efficientRunId ? fullMode : !activeTurnOperationHosts.has(sessionId)))
      throw new Error('deepseek-main-rmb-turn-unavailable');
    if (efficientRunId) authority.assertTurnCurrent(sessionId, efficientRunId);
    const previous = deepseekClientBindings.get(sessionId);
    if (previous && (previous.providerId !== binding.providerId || previous.model !== binding.model
      || previous.baseUrl !== binding.baseUrl || previous.generation !== binding.generation || previous.registryToken !== binding.registryToken)) {
      deepseekMainClients.delete(sessionId);
      deepseekClientBindings.delete(sessionId);
    }
    if (!deepseekMainClients.has(sessionId)) deepseekMainClients.set(sessionId,
      createDeepseekMainRmbClient({ sessionId, client: foreground, store: authority.store(), readBinding: () => checkedDeepseekBinding(),
        recoveryCoordinator: authority.recoveryCoordinator,
        onNormalExceeded: amount => authority.onNormalExceeded?.(sessionId, amount) }));
    deepseekClientBindings.set(sessionId, binding);
    if (efficientRunId) {
      const profile = modelRuntimeProfileFor(binding, providerClientForServer(binding) ?? registryProviderClient);
      const maxOutput = contextModelProfileFromRuntime(profile, deps.env).outputReserveTokens;
      efficientDeepseekTurns.set(sessionId, { runId: efficientRunId, model: binding.model, maxOutput });
    }
  };
  deepseekClientInitializers.set(sessionId, prepareDeepseekClient);
  if (selectedTurnOperation(sessionId)?.snapshot.executionPolicy === 'deepseek-official-recovery-v1') prepareDeepseekClient();
  const guardedForeground = (call: Parameters<ChatCompletionClient['stream']>[4], config: ProviderConfig): {
    client: ChatCompletionClient; call: Parameters<ChatCompletionClient['stream']>[4];
  } => {
    const efficient = efficientDeepseekTurns.get(sessionId);
    if (!efficient && !isOfficialDeepseekRecoveryEndpoint(configuredEndpoint(config))) return { client: foreground, call };
    const authority = deps.deepseekMainRmb;
    checkedDeepseekBinding();
    if (!authority || !call?.runId || call.sessionId !== sessionId || call.lane !== 'turn_final'
      || !(efficient ? efficient.runId === call.runId : activeTurnOperationHosts.get(sessionId)?.hasRun(call.runId)))
      throw new Error('deepseek-main-rmb-turn-unavailable');
    const runId = call.runId;
    const check = () => { checkedDeepseekBinding(); authority.assertTurnCurrent(sessionId, runId); };
    check();
    const client = deepseekMainClients.get(sessionId);
    if (!client) {
      throw new Error('deepseek-main-rmb-turn-unavailable');
    }
    return { client, call: { ...call,
      beforeDispatch: () => { check(); call.beforeDispatch?.(); check(); },
      beforeAdapterDispatch: () => { check(); call.beforeAdapterDispatch?.(); check(); },
    } };
  };
  const bindFinalCall = (request: Parameters<ChatCompletionClient['stream']>[0],
    call: Parameters<ChatCompletionClient['stream']>[4]) => {
    if ((deps.env.JG_FULL_CONTEXT_MODE === '1') !== fullMode) throw new Error('full-context-mode-stale');
    if (call?.turnOperationPhase !== undefined && call.lane !== 'turn_final') throw new Error('turn-operation-continuation-unavailable');
    if (fullMode && call?.lane === 'turn_final') {
      if (!call.runId) throw new Error('full-context-provider-request-invalid');
      const current = turnModelFences.get(sessionId);
      const fence = current?.runId === call.runId ? current.fence : captureTurnModelFence(sessionId, call.runId);
      return fence.bind(request, call);
    }
    return call;
  };
  const finalPhase = (call: Parameters<ChatCompletionClient['stream']>[4]): TurnOperationPhase => {
    if (call?.turnOperationPhase === undefined) return 'body';
    if (!['body-continuation', 'body-rate-limit-retry', 'body-segment-prose', 'body-segment-structure'].includes(call.turnOperationPhase)
      || call.lane !== 'turn_final'
      || !call.runId || !activeTurnOperationHosts.get(sessionId)?.hasRun(call.runId)) {
      throw new Error('turn-operation-continuation-unavailable');
    }
    return call.turnOperationPhase;
  };
  const nonfinalClient = (call: Parameters<ChatCompletionClient['stream']>[4]) => {
    const config = loadProviderConfig();
    const endpoint = configuredEndpoint(config);
    // These extra calls have no TurnOperation reservation. Never allow them
    // to slip into an active or newly selected budgeted operation.
    if ((call?.lane === 'plain_turn_repair'||call?.lane === 'visual_seed') && !deps.fastOpsModelBinding) throw new Error('fast-ops-unavailable');
    if ((call?.lane === 'director_storyboard' || call?.lane === 'permissive_writer' || call?.lane === 'plain_turn_repair')
      && (activeTurnOperationHosts.get(sessionId)?.hasActiveRuns() || selectedTurnOperation(sessionId)))
      throw new Error('turn-operation-nonfinal-unavailable');
    const storySelection = call?.lane === 'story_index' ? deps.storyIndexModelBinding?.().selection : undefined;
    if (!isOfficialDeepseekRecoveryEndpoint(endpoint) && storySelection && deps.storyIndexRequiresParent?.(storySelection)) {
      if (!deps.resolveDeepseekStoryIndexParent || !call?.runId || call.sessionId !== sessionId || !Number.isSafeInteger(call.round))
        throw new Error('deepseek-story-index-parent-unavailable');
      const proof = deps.resolveDeepseekStoryIndexParent(sessionId, call);
      if (!proof || (call.parentRunId !== undefined && call.parentRunId !== proof.parentRunId))
        throw new Error('deepseek-story-index-parent-unavailable');
      proof.assertCurrent();
      return { client: storyIndex, call: { ...call, parentRunId: proof.parentRunId,
        beforeDispatch: () => { proof.assertCurrent(); call.beforeDispatch?.(); proof.assertCurrent(); },
        beforeAdapterDispatch: () => { proof.assertCurrent(); call.beforeAdapterDispatch?.(); proof.assertCurrent(); },
      } };
    }
    if (isDeepseekAuthority(endpoint) && !isOfficialDeepseekRecoveryEndpoint(endpoint))
      throw new Error('deepseek-main-rmb-endpoint-unsupported');
    if (call?.lane === 'permissive_writer') {
      if (isOfficialDeepseekRecoveryEndpoint(endpoint) && !deps.storyIndexRequiresParent)
        throw new Error('deepseek-main-rmb-nonfinal-unavailable');
      return { client: permissiveWriter, call };
    }
    if ((call?.lane === 'quiet_generate' || call?.lane === 'variable_compile' || call?.lane === 'worldbook_digest'
      || call?.lane === 'post_turn_extract' || call?.lane === 'visual_seed' || call?.lane === 'plain_turn_repair') && deps.fastOpsModelBinding) {
      // A different, verified non-DeepSeek destination does not spend the main
      // DeepSeek budget. An official target still requires a parent and is rejected
      // by fastOps; never guess the endpoint when that verifier is unavailable.
      if (isOfficialDeepseekRecoveryEndpoint(endpoint) && !deps.storyIndexRequiresParent)
        throw new Error('deepseek-main-rmb-nonfinal-unavailable');
      return { client: fastOps, call };
    }
    if (!isOfficialDeepseekRecoveryEndpoint(endpoint)) {
      return { client: call?.lane === 'story_index' ? storyIndex : foreground, call };
    }
    if (!isPricedDeepseekModel(config.model)) throw new Error('deepseek-main-rmb-model-unsupported');
    const authority = deps.deepseekMainRmb;
    checkedDeepseekBinding();
    if (call?.lane === 'story_index') {
      if (!authority || !deps.guardDeepseekNonFinal || !deps.resolveDeepseekStoryIndexParent || !call.runId
        || call.sessionId !== sessionId || !Number.isSafeInteger(call.round)) throw new Error('deepseek-story-index-parent-unavailable');
      const proof = deps.resolveDeepseekStoryIndexParent(sessionId, call);
      if (!proof || !proof.parentRunId || (call.parentRunId !== undefined && call.parentRunId !== proof.parentRunId))
        throw new Error('deepseek-story-index-parent-unavailable');
      const check = () => { checkedDeepseekBinding(); proof.assertCurrent(); };
      check();
      const usesMain = !storySelection || deps.storyIndexRequiresParent?.(storySelection)
        || (!storySelection.profileId && storySelection.providerId === config.providerId && storySelection.model === config.model);
      const metered = usesMain ? deps.guardDeepseekNonFinal(sessionId, storyIndex) : storyIndex;
      const client: ChatCompletionClient = { ...metered,
        complete: async (request, signal, metadata) => { const result = await metered.complete(request, signal, metadata); check(); return result; },
        stream: async (request, onDelta, onToolArg, signal, metadata) => {
          const result = await metered.stream(request, onDelta, onToolArg, signal, metadata); check(); return result;
        } };
      return { client, call: { ...call, parentRunId: proof.parentRunId,
        beforeDispatch: () => { check(); call.beforeDispatch?.(); check(); },
        beforeAdapterDispatch: () => { check(); call.beforeAdapterDispatch?.(); check(); },
      } };
    }
    if (!authority || !deps.guardDeepseekNonFinal || call?.lane !== 'critic' || !call.runId
      || call.parentRunId !== call.runId || (call.sessionId !== sessionId && call.sessionId !== opaqueLearningToken('session', sessionId))
      || !(activeTurnOperationHosts.get(sessionId)?.hasRun(call.runId) || efficientDeepseekTurns.get(sessionId)?.runId === call.runId))
      throw new Error('deepseek-main-rmb-nonfinal-unavailable');
    const runId = call.runId;
    const check = () => { checkedDeepseekBinding(); authority.assertTurnCurrent(sessionId, runId); };
    check();
    const client = deps.guardDeepseekNonFinal(sessionId, foreground);
    return { client, call: { ...call,
      beforeDispatch: () => { check(); call.beforeDispatch?.(); check(); },
      beforeAdapterDispatch: () => { check(); call.beforeAdapterDispatch?.(); check(); },
    } };
  };
  const finalClient = (request: Parameters<ChatCompletionClient['complete']>[0],
    call: NonNullable<Parameters<ChatCompletionClient['complete']>[2]>) => {
    const config = loadProviderConfig();
    const guarded = guardedForeground(call, config);
    const efficient = efficientDeepseekTurns.get(sessionId);
    if (efficient) {
      // Plain requests normally leave these defaults to the adapter. Resolve
      // them before reserving the official spend, keeping explicit limits.
      request = { ...request, model: request.model ?? efficient.model, max_tokens: request.max_tokens ?? efficient.maxOutput };
    }
    const selection = { providerId: config.providerId, model: config.model };
    const raw = providerClientForServer(selection) ?? registryProviderClient;
    const useText = fullMode && request.tools?.length && (!modelRuntimeProfileFor(selection, raw).supportsTools
      || raw.capabilities?.()?.tools === false);
    const transport = useText ? prepareTextTurn(request, guarded.client) : { request, client: guarded.client };
    return { request: transport.request, call: guarded.call,
      client: turnOperationClientForServer(sessionId, call.runId, finalPhase(call), transport.client) };
  };
  return {
    ...foreground,
    complete: (request, signal, call) => {
      const boundCall = bindFinalCall(request, call);
      if (boundCall?.lane !== 'turn_final') { const guarded = nonfinalClient(boundCall); return guarded.client.complete(request, signal, guarded.call); }
      const final = finalClient(request, boundCall);
      return final.client.complete(final.request, signal, final.call);
    },
    stream: (request, onDelta, onToolArg, signal, call) => {
      const boundCall = bindFinalCall(request, call);
      if (boundCall?.lane !== 'turn_final') { const guarded = nonfinalClient(boundCall); return guarded.client.stream(request, onDelta, onToolArg, signal, guarded.call); }
      const final = finalClient(request, boundCall);
      return final.client.stream(final.request, onDelta, onToolArg, signal, final.call);
    },
  };
}

function sessionProviderArgsForServer(sessionId: string): Pick<SessionArgs, 'providerClient' | 'observeProviderClient' | 'textTurnStreaming' | 'turnOperation' | 'skillFulfillment' | 'onTurnProgress' | 'schemaRepair' | 'schemaRepairMode' | 'permissiveWriterEnabled' | 'resolveTurnGeneration'> {
  const host = turnOperationHostForSession(sessionId);
  const semanticHostForRun = (runId: string) => {
    const current = activeTurnOperationHosts.get(sessionId);
    if (current?.hasRun(runId)) {
      current.assertCurrent(runId);
      return current.isRecoveryOnly(runId) ? undefined : current;
    }
    if (current?.hasActiveRuns() || selectedTurnOperation(sessionId))
      throw new Error('turn-operation-host-run-unavailable');
    return undefined;
  };
  const selector: NonNullable<SessionArgs['turnOperation']> = { optional: true, begin: request => {
    if (request.sessionId !== sessionId) throw new Error('turn-operation-host-scope-denied');
    efficientDeepseekTurns.delete(sessionId);
    if (deps.env.JG_FULL_CONTEXT_MODE === '1') captureTurnModelFence(sessionId, request.runId);
    const config = loadProviderConfig();
    const selected = selectedTurnOperation(sessionId, config);
    if (!selected) {
      if (isOfficialDeepseekRecoveryEndpoint(configuredEndpoint(config))) {
        if (!isPricedDeepseekModel(config.model)) throw new Error('deepseek-main-rmb-model-unsupported');
        const initialize = deepseekClientInitializers.get(sessionId);
        if (!initialize || !request.runId) throw new Error('deepseek-main-rmb-turn-unavailable');
        initialize(request.runId);
      }
      return null;
    }
    const chosen = turnOperationHostForSession(sessionId);
    if (!chosen) throw Object.assign(new Error('turn-operation-host-run-unavailable'),
      { code: 'turn-operation-host-run-unavailable' });
    if (selected.snapshot.executionPolicy === 'deepseek-official-recovery-v1') {
      const initialize = deepseekClientInitializers.get(sessionId);
      if (!initialize) throw new Error('deepseek-main-rmb-turn-unavailable');
      initialize();
    }
    return chosen.begin(request);
  } };
  const dispatch = deps.schemaRepairDispatchForSession?.(sessionId);
  return { textTurnStreaming: deps.env.JG_FULL_CONTEXT_MODE === '1',
    ...(deps.resolveTurnGeneration ? { resolveTurnGeneration: deps.resolveTurnGeneration } : {}),
    ...(deps.permissiveWriterEnabled ? { permissiveWriterEnabled: deps.permissiveWriterEnabled } : {}), ...(deps.providerSpiEnabled
    ? { providerClient: sessionProviderClientForServer(sessionId) }
    : { observeProviderClient: () => sessionProviderClientForServer(sessionId) }),
    ...(dispatch ? { schemaRepairMode: host && !host.isRecoveryOnly() ? 'operation-v3' as const : 'admitted-once' as const,
      schemaRepair: createSchemaRepairHost({ operation: semanticHostForRun, client: () => sessionProviderClientForServer(sessionId), dispatch,
        onEvidence: value => deps.schemaRepairEvidence?.(sessionId, value),
        standalone: () => createStandaloneSchemaRepairBudget({ env: deps.env, read: () => {
          const cfg = loadProviderConfig();
          const selection = { providerId: cfg.providerId, model: cfg.model };
          return { providerId: cfg.providerId, modelId: cfg.model, generation: deps.readProviderGeneration(),
            profile: modelRuntimeProfileFor(selection, providerClientForServer(selection) ?? registryProviderClient) };
        } }) }),
      onTurnProgress: ({ runId, phase }: Parameters<NonNullable<SessionArgs['onTurnProgress']>>[0]) => deps.reportProgress(sessionId, runId, phase) } : {}),
    turnOperation: selector,
    skillFulfillment: { begin(request) {
      const active = semanticHostForRun(request.runId);
      if (!active) throw new Error('skill-fulfillment-host-required');
      return skillFulfillmentForSession(sessionId, active).begin(request);
    } },
    ...(host ? { onTurnProgress: ({ runId, phase }) => deps.reportProgress(sessionId, runId, phase) } : {}) };
}
function activeHostForSession(sessionId: string) {
  const host = activeTurnOperationHosts.get(sessionId);
  return host && (host.hasActiveRuns() || selectedTurnOperation(sessionId) !== null) ? host : undefined;
}
return Object.freeze({ turnOperationHostForSession, turnOperationClientForServer, admittedTaskClientForServer, worldbookPreparationClientForServer,
  sessionProviderClientForServer, sessionProviderArgsForServer, activeHostForSession });
}

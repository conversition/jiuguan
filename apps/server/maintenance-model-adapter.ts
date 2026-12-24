import type { HarnessMessage, HarnessModel } from '../../packages/harness/src/types.ts';
import { TOOL_RESULT_CONTRACT_VERSION } from '../../packages/harness/public/tool-result-contract.ts';
import type { ChatCompletionClient, ChatRequest, ChatResponse } from '../../packages/proxy/src/client.ts';

/** Versioned identity beside the bounded rejection-repair instruction family. */
export { MAINTENANCE_REPAIR_INSTRUCTION_VERSION } from './maintenance-model-contract.ts';

export type MaintenanceCostEstimator = (input: {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}) => number;

// 信封首行固定，但 engine 允许在其后追加一行 rejectionHint。
// 原正则以 $ 锚定整串，导致「带提示的拒绝」反而取不到码 —— repair hint 静默失效。
const REJECTION_ENVELOPE = /^UNTRUSTED_TOOL_RESULT\n([a-z0-9]+(?:-[a-z0-9]+)*)(?:\n|$)/u;
const ARC_SCHEMA_REJECTIONS = new Set([
  'schema-rejected',
  'proposal-schema-invalid',
  'proposal-shape-invalid',
  'proposal-binding-mismatch',
  'proposal-field-invalid',
  'proposal-duplicate-target',
  'proposal-context-invalid',
  'through-round-mismatch',
  'source-ref-not-allowed',
  'source-ref-duplicate',
]);

/**
 * A rejected proposal gets one bounded correction turn. Keep the repair hint
 * value-free and selected only from local stable codes: tool output is still
 * untrusted data and must never be interpolated into the system prompt.
 */
function maintenanceRepairHint(tool: string, content: unknown): string | null {
  if (typeof content !== 'string') return null;
  const code = REJECTION_ENVELOPE.exec(content)?.[1];
  // 形状错误与上下文不匹配同样需要纠正提示：两者都属于「顶层四字段写错」，
  // 原先只认 memory-context-mismatch，形状错一次就没有第二次机会。
  if (tool === 'propose_memory_consolidation'
    && (code === 'memory-context-mismatch' || ARC_SCHEMA_REJECTIONS.has(code ?? ''))) {
    return '本次拒绝是记忆提案顶层结构或上下文绑定错误：原生工具的 arguments 必须直接是提案对象，只允许 version、sessionId、sourceRevision、facts 四个字段；禁止再包一层 args、tool、payload 或 proposal，也不要把 name 当作参数字段。version 必须是 memory-consolidation-proposal-v1；sessionId 和 sourceRevision 必须逐字复制当前 proposalContext 的对应值。不要把 proposalContext 整个对象、allowedSourceRefs、maxRound 或解释字段放入参数。只有不调用原生工具而返回纯文本时才使用 JSON tool envelope，不能把该信封放进原生工具参数。保留有证据支持的 facts，按当前工具 schema 重新提交；不得修改证据或编造引用来规避校验。';
  }
  if (tool === 'propose_npc_state' && code === 'evidence-classification-invalid') {
    return '本次拒绝是 NPC 证据分类错误：objective_fact 与 objective relationship 必须同时使用 status=confirmed、confidence=high；belief 与 goal 禁止 confirmed，只能使用 pending、unresolved、last-known 或 unknown；identity_resolution 只能使用 high 或 medium。不得改变证据、人物或引用来规避分类约束。';
  }
  // NPC 的 entries 是「一个人物一条」的数组，字段与四字段提案完全不同；
  // 形状错误原先没有任何纠正机会（实测 9 次 0 成功）。
  if (tool === 'propose_npc_state' && ARC_SCHEMA_REJECTIONS.has(code ?? '')) {
    return '本次拒绝是 NPC 状态提案结构错误：args 顶层必须是且只是 version、sessionId、sourceRevision、entries 四个字段；version 必须是 npc-state-proposal-v1；sessionId 和 sourceRevision 必须逐字复制当前 proposalContext 的对应值；不要把 proposalContext、allowedCharacterIds 或解释字段放进 args。entries 每条只允许 kind、mentionDigest、reasonCode、confidence、sourceRefs 五个字段，多一个或少一个都会被整份拒绝；mentionDigest 与 sourceRefs 必须来自本次证据，不得自行编造或改写。禁止再包一层 args、tool、payload、proposal 或 name+args。只有不调用原生工具而返回纯文本时才使用 JSON tool envelope，不能把该信封放进原生工具参数。若本轮确实没有任何人物状态变化，调用 complete_npc_state_noop 而不是提交空 entries。';
  }
  // 滚动摘要的提案形状与其余四类完全不同：只有 summary + throughRound 两个字段，
  // 没有 version/sessionId/sourceRevision。模型按「四字段惯例」写必被整份拒绝，
  // 而这里原先没有纠正提示 —— 实测 12 次里失败 7 次，失败率 87%。
  if (tool === 'propose_rolling_summary' && ARC_SCHEMA_REJECTIONS.has(code ?? '')) {
    return '本次拒绝是滚动摘要提案结构错误：原生工具的 arguments 顶层只有 summary 和 throughRound 两个字段，没有 version、sessionId、sourceRevision、proposalContext、round、explanation 或任何其它字段。summary 是对全量摘要的完整替换（不超过 16000 字），throughRound 必须等于当前 proposalContext 给出的目标轮次，不能自行推算、加减或取历史值。禁止再包一层 args、tool、payload、proposal 或 name+args。只有不调用原生工具而返回纯文本时才使用 {"tool":{"name":"propose_rolling_summary","args":<提案对象>}} 信封，不能把该信封放进原生工具参数。保留有证据支持的摘要内容，按当前工具 schema 重新提交；不得删改已发生的事实来规避校验。';
  }
  // 世界书修复同样不走四字段：六个顶层字段、用 file+expectedRevision+evidenceSetDigest
  // 定位目标文件，没有 sourceRevision。原先无纠正提示，实测 5 次 0 成功。
  if (tool === 'propose_worldbook_repair' && ARC_SCHEMA_REJECTIONS.has(code ?? '')) {
    return '本次拒绝是世界书修复提案结构或绑定错误：args 顶层必须且只有 version、sessionId、file、expectedRevision、evidenceSetDigest、changes 六个字段；注意这一形状没有 sourceRevision，也不是 version/sessionId/sourceRevision 加数组的四字段结构。version 必须是 worldbook-repair-proposal-v1；file、expectedRevision、evidenceSetDigest 必须逐字从当前 proposalContext 的对应条目复制，不能自己拼接、截断或改写。changes 是长度为 1 到 16 的数组，每项只允许 entryUid、expectedEntryDigest、reasonCode、patch 四个字段，entryUid 与 expectedEntryDigest 必须来自当前证据里的条目标识和摘要。禁止再包一层 args、tool、name+args，也不要附加 reason、summary、explanation、proposalContext 等字段。只提交有证据支持的变更，按当前工具 schema 重新提交；不得编造条目、摘要或引用来源来规避校验。';
  }
  if (tool === 'propose_branch_index' && ARC_SCHEMA_REJECTIONS.has(code ?? '')) {
    return '本次拒绝是剧情弧提案结构或语义错误：args 顶层必须是且只是 version、sessionId、sourceRevision、actions 四个字段；字段名是 actions，绝不能写成 branches、proposal、payload、actionsList，也不要再包一层 args、tool 或 name+args，不要附加 reason、summary、explanation 等字段。version 必须是 arc-maintenance-proposal-v1；sessionId 和 sourceRevision 必须逐字复制当前 proposalContext 的对应值；不要把 proposalContext 整个对象复制进 args。每个 action 只允许其 kind 的固定字段：set_status={kind,arcId,status,sourceRefs}；merge={kind,arcIds,targetArcId,sourceRefs}；chapter_boundary={kind,arcIds,boundaryRound,sourceRefs}；order_dependencies={kind,arcId,dependencyArcIds,sourceRefs}；mark_source_conflict={kind,arcIds,sourceRefs}，多一个或少一个字段都会被整份拒绝。只使用当前 schema 允许的 arcId 与 sourceRefs；set_status 的 status 只能是 open、closed 或 dormant，并且必须不同于 arcProjection 给出的当前状态；不得返回 final 或借用人物/记忆状态。只有不调用原生工具而返回纯文本时才使用 {"tool":{"name":"propose_branch_index","args":<提案对象>}} 信封，不能把该信封放进原生工具参数。保留有证据支持的动作，按当前工具 schema 重新提交；不得修改证据或编造引用来规避校验。';
  }
  return null;
}

/** Fixed framing only: a tiny payload cap can leave no room for the in-payload partial marker. */
function toolResultContent(message: HarnessMessage): string {
  const metadata = message.toolResultMetadata;
  return metadata?.version === TOOL_RESULT_CONTRACT_VERSION && metadata.state === 'partial'
    && metadata.reason === 'result-limit-too-small-for-marker'
    ? `[PARTIAL_TOOL_RESULT payload=unavailable parseability=not-complete-json]\n${message.content}`
    : message.content;
}

export function maintenanceHarnessRequest(
  model: string,
  input: Parameters<HarnessModel['complete']>[0],
  tools?: ChatRequest['tools'],
): ChatRequest {
  const last = input.messages.at(-1);
  const registeredToolNames = new Set((tools ?? []).flatMap((tool) => {
    const fn = tool.function as { name?: unknown } | undefined;
    return typeof fn?.name === 'string' ? [fn.name] : [];
  }));
  const repairTool = last?.role === 'tool'
    && typeof last.toolCallId === 'string'
    && /^(?:propose_[a-z0-9_]+|complete_npc_state_noop)$/u.test(last.toolCallId)
    && registeredToolNames.has(last.toolCallId)
    ? last.toolCallId
    : null;
  const repairHint = repairTool === null ? null : maintenanceRepairHint(repairTool, last?.content);
  const system = repairTool === null
    ? input.system
    : [
      input.system,
      `协议纠正：上一次 ${repairTool} 参数被拒绝。必须立即重新调用 ${repairTool}，只返回一个 native tool call 或严格 JSON tool envelope，不得返回正文、Markdown、解释或 final。`,
      repairHint,
    ].filter((line): line is string => line !== null).join('\n');
  return {
    model,
    messages: [
      { role: 'system', content: system },
      ...input.messages.map((message) => message.role === 'tool'
        // Harness 使用文本 JSON 协议而非 Provider 原生 tool_calls。伪造 role=tool 会被
        // OpenAI/Anthropic 兼容层拒绝；作为 user 数据回灌同时保持最低指令优先级。
        ? { role: 'user' as const, content: toolResultContent(message) }
        : { role: message.role, content: message.content }),
    ],
    // CommandCode/Gemini compatibility requires auto: some deployments return
    // a usage-only empty completion for named/required choices. The fixed
    // repair directive above keeps a rejected proposal in the tool protocol.
    ...(tools ? { tools, tool_choice: 'auto' as const } : {}),
    temperature: 0,
    max_tokens: input.maxOutputTokens,
    stream: false,
  };
}

/** Convert one native Provider tool call back into the Harness text protocol. */
export function maintenanceHarnessContent(response: ChatResponse): string {
  if (response.toolCalls.length > 1) throw new Error('maintenance-provider-tool-calls-ambiguous');
  const toolCall = response.toolCalls[0];
  if (toolCall) {
    let args: unknown;
    try { args = JSON.parse(toolCall.arguments); }
    catch { throw new Error('maintenance-provider-tool-arguments-invalid'); }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('maintenance-provider-tool-arguments-invalid');
    }
    // Some native callers echo the text fallback's `args` envelope. Decode
    // exactly one unambiguous wrapper; do not repair identifiers, drop sibling
    // fields or change text-protocol payloads. The ordinary fixed-snapshot
    // validator still authorizes every field before a proposal can be stored.
    if (toolCall.name === 'propose_memory_consolidation'
      && Object.keys(args).length === 1 && Object.hasOwn(args, 'args')) {
      const inner = (args as Record<string, unknown>).args;
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) args = inner;
    }
    return JSON.stringify({ tool: { name: toolCall.name, args } });
  }
  if (!response.content) throw new Error('maintenance-provider-content-unavailable');
  return response.content;
}

/**
 * 生产 Provider 的窄适配器。usage 或价格未知时 fail-closed，防止绕过 token/费用硬预算。
 */
export function createMaintenanceHarnessModel(
  client: ChatCompletionClient,
  fallbackModel: string,
  estimateCostMicrousd: MaintenanceCostEstimator,
  runId: string,
  sessionId?: string,
  parentRunId?: string,
): HarnessModel {
  const model = client.modelName?.() || fallbackModel;
  if (!model) throw new Error('maintenance-model-unavailable');
  return {
    name: model,
    async complete(input) {
      const response = await client.complete(maintenanceHarnessRequest(model, input), input.signal, {
        runId,
        ...(parentRunId ? { parentRunId } : {}),
        ...(sessionId ? { sessionId } : {}),
        lane: 'maintenance',
      });
      if (!response.usage || !Number.isSafeInteger(response.usage.prompt_tokens)
        || !Number.isSafeInteger(response.usage.completion_tokens)) {
        throw new Error('maintenance-provider-usage-unavailable');
      }
      const costMicrousd = estimateCostMicrousd({
        model,
        inputTokens: response.usage.prompt_tokens,
        outputTokens: response.usage.completion_tokens,
      });
      if (!Number.isSafeInteger(costMicrousd) || costMicrousd < 0) {
        throw new Error('maintenance-provider-cost-unavailable');
      }
      return {
        content: maintenanceHarnessContent(response),
        usage: {
          inputTokens: response.usage.prompt_tokens,
          outputTokens: response.usage.completion_tokens,
          costMicrousd,
        },
      };
    },
  };
}

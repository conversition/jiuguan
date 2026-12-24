/**
 * proxy 包 - OpenAI 兼容客户端（chat/completions + SSE 流式 + tools）
 * 端点：{baseUrl}/v1/chat/completions；支持非流式（工具调用首选）与流式（正文渲染）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ProviderConfig } from './config.ts';
import { requestFailureReasonFromBody, type ProviderRequestFailureReason } from './request-failure-reason.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ChatContent | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
  /** 部分网关要求（Anthropic 转换层） */
  type?: string;
}

export type ChatContent = string | ChatContentPart[];

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: Record<string, unknown>[];
  tool_choice?: 'auto' | 'none' | 'required' | Record<string, unknown>;
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  extraBody?: Record<string, unknown>;
  /** Host asks the official DeepSeek transport for bounded, non-thinking JSON output. */
  deepseekJsonOutput?: boolean;
  /** Require the exact official DeepSeek Flash vision transport before sending any frames. */
  officialDeepSeekVisionRequired?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Provider 已归一化的真实用量。可选细分字段缺失时必须保持 undefined，不能伪装成 0。 */
export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_input_tokens?: number;
  /** Explicitly reported uncached input; absent means unknown, never zero by default. */
  uncached_input_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string;
  usage?: ChatUsage | null;
  streamDiagnostics?: { sseEvents: number; reasoningChars: number; unknownDeltaKeys?: readonly string[] };
  /** 原始响应（调试） */
  raw: unknown;
}

/** Process-local evidence, attached only by the exact official transport with redirects disabled. */
export interface OfficialDeepSeekModelEvidence {
  readonly requestedModel: string;
  readonly reportedModel: string;
  readonly identity: 'official-response-reported';
  readonly requestDigest: string;
  readonly runId: string;
}
const officialDeepSeekEvidence = new WeakMap<object, { evidence: OfficialDeepSeekModelEvidence; responseDigest: string }>();
function responseEvidenceDigest(value: ChatResponse): string {
  return createHash('sha256').update(JSON.stringify({ content: value.content, toolCalls: value.toolCalls,
    finishReason: value.finishReason, usage: value.usage })).digest('hex');
}
export function officialDeepSeekRequestDigest(value: Pick<ChatRequest, 'model' | 'messages' | 'temperature' | 'max_tokens'>): string {
  return `sha256:${createHash('sha256').update(JSON.stringify({ model: value.model, messages: value.messages,
    temperature: value.temperature, max_tokens: value.max_tokens })).digest('hex')}`;
}
export function readOfficialDeepSeekModelEvidence(value: unknown): OfficialDeepSeekModelEvidence | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = officialDeepSeekEvidence.get(value);
  return record && responseEvidenceDigest(value as ChatResponse) === record.responseDigest ? record.evidence : undefined;
}
/** Copy only evidence already attached to an unchanged, validated response. */
export function transferOfficialDeepSeekModelEvidence(source: unknown, target: ChatResponse): void {
  const evidence = readOfficialDeepSeekModelEvidence(source);
  if (evidence && responseEvidenceDigest(source as ChatResponse) === responseEvidenceDigest(target))
    officialDeepSeekEvidence.set(target, { evidence, responseDigest: responseEvidenceDigest(target) });
}

/** 仅供宿主观测与准入使用；Registry 只向 Provider SPI 透传 runId，不下传其余本地元数据。 */
export type ModelCallLane =
  | 'turn_final'
  | 'director_storyboard'
  | 'permissive_writer'
  | 'interactive_prelude'
  | 'context_compiler'
  | 'worldbook_preparation'
  | 'worldbook_digest'
  | 'variable_compile'
  | 'rolling_summary'
  | 'director_cue'
  | 'worldbook_refinement'
  | 'post_turn_extract'
  | 'visual_seed'
  | 'plain_turn_repair'
  | 'story_index'
  | 'aql_replan'
  | 'quiet_generate'
  | 'storyboard'
  | 'video_prompt'
  | 'maintenance'
  | 'style_compile'
  | 'skill_compile'
  | 'skill_evaluate'
  | 'skill_sample'
  | 'skill_quality'
  | 'preference'
  | 'arc'
  | 'npc'
  | 'critic'
  | 'rp_child_analysis'
  | 'character_learning'
  | 'voice_director'
  | 'unclassified';

/** 单次酒馆内部模型调用的稳定身份。CLI 客户端可忽略该元数据。 */
export interface ChatProviderCall {
  runId?: string;
  parentRunId?: string;
  sessionId?: string;
  round?: number;
  lane?: ModelCallLane;
  callIndex?: number;
  /** Host-only operation phase; never included in provider request payloads. */
  turnOperationPhase?: 'body-continuation' | 'body-rate-limit-retry' | 'body-segment-prose' | 'body-segment-structure';
  /** Host-owned absolute wall deadline; arbitration includes queueing time, never sent in model payloads. */
  deadlineAt?: string;
  /** Host-only synchronous fence at the granted physical dispatch; never part of Provider payloads. */
  beforeDispatch?: () => void;
  /** Host-only synchronous fence immediately before the Registry enters its adapter. */
  beforeAdapterDispatch?: () => void;
  /**
   * 宿主为受控调用设置的单次逻辑调用传输尝试硬上限。
   * 普通主对话不设置，继续使用客户端默认重试策略；Provider 适配器不得提高该值。
   */
  maxTransportAttempts?: number;
  /** Host-only per-call non-stream transport timeout; bounded to five minutes. */
  transportTimeoutMs?: number;
}

/** OpenAI-compatible SSE 工具参数分片的稳定身份；旧两参数回调可忽略第三参。 */
export interface ChatToolArgumentDelta {
  index: number;
  id?: string;
  nameDelta?: string;
}

/**
 * 酒馆生成链路依赖的最小客户端形状。
 *
 * server 注入 Registry-backed 实现；独立 CLI 继续直接使用 OpenAICompatibleClient。
 * 业务层只依赖此窄接口，避免长持某个可能被热卸载的 Provider adapter。
 */
export interface ChatCompletionClient {
  complete(req: ChatRequest, signal?: AbortSignal, call?: ChatProviderCall): Promise<ChatResponse>;
  stream(
    req: ChatRequest,
    onDelta: (delta: string) => void,
    onToolArg?: (name: string, argsDelta: string, delta?: ChatToolArgumentDelta) => void,
    signal?: AbortSignal,
    call?: ChatProviderCall,
  ): Promise<ChatResponse>;
  listModels?(signal?: AbortSignal): Promise<string[]>;
  modelName?(): string;
  /** P13-C 等可选执行器只能在能力被宿主明确证明时启用；缺省视为全部 false。 */
  capabilities?(): { readonly stream: boolean; readonly tools: boolean };
}

export class OpenAICompatibleError extends Error {
  /** Bounded hint derived at the HTTP boundary; never contains upstream text. */
  readonly requestFailureReason?: ProviderRequestFailureReason;
  constructor(
    message: string,
    public status?: number,
    public body?: unknown,
    public retryAfterSeconds?: number,
    requestFailureReason?: ProviderRequestFailureReason,
  ) {
    super(message);
    this.name = 'OpenAICompatibleError';
    this.requestFailureReason = requestFailureReason;
  }
}

/** A completed provider response explicitly reported finish_reason=content_filter. */
export class ProviderContentFilteredError extends Error {
  constructor() {
    super('provider-content-filtered');
    this.name = 'ProviderContentFilteredError';
  }
}

/** 回合中止信号错误：用户主动停止生成时由 stream 抛出，调用方捕获后落库部分正文 */
export class AbortTurnError extends Error {
  constructor() {
    super('回合生成已中止');
    this.name = 'AbortTurnError';
  }
}

/** SSE 流式解析：逐行读 response.body，回调 data 块，并报告协议终态。 */
export async function streamSSE(
  body: ReadableStream<Uint8Array>,
  onData: (json: unknown) => void,
  signal?: AbortSignal,
  onFirstBytes?: () => void,
  onBytes?: () => void,
): Promise<{ sawDone: boolean; malformedData: number }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let malformedData = 0;
  let sawBytes = false;
  const cancelForAbort = () => {
    // Some fetch implementations resolve a pending read as EOF on abort instead
    // of rejecting it. Explicit cancellation closes the upstream body in both
    // cases; never forward signal.reason because it may contain caller data.
    void reader.cancel(new AbortTurnError()).catch(() => {});
  };
  if (signal?.aborted) cancelForAbort();
  else signal?.addEventListener('abort', cancelForAbort, { once: true });
  const consume = (line: string): boolean => {
    const t = line.trim();
    if (!t.startsWith('data:')) return false;
    const payload = t.slice(5).trim();
    if (!payload) return false;
    if (payload === '[DONE]') return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      malformedData++;
      return false;
    }
    // Consumer failures are application errors, not malformed SSE. Propagate
    // them so a partially consumed tool call can never be committed as success.
    onData(parsed);
    return false;
  };
  const closeReader = async (): Promise<void> => {
    try {
      await reader.cancel();
    } catch {
      // Best effort close when stream finishes on [DONE].
    }
  };
  try {
    while (true) {
      // 不直接写 ReadableStreamReadResult<Uint8Array>：该全局类型只在 DOM lib 里，
      // 插件自带的 tsconfig 没有它（报 TS2304）。用 reader 自身的返回类型推导，
      // 仍是 discriminated union，done=true 后 value 照常收窄为 undefined。
      let item: Awaited<ReturnType<typeof reader.read>>;
      try { item = await reader.read(); }
      catch (error) {
        if (signal?.aborted) throw error;
        // Only classify failure of the underlying reader; callbacks below may
        // reject for source/policy reasons and must never trigger recovery.
        throw Object.assign(new Error('stream-read-failed', { cause: error }),
          { diagnosticCode: 'provider-transport-failed' as const });
      }
      const { done, value } = item;
      if (done) break;
      if (value.byteLength > 0) onBytes?.();
      if (!sawBytes && value.byteLength > 0) {
        sawBytes = true;
        try { onFirstBytes?.(); } catch { /* Observability cannot break a stream. */ }
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (consume(line)) {
          await closeReader();
          return { sawDone: true, malformedData };
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() && consume(buffer)) {
      await closeReader();
      return { sawDone: true, malformedData };
    }
    return { sawDone: false, malformedData };
  } catch (error) {
    // A parser/consumer/read failure must terminate the upstream body. Keep the
    // original failure authoritative even when cancellation itself also fails.
    try {
      await reader.cancel(error);
    } catch {
      // Best effort only: the caller needs the original application error.
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancelForAbort);
    try {
      reader.releaseLock();
    } catch {
      // A stream may already have released/invalidated the lock while failing.
    }
  }
}

// ── 网关容错重试（2026-08-23）：opencode.ai 对大体量请求间歇 5xx / 超时 / 200 空响应
// 小请求稳定、体量一大就随机翻车（酒馆回合 + 导演分镜同受影响）。重试可吸收瞬时故障。
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Bounded header scalar only; no response headers or bodies enter telemetry. */
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = /^\d+$/u.test(value) ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(300, Math.max(1, Math.ceil(seconds)));
}
/** 总尝试次数（= 重试次数 + 1） */
const MAX_ATTEMPTS = 3;
const LEGACY_OPENCODE_ZEN_GO_CHAT_PATH = '/zen/go/v1/chat/completions';
export interface OpenAICompatibleClientOptions {
  /**
   * 单次逻辑调用允许发出的 HTTP 请求总数。生产默认保留三次容错；
   * operational replay 会显式设为 1，使操作者授权的请求次数成为物理硬上限。
   */
  readonly maxAttempts?: number;
}
/** 防止恶意/畸形兼容上游用超大 index 构造稀疏数组拖垮事件循环。 */
const MAX_STREAM_TOOL_CALLS = 128;

/** Some relays stream a single OpenAI completion message instead of deltas. */
function parseStreamMessageSnapshot(value: unknown): { content: string | null; toolCalls: ToolCall[] } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const message = value as Record<string, unknown>;
  if (message.role !== undefined && message.role !== 'assistant') return;
  const content = message.content ?? null;
  const calls = message.tool_calls === undefined ? [] : message.tool_calls;
  if ((content !== null && typeof content !== 'string') || !Array.isArray(calls) || calls.length > MAX_STREAM_TOOL_CALLS) return;
  const toolCalls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const value of calls) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const call = value as Record<string, unknown>;
    if (typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id)
      || (call.type !== undefined && call.type !== 'function') || !call.function
      || typeof call.function !== 'object' || Array.isArray(call.function)) return;
    const fn = call.function as Record<string, unknown>;
    if (typeof fn.name !== 'string' || !fn.name.trim()
      || typeof fn.arguments !== 'string' || !fn.arguments.trim()) return;
    ids.add(call.id);
    toolCalls.push({ id: call.id, name: fn.name, arguments: fn.arguments });
  }
  return content?.trim() || toolCalls.length ? { content, toolCalls } : undefined;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(new AbortTurnError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new AbortTurnError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

function isRetryableStatus(code: number): boolean {
  return RETRYABLE_STATUS.has(code);
}

/**
 * The legacy OpenCode Zen/Go chat gateway rejects otherwise valid requests
 * without a per-call session UUID. Keep this compatibility header pinned to
 * that exact HTTPS endpoint so arbitrary OpenAI-compatible providers never
 * receive gateway-specific metadata.
 */
function isLegacyOpenCodeZenGoChatEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:'
      && url.hostname === 'opencode.ai'
      && !url.port
      && !url.username
      && !url.password
      && url.pathname === LEGACY_OPENCODE_ZEN_GO_CHAT_PATH
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

function hasFilteredChoice(choices: unknown): boolean {
  return Array.isArray(choices) && choices.some(choice => choice?.finish_reason === 'content_filter');
}

/** 判定「无效空响应」：请求要求产出（正文或工具调用），响应却两者皆空 → 网关/模型静默失败，值得重试 */
function isInvalidEmpty(res: ChatResponse, req: ChatRequest): boolean {
  if (res.finishReason === 'content_filter') return false;
  if (res.content && res.content.trim()) return false;
  if (res.toolCalls.length > 0) return false;
  // 有正文或工具调用都算有产出；仅当两样都没有才视为空失败（后果由上层 safeParse/落库判空）
  return true;
}

function hasImageContent(messages: ChatMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
}

function supportsVisionModel(model: string): boolean {
  // A transport's multimodal support says nothing about arbitrary model aliases.
  const m = model.toLowerCase();
  if (/text[-_ ]?only|no[-_ ]?vision|(?:^|[-_/])(?:embedding|audio|transcribe|tts|realtime|instruct-text)(?:[-_/]|$)/.test(m)) return false;
  return /^(?:openai\/)?(?:gpt-4(?:o|\.1)(?:-mini|-nano)?|o3(?:-pro)?|o4-mini|gpt-5(?:\.\d+)?(?:-mini|-nano|-pro)?)(?:-\d{4}-\d\d-\d\d)?$/.test(m)
    || /^(?:anthropic\/)?claude-(?:3(?:[.-][57])?-(?:opus|sonnet|haiku)|(?:opus|sonnet|haiku)-4(?:[.-]\d+)?|4-(?:sonnet|opus))(?:-\d{8}|-latest)?$/.test(m)
    || /^(?:google\/)?gemini-(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?)-(?:flash(?:-lite)?|pro)(?:-\d{3}|-latest|-preview)?$/.test(m)
    || /^(?:qwen\/)?qwen(?:2(?:\.5)?|3)?-vl(?:-(?:plus|max|chat|\d+b|instruct|thinking))*$/.test(m)
    || /^(?:meta-llama\/)?llama-3\.2-(?:11|90)b-vision(?:-instruct)?$/.test(m)
    || /^(?:mistralai\/)?pixtral-(?:large|12b)(?:-\d{4}|-latest)?$/.test(m)
    || /^(?:llava|kimi-vl)(?:-[\w.]+)*$/.test(m);
}

export function supportsVisionInput(model:string,endpoint:string){
  return isOfficialDeepSeekEndpoint(endpoint)
    ? ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model)
    : supportsVisionModel(model);
}
function assertVisionReady(req: ChatRequest, model: string, endpoint: string): void {
  // Keep user-attached images working with explicitly named compatible endpoints.
  // Automatic art review only uses the stricter supportsVisionInput gate above.
  const explicitAlias = !isOfficialDeepSeekEndpoint(endpoint) && /(?:^|[-_/])vision$/i.test(model)
    && !/text[-_ ]?only|no[-_ ]?vision|o3-mini|llama-3\.2-(?:1b|3b)/i.test(model);
  if (hasImageContent(req.messages) && !explicitAlias && !supportsVisionInput(model,endpoint)) {
    throw new OpenAICompatibleError(`当前模型未声明支持图片输入，请在 Provider 面板切换到支持 vision/多模态的模型后重试。`, 400);
  }
}
function assertOfficialDeepSeekVision(req: ChatRequest, payload: Record<string, unknown>, endpoint: string): void {
  if (req.officialDeepSeekVisionRequired === undefined || req.officialDeepSeekVisionRequired === false) return;
  if (req.officialDeepSeekVisionRequired !== true || !isOfficialDeepSeekEndpoint(endpoint) || payload.model !== 'deepseek-flash'
    || !Array.isArray(payload.messages) || !hasImageContent(payload.messages as ChatMessage[])) throw new Error('deepseek-official-vision-required');
}

/** 单次尝试超时：首轮用配置全超时；重试轮缩到 ≤60s，避免失败链把单次调用拖成 N×全超时 */
function attemptTimeoutMs(cfg: ProviderConfig, attempt: number): number {
  return attempt === 0 ? cfg.timeoutMs : Math.min(cfg.timeoutMs, 60_000);
}

/** Explicit overrides and short test timeouts retain their request-start deadline. */
export function streamFirstDeltaBudget(timeoutMs: number, configured: string | undefined): {
  firstDeltaTimeoutMs: number; startFirstDeltaBeforeHeaders: boolean;
} {
  const parsed = Number(configured);
  if (configured && /^\d+$/u.test(configured) && Number.isSafeInteger(parsed) && parsed > 0) {
    return { firstDeltaTimeoutMs: Math.min(parsed, 2_147_483_647), startFirstDeltaBeforeHeaders: true };
  }
  if (timeoutMs < 30_000) return { firstDeltaTimeoutMs: timeoutMs, startFirstDeltaBeforeHeaders: true };
  return { firstDeltaTimeoutMs: Math.max(timeoutMs, 240_000), startFirstDeltaBeforeHeaders: false };
}

function isOfficialDeepSeekEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && !url.port
      && url.pathname === '/v1/chat/completions' && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

/** DeepSeek's default thinking mode rejects forced tool choice; explicit caller settings still win. */
function withDeepSeekForcedToolDefault(body: Record<string, unknown>, endpoint: string): Record<string, unknown> {
  if (!Array.isArray(body.tools) || body.tools.length === 0
    || body.thinking !== undefined || body.reasoning_effort !== undefined) return body;
  const choice = body.tool_choice;
  const named = choice && typeof choice === 'object' && !Array.isArray(choice)
    ? choice as Record<string, unknown> : undefined;
  const fn = named?.type === 'function' && named.function && typeof named.function === 'object'
    && !Array.isArray(named.function) ? named.function as Record<string, unknown> : undefined;
  if (choice !== 'required' && !(typeof fn?.name === 'string' && fn.name.trim())) return body;
  if (!isOfficialDeepSeekEndpoint(endpoint)) return body;
  return { ...body, thinking: { type: 'disabled' } };
}

/** The marker is host-only: never send DeepSeek-specific fields to a different endpoint. */
function withDeepSeekJsonOutput(body: Record<string, unknown>, endpoint: string, requested: boolean | undefined): Record<string, unknown> {
  if (requested === undefined || requested === false) return body;
  if (requested !== true) throw new Error('deepseek-json-mode-invalid');
  if (!isOfficialDeepSeekEndpoint(endpoint)) return body;
  if (body.thinking !== undefined || body.reasoning_effort !== undefined || body.response_format !== undefined)
    throw new Error('deepseek-json-mode-conflict');
  return { ...body, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } };
}

export function normalizeOpenAIBaseUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/u, '');
  if (!base) return '';
  return base.endsWith('/v1') ? base : `${base}/v1`;
}

export class OpenAICompatibleClient {
  private readonly maxAttempts: number;
  private readonly strictLiveTransport: boolean;

  constructor(private cfg: ProviderConfig, options: OpenAICompatibleClientOptions = {}) {
    const strict = process.env.JG_SKILL_RECOVERY_LIVE_STRICT_TRANSPORT;
    if (strict !== undefined && strict !== '0' && strict !== '1') {
      throw new Error('skill-recovery-live-strict-transport-invalid');
    }
    this.strictLiveTransport = strict === '1';
    const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
      throw new Error(`maxAttempts must be an integer in 1..${MAX_ATTEMPTS}`);
    }
    this.maxAttempts = maxAttempts;
  }

  private attemptLimit(call?: ChatProviderCall): number {
    const requested = call?.maxTransportAttempts;
    if (requested === undefined) return this.strictLiveTransport ? 1 : this.maxAttempts;
    if (!Number.isSafeInteger(requested) || requested < 1) {
      throw new Error('maxTransportAttempts must be a positive integer');
    }
    return Math.min(requested, this.strictLiveTransport ? 1 : this.maxAttempts);
  }

  modelName(): string { return this.cfg.model; }
  capabilities(): { readonly stream: true; readonly tools: true } {
    return { stream: true, tools: true };
  }

  private get base(): string {
    // Accept either a gateway root or its versioned API base. Preserve proxy
    // prefixes and resolve once so chat and models never request /v1/v1.
    return normalizeOpenAIBaseUrl(this.cfg.baseUrl);
  }

  private headers(endpoint?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (endpoint !== undefined && isLegacyOpenCodeZenGoChatEndpoint(endpoint)) {
      headers['x-opencode-session'] = randomUUID();
    }
    return headers;
  }

  /** 列出可用模型 */
  async listModels(signal?: AbortSignal): Promise<string[]> {
    const timeoutSignal = AbortSignal.timeout(15000);
    const res = await fetch(`${this.base}/models`, {
      method: 'GET',
      headers: this.headers(),
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    if (!res.ok) throw new OpenAICompatibleError(`models 请求失败 HTTP ${res.status}`, res.status);
    const json = (await res.json()) as { data?: { id: string }[] };
    return (json.data ?? []).map((m) => m.id);
  }

  /** 非流式调用（工具调用首选：一次拿到完整结构化输出；5xx/超时/200空自动重试） */
  async complete(req: ChatRequest, signal?: AbortSignal, call?: ChatProviderCall): Promise<ChatResponse> {
    const transportTimeoutMs=call?.transportTimeoutMs;
    if(transportTimeoutMs!==undefined&&(!Number.isSafeInteger(transportTimeoutMs)||transportTimeoutMs<1||transportTimeoutMs>300_000))throw new Error('transportTimeoutMs invalid');
    let lastErr: OpenAICompatibleError | Error | null = null;
    const maxAttempts = this.attemptLimit(call);
    const endpoint = `${this.base}/chat/completions`;
    const rejectRedirects = isLegacyOpenCodeZenGoChatEndpoint(endpoint)
      || (req.deepseekJsonOutput === true && isOfficialDeepSeekEndpoint(endpoint));
    // One UUID identifies one logical call; physical retries must reuse it.
    const headers = this.headers(endpoint);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw new AbortTurnError();
      const payload = injectCacheControl(
        withDeepSeekJsonOutput(withDeepSeekForcedToolDefault({
          model: req.model ?? this.cfg.model,
          messages: req.messages,
          ...(req.tools?.length ? { tools: req.tools, tool_choice: req.tool_choice ?? 'auto' } : {}),
          temperature: req.temperature,
          max_tokens: req.max_tokens,
          stream: false,
          ...req.extraBody,
        }, endpoint), endpoint, req.deepseekJsonOutput),
        this.cfg.kind,
      );
      if (!Array.isArray(payload.messages)) throw new OpenAICompatibleError('messages 必须为数组', 400);
      assertOfficialDeepSeekVision(req, payload, endpoint);
      assertVisionReady({ ...req, messages: payload.messages as ChatMessage[] }, String(payload.model ?? this.cfg.model), endpoint);
      let res: Response;
      try {
        const timeoutSignal = AbortSignal.timeout(transportTimeoutMs ?? attemptTimeoutMs(this.cfg, attempt));
        res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
          ...(this.strictLiveTransport || rejectRedirects || hasImageContent(payload.messages as ChatMessage[])
            ? { redirect: 'error' as const } : {}),
        });
      } catch (e) {
        if (signal?.aborted) throw new AbortTurnError();
        // 网络层 / 超时：可重试
        lastErr = e as Error;
        if (attempt < maxAttempts - 1) { await sleep(600 * (attempt + 1), signal); continue; }
        throw e;
      }

      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        if (signal?.aborted) throw new AbortTurnError();
        throw e;
      }
      if (signal?.aborted) throw new AbortTurnError();
      if (!res.ok) {
        const err = new OpenAICompatibleError(`chat/completions 失败 HTTP ${res.status}`, res.status, text,
          res.status === 429 ? retryAfterSeconds(res) : undefined, requestFailureReasonFromBody(text));
        if (isRetryableStatus(res.status) && attempt < maxAttempts - 1) {
          lastErr = err;
          await sleep(600 * (attempt + 1), signal);
          continue;
        }
        throw err;
      }

      let parsed: ChatResponse;
      try {
        parsed = parseChatResponse(JSON.parse(text));
      } catch (e) {
        // 200 但响应体非 JSON（网关截断/异常体）→ 视作空失败重试
        const err = new OpenAICompatibleError(`chat/completions 响应非 JSON: ${text.slice(0, 120)}`, res.status, text);
        if (attempt < maxAttempts - 1) { lastErr = err; await sleep(600 * (attempt + 1), signal); continue; }
        throw err;
      }

      // 200 但「无正文且无工具调用」的空响应 → 重试（静默吞掉会让上层拿空结果）
      if (isInvalidEmpty(parsed, req) && attempt < maxAttempts - 1) {
        lastErr = new OpenAICompatibleError('chat/completions 空响应（无正文且无工具调用），重试', res.status, text);
        await sleep(600 * (attempt + 1), signal);
        continue;
      }
      const reportedModel = (parsed.raw as { model?: unknown } | null)?.model;
      const requestedModel = payload.model;
      if (rejectRedirects && isOfficialDeepSeekEndpoint(endpoint)
        && typeof requestedModel === 'string' && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'].includes(requestedModel)
        && typeof call?.runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(call.runId)
        && typeof reportedModel === 'string' && /^deepseek-[A-Za-z0-9._-]{1,64}$/u.test(reportedModel)) {
        const evidence = Object.freeze({ requestedModel, reportedModel, identity: 'official-response-reported' as const,
          runId: call.runId,
          requestDigest: officialDeepSeekRequestDigest({ model: requestedModel, messages: payload.messages as ChatMessage[],
            temperature: payload.temperature as number | undefined, max_tokens: payload.max_tokens as number | undefined }) });
        officialDeepSeekEvidence.set(parsed, { evidence, responseDigest: responseEvidenceDigest(parsed) });
      }
      return parsed;
    }
    throw lastErr ?? new OpenAICompatibleError('chat/completions 请求失败（重试耗尽）');
  }

  /** 流式调用（正文渲染：逐块回调 delta；5xx/超时/200空自动重试，用户中止不重试）
   *  @param onDelta   content 增量（assistant 正文逐字）
   *  @param onToolArg 工具参数增量（function.arguments 分片，用于真流式提取 prose）
   *  @param signal    外部中止信号（用户停止生成；中止时抛 AbortTurnError，调用方落库部分正文）
   */
  async stream(
    req: ChatRequest,
    onDelta: (delta: string) => void,
    onToolArg?: (name: string, argsDelta: string, delta?: ChatToolArgumentDelta) => void,
    signal?: AbortSignal,
    call?: ChatProviderCall,
  ): Promise<ChatResponse> {
    let lastErr: OpenAICompatibleError | Error | null = null;
    const maxAttempts = this.attemptLimit(call);
    const endpoint = `${this.base}/chat/completions`;
    const rejectRedirects = isLegacyOpenCodeZenGoChatEndpoint(endpoint)
      || (req.deepseekJsonOutput === true && isOfficialDeepSeekEndpoint(endpoint));
    // One UUID identifies one logical call; physical retries must reuse it.
    const headers = this.headers(endpoint);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw new AbortTurnError();
      // 外部取消与超时合并：任一触发即中止（Node 22 AbortSignal.any）；每次尝试重建超时，避免累加过期信号
      const transportStartedAt = Date.now();
      let headersMs: number | null = null;
      let firstBytesMs: number | null = null;
      let reasoningChars = 0;
      const reportTimeout = () => {
        const safeRun = call?.runId && /^[A-Za-z0-9_-]{1,128}$/u.test(call.runId) ? call.runId : 'unavailable';
        try { console.warn(`[Provider流超时] run=${safeRun} / attempt=${attempt + 1} / headersMs=${headersMs ?? 'none'} / firstBytesMs=${firstBytesMs ?? 'none'} / elapsedMs=${Math.max(0, Date.now() - transportStartedAt)} / reasoningChars=${reasoningChars}`); }
        catch { /* Diagnostics must not replace the timeout. */ }
      };
      const model = req.model ?? this.cfg.model;
      const payload = withDeepSeekJsonOutput(withDeepSeekForcedToolDefault({
        model,
        messages: req.messages,
        ...(req.tools?.length ? {
          tools: req.tools,
          ...(req.tool_choice === undefined ? {} : { tool_choice: req.tool_choice }),
        } : {}),
        temperature: req.temperature,
        max_tokens: req.max_tokens,
        stream: true,
        ...req.extraBody,
      }, endpoint), endpoint, req.deepseekJsonOutput);
      if (!Array.isArray(payload.messages)) throw new OpenAICompatibleError('messages 必须为数组', 400);
      assertOfficialDeepSeekVision(req, payload, endpoint);
      assertVisionReady({ ...req, messages: payload.messages as ChatMessage[] }, String(payload.model ?? this.cfg.model), endpoint);

      // The upstream may spend a long time generating. Bound silence instead of
      // total duration; the caller's independent deadline remains authoritative.
      const idle = new AbortController();
      const timeoutSignal = idle.signal;
      const { firstDeltaTimeoutMs, startFirstDeltaBeforeHeaders } = streamFirstDeltaBudget(
        this.cfg.timeoutMs, process.env.JG_FIRST_DELTA_TIMEOUT_MS,
      );
      let hasVisibleDelta = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const renewIdle = () => {
        clearTimeout(idleTimer);
        if (timeoutSignal.aborted) return;
        // Before visible output, production requests need the same generous
        // silence budget as the first-delta deadline, including before headers.
        const idleMs = hasVisibleDelta || startFirstDeltaBeforeHeaders
          ? this.cfg.timeoutMs : firstDeltaTimeoutMs;
        idleTimer = setTimeout(() => idle.abort(new DOMException('Provider stream inactive', 'TimeoutError')), idleMs);
        idleTimer.unref?.();
      };
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      renewIdle();
      let firstDeltaTimer: ReturnType<typeof setTimeout> | undefined;
      const startFirstDeltaTimer = () => {
        firstDeltaTimer = setTimeout(() => idle.abort(new DOMException('Provider stream first visible delta timeout', 'TimeoutError')), firstDeltaTimeoutMs);
        firstDeltaTimer.unref?.();
      };
      if (startFirstDeltaBeforeHeaders) startFirstDeltaTimer();
      try {
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: combined,
          ...(this.strictLiveTransport || rejectRedirects || hasImageContent(payload.messages as ChatMessage[])
            ? { redirect: 'error' as const } : {}),
        });
        headersMs = Math.max(0, Date.now() - transportStartedAt);
        if (!startFirstDeltaBeforeHeaders) startFirstDeltaTimer();
        renewIdle();
      } catch (e) {
        // 网络层 / 超时中止：先区分用户取消（AbortTurnError）与瞬时故障（可重试）
        if (signal?.aborted) throw new AbortTurnError();
        if (timeoutSignal.aborted) reportTimeout();
        const failure = timeoutSignal.aborted ? timeoutSignal.reason : e;
        lastErr = failure as Error;
        if (attempt < maxAttempts - 1) { await sleep(600 * (attempt + 1), signal); continue; }
        throw failure;
      }

      if (!res.ok) {
        let text: string;
        try { text = await res.text(); }
        catch (error) {
          if (signal?.aborted) throw new AbortTurnError();
          if (timeoutSignal.aborted) { reportTimeout(); throw timeoutSignal.reason; }
          throw error;
        }
        const err = new OpenAICompatibleError(`stream 失败 HTTP ${res.status}`, res.status, text,
          res.status === 429 ? retryAfterSeconds(res) : undefined, requestFailureReasonFromBody(text));
        if (isRetryableStatus(res.status) && attempt < maxAttempts - 1) {
          lastErr = err;
          await sleep(600 * (attempt + 1), signal);
          continue;
        }
        throw err;
      }
      if (!res.body) throw new OpenAICompatibleError('响应无 body');

      let content = '';
      let finishReason = '';
      let filteredTerminal = false;
      let usage: ChatResponse['usage'] = null;
      let sseEvents = 0;
      const unknownDeltaKeys = new Set<string>();
      const toolCalls: ToolCall[] = [];
      let messageSnapshot: unknown;
      let ambiguousSnapshot = false;
      /** 本次尝试已向调用方派发的增量数（决定空响应能否安全重试：已派过增量则不再重试，避免正文重复） */
      let emitted = 0;
      const markVisible = (): void => { hasVisibleDelta = true; clearTimeout(firstDeltaTimer); renewIdle(); };
      const emitDelta = (c: string): void => { emitted++; markVisible(); onDelta(c); };
      const emitToolArg = (n: string, a: string, delta: ChatToolArgumentDelta): void => {
        emitted++;
        markVisible();
        onToolArg?.(n, a, delta);
      };

      try {
        const terminal = await streamSSE(res.body, (json) => {
          sseEvents++;
          const chunk = json as {
            choices?: { index?: number; delta?: { content?: string | null; tool_calls?: unknown[]; reasoning_content?: unknown; reasoning?: unknown };
              message?: unknown; finish_reason?: string | null }[];
            usage?: unknown;
          };
          // 任一 choice 的过滤终态优先于同帧的正文、工具解析和取消。
          if (hasFilteredChoice(chunk.choices)) {
            filteredTerminal = true;
            finishReason = 'content_filter';
          }
          if (chunk.usage !== undefined && chunk.usage !== null) usage = parseChatUsage(chunk.usage);
          const choice = chunk.choices?.[0];
          if (!choice) return;
          for (const reasoning of [choice.delta?.reasoning_content, choice.delta?.reasoning]) {
            if (typeof reasoning === 'string') reasoningChars += reasoning.length;
          }
          if (choice.delta && typeof choice.delta === 'object') {
            for (const key of Object.keys(choice.delta)) {
              if (key && !['role', 'content', 'tool_calls', 'reasoning_content', 'reasoning', 'refusal'].includes(key)
                && unknownDeltaKeys.size < 8) unknownDeltaKeys.add(key);
            }
          }
          if (signal?.aborted) throw new AbortTurnError();
          if (!filteredTerminal && choice.message != null) {
            if (messageSnapshot !== undefined || chunk.choices?.length !== 1 || (choice.index ?? 0) !== 0) ambiguousSnapshot = true;
            else messageSnapshot = choice.message;
          }
          if (!filteredTerminal && choice.delta?.content) {
            content += choice.delta.content;
            emitDelta(choice.delta.content);
          }
          if (choice.delta?.tool_calls) {
            for (const [pos, value] of choice.delta.tool_calls.entries()) {
              if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new OpenAICompatibleError('stream tool_calls 增量结构非法');
              }
              const tc = value as Record<string, unknown>;
              const rawId = tc.id;
              const rawIndex = resolveStreamToolCallIndex(toolCalls, tc.index, rawId, pos);
              if (!Number.isSafeInteger(rawIndex)
                || (rawIndex as number) < 0
                || (rawIndex as number) >= MAX_STREAM_TOOL_CALLS) {
                throw new OpenAICompatibleError('stream tool_calls index 非法');
              }
              const idx = rawIndex as number;
              const rawFunction = tc.function;
              if (rawId !== undefined && typeof rawId !== 'string') {
                throw new OpenAICompatibleError('stream tool_calls id 非法');
              }
              if (rawFunction !== undefined
                && (!rawFunction || typeof rawFunction !== 'object' || Array.isArray(rawFunction))) {
                throw new OpenAICompatibleError('stream tool_calls function 非法');
              }
              const functionDelta = rawFunction as Record<string, unknown> | undefined;
              const nameDelta = functionDelta?.name;
              const argumentsDelta = functionDelta?.arguments;
              if (nameDelta !== undefined && typeof nameDelta !== 'string') {
                throw new OpenAICompatibleError('stream tool_calls name 非法');
              }
              if (argumentsDelta !== undefined && typeof argumentsDelta !== 'string') {
                throw new OpenAICompatibleError('stream tool_calls arguments 非法');
              }
              // 过滤后仍校验工具结构，但不再累积或派发工具参数。
              if (filteredTerminal) continue;
              toolCalls[idx] = toolCalls[idx] ?? { id: rawId ?? '', name: '', arguments: '' };
              if (rawId) toolCalls[idx].id = rawId;
              if (nameDelta) toolCalls[idx].name += nameDelta;
              if (typeof argumentsDelta === 'string') {
                toolCalls[idx].arguments += argumentsDelta;
              }
              // id、name 和 arguments 可以分别到达；即使当前没有参数文本，也必须
              // 把结构身份交给 Registry sink，避免多工具调用在流中串线。
              if (onToolArg && (
                rawId !== undefined
                || nameDelta !== undefined
                || argumentsDelta !== undefined
              )) {
                emitToolArg(toolCalls[idx].name, argumentsDelta ?? '', {
                  index: idx,
                  ...(rawId ? { id: rawId } : {}),
                  ...(nameDelta ? { nameDelta } : {}),
                });
              }
            }
          }
          if (!filteredTerminal && choice.finish_reason) finishReason = choice.finish_reason;
        }, combined, () => { firstBytesMs = Math.max(0, Date.now() - transportStartedAt); }, renewIdle);
        if (filteredTerminal && (signal?.aborted || timeoutSignal.aborted || terminal.malformedData > 0)) {
          throw new ProviderContentFilteredError();
        }
        if (signal?.aborted) throw new AbortTurnError();
        // Cancelling a pending reader may resolve it as EOF. A deadline is not
        // a normal stream ending, even if finish_reason arrived beforehand.
        // An idle timeout remains authoritative even if cancellation yielded EOF.
        if (timeoutSignal.aborted) throw timeoutSignal.reason;
        if (terminal.malformedData > 0) {
          const err = new OpenAICompatibleError(`stream 含 ${terminal.malformedData} 个损坏 data 块`);
          if (emitted === 0 && attempt < maxAttempts - 1) {
            lastErr = err;
            await sleep(600 * (attempt + 1), signal);
            continue;
          }
          throw err;
        }
        // Some compatible vendors omit [DONE] but still emit finish_reason.
        // A bare EOF with neither marker is truncated and must never be committed.
        if (!terminal.sawDone && !finishReason) {
          const err = Object.assign(new OpenAICompatibleError('stream 在协议终态前中断'),
            { diagnosticCode: 'provider-stream-incomplete' as const });
          if (emitted === 0 && attempt < maxAttempts - 1) {
            lastErr = err;
            await sleep(600 * (attempt + 1), signal);
            continue;
          }
          throw err;
        }
        // A complete message is a separate framing mode. Prefer ordinary deltas
        // as soon as any were received, and never append a duplicate snapshot.
        if (!filteredTerminal && !content && toolCalls.length === 0 && !ambiguousSnapshot
          && (!finishReason || finishReason === 'stop' || finishReason === 'tool_calls' || finishReason === 'length')) {
          const snapshot = parseStreamMessageSnapshot(messageSnapshot);
          if (snapshot?.content) {
            content = snapshot.content;
            emitDelta(content);
          }
          for (const tool of snapshot?.toolCalls ?? []) {
            const index = toolCalls.push(tool) - 1;
            if (onToolArg) emitToolArg(tool.name, tool.arguments, { index, id: tool.id, nameDelta: tool.name });
          }
        }
      } catch (err) {
        if (filteredTerminal) throw new ProviderContentFilteredError();
        // 仅未过滤的外部中止允许调用方保留部分正文。
        if (signal?.aborted) throw new AbortTurnError();
        // Native fetch can reject the body read with AbortError instead of its
        // timeout reason. Preserve the internal deadline classification, and
        // never replay a response after any stream data may have been consumed.
        if (timeoutSignal.aborted) { reportTimeout(); throw timeoutSignal.reason; }
        if (err instanceof Error && err.message === 'stream-read-failed'
          && emitted === 0 && attempt < maxAttempts - 1) {
          lastErr = err;
          await sleep(600 * (attempt + 1), signal);
          continue;
        }
        throw err;
      }

      const result: ChatResponse = {
        content: content || null,
        toolCalls: toolCalls.filter((t) => t.name),
        finishReason,
        usage,
        streamDiagnostics: { sseEvents, reasoningChars,
          ...(unknownDeltaKeys.size ? { unknownDeltaKeys: [...unknownDeltaKeys] } : {}) },
        raw: { streamed: true },
      };
      // 200 空响应（无正文无工具）且本次未派发任何增量 → 静默失败，重试一次
      if (emitted === 0 && isInvalidEmpty(result, req) && attempt < maxAttempts - 1) {
        lastErr = new OpenAICompatibleError('stream 空响应（无正文且无工具调用），重试', res.status);
        await sleep(600 * (attempt + 1), signal);
        continue;
      }
      return result;
      } finally {
        clearTimeout(idleTimer);
        clearTimeout(firstDeltaTimer);
      }
    }
    throw lastErr ?? new OpenAICompatibleError('stream 请求失败（重试耗尽）');
  }
}

/** OpenAI 标准工具循环消息（错误召回重试用）：assistant tool_calls + tool 结果 */
export function toolLoopMessages(messages: ChatMessage[], tc: ToolCall, toolResult: string): ChatMessage[] {
  return [
    ...messages,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }],
    },
    { role: 'tool', tool_call_id: tc.id, content: toolResult },
  ];
}

function resolveStreamToolCallIndex(
  toolCalls: ToolCall[],
  explicitIndex: unknown,
  rawId: unknown,
  pos: number,
): unknown {
  if (explicitIndex !== undefined) return explicitIndex;
  if (typeof rawId === 'string' && rawId.length > 0) {
    const existing = toolCalls.findIndex((t) => t?.id === rawId);
    if (existing >= 0) return existing;
    if (pos < toolCalls.length && toolCalls[pos] && (toolCalls[pos].id || toolCalls[pos].name)) {
      return toolCalls.length;
    }
  }
  return pos;
}

function withEphemeralLastBlock(items: unknown): unknown {
  if (!Array.isArray(items) || items.length === 0) return items;
  const last = items[items.length - 1] as Record<string, unknown> | undefined;
  if (!last || typeof last !== 'object' || last['cache_control']) return items;
  return [...items.slice(0, -1), { ...last, cache_control: { type: 'ephemeral' } }];
}

/** 缓存注入（审查 ADR 4：provider 自适应）
 *  - openai 兼容：不发 cache_control（隐式前缀缓存，靠稳定前缀 ≥1024 tok + 易变内容排尾部）
 *  - anthropic：在 system 末尾 / tools 末尾 / 最后可缓存消息末尾注入 cache_control: ephemeral（≤4 断点）
 */
export function injectCacheControl(body: Record<string, unknown>, kind: 'openai' | 'anthropic'): Record<string, unknown> {
  if (kind !== 'anthropic') return body;
  const next: Record<string, unknown> = { ...body };
  const system = body['system'];
  if (typeof system === 'string') {
    next['system'] = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
  } else if (Array.isArray(system) && system.length > 0) {
    next['system'] = withEphemeralLastBlock(system);
  }
  if (Array.isArray(body['tools']) && body['tools'].length > 0) {
    next['tools'] = withEphemeralLastBlock(body['tools']);
  }
  return next;
}

function usageInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new OpenAICompatibleError(`响应 usage.${field} 非法`);
  }
  return Number(value);
}

function optionalUsageInteger(value: unknown, field: string): number | undefined {
  return value === undefined || value === null ? undefined : usageInteger(value, field);
}

/** 只复制 usage 白名单；兼容 OpenAI details 与内部扁平字段，绝不把上游任意对象带入业务层。 */
function parseChatUsage(value: unknown): ChatUsage | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OpenAICompatibleError('响应 usage 非法');
  }
  const row = value as Record<string, unknown>;
  const promptDetails = row.prompt_tokens_details;
  const completionDetails = row.completion_tokens_details;
  if (promptDetails !== undefined && (!promptDetails || typeof promptDetails !== 'object' || Array.isArray(promptDetails))) {
    throw new OpenAICompatibleError('响应 usage.prompt_tokens_details 非法');
  }
  if (completionDetails !== undefined && (!completionDetails || typeof completionDetails !== 'object' || Array.isArray(completionDetails))) {
    throw new OpenAICompatibleError('响应 usage.completion_tokens_details 非法');
  }
  const prompt = promptDetails as Record<string, unknown> | undefined;
  const completion = completionDetails as Record<string, unknown> | undefined;
  const promptTokens = usageInteger(row.prompt_tokens, 'prompt_tokens');
  // Cache metadata is advisory: a malformed or contradictory breakdown must not
  // discard a paid, otherwise valid model response. Preserve it as unknown.
  const rawCache = [row.cached_input_tokens, prompt?.cached_tokens, row.prompt_cache_hit_tokens, row.prompt_cache_miss_tokens];
  const malformedCache = rawCache.some(value => value != null && (!Number.isSafeInteger(value) || Number(value) < 0));
  const cacheCandidates = rawCache.slice(0, 3).filter((value): value is number => typeof value === 'number');
  let cached: number | undefined = cacheCandidates[0];
  let uncached = typeof rawCache[3] === 'number' ? rawCache[3] : undefined;
  if (malformedCache || cacheCandidates.some(value => value !== cached)
    || (cached !== undefined && cached > promptTokens)
    || (uncached !== undefined && uncached > promptTokens)
    || (cached !== undefined && uncached !== undefined && cached + uncached !== promptTokens)) {
    cached = undefined;
    uncached = undefined;
  }
  const cacheWrite = optionalUsageInteger(
    row.cache_write_tokens ?? prompt?.cache_write_tokens,
    'cache_write_tokens',
  );
  const reasoning = optionalUsageInteger(
    row.reasoning_tokens ?? completion?.reasoning_tokens,
    'reasoning_tokens',
  );
  return {
    prompt_tokens: promptTokens,
    completion_tokens: usageInteger(row.completion_tokens, 'completion_tokens'),
    total_tokens: usageInteger(row.total_tokens, 'total_tokens'),
    ...(cached === undefined ? {} : { cached_input_tokens: cached }),
    ...(uncached === undefined ? {} : { uncached_input_tokens: uncached }),
    ...(cacheWrite === undefined ? {} : { cache_write_tokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoning_tokens: reasoning }),
  };
}

function parseChatResponse(json: unknown): ChatResponse {
  const raw = json as {
    choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[];
    usage?: unknown;
  };
  const choice = raw.choices?.[0];
  if (hasFilteredChoice(raw.choices)) {
    // 过滤响应不解析工具，避免畸形工具被误判为可重试的 JSON 错误。
    return { content: null, toolCalls: [], finishReason: 'content_filter', usage: parseChatUsage(raw.usage), raw };
  }
  const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((tc) => ({
    id: tc.id ?? '',
    name: tc.function?.name ?? '',
    arguments: tc.function?.arguments ?? '',
  }));
  return {
    content: choice?.message?.content ?? null,
    toolCalls,
    finishReason: choice?.finish_reason ?? '',
    usage: parseChatUsage(raw.usage),
    raw,
  };
}

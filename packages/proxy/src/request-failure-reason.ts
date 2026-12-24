/** Content-free hints only. These never change HTTP retry or admission decisions. */
const REQUEST_FAILURE_REASONS = [
  'context-limit', 'unsupported-parameter', 'invalid-tool-schema',
  'content-policy', 'model-unavailable', 'unknown',
] as const;
export type ProviderRequestFailureReason = typeof REQUEST_FAILURE_REASONS[number];

export function normalizeRequestFailureReason(value: unknown): ProviderRequestFailureReason | undefined {
  return typeof value === 'string' && (REQUEST_FAILURE_REASONS as readonly string[]).includes(value)
    ? value as ProviderRequestFailureReason : undefined;
}

const CODE_REASONS = new Map<string, ProviderRequestFailureReason>([
  ['context_length_exceeded', 'context-limit'],
  ['context_window_exceeded', 'context-limit'],
  ['prompt_too_long', 'context-limit'],
  ['input_too_long', 'context-limit'],
  ['unsupported_parameter', 'unsupported-parameter'],
  ['unknown_parameter', 'unsupported-parameter'],
  ['invalid_function_parameters', 'invalid-tool-schema'],
  ['invalid_function_schema', 'invalid-tool-schema'],
  ['invalid_tool_schema', 'invalid-tool-schema'],
  ['content_policy_violation', 'content-policy'],
  ['content_filter', 'content-policy'],
  ['prohibited_content', 'content-policy'],
  ['model_not_found', 'model-unavailable'],
  ['model_not_available', 'model-unavailable'],
  ['model_not_supported', 'model-unavailable'],
]);

// Anchored provider diagnostics, not keyword searches over echoed user content.
// Unknown 400s must stay unknown: successful synthetic requests do not establish
// whether a real rejection is caused by size, content, schema or account policy.
const MESSAGE_REASONS: readonly [RegExp, ProviderRequestFailureReason][] = [
  [/^(?:this model's|the model's) maximum context length is \d[\d,]* tokens\b/iu, 'context-limit'],
  [/^(?:your )?input exceeds the context window(?: of this model)?\b/iu, 'context-limit'],
  [/^(?:input|prompt|messages) (?:token )?length exceeds (?:the )?(?:model's )?(?:maximum )?context (?:length|window|limit)\b/iu, 'context-limit'],
  [/^(?:unsupported (?:request )?parameter|unknown parameter|unrecognized request argument supplied)\s*:/iu, 'unsupported-parameter'],
  [/^invalid (?:json )?schema for (?:function|tool)\b/iu, 'invalid-tool-schema'],
  [/^invalid (?:function|tool) schema\s*:/iu, 'invalid-tool-schema'],
  [/^(?:your )?request was rejected as a result of (?:our|the) safety system\b/iu, 'content-policy'],
  // Observed AI Studio gateway rejection: its numeric code is only HTTP 400.
  // Require the explicit reason and rejection sentence, not mentions in an echo.
  [/^(?:AI Studio 拒绝当前输入\s*[:：]\s*)?PROHIBITED_CONTENT:\s*The prompt could not be submitted\./iu, 'content-policy'],
  [/^(?:the )?(?:request|prompt|input|content) (?:was |is )?(?:blocked|rejected) (?:by|due to) (?:the )?(?:content|safety) (?:policy|filter)\b/iu, 'content-policy'],
  [/^the model [^\r\n]{1,128} (?:does not exist|is not available|is not supported)\b/iu, 'model-unavailable'],
];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Parse at the HTTP adapter, before the Registry discards upstream text. */
export function requestFailureReasonFromBody(body: string): ProviderRequestFailureReason {
  // No raw fields leave this function. HTML/plain text/oversized/malformed bodies
  // are not reliable structured diagnostics and remain unclassified.
  if (body.length > 65_536) return 'unknown';
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return 'unknown'; }
  if (!object(parsed)) return 'unknown';
  const error = object(parsed.error) ? parsed.error : parsed;
  for (const value of [error.code, error.type]) {
    if (typeof value !== 'string' || value.length > 80) continue;
    const reason = CODE_REASONS.get(value.trim().toLowerCase());
    if (reason) return reason;
  }
  if (typeof error.message !== 'string' || error.message.length > 4_096) return 'unknown';
  const message = error.message.trim();
  return MESSAGE_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? 'unknown';
}

/** Registry reads only the closed scalar, never message/body/cause. */
export function providerRequestFailureReason(error: unknown): ProviderRequestFailureReason | undefined {
  if (!error || typeof error !== 'object') return undefined;
  try { return normalizeRequestFailureReason((error as { requestFailureReason?: unknown }).requestFailureReason); }
  catch { return undefined; }
}

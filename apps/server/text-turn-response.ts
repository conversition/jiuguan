import { createHash } from 'node:crypto';
import type { ChatCompletionClient, ChatRequest, ChatResponse } from '../../packages/proxy/public/client.ts';
import { createProseStreamExtractor } from '../../packages/prompt/public/turn.ts';

// The RMB meter sits inside the text adapter. Its recovery receipt must use the
// same schema as the caller, even though the wire response has no tool envelope.
const activeReaders = new WeakMap<ChatRequest, (response: ChatResponse) => ChatResponse>();
export function readMeteredTurnResponse(actual: ChatRequest, response: ChatResponse): ChatResponse {
  return activeReaders.get(actual)?.(response) ?? response;
}
function wireDigest(request: ChatRequest): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

/** A chat-only adapter returns the selected turn function's arguments in message.content. */
export function prepareTextTurn(request: ChatRequest, client: ChatCompletionClient) {
  const choice = request.tool_choice;
  const fn = typeof choice === 'object' && choice?.type === 'function' ? choice.function : undefined;
  const name = fn && typeof fn === 'object' && 'name' in fn ? fn.name : undefined;
  if (name !== 'game_turn' && name !== 'continue_game_turn' && name !== 'begin_game_turn_segment')
    throw new Error('turn-text-response-schema-unavailable');
  const matches = request.tools?.map(tool => tool.function).filter((item): item is { name: string; parameters: object } =>
    !!item && typeof item === 'object' && 'name' in item && item.name === name
    && 'parameters' in item && !!item.parameters && typeof item.parameters === 'object');
  if (matches?.length !== 1 || ['tools', 'tool_choice', 'messages', 'stream', 'response_format'].some(key =>
    Object.hasOwn(request.extraBody ?? {}, key))) throw new Error('turn-text-response-schema-unavailable');
  const { tools, tool_choice, ...body } = request;
  const wire: ChatRequest = { ...body, messages: [...body.messages, { role: 'user', content:
    '本次通过文字接口返回结构化结果。请直接输出下列函数的参数 JSON 对象，遵循字段定义。只输出一个 JSON 对象，无需函数名、Markdown 或说明。保留本轮的正文、篇幅及其他要求。\n'
    + JSON.stringify({ name, parameters: matches[0]!.parameters }) }] };
  const read = (response: ChatResponse): ChatResponse => {
    if (response.finishReason === 'content_filter') return response;
    if (response.toolCalls.length) return { ...response, content: null, toolCalls: [], finishReason: 'unexpected_tool_response' };
    if (!['stop', 'length'].includes(response.finishReason) || !response.content?.trimStart().startsWith('{')) return response;
    // Preserve every received character, including an unfinished JSON prefix. Session
    // validates the full object or its completed suffix before committing anything.
    return { ...response, content: null, toolCalls: [{ id: 'text-turn', name, arguments: response.content }] };
  };
  // Decode inside the operation's budget wrapper so accounting and recovery see
  // the same response identity. The wrapper reserves and fences the actual wire request.
  const expected = wireDigest(wire);
  const complete: ChatCompletionClient['complete'] = async (actual, signal, call) => {
    if (wireDigest(actual) !== expected || activeReaders.has(actual)) throw new Error('turn-text-response-binding-stale');
    activeReaders.set(actual, read);
    try { return read(await client.complete(actual, signal, call)); }
    finally { activeReaders.delete(actual); }
  };
  const buffered: ChatCompletionClient = {
    complete,
    stream: async (actual, onDelta, onToolArg, signal, call) => {
      if (client.capabilities?.().stream === false) return complete(actual, signal, call);
      if (wireDigest(actual) !== expected || activeReaders.has(actual)) throw new Error('turn-text-response-binding-stale');
      activeReaders.set(actual, read);
      const extractProse = createProseStreamExtractor();
      let prefix = '';
      let json: boolean | undefined;
      try {
        const response = await client.stream(actual, chunk => {
          if (json === false) return;
          if (json === undefined) {
            prefix += chunk;
            if (!prefix.trimStart()) return;
            json = prefix.trimStart().startsWith('{');
            if (!json) return;
            chunk = prefix;
            prefix = '';
          }
          const prose = extractProse(chunk);
          // Session already extracts and emits prose from tool arguments; sending
          // both callbacks would invalidate its interrupted-stream checkpoint.
          if (onToolArg) onToolArg(name, chunk, { index: 0, id: 'text-turn' });
          else if (prose) onDelta(prose);
        }, undefined, signal, call);
        return read(response);
      } finally { activeReaders.delete(actual); }
    },
  };
  return { request: wire, client: buffered };
}

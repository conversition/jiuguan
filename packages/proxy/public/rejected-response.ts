import type { ChatResponse } from './client.ts';

// A response rejected after durable accounting is never attached to an Error
// or serialized into logs. It is available only to the same in-process caller.
const responses = new WeakMap<Error, ChatResponse>();
const acceptedOverruns = new WeakSet<ChatResponse>();
const reconciledUsage = new WeakMap<ChatResponse, readonly number[]>();

/** Only the operation ledger calls this after charging the entire reported total. */
export function markReconciledTurnUsage(response: ChatResponse): void {
  const usage = response.usage!;
  reconciledUsage.set(response, [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens]);
}

export function hasAccountedTurnUsage(response: ChatResponse): boolean {
  const usage = response.usage;
  if (!usage) return false;
  const counts = [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)) return false;
  if (usage.total_tokens === usage.prompt_tokens + usage.completion_tokens) return true;
  const charged = reconciledUsage.get(response);
  return charged !== undefined && counts.every((value, index) => value === charged[index]);
}

export function markAcceptedBudgetOverrun(response: ChatResponse): void { acceptedOverruns.add(response); }
export function isAcceptedBudgetOverrun(response: ChatResponse): boolean { return acceptedOverruns.has(response); }

export function retainBudgetRejectedResponse(error: Error, response: ChatResponse): void {
  if (error.message !== 'turn-operation-usage-exceeded') return;
  responses.set(error, response);
}

export function consumeBudgetRejectedResponse(error: unknown): ChatResponse | undefined {
  if (!(error instanceof Error)) return undefined;
  const response = responses.get(error);
  responses.delete(error);
  return response;
}

import type { ChatProviderCall, ChatRequest } from '../../packages/proxy/public/client.ts';

export interface FullContextModelBinding {
  readonly providerId: string;
  readonly model: string;
  readonly generation: number;
  /** Registry-owned object identity. Never log or serialize this token. */
  readonly registryToken: object;
}

/** Freeze one Session's actual provider binding. This is not a dispatch authorization. */
export function createFullContextModelFence(read: () => FullContextModelBinding) {
  const capture = () => {
    const current = read();
    if (!current || typeof current.providerId !== 'string' || !current.providerId
      || typeof current.model !== 'string' || !current.model || !Number.isSafeInteger(current.generation)
      || current.generation < 0 || !current.registryToken || typeof current.registryToken !== 'object') {
      throw new Error('full-context-provider-binding-unavailable');
    }
    return { providerId: current.providerId, model: current.model, generation: current.generation,
      registryToken: current.registryToken };
  };
  const frozen = capture();
  const assertCurrent = () => {
    const current = capture();
    if (current.providerId !== frozen.providerId || current.model !== frozen.model
      || current.generation !== frozen.generation || current.registryToken !== frozen.registryToken) {
      throw new Error('full-context-provider-binding-stale');
    }
  };
  return Object.freeze({
    /** Invoke immediately before queuing, then chain both physical fences. */
    bind(request: ChatRequest, call: ChatProviderCall): ChatProviderCall {
      assertCurrent();
      if (!call.runId || call.lane !== 'turn_final' || request.model !== frozen.model) {
        throw new Error('full-context-provider-request-invalid');
      }
      const compose = (existing: (() => void) | undefined) => () => {
        assertCurrent();
        if (existing) {
          const result: unknown = existing();
          if (result !== undefined) {
            try { void Promise.prototype.then.call(result, () => {}, () => {}); } catch { /* reject non-void */ }
            throw new Error('full-context-provider-fence-invalid');
          }
        }
        // A composed source/receipt fence must not be able to switch binding.
        assertCurrent();
      };
      return { ...call, beforeDispatch: compose(call.beforeDispatch),
        beforeAdapterDispatch: compose(call.beforeAdapterDispatch) };
    },
  });
}

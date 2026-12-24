import type { DeepseekMainBinding } from './deepseek-main-rmb-client.ts';

interface Agent429Receipt {
  readonly runId: string;
  readonly sessionId: string;
  readonly attemptId: string;
  readonly binding: DeepseekMainBinding;
  readonly expiresAt: number;
}

/**
 * Same-process, one-use bridge between an optional Agent's confirmed 429 and
 * the body's independent budget reservation. It is never persisted or rebuilt.
 * Only the guarded Agent wrapper may record a validated receipt.
 */
export class DeepseekTurnRecoveryCoordinator {
  readonly #receipts = new Map<string, Agent429Receipt>();
  recordAgent429(receipt: Omit<Agent429Receipt, 'expiresAt'>): void {
    if (!receipt.runId || !receipt.sessionId || !receipt.attemptId.startsWith('agent:')
      || this.#receipts.has(receipt.runId)) throw new Error('deepseek-agent-429-receipt-invalid');
    this.#receipts.set(receipt.runId, Object.freeze({ ...receipt, binding: Object.freeze({ ...receipt.binding }),
      expiresAt: Date.now() + 600_000 }));
  }
  takeAgent429(runId: string, sessionId: string, binding: DeepseekMainBinding): string | null {
    const receipt = this.#receipts.get(runId);
    if (!receipt) return null;
    this.#receipts.delete(runId);
    if (Date.now() >= receipt.expiresAt || receipt.sessionId !== sessionId
      || receipt.binding.providerId !== binding.providerId || receipt.binding.model !== binding.model
      || receipt.binding.baseUrl !== binding.baseUrl || receipt.binding.generation !== binding.generation
      || receipt.binding.registryToken !== binding.registryToken) return null;
    return receipt.attemptId;
  }
}

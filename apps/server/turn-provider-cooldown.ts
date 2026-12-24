import { ProviderRegistryError, providerFailureDiagnosticCode } from '../../packages/proxy/public/provider-runtime.ts';

/** Per-process, per-turn 429 coordination. Never stores prompts, output, or credentials. */
export class TurnProviderCooldown {
  private readonly until = new Map<string, number>();
  private overflowUntil = 0;
  constructor(private readonly now: () => number = Date.now) {}
  private key(runId: string, providerId: string, model: string): string {
    return JSON.stringify([runId, providerId, model]);
  }
  record(runId: string | undefined, providerId: string, model: string, error: unknown): void {
    if (!runId || providerFailureDiagnosticCode(error) !== 'provider-rate-limited') return;
    let raw: unknown;
    try { raw = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds; } catch { /* no trusted hint */ }
    const seconds = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 300 ? raw : 5;
    const now = this.now();
    for (const [key, until] of this.until) if (until <= now) this.until.delete(key);
    // Bound memory without evicting an unexpired cool-down to admit an extra call.
    if (this.until.size >= 1024 && !this.until.has(this.key(runId, providerId, model))) {
      this.overflowUntil = Math.max(this.overflowUntil, now + seconds * 1000);
      return;
    }
    const key = this.key(runId, providerId, model);
    this.until.set(key, Math.max(this.until.get(key) ?? 0, now + seconds * 1000));
  }
  wait(runId: string | undefined, providerId: string, model: string,
    signal?: AbortSignal, deadlineAt?: string): Promise<void> | undefined {
    if (!runId) return;
    const key = this.key(runId, providerId, model);
    if (!this.until.has(key) && this.overflowUntil > this.now()) {
      return Promise.reject(new ProviderRegistryError('provider-failed', providerId, 'provider-rate-limited',
        'provider-rate-limited', Math.min(300, Math.ceil((this.overflowUntil - this.now()) / 1000)), 429));
    }
    const remaining = (this.until.get(key) ?? 0) - this.now();
    if (remaining <= 0) { this.until.delete(key); return; }
    const deadline = deadlineAt === undefined ? Infinity : Date.parse(deadlineAt);
    if (remaining > 30_000 || !Number.isFinite(deadline) && deadline !== Infinity || this.now() + remaining >= deadline) {
      return Promise.reject(new ProviderRegistryError('provider-failed', providerId, 'provider-rate-limited',
        'provider-rate-limited', Math.min(300, Math.ceil(remaining / 1000)), 429));
    }
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, remaining);
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')); };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    }).then(() => this.wait(runId, providerId, model, signal, deadlineAt));
  }
}
export const turnProviderCooldown = new TurnProviderCooldown();

import { ProviderRegistryError } from '../../proxy/public/provider-runtime.ts';

/** Only a verified provider 429 is eligible; null disables the automatic retry. */
export function rateLimitRetryDelayMs(error: unknown): number | null {
  if (!(error instanceof ProviderRegistryError) || error.diagnosticCode !== 'provider-rate-limited'
    || error.upstreamStatus !== 429) return null;
  const seconds = error.retryAfterSeconds;
  if (seconds !== undefined && seconds > 15) return null;
  return (seconds ?? 10) * 1000;
}

import { types } from 'node:util';
import { preludeAdmissionDiagnostic, type PreludeAdmissionFailureCategory } from './prelude-admission-diagnostic.ts';
import { ProviderRegistryError } from '../../proxy/public/provider-runtime.ts';

type Category = PreludeAdmissionFailureCategory | 'provider' | 'reconciliation' | 'busy' | 'incomplete';
const REASONS: Record<Category, string> = {
  'lane-killed': '调用通道已停用', 'lane-closed': '调用准入未开放', budget: '预算不足',
  stale: '上下文或调用授权已变化', denied: '调用未获准入', unavailable: '调用不可用',
  provider: '上游调用未完成', reconciliation: '调用状态待核对', busy: '预处理任务仍被占用', incomplete: '处理未完成',
};
const LOCAL_CODES = new Map<string, Category>([
  ['worldbook-preparation-admission-denied', 'denied'],
  ['worldbook-preparation-source-stale', 'stale'],
  ['worldbook-preparation-cost-unavailable', 'unavailable'],
  ['worldbook-preparation-task-busy', 'busy'],
  ['worldbook-preparation-call-needs-reconciliation', 'reconciliation'],
  ['preparation-call-pending-reconciliation', 'reconciliation'],
  ['preparation-budget-exhausted', 'budget'],
  ['worldbook-preparation-entry-exceeds-model-window', 'budget'],
  ['worldbook-preparation-batch-budget-invalid', 'unavailable'],
  ['worldbook-preparation-task-call-limit-invalid', 'budget'],
  ['worldbook-preparation-usage-unavailable', 'reconciliation'],
  ['worldbook-preparation-incomplete', 'incomplete'],
  ['worldbook-preparation-json-invalid', 'incomplete'],
  ['worldbook-preparation-output-invalid', 'incomplete'],
  ['worldbook-preparation-output-incomplete', 'incomplete'],
  ['worldbook-preparation-output-filtered', 'provider'],
  ['worldbook-preparation-output-length', 'incomplete'],
  ['worldbook-preparation-exclusion-invalid', 'incomplete'],
  ['worldbook-preparation-output-source-invalid', 'incomplete'],
  ['worldbook-preparation-coverage-invalid', 'incomplete'],
  ['worldbook-preparation-evidence-invalid', 'incomplete'],
  ['preparation-evidence-invalid', 'incomplete'],
  ['preparation-budget-conflict', 'budget'],
  ['gateway-provider-usage-unavailable', 'reconciliation'],
  ['gateway-provider-usage-invalid', 'reconciliation'],
  ['gateway-provider-call-failed', 'provider'],
  ['gateway-provider-call-cancelled', 'provider'],
]);
const PROVIDER_CODES = new Set([
  'provider-not-configured', 'provider-authentication-failed', 'provider-request-invalid',
  'provider-rate-limited', 'provider-timeout', 'provider-upstream-unavailable',
  'provider-transport-failed', 'provider-stream-failed', 'provider-stream-incomplete',
  'provider-disposed', 'provider-failed',
]);

/** Fixed diagnostics only; arbitrary error text, getters, proxies and causes never enter logs. */
export function worldbookPreparationDiagnostic(error: unknown): { category: Category; code: string; reason: string } {
  const result = (category: Category, code: string) => ({ category, code, reason: REASONS[category] });
  if (error && typeof error === 'object' && !types.isProxy(error) && error instanceof ProviderRegistryError) {
    const status = Object.getOwnPropertyDescriptor(error, 'upstreamStatus');
    if (status && 'value' in status && status.value === 503) return result('provider', 'provider-http-503');
  }
  const admission = preludeAdmissionDiagnostic(error);
  if (admission.code !== 'admission-unavailable') return result(admission.category, admission.code);
  if (!error || typeof error !== 'object' || types.isProxy(error)) return result('unavailable', 'preparation-unavailable');
  const ownString = (key: string): string | undefined => {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    return descriptor && 'value' in descriptor && typeof descriptor.value === 'string' ? descriptor.value : undefined;
  };
  try {
    const provider = ownString('diagnosticCode');
    if (provider && PROVIDER_CODES.has(provider)) return result('provider', provider);
    const structured = ownString('code');
    if (structured && LOCAL_CODES.has(structured)) return result(LOCAL_CODES.get(structured)!, structured);
    // Legacy local preparation errors have no structured code. Match complete literals,
    // never substrings, and emit the whitelist key rather than arbitrary message text.
    const legacy = ownString('message');
    if (legacy && LOCAL_CODES.has(legacy)) return result(LOCAL_CODES.get(legacy)!, legacy);
  } catch { /* Uninspectable values receive the same fixed fallback. */ }
  return result('unavailable', 'preparation-unavailable');
}

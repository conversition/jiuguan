import { types } from 'node:util';

export type PreludeAdmissionFailureCategory = 'lane-killed' | 'lane-closed' | 'budget' | 'stale' | 'denied' | 'unavailable';
export interface PreludeAdmissionDiagnostic {
  readonly category: PreludeAdmissionFailureCategory;
  readonly code: string;
}

// Session may receive server admission errors, but must not import the server.
// Only these exact structured codes may appear in its optional-fallback log.
const CATEGORIES = new Map<string, PreludeAdmissionFailureCategory>([
  ['authorization-lane-killed', 'lane-killed'],
  ['lane-permanent-kill', 'lane-killed'],
  ['ticket-lane-disabled', 'lane-closed'],
  ['ticket-budget-escalation', 'budget'],
  ['authorization-window-call-budget-exhausted', 'budget'],
  ['gateway-model-call-budget-exhausted', 'budget'],
  ['gateway-input-budget-exhausted', 'budget'],
  ['gateway-output-budget-exhausted', 'budget'],
  ['gateway-cost-budget-exhausted', 'budget'],
  ['gateway-wall-budget-exhausted', 'budget'],
  ['gateway-request-window-exceeded', 'budget'],
  ['gateway-output-budget-invalid', 'budget'],
  ['ticket-request-expired', 'stale'],
  ['ticket-expired', 'stale'],
  ['ticket-binding-mismatch', 'stale'],
  ['ticket-idempotency-conflict', 'stale'],
  ['authorization-lane-control-changed', 'stale'],
  ['gateway-model-binding-mismatch', 'stale'],
  ['gateway-toolset-binding-mismatch', 'stale'],
  ['ticket-id-invalid', 'denied'],
  ['ticket-unknown', 'denied'],
  ['ticket-replayed', 'denied'],
  ['ticket-toolset-mismatch', 'denied'],
  ['gateway-dispatch-authority-denied', 'denied'],
  ['gateway-budget-lane-mismatch', 'denied'],
  ['gateway-model-required', 'unavailable'],
  ['gateway-tools-invalid', 'unavailable'],
  ['gateway-cost-estimator-unavailable', 'unavailable'],
  ['gateway-lease-audit-failed', 'unavailable'],
  ['turn-operation-host-run-unavailable', 'unavailable'],
]);

/** Observability only: never inspect message/cause/stack or change admission/fallback decisions. */
export function preludeAdmissionDiagnostic(error: unknown): PreludeAdmissionDiagnostic {
  const fallback = { category: 'unavailable', code: 'admission-unavailable' } as const;
  if (!error || typeof error !== 'object' || types.isProxy(error)) return fallback;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string') return fallback;
    const category = CATEGORIES.get(descriptor.value);
    return category ? { category, code: descriptor.value } : fallback;
  } catch { return fallback; }
}

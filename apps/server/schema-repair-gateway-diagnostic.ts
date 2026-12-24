import { safeAdmittedModelGatewayErrorCode } from './admitted-model-gateway.ts';

/** Translate only fixed gateway codes; never expose provider errors or exception text. */
export function schemaRepairGatewayDiagnostic(error: unknown): Error | null {
  const code = safeAdmittedModelGatewayErrorCode(error);
  switch (code) {
    case 'gateway-model-call-budget-exhausted':
    case 'gateway-input-budget-exhausted':
    case 'gateway-request-window-exceeded':
    case 'gateway-output-budget-exhausted':
    case 'gateway-cost-budget-exhausted':
      return new Error('schema-repair-budget-insufficient');
    case 'gateway-wall-budget-exhausted':
      return new Error('schema-repair-deadline-exceeded');
    case 'gateway-provider-call-cancelled':
      return new Error('schema-repair-aborted');
    default:
      return null;
  }
}

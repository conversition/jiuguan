import { createHash } from 'node:crypto';
import type { ChatCompletionClient, ChatUsage } from '../../packages/proxy/public/client.ts';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';
import { AdmittedModelGateway, type AdmittedModelBinding, type AdmittedModelLeaseAudit } from './admitted-model-gateway.ts';
import type { AdmissionTicketBroker } from './agent-admission-broker.ts';
import type { WorldbookPreparationBudgetStore, PreparationReservation } from './worldbook-preparation-budget.ts';
import type { PreparationHostGateway } from './worldbook-preparation-host.ts';

/**
 * The caller supplies a real broker-issued ticket and a task identity bound to
 * authority. Keep a reservation until the admitted gateway actually enters the
 * client. Once it does, an uncertain outcome is retained for reconciliation.
 */
export function createWorldbookPreparationGateway(input: {
  readonly broker: AdmissionTicketBroker; readonly client: ChatCompletionClient;
  readonly binding: AdmittedModelBinding; readonly ledger: WorldbookPreparationBudgetStore;
  readonly taskId: string; readonly attemptId: string; readonly reservation: PreparationReservation;
  readonly estimateCostMicrousd: (usage: ChatUsage) => number | undefined;
  readonly audit: (entry: AdmittedModelLeaseAudit) => void;
}): PreparationHostGateway {
  if (input.binding.taskKind !== 'worldbook_preparation'
    || input.binding.policyVersion !== 'worldbook-preparation-v1'
    || input.binding.lane !== 'interactive') throw new Error('worldbook-preparation-binding-invalid');
  return { async complete(request, guard, signal) {
    const digest = `sha256:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    guard();
    input.ledger.reserve(input.taskId, input.attemptId, digest, input.reservation);
    try { guard(); } catch (error) { input.ledger.release(input.taskId, input.attemptId); throw error; }
    let physicallyFenced = false;
    let clientEntered = false;
    const enterClient = () => {
      if (clientEntered) throw new Error('worldbook-preparation-duplicate-client-entry');
      input.ledger.dispatch(input.taskId, input.attemptId, digest);
      clientEntered = true;
    };
    const client: ChatCompletionClient = {
      ...input.client,
      complete: (request, signal, call) => { enterClient(); return input.client.complete(request, signal, { ...call,
        beforeAdapterDispatch: () => { guard(); call?.beforeAdapterDispatch?.(); physicallyFenced = true; } });
      },
      stream: (request, onDelta, onToolArg, signal, call) => { enterClient(); return input.client.stream(request, onDelta, onToolArg, signal, { ...call,
        beforeAdapterDispatch: () => { guard(); call?.beforeAdapterDispatch?.(); physicallyFenced = true; } }); },
    };
    const gateway = new AdmittedModelGateway(input.broker, client, {
      estimateCostMicrousd: usage => input.estimateCostMicrousd(usage),
      onLeaseClosed: input.audit,
      auditRequired: true,
      prepareRequestRequired: true,
      prepareRequest: async () => ({ request, beforeDispatch: guard,
        succeeded: () => guard(), discard: () => {} }),
    });
    let response;
    try { response = await gateway.complete({ binding: input.binding, request, signal }); }
    catch (error) {
      const reported = physicallyFenced && error instanceof ProviderRegistryError && error.code === 'provider-failed'
        ? error : undefined;
      if (!clientEntered) input.ledger.release(input.taskId, input.attemptId);
      else if (reported?.upstreamStatus === 429 && reported.diagnosticCode === 'provider-rate-limited') {
        input.ledger.recordRateLimitRejection(input.taskId, input.attemptId, digest, 'dispatched', reported.retryAfterSeconds);
      } else if (reported?.upstreamStatus === 502 && reported.diagnosticCode === 'provider-upstream-unavailable') {
        input.ledger.recordUpstreamBadGateway(input.taskId, input.attemptId, digest, 'dispatched', reported.retryAfterSeconds);
      } else input.ledger.markUnknown(input.taskId, input.attemptId);
      throw error;
    }
    if (!physicallyFenced) {
      input.ledger.markUnknown(input.taskId, input.attemptId);
      throw new Error('worldbook-preparation-adapter-fence-missing');
    }
    const usage = response.usage;
    let cost: number | undefined;
    try { cost = usage ? input.estimateCostMicrousd(usage) : undefined; }
    catch { input.ledger.markUnknown(input.taskId, input.attemptId); throw new Error('worldbook-preparation-usage-unavailable'); }
    if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || !Number.isSafeInteger(usage.completion_tokens)
      || usage.prompt_tokens < 0 || usage.completion_tokens < 0 || !Number.isSafeInteger(cost) || Number(cost) < 0) {
      input.ledger.markUnknown(input.taskId, input.attemptId);
      throw new Error('worldbook-preparation-usage-unavailable');
    }
    input.ledger.settle(input.taskId, input.attemptId, { inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens, costMicrousd: Number(cost) });
    return response;
  } };
}

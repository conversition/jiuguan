import { evaluateFinalTurnBudget, normalizeAgentBudgetProfile, type AgentBudgetProfileV2 } from '../../agent-policy/public/budget-profile.ts';
import type { BudgetLedger, HarnessClock } from './types.ts';

/** Prelude token pools are separate for V2 quality profiles; Operation owns final costs. */
export function interactiveFinalOutputLimit(input: {
  profile: AgentBudgetProfileV2; ledger: BudgetLedger; modelLimit: number; contextOutputLimit: number;
  separateFinalBudget?: boolean;
}): number {
  const profile = normalizeAgentBudgetProfile(input.profile);
  if (![input.modelLimit, input.contextOutputLimit].every(v => Number.isSafeInteger(v) && v >= 0)) {
    throw new Error('interactive-final-output-limit-invalid');
  }
  const limits = [input.modelLimit, input.contextOutputLimit];
  if (profile.autonomyProfile === 'legacy' && !input.separateFinalBudget) limits.push(input.ledger.remainingOutputTokens());
  else limits.push(profile.finalOutputReserveTokens);
  return Math.min(...limits);
}

/**
 * Reserve a step and model call in the existing in-memory interactive ledger.
 * A separate, already-active Operation must reserve the final request's input,
 * output, cost and wall deadline before physical dispatch.  This function does
 * not authorize a call or infer that an unknown upstream charge was settled.
 */
export function admitInteractiveFinalAttempt(input: {
  profile: AgentBudgetProfileV2; ledger: BudgetLedger; clock: HarnessClock;
  estimatedInputTokens: number; requestedOutputTokens: number;
  separateFinalBudget?: boolean;
}): boolean {
  const profile = normalizeAgentBudgetProfile(input.profile);
  const { ledger, clock } = input;
  if (![input.estimatedInputTokens, input.requestedOutputTokens].every(v => Number.isSafeInteger(v) && v > 0)) return false;
  if (profile.autonomyProfile !== 'legacy' || input.separateFinalBudget) {
    if (input.requestedOutputTokens > profile.finalOutputReserveTokens
      || !evaluateFinalTurnBudget(profile, { estimatedFinalInputTokens: input.estimatedInputTokens,
        requestedFinalOutputTokens: input.requestedOutputTokens }).ok) return false;
  } else if (input.requestedOutputTokens > ledger.remainingOutputTokens()
    || input.estimatedInputTokens > ledger.remainingInputTokens()
    || input.estimatedInputTokens + input.requestedOutputTokens > ledger.remainingTokens()) return false;
  const snapshot = ledger.snapshot(clock);
  if (ledger.hardLimitReason(clock) || snapshot.wallMsUsed >= ledger.policy.maxWallMs
    || snapshot.stepsUsed >= profile.maxSteps || snapshot.modelCallsUsed >= profile.maxModelCalls) return false;
  return ledger.consumeStep(clock) && ledger.consumeModel(clock);
}

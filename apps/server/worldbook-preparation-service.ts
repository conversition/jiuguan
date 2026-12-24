import { randomUUID } from 'node:crypto';
import { setTimeout as waitForRetry } from 'node:timers/promises';
import { createEffectivePresetSnapshot, createEmptyEffectivePresetSnapshot } from '../../packages/core/public/effective-preset-snapshot.ts';
import { WorldbookPreparationStore, preparationDigest, type PreparationBinding } from '../../packages/memory/public/worldbook-preparation-store.ts';
import { WorldbookPreparationBudgetStore, type PreparationBudget } from './worldbook-preparation-budget.ts';
import { runWorldbookPreparationHost, WorldbookPreparationTerminalError, type PreparationHostGateway, type PreparationHostSnapshot } from './worldbook-preparation-host.ts';
import { buildWorldbookPreparationRequest } from '../../packages/harness/worldbook-preparation.ts';
import { estimateAdmittedRequestInputTokens } from './admitted-model-gateway.ts';
import { agentTaskRequestCeilings } from './agent-task-budget-profiles.ts';
import { ProviderRegistryError } from '../../packages/proxy/public/provider-runtime.ts';

const REPAIRABLE_OUTPUT_ERRORS = new Set([
  'worldbook-preparation-json-invalid', 'worldbook-preparation-output-invalid',
  'worldbook-preparation-coverage-invalid', 'worldbook-preparation-output-source-invalid',
  'worldbook-preparation-evidence-invalid',
]);

export interface WorldbookPreparationExclusion {
  readonly sourceId: string;
  readonly reason: 'content-filter';
}

/** A partially analyzed selection is never sufficient to start the final turn. */
export function assertWorldbookPreparationFinished(outcome: { readonly remaining: number; readonly budgetExhausted?: boolean }): void {
  if (!Number.isSafeInteger(outcome.remaining) || outcome.remaining !== 0) {
    throw new Error(outcome.budgetExhausted ? 'preparation-budget-exhausted' : 'worldbook-preparation-incomplete');
  }
}

/** The caller owns source selection and admission. Cached evidence never authorizes final consumption. */
export async function prepareWorldbookService(input: {
  readonly readAuthority: () => PreparationHostSnapshot;
  readonly branchId: string; readonly stateRevision: string; readonly protocolDigest: string;
  readonly filterScopeDigest?: string;
  readonly sourceOnly?: boolean;
  readonly store: WorldbookPreparationStore; readonly ledger: WorldbookPreparationBudgetStore;
  readonly budget: PreparationBudget; readonly maxOutputTokens: number; readonly maxBatchInputTokens: number; readonly signal: AbortSignal;
  readonly allowBudgetIncrease?: boolean;
  readonly gateway: (taskId: string, attemptId: string, inputTokens: number) => PreparationHostGateway;
}): Promise<{ readonly taskId: string; readonly status: 'partial'; readonly cached: boolean; readonly processed: number; readonly reused: number;
  readonly remaining: number; readonly excluded: readonly WorldbookPreparationExclusion[]; readonly budgetExhausted?: boolean }> {
  const initial = input.readAuthority();
  initial.assertCurrent();
  if (input.signal.aborted) throw new Error('worldbook-preparation-cancelled');
  if (!initial.sources.length || initial.sources.some(s => !s.raw.length)) throw new Error('worldbook-preparation-source-invalid');
  const preset = initial.preset ? createEffectivePresetSnapshot(initial.preset) : createEmptyEffectivePresetSnapshot();
  const binding: PreparationBinding = {
    sessionId: initial.sessionId, branchId: input.branchId, inputDigest: preparationDigest(initial.currentInput),
    lockDigest: initial.lockDigest, presetDigest: preset.digest, stateDigest: preparationDigest(input.stateRevision),
    protocolDigest: input.protocolDigest,
    sources: initial.sources.map(s => ({ assetId: 'locked', entryUid: preparationDigest(s.sourceId),
      rawDigest: preparationDigest(s.raw), activationDigest: preparationDigest(`${initial.lockDigest}\u0000${s.sourceId}`) })),
  };
  const raw = initial.sources.map(s => s.raw);
  const taskId = input.store.create(binding);
  const filterScopeDigest = input.filterScopeDigest ?? input.protocolDigest;
  const presetBlocks = preset.blocks.map(block => block.effectiveContent);
  // Reuse only analyses made without turn-specific input, under the same
  // model/endpoint/mode and exact text the provider saw for the preset.
  const sourceScopeDigest = input.sourceOnly ? preparationDigest(JSON.stringify([
    'worldbook-source-analysis-v1', input.protocolDigest, filterScopeDigest, presetBlocks,
  ])) : undefined;
  const previous = input.store.read(binding, raw);
  const includeDuplicateContent = (indexes: readonly number[]): Set<number> => {
    const blocked = new Set(indexes.map(index => raw[index]!));
    return new Set(raw.flatMap((source, index) => blocked.has(source) ? [index] : []));
  };
  let excludedIndexes = includeDuplicateContent(input.store.readFilteredIndexes(binding, filterScopeDigest));
  const exclusions = (): WorldbookPreparationExclusion[] => initial.sources.flatMap(({ sourceId }, index) =>
    excludedIndexes.has(index) ? [{ sourceId, reason: 'content-filter' }] : []);
  if (previous && ['partial','ready'].includes(previous.status)
    && previous.items.every((item, index) => item !== null || excludedIndexes.has(index))) {
    initial.assertCurrent();
    const excluded = exclusions();
    const count = previous.items.length - excluded.length;
    return { taskId, status: 'partial', cached: true, processed: count, reused: count, remaining: 0, excluded };
  }
  // A batch has its own deadline. Renew between batches so a large book does
  // not lose its lease merely because earlier batches consumed their time.
  const leaseMs = agentTaskRequestCeilings('worldbook_preparation').maxWallMs + 60_000;
  const lease = input.store.claim(binding, Date.now(), leaseMs);
  if (!lease) throw new Error('worldbook-preparation-task-busy');
  try {
    const existing = input.store.read(binding, raw);
    excludedIndexes = includeDuplicateContent(input.store.readFilteredIndexes(binding, filterScopeDigest));
    const todo = initial.sources.map((source, index) => ({ source, index }))
      .filter(({ index }) => !existing?.items[index] && !excludedIndexes.has(index));
    const reused = new Set(existing?.items.flatMap((item, index) => item ? [index] : []) ?? []);
    const pendingEntries: typeof todo = [];
    let budgetExhausted = false;
    for (const entry of todo) {
      const sourceItem = sourceScopeDigest
        ? input.store.readSourceCache(sourceScopeDigest, binding.sources[entry.index]!, entry.source.raw)
        : null;
      const cachedItem = sourceItem ?? input.store.readEntryCache(binding, entry.index, entry.source.raw);
      if (!cachedItem) { pendingEntries.push(entry); continue; }
      input.store.completeItem(binding, lease, entry.index, entry.source.raw, cachedItem, undefined,
        sourceItem ? sourceScopeDigest : undefined);
      reused.add(entry.index);
    }
    if (pendingEntries.length) {
      input.ledger.create(taskId, input.budget, input.allowBudgetIncrease === true);
      // Reconciliation gates new calls. A cache-only turn needs no reservation.
      input.ledger.recover(taskId);
      if (input.ledger.snapshot(taskId).pending) throw new Error('worldbook-preparation-call-needs-reconciliation');
      const capturedSources = JSON.stringify(initial.sources);
      if (!Number.isSafeInteger(input.maxBatchInputTokens) || input.maxBatchInputTokens < 1) throw new Error('worldbook-preparation-batch-budget-invalid');
      const estimated = (batch: typeof todo, retryInvalidOutput = false): number => estimateAdmittedRequestInputTokens(buildWorldbookPreparationRequest({
        model:initial.model, currentInput:initial.currentInput, presetBlocks,
        lockDigest:initial.lockDigest, presetDigest:preset.digest, entries:batch.map(x => x.source),
        maxOutputTokens:input.maxOutputTokens, retryInvalidOutput, sourceOnly: input.sourceOnly }).request);
      const batches: (typeof todo)[] = [];
      let batch: typeof todo = [];
      for (const entry of pendingEntries) {
        const candidate = [...batch,entry];
        // Batch sizes limit output pressure; this never excludes a selected entry.
        if (batch.length && (candidate.length > 8 || estimated(candidate) > input.maxBatchInputTokens)) {
          batches.push(batch); batch = [];
        }
        batch.push(entry);
        if (estimated(batch) > input.maxBatchInputTokens) throw new Error('worldbook-preparation-entry-exceeds-model-window');
      }
      if (batch.length) batches.push(batch);
      let transientRetried = false;
      for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
        const group = batches[batchIndex]!;
        const accounted = input.ledger.snapshot(taskId);
        const inputTokens = estimated(group);
        if (accounted.used.calls >= accounted.budget.calls
          || accounted.used.inputTokens + inputTokens > accounted.budget.inputTokens
          || accounted.used.outputTokens + input.maxOutputTokens > accounted.budget.outputTokens) {
          budgetExhausted = true;
          break;
        }
        input.store.renew(binding, lease, Date.now(), leaseMs);
        const readAuthority = (): PreparationHostSnapshot => {
          const latest = input.readAuthority();
          latest.assertCurrent();
          if (JSON.stringify(latest.sources) !== capturedSources) throw new Error('worldbook-preparation-source-stale');
          return { ...latest, sources: group.map(({ source }) => source) };
        };
        const runBatch = async (tokens: number, retryInvalidOutput: boolean) => {
          const invoke = (attemptId: string) => runWorldbookPreparationHost({
            readAuthority, gateway: input.gateway(taskId, attemptId, tokens),
            maxOutputTokens: input.maxOutputTokens, signal: input.signal, retryInvalidOutput, sourceOnly: input.sourceOnly });
          const before = input.ledger.snapshot(taskId);
          const attemptId = randomUUID();
          try { return await invoke(attemptId); }
          catch (error) {
            if (transientRetried || input.signal.aborted || !(error instanceof ProviderRegistryError)
              || error.code !== 'provider-failed') throw error;
            const { upstreamStatus, diagnosticCode, retryAfterSeconds } = error;
            if (!(upstreamStatus === 429 && diagnosticCode === 'provider-rate-limited')
              && !(upstreamStatus === 502 && diagnosticCode === 'provider-upstream-unavailable')) throw error;
            const rejection = input.ledger.readHttpRejection(taskId, attemptId);
            if (rejection?.upstreamStatus !== upstreamStatus || rejection.retryAfterSeconds !== retryAfterSeconds) throw error;
            const waitSeconds = rejection.retryAfterSeconds ?? (upstreamStatus === 429 ? 10 : 1);
            const after = input.ledger.snapshot(taskId);
            // The attempt remains charged. Keep a slot for this retry and every untouched batch.
            if (waitSeconds > 15 || after.pending || after.used.calls !== before.used.calls + 1
              || after.budget.calls - after.used.calls < batches.length - batchIndex
              || after.used.inputTokens + tokens > after.budget.inputTokens
              || after.used.outputTokens + input.maxOutputTokens > after.budget.outputTokens) throw error;
            initial.assertCurrent();
            transientRetried = true;
            input.store.renew(binding, lease, Date.now(), leaseMs);
            await waitForRetry(waitSeconds * 1000, undefined, { signal: input.signal });
            initial.assertCurrent();
            return invoke(randomUUID());
          }
        };
        let outcome: Awaited<ReturnType<typeof runWorldbookPreparationHost>>;
        try {
          outcome = await runBatch(inputTokens, false).catch(error => {
            if (!(error instanceof Error) || !REPAIRABLE_OUTPUT_ERRORS.has(error.message) || input.signal.aborted) throw error;
            const after = input.ledger.snapshot(taskId);
            const retryTokens = estimated(group, true);
            // Leave enough call slots for the subsequent untouched batches.
            if (after.pending || after.used.calls <= accounted.used.calls
              || after.budget.calls - after.used.calls < batches.length - batchIndex
              || retryTokens > input.maxBatchInputTokens || after.used.inputTokens + retryTokens > after.budget.inputTokens
              || after.used.outputTokens + input.maxOutputTokens > after.budget.outputTokens) throw error;
            input.store.renew(binding, lease, Date.now(), leaseMs);
            return runBatch(retryTokens, true);
          });
        } catch (error) {
          if (!(error instanceof WorldbookPreparationTerminalError) || input.signal.aborted) throw error;
          initial.assertCurrent();
          const after = input.ledger.snapshot(taskId);
          if (after.pending || after.used.calls <= accounted.used.calls) throw error;
          if (error.reason === 'content-filter') {
            // The provider rejected the request as a whole. It did not identify an entry.
            const indexes = group.map(({ index }) => index);
            input.store.recordFilteredGroup(binding, lease, filterScopeDigest, indexes);
            excludedIndexes = includeDuplicateContent([...excludedIndexes, ...indexes]);
            // A distinct source ID may contain identical bytes. Do not re-send those bytes in a later group.
            const remaining = batches.slice(batchIndex + 1)
              .map(batch => batch.filter(({ index }) => !excludedIndexes.has(index)))
              .filter(batch => batch.length > 0);
            batches.splice(batchIndex + 1, batches.length - batchIndex - 1, ...remaining);
            continue;
          }
          const remainingCalls = after.budget.calls - after.used.calls;
          if (group.length === 1 || remainingCalls < batches.length - batchIndex + 1) throw error;
          const middle = Math.floor(group.length / 2);
          const halves = [group.slice(0, middle), group.slice(middle)];
          if (after.used.inputTokens + halves.reduce((total, half) => total + estimated(half), 0) > after.budget.inputTokens
            || after.used.outputTokens + input.maxOutputTokens > after.budget.outputTokens) throw error;
          // A length response can be retried as smaller complete requests with the same sources.
          batches.splice(batchIndex, 1, ...halves);
          batchIndex--;
          continue;
        }
        initial.assertCurrent();
        for (const item of outcome.candidates) {
          const selected = group.find(({ source }) => item.sourceId === source.sourceId);
          if (!selected) throw new Error('worldbook-preparation-output-source-invalid');
          const { source, index } = selected;
          input.store.completeItem(binding, lease, index, source.raw, { status: 'needs-review',
            candidates: item.evidence.map(e => ({ text: e.text, start: e.start, end: e.end, excerpt: e.text })),
            covered: [], uncovered: [{ start: 0, end: source.raw.length }] }, undefined, sourceScopeDigest);
        }
      }
    }
    input.store.finish(binding, lease);
    const final = input.store.read(binding, raw)!;
    const excluded = exclusions();
    const processed = final.items.filter((item, index) => item !== null && !excludedIndexes.has(index)).length;
    return { taskId, status: 'partial', cached: false, processed, reused: [...reused].filter(index => !excludedIndexes.has(index)).length,
      remaining: final.items.length - processed - excluded.length, excluded,
      ...(budgetExhausted ? { budgetExhausted } : {}) };
  } catch (error) {
    try { input.store.finish(binding, lease, true); } catch { /* A lost lease must not mask the failure. */ }
    throw error;
  }
}

import { createHash } from 'node:crypto';
import { createEffectivePresetSnapshot, createEmptyEffectivePresetSnapshot } from '../../packages/core/public/effective-preset-snapshot.ts';
import { buildWorldbookPreparationRequest, validateWorldbookPreparation } from '../../packages/harness/worldbook-preparation.ts';
import type { ChatRequest, ChatResponse } from '../../packages/proxy/public/client.ts';

/** Host-owned snapshot must be rebuilt from current SQLite, preset file and session on every check. */
export interface PreparationHostSnapshot {
  readonly sessionId: string; readonly runId: string; readonly model: string;
  readonly currentInput: string; readonly lockDigest: string;
  readonly sources: readonly { readonly sourceId: string; readonly raw: string }[];
  readonly preset: null | { readonly assetId: string; readonly rawPreset: string;
    readonly overrides: Readonly<Record<string, boolean>>; readonly dynamicDependencies: string };
  readonly assertCurrent: () => void;
}
export interface PreparationHostGateway {
  /** Must use the admitted model gateway and invoke guard at physical adapter dispatch. */
  complete(request: ChatRequest, guard: () => void, signal: AbortSignal): Promise<ChatResponse>;
}

export class WorldbookPreparationTerminalError extends Error {
  constructor(readonly reason: 'content-filter' | 'length') {
    super(reason === 'content-filter' ? 'worldbook-preparation-output-filtered' : 'worldbook-preparation-output-length');
  }
}

const sha = (v: string) => `sha256:${createHash('sha256').update(v, 'utf8').digest('hex')}`;

/**
 * Creates structurally verified candidates only. It does not authorize a call,
 * prove semantic coverage, persist results, or establish consumption. The caller
 * must use an admitted gateway and a persistent budget ledger across retries.
 */
export async function runWorldbookPreparationHost(input: {
  readonly readAuthority: () => PreparationHostSnapshot;
  readonly gateway: PreparationHostGateway;
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
  readonly retryInvalidOutput?: boolean;
  readonly sourceOnly?: boolean;
}) {
  const read = () => {
    const snapshot = input.readAuthority();
    snapshot.assertCurrent();
    if (!snapshot.sessionId || !snapshot.runId || !snapshot.model || !/^sha256:[a-f0-9]{64}$/u.test(snapshot.lockDigest)) {
      throw new Error('worldbook-preparation-authority-invalid');
    }
    const preset = snapshot.preset ? createEffectivePresetSnapshot(snapshot.preset) : createEmptyEffectivePresetSnapshot();
    const identity = sha(JSON.stringify({ sessionId: snapshot.sessionId, runId: snapshot.runId,
      model: snapshot.model, currentInput: snapshot.currentInput, lockDigest: snapshot.lockDigest,
      sources: snapshot.sources, presetDigest: preset.digest }));
    return { snapshot, preset, identity };
  };
  if (input.signal.aborted) throw new Error('worldbook-preparation-cancelled');
  const initial = read();
  const { request, requestDigest } = buildWorldbookPreparationRequest({ model: initial.snapshot.model,
    currentInput: initial.snapshot.currentInput, lockDigest: initial.snapshot.lockDigest, presetDigest: initial.preset.digest,
    presetBlocks: initial.preset.blocks.map(block => block.effectiveContent), entries: initial.snapshot.sources,
    maxOutputTokens: input.maxOutputTokens, retryInvalidOutput: input.retryInvalidOutput, sourceOnly: input.sourceOnly });
  let fenced = false;
  const guard = () => {
    if (input.signal.aborted) throw new Error('worldbook-preparation-cancelled');
    initial.snapshot.assertCurrent();
    if (read().identity !== initial.identity) throw new Error('worldbook-preparation-source-stale');
    fenced = true;
  };
  guard();
  fenced = false;
  const response = await input.gateway.complete(request, guard, input.signal);
  if (!fenced) throw new Error('worldbook-preparation-dispatch-fence-missing');
  guard();
  if (response.finishReason === 'content_filter') throw new WorldbookPreparationTerminalError('content-filter');
  if (response.finishReason === 'length') throw new WorldbookPreparationTerminalError('length');
  if (response.finishReason !== 'stop' || typeof response.content !== 'string') throw new Error('worldbook-preparation-output-incomplete');
  const content = response.content.trim();
  // Some compatible providers still wrap a valid JSON document in one Markdown block.
  const jsonBlock = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(content);
  let decoded: unknown;
  try { decoded = JSON.parse(jsonBlock?.[1] ?? content); } catch { throw new Error('worldbook-preparation-json-invalid'); }
  return Object.freeze({ requestDigest, candidates: validateWorldbookPreparation(decoded, initial.snapshot.sources),
    /** Evidence only: semantic coverage is not established by this host. */
    semanticCoverage: 'unverified' as const });
}

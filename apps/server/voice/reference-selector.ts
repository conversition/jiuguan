/** Pure selection against an already frozen sample manifest. It does not open
 * files, infer labels, call models, or make historical jobs use new samples. */
export type ReferenceEmotion = 'neutral' | 'happy' | 'sad' | 'angry';
export type ReferenceDelivery = 'normal' | 'gentle' | 'whisper';
export type ExpressionDecision<T> = { state: 'explicit'; value: T } | { state: 'unspecified' };
export interface ReferenceExpression { emotion: ReferenceEmotion | null; delivery: ReferenceDelivery | null }
export interface ReferenceCandidate {
  voiceId: string; sampleId: string; revision: number; audioDigest: string;
  // Trial records are visible to future selectors but v8/v9 retain their
  // original ready-only semantics until a separately versioned executor exists.
  status: 'ready' | 'trial' | 'needs-review' | 'rejected' | 'archived';
  language: string | null; emotion: ReferenceEmotion | null; delivery: ReferenceDelivery | null;
  isDefault: boolean; referenceText: string; createdAt: number;
}
export interface ReferenceSelectionInput {
  voiceId: string;
  /** Host must query the frozen manifest completely for the relevant labels. */
  candidates: readonly ReferenceCandidate[];
  emotion: ExpressionDecision<ReferenceEmotion>;
  delivery: ExpressionDecision<ReferenceDelivery>;
  defaultExpression: ReferenceExpression;
  language: string | null;
  allowCrossLanguage: boolean;
  /** Supported target combinations are explicit capability declarations, not
   * guarantees of audible expression. An empty list means no style control. */
  supportedExpressions: readonly ReferenceExpression[];
  preferredSampleId?: string;
  previousSampleId?: string;
  /** Historical manifests retain the selection policy with which they were created. */
  selectorVersion?: string;
}
export type ReferenceSelection =
  | { status: 'selected'; voiceId: string; sampleId: string; revision: number; audioDigest: string;
      target: ReferenceExpression; reason: 'user' | 'exact' | 'partial' | 'default';
      fallbackReasons: Array<'style-reference-missing' | 'style-control-unsupported' | 'reference-language-unknown' | 'cross-language'> }
  | { status: 'unavailable'; reason: 'no-usable-same-voice-reference' | 'preferred-reference-unavailable' };

const eq = (a: ReferenceExpression, b: ReferenceExpression) => a.emotion === b.emotion && a.delivery === b.delivery;
const validId = (value: string) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value);
const normalizeLanguage = (value: string | null) => value === null ? null : value.trim().toLowerCase();
// Published defaults use zh-CN. Older manifests can also use the short zh tag.
export const automaticAsmrLanguages=['zh','zh-cn','zh-x-refined'] as const;
export function automaticReferenceAllowed(voiceId:string,language:string|null){
  return !voiceId.startsWith('voice_asmr_')||automaticAsmrLanguages.some(tag=>tag===language?.toLowerCase());
}

/** V2 expression: an explicitly natural dimension never inherits a default.
 * Unspecified dimensions independently inherit their corresponding default. */
export function resolveReferenceExpression(input: Pick<ReferenceSelectionInput, 'emotion' | 'delivery' | 'defaultExpression'>): ReferenceExpression {
  return {
    emotion: input.emotion.state === 'explicit' ? input.emotion.value : input.defaultExpression.emotion,
    delivery: input.delivery.state === 'explicit' ? input.delivery.value : input.defaultExpression.delivery,
  };
}

export function selectVoiceReference(input: ReferenceSelectionInput): ReferenceSelection {
  if (!validId(input.voiceId) || !Array.isArray(input.candidates)) throw new Error('voice-reference-selection-invalid');
  const target = resolveReferenceExpression(input);
  const language = normalizeLanguage(input.language);
  const candidates = input.candidates.filter(sample => sample.voiceId === input.voiceId && sample.status === 'ready'
    && (automaticReferenceAllowed(input.voiceId,sample.language) || sample.sampleId===input.preferredSampleId)
    && validId(sample.sampleId) && Number.isSafeInteger(sample.revision) && sample.revision > 0
    && /^[a-f0-9]{64}$/u.test(sample.audioDigest)
    && (language === null || sample.language === null || normalizeLanguage(sample.language) === language || input.allowCrossLanguage));
  const seen = new Set<string>();
  for (const sample of candidates) {
    if (seen.has(sample.sampleId)) throw new Error('voice-reference-manifest-invalid');
    seen.add(sample.sampleId);
  }
  if (!candidates.length) return {status:'unavailable',reason:input.preferredSampleId ? 'preferred-reference-unavailable' : 'no-usable-same-voice-reference'};
  const supported = input.supportedExpressions.some(expression => eq(expression, target));
  const hasTarget = target.emotion !== null || target.delivery !== null;
  const matching = (sample: ReferenceCandidate) => Number(target.emotion !== null && sample.emotion === target.emotion)
    + Number(target.delivery !== null && sample.delivery === target.delivery);
  const dimensions = Number(target.emotion !== null) + Number(target.delivery !== null);
  const tier = (sample: ReferenceCandidate): 0 | 1 | 2 => {
    const matches = matching(sample);
    if (hasTarget && matches === dimensions) return 0;
    // A recorded partial match is useful even when the synthesis engine cannot
    // express the requested combination through its instruction controls.
    if (matches > 0 && (input.selectorVersion==='reference-v2' || supported)) return 1;
    return 2;
  };
  let chosen: ReferenceCandidate;
  if (input.preferredSampleId !== undefined) {
    const preferred = candidates.find(sample => sample.sampleId === input.preferredSampleId);
    if (!preferred) return {status:'unavailable',reason:'preferred-reference-unavailable'};
    chosen = preferred;
  } else {
    const languageRank = (sample: ReferenceCandidate) => language === null || normalizeLanguage(sample.language) === language ? 0 : sample.language === null ? 1 : 2;
    // Pick the best matching recorded expression first; language and a
    // deterministic identity then break ties. A cross-language choice is
    // always reported below rather than silently misrepresenting the sample.
    chosen = [...candidates].sort((a,b) => (input.selectorVersion==='reference-v2' ? tier(a)-tier(b) || languageRank(a)-languageRank(b) : languageRank(a)-languageRank(b) || tier(a)-tier(b))
      || Number(b.sampleId === input.previousSampleId)-Number(a.sampleId === input.previousSampleId)
      || Number(b.isDefault)-Number(a.isDefault) || a.sampleId.localeCompare(b.sampleId, 'en'))[0]!;
  }
  const selectedTier = tier(chosen);
  const reason = input.preferredSampleId !== undefined ? 'user' : selectedTier === 0 ? 'exact' : selectedTier === 1 ? 'partial' : 'default';
  const fallbackReasons: Extract<ReferenceSelection, {status:'selected'}>['fallbackReasons'] = [];
  if (hasTarget && selectedTier !== 0) fallbackReasons.push('style-reference-missing');
  const requiresStyleControl = (target.emotion !== null && target.emotion !== 'neutral')
    || (target.delivery !== null && target.delivery !== 'normal');
  if (requiresStyleControl && !supported) fallbackReasons.push('style-control-unsupported');
  if (language !== null && chosen.language === null) fallbackReasons.push('reference-language-unknown');
  else if (language !== null && normalizeLanguage(chosen.language) !== language) fallbackReasons.push('cross-language');
  return {status:'selected',voiceId:input.voiceId,sampleId:chosen.sampleId,revision:chosen.revision,
    audioDigest:chosen.audioDigest,target,reason,fallbackReasons};
}

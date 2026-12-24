/** Pure planning only: caller must validate the authorization evidence and actual assets. */
export interface TrainingSource {
  id: string;
  /** Digest of the original recording, not a filename or model-generated transcript. */
  digest: string;
  durationMs: number;
  kind: 'speech' | 'event';
  authorization: 'verified' | 'missing';
  speaker: 'verified' | 'ambiguous';
  /** Whether matching transcript is available and verified for this speech source. */
  transcript: 'verified' | 'missing';
}
export interface TrainingResources {
  trainerAvailable: boolean;
  /** Measured peak for the exact trainer/model/config on the selected device. */
  measuredPeakMiB: number | null;
  freeMiB: number | null;
  reserveMiB: number;
}
export type PreflightBlock = 'invalid-input' | 'authorization-required' | 'speaker-ambiguous' |
  'duplicate-source' | 'insufficient-speech' | 'insufficient-holdout' | 'trainer-unavailable' |
  'resource-unverified' | 'insufficient-vram';
export interface TrainingRange { sourceId: string; startMs: number; endMs: number }
export interface TrainingPreflight {
  status: 'blocked' | 'ready-to-prepare';
  reasons: PreflightBlock[];
  train: TrainingRange[];
  holdout: TrainingRange[];
  /** Preserved separately: never treated as untranscribed speech or deleted. */
  events: string[];
  excludedSpeech: string[];
  gapMs: number;
}

const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const digest = /^(?:sha256:)?[a-f0-9]{64}$/u;
const int = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;
const TRAIN_MIN = 45_000;
const HOLDOUT_MIN = 10_000;
const GAP = 2_000;

/**
 * The returned ranges are a planning snapshot, not proof of rights or training.
 * Split before augmentation; caller must revalidate digests, duration, identity,
 * transcripts and rights at materialization time. No paths or raw audio are accepted.
 */
export function preflightVoiceTraining(sources: readonly TrainingSource[], resources: TrainingResources): TrainingPreflight {
  const blocked = (reason: PreflightBlock): TrainingPreflight => ({ status:'blocked', reasons:[reason], train:[], holdout:[], events:[], excludedSpeech:[], gapMs:GAP });
  if (!Array.isArray(sources) || sources.length > 10000 || !resources || typeof resources.trainerAvailable !== 'boolean'
    || !int(resources.reserveMiB) || !(resources.freeMiB === null || int(resources.freeMiB))
    || !(resources.measuredPeakMiB === null || (int(resources.measuredPeakMiB) && resources.measuredPeakMiB > 0))) return blocked('invalid-input');
  const seenIds = new Set<string>(), seenDigests = new Set<string>();
  for (const s of sources) {
    if (!s || typeof s.id !== 'string' || !id.test(s.id) || typeof s.digest !== 'string' || !digest.test(s.digest)
      || !int(s.durationMs) || s.durationMs === 0 || s.durationMs > 86_400_000 || !['speech','event'].includes(s.kind)
      || !['verified','missing'].includes(s.authorization) || !['verified','ambiguous'].includes(s.speaker)
      || !['verified','missing'].includes(s.transcript)) return blocked('invalid-input');
    const normalizedDigest = s.digest.replace(/^sha256:/u,'');
    if (seenIds.has(s.id) || seenDigests.has(normalizedDigest)) return blocked('duplicate-source');
    seenIds.add(s.id); seenDigests.add(normalizedDigest);
    if (s.authorization !== 'verified') return blocked('authorization-required');
    if (s.speaker !== 'verified') return blocked('speaker-ambiguous');
  }
  const events = sources.filter(s => s.kind === 'event').map(s => s.id);
  const excludedSpeech = sources.filter(s => s.kind === 'speech' && s.transcript !== 'verified').map(s => s.id);
  const speech = sources.filter(s => s.kind === 'speech' && s.transcript === 'verified')
    .sort((a,b) => a.id.localeCompare(b.id, 'en'));
  const train: TrainingRange[] = [], holdout: TrainingRange[] = [];
  const total = speech.reduce((sum, s) => sum + s.durationMs, 0);
  let dataReason: PreflightBlock | undefined;
  if (total < TRAIN_MIN + HOLDOUT_MIN) dataReason = 'insufficient-speech';
  else if (speech.length === 1) {
    const s = speech[0]!;
    const held = Math.max(HOLDOUT_MIN, Math.floor(s.durationMs * 0.2));
    const trainEnd = s.durationMs - held - GAP;
    if (trainEnd < TRAIN_MIN) dataReason = 'insufficient-holdout';
    else {
      train.push({sourceId:s.id,startMs:0,endMs:trainEnd});
      holdout.push({sourceId:s.id,startMs:trainEnd + GAP,endMs:s.durationMs});
    }
  } else {
    // Whole-source split: never allow slices of the same recording across sets.
    // Prefer one sufficiently long source, otherwise combine short sources.
    const sorted = [...speech].sort((a,b) => a.durationMs-b.durationMs || a.id.localeCompare(b.id, 'en'));
    const candidate = sorted.find(s => s.durationMs >= HOLDOUT_MIN && total - s.durationMs >= TRAIN_MIN);
    const held = candidate ? [candidate] : (() => {
      const out: TrainingSource[] = []; let duration = 0;
      for (const s of sorted) { if (duration >= HOLDOUT_MIN) break; out.push(s); duration += s.durationMs; }
      return duration >= HOLDOUT_MIN && total - duration >= TRAIN_MIN ? out : [];
    })();
    if (!held.length) dataReason = 'insufficient-holdout';
    else { const heldIds = new Set(held.map(s => s.id)); for (const s of speech) (heldIds.has(s.id) ? holdout : train).push({sourceId:s.id,startMs:0,endMs:s.durationMs}); }
  }
  const reasons: PreflightBlock[] = [];
  if (dataReason) reasons.push(dataReason);
  if (!resources.trainerAvailable) reasons.push('trainer-unavailable');
  if (resources.freeMiB === null || resources.measuredPeakMiB === null) reasons.push('resource-unverified');
  else if (resources.freeMiB < resources.measuredPeakMiB + resources.reserveMiB) reasons.push('insufficient-vram');
  return { status:reasons.length ? 'blocked' : 'ready-to-prepare', reasons, train, holdout, events, excludedSpeech, gapMs:GAP };
}

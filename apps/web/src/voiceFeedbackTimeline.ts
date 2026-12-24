export type VoiceFeedbackState = 'trial' | 'preferred' | 'excluded';
export type VoiceFeedbackAction = 'preferred' | 'excluded' | 'undo' | 'alternate';

/** This is presentation data supplied for a verified rendered asset, not a
 * client assertion of which reference was used. The server resolves that. */
export interface VoiceFeedbackSegment {
  index: number;
  startMs: number;
  endMs: number;
  characterName: string;
  expressionLabel: string;
  executionDescription?: string;
  feedback: VoiceFeedbackState;
  revision: number;
}
export interface VoiceFeedbackTimeline {
  jobId: string;
  assetId: string;
  segments: readonly VoiceFeedbackSegment[];
}
export interface VoiceFeedbackRequest {
  jobId: string;
  assetId: string;
  segmentIndex: number;
  action: VoiceFeedbackAction;
  expectedRevision: number;
}

/** Half-open intervals leave silence and ambiguous boundaries unselected. */
export function feedbackSegmentAt(timeline: VoiceFeedbackTimeline | null, timeMs: number): VoiceFeedbackSegment | null {
  if (!timeline || !timeline.jobId || !timeline.assetId || !Number.isFinite(timeMs) || timeMs < 0 || !Array.isArray(timeline.segments)) return null;
  let match: VoiceFeedbackSegment | null = null;
  const indexes = new Set<number>();
  for (const item of timeline.segments) {
    if (!item || !Number.isSafeInteger(item.index) || item.index < 0 || indexes.has(item.index)
      || !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs) || item.startMs < 0 || item.endMs <= item.startMs
      || typeof item.characterName !== 'string' || !item.characterName.trim() || typeof item.expressionLabel !== 'string' || !item.expressionLabel.trim()
      || !['trial','preferred','excluded'].includes(item.feedback) || !Number.isSafeInteger(item.revision) || item.revision < 0) return null;
    indexes.add(item.index);
    if (timeMs >= item.startMs && timeMs < item.endMs) { if (match) return null; match = item; }
  }
  return match;
}

export function makeFeedbackRequest(timeline: VoiceFeedbackTimeline | null, timeMs: number, action: VoiceFeedbackAction): VoiceFeedbackRequest | null {
  const segment = feedbackSegmentAt(timeline,timeMs);
  if (!segment || !timeline || !['preferred','excluded','undo','alternate'].includes(action) || action === 'undo' && segment.feedback === 'trial') return null;
  return {jobId:timeline.jobId,assetId:timeline.assetId,segmentIndex:segment.index,action,expectedRevision:segment.revision};
}

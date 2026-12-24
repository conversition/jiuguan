import type {createVoiceFeedbackClient} from './voiceFeedbackClient.ts';
import type {VoiceFeedbackRequest,VoiceFeedbackState,VoiceFeedbackTimeline} from './voiceFeedbackTimeline.ts';

export class VoiceFeedbackRefreshError extends Error {
  constructor(){super('评价已保存，但同一参考的其他片段尚未刷新，请刷新状态。');}
}

/** The POST may be retried with the same event ID only until confirmed.
 * Afterwards a failed GET is a refresh failure, never a second vote. */
export async function submitVoiceFeedbackAndRefresh(input:{client:ReturnType<typeof createVoiceFeedbackClient>;request:VoiceFeedbackRequest;eventId:string;
  isCurrent():boolean;onCommitted(value:{state:VoiceFeedbackState;revision:number}):void;onRefresh(value:VoiceFeedbackTimeline):void}) {
  const result=await input.client.submit(input.request,input.eventId);
  if(!input.isCurrent())return;
  input.onCommitted(result);
  try {
    const timeline=await input.client.timeline(input.request.jobId,input.request.assetId);
    if(input.isCurrent())input.onRefresh(timeline);
  } catch {if(input.isCurrent())throw new VoiceFeedbackRefreshError();}
}

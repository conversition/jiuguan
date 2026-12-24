import React from 'react';
import {feedbackSegmentAt, makeFeedbackRequest, type VoiceFeedbackAction, type VoiceFeedbackRequest, type VoiceFeedbackTimeline} from './voiceFeedbackTimeline.ts';

/** Controlled component only. Its host must supply a verified output timeline,
 * handle authorization/idempotency and resolve reference identity server-side. */
export function VoiceSegmentFeedback({timeline,timeMs,busy,onAction,onPromote,allowAlternate=false}: {
  timeline:VoiceFeedbackTimeline|null; timeMs:number; busy:boolean;
  onPromote?:(index:number)=>void;
  allowAlternate?:boolean;
  onAction:(request:VoiceFeedbackRequest)=>void;
}) {
  const segment=feedbackSegmentAt(timeline,timeMs);
  const send=(action:VoiceFeedbackAction)=>{if(busy)return;const request=makeFeedbackRequest(timeline,timeMs,action);if(request)onAction(request);};
  if(!segment)return <p className="workshop-note" role="status">当前没有可评价的朗读片段。</p>;
  return <section className="voice-segment-feedback" aria-label="评价当前朗读片段">
    <p className="workshop-note">{segment.characterName} · {segment.expressionLabel} · {segment.feedback==='preferred'?'已保留':segment.feedback==='excluded'?'该语气已排除':'待评价'}</p>
    {segment.executionDescription&&<p className="workshop-note">{segment.executionDescription}</p>}
    <div className="workshop-actions">
      <button type="button" disabled={busy} aria-pressed={segment.feedback==='preferred'} onClick={()=>send('preferred')}>👍 保留</button>
      <button type="button" disabled={busy} aria-pressed={segment.feedback==='excluded'} onClick={()=>send('excluded')}>👎 该语气不再使用</button>
      <button type="button" disabled={busy||segment.feedback==='trial'} onClick={()=>send('undo')}>撤销评价</button>
      {onPromote&&<button type="button" disabled={busy} onClick={()=>onPromote(segment.index)}>沉淀入中文优化版</button>}
    <button type="button" disabled={busy||!allowAlternate} onClick={()=>send('alternate')}>换一个参考</button>
    </div>
    <p className="workshop-note">评价只影响当前角色和语气的参考选择；录音素材会保留。</p>
  </section>;
}

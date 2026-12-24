import {createHash} from 'node:crypto';
import {groupExpressionPlanV2,type ExpressionPlanV2} from './expression-plan-v2.ts';
import {freezeRenderV8,type SegmentRequestV8,type VoiceManifestV8} from './render-v8-snapshot.ts';
import {splitVoiceText} from './text.ts';
import type {VoiceDelivery,VoicePauseAfterMs} from './planner.ts';

/** Old worker supports these six style controls. Other combinations can still
 * select a matching reference, but must disclose an instruction fallback. */
const legacyCapabilities=[{emotion:'neutral',delivery:'normal'},{emotion:'neutral',delivery:'gentle'},
  {emotion:'neutral',delivery:'whisper'},{emotion:'happy',delivery:'normal'},
  {emotion:'sad',delivery:'normal'},{emotion:'angry',delivery:'normal'}] as const;
export const EXPRESSION_V2_LEGACY_POLICY='expression-v2-legacy-delivery-v1';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const validId=(value:string)=>/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value);

/** Create an immutable selection before any synthesis. The original v8 plan
 * and its exact digest remain untouched: this policy is for explicitly opted-in
 * versioned jobs only. The host must bind the returned snapshot transactionally. */
export function freezeExpressionRenderV2(input:{plan:ExpressionPlanV2;serializedPlan:string;expectedText:string;manifest:VoiceManifestV8;
  characterIds:readonly string[];bindings:readonly {characterId:string;voiceId:string}[];fallbackVoiceId:string}) {
  if(typeof input.serializedPlan!=='string'||JSON.stringify(input.plan)!==input.serializedPlan||input.plan.text!==input.expectedText
    ||!Array.isArray(input.characterIds)||!Array.isArray(input.bindings)||!validId(input.fallbackVoiceId))throw new Error('voice-expression-v2-invalid');
  const characters=new Set(input.characterIds),voices=new Map<string,string>();
  if(characters.size!==input.characterIds.length||input.characterIds.some(id=>!validId(id)))throw new Error('voice-expression-v2-invalid');
  for(const binding of input.bindings){if(!binding||!validId(binding.voiceId)||(binding.characterId!=='@narrator'&&!characters.has(binding.characterId))||voices.has(binding.characterId))throw new Error('voice-expression-v2-invalid');voices.set(binding.characterId,binding.voiceId);}
  const grouped=groupExpressionPlanV2(input.plan),segments:SegmentRequestV8[]=[];
  for(const group of grouped.groups) {
    if(group.characterId!==null&&!characters.has(group.characterId))throw new Error('voice-expression-v2-invalid');
    const voiceId=voices.get(group.characterId??'@narrator')??input.fallbackVoiceId;
    const pieces=splitVoiceText(group.text).filter(value=>value.trim());
    if(!pieces.length){if(segments.length)segments.at(-1)!.pauseAfterMs=Math.max(segments.at(-1)!.pauseAfterMs,group.pauseAfterMs);continue;}
    pieces.forEach((text,index)=>segments.push({index:segments.length,text,voiceId,
      emotion:group.emotion===null?{state:'unspecified'}:{state:'explicit',value:group.emotion},
      delivery:group.delivery===null?{state:'unspecified'}:{state:'explicit',value:group.delivery},language:null,
      pauseAfterMs:index===pieces.length-1?group.pauseAfterMs:0}));
  }
  if(!segments.length)throw new Error('voice-expression-v2-invalid');segments.at(-1)!.pauseAfterMs=0;
  const snapshot=freezeRenderV8({manifest:input.manifest,planDigest:hash(input.serializedPlan),policyVersion:EXPRESSION_V2_LEGACY_POLICY,
    segments,allowCrossLanguage:true,supportedExpressions:legacyCapabilities});
  const delivery=(target:{emotion:string|null;delivery:string|null}):VoiceDelivery=>{
    if(target.delivery==='whisper')return 'whisper';if(target.delivery==='gentle')return 'gentle';
    if(target.emotion==='happy')return 'excited';if(target.emotion==='sad')return 'sad';if(target.emotion==='angry')return 'angry';return 'neutral';
  };
  const execution=segments.map((segment,index)=>({text:segment.text,voiceId:segment.voiceId,
    delivery:delivery(snapshot.segments[index]!.target),pauseAfterMs:segment.pauseAfterMs as VoicePauseAfterMs,
    /** True means the single-value worker cannot receive the entire target. */
    styleFallback:snapshot.segments[index]!.fallbackReasons.includes('style-control-unsupported')}));
  return {snapshot,execution};
}

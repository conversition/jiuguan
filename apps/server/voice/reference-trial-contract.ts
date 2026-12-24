export type TrialTargetEmotion='neutral'|'happy'|'sad'|'angry';
export type TrialTargetDelivery='normal'|'gentle'|'whisper';
export type ReferenceTrialTarget={version:1;targetEmotion:TrialTargetEmotion;targetDelivery:TrialTargetDelivery};

/** Target labels identify the requested trial bucket. They make no claim that
 * the reference or generated speech has the requested expression. */
export function validateReferenceTrialTarget(value:unknown):ReferenceTrialTarget {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('voice-reference-trial-invalid');
  const item=value as Record<string,unknown>;
  if(Object.keys(item).sort().join(',')!=='targetDelivery,targetEmotion,version'||item.version!==1
    ||!['neutral','happy','sad','angry'].includes(String(item.targetEmotion))||typeof item.targetEmotion!=='string'
    ||!['normal','gentle','whisper'].includes(String(item.targetDelivery))||typeof item.targetDelivery!=='string')throw new Error('voice-reference-trial-invalid');
  return Object.freeze({version:1,targetEmotion:item.targetEmotion as TrialTargetEmotion,targetDelivery:item.targetDelivery as TrialTargetDelivery});
}

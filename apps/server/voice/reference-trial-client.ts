import {createVoiceWorkerClient} from './backend.ts';
import {validateReferenceTrialTarget,type ReferenceTrialTarget} from './reference-trial-contract.ts';

export type ReferenceTrialRequest={text:string;referencePath:string;referenceText:string;expectedModelDigest:string;target:ReferenceTrialTarget};
export type ReferenceTrialResult={wav:Buffer;referenceMode:'trial-v1';expressionResult:'unverified';target:ReferenceTrialTarget;modelDigest:string};

/** Explicitly separate from old render protocols. The parent worker client
 * verifies capability, model identity and all response headers before audio
 * is returned. Neither target tag is evidence about the actual expression. */
export function createReferenceTrialWorkerClient(baseUrl:string,tokenFile:string){
  const synthesize=createVoiceWorkerClient(baseUrl,tokenFile);
  return async (input:ReferenceTrialRequest,assertDispatch:()=>void):Promise<ReferenceTrialResult>=>{
    if(!input||typeof input!=='object')throw new Error('voice-reference-trial-invalid');
    if(typeof assertDispatch!=='function')throw new Error('voice-reference-trial-invalid');
    const target=validateReferenceTrialTarget(input.target),modelDigest=input.expectedModelDigest;
    const wav=await synthesize({text:input.text,referencePath:input.referencePath,referenceText:input.referenceText,
      expectedModelDigest:modelDigest,referenceTrial:target,beforeTrialDispatch:assertDispatch});
    return {wav,referenceMode:'trial-v1',expressionResult:'unverified',target,modelDigest};
  };
}

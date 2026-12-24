import {createHash} from 'node:crypto';
import {selectVoiceReference, type ReferenceCandidate, type ReferenceExpression, type ReferenceEmotion, type ReferenceDelivery, type ExpressionDecision} from './reference-selector.ts';

/** V8 snapshots freeze the selected library and model inputs for each job. */
export const RENDER_V8 = 8;
export interface FrozenVoiceProfile {
  voiceId:string; profileSnapshotDigest:string; defaultExpression:ReferenceExpression;
  rvcModelId:string|null; samples:ReferenceCandidate[];
}
export interface LibraryManifestPayloadV1 {version:1;profiles:Array<{voiceId:string;name:string;defaultDelivery:string;rvcModelId:string|null;legacy:boolean}>;
  model:{engine:string;modelDigest:string;instructionVersion:string;selectorVersion:string;renderVersion:number}}
export interface VoiceManifestV8 { version:1; libraryManifestDigest:string; model:LibraryManifestPayloadV1['model']; profiles:FrozenVoiceProfile[] }
export interface SegmentRequestV8 {
  index:number; text:string; voiceId:string; emotion:ExpressionDecision<ReferenceEmotion>;
  delivery:ExpressionDecision<ReferenceDelivery>; language:string|null; pauseAfterMs:number;
  preferredSampleId?:string; previousSampleId?:string;
}
export interface SegmentSnapshotV8 {
  index:number; textDigest:string; voiceId:string; pauseAfterMs:number;
  sampleId:string; sampleRevision:number; audioDigest:string; referenceTextDigest:string;
  target:ReferenceExpression; reason:string; fallbackReasons:string[]; rvcModelId:string|null;
}
export interface RenderSnapshotV8 {
  version:8; libraryManifestDigest:string; manifestDigest:string; model:LibraryManifestPayloadV1['model']; planDigest:string; policyVersion:string; segments:SegmentSnapshotV8[];
}
export interface ExecutionParametersV8 {engineId:string; engineVersion:string; modelDigest:string;
  mode:string; instruction:string; parametersDigest:string; rvcParametersDigest:string|null}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const validDigest=(value:string)=>/^[a-f0-9]{64}$/u.test(value);
const fail=():never=>{throw new Error('voice-render-snapshot-invalid');};
const ordered = <T>(values:readonly T[], key:(value:T)=>string) => [...values].sort((a,b)=>key(a)<key(b)?-1:key(a)>key(b)?1:0);
function normalizedManifest(manifest:VoiceManifestV8):VoiceManifestV8 {
  if(manifest?.version!==1 || !validDigest(manifest.libraryManifestDigest) || !manifest.model || manifest.model.renderVersion!==8 || !validDigest(manifest.model.modelDigest) || !manifest.model.engine || !manifest.model.instructionVersion || !manifest.model.selectorVersion || !Array.isArray(manifest.profiles)) return fail();
  const ids=new Set<string>();
  const profiles=ordered(manifest.profiles,p=>p.voiceId).map(profile=>{
    if(!profile.voiceId||ids.has(profile.voiceId)||!validDigest(profile.profileSnapshotDigest)||!Array.isArray(profile.samples)) return fail();
    ids.add(profile.voiceId); const sampleIds=new Set<string>();
    const samples=ordered(profile.samples,s=>s.sampleId).map(sample=>{
      if(sample.voiceId!==profile.voiceId||!sample.sampleId||sampleIds.has(sample.sampleId)||!Number.isSafeInteger(sample.revision)||sample.revision<1||!validDigest(sample.audioDigest)||typeof sample.referenceText!=='string') return fail();
      sampleIds.add(sample.sampleId);
      return {voiceId:sample.voiceId,sampleId:sample.sampleId,revision:sample.revision,audioDigest:sample.audioDigest,
        status:sample.status,language:sample.language,emotion:sample.emotion,delivery:sample.delivery,
        isDefault:sample.isDefault,referenceText:sample.referenceText,createdAt:sample.createdAt};
    });
    if(!profile.defaultExpression||!(profile.rvcModelId===null||typeof profile.rvcModelId==='string')) return fail();
    return {voiceId:profile.voiceId,profileSnapshotDigest:profile.profileSnapshotDigest,
      defaultExpression:{emotion:profile.defaultExpression.emotion,delivery:profile.defaultExpression.delivery},rvcModelId:profile.rvcModelId,samples};
  });
  return {version:1,libraryManifestDigest:manifest.libraryManifestDigest,model:{engine:manifest.model.engine,modelDigest:manifest.model.modelDigest,instructionVersion:manifest.model.instructionVersion,selectorVersion:manifest.model.selectorVersion,renderVersion:manifest.model.renderVersion},profiles};
}
/** The library's exact V1 payload and all sample pages are the source of truth.
 * Recompute its domain-separated digest before deriving render fields. */
export function mapLibraryManifestV8(payload:LibraryManifestPayloadV1, samples:readonly ReferenceCandidate[], expectedDigest:string):VoiceManifestV8 {
  if(payload?.version!==1||!Array.isArray(payload.profiles)||!Array.isArray(samples)||!validDigest(expectedDigest)||payload.model?.renderVersion!==8) return fail();
  const stable=(s:ReferenceCandidate)=>({voiceId:s.voiceId,sampleId:s.sampleId,revision:s.revision,audioDigest:s.audioDigest,status:s.status,language:s.language,emotion:s.emotion,delivery:s.delivery,isDefault:s.isDefault,referenceText:s.referenceText,createdAt:s.createdAt});
  const orderedSamples=[...samples].sort((a,b)=>a.voiceId.localeCompare(b.voiceId,'en')||a.sampleId.localeCompare(b.sampleId,'en'));
  if(samples.some((s,i)=>s.voiceId!==orderedSamples[i]?.voiceId||s.sampleId!==orderedSamples[i]?.sampleId)) return fail();
  const source=createHash('sha256').update('jiuguan-voice-manifest-v1\n').update(JSON.stringify(payload)).update('\n');
  for(const sample of orderedSamples) source.update(JSON.stringify(stable(sample))).update('\n');
  if(source.digest('hex')!==expectedDigest) return fail();
  const mapping:Record<string,ReferenceExpression>={neutral:{emotion:'neutral',delivery:'normal'},gentle:{emotion:'neutral',delivery:'gentle'},whisper:{emotion:'neutral',delivery:'whisper'},excited:{emotion:'happy',delivery:'normal'},sad:{emotion:'sad',delivery:'normal'},angry:{emotion:'angry',delivery:'normal'}};
  const seen=new Set<string>();
  const profiles=payload.profiles.map(profile=>{if(seen.has(profile.voiceId)||!mapping[profile.defaultDelivery])return fail();seen.add(profile.voiceId);
    return {voiceId:profile.voiceId,profileSnapshotDigest:hash(`${expectedDigest}\n${JSON.stringify(profile)}`),defaultExpression:mapping[profile.defaultDelivery]!,rvcModelId:profile.rvcModelId,samples:orderedSamples.filter(s=>s.voiceId===profile.voiceId)};});
  if(orderedSamples.some(s=>!seen.has(s.voiceId))) return fail();
  return normalizedManifest({version:1,libraryManifestDigest:expectedDigest,model:payload.model,profiles});
}
export function manifestDigestV8(manifest:VoiceManifestV8):string {return hash(JSON.stringify(normalizedManifest(manifest)));}

/** Include this digest in the job uniqueness identity (not just cast digest). */
export function jobIdentityV8(input:{sourceDigest:string;epoch:number;castDigest:string;libraryManifestDigest:string;manifestDigest:string;policyVersion:string}):string {
  if(!validDigest(input.sourceDigest)||!validDigest(input.castDigest)||!validDigest(input.libraryManifestDigest)||!validDigest(input.manifestDigest)||!Number.isSafeInteger(input.epoch)||input.epoch<0||!input.policyVersion) return fail();
  return hash(JSON.stringify({renderVersion:8,sourceDigest:input.sourceDigest,epoch:input.epoch,castDigest:input.castDigest,libraryManifestDigest:input.libraryManifestDigest,manifestDigest:input.manifestDigest,policyVersion:input.policyVersion}));
}

/** Execute once after the validated plan and segment boundaries are fixed. The
 * host must persist this entire result atomically before any synthesis. */
export function freezeRenderV8(input:{manifest:VoiceManifestV8;planDigest:string;policyVersion:string;
  segments:readonly SegmentRequestV8[];allowCrossLanguage:boolean;supportedExpressions:readonly ReferenceExpression[]}):RenderSnapshotV8 {
  const manifest=normalizedManifest(input.manifest), manifestDigest=manifestDigestV8(manifest);
  if(!validDigest(input.planDigest)||!input.policyVersion||!Array.isArray(input.segments)||!input.segments.length) return fail();
  const profiles=new Map(manifest.profiles.map(p=>[p.voiceId,p]));
  const segments=input.segments.map((segment,index)=>{
    if(segment.index!==index||typeof segment.text!=='string'||!segment.text.trim()||!Number.isSafeInteger(segment.pauseAfterMs)||segment.pauseAfterMs<0) return fail();
    const profile=profiles.get(segment.voiceId);if(!profile) return fail();
    const selected=selectVoiceReference({voiceId:segment.voiceId,candidates:profile.samples,
      emotion:segment.emotion, delivery:segment.delivery,
      defaultExpression:profile.defaultExpression,language:segment.language,allowCrossLanguage:input.allowCrossLanguage,
      supportedExpressions:input.supportedExpressions,preferredSampleId:segment.preferredSampleId,previousSampleId:segment.previousSampleId,selectorVersion:manifest.model.selectorVersion});
    if(selected.status!=='selected') throw new Error(`voice-render-reference-${selected.reason}`);
    const sample=profile.samples.find(s=>s.sampleId===selected.sampleId && s.revision===selected.revision);if(!sample) return fail();
    return {index,textDigest:hash(segment.text),voiceId:segment.voiceId,pauseAfterMs:segment.pauseAfterMs,
      sampleId:selected.sampleId,sampleRevision:selected.revision,audioDigest:selected.audioDigest,
      referenceTextDigest:hash(sample.referenceText),target:selected.target,reason:selected.reason,
      fallbackReasons:[...selected.fallbackReasons],rvcModelId:profile.rvcModelId};
  });
  return {version:8,libraryManifestDigest:manifest.libraryManifestDigest,manifestDigest,model:manifest.model,planDigest:input.planDigest,policyVersion:input.policyVersion,segments};
}
export function renderSnapshotDigestV8(snapshot:RenderSnapshotV8):string {return hash(JSON.stringify(snapshot));}

/** On recovery compare stored bytes/digest and expected manifest+plan BEFORE
 * use. No live library lookup or implicit reselection is performed here. */
export function restoreRenderV8(serialized:string,digest:string,libraryManifestDigest:string,manifestDigest:string,planDigest:string):RenderSnapshotV8 {
  if(!validDigest(digest)||hash(serialized)!==digest) return fail();
  let value:RenderSnapshotV8;try{value=JSON.parse(serialized);}catch{return fail();}
  if(value?.version!==8||value.libraryManifestDigest!==libraryManifestDigest||value.manifestDigest!==manifestDigest||value.planDigest!==planDigest||!validDigest(libraryManifestDigest)||!validDigest(manifestDigest)||!validDigest(planDigest)||!value.model||value.model.renderVersion!==8||!value.model.engine||!validDigest(value.model.modelDigest)||!value.model.instructionVersion||!value.model.selectorVersion||!value.policyVersion||!Array.isArray(value.segments)||!value.segments.length) return fail();
  for(const [index,s] of value.segments.entries()) if(!s||s.index!==index||!validDigest(s.textDigest)||!validDigest(s.audioDigest)||!validDigest(s.referenceTextDigest)||!s.voiceId||!s.sampleId||!Number.isSafeInteger(s.sampleRevision)||s.sampleRevision<1||!Number.isSafeInteger(s.pauseAfterMs)||s.pauseAfterMs<0||!s.target||!['neutral','happy','sad','angry',null].includes(s.target.emotion)||!['normal','gentle','whisper',null].includes(s.target.delivery)||!['user','exact','partial','default'].includes(s.reason)||!Array.isArray(s.fallbackReasons)||s.fallbackReasons.some(r=>!['style-reference-missing','style-control-unsupported','reference-language-unknown','cross-language'].includes(r))||!(s.rvcModelId===null||typeof s.rvcModelId==='string')) return fail();
  return value;
}

/** Actual adapter choice must be known before computing this key. Hashes must
 * describe the real model and parameters; this function makes no capability claim. */
export function segmentCacheKeyV8(snapshot:RenderSnapshotV8,index:number,execution:ExecutionParametersV8):string {
  const s=snapshot.segments[index];if(snapshot.version!==8||!s||s.index!==index||execution.engineId!==snapshot.model?.engine||execution.modelDigest!==snapshot.model?.modelDigest||!execution.engineVersion||!validDigest(execution.modelDigest)||!execution.mode||typeof execution.instruction!=='string'||!validDigest(execution.parametersDigest)||(execution.rvcParametersDigest!==null&&!validDigest(execution.rvcParametersDigest))) return fail();
  return hash(JSON.stringify({renderVersion:8,libraryManifestDigest:snapshot.libraryManifestDigest,manifestDigest:snapshot.manifestDigest,model:snapshot.model,planDigest:snapshot.planDigest,policyVersion:snapshot.policyVersion,segment:s,
    execution:{engineId:execution.engineId,engineVersion:execution.engineVersion,modelDigest:execution.modelDigest,
      mode:execution.mode,instruction:execution.instruction,parametersDigest:execution.parametersDigest,rvcParametersDigest:execution.rvcParametersDigest}}));
}

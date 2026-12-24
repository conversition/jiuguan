import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {FeedbackReference} from './reference-feedback.ts';
import {automaticReferenceAllowed} from './reference-selector.ts';
import {validateReferenceTrialTarget,type ReferenceTrialTarget} from './reference-trial-contract.ts';
import type {ReferenceTrialRequest,ReferenceTrialResult} from './reference-trial-client.ts';
import {groupExpressionPlanV2,validateExpressionPlanV2,type ExpressionPlanV2} from './expression-plan-v2.ts';
import {splitVoiceText} from './text.ts';
import type {VoiceDelivery} from './planner.ts';
import {sourceLanguage,type VoiceProfileLanguageMode} from './profile-language-mode.ts';

/** A separate v10 contract: old v8/v9 snapshots are never reinterpreted.
 * The host authenticates the job, holds its snapshot gate, bounds candidate
 * discovery, and pins the frozen sample revision and its reference asset. */
export type V10Candidate=FeedbackReference & {revision:number;referenceTextDigest:string;status:'trial'|'ready';legacyReferenceText?:string};
export type V10LanguageMode=VoiceProfileLanguageMode;
type TargetOrigin='plan'|'default'|'mixed';
/** How the rendered voice of this span was chosen; diagnostics, never control. */
type SpeakerSource='plan'|'carry'|'narrator'|'selection';
export type V10Group={voiceId:string;characterId:string|null;target:ReferenceTrialTarget;targetOrigin:{emotion:TargetOrigin;delivery:TargetOrigin};rvcModelId?:string|null;languageMode?:V10LanguageMode;speakerKnown?:boolean;speakerSource?:SpeakerSource;explore:boolean;
  segments:Array<{index:number;textDigest:string;pauseAfterMs:number}>;candidates:V10Candidate[]};
export type V10ExecutionMode='reference-expression-v1'|'native-whisper-v1'|'native-neutral-v1'|'reference-trial-v1';
export type V10Selection={canonicalId:string;sampleId:string;actualMode?:V10ExecutionMode};
export type V10Snapshot={version:10;jobId:string;planDigest:string;modelDigest:string;groups:V10Group[];selections:Array<V10Selection|null>;lineage?:{sourceJobId:string;sourceSnapshotDigest:string;targetGroupIndex:number;segmentIndex:number;avoidCanonicalId:string}};
type Feedback={reserve(input:{ticket:string;voiceId:string;emotion:ReferenceTrialTarget['targetEmotion'];delivery:ReferenceTrialTarget['targetDelivery'];candidates:FeedbackReference[];explore:boolean;avoidCanonicalId?:string;previousSampleId?:string}):V10Selection;
  isExcluded(ref:FeedbackReference,emotion:ReferenceTrialTarget['targetEmotion'],delivery:ReferenceTrialTarget['targetDelivery']):boolean};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const fail=():never=>{throw new Error('voice-render-v10-invalid');};
const ticket=(job:string,index:number)=>`v10_${hash(JSON.stringify([job,index]))}`;
const keys=(v:unknown,expected:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===[...expected].sort().join(',');

function validateCandidate(v:V10Candidate,voiceId:string){
  if(!keys(v,['voiceId','sampleId','audioDigest','referenceTextDigest','revision','status',...(v?.source?['source']:[]),...(Object.hasOwn(v,'legacyReferenceText')?['legacyReferenceText']:[])])||v.voiceId!==voiceId||!id(v.sampleId)||!sha(v.audioDigest)||!sha(v.referenceTextDigest)
    ||!Number.isSafeInteger(v.revision)||v.revision<1||!['ready','trial'].includes(v.status))fail();
  if(v.legacyReferenceText!==undefined&&(typeof v.legacyReferenceText!=='string'||v.legacyReferenceText.length>2000||v.sampleId!==`legacy_${hash(v.voiceId)}`||v.revision!==1||v.status!=='ready'||!!v.source||hash(v.legacyReferenceText)!==v.referenceTextDigest))fail();
  if(v.source&&(!keys(v.source,['digest','startMs','endMs','channel'])||!sha(v.source.digest)||!Number.isSafeInteger(v.source.startMs)||!Number.isSafeInteger(v.source.endMs)
    ||v.source.startMs<0||v.source.endMs<=v.source.startMs||v.source.channel!==0))fail();
}
export function validateRenderV10Snapshot(value:unknown):V10Snapshot {
  if(!keys(value,['version','jobId','planDigest','modelDigest','groups','selections',...(value&&typeof value==='object'&&Object.hasOwn(value,'lineage')?['lineage']:[])]))return fail();
  const s=value as V10Snapshot;
  if(s.version!==10||!id(s.jobId)||!sha(s.planDigest)||!sha(s.modelDigest)||!Array.isArray(s.groups)||!s.groups.length||s.groups.length>1000
    ||!Array.isArray(s.selections)||s.selections.length!==s.groups.length)return fail();
  if(s.lineage&&(!keys(s.lineage,['sourceJobId','sourceSnapshotDigest','targetGroupIndex','segmentIndex','avoidCanonicalId'])||!id(s.lineage.sourceJobId)||s.lineage.sourceJobId===s.jobId||!sha(s.lineage.sourceSnapshotDigest)||!id(s.lineage.avoidCanonicalId)||!Number.isSafeInteger(s.lineage.targetGroupIndex)||s.lineage.targetGroupIndex<0||s.lineage.targetGroupIndex>=s.groups.length||!Number.isSafeInteger(s.lineage.segmentIndex)||!s.groups[s.lineage.targetGroupIndex]?.segments.some(segment=>segment.index===s.lineage!.segmentIndex)))return fail();
  let next=0,totalCandidates=0;
  for(const [i,g] of s.groups.entries()){
    if(!keys(g,['voiceId','characterId','target','targetOrigin',...(Object.hasOwn(g,'rvcModelId')?['rvcModelId']:[]),...(Object.hasOwn(g,'languageMode')?['languageMode']:[]),...(Object.hasOwn(g,'speakerKnown')?['speakerKnown']:[]),...(Object.hasOwn(g,'speakerSource')?['speakerSource']:[]),'explore','segments','candidates'])||!id(g.voiceId)||!(g.characterId===null||id(g.characterId))||typeof g.explore!=='boolean'
      ||!Array.isArray(g.segments)||!g.segments.length||!Array.isArray(g.candidates)||!g.candidates.length||g.candidates.length>500)return fail();
    if(!(g.rvcModelId===undefined||g.rvcModelId===null||typeof g.rvcModelId==='string'&&/^rvc_[a-f0-9]{64}$/u.test(g.rvcModelId)))return fail();
    if(g.languageMode!==undefined&&!['ja-to-zh','zh-to-zh'].includes(g.languageMode))return fail();
    if(g.speakerKnown!==undefined&&typeof g.speakerKnown!=='boolean')return fail();
    if(g.speakerSource!==undefined&&!['plan','carry','narrator','selection'].includes(g.speakerSource))return fail();
    if(!keys(g.targetOrigin,['emotion','delivery'])||!['plan','default','mixed'].includes(g.targetOrigin.emotion)||!['plan','default','mixed'].includes(g.targetOrigin.delivery))return fail();
    validateReferenceTrialTarget(g.target);const seen=new Set<string>();totalCandidates+=g.candidates.length;if(totalCandidates>5000)return fail();
    for(const c of g.candidates){validateCandidate(c,g.voiceId);if(seen.has(c.sampleId))return fail();seen.add(c.sampleId);}
    for(const seg of g.segments){if(!keys(seg,['index','textDigest','pauseAfterMs'])||seg.index!==next++||!sha(seg.textDigest)||!Number.isSafeInteger(seg.pauseAfterMs)||seg.pauseAfterMs<0||seg.pauseAfterMs>10000)return fail();}
    const chosen=s.selections[i];if(chosen!==null&&(!keys(chosen,['canonicalId','sampleId',...(Object.hasOwn(chosen,'actualMode')?['actualMode']:[])])||!id(chosen.canonicalId)||!seen.has(chosen.sampleId)
      ||!(chosen.actualMode===undefined||['reference-expression-v1','native-whisper-v1','native-neutral-v1','reference-trial-v1'].includes(chosen.actualMode))))return fail();
  }
  if(next>1000)return fail();return s;
}

function read(db:DatabaseSync,jobId:string):{snapshot:V10Snapshot;digest:string;createdAt:number}|null{
  if(!id(jobId))return fail();const row=db.prepare('SELECT snapshot_json AS json,snapshot_digest AS digest,created_at AS createdAt FROM voice_render_v10_snapshots WHERE job_id=?').get(jobId) as {json:string;digest:string;createdAt:number}|undefined;
  if(!row)return null;if(typeof row.json!=='string'||row.json.length>16*1024*1024||!sha(row.digest)||hash(row.json)!==row.digest||!Number.isSafeInteger(row.createdAt)||row.createdAt<0)return fail();
  let snapshot:V10Snapshot;try{snapshot=validateRenderV10Snapshot(JSON.parse(row.json));}catch{return fail();}
  if(snapshot.jobId!==jobId)return fail();return {snapshot,digest:row.digest,createdAt:row.createdAt};
}
function refs(group:V10Group):FeedbackReference[]{return group.candidates.map(({voiceId,sampleId,audioDigest,source})=>({voiceId,sampleId,audioDigest,...(source?{source}:{})}));}
function continuitySample(snapshot:V10Snapshot,index:number):string|undefined{
  if(snapshot.lineage||index<1)return undefined;const group=snapshot.groups[index]!,previous=snapshot.groups[index-1]!,selection=snapshot.selections[index-1];
  if(!group.languageMode||!group.speakerKnown||!previous.speakerKnown||!selection||group.voiceId!==previous.voiceId||group.characterId!==previous.characterId||group.languageMode!==previous.languageMode||JSON.stringify(group.target)!==JSON.stringify(previous.target))return undefined;
  return group.candidates.some(candidate=>candidate.sampleId===selection.sampleId)?selection.sampleId:undefined;
}
function modeFor(target:ReferenceTrialTarget,status:'ready'|'trial',emotion:string|null,delivery:string|null):V10ExecutionMode|null{
  if(status==='trial')return 'reference-trial-v1';
  if(emotion===target.targetEmotion&&delivery===target.targetDelivery)return 'reference-expression-v1';
  if(target.targetDelivery==='whisper')return 'native-whisper-v1';
  if(target.targetEmotion==='neutral'&&target.targetDelivery==='normal')return 'native-neutral-v1';
  return null;
}
export function renderV10CandidateMode(db:DatabaseSync,target:ReferenceTrialTarget,candidate:V10Candidate,allowNeutral=false):V10ExecutionMode{
  if(candidate.status==='trial')return 'reference-trial-v1';
  if(candidate.legacyReferenceText!==undefined)return modeFor(target,'ready',null,null)??(allowNeutral?'native-neutral-v1':(()=>{throw new Error('voice-render-v10-style-unavailable');})());
  const sample=db.prepare('SELECT emotion,delivery FROM voice_library_sample_revisions WHERE sample_id=? AND revision=?').get(candidate.sampleId,candidate.revision) as {emotion:string|null;delivery:string|null}|undefined;
  if(!sample)return fail();
  return modeFor(target,'ready',sample.emotion,sample.delivery)??(allowNeutral?'native-neutral-v1':(()=>{throw new Error('voice-render-v10-style-unavailable');})());
}
function actualMode(db:DatabaseSync,group:V10Group,sampleId:string):V10ExecutionMode{
  const candidate=group.candidates.find(c=>c.sampleId===sampleId);if(!candidate)return fail();return renderV10CandidateMode(db,group.target,candidate,!!group.rvcModelId);
}
/** Exact grouping and transport split are recomputable from the persisted plan
 * and cast. An unspecified dimension is resolved explicitly as a default. */
export function deriveRenderV10Groups(plan:ExpressionPlanV2,cast:{profileDefaults?:true;deliveryBindings?:readonly {voiceId:string;delivery:VoiceDelivery}[];fastFirst?:true;characterModels?:{characterId:string;modelId:string}[];baseVoiceId?:string;characters:readonly {id:string;name:string;aliases?:readonly string[]}[];bindings:readonly {characterId:string;voiceId:string}[];rvcBindings?:readonly {voiceId:string;modelId:string}[];referenceModes?:readonly {voiceId:string;mode:V10LanguageMode}[];continuousReading?:true},fallbackVoiceId:string){
  if(!id(fallbackVoiceId)||!cast||!Array.isArray(cast.characters)||!Array.isArray(cast.bindings)||!validateExpressionPlanV2(plan,plan?.text,cast.characters))return fail();
  if(cast.continuousReading!==undefined&&cast.continuousReading!==true)return fail();
  const chars=new Set(cast.characters.map(c=>c.id)),bindings=new Map<string,string>();
  for(const b of cast.bindings){if(!b||!id(b.voiceId)||(b.characterId!=='@narrator'&&!chars.has(b.characterId))||bindings.has(b.characterId))return fail();bindings.set(b.characterId,b.voiceId);}
  const rvc=new Map<string,string>();for(const b of cast.rvcBindings??[]){if(!b||!id(b.voiceId)||!/^rvc_[a-f0-9]{64}$/u.test(b.modelId)||rvc.has(b.voiceId))return fail();rvc.set(b.voiceId,b.modelId);}
  const modes=new Map<string,V10LanguageMode>();for(const b of cast.referenceModes??[]){if(!b||!id(b.voiceId)||!['ja-to-zh','zh-to-zh'].includes(b.mode)||modes.has(b.voiceId))return fail();modes.set(b.voiceId,b.mode);}
  type RenderIdentity=Pick<V10Group,'voiceId'|'characterId'|'target'|'targetOrigin'|'languageMode'|'speakerKnown'|'speakerSource'> & {rvcModelId:string|null};
  const utterances:Array<RenderIdentity & {text:string;pauseAfterMs:number}>=[];
  const quoted=(text:string)=>/[“「"]/u.test(text)&&/[”」"]/u.test(text);
  const weakness:Record<SpeakerSource,number>={plan:3,narrator:2,carry:1,selection:0};
  // The last speaker the plan actually named; a quoted span of unknown identity
  // continues it instead of falling back to whatever profile the user picked.
  let lastConfirmed:{voiceId:string;characterId:string|null}|undefined;
  for(const group of groupExpressionPlanV2(plan).groups){
    if(!cast.continuousReading&&!group.text.trim()){
      const previous=utterances.at(-1);if(previous)previous.pauseAfterMs=Math.max(previous.pauseAfterMs,group.pauseAfterMs);
      continue;
    }
    let emotion=group.emotion??'neutral',delivery=group.delivery??'normal';
    const origin:V10Group['targetOrigin']={emotion:group.emotion===null?'default':'plan',delivery:group.delivery===null?'default':'plan'};
    let voiceId:string,characterId=group.characterId,speakerSource:SpeakerSource|undefined;
    if(!cast.continuousReading||!group.uncertain){
      voiceId=bindings.get(group.characterId??'@narrator')??fallbackVoiceId;
      if(cast.continuousReading)speakerSource='plan';
    }else{
      // Unquoted uncertain text is narration; quoted uncertain text continues the
      // previous confirmed speaker. Only an unbound narrator uses the selection.
      const narrator=bindings.get('@narrator');
      if(quoted(group.text)&&lastConfirmed){voiceId=lastConfirmed.voiceId;characterId=lastConfirmed.characterId;speakerSource='carry';}
      else if(narrator!==undefined){voiceId=narrator;characterId=null;speakerSource='narrator';}
      else{voiceId=fallbackVoiceId;characterId=null;speakerSource='selection';}
    }
    if(cast.referenceModes!==undefined&&!modes.has(voiceId))return fail();
    // Old snapshots always used neutral/normal. Apply a saved default only
    // for new casts and only when the director left both dimensions open.
    if(cast.profileDefaults&&group.emotion===null&&group.delivery===null){
      const value=cast.deliveryBindings?.find(b=>b.voiceId===voiceId)?.delivery;
      if(value==='gentle'||value==='whisper')delivery=value;
      if(value==='excited'||value==='sad'||value==='angry')emotion=value==='excited'?'happy':value;
    }
    if(!group.uncertain&&cast.continuousReading)lastConfirmed={voiceId,characterId};
    const prior=utterances.at(-1);
    if(cast.continuousReading&&prior&&prior.pauseAfterMs===0&&prior.characterId===characterId&&prior.voiceId===voiceId
      &&prior.target.targetEmotion===emotion&&prior.target.targetDelivery===delivery){
      prior.text+=group.text;
      prior.pauseAfterMs=group.pauseAfterMs;
      if(prior.speakerKnown!==undefined&&group.uncertain)prior.speakerKnown=false;
      if(speakerSource&&prior.speakerSource&&weakness[speakerSource]<weakness[prior.speakerSource])prior.speakerSource=speakerSource;
      if(prior.targetOrigin.emotion!==origin.emotion)prior.targetOrigin.emotion='mixed';
      if(prior.targetOrigin.delivery!==origin.delivery)prior.targetOrigin.delivery='mixed';
    }else utterances.push({text:group.text,pauseAfterMs:group.pauseAfterMs,voiceId,characterId,rvcModelId:cast.characterModels?.find(m=>m.characterId===characterId)?.modelId??rvc.get(voiceId)??null,
      ...(modes.has(voiceId)?{languageMode:modes.get(voiceId)!,speakerKnown:!group.uncertain}:{}),
      ...(speakerSource?{speakerSource}:{}),
      target:{version:1,targetEmotion:emotion,targetDelivery:delivery},targetOrigin:origin});
  }
  const groups:Array<RenderIdentity & {segments:Array<{index:number;text:string;textDigest:string;pauseAfterMs:number}>}>=[];
  let index=0;
  for(const {text:utterance,pauseAfterMs,...identity} of utterances){
    const first=cast.fastFirst&&index===0?utterance.match(/^.*?[。！？!?]+[」”』"]*\s*/su)?.[0]:undefined;
    const pieces=(first?[...splitVoiceText(first),...splitVoiceText(utterance.slice(first.length))]:splitVoiceText(utterance)).filter(text=>text.trim());
    if(!pieces.length){const last=groups.at(-1)?.segments.at(-1);if(last)last.pauseAfterMs=Math.max(last.pauseAfterMs,pauseAfterMs);continue;}
    groups.push({...identity,segments:pieces.map((text,i)=>({index:index++,text,textDigest:hash(text),pauseAfterMs:i===pieces.length-1?pauseAfterMs:0}))});
  }
  const final=groups.at(-1)?.segments.at(-1);if(!final)return fail();final.pauseAfterMs=0;return groups;
}
/** Bound discovery independently of library size. Known label matches are
 * preferred, but are never claimed verified; unknown remains a trial fallback.
 * A full scan window without an eligible result reports a limit, not absence. */
export function trialExploreFor(jobId:string,groupIndex:number,voiceId:string,target:ReferenceTrialTarget){
  if(!id(jobId)||!id(voiceId)||!Number.isSafeInteger(groupIndex)||groupIndex<0)return fail();validateReferenceTrialTarget(target);
  return parseInt(hash(JSON.stringify(['trial-explore-v1',jobId,groupIndex,voiceId,target])).slice(0,8),16)%5===0;
}
export type V10QualityPolicy=(input:{voiceId:string;languageMode:V10LanguageMode;target:ReferenceTrialTarget;candidates:readonly V10Candidate[];allowNeutral?:boolean})=>Promise<readonly V10Candidate[]>;
export async function collectRenderV10Groups(db:DatabaseSync,jobId:string,derived:ReturnType<typeof deriveRenderV10Groups>,feedback:Feedback & {inspectReference(ref:FeedbackReference,emotion:ReferenceTrialTarget['targetEmotion'],delivery:ReferenceTrialTarget['targetDelivery']):{state:string;canonicalId:string|null}},legacy:ReadonlyMap<string,{audioDigest:string;referenceText:string}>=new Map(),alternateTarget?:number,alternateLimit=500,assertCurrent:()=>void=()=>{},avoidCanonicalId?:string,qualityPolicy?:V10QualityPolicy,onGroup?:(group:typeof derived[number])=>void):Promise<V10Group[]>{
  if(alternateTarget!==undefined&&(!Number.isSafeInteger(alternateLimit)||alternateLimit<1||alternateLimit>500))return fail();
  const perGroup=alternateTarget===undefined?Math.max(1,Math.min(50,Math.floor(5000/derived.length))):alternateLimit;
  const output:V10Group[]=[],dataVersion=Number(db.prepare('PRAGMA data_version').get()?.data_version),changes=Number(db.prepare('SELECT total_changes() AS n').get()?.n);
  const check=()=>{assertCurrent();if(Number(db.prepare('PRAGMA data_version').get()?.data_version)!==dataVersion||Number(db.prepare('SELECT total_changes() AS n').get()?.n)!==changes)throw new Error('voice-render-v10-candidate-stale');};
  for(const [index,group] of derived.entries()){
    onGroup?.(group);
    const explore=trialExploreFor(jobId,index,group.voiceId,group.target);
    const defaultSample=group.languageMode?db.prepare('SELECT sample_id FROM voice_library_defaults WHERE voice_id=?').get(group.voiceId)?.sample_id:null;
    const query=db.prepare(`SELECT s.id AS sampleId,s.voice_id AS voiceId,s.created_at AS createdAt,r.revision,r.audio_digest AS audioDigest,r.reference_text AS referenceText,r.status,r.emotion,r.delivery,r.language
      FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id AND r.revision=s.current_revision
      WHERE s.voice_id=? AND r.status IN ('ready','trial') AND length(trim(r.reference_text)) BETWEEN 1 AND 2000
      AND (? IS NULL OR s.created_at<? OR (s.created_at=? AND s.id<?)) ORDER BY s.created_at DESC,s.id DESC LIMIT 128`);
    const manualSource=db.prepare('SELECT source_digest AS digest,start_ms AS startMs,end_ms AS endMs FROM voice_library_sample_sources WHERE sample_id=?');
    const trialSource=db.prepare('SELECT source_json AS json FROM voice_library_trial_sources WHERE sample_id=?');
    type Row={sampleId:string;voiceId:string;createdAt:number;revision:number;audioDigest:string;referenceText:string;status:'trial'|'ready';emotion:string|null;delivery:string|null;language:string|null};
    const pool=()=>({values:[] as V10Candidate[],canonical:new Set<string>(),audio:new Set<string>(),source:new Set<string>()});
    let best=-1,unsupported=false,seenRows=0,scanned=0,languageMismatch=0,languageAllowed=0,afterTime:number|null=null,afterId:string|null=null,done=false,avoided:V10Candidate|undefined;
    let candidates=pool();const trialCandidates=pool(),allCandidates=pool();
    let policyRows:Array<{candidate:V10Candidate;canonical:string|null;rank:number}>=[];
    const add=(p:ReturnType<typeof pool>,candidate:V10Candidate,canonical:string|null)=>{const source=candidate.source?JSON.stringify(candidate.source):null;
      if((canonical&&p.canonical.has(canonical))||p.audio.has(candidate.audioDigest)||(source&&p.source.has(source)))return;
      if(p.values.length>=perGroup)return;p.values.push(candidate);if(canonical)p.canonical.add(canonical);p.audio.add(candidate.audioDigest);if(source)p.source.add(source);};
    while(!done){
      check();const rows=query.all(group.voiceId,afterTime,afterTime,afterTime,afterId) as unknown as Row[];
      if(!rows.length)break;seenRows+=rows.length;
      for(const row of rows){
      if(++scanned>100000)throw new Error('voice-render-v10-candidate-scan-limit');
      if(['<|','|>','\0'].some(mark=>row.referenceText.includes(mark)))continue;
      // Direct ASMR clips are for audition only, even for native whisper or RVC.
      if(!automaticReferenceAllowed(group.voiceId,row.language))continue;
      const language=sourceLanguage(row.language);if(row.language!=='zh-x-refined'&&group.languageMode&&language!=='unknown'&&language!==(group.languageMode==='ja-to-zh'?'ja':'zh')){languageMismatch++;continue;}languageAllowed++;
      if(!group.rvcModelId&&!modeFor(group.target,row.status,row.emotion,row.delivery)){unsupported=true;continue;}
      const manual=manualSource.get(row.sampleId) as {digest:string;startMs:number;endMs:number}|undefined;
      const trial=trialSource.get(row.sampleId) as {json:string}|undefined;
      if(manual&&trial)fail();let source=manual;
      if(trial){try{const item=JSON.parse(trial.json);source={digest:item.sourceDigest,startMs:item.startMs,endMs:item.endMs};}catch{return fail();}}
      const candidate:V10Candidate={voiceId:row.voiceId,sampleId:row.sampleId,revision:row.revision,audioDigest:row.audioDigest,referenceTextDigest:hash(row.referenceText),status:row.status,...(source?{source:{...source,channel:0}}:{})};
      validateCandidate(candidate,group.voiceId);
      const preference=feedback.inspectReference(candidate,group.target.targetEmotion,group.target.targetDelivery);if(preference.state==='excluded')continue;
      if(index===alternateTarget&&preference.canonicalId===avoidCanonicalId&&avoidCanonicalId!==undefined){avoided??=candidate;continue;}
      if(group.languageMode){
        const duration=source?source.endMs-source.startMs:null;
        const isNatural=group.target.targetEmotion==='neutral'&&group.target.targetDelivery==='normal';
        const matchesStyle=row.emotion===group.target.targetEmotion&&row.delivery===group.target.targetDelivery;
        const isDefault=row.sampleId===defaultSample&&(isNatural||matchesStyle);
        const naturalBase=(row.emotion??'neutral')==='neutral'&&(row.delivery??'normal')==='normal';
        const styleRank=group.rvcModelId?(matchesStyle?2:naturalBase?1:0):0;
        const rank=styleRank*10000+(row.language==='zh-x-refined'?3000:0)+(language==='unknown'?0:1000)+Number(isDefault)*100+(Number(row.emotion===group.target.targetEmotion)+Number(row.delivery===group.target.targetDelivery))*10+Number(row.status==='ready')*2+Number(duration!==null&&duration>=3000&&duration<=10000);
        policyRows.push({candidate,canonical:preference.canonicalId,rank});
        continue;
      }
      if(index===alternateTarget)add(allCandidates,candidate,preference.canonicalId);
      if(row.status==='trial')add(trialCandidates,candidate,preference.canonicalId);
      const rank=(Number(row.emotion===group.target.targetEmotion)+Number(row.delivery===group.target.targetDelivery))*2+Number(row.status==='ready');
      if(rank>best){best=rank;candidates=pool();}if(rank===best)add(candidates,candidate,preference.canonicalId);
      if(index===alternateTarget&&allCandidates.values.length>=perGroup||index!==alternateTarget&&explore&&trialCandidates.values.length>=perGroup||index!==alternateTarget&&!explore&&candidates.values.length>=perGroup&&best===5){done=true;break;}
      }
      const last=rows.at(-1)!;afterTime=last.createdAt;afterId=last.sampleId;
      if(rows.length<128)break;if(!done){await new Promise<void>(resolve=>setImmediate(resolve));check();}
    }
    const hasLegacy=!group.voiceId.startsWith('voice_asmr_')&&legacy.has(group.voiceId);
    if(!group.languageMode&&!candidates.values.length&&!seenRows&&hasLegacy){
      const item=legacy.get(group.voiceId)!,candidate:V10Candidate={voiceId:group.voiceId,sampleId:`legacy_${hash(group.voiceId)}`,revision:1,audioDigest:item.audioDigest,referenceTextDigest:hash(item.referenceText),status:'ready',legacyReferenceText:item.referenceText};
      validateCandidate(candidate,group.voiceId);
      const preference=feedback.inspectReference(candidate,group.target.targetEmotion,group.target.targetDelivery);
      if(preference.state!=='excluded'){
        if(group.rvcModelId||modeFor(group.target,'ready',null,null))add(candidates,candidate,preference.canonicalId);else unsupported=true;
      }
    }
    // Preserve the existing asynchronous no-alternate outcome when only the
    // old identity exists: reservation will reject it, never play it again.
    if(group.languageMode){
      if(!policyRows.length&&!seenRows&&hasLegacy){
        const item=legacy.get(group.voiceId)!,candidate:V10Candidate={voiceId:group.voiceId,sampleId:`legacy_${hash(group.voiceId)}`,revision:1,audioDigest:item.audioDigest,referenceTextDigest:hash(item.referenceText),status:'ready',legacyReferenceText:item.referenceText};
        validateCandidate(candidate,group.voiceId);const preference=feedback.inspectReference(candidate,group.target.targetEmotion,group.target.targetDelivery);
        if(preference.state!=='excluded'&&(group.rvcModelId||modeFor(group.target,'ready',null,null)))policyRows.push({candidate,canonical:preference.canonicalId,rank:0});
      }
      if(!policyRows.length&&avoided)policyRows.push({candidate:avoided,canonical:avoidCanonicalId??null,rank:0});
      policyRows.sort((a,b)=>b.rank-a.rank||a.candidate.sampleId.localeCompare(b.candidate.sampleId,'en'));
      const canonical=new Set<string>(),audio=new Set<string>(),sources=new Set<string>();
      policyRows=policyRows.filter(item=>{
        const source=item.candidate.source&&JSON.stringify(item.candidate.source);
        if(audio.has(item.candidate.audioDigest)||(source&&sources.has(source))||(item.canonical&&canonical.has(item.canonical)))return false;
        audio.add(item.candidate.audioDigest);if(source)sources.add(source);if(item.canonical)canonical.add(item.canonical);
        return true;
      });
      let selected:V10Candidate[]=[],qualityRejected=false;
      for(let offset=0;offset<policyRows.length;){const first=policyRows[offset]!;
        const size=first.candidate.sampleId===defaultSample?1:perGroup;
        const batch=policyRows.slice(offset,offset+size).filter(item=>!group.rvcModelId||Math.floor(item.rank/10000)===Math.floor(first.rank/10000)).map(item=>item.candidate);offset+=batch.length;
        if(!qualityPolicy){selected=batch;break;}
        const offered=new Map(batch.map(item=>[item.sampleId,JSON.stringify(item)]));const result=await qualityPolicy({voiceId:group.voiceId,languageMode:group.languageMode,target:group.target,candidates:batch,allowNeutral:!!group.rvcModelId});check();
        if(!Array.isArray(result)||result.length>batch.length||new Set(result.map(item=>item?.sampleId)).size!==result.length||result.some(item=>offered.get(item?.sampleId)!==JSON.stringify(item)))return fail();selected=[...result];if(selected.length)break;qualityRejected=true;
      }
      const selectedIds=new Set(selected.map(item=>item.sampleId)),eligible=policyRows.filter(item=>selectedIds.has(item.candidate.sampleId));
      const bestRank=eligible[0]?.rank;for(const item of eligible)if(item.rank===bestRank)add(candidates,item.candidate,item.canonical);
      if(!candidates.values.length)throw new Error(qualityRejected?'voice-chinese-quality-no-reference':!languageAllowed&&languageMismatch?'voice-render-v10-language-unavailable':unsupported?'voice-render-v10-style-unavailable':'voice-render-v10-no-reference');
      const refined=candidates.values.every(c=>db.prepare('SELECT language FROM voice_library_sample_revisions WHERE sample_id=? AND revision=?').get(c.sampleId,c.revision)?.language==='zh-x-refined');
      check();output.push({voiceId:group.voiceId,characterId:group.characterId,target:group.target,targetOrigin:group.targetOrigin,rvcModelId:group.rvcModelId,languageMode:refined?'zh-to-zh':group.languageMode,speakerKnown:group.speakerKnown,speakerSource:group.speakerSource,explore,
        segments:group.segments.map(({text:_,...s})=>s),candidates:candidates.values});continue;
    }
    if(!candidates.values.length&&avoided)add(candidates,avoided,avoidCanonicalId??null);
    check();if(!candidates.values.length)throw new Error(unsupported?'voice-render-v10-style-unavailable':!seenRows&&db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(group.voiceId)?'voice-render-v10-legacy-reference-unavailable':'voice-render-v10-no-reference');
    const eligible=index===alternateTarget&&allCandidates.values.length?allCandidates.values:explore&&trialCandidates.values.length?trialCandidates.values:candidates.values;
    output.push({voiceId:group.voiceId,characterId:group.characterId,target:group.target,targetOrigin:group.targetOrigin,rvcModelId:group.rvcModelId,speakerSource:group.speakerSource,explore,
      segments:group.segments.map(({text:_,...s})=>s),candidates:eligible});
  }
  const current=db.prepare('SELECT current_revision AS revision FROM voice_library_samples WHERE id=? AND voice_id=?');
  for(const group of output)for(const candidate of group.candidates){if(candidate.legacyReferenceText===undefined&&Number(current.get(candidate.sampleId,candidate.voiceId)?.revision)!==candidate.revision)throw new Error('voice-render-v10-candidate-stale');}
  check();
  return output;
}
/** Cross-check frozen identity against immutable library revisions and source
 * provenance. A caller cannot erase known source aliases to bypass exclusion. */
function verifyReferences(db:DatabaseSync,snapshot:V10Snapshot,seen=new Set<string>()){
  if(seen.has(snapshot.jobId)||seen.size>=64)return fail();seen.add(snapshot.jobId);
  const job=db.prepare('SELECT render_version AS version,plan_digest AS planDigest,plan_json AS planJson,cast_json AS castJson,voice_id AS voiceId FROM voice_jobs WHERE id=?').get(snapshot.jobId) as {version:number;planDigest:string|null;planJson:string|null;castJson:string;voiceId:string}|undefined;
  if(!job||job.version!==10||job.planDigest!==snapshot.planDigest||typeof job.planJson!=='string'||hash(job.planJson)!==snapshot.planDigest)return fail();
  let derived:ReturnType<typeof deriveRenderV10Groups>;try{derived=deriveRenderV10Groups(JSON.parse(job.planJson),JSON.parse(job.castJson),job.voiceId);}catch{return fail();}
  if(derived.length!==snapshot.groups.length)return fail();
  let prior:V10Snapshot|undefined;
  if(snapshot.lineage){const previous=read(db,snapshot.lineage.sourceJobId);if(!previous||previous.digest!==snapshot.lineage.sourceSnapshotDigest)return fail();
    const scopes=db.prepare('SELECT session_id,partition FROM voice_jobs WHERE id=?').get(snapshot.lineage.sourceJobId),current=db.prepare('SELECT session_id,partition FROM voice_jobs WHERE id=?').get(snapshot.jobId);
    if(!scopes||!current||scopes.session_id!==current.session_id||scopes.partition!==current.partition)return fail();
    verifyReferences(db,previous.snapshot,seen);prior=previous.snapshot;
    if(prior.planDigest!==snapshot.planDigest||prior.modelDigest!==snapshot.modelDigest||prior.groups.length!==snapshot.groups.length||prior.selections[snapshot.lineage.targetGroupIndex]?.canonicalId!==snapshot.lineage.avoidCanonicalId)return fail();}
  for(const [index,group] of snapshot.groups.entries()){
    const expected=derived[index]!;
    const promoted=group.languageMode==='zh-to-zh'&&expected.languageMode==='ja-to-zh'&&group.candidates.every(c=>db.prepare('SELECT language FROM voice_library_sample_revisions WHERE sample_id=? AND revision=?').get(c.sampleId,c.revision)?.language==='zh-x-refined');
    if(group.voiceId!==expected.voiceId||group.characterId!==expected.characterId||(!promoted&&group.languageMode!==expected.languageMode)||group.speakerKnown!==expected.speakerKnown||(group.speakerSource??null)!==(expected.speakerSource??null)||(group.rvcModelId??null)!==expected.rvcModelId||JSON.stringify(group.target)!==JSON.stringify(expected.target)||JSON.stringify(group.targetOrigin)!==JSON.stringify(expected.targetOrigin)
      ||JSON.stringify(group.segments)!==JSON.stringify(expected.segments.map(({text:_,...s})=>s)))return fail();
    for(const candidate of group.candidates){
      if(candidate.legacyReferenceText!==undefined){
        if(candidate.voiceId.startsWith('voice_asmr_')||!db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(candidate.voiceId)
          &&!db.prepare('SELECT 1 FROM voice_preferences WHERE scope=?').get('deleted-feedback:'+candidate.voiceId))fail();
        continue;
      }
      const sample=db.prepare(`SELECT s.voice_id AS voiceId,r.audio_digest AS audioDigest,r.reference_text AS referenceText,r.status,r.language
        FROM voice_library_samples s JOIN voice_library_sample_revisions r ON r.sample_id=s.id WHERE s.id=? AND r.revision=?`).get(candidate.sampleId,candidate.revision) as {voiceId:string;audioDigest:string;referenceText:string;status:string;language:string|null}|undefined;
      if(!sample)return fail();
      // A historical Chinese sample may have been relabelled by the old editor.
      // Identity is fixed by revision one, not by today's metadata or default.
      if(sample.voiceId.startsWith('voice_asmr_')&&!candidate.source&&db.prepare(
        'SELECT language FROM voice_library_sample_revisions WHERE sample_id=? AND revision=1'
      ).get(candidate.sampleId)?.language==='ja')return fail();
      if(sample.voiceId!==candidate.voiceId||sample.audioDigest!==candidate.audioDigest||sample.status!==candidate.status||!sample.referenceText.trim()||hash(sample.referenceText)!==candidate.referenceTextDigest)fail();
      if(group.languageMode){const language=sourceLanguage(sample.language);if(language!=='unknown'&&language!==(group.languageMode==='ja-to-zh'?'ja':'zh'))fail();}
      const manual=db.prepare('SELECT source_digest AS digest,start_ms AS startMs,end_ms AS endMs FROM voice_library_sample_sources WHERE sample_id=?').get(candidate.sampleId) as {digest:string;startMs:number;endMs:number}|undefined;
      const trial=db.prepare('SELECT source_json AS json FROM voice_library_trial_sources WHERE sample_id=?').get(candidate.sampleId) as {json:string}|undefined;
      if(manual&&trial)fail();let provenance=manual;
      if(trial){try{const source=JSON.parse(trial.json);provenance={digest:source.sourceDigest,startMs:source.startMs,endMs:source.endMs};}catch{return fail();}}
      if(provenance ? !candidate.source||candidate.source.digest!==provenance.digest||candidate.source.startMs!==provenance.startMs||candidate.source.endMs!==provenance.endMs||candidate.source.channel!==0 : !!candidate.source)fail();
    }
    const chosen=snapshot.selections[index];if(chosen){
      if(snapshot.lineage&&index!==snapshot.lineage.targetGroupIndex){if(!prior||JSON.stringify(prior.groups[index])!==JSON.stringify(group)||JSON.stringify(prior.selections[index])!==JSON.stringify(chosen))return fail();continue;}
      const previousSampleId=continuitySample(snapshot,index),expected={ticket:ticket(snapshot.jobId,index),voiceId:group.voiceId,emotion:group.target.targetEmotion,delivery:group.target.targetDelivery,candidates:refs(group),explore:group.explore,...(previousSampleId?{previousSampleId}:{}),
        ...(snapshot.lineage?{avoidCanonicalId:snapshot.lineage.avoidCanonicalId}:{})};
      const row=db.prepare('SELECT request_hash AS requestHash,voice_id AS voiceId,expression,canonical_id AS canonicalId,sample_id AS sampleId FROM voice_feedback_rotations WHERE ticket=?').get(expected.ticket) as {requestHash:string;voiceId:string;expression:string;canonicalId:string;sampleId:string}|undefined;
      if(!row||row.requestHash!==hash(JSON.stringify(expected))||row.voiceId!==group.voiceId||row.expression!==`${expected.emotion}/${expected.delivery}`||row.canonicalId!==chosen.canonicalId||row.sampleId!==chosen.sampleId)fail();
      if(chosen.actualMode!==undefined&&chosen.actualMode!==actualMode(db,group,chosen.sampleId))fail();
      if(snapshot.lineage&&chosen.canonicalId===snapshot.lineage.avoidCanonicalId)fail();
    }
  }
}
// Reference-free renders still require a verifiable snapshot and timeline.
// Reconstruct every group from the immutable job. There are no sample tickets,
// credentials, endpoint strings or invented feedback targets in this format.
function externalSnapshot(db:DatabaseSync,jobId:string,engine:unknown){
  if(!id(jobId)||(engine!=='cosyvoice_local'&&engine!=='edge_tts'&&engine!=='custom_openai'))return fail();
  const job=db.prepare('SELECT voice_id,cast_json,cast_digest,plan_json,plan_digest FROM voice_jobs WHERE id=? AND render_version=10').get(jobId);
  if(!job||typeof job.cast_json!=='string'||typeof job.plan_json!=='string'||hash(job.plan_json)!==job.plan_digest)return fail();
  const cast=JSON.parse(job.cast_json),modelDigest=cast?.ttsDigest;
  if(!sha(modelDigest)||hash(JSON.stringify({baseCastDigest:hash(job.cast_json),renderVersion:10,modelDigest,engine,engineVersion:'1',attemptId:jobId}))!==job.cast_digest)return fail();
  const groups=deriveRenderV10Groups(JSON.parse(job.plan_json),cast,String(job.voice_id)).map(({segments,...group})=>({
    ...group,segments:segments.map(({index,textDigest,pauseAfterMs})=>({index,textDigest,pauseAfterMs}))
  }));
  return JSON.stringify({version:10,kind:'external-tts',engine,jobId,modelDigest,planDigest:job.plan_digest,groups});
}
export function prepareExternalRenderV10(db:DatabaseSync,jobId:string,engine:'cosyvoice_local'|'edge_tts'|'custom_openai'){
  const json=externalSnapshot(db,jobId,engine),digest=hash(json);
  db.prepare('INSERT OR IGNORE INTO voice_render_v10_snapshots VALUES(?,?,?,?)').run(jobId,json,digest,Date.now());
  if(!db.prepare('SELECT 1 FROM voice_render_v10_snapshots WHERE job_id=? AND snapshot_json=? AND snapshot_digest=?').get(jobId,json,digest))return fail();
  return digest;
}
/** A portable take pins only the rendered segments. It has no executable plan,
 * local model identity, feedback attribution or reference candidates. Never
 * accept this shape in read()/loadVerifiedRenderV10, including on a retake. */
export function archivedPlaybackSnapshot(db:DatabaseSync,jobId:string){
  const job=db.prepare(`SELECT cast_json,cast_digest FROM voice_jobs WHERE id=? AND render_version=10
    AND status IN ('ready','obsolete') AND plan_json IS NULL AND plan_digest IS NULL`).get(jobId);
  if(!job||typeof job.cast_json!=='string'||JSON.parse(job.cast_json).playbackOnly!==true||
    hash(JSON.stringify([jobId,job.cast_json]))!==job.cast_digest)return fail();
  const segments=db.prepare('SELECT segment_index AS idx,audio_digest AS audio FROM voice_segments WHERE job_id=? ORDER BY segment_index').all(jobId);
  if(!segments.length||segments.some((s,i)=>s.idx!==i||!sha(s.audio)))return fail();
  return JSON.stringify({version:10,kind:'archived-playback',jobId,groups:[{segments}]});
}
export function verifyRenderV10Snapshots(db:DatabaseSync){
  if(db.prepare("SELECT 1 FROM voice_jobs j LEFT JOIN voice_render_v10_snapshots s ON s.job_id=j.id WHERE j.render_version=10 AND j.status='ready' AND s.job_id IS NULL LIMIT 1").get())return fail();
  for(const row of db.prepare('SELECT job_id,snapshot_json,snapshot_digest FROM voice_render_v10_snapshots').iterate()){
    if(typeof row.snapshot_json!=='string'||hash(row.snapshot_json)!==row.snapshot_digest)return fail();
    let snapshot;
    try{snapshot=JSON.parse(row.snapshot_json);}catch{return fail();}
    if(snapshot?.kind==='archived-playback'){
      if(!id(row.job_id)||archivedPlaybackSnapshot(db,row.job_id)!==row.snapshot_json)return fail();
      continue;
    }
    if(snapshot?.kind==='external-tts'){
      if(!id(row.job_id)||externalSnapshot(db,row.job_id,snapshot.engine)!==row.snapshot_json)return fail();
      continue;
    }
    if(!id(row.job_id)||!db.prepare('SELECT 1 FROM voice_jobs WHERE id=? AND render_version=10').get(row.job_id))return fail();
    const record=read(db,row.job_id);if(!record)return fail();verifyReferences(db,record.snapshot);
    const job=db.prepare('SELECT status FROM voice_jobs WHERE id=?').get(row.job_id);if(job?.status==='ready'&&record.snapshot.selections.some(value=>value===null))return fail();
  }
}
/** Used for feedback attribution and execution; validates one job without a
 * full-table scan and never accepts a client-supplied reference identity. */
export function loadVerifiedRenderV10(db:DatabaseSync,jobId:string){
  const record=read(db,jobId);if(!record)throw new Error('voice-render-v10-missing');
  verifyReferences(db,record.snapshot);return {snapshot:record.snapshot,digest:record.digest};
}
export function assertRenderV10SegmentEligible(db:DatabaseSync,jobId:string,index:number,feedback:Feedback){
  const {snapshot}=loadVerifiedRenderV10(db,jobId),groupIndex=snapshot.groups.findIndex(group=>group.segments.some(segment=>segment.index===index));
  const group=snapshot.groups[groupIndex],selected=snapshot.selections[groupIndex],candidate=group?.candidates.find(item=>item.sampleId===selected?.sampleId);
  if(!group||!candidate)throw new Error('voice-render-v10-invalid');
  if(feedback.isExcluded(candidate,group.target.targetEmotion,group.target.targetDelivery))throw new Error('voice-render-v10-reference-excluded');
}

/** Freeze bounded candidates before reserving any ticket. Replaying an
 * existing job accepts only byte-identical immutable inputs. */
export function prepareRenderV10(db:DatabaseSync,input:{jobId:string;planDigest:string;modelDigest:string;groups:V10Group[]}):V10Snapshot{
  const fresh=validateRenderV10Snapshot({version:10,...input,selections:input.groups.map(()=>null)});verifyReferences(db,fresh);const existing=read(db,input.jobId);
  if(existing){const same={...existing.snapshot,selections:existing.snapshot.selections.map(()=>null)};if(JSON.stringify(same)!==JSON.stringify(fresh))throw new Error('voice-render-v10-conflict');return existing.snapshot;}
  const json=JSON.stringify(fresh);if(json.length>16*1024*1024)fail();
  if(!db.prepare('SELECT 1 FROM voice_jobs WHERE id=? AND render_version=10').get(input.jobId))fail();
  db.prepare('INSERT INTO voice_render_v10_snapshots VALUES(?,?,?,?)').run(input.jobId,json,hash(json),Date.now());return fresh;
}
/** Caller inserts the new job and this immutable lineage in one transaction. */
export function prepareAlternateRenderV10(db:DatabaseSync,input:{sourceJobId:string;newJobId:string;targetGroupIndex:number;segmentIndex:number;targetGroup:V10Group}){
  const prior=loadVerifiedRenderV10(db,input.sourceJobId),selected=prior.snapshot.selections[input.targetGroupIndex];
  if(!selected||!Number.isSafeInteger(input.targetGroupIndex)||input.targetGroupIndex<0||input.targetGroupIndex>=prior.snapshot.groups.length)return fail();
  const groups=prior.snapshot.groups.map((group,index)=>index===input.targetGroupIndex?input.targetGroup:group),selections=prior.snapshot.selections.map((value,index)=>index===input.targetGroupIndex?null:value);
  const snapshot=validateRenderV10Snapshot({version:10,jobId:input.newJobId,planDigest:prior.snapshot.planDigest,modelDigest:prior.snapshot.modelDigest,groups,selections,
    lineage:{sourceJobId:input.sourceJobId,sourceSnapshotDigest:prior.digest,targetGroupIndex:input.targetGroupIndex,segmentIndex:input.segmentIndex,avoidCanonicalId:selected.canonicalId}});
  verifyReferences(db,snapshot);const json=JSON.stringify(snapshot);if(json.length>16*1024*1024)fail();
  db.prepare('INSERT INTO voice_render_v10_snapshots VALUES(?,?,?,?)').run(input.newJobId,json,hash(json),Date.now());return snapshot;
}

/** Every successful reservation is checkpointed independently. If interrupted
 * between the feedback transaction and checkpoint, the deterministic ticket
 * is replayed against the identical frozen candidates. */
export function reserveRenderV10(db:DatabaseSync,jobId:string,feedback:Feedback):V10Snapshot{
  let record=read(db,jobId);if(!record)throw new Error('voice-render-v10-missing');
  verifyReferences(db,record.snapshot);
  for(let i=0;i<record.snapshot.groups.length;i++){
    if(record.snapshot.selections[i]!==null)continue;
    const g=record.snapshot.groups[i]!,previousSampleId=continuitySample(record.snapshot,i),selection=feedback.reserve({ticket:ticket(jobId,i),voiceId:g.voiceId,emotion:g.target.targetEmotion,delivery:g.target.targetDelivery,
      candidates:refs(g),explore:g.explore,...(previousSampleId?{previousSampleId}:{}),...(record.snapshot.lineage?{avoidCanonicalId:record.snapshot.lineage.avoidCanonicalId}:{})});
    const selected={...selection,actualMode:actualMode(db,g,selection.sampleId)};
    const next:V10Snapshot={...record.snapshot,selections:record.snapshot.selections.map((v,index)=>index===i?selected:v)};validateRenderV10Snapshot(next);
    verifyReferences(db,next);
    const json=JSON.stringify(next),digest=hash(json),updated=db.prepare('UPDATE voice_render_v10_snapshots SET snapshot_json=?,snapshot_digest=? WHERE job_id=? AND snapshot_digest=?').run(json,digest,jobId,record.digest);
    if(Number(updated.changes)!==1)throw new Error('voice-render-v10-conflict');record={snapshot:next,digest,createdAt:record.createdAt};
  }
  return record.snapshot;
}

/** One already-frozen text segment; host resolves the immutable sample and
 * verifies its asset digest, then this checks exclusion again immediately
 * before dispatch. An excluded sample requires a new job/snapshot. */
export async function executeRenderV10Segment(input:{db:DatabaseSync;jobId:string;index:number;text:string;modelDigest:string;feedback:Feedback;
  resolve(candidate:V10Candidate):Promise<{referencePath:string;referenceText:string}>;
  synthesize(request:ReferenceTrialRequest,assertDispatch:()=>void):Promise<ReferenceTrialResult>;
  synthesizeNative?(request:{text:string;referencePath:string;referenceText:string;delivery:VoiceDelivery;referenceExpression:boolean;expectedModelDigest:string},assertDispatch:()=>void):Promise<Buffer>;assertCurrent():void}){
  const {jobId,index,text,modelDigest}=input,record=read(input.db,jobId);if(!record||!sha(modelDigest)||record.snapshot.modelDigest!==modelDigest)throw new Error('voice-render-v10-unavailable');
  verifyReferences(input.db,record.snapshot);
  const g=record.snapshot.groups.find(group=>group.segments.some(segment=>segment.index===index));
  const segment=g?.segments.find(item=>item.index===index),groupIndex=g?record.snapshot.groups.indexOf(g):-1,selected=record.snapshot.selections[groupIndex];
  if(!g||!segment||!selected||typeof text!=='string'||hash(text)!==segment.textDigest)return fail();
  const candidate=g.candidates.find(c=>c.sampleId===selected.sampleId);if(!candidate)return fail();
  const reference:FeedbackReference={voiceId:candidate.voiceId,sampleId:candidate.sampleId,audioDigest:candidate.audioDigest,...(candidate.source?{source:candidate.source}:{})};
  if(input.feedback.isExcluded(reference,g.target.targetEmotion,g.target.targetDelivery))throw new Error('voice-render-v10-reference-excluded');
  input.assertCurrent();const resolved=await input.resolve(candidate);
  if(!resolved||typeof resolved.referencePath!=='string'||typeof resolved.referenceText!=='string'||(!resolved.referenceText.trim()&&candidate.legacyReferenceText===undefined)||hash(resolved.referenceText)!==candidate.referenceTextDigest)fail();
  const current=read(input.db,jobId);if(!current||current.digest!==record.digest)throw new Error('voice-render-v10-stale');
  const assertDispatch=()=>{const latest=read(input.db,jobId);if(!latest||latest.digest!==record.digest)throw new Error('voice-render-v10-stale');
    input.assertCurrent();if(input.feedback.isExcluded(reference,g.target.targetEmotion,g.target.targetDelivery))throw new Error('voice-render-v10-reference-excluded');};
  assertDispatch();const mode=selected.actualMode??'reference-trial-v1';
  if(mode==='reference-trial-v1')return input.synthesize({text,referencePath:resolved.referencePath,referenceText:resolved.referenceText,expectedModelDigest:modelDigest,target:g.target},assertDispatch);
  if(!input.synthesizeNative)throw new Error('voice-render-v10-unavailable');
  const delivery:VoiceDelivery=mode==='native-neutral-v1'?'neutral':mode==='native-whisper-v1'?'whisper':g.target.targetDelivery==='whisper'?'whisper':g.target.targetDelivery==='gentle'?'gentle':g.target.targetEmotion==='happy'?'excited':g.target.targetEmotion==='sad'?'sad':g.target.targetEmotion==='angry'?'angry':'neutral';
  const wav=await input.synthesizeNative({text,referencePath:resolved.referencePath,referenceText:resolved.referenceText,delivery,referenceExpression:mode==='reference-expression-v1',expectedModelDigest:modelDigest},assertDispatch);
  return {wav,referenceMode:mode,expressionResult:'unverified' as const,target:g.target,modelDigest};
}

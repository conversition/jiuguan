import {createHash} from 'node:crypto';
import {applyWorldbookAuthoring,nextWorldbookAuthoringUid} from '../../../packages/core/public/worldbook-authoring.ts';
import {parseWorldBook,entryToLorebookRow} from '../../../packages/core/public/worldbook-reading.ts';
import {validateCharacterLearningCandidateForJob} from './candidate-validator.ts';
import {buildCharacterTargetCandidate} from './target-candidate.ts';
import type {CharacterLearningStore} from './store.ts';
import type {ChatSession} from '../../../packages/session/public/session.ts';

const hash=(s:string)=>`sha256:${createHash('sha256').update(s).digest('hex')}`;
type Asset={raw:string;revision:string};
export interface AdoptionHost {
  store:CharacterLearningStore; session:ChatSession; sessionId:string; instanceId:string;
  resolve(id:string):string|null; read(file:string,sessionId:string):Asset|null;
  sourceCurrent(job:NonNullable<ReturnType<CharacterLearningStore['get']>>,sources:any[]):boolean;
}
export interface AdoptionRequest {jobId:string;candidateId:string;copyAssetId:string}
export interface AdoptionProof {planDigest:string;configDigest:string;historyEpoch:number;rowCount:number;originalRevision:string;copyRevision:string;candidateDigest:string;sourceBinding:string}

/** Build exclusively from owner-held data; no file, store or session mutations. Caller
 * holds the session-idle, asset-mutation and deletion fences throughout. */
export function prepareReviewedAdoption(host:AdoptionHost,permit:object,req:AdoptionRequest) {
  const {store,session,sessionId}=host;
  if(!/^clc_[a-f0-9]{32}$/u.test(req.candidateId))throw Error('character-adoption-invalid');
  const artifactId=`clar_${req.candidateId.slice(4)}`;
  const job=store.get(req.jobId,sessionId), request=store.readRequest(sessionId,req.jobId);
  const raw=store.readJobResponse(sessionId,req.jobId,artifactId);
  const snapshot=store.readSnapshot(sessionId,req.jobId) as {sessionId?:string;revision?:string;instruction?:string;sources?:any[];evidence?:{ref:string;text:string}[]}|null;
  if(!job||!request||!raw||store.readValidation(sessionId,req.jobId,artifactId)?.status!=='valid'
    ||!['needs-review','ready-to-publish'].includes(job.status)||session.getContentMode()!==job.partition
    ||!snapshot||snapshot.sessionId!==sessionId||snapshot.instruction!==request.instruction||!Array.isArray(snapshot.sources)||!Array.isArray(snapshot.evidence)
    ||hash(JSON.stringify(snapshot.sources))!==snapshot.revision
    ||JSON.stringify(snapshot.sources.filter(s=>s.kind!=='asset-watermark').map(({ref,text})=>({ref,text})))!==JSON.stringify(snapshot.evidence)
    ||!host.sourceCurrent(job,snapshot.sources))throw Error('character-adoption-source-stale');
  const validation=validateCharacterLearningCandidateForJob({text:raw,kind:job.kind,instruction:snapshot.instruction,sources:snapshot.sources,
    allowedRefs:snapshot.evidence.map(e=>e.ref),allowedCharacterIds:snapshot.sources.flatMap(s=>s.kind==='character'&&s.characterId?[s.characterId]:[])});
  if(validation.status!=='valid')throw Error('character-adoption-candidate-invalid');
  const originalFile=host.resolve(request.targetAssetId),copyFile=host.resolve(req.copyAssetId);
  if(!originalFile||!copyFile||originalFile===copyFile)throw Error('character-adoption-book-invalid');
  const original=host.read(originalFile,sessionId),copy=host.read(copyFile,sessionId);
  if(!original||!copy)throw Error('character-adoption-book-invalid');
  const candidateDigest=hash(raw),uid=nextWorldbookAuthoringUid(original.raw),lore=validation.candidate.lore;
  const derived=applyWorldbookAuthoring(original.raw,{uid,title:lore.title,keywords:lore.keywords,content:lore.content,
    originPublishId:`clp_preview_${candidateDigest.slice(7,31)}`},'create');
  if(JSON.stringify(JSON.parse(derived.raw))!==JSON.stringify(JSON.parse(copy.raw)))throw Error('character-adoption-copy-mismatch');
  const entries=parseWorldBook(copy.raw).entries.filter(e=>String(e.uid)===String(uid));
  if(entries.length!==1)throw Error('character-adoption-copy-mismatch');
  const publishId=`clp_adopt_${createHash('sha256').update(JSON.stringify([sessionId,req.jobId,req.candidateId])).digest('hex').slice(0,48)}`;
  const prior=session.readReviewedCharacterWorldbookAdoptionPlan(permit,candidateDigest);
  if(prior && (prior.receipt.publishId!==publishId || prior.receipt.assetId!==req.copyAssetId || prior.receipt.assetRevision!==copy.revision))throw Error('character-adoption-stale');
  const binding={historyEpoch:session.getHistoryEpoch(),sourceRevision:hash(JSON.stringify({worldbook:session.getWorldbookSourceManifest(true),registry:session.getCharacterRegistry()}))};
  const candidate=buildCharacterTargetCandidate({candidate:validation.candidate,expected:binding,current:binding,registry:session.getCharacterRegistry().filter(c=>c.characterId!==prior?.receipt.characterId)});
  if(candidate.status!=='ready')throw Error('character-adoption-identity-conflict');
  const plan=prior ? {...prior,rowCount:0} : session.planReviewedCharacterWorldbookAdoption(permit,{originalFile,copyFile,originalRaw:original.raw});
  const proof:AdoptionProof={...plan,originalRevision:original.revision,copyRevision:copy.revision,candidateDigest,sourceBinding:binding.sourceRevision};
  return {proof,alreadyCommitted:!!prior,details:{name:validation.candidate.name,originalFile,copyFile,uid,rows:plan.rowCount},commit:()=>session.adoptReviewedCharacterWorldbook(permit,{
    publishId,assetId:req.copyAssetId,assetRevision:copy.revision,candidateDigest,reviewedCandidateJson:raw,
    originalFile,copyFile,originalRaw:original.raw,copyRaw:copy.raw,keywords:lore.keywords,
    expectedPlanDigest:plan.planDigest,expectedConfigDigest:plan.configDigest,
    lore:{...entryToLorebookRow(entries[0]!),book:copyFile},candidate:candidate.candidate,
    context:{operationId:`publish:${publishId}`,instanceId:host.instanceId,historyEpoch:plan.historyEpoch,round:Math.max(1,Number(session.getMeta()?.plot_round??0)+1)}
  })};
}

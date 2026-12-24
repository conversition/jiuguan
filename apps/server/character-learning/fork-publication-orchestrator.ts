import { computeAssetRevision } from '../../../packages/core/public/revisioned-assets.ts';
import { ForkPublicationJournal, type ForkIntent } from './fork-publication-journal.ts';

type Asset = {raw:string;revision:string};
type Receipt = {publishId:string;assetId:string;assetRevision:string;candidateDigest:string;receiptDigest:string};
/** All callbacks are trusted owner ports, not model/tool capabilities. These methods
 * must be wired only after durable store, snapshot, deletion and mutation fences exist. */
export interface ForkPublicationHost {
  journal:ForkPublicationJournal;
  withFences<T>(sessionId:string, work:(permit:object)=>T):{acquired:false}|{acquired:true;value:T};
  authorized(intent:ForkIntent):boolean;
  /** Revalidate candidate artifact, consent, source snapshot, target/registry,
   * history epoch, exact plan/config and all other publication reservations. */
  validateCurrent(intent:ForkIntent):boolean;
  readAsset(assetId:string):Asset|null;
  writeCopyCas(intent:ForkIntent,permit:object):void;
  /** Must independently verify owner receipt, target rows/config and marker. */
  readVerifiedReceipt(intent:ForkIntent):Receipt|null;
  commitSession(intent:ForkIntent,permit:object):Receipt;
}
const same=(actual:Asset|null,raw:string,revision:string)=>!!actual&&actual.raw===raw&&actual.revision===revision;
const verified=(r:Receipt,i:ForkIntent)=>r.publishId===i.publishId&&r.assetId===i.copyAssetId
  &&r.assetRevision===i.copyAfterRevision&&r.candidateDigest===i.candidateDigest&&/^sha256:[a-f0-9]{64}$/u.test(r.receiptDigest);

/** The caller constructs the immutable plan before entering. Recovery calls this
 * with the stored intent; errors leave the journal pending for reconciliation. */
export function runForkPublication(host:ForkPublicationHost,intent:ForkIntent):{status:'busy'|'committed'|'reconciliation'} {
  if (!host.authorized(intent)) return {status:'reconciliation'};
  const locked=host.withFences(intent.sessionId,permit=>{
    if (!host.authorized(intent)) return {status:'reconciliation' as const};
    const prior=host.journal.get(intent.publishId);
    if (prior && JSON.stringify(prior.intent)!==JSON.stringify(intent)) return {status:'reconciliation' as const};
    if (prior?.stage==='conflict') return {status:'reconciliation' as const};
    if (computeAssetRevision('worldbook',intent.copyFile,'user',intent.copyBeforeRaw)!==intent.copyBeforeRevision
      || computeAssetRevision('worldbook',intent.copyFile,'user',intent.copyAfterRaw)!==intent.copyAfterRevision)
      return {status:'reconciliation' as const};
    if (!same(host.readAsset(intent.originalAssetId),intent.originalRaw,intent.originalRevision)) return {status:'reconciliation' as const};
    const current=host.readAsset(intent.copyAssetId);
    const before=same(current,intent.copyBeforeRaw,intent.copyBeforeRevision);
    const after=same(current,intent.copyAfterRaw,intent.copyAfterRevision);
    if (!before && !after) return {status:'reconciliation' as const};
    if (prior?.stage==='asset-written' && before) return {status:'reconciliation' as const};
    const receipt=host.readVerifiedReceipt(intent);
    if (receipt) {
      if (!prior || !after || !verified(receipt,intent)) return {status:'reconciliation' as const};
      host.journal.commit(intent.publishId,receipt.receiptDigest);
      return {status:'committed' as const};
    }
    if (prior?.stage==='committed' || !host.validateCurrent(intent)) return {status:'reconciliation' as const};
    if (!prior) {
      if (!before) return {status:'reconciliation' as const};
      host.journal.prepare(intent);
    }
    if (before) host.writeCopyCas(intent,permit);
    if (!same(host.readAsset(intent.copyAssetId),intent.copyAfterRaw,intent.copyAfterRevision)
      || !same(host.readAsset(intent.originalAssetId),intent.originalRaw,intent.originalRevision)
      || !host.validateCurrent(intent)) return {status:'reconciliation' as const};
    host.journal.markAssetWritten(intent.publishId);
    const applied=host.commitSession(intent,permit);
    const observed=host.readVerifiedReceipt(intent);
    if (!observed || !verified(applied,intent) || !verified(observed,intent) || applied.receiptDigest!==observed.receiptDigest)
      return {status:'reconciliation' as const};
    if (!same(host.readAsset(intent.copyAssetId),intent.copyAfterRaw,intent.copyAfterRevision)
      || !same(host.readAsset(intent.originalAssetId),intent.originalRaw,intent.originalRevision)) return {status:'reconciliation' as const};
    host.journal.commit(intent.publishId,observed.receiptDigest);
    return {status:'committed' as const};
  });
  return locked.acquired ? locked.value : {status:'busy'};
}

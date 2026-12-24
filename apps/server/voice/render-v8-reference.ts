import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {VoiceLibraryAssets} from './library-assets.ts';
import {readVoiceManifest} from './library-manifest.ts';
import {mapLibraryManifestV8, manifestDigestV8, restoreRenderV8, type LibraryManifestPayloadV1} from './render-v8-snapshot.ts';
import type {LibrarySample} from './library-store.ts';

/** Resolve only a reference fixed in an immutable persisted manifest and render
 * snapshot. The caller is responsible for source admission, persistence of
 * snapshot/digests and holding the host's asset/GC and snapshot barriers. */
export async function resolveRenderV8Reference(input:{db:DatabaseSync;assets:VoiceLibraryAssets;manifestId:string;
  serializedSnapshot:string;snapshotDigest:string;libraryDigest:string;renderDigest:string;planDigest:string;segmentIndex:number}) {
  if(!Number.isSafeInteger(input.segmentIndex)||input.segmentIndex<0)throw new Error('voice-render-reference-invalid');
  const snapshot=restoreRenderV8(input.serializedSnapshot,input.snapshotDigest,input.libraryDigest,input.renderDigest,input.planDigest);
  const selected=snapshot.segments[input.segmentIndex];
  if(!selected)throw new Error('voice-render-reference-invalid');
  const samples:LibrarySample[]=[]; let afterOrdinal:number|undefined, payload:LibraryManifestPayloadV1|undefined;
  do {
    const page=readVoiceManifest(input.db,input.manifestId,{afterOrdinal,limit:200});
    if(page.digest!==input.libraryDigest)throw new Error('voice-render-manifest-changed');
    payload=page.payload as LibraryManifestPayloadV1;
    samples.push(...page.samples);afterOrdinal=page.nextOrdinal ?? undefined;
  } while(afterOrdinal!==undefined);
  if(!payload)throw new Error('voice-render-manifest-changed');
  const manifest=mapLibraryManifestV8(payload,samples,input.libraryDigest);
  if(manifestDigestV8(manifest)!==input.renderDigest)throw new Error('voice-render-manifest-changed');
  const sample=manifest.profiles.find(p=>p.voiceId===selected.voiceId)?.samples.find(s=>s.sampleId===selected.sampleId && s.revision===selected.sampleRevision);
  if(!sample||sample.status!=='ready'||sample.audioDigest!==selected.audioDigest
    ||createHash('sha256').update(sample.referenceText).digest('hex')!==selected.referenceTextDigest)
    throw new Error('voice-render-reference-invalid');
  const asset=await input.assets.verify(selected.audioDigest);
  return {referencePath:asset.path,referenceText:sample.referenceText,sampleId:sample.sampleId,
    sampleRevision:sample.revision,audioDigest:sample.audioDigest};
}

import type {DatabaseSync} from 'node:sqlite';
import {VoiceLibraryAssets} from './library-assets.ts';
import {VoiceLibraryStore, type LibrarySample} from './library-store.ts';
import {freezeVoiceManifest, readVoiceManifest, type VoiceManifestModel} from './library-manifest.ts';
import {mapLibraryManifestV8, manifestDigestV8, type LibraryManifestPayloadV1} from './render-v8-snapshot.ts';

/** Prepare immutable reference assets and a verified full manifest. The host
 * MUST hold the same snapshot/publication barrier for the entire operation;
 * assertions do not replace the barrier or atomically associate a job. */
export async function prepareRenderV8(input:{db:DatabaseSync;assets:VoiceLibraryAssets;voiceIds:readonly string[];
  model:VoiceManifestModel; readLegacy(voiceId:string):Buffer; assertBarrier():void}) {
  if(!Array.isArray(input.voiceIds)||input.voiceIds.length<1||input.voiceIds.length>256
    ||input.voiceIds.some(id=>typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(id))
    ||new Set(input.voiceIds).size!==input.voiceIds.length||input.model?.renderVersion!==8) throw new Error('voice-manifest-invalid');
  input.assertBarrier();
  const store=new VoiceLibraryStore(input.db), candidates:LibrarySample[]=[];
  for (const voiceId of input.voiceIds) {
    let cursor:string|undefined;
    do {
      const page=store.listSamples(voiceId,{cursor,limit:200});
      candidates.push(...page.items);cursor=page.nextCursor ?? undefined;
    } while(cursor);
    const pack=input.db.prepare('SELECT 1 FROM voice_packs WHERE id=?').get(voiceId);
    if(pack&&!voiceId.startsWith('voice_asmr_')) {
      // The old path is mutable. Publish a content-addressed copy first so
      // subsequent edits cannot silently change a fixed render reference.
      const legacy=await input.assets.publishWav(input.readLegacy(voiceId));
      input.assertBarrier();
      const sample=store.getLegacySample(voiceId,legacy.digest);
      if(!sample)throw new Error('voice-manifest-legacy-unverified');
      candidates.push(sample);
    }
  }
  // Metadata alone cannot establish that a ready reference exists or matches.
  for(const sample of candidates) if(sample.status==='ready') {await input.assets.verify(sample.audioDigest);input.assertBarrier();}
  const record=freezeVoiceManifest(input.db,{voiceIds:input.voiceIds,candidates,model:input.model});
  input.assertBarrier();
  const samples:LibrarySample[]=[];let afterOrdinal:number|undefined;
  do {
    const page=readVoiceManifest(input.db,record.id,{afterOrdinal,limit:200});
    if(page.digest!==record.digest)throw new Error('voice-manifest-corrupt');
    samples.push(...page.samples);afterOrdinal=page.nextOrdinal ?? undefined;
  } while(afterOrdinal!==undefined);
  const renderManifest=mapLibraryManifestV8(record.payload as LibraryManifestPayloadV1,samples,record.digest);
  input.assertBarrier();
  return {manifestId:record.id,libraryDigest:record.digest,renderDigest:manifestDigestV8(renderManifest),renderManifest};
}

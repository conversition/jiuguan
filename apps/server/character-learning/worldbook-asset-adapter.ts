import { readRevisionedAsset, saveUserAssetCas, computeAssetRevision, isSafeAssetFileName } from '../../../packages/core/public/revisioned-assets.ts';
import { isSessionIdleMutationPermit } from '../turn-job-manager.ts';

/** Resolving asset identity and obtaining the asset mutation fence belong to the host. */
export function createWorldbookAssetAdapter(resolveFile: (assetId: string) => string | null) {
  function file(assetId: string): string {
    const result = resolveFile(assetId);
    if (!result || !isSafeAssetFileName(result) || !/\.json$/iu.test(result)) throw new Error('character-publication-asset-not-found');
    return result;
  }
  return Object.freeze({
    read(assetId: string): { raw: string; revision: string } | null {
      const asset = readRevisionedAsset('worldbook', file(assetId));
      return asset ? { raw: asset.raw, revision: asset.revision } : null;
    },
    afterRevision(assetId: string, raw: string): string {
      return computeAssetRevision('worldbook', file(assetId), 'user', raw);
    },
    write(assetId: string, expectedRevision: string, raw: string, permit: unknown, sessionId: string): { revision: string } {
      if (!isSessionIdleMutationPermit(permit, sessionId)) throw new Error('character-publication-asset-permit-denied');
      const written = saveUserAssetCas('worldbook', file(assetId), raw, expectedRevision);
      return { revision: written.revision };
    },
  });
}

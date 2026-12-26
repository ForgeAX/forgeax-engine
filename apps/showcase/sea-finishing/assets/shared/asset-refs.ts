import { AssetGuid, type PackageId } from '@forgeax/engine/pack/guid';
import type { Context } from '@forgeax/engine/plugin';

export function assetGuid(packageId: PackageId, outputKey: string): AssetGuid {
  return AssetGuid.derive(packageId, outputKey);
}

export function guidText(guid: AssetGuid): string {
  return AssetGuid.format(guid);
}

/** Start independent requests together and return all leases on partial failure. */
export async function loadAssetBatch<T extends number[]>(assets: NonNullable<Context['assets']>, ...requests: {
  [K in keyof T]: Promise<{ unwrap(): T[K] }>;
}): Promise<T> {
  const results = await Promise.allSettled(requests.map(async request => (await request).unwrap()));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) {
    for (const result of results) {
      if (result.status === 'fulfilled') assets.release(result.value).unwrap();
    }
    throw failed.reason;
  }
  // allSettled preserves the order and length of the typed request tuple.
  return results.map(result => (result as PromiseFulfilledResult<number>).value) as T;
}

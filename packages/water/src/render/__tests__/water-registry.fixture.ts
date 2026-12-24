import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { buildTerrainAssets } from '@forgeax/engine-terrain/cook';
import type { AssetKind } from '@forgeax/engine-types';
import { waterAssetDecoderContributions } from '../../index';

/** A Registry that admits water content: the water decoders carry its payload validation. */
export function createWaterAssetRegistry(): AssetRegistry {
  const assets = new AssetRegistry({ terrainBuilder: buildTerrainAssets });
  for (const contribution of waterAssetDecoderContributions)
    assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
  return assets;
}

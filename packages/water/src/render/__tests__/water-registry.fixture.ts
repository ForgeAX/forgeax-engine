import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { installTerrainAssetHooks, terrainContribution } from '@forgeax/engine-terrain/assets';
import { buildTerrainAssets } from '@forgeax/engine-terrain/cook';
import type { AssetKind } from '@forgeax/engine-types';
import { waterAssetDecoderContributions } from '../../index';

/** A Registry that admits water content: the water decoders carry its payload validation. */
export function createWaterAssetRegistry(existing?: AssetRegistry): AssetRegistry {
  installTerrainAssetHooks();
  const assets = existing ?? new AssetRegistry({ terrainBuilder: buildTerrainAssets });
  assets.installDecoder(
    terrainContribution.kind as AssetKind<unknown>,
    terrainContribution.decoder,
  );
  for (const contribution of waterAssetDecoderContributions)
    assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
  return assets;
}

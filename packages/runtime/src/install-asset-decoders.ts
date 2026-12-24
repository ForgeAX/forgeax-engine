import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { AssetDecoderContributionRef, AssetKind } from '@forgeax/engine-types';

/** Install an explicitly selected subset of asset decoders onto a registry. */
export function installAssetDecoderContributions(
  assets: AssetRegistry,
  contributions: readonly AssetDecoderContributionRef[],
): void {
  for (const contribution of contributions) {
    assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
  }
}

import { animationClipContribution } from '@forgeax/engine-animation';
import {
  type AssetRegistry,
  gpuTextureContribution,
  iesProfileContribution,
  subsurfaceProfileContribution,
  textureGeneratorContribution,
  videoContribution,
} from '@forgeax/engine-assets-runtime';
import { terrainContribution } from '@forgeax/engine-assets-runtime/terrain';
import { audioContribution } from '@forgeax/engine-audio/decoder';
import { fontContribution } from '@forgeax/engine-font';
import {
  clothAssetContribution,
  fleshAssetContribution,
  meshAssetContribution,
} from '@forgeax/engine-geometry';
import { navigationMeshContribution } from '@forgeax/engine-geometry/navmesh';
import { skeletonContribution, skinContribution } from '@forgeax/engine-geometry/skinning';
import { equirectContribution, textureContribution } from '@forgeax/engine-image';
import {
  materialContribution,
  renderPipelineContribution,
  samplerContribution,
} from '@forgeax/engine-render';
import {
  cloudMaterialDecoder,
  cloudMaterialInstanceDecoder,
} from '@forgeax/engine-render/authoring';
import { sceneAssetContribution, worldAssetContribution } from '@forgeax/engine-scene';
import type { AssetDecoderContributionRef } from '@forgeax/engine-types';
import { particleEffectContribution } from '@forgeax/engine-vfx';
import { installAssetDecoderContributions } from './install-asset-decoders';

/**
 * The built-in decoder set assembled by the host/runtime boundary.
 *
 * Each entry remains owned by its domain package; this list is only the one
 * default decoder assembly for an engine realm. Explicit contributions extend
 * it with kinds owned by the application or its plugins.
 */
const typedDefaultAssetDecoderContributions = [
  fleshAssetContribution,
  clothAssetContribution,
  meshAssetContribution,
  materialContribution,
  cloudMaterialDecoder,
  cloudMaterialInstanceDecoder,
  sceneAssetContribution,
  textureContribution,
  textureGeneratorContribution,
  gpuTextureContribution,
  equirectContribution,
  samplerContribution,
  fontContribution,
  renderPipelineContribution,
  videoContribution,
  skeletonContribution,
  skinContribution,
  animationClipContribution,
  audioContribution,
  particleEffectContribution,
  terrainContribution,
  navigationMeshContribution,
  worldAssetContribution,
  iesProfileContribution,
  subsurfaceProfileContribution,
] as const;

// The registry installation seam intentionally erases the payload type while
// it stores heterogeneous owner contributions. Each owner contribution above
// remains typed at its source and is checked again by its decoder.
export const defaultAssetDecoderContributions = Object.freeze(
  typedDefaultAssetDecoderContributions as unknown as readonly AssetDecoderContributionRef[],
);

export { installAssetDecoderContributions };

/** Runtime owns the default domain roster; Registry owns its decoder lifetime. */
export function installDefaultAssetDecoders(assets: AssetRegistry): void {
  installAssetDecoderContributions(assets, defaultAssetDecoderContributions);
}

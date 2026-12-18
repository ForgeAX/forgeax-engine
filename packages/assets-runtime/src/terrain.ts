import { buildTerrainAssets } from '@forgeax/engine-terrain/cook';
import type { AssetDecoder, AssetDecoderContribution, TerrainAsset } from '@forgeax/engine-types';
import { terrainContribution as baseTerrainContribution } from './loaders/contributions.js';
import {
  TERRAIN_RUNTIME_BUILDER,
  type TerrainHeightRange,
  type TerrainInput,
  type TerrainOutputsBuilder,
} from './runtime-terrain.js';

export type { TerrainHeightRange, TerrainInput, TerrainOutputsBuilder };

/**
 * Create a Terrain decoder contribution that also enables synchronous runtime
 * `AssetRegistry.create({ kind: 'terrain', ... })` derivation via the selected cooker.
 */
export function createTerrainContribution(
  builder: TerrainOutputsBuilder = buildTerrainAssets,
): AssetDecoderContribution<TerrainAsset, 'terrain'> {
  const decoder: AssetDecoder<TerrainAsset> & {
    readonly [TERRAIN_RUNTIME_BUILDER]: TerrainOutputsBuilder;
  } = {
    ...baseTerrainContribution.decoder,
    [TERRAIN_RUNTIME_BUILDER]: builder,
  };
  return {
    kind: baseTerrainContribution.kind,
    consumer: baseTerrainContribution.consumer,
    decoder,
  };
}

/**
 * Selectable Terrain decoder + runtime generation producer.
 * Importing from `@forgeax/engine-assets-runtime/terrain` keeps `@forgeax/engine-terrain/cook`
 * out of mesh-only runtime entries.
 */
export const terrainContribution: AssetDecoderContribution<TerrainAsset, 'terrain'> =
  createTerrainContribution(buildTerrainAssets);

// Pack v2 asset producer for Ancient Canyon Sanctum:
// - 6 offline-baked ClusterLodBin v1 meshes with compact coarse-root bodies
// - 4 procedural 512x512 Tier-0 PBR material sets (albedo + tangent normal + metallic-roughness)

import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import {
  type MaterialAsset,
  type MeshAsset,
  ok,
  type TextureAsset,
} from '@forgeax/engine/types';
import canyonCliffWallClod from './generated/canyon-cliff-wall.clod?bytes';
import erodedRockSpireClod from './generated/eroded-rock-spire.clod?bytes';
import flutedMonolithColumnClod from './generated/fluted-monolith-column.clod?bytes';
import guardianRelicMonolithClod from './generated/guardian-relic-monolith.clod?bytes';
import ribbedTempleArchClod from './generated/ribbed-temple-arch.clod?bytes';
import terracedCanyonFloorClod from './generated/terraced-canyon-floor.clod?bytes';
import { createCompactMeshAssetFromClod } from './shared/clod-mesh-helper.ts';
import { generateSanctumProceduralPbrSet } from './shared/pbr-textures.ts';
import { PACKAGE_IDS, SANCTUM_GUIDS, SANCTUM_PBR_TEXTURE_SIZE } from './shared/presets.ts';
import {
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeId,
  type SanctumMaterialId,
} from './shared/sanctum-archetypes.ts';

const CLOD_BYTES_BY_ARCHETYPE: Readonly<Record<SanctumArchetypeId, Uint8Array>> = {
  'canyon-cliff-wall': canyonCliffWallClod,
  'ribbed-temple-arch': ribbedTempleArchClod,
  'fluted-monolith-column': flutedMonolithColumnClod,
  'guardian-relic-monolith': guardianRelicMonolithClod,
  'terraced-canyon-floor': terracedCanyonFloorClod,
  'eroded-rock-spire': erodedRockSpireClod,
};

function makeTextureAsset(
  data: Uint8Array,
  srgb: boolean,
  size: number = SANCTUM_PBR_TEXTURE_SIZE,
): TextureAsset {
  return {
    kind: 'texture',
    format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
    colorSpace: srgb ? 'srgb' : 'linear',
    data,
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'generate' },
  };
}

function makePbrMaterialAsset(materialId: SanctumMaterialId): MaterialAsset {
  const texGuids = SANCTUM_GUIDS.textures[materialId];
  return Materials.standard({
    baseColor: [1, 1, 1, 1],
    roughness: 1.0,
    metallic: 1.0,
    baseColorTexture: texGuids.albedo,
    normalTexture: texGuids.normal,
    normalScale: [1.0, 1.0],
    metallicRoughnessTexture: texGuids.metallicRoughness,
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  name: 'ancient-canyon-sanctum-assets',
  packageId: PACKAGE_IDS.sanctum,
  build: () => {
    const entries: Record<string, TextureAsset | MaterialAsset | MeshAsset> = {};

    for (const matId of SANCTUM_MATERIAL_IDS) {
      const pbr = generateSanctumProceduralPbrSet(matId, SANCTUM_PBR_TEXTURE_SIZE);
      entries[`texture/${matId}/albedo`] = makeTextureAsset(pbr.albedo, true);
      entries[`texture/${matId}/normal`] = makeTextureAsset(pbr.normal, false);
      entries[`texture/${matId}/metallic-roughness`] = makeTextureAsset(
        pbr.metallicRoughness,
        false,
      );
      entries[`material/${matId}`] = makePbrMaterialAsset(matId);
    }

    for (const [archId, bytes] of Object.entries(CLOD_BYTES_BY_ARCHETYPE) as [
      SanctumArchetypeId,
      Uint8Array,
    ][]) {
      entries[`mesh/${archId}`] = createCompactMeshAssetFromClod(archId, bytes);
    }

    return ok(entries);
  },
});

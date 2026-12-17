import type { AssetsJob } from '@forgeax/engine/modeling';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { sharePackedVertices } from './compact-vertices.ts';
import { materialId } from './material-ids.ts';
import { bakePumpHouse } from './pump-bake.ts';
import { pumpBuilding } from './pump-building.ts';
import { castingFingerprint, finish, smooth } from './pump-model.ts';

export const pumpOutputs = [
  'mesh/pumphouse',
  'mesh/pumphouse-distant',
  'material/pumphouse',
  'texture/base-color',
  'texture/normal',
  'texture/ormh',
] as const;

export const pumpJob: AssetsJob<{ readonly resolution: number }> = {
  kind: 'assets',
  name: 'tidal-pump-architecture',
  fingerprint: {
    castingFingerprint,
    finish,
    smooth,
    bakeVersion: 8,
    openStairBay: 1,
    rockerBearing: 2,
    growingBedLayout: 2,
    distantNursery: 1,
  },
  build: async ({ resolution }, { packageId }) => {
    const { low, textures } = await bakePumpHouse(resolution);
    const guid = (k: string) => AssetGuid.derive(packageId, k);
    const sampler = AssetGuid.derive(materialId, 'sampler/repeat');
    const tex = (k: string) => ({ texture: guid(`texture/${k}`), sampler });
    const material = Materials.standard({
      baseColor: '#ffffff',
      roughness: 1,
      metallic: 1,
      baseColorTexture: tex('base-color'),
      normalTexture: tex('normal'),
      metallicRoughnessTexture: tex('ormh'),
      occlusionTexture: tex('ormh'),
    });
    const distant = guid('mesh/pumphouse-distant');
    const surface = guid('material/pumphouse');
    const primary = sharePackedVertices(pumpBuilding(low, surface));
    const reduced = sharePackedVertices(pumpBuilding(low, surface, true));
    const indices =
      primary.indices instanceof Uint32Array && reduced.indices instanceof Uint16Array
        ? new Uint32Array(reduced.indices)
        : reduced.indices;
    return ok({
      'mesh/pumphouse': { ...primary, lods: [{ mesh: distant, screenSize: 0.185 }], lodHysteresis: 0.06 },
      'mesh/pumphouse-distant': { ...reduced, indices },
      'material/pumphouse': material,
      'texture/base-color': textures.baseColor,
      'texture/normal': textures.normal,
      'texture/ormh': textures.ormh,
    });
  },
};

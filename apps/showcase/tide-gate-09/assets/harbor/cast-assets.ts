import { packMeshTangentFrame32 } from '@forgeax/engine/geometry';
import type { AssetsJob } from '@forgeax/engine/modeling';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { type Asset, type MeshAsset, ok } from '@forgeax/engine/types';
import { materialId } from './material-ids.ts';
import type { BakeResult } from './pump-bake.ts';

export function placePackedCasting(low: MeshAsset, material: AssetGuid): MeshAsset {
  const mesh = packMeshTangentFrame32(low).unwrap();
  return {
    ...mesh,
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot, defaultMaterial: material })),
  };
}

export interface CastingJobOptions {
  readonly name: string;
  readonly key: string;
  readonly bake: (resolution: number) => Promise<BakeResult>;
  readonly fingerprint: Readonly<Record<string, unknown>>;
  readonly place?: (low: MeshAsset, material: AssetGuid) => MeshAsset;
  readonly sharedMeshKey?: string;
}

// Each casting has one authored mesh and a matched PBR atlas. Its producer
// owns the recipe, its fingerprint and all placements of the baked pattern.
export function castingJob({
  name,
  key,
  bake,
  fingerprint,
  place = placePackedCasting,
  sharedMeshKey,
}: CastingJobOptions): {
  readonly job: AssetsJob<{ readonly resolution: number }>;
  readonly outputs: string[];
} {
  const outputs = [key, 'material/casting', 'texture/base-color', 'texture/normal', 'texture/ormh'];
  if (sharedMeshKey) outputs.push(sharedMeshKey);
  const layout = (
    place === placePackedCasting
      ? { ...fingerprint, vertexLayout: placePackedCasting.toString() }
      : fingerprint
  ) as AssetsJob<{ readonly resolution: number }>['fingerprint'];
  const job: AssetsJob<{ readonly resolution: number }> = {
    kind: 'assets',
    name,
    fingerprint: layout,
    build: async ({ resolution }, { packageId }) => {
      const { low, textures } = await bake(resolution);
      const id = (k: string) => AssetGuid.derive(packageId, k);
      const sampler = AssetGuid.derive(materialId, 'sampler/repeat');
      const tex = (k: string) => ({ texture: id(`texture/${k}`), sampler });
      const material = Materials.standard({
        baseColor: '#ffffff',
        metallic: 1,
        roughness: 1,
        baseColorTexture: tex('base-color'),
        normalTexture: tex('normal'),
        metallicRoughnessTexture: tex('ormh'),
        occlusionTexture: tex('ormh'),
      });
      const shared: Record<string, Asset> = sharedMeshKey
        ? {
            [sharedMeshKey]: {
              ...low,
              materialSlots: low.materialSlots.map((slot) => ({
                ...slot,
                defaultMaterial: id('material/casting'),
              })),
            },
          }
        : {};
      return ok({
        ...shared,
        [key]: place(low, id('material/casting')),
        'material/casting': material,
        'texture/base-color': textures.baseColor,
        'texture/normal': textures.normal,
        'texture/ormh': textures.ormh,
      });
    },
  };
  return { job, outputs };
}

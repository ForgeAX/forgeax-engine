import type { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { type KernelSceneSource, ok } from '@forgeax/engine-render-kernel';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { Materials } from '../../index';
import { EcsAssetSync } from '../ecs-asset-sync';

const meshHandle = 3 as AssetHandle;
const materialHandle = 5 as AssetHandle;

// A line mesh makes the sync derive a line-topology material from its base material.
it('removes the materials derived from a base material when that material is retired', () => {
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const mesh: MeshAsset = {
    ...box,
    submeshes: box.submeshes.map((submesh) => ({ ...submesh, topology: 'line-list' })),
  };
  const material = Materials.standard({ baseColor: [1, 1, 1, 1] });
  const held = new Map<number, unknown>([
    [Number(meshHandle), mesh],
    [Number(materialHandle), material],
  ]);
  const removeMaterial = vi.fn();
  const source = {
    ensureMesh: vi.fn(() => ok(undefined)),
    ensureMaterial: vi.fn(() => ok(undefined)),
    removeMesh: vi.fn(),
    removeMaterial,
    removeTexture: vi.fn(),
  } as unknown as KernelSceneSource;
  const assets = {
    revision: (handle: AssetHandle) =>
      held.has(Number(handle)) ? ({ ok: true, value: 1 } as const) : ({ ok: false } as const),
    snapshot: (handle: AssetHandle) =>
      ({
        ok: true,
        value: {
          read<T>() {
            return { ok: true, value: held.get(Number(handle)) as T } as const;
          },
          dispose() {},
        },
      }) as const,
  };
  const world = { assets, getResource: () => undefined } as unknown as World;
  const sync = new EcsAssetSync(source);

  sync.ensureMesh(world, meshHandle);
  expect(source.ensureMesh).toHaveBeenCalledOnce();
  sync.ensureMaterial(world, materialHandle);
  const variant = sync.ensureTopologyMaterial(Number(materialHandle), Number(meshHandle));
  expect(variant).toBe(`topo:${Number(materialHandle)}:r1:line-list`);

  held.delete(Number(materialHandle));
  sync.syncTrackedRevisions(world);
  expect(removeMaterial.mock.calls.map(([key]) => key)).toEqual([Number(materialHandle), variant]);
  // A later material on the same handle derives its variant afresh.
  held.set(Number(materialHandle), material);
  sync.ensureMaterial(world, materialHandle);
  expect(sync.ensureTopologyMaterial(Number(materialHandle), Number(meshHandle))).toBe(variant);
  expect(source.ensureMaterial).toHaveBeenCalledTimes(4);
});

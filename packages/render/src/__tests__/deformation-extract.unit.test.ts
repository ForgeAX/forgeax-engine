import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { Asset, SoftBodyAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { MeshFilter } from '../components/mesh-filter';
import { SoftBody } from '../deformation/component';
import { createSoftBodyFeature } from '../deformation/feature';

const guid = '019fb265-1819-7000-8000-00000000c107';
// This fixture supplies the source GUID normally adopted by the Pack loader.
// The asset store, revision tracking, snapshots and entity queries are real.
vi.mock('@forgeax/engine-assets-runtime/internal', async (load) => ({
  ...(await load<typeof import('@forgeax/engine-assets-runtime/internal')>()),
  runtimeAssetSource: () => guid,
}));

it('captures each static asset once per revision and retains the previous flight value', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  world.components.register(SoftBody).unwrap();
  world.components.register(MeshFilter).unwrap();
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const value: SoftBodyAsset = {
    kind: 'soft-body',
    version: 1,
    meshGuid: guid,
    meshSignature: '0'.repeat(64),
    rest: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
    tetrahedra: [0, 1, 2, 3],
    bindings: [0, 0, 0, 0, 1, 0, 0, 0, 1, 0],
  };
  const binding = assets.create(value).unwrap();
  for (let i = 0; i < 2; i++)
    world
      .spawn(
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: SoftBody, data: { asset: binding } },
      )
      .unwrap();
  const snapshot = vi.spyOn(runtimeAssets(assets), 'snapshot');
  const feature = createSoftBodyFeature();
  function extract(frameNumber: number) {
    const flight = new Map<number, Asset>();
    feature
      .extract({
        world,
        frameNumber,
        views: [],
        referenceAssetVersion(entry) {
          flight.set(entry.handle, entry.value);
        },
      })
      .unwrap();
    return flight;
  }
  const first = extract(1),
    second = extract(2);
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(second.get(binding)).toBe(first.get(binding));
  assets.replace(binding, { ...value, rest: value.rest.map((v) => 2 * v) }).unwrap();
  const updated = extract(3);
  expect(snapshot).toHaveBeenCalledTimes(3);
  expect(updated.get(mesh)).toBe(first.get(mesh));
  expect(updated.get(binding)).not.toBe(first.get(binding));
  expect(first.get(binding)).toMatchObject({ rest: value.rest });
});

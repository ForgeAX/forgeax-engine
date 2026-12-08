import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import type { ClothAsset, SoftBodyAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { Cloth, clothPoseWriter, SoftBody, softBodyPoseWriter } from '../deformation/component';

it('keeps shared rest data immutable and rejects stale instance and asset publications', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const asset: ClothAsset = {
    kind: 'cloth',
    version: 1,
    meshGuid: '019fb265-1819-7000-8000-00000000c107',
    meshSignature: '0'.repeat(64),
    rest: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    triangles: [0, 1, 2],
    bindings: [0, 0, 0, 0, 0, 0, 1, 1, 0, 0],
  };
  const handle = assets.create(asset).unwrap();
  const a = world.spawn({ component: Cloth, data: { asset: handle } }).unwrap();
  const b = world.spawn({ component: Cloth, data: { asset: handle } }).unwrap();
  const publish = clothPoseWriter(world, a).unwrap();
  const nodes = Float32Array.from(asset.rest);
  nodes[2] = 0.25;
  expect(publish(2, nodes).ok).toBe(true);
  nodes[2] = 0.5;
  expect(world.get(a, Cloth).unwrap().positions[2]).toBe(0.25);
  expect(world.get(b, Cloth).unwrap().positions.length).toBe(0);
  expect(assets.read(handle).unwrap().rest[2]).toBe(0);
  expect(publish(1, nodes).ok).toBe(false);
  expect(publish(3, nodes.subarray(1)).ok).toBe(false);
  expect(world.get(a, Cloth).unwrap().sequence).toBe(2);
  assets.replace(handle, { ...asset, rest: [...nodes] }).unwrap();
  expect(publish(3, nodes).ok).toBe(false);
  const fresh = clothPoseWriter(world, a).unwrap();
  expect(fresh(1, nodes).ok).toBe(true);
  world.despawn(a).unwrap();
  expect(fresh(2, nodes).ok).toBe(false);
});

it('isolates volume poses on instances sharing a rest tetrahedron', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const rest = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  const handle = assets
    .create({
      kind: 'soft-body',
      version: 1,
      meshGuid: '019fb265-1819-7000-8000-00000000c107',
      meshSignature: '0'.repeat(64),
      rest,
      tetrahedra: [0, 1, 2, 3],
      bindings: [0, 0, 0, 0, 1, 0, 0, 0, 1, 0],
    } satisfies SoftBodyAsset)
    .unwrap();
  const first = world.spawn({ component: SoftBody, data: { asset: handle } }).unwrap();
  const second = world.spawn({ component: SoftBody, data: { asset: handle } }).unwrap();
  const writer = softBodyPoseWriter(world, first).unwrap();
  const pose = Float32Array.from(rest);
  pose[11] = 0.5;
  writer(1, pose).unwrap();
  expect(world.get(first, SoftBody).unwrap().positions[11]).toBe(0.5);
  expect(world.get(second, SoftBody).unwrap().positions.length).toBe(0);
  expect(assets.read(handle).unwrap().rest).toEqual(rest);
  expect(writer(1, pose).ok).toBe(false);
});

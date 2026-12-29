import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  KernelSceneSource,
  type KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { ChildOf, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { EcsSceneBridge } from '../bridge/ecs-scene-bridge.js';
import { MeshFilter, MeshRenderer } from '../components/index.js';
import { Materials } from '../index.js';
import { testAssets } from './helpers/runtime-assets.js';

function fixture(count: number) {
  const world = new World();
  const assets = testAssets(world);
  const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
  const mat = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const other = assets.create(Materials.standard({ baseColor: [1, 0, 0, 1] })).unwrap();
  const spawn = () =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
  const entities = Array.from({ length: count }, spawn);
  let collected = 0;
  const source = new KernelSceneSource('ecs', {
    supportsScene4Bgl: false,
    bumpShadowCastersRevision() {},
    collectFallbackDrawForObject(obj: KernelStandardRenderObjectInput) {
      collected++;
      return { meshId: 1, worldMatrix: obj.worldMatrix, transparent: obj.materialKey === other };
    },
  } as unknown as ConstructorParameters<typeof KernelSceneSource>[1]);
  const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
  function sync(offset = 0) {
    propagateTransforms(world).unwrap();
    bridge.sync(world, { preViewTranslation: [offset, 0, 0] }).unwrap();
    return bridge.lastSyncStats;
  }
  return { world, bridge, source, sync, entities, spawn, other, collected: () => collected };
}

it('publishes only moving uniform rows for zero, rotating sparse and dense edits', () => {
  const { world, source, sync, entities, collected } = fixture(32);
  expect(sync().upserts).toBe(32);
  const original = [...source.fallbackDraws];
  const expected = new Float32Array(32);
  for (let f = 0; f < 24; f++) {
    const count = f % 3 === 0 ? 0 : f % 3 === 1 ? 4 : 32;
    for (let j = 0; j < count; j++) {
      const i = (f * 5 + j) % 32;
      expected[i] = f * 32 + j + 1;
      const entity = entities[i];
      if (entity === undefined) throw new Error('Missing moving entity');
      world.set(entity, Transform, { pos: [f * 32 + j + 1, 1, 2] }).unwrap();
    }
    expect(sync()).toMatchObject({ upserts: 0, dirtyTransforms: count });
    for (let i = 0; i < entities.length; i++) {
      expect(source.fallbackDraws[i]).toBe(original[i]);
      expect(source.fallbackDraws[i]?.worldMatrix[12]).toBe(expected[i]);
    }
  }
  expect(collected()).toBe(32);
});

it('keeps parent and view transforms and replaces rows on winding, material and lifetime changes', () => {
  const { world, source, sync, entities, spawn, other } = fixture(1);
  const e = entities[0];
  if (e === undefined) throw new Error('Missing child');
  const parent = world.spawn({ component: Transform, data: { pos: [103, 0, 0] } }).unwrap();
  world.addComponent(e, { component: ChildOf, data: { parent } }).unwrap();
  sync(-100);
  const first = source.fallbackDraws[0];
  if (!first) throw new Error('Missing uniform draw');
  expect(first.worldMatrix[12]).toBe(3);
  world.set(parent, Transform, { pos: [108, 0, 0] }).unwrap();
  expect(sync(-100)).toMatchObject({ upserts: 0, dirtyTransforms: 1 });
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(8);
  world.set(e, Transform, { scale: [-1, 1, 1] }).unwrap();
  expect(sync(-100).upserts).toBeGreaterThan(0);
  expect(source.fallbackDraws[0]).not.toBe(first);
  world.set(e, Transform, { pos: [2, 0, 0] }).unwrap();
  world.set(e, MeshRenderer, { materials: [other] }).unwrap();
  expect(sync(-100).upserts).toBeGreaterThan(0);
  expect(source.hasTransparent).toBe(true);
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(10);
  sync(-90);
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(20);
  world.despawn(e).unwrap();
  const fresh = spawn();
  world.set(fresh, Transform, { pos: [95, 0, 0] }).unwrap();
  sync(-90);
  expect(source.fallbackDraws).toHaveLength(1);
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(5);
  expect(source.hasTransparent).toBe(false);
});

it('gives a late material replacement precedence without losing adjacent moves', () => {
  const { world, bridge, sync, source, entities, other } = fixture(4);
  sync();
  const original = [...source.fallbackDraws];
  for (const [i, entity] of entities.entries()) {
    world.set(entity, Transform, { pos: [10 + i, 3, 4] }).unwrap();
    if (i === 1 || i === 2) bridge.setEntityMaterialKeyOverride(entity, 0, other);
  }
  expect(sync()).toMatchObject({ upserts: 2, dirtyTransforms: 2 });
  expect(source.fallbackDraws.map((row) => row.worldMatrix[12])).toEqual([10, 11, 12, 13]);
  expect(source.fallbackDraws.map((row) => row.transparent)).toEqual([false, true, true, false]);
  expect(source.fallbackDraws[0]).toBe(original[0]);
  expect(source.fallbackDraws[3]).toBe(original[3]);
  expect(sync()).toMatchObject({ upserts: 0, dirtyTransforms: 0 });
});

it('recreates a retired draw before accepting its next transform', () => {
  const { world, source, sync, entities } = fixture(1);
  sync();
  const e = entities[0];
  const first = source.fallbackDraws[0];
  if (e === undefined || !first) throw new Error('Missing draw');
  source.retireFallbackMesh(first.meshId);
  world.set(e, Transform, { pos: [5, 0, 0] }).unwrap();
  expect(sync()).toMatchObject({ upserts: 1, dirtyTransforms: 0 });
  expect(source.fallbackDraws[0]).not.toBe(first);
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(5);
  world.set(e, Transform, { pos: [9, 0, 0] }).unwrap();
  expect(sync()).toMatchObject({ upserts: 0, dirtyTransforms: 1 });
  expect(source.fallbackDraws[0]?.worldMatrix[12]).toBe(9);
});

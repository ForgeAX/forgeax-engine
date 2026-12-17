// A Disabled MeshRenderer entity prepared ahead uploads its mesh and material once; enabling it
// emits its row without creating another kernel resource, as a prepared Level's activation must.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Disabled, type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { EcsSceneSource } from '../ecs-scene-source';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createHarness() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const keys = new Set<string | number>();
  let created: (string | number)[] = [];
  let upserts = 0;
  // Like the kernel's standard renderer: an existing key creates nothing.
  const ensure = (input: { key: string | number }) => {
    if (!keys.has(input.key)) created.push(input.key);
    keys.add(input.key);
    return ok(1 as never);
  };
  const source = {
    namespace: 'prepare',
    hasMesh: (key: string | number) => keys.has(key),
    ensureMesh: ensure,
    hasMaterial: (key: string | number) => keys.has(key),
    ensureMaterial: ensure,
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      upserts += input.upserts?.length ?? 0;
      return ok({ hasTransparent: false });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  const scene = new EcsSceneSource(source);
  const spawnDisabled = (withMaterial = true): EntityHandle => {
    const mesh = assets.create(createBoxGeometry(1, 2, 3).unwrap()).unwrap();
    const materials = withMaterial
      ? [assets.create(Materials.standard({ baseColor: [0.2, 0.4, 0.8, 1] })).unwrap()]
      : [];
    return world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: new Float32Array(IDENTITY) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials } },
        { component: Disabled, data: {} },
      )
      .unwrap() as EntityHandle;
  };
  /** Kernel resources created and rows emitted by one ordinary sync. */
  const sync = () => {
    created = [];
    upserts = 0;
    scene.sync(world).unwrap();
    return { created, upserts };
  };
  const prepare = (entity: EntityHandle) => {
    created = [];
    const prepared = scene.prepareEntityResources(world, entity);
    return { prepared, created };
  };
  return { world, scene, spawnDisabled, sync, prepare };
}

it('uploads a prepared Disabled entity before its first row and nothing after', () => {
  const { world, scene, spawnDisabled, sync, prepare } = createHarness();
  const member = spawnDisabled();
  expect(sync()).toEqual({ created: [], upserts: 0 });

  const preparation = prepare(member);
  expect(preparation.prepared).toBe(true);
  expect(preparation.created.length).toBeGreaterThanOrEqual(2);
  // Preparing again finds everything resident.
  expect(prepare(member).created).toEqual([]);
  // Still Disabled: preparation emits no row.
  expect(sync()).toEqual({ created: [], upserts: 0 });

  world.removeComponent(member, Disabled).unwrap();
  expect(sync()).toEqual({ created: [], upserts: 1 });
  scene.dispose();
});

it('creates an unprepared entity resources at its first row', () => {
  const { world, scene, spawnDisabled, sync } = createHarness();
  const member = spawnDisabled();
  sync();
  world.removeComponent(member, Disabled).unwrap();
  const first = sync();
  expect(first.upserts).toBe(1);
  expect(first.created.length).toBeGreaterThanOrEqual(2);
  scene.dispose();
});

it('leaves the shared default material to an entity that draws', () => {
  const { world, scene, spawnDisabled, sync, prepare } = createHarness();
  const member = spawnDisabled(false);
  sync();
  // Only the mesh: the default material outlives a Level, so preparation never creates it.
  expect(prepare(member).created).toHaveLength(1);
  world.removeComponent(member, Disabled).unwrap();
  const first = sync();
  expect(first.upserts).toBe(1);
  expect(first.created).toHaveLength(1);
  scene.dispose();
});

it('declines an entity without a mesh binding', () => {
  const { world, scene, prepare } = createHarness();
  const empty = world.spawn({ component: Transform, data: {} }).unwrap() as EntityHandle;
  expect(prepare(empty)).toEqual({ prepared: false, created: [] });
  scene.dispose();
});

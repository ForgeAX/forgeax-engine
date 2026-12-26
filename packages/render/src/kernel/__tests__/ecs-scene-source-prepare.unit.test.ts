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
import { expect, it, vi } from 'vitest';
import { MeshFilter, MeshRenderer } from '../../components/index';
import { Materials, Visibility, VisibilityStateValue } from '../../index';
import { EcsSceneSource } from '../index';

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
  const requests: { mesh: string | number; materials: readonly (string | number)[] }[] = [];
  const source = {
    prepareSurfacePipelines(
      mesh: string | number,
      primary: string | number,
      extra: readonly (string | number)[] = [],
    ) {
      requests.push({ mesh, materials: [primary, ...extra] });
    },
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
  const sync = (excludedEntities?: ReadonlySet<EntityHandle>) => {
    created = [];
    upserts = 0;
    scene.sync(world, { excludedEntities }).unwrap();
    return { created, upserts };
  };
  const prepare = (entity: EntityHandle) => {
    created = [];
    const prepared = scene.prepareEntityResources(world, entity);
    return { prepared, created };
  };
  return { world, scene, spawnDisabled, sync, prepare, assets, requests, source };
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

it('prepares the extra forward passes emitted by the same visible submesh', () => {
  const { world, assets, scene, spawnDisabled, sync, requests } = createHarness();
  try {
    const member = spawnDisabled(false);
    const base = Materials.unlit([1, 1, 1, 1]);
    if (base.parent !== undefined || !base.passes?.[0]) throw new Error('expected a root pass');
    const handle = assets
      .create({
        ...base,
        passes: [base.passes[0], { ...base.passes[0], name: 'glow' }],
      })
      .unwrap();
    world.removeComponent(member, Disabled).unwrap();
    world
      .addComponent(member, { component: Visibility, data: { state: VisibilityStateValue.hidden } })
      .unwrap();
    world.set(member, MeshRenderer, { materials: [handle], preparePipelines: true }).unwrap();
    expect(sync().upserts).toBe(0);
    expect(requests).toEqual([
      {
        mesh: Number(world.get(member, MeshFilter).unwrap().assetHandle),
        materials: [Number(handle), `matpass:${Number(handle)}:1`],
      },
    ]);
    world.removeComponent(member, Visibility).unwrap();
    expect(sync().upserts).toBe(2);
  } finally {
    scene.dispose();
  }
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

it.each([
  'initial',
  'changed',
])('prepares a hidden mesh on an explicit %s request without drawing it', (when) => {
  const { world, scene, spawnDisabled, sync, requests } = createHarness();
  try {
    const member = spawnDisabled();
    world.removeComponent(member, Disabled).unwrap();
    world
      .addComponent(member, {
        component: Visibility,
        data: { state: VisibilityStateValue.hidden },
      })
      .unwrap();
    if (when === 'changed') expect(sync()).toEqual({ created: [], upserts: 0 });
    world.set(member, MeshRenderer, { preparePipelines: true }).unwrap();
    expect(requests).toHaveLength(0);
    const loading = sync();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.mesh).toBe(Number(world.get(member, MeshFilter).unwrap().assetHandle));
    expect(requests[0]?.materials).toEqual(
      Array.from(world.get(member, MeshRenderer).unwrap().materials, Number),
    );
    expect(loading.upserts).toBe(0);
    expect(loading.created.length).toBeGreaterThanOrEqual(2);
    expect(sync()).toEqual({ created: [], upserts: 0 });
    world.set(member, MeshRenderer, { preparePipelines: false }).unwrap();
    expect(sync()).toEqual({ created: [], upserts: 0 });
    world.removeComponent(member, Visibility).unwrap();
    expect(sync()).toEqual({ created: [], upserts: 1 });
    expect(requests).toHaveLength(1);
  } finally {
    scene.dispose();
  }
});

it('honors explicit exclusion and refreshes changed material bindings only while requested', () => {
  const { world, scene, spawnDisabled, sync, assets } = createHarness();
  try {
    const member = spawnDisabled();
    world.removeComponent(member, Disabled).unwrap();
    world
      .addComponent(member, { component: Visibility, data: { state: VisibilityStateValue.hidden } })
      .unwrap();
    world.set(member, MeshRenderer, { preparePipelines: true }).unwrap();
    expect(sync(new Set([member]))).toEqual({ created: [], upserts: 0 });
    const replace = (preparePipelines: boolean) => {
      const material = assets
        .create(Materials.standard({ baseColor: [0.4, 0.3, 0.6, 1] }))
        .unwrap();
      world.set(member, MeshRenderer, { materials: [material], preparePipelines }).unwrap();
      return sync();
    };
    expect(replace(true).created.length).toBeGreaterThanOrEqual(2);
    const refreshed = replace(true);
    expect(refreshed.created).toHaveLength(1);
    expect(refreshed.upserts).toBe(0);
    expect(replace(false)).toEqual({ created: [], upserts: 0 });
    world.removeComponent(member, Visibility).unwrap();
    const visible = sync();
    expect(visible.upserts).toBe(1);
    expect(visible.created).toHaveLength(1);
  } finally {
    scene.dispose();
  }
});

it('reports a refused material and retries an invisible prewarm without requiring another edit', () => {
  const { world, scene, source, spawnDisabled, sync, requests, prepare } = createHarness();
  try {
    const member = spawnDisabled();
    const gate = vi.spyOn(source, 'ensureMaterial').mockReturnValue({ ok: false } as never);
    expect(prepare(member).prepared).toBe(false);
    world.removeComponent(member, Disabled).unwrap();
    world
      .addComponent(member, { component: Visibility, data: { state: VisibilityStateValue.hidden } })
      .unwrap();
    world.set(member, MeshRenderer, { preparePipelines: true }).unwrap();
    expect(sync().upserts).toBe(0);
    expect(requests).toHaveLength(0);
    gate.mockRestore();
    expect(sync().upserts).toBe(0);
    expect(requests).toHaveLength(1);
    expect(sync()).toEqual({ created: [], upserts: 0 });
    expect(requests).toHaveLength(1);
    world.removeComponent(member, Visibility).unwrap();
    expect(sync()).toEqual({ created: [], upserts: 1 });
  } finally {
    scene.dispose();
  }
});

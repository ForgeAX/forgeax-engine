// `Cloth` / `Flesh` control poses reach the kernel scene as in-place vertex updates of a
// per-entity mesh, and the drawn object references that mesh instead of the rest mesh.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  bakeClothSurface,
  bakeFlesh,
  createMeshBuilder,
  withVertexColors,
} from '@forgeax/engine-geometry';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { EcsSceneSource } from '@forgeax/engine-render/kernel';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
  KernelStandardMeshInput,
  KernelStandardSceneRenderer,
  KernelSurfaceMaterialInput,
} from '@forgeax/engine-render-kernel';
import { Cloth, Flesh, GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createReceivedAssetTable } from '../received-asset-table';

function createRecordingSource() {
  const meshes = new Map<string | number, KernelStandardMeshInput>();
  const updates: { key: string | number; vertices: Float32Array; boundsMin: readonly number[] }[] =
    [];
  const removed: (string | number)[] = [];
  const upsertMeshKeys: (string | number)[][] = [];
  const materials = new Map<string | number, KernelSurfaceMaterialInput>();
  const source = {
    namespace: 'deformation-test',
    hasMesh: (key: string | number) => meshes.has(key),
    ensureMesh: (input: KernelStandardMeshInput) => {
      meshes.set(input.key, input);
      return ok(1 as never);
    },
    removeMesh: (key: string | number) => {
      meshes.delete(key);
      removed.push(key);
    },
    updateMeshVertices: (
      key: string | number,
      vertices: Float32Array,
      bounds: { boundsMin: readonly number[] },
    ) => {
      if (!meshes.has(key)) return ok(false);
      updates.push({ key, vertices, boundsMin: bounds.boundsMin });
      return ok(true);
    },
    hasMaterial: (key: string | number) => materials.has(key),
    ensureMaterial: (input: KernelSurfaceMaterialInput) => {
      materials.set(input.key, input);
      return ok(1 as never);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      upsertMeshKeys.push((input.upserts ?? []).map((u) => u.meshKey));
      return ok({ upserted: input.upserts?.length ?? 0, removed: 0, dirtyTransforms: 0 });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  return { source, meshes, updates, removed, upsertMeshKeys, materials };
}

function clothFixture() {
  const cols = 4;
  const rows = 2;
  const rest: number[] = [];
  const triangles: number[] = [];
  for (let r = 0; r <= rows; r++)
    for (let c = 0; c <= cols; c++) {
      rest.push(c / cols, (r / rows) * 0.5, 0);
      if (c < cols && r < rows) {
        const a = r * (cols + 1) + c;
        triangles.push(a, a + 1, a + cols + 2, a, a + cols + 2, a + cols + 1);
      }
    }
  const count = rest.length / 3;
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.from(rest),
      normal: Float32Array.from({ length: count * 3 }, (_, i) => (i % 3 === 2 ? 1 : 0)),
      uv: Float32Array.from({ length: count * 2 }, () => 0),
      tangent: Float32Array.from({ length: count * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      ),
    },
    indices: Uint16Array.from(triangles),
  })
    .build()
    .unwrap();
  return { mesh, rest, binding: bakeClothSurface('display', mesh, rest, triangles).unwrap() };
}

function fleshFixture() {
  const rest = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.of(0.25, 0.25, 0.25, 1, 0, 0, 0, 1, 0),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.of(0, 1, 2),
  })
    .build()
    .unwrap();
  return { mesh, rest, binding: bakeFlesh('display', mesh, rest, [0, 1, 2, 3]).unwrap() };
}

const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function setup(kind: 'cloth' | 'flesh') {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  for (const c of [Transform, GlobalTransform, Cloth, Flesh, MeshFilter, MeshRenderer])
    world.components.register(c);
  const fixture = kind === 'cloth' ? clothFixture() : fleshFixture();
  const meshHandle = assets.create(fixture.mesh).unwrap();
  const bindingHandle = assets.create(fixture.binding).unwrap();
  const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const spawn = () =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: identity } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [material] } },
        kind === 'cloth'
          ? { component: Cloth, data: { asset: bindingHandle as never } }
          : { component: Flesh, data: { asset: bindingHandle as never } },
      )
      .unwrap();
  const revision = assets.revision(bindingHandle).unwrap();
  const recording = createRecordingSource();
  const ecsSource = EcsSceneSource.create({
    createSceneSource: () => ok(recording.source),
  } as unknown as KernelStandardSceneRenderer).unwrap();
  const publish = (entity: ReturnType<typeof spawn>, positions: number[], sequence: number) => {
    const data = { positions: Float32Array.from(positions), poseRevision: revision, sequence };
    if (kind === 'cloth') world.set(entity, Cloth, data).unwrap();
    else world.set(entity, Flesh, data).unwrap();
  };
  return { world, assets, fixture, meshHandle, spawn, publish, ecsSource, revision, ...recording };
}

describe('EcsDeformationSync', () => {
  for (const kind of ['cloth', 'flesh'] as const)
    it(`${kind}: draws a per-entity mesh and rewrites it in place when the pose changes`, () => {
      const t = setup(kind);
      const entity = t.spawn();
      t.ecsSource.sync(t.world).unwrap();
      const key = `ecs.deform:${Number(entity)}`;
      expect(t.meshes.has(key)).toBe(true);
      expect(t.upsertMeshKeys.at(-1)).toEqual([key]);
      const created = t.meshes.get(key) as KernelStandardMeshInput;
      const restX = created.vertices[0] ?? 0;

      // An unposed entity costs no upload on later frames.
      t.ecsSource.sync(t.world).unwrap();
      expect(t.updates).toHaveLength(0);

      // Small in-bounds motion: one in-place upload, no scene upsert.
      t.publish(
        entity,
        t.fixture.rest.map((v, i) => (i % 3 === 0 ? v + 0.01 : v)),
        1,
      );
      t.ecsSource.sync(t.world).unwrap();
      expect(t.updates).toHaveLength(1);
      expect(t.updates[0]?.key).toBe(key);
      expect(t.updates[0]?.vertices).toBe(created.vertices);
      expect(created.vertices[0]).toBeCloseTo(restX + 0.01, 5);
      expect(t.upsertMeshKeys.at(-1)).toEqual([]);

      // Same sequence again: nothing to do.
      t.ecsSource.sync(t.world).unwrap();
      expect(t.updates).toHaveLength(1);

      // Motion that leaves the published culling box re-upserts the object once.
      t.publish(
        entity,
        t.fixture.rest.map((v, i) => (i % 3 === 0 ? v + 50 : v)),
        2,
      );
      t.ecsSource.sync(t.world).unwrap();
      expect(t.updates).toHaveLength(2);
      expect(t.updates[1]?.boundsMin[0]).toBeGreaterThan(40);
      expect(t.upsertMeshKeys.at(-1)).toEqual([key]);

      // A pose stamped for another asset revision is ignored.
      const stale = {
        positions: Float32Array.from(t.fixture.rest),
        poseRevision: 999,
        sequence: 3,
      };
      if (kind === 'cloth') t.world.set(entity, Cloth, stale).unwrap();
      else t.world.set(entity, Flesh, stale).unwrap();
      t.ecsSource.sync(t.world).unwrap();
      expect(t.updates).toHaveLength(2);

      // Despawn retires the dynamic mesh.
      t.world.despawn(entity);
      t.ecsSource.sync(t.world).unwrap();
      expect(t.meshes.has(key)).toBe(false);
    });

  it('keeps instances that share one binding independent', () => {
    const t = setup('cloth');
    const a = t.spawn();
    const b = t.spawn();
    t.ecsSource.sync(t.world).unwrap();
    t.publish(
      a,
      t.fixture.rest.map((v, i) => (i % 3 === 2 ? v + 0.05 : v)),
      1,
    );
    t.ecsSource.sync(t.world).unwrap();
    const va = t.meshes.get(`ecs.deform:${Number(a)}`)?.vertices;
    const vb = t.meshes.get(`ecs.deform:${Number(b)}`)?.vertices;
    expect(va?.[2]).toBeCloseTo(0.05, 5);
    expect(vb?.[2]).toBeCloseTo(0, 5);
    expect(t.updates).toHaveLength(1);
  });

  it('falls back to the rest mesh, without failing other instances, when a binding does not match', () => {
    const t = setup('cloth');
    const good = t.spawn();
    const other = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    const otherHandle = t.assets.create(other).unwrap();
    const bad = t.spawn();
    t.world.set(bad, MeshFilter, { assetHandle: otherHandle }).unwrap();
    t.ecsSource.sync(t.world).unwrap();
    expect(t.ecsSource.deformation.rejectionOf(bad)).toBe('display-mesh-mismatch');
    expect(t.ecsSource.deformation.rejectionOf(good)).toBeUndefined();
    expect(t.meshes.has(`ecs.deform:${Number(good)}`)).toBe(true);
    expect(t.meshes.has(`ecs.deform:${Number(bad)}`)).toBe(false);
    expect([...(t.upsertMeshKeys.at(-1) ?? [])].sort()).toEqual(
      [`ecs.deform:${Number(good)}`, Number(otherHandle)].sort(),
    );
  });

  it('preserves explicit clothWeight: 0 on cloth shading model materials', () => {
    const t = setup('cloth');
    const leather = t.assets
      .create(
        Materials.surface({
          shadingModel: 'cloth',
          baseColor: [0.2, 0.12, 0.08, 1],
          roughness: 0.42,
          clothWeight: 0,
          sheenColor: [0.3, 0.2, 0.15],
          sheenRoughness: 0.4,
        }),
      )
      .unwrap();
    const entity = t.spawn();
    t.world.set(entity, MeshRenderer, { materials: [leather] }).unwrap();
    t.ecsSource.sync(t.world).unwrap();
    const synced = t.materials.get(Number(leather)) as { clothWeight?: number } | undefined;
    expect(synced?.clothWeight).toBe(0);
  });

  for (const kind of ['cloth', 'flesh'] as const)
    it(`${kind}: deforms vertex-colored display meshes while preserving encoded linear RGBA colors`, () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const c of [Transform, GlobalTransform, Cloth, Flesh, MeshFilter, MeshRenderer])
        world.components.register(c);
      const base = kind === 'cloth' ? clothFixture() : fleshFixture();
      const count = base.mesh.vertices.length / 12;
      const colors = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        colors[i * 4] = i % 2 === 0 ? 0.9 : 0.1;
        colors[i * 4 + 1] = 0.25;
        colors[i * 4 + 2] = i % 2 === 0 ? 0.1 : 0.85;
        colors[i * 4 + 3] = 0.75;
      }
      const coloredMesh = withVertexColors(base.mesh, colors).unwrap();
      const binding =
        kind === 'cloth'
          ? bakeClothSurface(
              'display',
              coloredMesh,
              base.rest,
              Array.from(base.mesh.indices ?? []),
            ).unwrap()
          : bakeFlesh('display', coloredMesh, base.rest, [0, 1, 2, 3]).unwrap();
      const meshHandle = assets.create(coloredMesh).unwrap();
      const bindingHandle = assets.create(binding).unwrap();
      const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
      const entity = world
        .spawn(
          { component: Transform, data: {} },
          { component: GlobalTransform, data: { world: identity } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [material] } },
          kind === 'cloth'
            ? { component: Cloth, data: { asset: bindingHandle as never } }
            : { component: Flesh, data: { asset: bindingHandle as never } },
        )
        .unwrap();
      const recording = createRecordingSource();
      const ecsSource = EcsSceneSource.create({
        createSceneSource: () => ok(recording.source),
      } as unknown as KernelStandardSceneRenderer).unwrap();

      ecsSource.sync(world).unwrap();
      const key = `ecs.deform:${Number(entity)}`;
      expect(ecsSource.deformation.rejectionOf(entity)).toBeUndefined();
      expect(recording.meshes.has(key)).toBe(true);
      const created = recording.meshes.get(key) as KernelStandardMeshInput;
      const restX = created.vertices[0] ?? 0;
      // Vertex 0 color slot: RGB = (0.9, 0.25, 0.1), alpha encoded as 3.0 + 0.75 = 3.75.
      expect(created.vertices[8]).toBeCloseTo(0.9, 4);
      expect(created.vertices[9]).toBeCloseTo(0.25, 4);
      expect(created.vertices[10]).toBeCloseTo(0.1, 4);
      expect(created.vertices[11]).toBeCloseTo(3.75, 4);

      const revision = assets.revision(bindingHandle).unwrap();
      const shifted = Float32Array.from(base.rest.map((v, i) => (i % 3 === 0 ? v + 0.12 : v)));
      if (kind === 'cloth') {
        world
          .set(entity, Cloth, { positions: shifted, poseRevision: revision, sequence: 1 })
          .unwrap();
      } else {
        world
          .set(entity, Flesh, { positions: shifted, poseRevision: revision, sequence: 1 })
          .unwrap();
      }
      ecsSource.sync(world).unwrap();
      expect(recording.updates).toHaveLength(1);
      expect(created.vertices[0]).toBeCloseTo(restX + 0.12, 4);
      // Vertex colors remain intact after deformation!
      expect(created.vertices[8]).toBeCloseTo(0.9, 4);
      expect(created.vertices[9]).toBeCloseTo(0.25, 4);
      expect(created.vertices[10]).toBeCloseTo(0.1, 4);
      expect(created.vertices[11]).toBeCloseTo(3.75, 4);
    });

  it('matches poseRevision against sourceRevisionOf for replicated split-worker assets', () => {
    const assets = new AssetRegistry();
    const table = createReceivedAssetTable({ assets });
    const fixture = clothFixture();
    // Simulate Render Worker receiving a Cloth asset whose Engine Worker source revision is 4
    // (while Render Worker's newly created local AssetRegistry revision starts at 1).
    table
      .accept({
        frame: 1,
        programs: [],
        retiredAssets: [],
        assetPatches: [],
        assets: [
          { handle: 501, revision: 1, value: fixture.mesh },
          { handle: 502, revision: 4, value: fixture.binding },
        ],
      })
      .unwrap();
    const localMesh = table.handles.get(501);
    const localBinding = table.handles.get(502);
    if (localMesh === undefined || localBinding === undefined) {
      throw new Error('expected replicated local handles');
    }
    expect(assets.revision(localBinding).unwrap()).toBe(1);
    expect(table.sourceRevisionOf(Number(localBinding))).toBe(4);

    const world = new World({ assets });
    for (const c of [Transform, GlobalTransform, Cloth, MeshFilter, MeshRenderer])
      world.components.register(c);
    const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: identity } },
        { component: MeshFilter, data: { assetHandle: localMesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Cloth, data: { asset: localBinding as never } },
      )
      .unwrap();
    const recording = createRecordingSource();
    const ecsSource = EcsSceneSource.create({
      createSceneSource: () => ok(recording.source),
    } as unknown as KernelStandardSceneRenderer).unwrap();

    ecsSource.sync(world).unwrap();
    const shifted = Float32Array.from(fixture.rest.map((v, i) => (i % 3 === 2 ? v + 0.2 : v)));
    world.set(entity, Cloth, { positions: shifted, poseRevision: 4, sequence: 1 }).unwrap();
    ecsSource.sync(world).unwrap();
    expect(recording.updates).toHaveLength(1);
    expect(recording.meshes.get(`ecs.deform:${Number(entity)}`)?.vertices[2]).toBeCloseTo(0.2, 4);
    table.dispose();
  });
});

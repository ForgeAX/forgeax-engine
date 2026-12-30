import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { withVertexColors } from '@forgeax/engine-geometry';
import {
  CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  encodeClusterLodBin,
  readClusterLodRasterBounds,
} from '@forgeax/engine-pack';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { Materials } from '@forgeax/engine-render-kernel';
import type { ClusterLodAssetTables } from '@forgeax/engine-shader/kernel-frame';
import { ok } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { EcsAssetBridge } from '../../bridge/asset-bridge';

it('publishes optional static raster bounds with the same cluster IDs through normal mesh upload', () => {
  const mesh = createCurvedIrregularBridgeMesh({ spanSegments: 32, crossSegments: 8 });
  const { asset, bytes } = buildClusterLod(mesh, { maxClusterTriangles: 64 }).unwrap();
  const extended = encodeClusterLodBin({
    ...asset,
    ...asset.header,
    flags: asset.header.flags | CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const tables: ClusterLodAssetTables[] = [];
  const bridge = new EcsAssetBridge({
    namespace: 'static-cluster-bounds',
    supportsScene4Bgl: true,
    supportsSplitVertexStreams: true,
    ensureMesh: () => ok(1),
    registerMeshClusterLod: (_key: number, t: ClusterLodAssetTables) => {
      tables.push(t);
      return { ok: true };
    },
  } as unknown as KernelSceneSource);
  for (const clusterLod of [extended, bytes]) {
    bridge.ensureMesh(world, assets.createOwned({ ...mesh, clusterLod }).unwrap());
  }
  expect(tables).toHaveLength(2);
  const [current, legacy] = tables;
  if (!current || !legacy) throw new Error('missing static cluster tables');
  expect(current.clustersBytes).toEqual(legacy.clustersBytes);
  expect(legacy.rasterBoundsBytes).toBeUndefined();
  const generated = asset.clusters.findIndex((c) => c.producer !== 0);
  const producer = asset.clusters[generated]?.producer;
  if (!producer) throw new Error('fixture must include a generated cluster');
  expect(readClusterLodRasterBounds(current, generated)?.lodSphere).toEqual(
    asset.groups[producer - 1]?.sphere,
  );
});

it('prepares a single colored cluster hierarchy and shares the expansion with a late ordinary draw', () => {
  const base = createCurvedIrregularBridgeMesh({ spanSegments: 32, crossSegments: 8 });
  const mesh = withVertexColors(base, new Float32Array(33 * 9 * 4).fill(1)).unwrap();
  const { bytes } = buildClusterLod(mesh, { maxClusterTriangles: 64 }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const active = new Map<number | string, ClusterLodAssetTables>();
  let reject = true;
  const removed: (number | string)[] = [];
  const bridge = new EcsAssetBridge({
    namespace: 'cluster-preparation',
    supportsScene4Bgl: true,
    supportsSplitVertexStreams: true,
    ensureMaterial: () => ok(1),
    registerCustomShader: () => ok(1),
    ensureMesh: () => ok(1),
    registerMeshClusterLod: (key: number | string, tables: ClusterLodAssetTables) => {
      if (reject) return { ok: false };
      active.set(key, tables);
      return ok(true);
    },
    removeMesh: (key: number | string) => {
      removed.push(key);
      active.delete(key);
    },
  } as unknown as KernelSceneSource);
  const handle = assets.createOwned({ ...mesh, clusterLod: bytes }).unwrap();
  const mat = assets
    .createOwned(
      Materials.standard({
        surfaceWgsl:
          'fn evaluate_surface(input: SurfaceInput) -> SurfaceData { return default_surface_data(input); }',
      }),
    )
    .unwrap();
  const key = Number(handle);
  expect(bridge.prepareMeshForMaterial(world, handle, mat)).toBe(false);
  expect(removed).toHaveLength(1);
  expect(active.size).toBe(0);
  expect(bridge.getMeshSyncStats().fullUploads).toBe(1);
  bridge.resetMeshSyncStats();
  reject = false;
  expect(bridge.prepareMeshForMaterial(world, handle, mat)).toBe(true);
  const drawn = bridge.resolveSubmeshMeshKey(world, key, key, Number(mat));
  expect(removed).toEqual([drawn]);
  expect(active.has(drawn)).toBe(true);
  expect(active.has(key)).toBe(false);
  expect(bridge.hasClusterLodMesh(key)).toBe(true);
  expect(bridge.getMeshSyncStats()).toMatchObject({ fullUploads: 1, companionFullUploads: 1 });
  const ordinary = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  reject = true;
  expect(bridge.prepareMeshForMaterial(world, handle, ordinary)).toBe(false);
  expect(removed).toEqual([drawn, key]);
  expect([...active.keys()]).toEqual([drawn]);
  expect(bridge.hasClusterLodMesh(key)).toBe(true);
  reject = false;
  expect(bridge.prepareMeshForMaterial(world, handle, ordinary)).toBe(true);
  expect(active.get(key)).toBe(active.get(drawn));
  expect(active.size).toBe(2);
  assets.replace(handle, mesh).unwrap();
  expect(bridge.prepareMeshForMaterial(world, handle, mat)).toBe(true);
  expect(active.size).toBe(0);
  expect(bridge.hasClusterLodMesh(key)).toBe(false);
  assets.dispose();
});

it('binds the hierarchy to the drawn color layout and retires it on a plain revision', () => {
  const base = createCurvedIrregularBridgeMesh({ spanSegments: 32, crossSegments: 8 });
  const colors = new Float32Array(33 * 9 * 4).fill(1);
  const mesh = withVertexColors(base, colors).unwrap();
  const { bytes } = buildClusterLod(mesh, { maxClusterTriangles: 64 }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const active = new Map<number | string, ClusterLodAssetTables>();
  let publications = 0;
  const bridge = new EcsAssetBridge({
    namespace: 'colored-clusters',
    supportsScene4Bgl: true,
    supportsSplitVertexStreams: true,
    ensureMesh: () => ok(1),
    registerMeshClusterLod: (key: number | string, tables: ClusterLodAssetTables) => {
      active.set(key, tables);
      publications++;
      return { ok: true };
    },
    unregisterMeshClusterLod: (key: number | string) => active.delete(key),
    removeMesh: (key: number | string) => active.delete(key),
  } as unknown as KernelSceneSource);
  const handle = assets.createOwned({ ...mesh, clusterLod: bytes }).unwrap();
  const key = Number(handle);
  const resolve = () => bridge.resolveSubmeshMeshKey(world, key, key, 0);
  bridge.ensureMesh(world, handle);
  expect(active.size).toBe(1);
  const drawn = resolve();
  expect(drawn).not.toBe(key);
  expect(active.get(drawn)).toBeDefined();
  expect(active.get(drawn)).toBe(active.get(key));
  expect(resolve()).toBe(drawn);
  expect(publications).toBe(2);

  assets.replace(handle, mesh).unwrap();
  bridge.ensureMesh(world, handle);
  expect(resolve()).not.toBe(drawn);
  expect(active.size).toBe(0);
  expect(publications).toBe(2);
});

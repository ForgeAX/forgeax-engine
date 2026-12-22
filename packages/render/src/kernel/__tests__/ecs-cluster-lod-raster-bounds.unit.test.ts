import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  encodeClusterLodBin,
  readClusterLodRasterBounds,
} from '@forgeax/engine-pack';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import type { ClusterLodAssetTables } from '@forgeax/engine-shader/kernel-srp';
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

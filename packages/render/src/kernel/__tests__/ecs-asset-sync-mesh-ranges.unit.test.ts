// Verifies end-to-end range delta propagation from AssetRegistry.writeRange through
// EcsAssetSync / EcsSceneSource to GPU buffer upload, including fallback conditions,
// Worker publication boundary bytes, two entities sharing one procedural mesh, and retirement.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
  KernelStandardMeshInput,
  KernelStandardSceneRenderer,
  KernelSurfaceMaterialInput,
} from '@forgeax/engine-render-kernel';
import { Materials } from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type Asset, type MeshAsset, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { publishAssetPatch } from '../../../../runtime/src/publication/asset-patch';
import { buildKernelVerticesFromMeshAsset, EcsAssetSync } from '../../bridge/asset-bridge';
import { EcsSceneBridge as EcsSceneSource } from '../../bridge/ecs-scene-bridge';
import { MeshFilter, MeshRenderer } from '../../components/index';

function buildGridMesh(cols: number, rows: number, withColor = false): MeshAsset {
  const count = cols * rows;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const tangent = new Float32Array(count * 4);
  const color = withColor ? new Float32Array(count * 4) : undefined;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      position[i * 3] = c / Math.max(1, cols - 1);
      position[i * 3 + 1] = r / Math.max(1, rows - 1);
      position[i * 3 + 2] = 0;
      normal[i * 3] = 0;
      normal[i * 3 + 1] = 0;
      normal[i * 3 + 2] = 1;
      uv[i * 2] = c / Math.max(1, cols - 1);
      uv[i * 2 + 1] = r / Math.max(1, rows - 1);
      tangent[i * 4] = 1;
      tangent[i * 4 + 1] = 0;
      tangent[i * 4 + 2] = 0;
      tangent[i * 4 + 3] = 1;
      if (color !== undefined) {
        color[i * 4] = 1;
        color[i * 4 + 1] = 0.5;
        color[i * 4 + 2] = 0.25;
        color[i * 4 + 3] = 1;
      }
    }
  }
  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      indices.push(a, a + 1, a + cols + 1, a, a + cols + 1, a + cols);
    }
  }
  const indexArray = count > 65535 ? Uint32Array.from(indices) : Uint16Array.from(indices);
  return createMeshBuilder({
    attributes: {
      position,
      normal,
      uv,
      tangent,
      ...(color === undefined ? {} : { color }),
    },
    indices: indexArray,
  })
    .build()
    .unwrap();
}

interface RecordingGpuMesh {
  vb: Uint8Array;
  ib: Uint8Array | undefined;
  boundsMin: readonly number[] | undefined;
  boundsMax: readonly number[] | undefined;
}

function createRecordingSceneSource(
  options: {
    readonly supportsSplitVertexStreams?: boolean;
    readonly supportsVertexRange?: boolean;
    readonly supportsIndexUpdate?: boolean;
  } = {},
) {
  const split = options.supportsSplitVertexStreams !== false;
  const meshes = new Map<string | number, RecordingGpuMesh>();
  const materials = new Set<string | number>();
  const ensureMeshCalls: { key: string | number; vbBytes: number; ibBytes: number }[] = [];
  const removeMeshCalls: (string | number)[] = [];
  const vertexFullCalls: { key: string | number; bytes: number }[] = [];
  const vertexRangeCalls: { key: string | number; byteOffset: number; byteLength: number }[] = [];
  const indexRangeCalls: { key: string | number; byteOffset: number; byteLength: number }[] = [];
  const upsertsPerSync: number[][] = [];
  let rejectUpdates = false;

  const source: Record<string, unknown> = {
    namespace: 'mesh-range-test',
    supportsScene4Bgl: true,
    supportsSplitVertexStreams: split,
    ensureMesh: (input: KernelStandardMeshInput) => {
      const verts =
        split && input.splitVertexData !== undefined ? input.splitVertexData : input.vertices;
      const vb = new Uint8Array(verts.buffer, verts.byteOffset, verts.byteLength).slice();
      const ib =
        input.indices !== undefined
          ? new Uint8Array(
              input.indices.buffer,
              input.indices.byteOffset,
              input.indices.byteLength,
            ).slice()
          : undefined;
      meshes.set(input.key, {
        vb,
        ib,
        boundsMin: input.boundsMin,
        boundsMax: input.boundsMax,
      });
      ensureMeshCalls.push({
        key: input.key,
        vbBytes: vb.byteLength,
        ibBytes: ib?.byteLength ?? 0,
      });
      return ok(1 as never);
    },
    removeMesh: (key: string | number) => {
      meshes.delete(key);
      removeMeshCalls.push(key);
    },
    updateMeshVertices: (
      key: string | number,
      vertices: Float32Array,
      bounds?: { readonly boundsMin: readonly number[]; readonly boundsMax: readonly number[] },
    ) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined) return ok(false);
      const src = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
      if (src.byteLength !== rec.vb.byteLength) return ok(false);
      rec.vb.set(src, 0);
      if (bounds !== undefined) {
        rec.boundsMin = bounds.boundsMin;
        rec.boundsMax = bounds.boundsMax;
      }
      vertexFullCalls.push({ key, bytes: src.byteLength });
      return ok(true);
    },
    setMeshBounds: (
      key: string | number,
      boundsMin: readonly number[],
      boundsMax: readonly number[],
    ) => {
      const rec = meshes.get(key);
      if (rec !== undefined) {
        rec.boundsMin = boundsMin;
        rec.boundsMax = boundsMax;
      }
    },
    ensureMaterial: (input: KernelSurfaceMaterialInput) => {
      materials.add(input.key);
      return ok(1 as never);
    },
    removeMaterial: (key: string | number) => {
      materials.delete(key);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      upsertsPerSync.push((input.upserts ?? []).map((u) => u.entityId));
      return ok({
        hasTransparent: false,
        upserts: input.upserts?.length ?? 0,
        dirtyTransforms: input.dirtyTransformCount ?? 0,
        removed: input.removedEntityIds?.length ?? 0,
      });
    },
    dispose: () => {},
  };

  if (options.supportsVertexRange === true) {
    source.updateMeshVertexRange = (
      key: string | number,
      byteOffset: number,
      bytes: Uint8Array,
      bounds?: { readonly boundsMin: readonly number[]; readonly boundsMax: readonly number[] },
    ) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined) return ok(false);
      if (byteOffset < 0 || byteOffset + bytes.byteLength > rec.vb.byteLength) return ok(false);
      rec.vb.set(bytes, byteOffset);
      if (bounds !== undefined) {
        rec.boundsMin = bounds.boundsMin;
        rec.boundsMax = bounds.boundsMax;
      }
      vertexRangeCalls.push({ key, byteOffset, byteLength: bytes.byteLength });
      return ok(true);
    };
  }

  if (options.supportsIndexUpdate === true) {
    source.updateMeshIndices = (key: string | number, indexBytes: Uint8Array, byteOffset = 0) => {
      const rec = meshes.get(key);
      if (rejectUpdates || rec === undefined || rec.ib === undefined) return ok(false);
      const copyLen = Math.min(indexBytes.byteLength, rec.ib.byteLength - byteOffset);
      if (byteOffset < 0 || copyLen < 0) return ok(false);
      rec.ib.set(indexBytes.subarray(0, copyLen), byteOffset);
      indexRangeCalls.push({ key, byteOffset, byteLength: indexBytes.byteLength });
      return ok(true);
    };
  }

  return {
    source: source as unknown as KernelSceneSource,
    meshes,
    ensureMeshCalls,
    removeMeshCalls,
    vertexFullCalls,
    vertexRangeCalls,
    indexRangeCalls,
    upsertsPerSync,
    setRejectUpdates(flag: boolean) {
      rejectUpdates = flag;
    },
  };
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createTwoEntityScene(
  mesh: MeshAsset,
  sourceOptions?: Parameters<typeof createRecordingSceneSource>[0],
) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  for (const c of [Transform, GlobalTransform, MeshFilter, MeshRenderer])
    world.components.register(c);
  const meshHandle = assets.createOwned(mesh).unwrap();
  const materialHandle = assets
    .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] }))
    .unwrap();
  const entityA = world
    .spawn(
      { component: Transform, data: {} },
      { component: GlobalTransform, data: { world: IDENTITY } },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [materialHandle] } },
    )
    .unwrap();
  const entityB = world
    .spawn(
      { component: Transform, data: {} },
      { component: GlobalTransform, data: { world: IDENTITY } },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: [materialHandle] } },
    )
    .unwrap();
  const rec = createRecordingSceneSource(sourceOptions);
  const ecsSource = EcsSceneSource.create({
    createSceneSource: () => ok(rec.source),
  } as unknown as KernelStandardSceneRenderer).unwrap();
  return { assets, world, meshHandle, materialHandle, entityA, entityB, ecsSource, rec };
}

describe('EcsAssetSync incremental mesh range propagation', () => {
  it('uploads only touched stream byte ranges on single and disjoint edits and stays bit-exact with full packing', () => {
    const mesh = buildGridMesh(20, 20); // 400 vertices (19,200 B VB, 4,332 B IB)
    const { assets, world, meshHandle, ecsSource, rec } = createTwoEntityScene(mesh, {
      supportsSplitVertexStreams: true,
      supportsVertexRange: true,
      supportsIndexUpdate: true,
    });
    try {
      // Frame 1: initial full upload, both sharing entities upserted once.
      ecsSource.sync(world).unwrap();
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.ensureMeshCalls[0]?.vbBytes).toBe(400 * 48);
      const initialUpserts = rec.upsertsPerSync.at(-1) ?? [];
      expect(initialUpserts).toHaveLength(2);
      const [idA, idB] = initialUpserts;
      expect(idA).not.toBe(idB);

      // Frame 2: no-edit frame incurs zero packing, zero uploads, zero entity upserts.
      ecsSource.sync(world).unwrap();
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.vertexFullCalls).toHaveLength(0);
      expect(rec.upsertsPerSync.at(-1)).toEqual([]);

      // Frame 3: single-vertex in-bounds position edit (12 B out of 19,200 B).
      assets
        .writeRange(meshHandle, {
          attribute: 'position',
          first: 10,
          values: Float32Array.of(0.5, 0.5, 0.0),
        })
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 10 * 12, byteLength: 12 },
      ]);
      // Bounds stayed inside [0..1, 0..1, 0..0], so zero entity re-upserts are needed.
      expect(rec.upsertsPerSync.at(-1)).toEqual([]);

      // Frame 4: disjoint multi-region edit (2 positions at v=2..3, 3 positions at v=200..202,
      // and 2 normals at v=50..51) expanding bounds -> updates ONLY Stream 0 (2 ranges) + Stream 1 (1 range)
      // and re-upserts BOTH entities sharing the mesh so their culling AABBs expand.
      rec.vertexRangeCalls.length = 0;
      assets
        .writeRange(meshHandle, [
          {
            attribute: 'position',
            first: 2,
            values: Float32Array.of(0.1, 0.2, 2.5, 0.2, 0.2, 2.5),
          },
          {
            attribute: 'position',
            first: 200,
            values: Float32Array.of(4.0, 0.5, 0.0, 4.1, 0.5, 0.0, 4.2, 0.5, 0.0),
          },
          {
            attribute: 'normal',
            first: 50,
            values: Float32Array.of(0, 1, 0, 1, 0, 0),
          },
        ])
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.ensureMeshCalls).toHaveLength(1);
      expect(rec.vertexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 2 * 12, byteLength: 2 * 12 },
        { key: Number(meshHandle), byteOffset: 200 * 12, byteLength: 3 * 12 },
        { key: Number(meshHandle), byteOffset: 400 * 12 + 50 * 28, byteLength: 2 * 28 },
      ]);
      // Total uploaded bytes: 24 + 36 + 56 = 116 B vs 19,200 B full VB (0.6%!)
      expect((rec.upsertsPerSync.at(-1) ?? []).slice().sort()).toEqual(
        initialUpserts.slice().sort(),
      );
      expect(ecsSource.getMeshLocalAabb(Number(meshHandle))).toEqual(
        Float32Array.of(0, 0, 0, 4.2, 1, 2.5),
      );

      // Verify GPU vertex buffer matches a fresh full pack bit-for-bit!
      const fresh = buildKernelVerticesFromMeshAsset(assets.read(meshHandle).unwrap(), 'uv', {
        includeSplitStreams: true,
      });
      const expectedBytes = new Uint8Array(
        (fresh.splitVertexData as Float32Array).buffer,
        (fresh.splitVertexData as Float32Array).byteOffset,
        (fresh.splitVertexData as Float32Array).byteLength,
      );
      expect(rec.meshes.get(Number(meshHandle))?.vb).toEqual(expectedBytes);

      // Frame 5: index-only range edit uploads ONLY the 4-byte-aligned index slice and 0 vertex bytes.
      rec.vertexRangeCalls.length = 0;
      assets.writeRange(meshHandle, { first: 6, indices: Uint16Array.of(0, 2, 1) }).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.indexRangeCalls).toEqual([
        { key: Number(meshHandle), byteOffset: 12, byteLength: 8 },
      ]);
    } finally {
      ecsSource.dispose();
      assets.dispose();
    }
  });

  it('repacks only touched ranges in place on standard updateMeshVertices sources and coalesces dense edits', () => {
    const mesh = buildGridMesh(16, 16); // 256 vertices = 12,288 B VB
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(mesh).unwrap();
    const rec = createRecordingSceneSource({
      supportsSplitVertexStreams: true,
      supportsVertexRange: false,
      supportsIndexUpdate: false,
    });
    const sync = new EcsAssetSync(rec.source);
    try {
      // Initial upload.
      expect(sync.ensureMesh(world, handle)).toBe(false);
      sync.resetMeshSyncStats();

      // Sparse single-vertex edit: repacks ONLY 12 bytes in Stream 0, reuses GPU VB via updateMeshVertices,
      // ZERO removeMesh and ZERO IB upload!
      assets
        .writeRange(handle, {
          attribute: 'position',
          first: 5,
          values: Float32Array.of(0.5, 0.5, 0),
        })
        .unwrap();
      sync.syncTrackedRevisions(world);
      const sparseStats = sync.getMeshSyncStats();
      expect(sparseStats.incrementalUpdates).toBe(1);
      expect(sparseStats.fullUploads).toBe(0);
      expect(sparseStats.packedVertexBytes).toBe(12);
      expect(sparseStats.uploadedVertexBytes).toBe(256 * 48);
      expect(sparseStats.uploadedIndexBytes).toBe(0);
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(rec.vertexFullCalls).toHaveLength(1);

      // Dense edit (all 256 vertices): stays in place (no removeMesh, no IB upload) and marks dense-edit.
      sync.resetMeshSyncStats();
      const allPos = new Float32Array(256 * 3);
      for (let i = 0; i < 256; i++) {
        allPos[i * 3] = (i % 16) / 15;
        allPos[i * 3 + 1] = Math.floor(i / 16) / 15;
        allPos[i * 3 + 2] = 0.25;
      }
      assets.writeRange(handle, { attribute: 'position', first: 0, values: allPos }).unwrap();
      sync.syncTrackedRevisions(world);
      expect(rec.removeMeshCalls).toHaveLength(0);
      expect(sync.getMeshSyncStats().incrementalUpdates).toBe(1);
      expect(sync.getMeshSyncStats().packedVertexBytes).toBe(256 * 12);

      // Index edit when updateMeshIndices is unsupported falls back cleanly to full ensureMesh.
      sync.resetMeshSyncStats();
      assets.writeRange(handle, { first: 0, indices: Uint16Array.of(0, 2, 1) }).unwrap();
      sync.syncTrackedRevisions(world);
      expect(sync.getMeshSyncStats().fullUploads).toBe(1);
      expect(sync.getMeshSyncStats().lastFallbackReason).toBe('index-update-unsupported');
      expect(rec.removeMeshCalls).toHaveLength(1);
    } finally {
      sync.clear();
      assets.dispose();
    }
  });

  it('falls back cleanly on topology/layout change, rejected updates (device recovery), atomic invalid edits, and handle release', () => {
    const mesh = buildGridMesh(8, 8);
    const { assets, world, meshHandle, entityA, entityB, ecsSource, rec } = createTwoEntityScene(
      mesh,
      {
        supportsSplitVertexStreams: true,
        supportsVertexRange: true,
        supportsIndexUpdate: true,
      },
    );
    try {
      ecsSource.sync(world).unwrap();
      const beforeVb = rec.meshes.get(Number(meshHandle))?.vb.slice();

      // Failed multi-range edit is strictly atomic: GPU buffer stays at last accepted revision.
      const invalid = assets.writeRange(meshHandle, [
        { attribute: 'position', first: 0, values: Float32Array.of(9, 9, 9) },
        { attribute: 'position', first: 999, values: Float32Array.of(1, 2, 3) },
      ]);
      expect(invalid.ok).toBe(false);
      ecsSource.sync(world).unwrap();
      expect(rec.vertexRangeCalls).toHaveLength(0);
      expect(rec.meshes.get(Number(meshHandle))?.vb).toEqual(beforeVb);

      // Simulated device recovery / rejected in-place write heals via full ensureMesh.
      rec.setRejectUpdates(true);
      assets
        .writeRange(meshHandle, {
          attribute: 'position',
          first: 1,
          values: Float32Array.of(0.5, 0.5, 1.0),
        })
        .unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(1);
      expect(rec.ensureMeshCalls).toHaveLength(2);
      rec.setRejectUpdates(false);

      // Topology & layout change (different vertex count + added vertex color stream) falls back cleanly.
      const nextMesh = buildGridMesh(10, 10, true);
      assets.replace(meshHandle, nextMesh).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.removeMeshCalls).toHaveLength(2);
      expect(rec.ensureMeshCalls).toHaveLength(3);
      expect(rec.ensureMeshCalls[2]?.vbBytes).toBe(100 * 64); // 48B base + 16B color stream

      // Release caller grant while entities still read the mesh: GPU and CPU storage stay alive
      // until the last reader (entityB) retires, then both release cleanly.
      assets.release(meshHandle).unwrap();
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(true);
      world.despawn(entityA);
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(true);
      world.despawn(entityB);
      ecsSource.sync(world).unwrap();
      expect(rec.meshes.has(Number(meshHandle))).toBe(false);
      expect(rec.removeMeshCalls).toHaveLength(3);
      expect(
        assets.writeRange(meshHandle, {
          attribute: 'position',
          first: 0,
          values: Float32Array.of(1, 2, 3),
        }).ok,
      ).toBe(false);
    } finally {
      ecsSource.dispose();
      assets.dispose();
    }
  });

  it('measures exact bytes across validation, Worker boundary (publishAssetPatch), packing, and upload on a 10,000-vertex mesh', () => {
    const mesh = buildGridMesh(100, 100); // 10,000 vertices = 480,000 B VB + 117,612 B IB
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.createOwned(mesh).unwrap();
    const workerObserver = assets.observe().unwrap();
    const rec = createRecordingSceneSource({
      supportsSplitVertexStreams: true,
      supportsVertexRange: true,
      supportsIndexUpdate: true,
    });
    const sync = new EcsAssetSync(rec.source);
    try {
      sync.ensureMesh(world, handle);
      const initialStats = sync.getMeshSyncStats();
      expect(initialStats.uploadedVertexBytes).toBe(480_000);
      expect(initialStats.uploadedIndexBytes).toBe(mesh.indices?.byteLength);
      workerObserver.read().unwrap().accept();

      // Single 1-vertex edit (12 B out of 480,000 B):
      sync.resetMeshSyncStats();
      const t0 = performance.now();
      assets
        .writeRange(handle, {
          attribute: 'position',
          first: 1234,
          values: Float32Array.of(0.5, 0.5, 0.1),
        })
        .unwrap();
      const workerBatch = workerObserver.read().unwrap();
      const firstChange = workerBatch.changes[0];
      if (firstChange === undefined) throw new Error('expected observed mesh range change');
      const patch = publishAssetPatch(assets.read(handle).unwrap() as Asset, firstChange, 1);
      workerBatch.accept();
      sync.syncTrackedRevisions(world);
      const incrementalMs = performance.now() - t0;

      const workerCopiedBytes = patch?.ranges.reduce((sum, r) => sum + r.bytes.byteLength, 0) ?? -1;
      const incStats = sync.getMeshSyncStats();

      // Measure baseline full-mesh repack for comparison:
      const liveAsset = assets.read(handle).unwrap();
      const t1 = performance.now();
      const fullBuilt = buildKernelVerticesFromMeshAsset(liveAsset, 'uv', {
        includeSplitStreams: true,
      });
      const fullPackMs = performance.now() - t1;

      expect(workerCopiedBytes).toBe(12);
      expect(incStats.packedVertexBytes).toBe(12);
      expect(incStats.uploadedVertexBytes).toBe(12);
      expect(incStats.uploadedIndexBytes).toBe(0);
      expect(fullBuilt.splitVertexData?.byteLength).toBe(480_000);
      expect(incrementalMs).toBeGreaterThanOrEqual(0);
      expect(fullPackMs).toBeGreaterThanOrEqual(0);
    } finally {
      workerObserver.dispose();
      sync.clear();
      assets.dispose();
    }
  });
});

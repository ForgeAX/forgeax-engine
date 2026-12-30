import { describe, expect, it, vi } from 'vitest';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../../kernel-primitives.js';
import { ok } from '../../kernel-primitives.js';
import { OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE } from '../../scene-delta.js';
import { ClusterLodController } from '../cluster-lod-controller.js';
import {
  CLUSTER_LOD_COUNTERS_STRIDE_BYTES,
  CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES,
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
  type ClusterLodAssetTables,
} from '../cluster-lod-types.js';

function makeMinimalTables(): ClusterLodAssetTables {
  // Single cluster, 0 groups, 1 triangle (3 vertices)
  const clustersBytes = new Uint8Array(32);
  const clDv = new DataView(clustersBytes.buffer);
  clDv.setUint32(0, 0, true); // producer = 0 (finest)
  clDv.setUint32(4, 1, true); // consumer = beyondRoot (groupCount + 1 = 1)
  clDv.setUint32(8, 0, true); // firstIndex = 0
  clDv.setUint32(12, 3, true); // indexCount = 3
  clDv.setFloat32(16, 0, true);
  clDv.setFloat32(20, 0, true);
  clDv.setFloat32(24, 0, true);
  clDv.setFloat32(28, 1, true);
  return {
    generation: 1,
    groupCount: 0,
    levelCount: 0,
    clusterCount: 1,
    inputCount: 0,
    vertexCount: 3,
    groupsBytes: new Uint8Array(0),
    levelsBytes: new Uint8Array(0),
    clustersBytes,
    inputsBytes: new Uint8Array(0),
    indices: new Uint32Array([0, 1, 2]),
    fallbackIndices: new Uint32Array([0, 1, 2]),
  };
}

function createFakeKernelAndAssets(options?: {
  readonly passTimings?: ReadonlyArray<{ readonly label: string; readonly gpuMs: number }>;
  readonly countersByBuffer?: Map<number, Uint8Array>;
}) {
  let nextBufId = 100;
  let nextShaderId = 10;
  const createdBuffers = new Map<number, { size: number; label: string; uploaded: number }>();
  const destroyedBuffers: number[] = [];

  const kernel = {
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxStorageBufferBindingSize: 64 * 1024 * 1024,
      maxBufferSize: 64 * 1024 * 1024,
    }),
    ...(options?.passTimings !== undefined ? { lastPassTimings: () => options.passTimings } : {}),
  } as unknown as RenderKernelExecutionTarget;

  const assets = {
    createBuffer: (desc: { size: number; usage: number; label?: string }, initial?: Uint8Array) => {
      const id = nextBufId++ as BufferId;
      createdBuffers.set(id, {
        size: desc.size,
        label: desc.label ?? '',
        uploaded: initial?.byteLength ?? 0,
      });
      return ok(id);
    },
    destroyBuffer: (id: BufferId) => {
      destroyedBuffers.push(id);
    },
    writeBuffer: () => ok(undefined),
    registerShaderProgram: () => ok(nextShaderId++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    readBuffer: async (id: BufferId, size: number) => {
      const data = options?.countersByBuffer?.get(id);
      if (data !== undefined) return data.subarray(0, size);
      return new Uint8Array(size);
    },
  } as unknown as KernelAssetApi;

  return { kernel, assets, createdBuffers, destroyedBuffers };
}

describe('ClusterLodController 1A diagnostics & opt-in GPU readback semantics', () => {
  it('incurs zero allocations and leaves diagnostics undefined when disabled', () => {
    const { kernel, assets, createdBuffers } = createFakeKernelAndAssets();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    ctrl.beginFrame(false);
    const plan = ctrl.prepareView(
      {
        enabled: false,
        emitDebugMeta: false,
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: new Float32Array(16),
          camWorldOrigin: [0, 0, 5],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1280,
          viewportHeight: 720,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 0xffff_ffff,
        rowToObjectId: [],
        resolveObject: () => undefined,
        meshesById: new Map(),
        materialsById: new Map(),
        materialMetaById: new Map(),
      },
      true,
    );
    ctrl.endFrame();
    expect(plan.active).toBe(false);
    expect(ctrl.diagnostics).toBeUndefined();
    expect(createdBuffers.size).toBe(0);
  });

  function batchFixture(hierarchy = false) {
    const { kernel, assets, createdBuffers, destroyedBuffers } = createFakeKernelAndAssets();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshId = 1 as MeshId;
    const matId = 2 as MaterialId;
    ctrl.registerAsset(meshId, makeMinimalTables());
    const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const prepareView = (count: number, cap: number, emitDebugMeta: boolean) => {
      ctrl.beginFrame(true);
      const plan = ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta,
          gpuTraversalMode: hierarchy ? 'hierarchy-frustum' : 'flat',
          // Exercise the full tier without uploading a large source mesh.
          tierSafetyMultiplier: CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
          outputCapacityOverride: cap,
          view: {
            viewKey: 'main',
            isShadow: false,
            viewProjMatrix: world.slice(),
            camWorldOrigin: [0, 0, 5],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1024,
            viewportHeight: 1024,
            near: 0.1,
            isOrthographic: false,
          },
          layerMask: 1,
          rowToObjectId: Array.from({ length: count }, (_, i) => i + 1),
          resolveObject: (objectId) => ({
            objectId,
            meshId,
            materialId: matId,
            queue: CLUSTER_LOD_OPAQUE_QUEUE,
            objFlags: OBJ_FLAG_VISIBLE,
            layerMask: 1,
            skinned: false,
            submeshStart: 0,
            world,
            offset: 0,
            localBoundsMin: [-1, -1, -1],
            localBoundsMax: [1, 1, 1],
          }),
          meshesById: new Map([
            [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
          ]) as never,
          materialsById: new Map([
            [
              matId,
              {
                materialId: matId,
                transparent: false,
                masked: false,
                canDiscard: false,
                input: {},
              },
            ],
          ]) as never,
          materialMetaById: new Map([
            [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
          ]) as never,
        },
        true,
      );
      ctrl.endFrame();
      return plan;
    };
    const prepare = (count: number, cap: number, emitDebugMeta: boolean) => {
      const plan = prepareView(count, cap, emitDebugMeta);
      const batch = plan.dispatches[0];
      if (!batch) throw Error('Missing dispatch');
      expect(batch.batchSize).toBe(count);
      return batch;
    };
    return { ctrl, assets, prepare, prepareView, createdBuffers, destroyedBuffers };
  }

  it('allocates GPU-written decision and visibility ranges without host seeds and reuses them', () => {
    const { ctrl, assets, prepare } = batchFixture(true);
    const create = vi.spyOn(assets, 'createBuffer');
    const first = prepare(3, 1024, false);
    const smaller = prepare(2, 1024, false);
    expect(smaller.decisionsBuffer).toBe(first.decisionsBuffer);
    expect(smaller.hierarchyTraverse?.visibleRecordsBuffer).toBe(
      first.hierarchyTraverse?.visibleRecordsBuffer,
    );
    const grown = prepare(4, 1024, false);
    expect(grown.decisionsBuffer).not.toBe(first.decisionsBuffer);
    for (const label of ['batch-decisions', 'batch-visible-records', 'batch-draw-pairs']) {
      const calls = create.mock.calls.filter(([desc]) =>
        desc.label?.startsWith(`cluster-lod.${label}.`),
      );
      expect(calls).toHaveLength(2);
      for (const [desc, seed] of calls) {
        expect(desc.size).toBeGreaterThan(0);
        if (label === 'batch-draw-pairs') expect(seed?.byteLength).toBe(desc.size);
        else expect(seed).toBeUndefined();
      }
    }
    ctrl.dispose();
  });

  it.each([
    false,
    true,
  ])('bounds replacement buffers when capacity grows and stride shrinks (debug %s)', (debug) => {
    const { ctrl, prepare, createdBuffers, destroyedBuffers } = batchFixture();
    ctrl.beginBatch();
    const first = prepare(2, 5_995_242, debug);
    const grown = prepare(4, 1_791_696, debug);
    const restored = prepare(2, 5_995_242, debug);
    ctrl.endBatch(true);
    for (const [batch, stride] of [
      [first, 5_995_392],
      [grown, 1_791_744],
      [restored, 5_995_392],
    ] as const) {
      expect(createdBuffers.get(batch.outputIndexBuffer)?.size).toBe(batch.batchSize * stride * 4);
      expect(createdBuffers.get(batch.outputIndexBuffer)?.uploaded).toBe(0);
      expect(createdBuffers.get(batch.asset.sourceIndicesBuffer)?.uploaded).toBeGreaterThan(0);
      expect(createdBuffers.get(batch.asset.fallbackIndexBuffer)?.uploaded).toBeGreaterThan(0);
      expect(batch.outputStrideU32).toBe(stride);
      expect(destroyedBuffers).not.toContain(batch.outputIndexBuffer);
    }
    for (const b of createdBuffers.values()) expect(b.size).toBeLessThanOrEqual(64 * 1024 * 1024);
    ctrl.beginFrame(true);
    for (const batch of [first, grown]) {
      expect(destroyedBuffers.filter((id) => id === batch.outputIndexBuffer)).toHaveLength(1);
    }
    expect(destroyedBuffers).not.toContain(restored.outputIndexBuffer);
    ctrl.endFrame();
    ctrl.dispose();
  });

  it.each([
    4_194_304, 4_194_305, 4_410_022,
  ])('keeps the same fourth-tier main draw with debug metadata at %i triangles', (triangles) => {
    const { ctrl, prepare, createdBuffers } = batchFixture();
    const cap = triangles * 3;
    const original = prepare(1, cap, false);
    const debug = prepare(1, cap, true);
    const restored = prepare(1, cap, false);
    expect(original.tierIndex).toBe(3);
    expect(debug.emitDebugMeta).toBe(true);
    for (const batch of [debug, restored]) {
      expect(batch.batchKey).toBe(original.batchKey);
      expect(batch.tierIndex).toBe(original.tierIndex);
      expect(batch.outputIndexBuffer).toBe(original.outputIndexBuffer);
      expect(batch.drawPairsBuffer).toBe(original.drawPairsBuffer);
      expect(batch.outputStrideU32).toBe(Math.ceil(triangles / 64) * 192);
    }
    expect(debug.debugTriStride * 3).toBe(original.outputStrideU32);
    expect(createdBuffers.get(debug.debugBufferForEmit)?.size).toBe(original.outputStrideU32 * 4);
    expect(restored.emitDebugMeta).toBe(false);
    ctrl.dispose();
  });

  it('still rejects a fourth-tier index slot beyond the hard limit with or without debug IDs', () => {
    const { ctrl, prepareView } = batchFixture();
    for (const debug of [false, true]) {
      const plan = prepareView(1, 5_592_406 * 3, debug);
      expect(plan.dispatches).toHaveLength(0);
      expect(plan.failedObjectIds).toContain(1);
    }
    ctrl.dispose();
  });

  it('bounds lazy debug allocation across all retained slots', () => {
    const { ctrl, prepare, createdBuffers } = batchFixture();
    prepare(4, 3_375_000, false);
    const batch = prepare(3, 3_375_000, true);
    expect(createdBuffers.get(batch.debugBufferForEmit)?.size).toBe(
      4 * batch.debugTriStride * CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES,
    );
    ctrl.dispose();
  });

  it('reuses only submitted orthographic cuts and resets on any selection input or asset change', () => {
    const { kernel, assets } = createFakeKernelAndAssets();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshId = 1 as MeshId;
    const matId = 2 as MaterialId;
    ctrl.registerAsset(meshId, makeMinimalTables());
    const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const prepare = (
      cap = 4,
      ortho = true,
      optIn = true,
      mode: 'direct' | 'batch' | 'window' = 'direct',
    ) => {
      if (mode === 'batch') ctrl.beginBatch();
      ctrl.beginFrame(true);
      const plan = ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta: false,
          reuseShadowCuts: optIn,
          outputCapacityOverride: cap,
          view: {
            viewKey: 'csm-0',
            isShadow: true,
            viewProjMatrix: world.slice(),
            camWorldOrigin: [0, 0, 5],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1024,
            viewportHeight: 1024,
            near: 0.1,
            isOrthographic: ortho,
            orthographicCutOnly: mode === 'window',
          },
          layerMask: 1,
          rowToObjectId: [42],
          resolveObject: (objectId) => ({
            objectId,
            meshId,
            materialId: matId,
            queue: CLUSTER_LOD_OPAQUE_QUEUE,
            objFlags: OBJ_FLAG_VISIBLE,
            layerMask: 1,
            skinned: false,
            submeshStart: 0,
            world,
            offset: 0,
            localBoundsMin: [-1, -1, -1],
            localBoundsMax: [1, 1, 1],
          }),
          meshesById: new Map([
            [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
          ]) as never,
          materialsById: new Map([
            [
              matId,
              {
                materialId: matId,
                transparent: false,
                masked: false,
                canDiscard: false,
                input: {},
              },
            ],
          ]) as never,
          materialMetaById: new Map([
            [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
          ]) as never,
        },
        true,
      );
      ctrl.endFrame();
      const batch = plan.dispatches[0];
      if (!batch) throw Error('Missing shadow dispatch');
      if (mode === 'window') {
        expect(batch.orthographicErrorsBuffer).toBeGreaterThan(0);
        expect(batch.drawPairsBuffer).toBe(0);
        expect(ctrl.activePlans).toHaveLength(0);
      } else {
        expect(plan.diagnostics.indexCopyBytes).toBe(batch.reuseSelection ? 0 : 12);
      }
      return batch;
    };
    const encode = (batch: ReturnType<typeof prepare>) => {
      expect(batch.reuseSelection).toBe(false);
      if (!batch.shadowCut) throw Error('Missing cache entry');
      batch.shadowCut.status = 'encoded';
    };
    encode(prepare());
    // A failed submission must not publish the prepared key.
    encode(prepare());
    ctrl.commitSubmittedShadowCuts();
    world[12] = 3;
    expect(prepare().reuseSelection).toBe(true);
    world[0] = world[5] = world[10] = 2;
    encode(prepare());
    ctrl.commitSubmittedShadowCuts();
    encode(prepare(6, true, true, 'batch'));
    ctrl.commitSubmittedShadowCuts();
    ctrl.endBatch(false);
    encode(prepare(6, true, true, 'batch'));
    ctrl.commitSubmittedShadowCuts();
    ctrl.endBatch(true);
    expect(prepare(6).reuseSelection).toBe(true);
    // Window consumers own emission and need fresh per-view inputs even on a matching cut.
    const windowBatch = prepare(6, true, true, 'window');
    expect(windowBatch.shadowCut).toBeUndefined();
    expect(windowBatch.reuseSelection).toBe(false);
    encode(prepare(6));
    expect(prepare(6, false).shadowCut).toBeUndefined();
    expect(prepare(6, true, false).shadowCut).toBeUndefined();
    encode(prepare(6));
    ctrl.commitSubmittedShadowCuts();
    ctrl.registerAsset(meshId, { ...makeMinimalTables(), generation: 2 });
    encode(prepare(6));
    ctrl.dispose();
  });

  it('separates staticAssetBufferBytes, dynamic buffers, counterSource, and gpuTimingAvailable', async () => {
    const countersByBuffer = new Map<number, Uint8Array>();
    const { kernel, assets } = createFakeKernelAndAssets({
      countersByBuffer,
    });
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshId = 1 as MeshId;
    const matId = 2 as MaterialId;
    const reg = ctrl.registerAsset(meshId, makeMinimalTables());
    expect(reg.ok).toBe(true);

    const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]);
    const meshesById = new Map([
      [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
    ]);
    const materialsById = new Map([
      [
        matId,
        { materialId: matId, transparent: false, masked: false, canDiscard: false, input: {} },
      ],
    ]);
    const materialMetaById = new Map([
      [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
    ]);

    ctrl.beginFrame(true);
    const plan = ctrl.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: vp,
          camWorldOrigin: [0, 0, 5],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1280,
          viewportHeight: 720,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 0xffff_ffff,
        rowToObjectId: [42, 43, 44],
        resolveObject: (id) =>
          id === 42 || id === 43 || id === 44
            ? {
                objectId: id,
                meshId,
                materialId: matId,
                queue: CLUSTER_LOD_OPAQUE_QUEUE,
                objFlags: OBJ_FLAG_VISIBLE | (id === 43 ? OBJ_FLAG_FRUSTUM_CULLED : 0),
                layerMask: id === 44 ? 0 : 1,
                skinned: false,
                submeshStart: 0,
                world,
                offset: 0,
                localBoundsMin: [99, -1, -5],
                localBoundsMax: [101, 1, -4],
              }
            : undefined,
        meshesById: meshesById as never,
        materialsById: materialsById as never,
        materialMetaById: materialMetaById as never,
      },
      true,
    );
    ctrl.endFrame();

    const diag = ctrl.diagnostics;
    expect(diag).toBeDefined();
    expect(diag?.counterSource).toBe('cpu-estimate');
    expect(diag?.gpuTimingAvailable).toBe(false);
    expect(diag?.gpuSelectMs).toBe(0);
    expect(diag?.staticAssetBufferBytes).toBeGreaterThan(0);
    expect(diag?.activeDynamicBufferBytes).toBeGreaterThan(0);
    // Only the eligible row rejected by this view's frustum can be skipped in velocity.
    // A layer rejection and a row with frustum culling disabled have different ownership.
    expect(plan.frustumCulledObjectIds).toEqual([43]);
    expect(plan.draws.map((d) => d.objectId)).toEqual([42]);
    expect(plan.dispatches).toHaveLength(1);

    // Seed synthetic GPU counters & draw pairs for opt-in readback decoding test
    const dispatch = plan.dispatches[0];
    if (dispatch === undefined) throw new Error('expected dispatch');
    const cntRaw = new Uint8Array(CLUSTER_LOD_COUNTERS_STRIDE_BYTES);
    const cntDv = new DataView(cntRaw.buffer);
    cntDv.setUint32(0, 3, true); // used = 3 indices
    cntDv.setUint32(4, 0, true); // failed = 0
    cntDv.setUint32(8, 1, true); // emittedClusters = 1
    cntDv.setUint32(12, 1, true); // emittedTris = 1
    countersByBuffer.set(dispatch.countersBuffer, cntRaw);

    const pairRaw = new Uint8Array(CLUSTER_LOD_DRAW_PAIR_BYTES);
    const pairDv = new DataView(pairRaw.buffer);
    pairDv.setUint32(0, 3, true); // selected indexCount = 3
    pairDv.setUint32(4, 1, true); // selected instanceCount = 1
    pairDv.setUint32(20, 3, true); // inactive fallback has a range but zero instances
    countersByBuffer.set(dispatch.drawPairsBuffer, pairRaw);

    const gpuSnap = await ctrl.readGpuCounters();
    expect(gpuSnap).toBeDefined();
    expect(gpuSnap?.frameCounter).toBe(1);
    expect(gpuSnap?.traversalCountSource).toBe('table-length-estimate');
    expect(gpuSnap?.estimatedVisitedNodes).toBe(0);
    expect(gpuSnap?.estimatedCandidateClusters).toBe(1);
    expect(gpuSnap?.gpuVisitedNodes).toBeUndefined();
    expect(gpuSnap?.gpuCandidateClusters).toBeUndefined();
    expect(gpuSnap?.selectedClusters).toBe(1);
    expect(gpuSnap?.emittedTriangles).toBe(1);
    expect(gpuSnap?.submittedIndices).toBe(3);
    expect(gpuSnap?.fallbackIndices).toBe(0);
    expect(gpuSnap?.fallbackInstances).toBe(0);
    expect(gpuSnap?.queuePeak).toBe(3);
    expect(gpuSnap?.selectedIndexBytes).toBe(12);
    // A GPU command can be ready even when no raster consumer encoded it.
    expect(gpuSnap?.views[0]?.batches[0]?.instances?.[0]?.mainDraw).toEqual({
      objectId: 42,
      sceneRow: 0,
      submeshIndex: 0,
      fallbackRangeIndexCount: 3,
      hzbEligible: false,
      outputCapacity: plan.draws[0]?.outputCapacity,
      selectedPasses: [],
      fallbackPasses: [],
    });

    pairDv.setUint32(4, 0, true);
    pairDv.setUint32(24, 2, true);
    const fallback = await ctrl.readGpuCounters();
    expect(fallback?.submittedIndices).toBe(0);
    expect(fallback?.fallbackIndices).toBe(6);
    expect(fallback?.views[0]?.batches[0]?.instances?.[0]?.fallbackTriangles).toBe(2);
    pairDv.setUint32(4, 1, true);
    pairDv.setUint32(24, 0, true);

    // Verify readGpuCounters initiates ALL batch readBuffer calls synchronously before the first
    // await across TWO batches, so a subsequent frame overwriting batch 1's reused buffer cannot
    // corrupt frame 1's snapshot (a single-batch test would miss per-batch serial awaits).
    const liveBufMemory = new Map<number, Uint8Array>();
    const deferredResolvers: Array<() => void> = [];
    const deferredAssets = {
      ...assets,
      readBuffer: (id: BufferId, size: number) => {
        // Capture GPU queue staging snapshot synchronously at call time (modeling begin_read_buffer).
        const staged = liveBufMemory.get(id)?.slice(0, size);
        return new Promise<Uint8Array | undefined>((resolve) => {
          deferredResolvers.push(() => resolve(staged));
        });
      },
    } as unknown as KernelAssetApi;
    const ctrlDeferred = new ClusterLodController(kernel, deferredAssets, () => true);
    const meshId2 = 2 as MeshId;
    ctrlDeferred.registerAsset(meshId, makeMinimalTables());
    ctrlDeferred.registerAsset(meshId2, makeMinimalTables());
    const meshesTwo = new Map([
      [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
      [meshId2, { meshId: meshId2, vertexCount: 3, submeshes: [{}], skinned: false }],
    ]);
    ctrlDeferred.beginFrame(true);
    const planDef = ctrlDeferred.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: vp,
          camWorldOrigin: [0, 0, 5],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1280,
          viewportHeight: 720,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 0xffff_ffff,
        rowToObjectId: [42, 43],
        resolveObject: (id) =>
          id === 42 || id === 43
            ? {
                objectId: id,
                meshId: id === 42 ? meshId : meshId2,
                materialId: matId,
                queue: CLUSTER_LOD_OPAQUE_QUEUE,
                objFlags: OBJ_FLAG_VISIBLE,
                layerMask: 1,
                skinned: false,
                submeshStart: 0,
                world,
                offset: 0,
                localBoundsMin: [-1, -1, -1],
                localBoundsMax: [1, 1, 1],
              }
            : undefined,
        meshesById: meshesTwo as never,
        materialsById: materialsById as never,
        materialMetaById: materialMetaById as never,
      },
      true,
    );
    ctrlDeferred.endFrame();
    expect(planDef.dispatches).toHaveLength(2);
    const def0 = planDef.dispatches[0];
    const def1 = planDef.dispatches[1];
    if (def0 === undefined || def1 === undefined) throw new Error('expected two dispatches');
    liveBufMemory.set(def0.countersBuffer, cntRaw.slice());
    liveBufMemory.set(def0.drawPairsBuffer, pairRaw.slice());
    liveBufMemory.set(def1.countersBuffer, cntRaw.slice());
    liveBufMemory.set(def1.drawPairsBuffer, pairRaw.slice());

    const pendingSnap = ctrlDeferred.readGpuCounters();
    // All 4 readBuffer calls (2 batches x 2 buffers) must already be initiated synchronously!
    expect(deferredResolvers).toHaveLength(4);
    // Subsequent frame overwrites batch 1's reused GPU buffers with different values (999 tris)
    // and resets framePlans before any readback promise resolves.
    const overwrittenCnt = new Uint8Array(CLUSTER_LOD_COUNTERS_STRIDE_BYTES);
    new DataView(overwrittenCnt.buffer).setUint32(12, 999, true);
    liveBufMemory.set(def1.countersBuffer, overwrittenCnt);
    ctrlDeferred.beginFrame(true);
    ctrlDeferred.endFrame();
    for (const r of deferredResolvers) r();
    const resolvedSnap = await pendingSnap;
    expect(resolvedSnap?.frameCounter).toBe(1);
    expect(resolvedSnap?.selectedClusters).toBe(2);
    expect(resolvedSnap?.emittedTriangles).toBe(2);
    expect(
      resolvedSnap?.views[0]?.batches.map((b) => b.instances?.[0]?.mainDraw?.objectId),
    ).toEqual(planDef.draws.map((d) => d.objectId));

    // Native kernels expose tickets only. Capture both ranges before the caller can advance.
    const tickets = new Map<number, Uint8Array>();
    let ready = false;
    let ticketId = 0;
    let peak = 0;
    const direct = assets.readBuffer;
    Object.assign(assets, {
      readBuffer: undefined,
      beginReadBuffer(id: BufferId, size: number) {
        const data = countersByBuffer.get(id);
        if (!data) return undefined;
        tickets.set(++ticketId, data.slice(0, size));
        peak = Math.max(peak, tickets.size);
        return ticketId;
      },
      pollReadBuffer(ticket: number) {
        if (!ready) return undefined;
        const bytes = tickets.get(ticket);
        tickets.delete(ticket);
        return bytes;
      },
    });
    const native = ctrl.readGpuCounters();
    expect(tickets.size).toBe(2);
    expect(await ctrl.readGpuCounters()).toBeUndefined();
    ready = true;
    expect(await native).toEqual(gpuSnap);
    expect(tickets.size).toBe(0);
    // A large view exceeds the native completion table when copied all at once.
    const original = plan.dispatches;
    Object.assign(plan, { dispatches: Array.from({ length: 40 }, () => dispatch) });
    expect((await ctrl.readGpuCounters())?.emittedTriangles).toBe(40);
    expect(peak).toBeLessThan(64);
    expect(tickets.size).toBe(0);
    Object.assign(plan, { dispatches: original });
    const begin = assets.beginReadBuffer;
    Object.assign(assets, { beginReadBuffer: () => undefined });
    expect(await ctrl.readGpuCounters()).toBeUndefined();
    Object.assign(assets, { readBuffer: direct });

    // Truncated or missing batch readback must fail (return undefined), never fake success.
    countersByBuffer.set(dispatch.countersBuffer, cntRaw.subarray(0, 8));
    expect(await ctrl.readGpuCounters()).toBeUndefined();
    countersByBuffer.set(dispatch.countersBuffer, cntRaw);
    Object.assign(assets, { readBuffer: undefined, beginReadBuffer: begin });
    Object.assign(plan, { dispatches: Array.from({ length: 40 }, () => dispatch) });
    const advancing = ctrl.readGpuCounters();
    ctrl.beginFrame(true);
    expect(await advancing).toBeUndefined();
    expect(tickets.size).toBe(0);
    Object.assign(assets, { readBuffer: direct });
    countersByBuffer.delete(dispatch.countersBuffer);
    const missingAssets = {
      ...assets,
      readBuffer: async () => undefined,
    } as unknown as KernelAssetApi;
    const ctrlMissing = new ClusterLodController(kernel, missingAssets, () => true);
    ctrlMissing.registerAsset(meshId, makeMinimalTables());
    ctrlMissing.beginFrame(true);
    ctrlMissing.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: vp,
          camWorldOrigin: [0, 0, 5],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1280,
          viewportHeight: 720,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 0xffff_ffff,
        rowToObjectId: [42],
        resolveObject: (id) =>
          id === 42
            ? {
                objectId: 42,
                meshId,
                materialId: matId,
                queue: CLUSTER_LOD_OPAQUE_QUEUE,
                objFlags: OBJ_FLAG_VISIBLE,
                layerMask: 1,
                skinned: false,
                submeshStart: 0,
                world,
                offset: 0,
                localBoundsMin: [-1, -1, -1],
                localBoundsMax: [1, 1, 1],
              }
            : undefined,
        meshesById: meshesById as never,
        materialsById: materialsById as never,
        materialMetaById: materialMetaById as never,
      },
      true,
    );
    ctrlMissing.endFrame();
    expect(await ctrlMissing.readGpuCounters()).toBeUndefined();

    // Also verify gpuTimingAvailable turns true only when pass timings include cluster-lod-select
    const timed = createFakeKernelAndAssets({
      passTimings: [
        { label: 'cluster-lod-select', gpuMs: 1.25 },
        { label: 'gbuffer-opaque', gpuMs: 2.5 },
      ],
    });
    const ctrlTimed = new ClusterLodController(timed.kernel, timed.assets, () => true);
    ctrlTimed.beginFrame(true);
    ctrlTimed.endFrame();
    expect(ctrlTimed.diagnostics?.gpuTimingAvailable).toBe(true);
    expect(ctrlTimed.diagnostics?.gpuSelectMs).toBe(1.25);

    // Verify incremental staticAssetBufferBytes accounting across replace, unregister, and recovery
    const bytesGen1 = ctrl.diagnostics?.staticAssetBufferBytes ?? 0;
    expect(bytesGen1).toBeGreaterThan(0);
    ctrl.registerAsset(meshId, { ...makeMinimalTables(), generation: 2 });
    ctrl.beginFrame(true);
    ctrl.endFrame();
    expect(ctrl.diagnostics?.staticAssetBufferBytes).toBe(bytesGen1);

    ctrl.unregisterAsset(meshId);
    ctrl.beginFrame(true);
    ctrl.endFrame();
    expect(ctrl.diagnostics?.staticAssetBufferBytes).toBe(0);

    ctrl.registerAsset(meshId, { ...makeMinimalTables(), generation: 3 });
    ctrl.resetForRecovery();
    ctrl.beginFrame(true);
    ctrl.endFrame();
    expect(ctrl.diagnostics?.staticAssetBufferBytes).toBe(0);
  });

  it('keeps idle orthographicCutOnly shadow batches from evicting idle main-view batches near 64 MiB', () => {
    const { ctrl, assets, prepare, createdBuffers, destroyedBuffers } = batchFixture(false);
    const meshId = 1 as MeshId;
    const matId = 10 as MaterialId;
    const world = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const prepareShadow = (count: number) =>
      ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta: false,
          gpuTraversalMode: 'flat',
          outputCapacityOverride: 1024,
          view: {
            viewKey: 'vsm-near-0',
            isShadow: true,
            viewProjMatrix: world.slice(),
            camWorldOrigin: [0, 0, 5],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1024,
            viewportHeight: 1024,
            near: 0.1,
            isOrthographic: true,
            orthographicCutOnly: true,
          },
          layerMask: 1,
          rowToObjectId: Array.from({ length: count }, (_, i) => i + 1),
          resolveObject: (objectId) => ({
            objectId,
            meshId,
            materialId: matId,
            queue: CLUSTER_LOD_OPAQUE_QUEUE,
            objFlags: OBJ_FLAG_VISIBLE,
            layerMask: 1,
            skinned: false,
            submeshStart: 0,
            world,
            offset: 0,
            localBoundsMin: [-1, -1, -1],
            localBoundsMax: [1, 1, 1],
          }),
          meshesById: new Map([
            [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
          ]) as never,
          materialsById: new Map([
            [
              matId,
              {
                materialId: matId,
                transparent: false,
                masked: false,
                canDiscard: false,
                input: {},
              },
            ],
          ]) as never,
          materialMetaById: new Map([
            [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
          ]) as never,
        },
        true,
      );

    // Frame 1: insert orthographicCutOnly shadow batch ahead of main-view batch in batchStates.
    // Its selectParamsBuffer rounds to 64 * 128 = 8,192 B and reuses cleanly through batchSize=64.
    ctrl.beginFrame(true);
    const shadow1 = prepareShadow(1).dispatches[0];
    if (!shadow1) throw Error('Missing shadow1 dispatch');
    expect(createdBuffers.get(shadow1.selectParamsBuffer)?.size).toBe(64 * 128);
    // Main batch core bytes = ~64 MiB - 2 KiB (< 8,192 B spare), which would be evicted
    // if shadow cut-only bytes deducted from main's 64 MiB idle budget.
    const nearBudgetCap = 16_776_768; // 67,107,072 B output IB + 1,024 B select/dec/cnt/draw < 64 MiB
    const mainPlan = ctrl.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        gpuTraversalMode: 'flat',
        tierSafetyMultiplier: CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
        outputCapacityOverride: nearBudgetCap,
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: world.slice(),
          camWorldOrigin: [0, 0, 5],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1024,
          viewportHeight: 1024,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 1,
        rowToObjectId: [1],
        resolveObject: (objectId) => ({
          objectId,
          meshId,
          materialId: matId,
          queue: CLUSTER_LOD_OPAQUE_QUEUE,
          objFlags: OBJ_FLAG_VISIBLE,
          layerMask: 1,
          skinned: false,
          submeshStart: 0,
          world,
          offset: 0,
          localBoundsMin: [-1, -1, -1],
          localBoundsMax: [1, 1, 1],
        }),
        meshesById: new Map([
          [meshId, { meshId, vertexCount: 3, submeshes: [{}], skinned: false }],
        ]) as never,
        materialsById: new Map([
          [
            matId,
            {
              materialId: matId,
              transparent: false,
              masked: false,
              canDiscard: false,
              input: {},
            },
          ],
        ]) as never,
        materialMetaById: new Map([
          [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
        ]) as never,
      },
      true,
    );
    const main1 = mainPlan.dispatches[0];
    if (!main1) throw Error('Missing main1 dispatch');
    ctrl.endFrame();

    // Frame 2: both shadow and main go idle for 1 frame (age=1).
    // With isolated ortho idle budget, neither is evicted.
    ctrl.beginFrame(true);
    ctrl.endFrame();
    expect(destroyedBuffers).not.toContain(main1.outputIndexBuffer);
    expect(destroyedBuffers).not.toContain(shadow1.selectParamsBuffer);

    // Frame 3: shadow grows 1 -> 12 without reallocating, and main reuses the exact same output IB.
    ctrl.beginFrame(true);
    const shadow3 = prepareShadow(12).dispatches[0];
    if (!shadow3) throw Error('Missing shadow3 dispatch');
    expect(shadow3.selectParamsBuffer).toBe(shadow1.selectParamsBuffer);
    ctrl.endFrame();
    const main3 = prepare(1, nearBudgetCap, false);
    expect(main3.outputIndexBuffer).toBe(main1.outputIndexBuffer);

    // Suppress unused helper warning and verify clean disposal.
    expect(assets.createBuffer).toBeDefined();
    ctrl.dispose();
  });
});

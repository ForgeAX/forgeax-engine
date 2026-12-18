import { describe, expect, it } from 'vitest';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../../kernel-primitives.js';
import { ok } from '../../kernel-primitives.js';
import { OBJ_FLAG_VISIBLE } from '../../scene-delta.js';
import { ClusterLodController } from '../cluster-lod-controller.js';
import {
  CLUSTER_LOD_COUNTERS_STRIDE_BYTES,
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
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
  const createdBuffers = new Map<number, { size: number; label: string }>();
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
    createBuffer: (desc: { size: number; usage: number; label?: string }) => {
      const id = nextBufId++ as BufferId;
      createdBuffers.set(id, { size: desc.size, label: desc.label ?? '' });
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
    ctrl.endFrame();

    const diag = ctrl.diagnostics;
    expect(diag).toBeDefined();
    expect(diag?.counterSource).toBe('cpu-estimate');
    expect(diag?.gpuTimingAvailable).toBe(false);
    expect(diag?.gpuSelectMs).toBe(0);
    expect(diag?.staticAssetBufferBytes).toBeGreaterThan(0);
    expect(diag?.activeDynamicBufferBytes).toBeGreaterThan(0);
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
    pairDv.setUint32(20, 0, true); // fallback indexCount = 0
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

    // Truncated or missing batch readback must fail (return undefined), never fake success.
    countersByBuffer.set(dispatch.countersBuffer, cntRaw.subarray(0, 8));
    expect(await ctrl.readGpuCounters()).toBeUndefined();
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
});

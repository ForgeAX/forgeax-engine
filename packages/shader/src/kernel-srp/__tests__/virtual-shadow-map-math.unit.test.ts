import { describe, expect, it } from 'vitest';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  type ClusterLodAssetTables,
  ClusterLodController,
  resolveClusterLodConfig,
} from '../cluster-lod/index.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_MASKED, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import { KernelSceneObjects } from '../scene-objects.js';
import { resolveStandardShadowBiases } from '../standard-renderer-helpers.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import {
  buildVsmAllocatePagesWgsl,
  buildVsmClearDirtySlotsWgsl,
  buildVsmCullClustersEmitWgsl,
  buildVsmCullRegularCastersWgsl,
  buildVsmDebugViewportWgsl,
  buildVsmDirectionalProjectionWgsl,
  buildVsmFinishClustersWindowWgsl,
  buildVsmMarkPagesWgsl,
  buildVsmPrepareAndInvalidateWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
  computeConservativeLightPageRect,
  computeNearLayerVsmProjection,
  createVsmRetainedProjectionState,
  didMaterialShadowStateChange,
  simulateVsm1dCrossPageProbe,
  VirtualShadowMapController,
  VSM_ALLOCATE_PAGES_BGL,
  VSM_CLEAR_DIRTY_SLOTS_BGL,
  VSM_CULL_CLUSTERS_EMIT_BGL,
  VSM_CULL_REGULAR_CASTERS_BGL,
  VSM_DEBUG_VIEWPORT_BGL,
  VSM_DIRECTIONAL_PROJECTION_BGL,
  VSM_FINISH_CLUSTERS_WINDOW_BGL,
  VSM_MARK_PAGES_BGL,
  VSM_PREPARE_INVALIDATE_BGL,
  VSM_RASTER_MASKED_GROUP1_BGL,
  VSM_RASTER_OPAQUE_GROUP1_BGL,
  VSM_RASTER_SHARED_GROUP0_BGL,
  VsmCpuPageCacheSimulator,
} from '../virtual-shadow-map/index.js';

function createMockVsmAssetEnv(maxStorageBindingBytes = 134_217_728) {
  let nextBuf = 1;
  let nextProg = 1;
  const liveBuffers = new Map<number, { readonly size: number; readonly label: string }>();
  const writes = new Map<number, Uint8Array>();
  const destroyed: number[] = [];
  const kernel: RenderKernelExecutionTarget = {
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: maxStorageBindingBytes,
      maxBufferSize: maxStorageBindingBytes * 2,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const assets: KernelAssetApi = {
    createBuffer(desc) {
      const id = nextBuf++ as BufferId;
      liveBuffers.set(id, { size: desc.size, label: desc.label ?? '' });
      return { ok: true as const, value: id };
    },
    writeBuffer(id, offset, data) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      let dst = writes.get(id);
      if (!dst || dst.byteLength < offset + bytes.byteLength) {
        const next = new Uint8Array(
          Math.max(liveBuffers.get(id)?.size ?? 0, offset + bytes.byteLength),
        );
        if (dst) next.set(dst);
        dst = next;
        writes.set(id, dst);
      }
      dst.set(bytes, offset);
      return { ok: true as const, value: undefined };
    },
    destroyBuffer(id) {
      liveBuffers.delete(id);
      destroyed.push(id);
    },
    registerShaderProgram() {
      return { ok: true as const, value: nextProg++ as unknown as ShaderProgramId };
    },
    destroyShaderProgram() {},
  } as unknown as KernelAssetApi;
  return { kernel, assets, liveBuffers, writes, destroyed };
}

function makeMockCamera() {
  return {
    position: [0, 4, 6] as const,
    forward: [0, -0.4, -0.9165] as const,
    up: [0, 1, 0] as const,
    near: 0.1,
    far: 100,
    fovYRadians: Math.PI / 3,
    aspect: 1,
    view: new Float32Array(16),
    proj: new Float32Array(16),
    viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  };
}

function makeMockCasterFixtures(regularCount: number) {
  const meshId = 10 as MeshId;
  const matId = 20 as MaterialId;
  const meshesById = new Map<MeshId, CachedMeshRecord>([
    [
      meshId,
      {
        meshId,
        indexCount: 36,
        vertexCount: 24,
        isUint32Index: false,
        vertexStrideBytes: 48,
        boundsMin: [-0.5, -0.5, -0.5],
        boundsMax: [0.5, 0.5, 0.5],
        submeshes: [
          { firstIndex: 0, indexCount: 36, baseVertex: 0, firstVertex: 0, vertexCount: 24 },
        ],
      } as unknown as CachedMeshRecord,
    ],
  ]);
  const matRec = {
    materialId: matId,
    input: { key: 'm0', baseColor: [1, 1, 1, 1] as const },
    baseColor: [1, 1, 1, 1] as const,
    params: new Float32Array(16),
    masked: false,
    transparent: false,
    canDiscard: false,
  } as unknown as CachedMaterialRecord;
  const materialsByKey = new Map([['m0', matRec]]);
  const materialsById = new Map([[matId, matRec]]);
  const materialMetaById = new Map<MaterialId, DirectRowIndirectMaterialMeta>([
    [matId, { renderStateBits: 0 } as DirectRowIndirectMaterialMeta],
  ]);
  const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, -2, 1]);
  const objects = new Map<number, DirectRowIndirectObjectInfo>();
  const rowToObjectId = new Uint32Array(regularCount);
  for (let i = 0; i < regularCount; i++) {
    const objId = i + 1;
    rowToObjectId[i] = objId;
    objects.set(objId, {
      objectId: objId,
      meshKey: 'mesh0',
      materialKey: 'm0',
      meshId,
      materialId: matId,
      submeshStart: 0,
      layerMask: 0xffff_ffff,
      objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
      queue: CLUSTER_LOD_OPAQUE_QUEUE,
      baseQueue: 2000,
      skinned: false,
      skinSlot: 0,
      localBoundsMin: [-0.5, -0.5, -0.5],
      localBoundsMax: [0.5, 0.5, 0.5],
      world,
      offset: 0,
    } as unknown as DirectRowIndirectObjectInfo);
  }
  return { meshesById, materialsByKey, materialsById, materialMetaById, rowToObjectId, objects };
}

function makeMinimalSingleClusterAsset(): ClusterLodAssetTables {
  const clustersBytes = new Uint8Array(CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const dv = new DataView(clustersBytes.buffer);
  dv.setUint32(0, 0, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, 3, true);
  dv.setFloat32(16, 0, true);
  dv.setFloat32(20, 0, true);
  dv.setFloat32(24, 0, true);
  dv.setFloat32(28, 1.5, true);
  return {
    groupCount: 0,
    levelCount: 0,
    clusterCount: 1,
    inputCount: 0,
    vertexCount: 24,
    groupsBytes: new Uint8Array(0),
    levelsBytes: new Uint8Array(0),
    clustersBytes,
    inputsBytes: new Uint8Array(0),
    indices: new Uint32Array([0, 1, 2]),
    fallbackIndices: new Uint32Array([0, 1, 2]),
  };
}

describe('Virtual Shadow Map math, page allocator & WGSL stage limits', () => {
  it('reproduces the 1D 4-page 2-slot cross-page boundary probe and catches all 3 fault injections', () => {
    const ok = simulateVsm1dCrossPageProbe();
    expect(ok.table).toEqual([2, 1, 0, 0]);
    expect(ok.requestsMask).toBe(11);
    expect(ok.redrawMask).toBe(2);
    expect(ok.overflowMask).toBe(8);
    expect(ok.indirectArgs).toEqual([3, 2, 0, 0]);
    expect(ok.slot0SampleDepth).toBeCloseTo(0.75, 6);
    expect(ok.slot1SampleDepth).toBeCloseTo(0.5, 6);
    expect(ok.tapResults).toEqual([0, 1, 1, 2]);

    expect(simulateVsm1dCrossPageProbe({ skipClear: true }).slot0SampleDepth).toBeCloseTo(0.875, 6);
    expect(simulateVsm1dCrossPageProbe({ useAtomicMin: true }).tapResults[1]).toBe(0);
    expect(simulateVsm1dCrossPageProbe({ allowWriteToReadOnlyHit: true }).tapResults[0]).toBe(1);
  });

  it('reproduces the 5-frame 24-slot tree shadow cache trajectory and retains unrequested dirty bits', () => {
    const rectPages = (x0: number, y0: number, w: number, h: number): [number, number][] => {
      const out: [number, number][] = [];
      for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) out.push([x, y]);
      }
      return out;
    };

    const sim = new VsmCpuPageCacheSimulator(24);
    const f1 = sim.stepFrame({ requestedPages: rectPages(10, 20, 5, 4) });
    expect([
      f1.hitCount,
      f1.allocatedCount,
      f1.invalidatedRedrawCount,
      f1.bidirectionalErrors,
    ]).toEqual([0, 20, 0, 0]);

    const f2 = sim.stepFrame({ requestedPages: rectPages(11, 20, 5, 4) });
    expect([
      f2.hitCount,
      f2.allocatedCount,
      f2.invalidatedRedrawCount,
      f2.retainedUnrequestedCount,
      f2.bidirectionalErrors,
    ]).toEqual([16, 4, 0, 4, 0]);

    const f3 = sim.stepFrame({
      requestedPages: rectPages(11, 20, 5, 4),
      invalidatedRects: [
        { minPageX: 12, minPageY: 21, maxPageX: 13, maxPageY: 22 },
        { minPageX: 13, minPageY: 21, maxPageX: 14, maxPageY: 22 },
      ],
    });
    expect([
      f3.hitCount,
      f3.allocatedCount,
      f3.invalidatedRedrawCount,
      f3.bidirectionalErrors,
    ]).toEqual([14, 0, 6, 0]);

    const f4 = sim.stepFrame({
      requestedPages: rectPages(12, 20, 5, 4),
      invalidatedRects: [{ minPageX: 11, minPageY: 20, maxPageX: 11, maxPageY: 21 }],
    });
    expect([
      f4.hitCount,
      f4.allocatedCount,
      f4.invalidatedRedrawCount,
      f4.evictedCount,
      f4.bidirectionalErrors,
    ]).toEqual([16, 4, 0, 4, 0]);

    const fTurnBack = sim.stepFrame({ requestedPages: rectPages(11, 20, 5, 4) });
    expect([
      fTurnBack.hitCount,
      fTurnBack.allocatedCount,
      fTurnBack.invalidatedRedrawCount,
      fTurnBack.bidirectionalErrors,
    ]).toEqual([18, 0, 2, 0]);

    const f5 = sim.stepFrame({
      requestedPages: rectPages(11, 20, 5, 4),
      projectionReset: true,
    });
    expect([
      f5.hitCount,
      f5.allocatedCount,
      f5.invalidatedRedrawCount,
      f5.bidirectionalErrors,
    ]).toEqual([0, 20, 0, 0]);
  });

  it('snaps near-layer light projection to exact integer page deltas and preserves upstream casters', () => {
    const state = createVsmRetainedProjectionState();
    const p0 = computeNearLayerVsmProjection(
      {
        cameraPos: [0, 2, 6],
        cameraForward: [0, -0.2, -1],
        lightDir: [-0.4, -0.85, -0.3],
        firstLevelExtent: 32,
        snapPages: 1,
      },
      state,
    );
    expect(p0.resetReason).toBe('cold-start');
    expect(p0.worldPerPage).toBeCloseTo(0.25, 6);

    const p1 = computeNearLayerVsmProjection(
      {
        cameraPos: [1.3, 2, 4.7],
        cameraForward: [0, -0.2, -1],
        lightDir: [-0.4, -0.85, -0.3],
        firstLevelExtent: 32,
        snapPages: 1,
      },
      state,
    );
    expect(p1.resetReason).toBeUndefined();
    expect(Number.isInteger(p1.deltaPageX)).toBe(true);
    expect(Number.isInteger(p1.deltaPageY)).toBe(true);

    const upstreamCenter: [number, number, number] = [
      -p1.lightDir[0] * 60,
      -p1.lightDir[1] * 60,
      -p1.lightDir[2] * 60,
    ];
    const upstreamRect = computeConservativeLightPageRect(
      upstreamCenter[0] - 0.5,
      upstreamCenter[1] - 0.5,
      upstreamCenter[2] - 0.5,
      upstreamCenter[0] + 0.5,
      upstreamCenter[1] + 0.5,
      upstreamCenter[2] + 0.5,
      p1.lightVp,
    );
    expect(upstreamRect).toBeDefined();

    const p2 = computeNearLayerVsmProjection(
      {
        cameraPos: [1.3, 2, 4.7],
        cameraForward: [0, -0.2, -1],
        lightDir: [0.45, -0.82, -0.35],
        firstLevelExtent: 32,
        snapPages: 1,
      },
      state,
    );
    expect(p2.resetReason).toBe('light-direction-changed');
    expect(p2.projectionGeneration).toBe(p1.projectionGeneration + 1);
  });

  it('keeps every VSM BGL within baseline WebGPU <= 8 storage buffers per shader stage', () => {
    const countStorage = (entries: readonly { readonly buffer?: { readonly type?: string } }[]) =>
      entries.filter((e) => e.buffer?.type === 'storage' || e.buffer?.type === 'read-only-storage')
        .length;

    for (const bgl of [
      VSM_PREPARE_INVALIDATE_BGL,
      VSM_MARK_PAGES_BGL,
      VSM_ALLOCATE_PAGES_BGL,
      VSM_CLEAR_DIRTY_SLOTS_BGL,
      VSM_CULL_REGULAR_CASTERS_BGL,
      VSM_CULL_CLUSTERS_EMIT_BGL,
      VSM_FINISH_CLUSTERS_WINDOW_BGL,
      VSM_RASTER_SHARED_GROUP0_BGL,
      VSM_DIRECTIONAL_PROJECTION_BGL,
      VSM_DEBUG_VIEWPORT_BGL,
    ]) {
      expect(countStorage(bgl)).toBeLessThanOrEqual(8);
    }

    for (const src of [
      buildVsmPrepareAndInvalidateWgsl(),
      buildVsmMarkPagesWgsl(),
      buildVsmAllocatePagesWgsl(),
      buildVsmClearDirtySlotsWgsl(),
      buildVsmCullRegularCastersWgsl(),
      buildVsmCullClustersEmitWgsl(),
      buildVsmFinishClustersWindowWgsl(),
      buildVsmRasterOpaqueWgsl(),
      buildVsmRasterMaskedWgsl(),
      buildVsmDirectionalProjectionWgsl(),
      buildVsmDebugViewportWgsl(),
    ]) {
      expect(src.length).toBeGreaterThan(200);
    }
  });

  it('enforces WGSL atomic rollback, 256-thread uniform pair_missing, fast-math depth guard, and dynamic UBO BGLs', () => {
    const finishWgsl = buildVsmFinishClustersWindowWgsl();
    const allocWgsl = buildVsmAllocatePagesWgsl();
    expect(finishWgsl).toContain('atomicAnd(&s_page_flags[p], ~');
    expect(allocWgsl).toContain('@workgroup_size(256, 1, 1)');
    expect(allocWgsl).toContain('workgroupUniformLoad(&wg_scan_sum)');
    expect(allocWgsl).not.toContain('@workgroup_size(1');

    for (const rasterWgsl of [buildVsmRasterOpaqueWgsl(), buildVsmRasterMaskedWgsl()]) {
      expect(rasterWgsl).toContain('!(biased_z > 0.0 && biased_z <= 1.0)');
      expect(rasterWgsl).not.toContain('biased_z + 0.0');
    }
    expect(VSM_RASTER_OPAQUE_GROUP1_BGL[0]?.buffer?.hasDynamicOffset).toBe(true);
    expect(VSM_RASTER_MASKED_GROUP1_BGL[0]?.buffer?.hasDynamicOffset).toBe(true);
  });

  it('reallocates regularIndirectArgsBuffer on dynamic maxRasterWindows growth and preserves state on discardPreparedFrame', () => {
    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(3);
    const dirLight = {
      kind: 'directional' as const,
      direction: [-0.2, -0.9, -0.35] as const,
      color: [1, 1, 1] as const,
      intensity: 3,
      castShadow: true,
    };
    const baseInput = {
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      viewWidth: 128,
      viewHeight: 128,
      camera: makeMockCamera(),
      lights: [dirLight],
      shadowLightIdx: 0,
      hasContactShadow: false,
      csmFallbackBytes: 4_194_304,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: fix.rowToObjectId,
      resolveObject: (id: number) => fix.objects.get(id),
      meshesById: fix.meshesById,
      materialsByKey: fix.materialsByKey,
      materialsById: fix.materialsById,
      materialMetaById: fix.materialMetaById,
      clusterController,
      clusterConfig: resolveClusterLodConfig(undefined),
    };

    // P0-1: maxRasterWindows 4 -> 32 reallocates regularIndirectArgsBuffer cleanly
    const p4 = vsm.prepareFrame({
      ...baseInput,
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 4 },
    });
    expect(p4?.active).toBe(true);
    const indirect4 = p4?.regularIndirectArgsBuffer ?? (0 as BufferId);
    expect(env.liveBuffers.get(indirect4)?.size).toBeGreaterThanOrEqual(3 * 4 * 20);
    vsm.commitPreparedFrame();

    // P1-4: Frame uniform biases align with resolveStandardShadowBiases
    const uboBytes = env.writes.get(p4?.frameUniformBuffer ?? 0);
    const uboF32 = uboBytes
      ? new Float32Array(uboBytes.buffer, uboBytes.byteOffset, 64)
      : undefined;
    const expectedBiases = resolveStandardShadowBiases(
      dirLight,
      uboF32?.subarray(0, 16) ?? new Float32Array(16),
    );
    expect(uboF32?.[24]).toBeCloseTo(expectedBiases.shadowBias, 7);
    expect(uboF32?.[25]).toBeCloseTo(expectedBiases.shadowNormalBias, 7);

    const p32 = vsm.prepareFrame({
      ...baseInput,
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 32 },
    });
    const indirect32 = p32?.regularIndirectArgsBuffer ?? (0 as BufferId);
    expect(indirect32).not.toBe(indirect4);
    expect(env.destroyed).toContain(indirect4);
    expect(env.liveBuffers.get(indirect32)?.size).toBeGreaterThanOrEqual(3 * 32 * 20);
    vsm.commitPreparedFrame();

    // P1-2: 200 distant AABBs outside the near layer are pre-culled before the 128-box overflow cap
    for (let i = 0; i < 200; i++) {
      vsm.recordInvalidatedWorldBounds(4000 + i, 0, 4000, 4001 + i, 1, 4001);
    }
    vsm.recordInvalidatedWorldBounds(-0.5, 0.5, -2.5, 0.5, 1.5, -1.5);

    // P0-3: If frame preparation/submission aborts via discardPreparedFrame(), pending AABB & projState survive!
    const aborted = vsm.prepareFrame({
      ...baseInput,
      camera: { ...makeMockCamera(), position: [12, 4, -8] as const },
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 32 },
    });
    expect(aborted?.diagnostics.invalidRectCount).toBe(1);
    expect(aborted?.diagnostics.invalidationReasons).not.toContain('bounds-history-overflow');
    vsm.discardPreparedFrame();

    const retried = vsm.prepareFrame({
      ...baseInput,
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 32 },
    });
    expect(retried?.diagnostics.invalidationReasons).toEqual(['bounds-update']);
    expect(retried?.diagnostics.invalidRectCount).toBe(1);
    vsm.commitPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it('bounds 24 Cluster LOD instances strictly under 128 MiB deviceLimits and skips output IB on decisionsOnly views', () => {
    const maxStorage = 134_217_728; // 128 MiB WebGPU baseline limit
    const env = createMockVsmAssetEnv(maxStorage);
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(24);
    const regRes = clusterController.registerAsset(10 as MeshId, makeMinimalSingleClusterAsset());
    expect(regRes.ok).toBe(true);

    const plan = vsm.prepareFrame({
      options: {
        enabled: true,
        firstLevelExtent: 48,
        maxPhysicalPages: 1024,
        maxRasterWindows: 32,
      },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      viewWidth: 128,
      viewHeight: 128,
      camera: makeMockCamera(),
      lights: [
        {
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
      csmFallbackBytes: 4_194_304,
      defaultWhiteTexture: 1 as TextureId,
      defaultMaterialSampler: 1 as SamplerId,
      rowToObjectId: fix.rowToObjectId,
      resolveObject: (id: number) => fix.objects.get(id),
      meshesById: fix.meshesById,
      materialsByKey: fix.materialsByKey,
      materialsById: fix.materialsById,
      materialMetaById: fix.materialMetaById,
      clusterController,
      clusterConfig: resolveClusterLodConfig(true),
    });

    expect(plan?.active).toBe(true);
    expect(plan?.diagnostics.clusterInstanceCandidateCount).toBe(24);
    for (const buf of env.liveBuffers.values()) {
      expect(buf.size).toBeLessThanOrEqual(maxStorage);
    }
    const winIdxSize = env.liveBuffers.get(plan?.clusterWindowIndicesBuffer ?? 0)?.size ?? 0;
    expect(winIdxSize).toBeLessThanOrEqual(33_554_432);
    const vsmBatch = plan?.clusterViewPlan?.dispatches[0];
    expect(vsmBatch?.decisionsOnly).toBe(true);
    expect(vsmBatch?.outputIndexBuffer).toBe(0);
    expect(vsmBatch?.drawPairsBuffer).toBe(0);
    vsm.dispose();
    clusterController.dispose();
  });

  it('filters non-shadow material edits, isolates CSM shadow trackers, and hooks clear + masked objAlphaMul', () => {
    const baseOpaque = {
      key: 'mat',
      baseColor: [0.8, 0.7, 0.6, 1] as const,
      roughness: 0.8,
      metallic: 0.1,
    };
    expect(
      didMaterialShadowStateChange(baseOpaque, {
        ...baseOpaque,
        baseColor: [0.2, 0.9, 0.1, 0.4],
        roughness: 0.15,
        metallic: 0.9,
        emissive: [2, 1, 0],
      }),
    ).toBe(false);
    expect(didMaterialShadowStateChange(baseOpaque, { ...baseOpaque, doubleSided: true })).toBe(
      true,
    );
    expect(didMaterialShadowStateChange(baseOpaque, { ...baseOpaque, alphaCutoff: 0.5 })).toBe(
      true,
    );

    const baseMasked = {
      ...baseOpaque,
      alphaMode: 'mask' as const,
      alphaCutoff: 0.5,
      baseColorTextureKey: 't0',
    };
    expect(
      didMaterialShadowStateChange(baseMasked, {
        ...baseMasked,
        roughness: 0.2,
        baseColor: [0.1, 0.2, 0.3, 1],
      }),
    ).toBe(false);
    expect(didMaterialShadowStateChange(baseMasked, { ...baseMasked, alphaCutoff: 0.35 })).toBe(
      true,
    );
    expect(
      didMaterialShadowStateChange(baseMasked, { ...baseMasked, baseColor: [0.8, 0.7, 0.6, 0.5] }),
    ).toBe(true);
    expect(
      didMaterialShadowStateChange(baseMasked, { ...baseMasked, baseColorTextureKey: 't1' }),
    ).toBe(true);

    const objs = new KernelSceneObjects();
    const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const bounds = { boundsMin: [-1, -1, -1] as const, boundsMax: [1, 1, 1] as const };
    const opaqueRow = objs.update(
      { entityId: 1, meshKey: 'm', materialKey: 'k1', worldMatrix: idMat },
      1 as MeshId,
      11 as MaterialId,
      bounds,
      OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
      2000,
      0,
      false,
    );
    const maskedRow = objs.update(
      { entityId: 2, meshKey: 'm', materialKey: 'k2', worldMatrix: idMat },
      1 as MeshId,
      12 as MaterialId,
      bounds,
      OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_MASKED,
      2450,
      0,
      false,
    );
    objs.staticShadowChanges.reset();
    objs.dynamicShadowChanges.reset();

    // P1-1: VSM material/mesh bounds collection never dirties CSM shadow trackers
    let emitted = 0;
    objs.collectShadowBoundsForMaterialIds([11 as MaterialId], () => {
      emitted += 1;
    });
    objs.updateMeshBoundsAndCollectShadowWorldBounds(1 as MeshId, undefined, () => {
      emitted += 1;
    });
    expect(emitted).toBe(3);
    expect(objs.staticShadowChanges.hasChanges).toBe(false);
    expect(objs.dynamicShadowChanges.hasChanges).toBe(false);

    // P1-2: updateParams invalidates shadow bounds only when masked objAlphaMul / lodFade changes
    objs.updateParams(opaqueRow, new Float32Array([1, 1, 1, 0.5, 0, 0, 0, 0]));
    expect(objs.staticShadowChanges.hasChanges).toBe(false);
    objs.updateParams(maskedRow, new Float32Array([1, 1, 1, 0.5, 0, 0, 0, 0]));
    expect(objs.dynamicShadowChanges.hasChanges).toBe(true);

    let clearedCasters = 0;
    objs.setBeforeClearShadowCastersHook((target) => {
      target.collectAllShadowCasterWorldBounds(() => {
        clearedCasters += 1;
      });
    });
    objs.clear();
    expect(clearedCasters).toBe(2);
  });
});

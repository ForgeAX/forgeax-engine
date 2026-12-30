import { describe, expect, it, vi } from 'vitest';
import { buildKernelDeferredLightingWgsl } from '../../kernel/deferred-lighting-wgsl.js';
import {
  buildOrthographicGroupErrors,
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAssetTables,
  ClusterLodController,
  resolveClusterLodConfig,
} from '../cluster-lod/index.js';
import type { DirectRowIndirectMaterialMeta } from '../direct-row-indirect.js';
import type { KernelAssetApi } from '../kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import { kernelErr } from '../kernel-primitives.js';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_STATIC,
  OBJ_FLAG_VISIBLE,
} from '../scene-delta.js';
import { KernelSceneObjects } from '../scene-objects.js';
import { resolveStandardShadowBiases } from '../standard-renderer-helpers.js';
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
  computeVsmBudgetDemandBreakdown,
  computeVsmTableEntries,
  createVsmRetainedProjectionState,
  decodeVirtualShadowMapAttribution,
  decodeVirtualShadowMapOwnership,
  decodeVirtualShadowMapProjectedPixel,
  didMaterialShadowStateChange,
  encodeVirtualShadowMapProjectedAlphaByte,
  normalizeVirtualShadowMapOptions,
  normalizeVsmLightDirection,
  resolveEffectiveVsmActiveLevelMasks,
  resolveEffectiveVsmShadowLayerMask,
  resolveVirtualShadowMapLevelSelection,
  selectVirtualShadowMapClipmapLevel,
  simulateVsm1dCrossPageProbe,
  summarizeVirtualShadowMapProjectedRoi,
  VirtualShadowMapController,
  VSM_ALLOCATE_PAGES_BGL,
  VSM_CLEAR_DIRTY_SLOTS_BGL,
  VSM_COUNTER_ALLOCATED_PAGES,
  VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES,
  VSM_COUNTER_HIT_PAGES,
  VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES,
  VSM_COUNTER_INVALIDATED_REDRAW_PAGES,
  VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS,
  VSM_COUNTER_MISSING_PAGES,
  VSM_COUNTER_OUTER_ALLOCATED_PAGES,
  VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES,
  VSM_COUNTER_OUTER_MISSING_PAGES,
  VSM_COUNTER_OUTER_OVERFLOW_WINDOWS,
  VSM_COUNTER_OUTER_REQUESTED_PAGES,
  VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES,
  VSM_COUNTER_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_REQUESTED_PAGES,
  VSM_COUNTER_RETAINED_UNREQUESTED_PAGES,
  VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES,
  VSM_COUNTERS_BYTES,
  VSM_COUNTERS_WORDS,
  VSM_CULL_CLUSTERS_EMIT_BGL,
  VSM_CULL_REGULAR_CASTERS_BGL,
  VSM_DEBUG_VIEWPORT_BGL,
  VSM_DEFAULT_NORMALIZED_LIGHT_DIR,
  VSM_DIRECTIONAL_PROJECTION_BGL,
  VSM_FEEDBACK_READBACK_BYTES,
  VSM_FINISH_CLUSTERS_WINDOW_BGL,
  VSM_MARK_PAGES_BGL,
  VSM_MAX_INVALID_BOXES,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_WRITABLE,
  VSM_PREPARE_INVALIDATE_BGL,
  VSM_RASTER_CLUSTER_GROUP1_BGL,
  VSM_RASTER_MASKED_GROUP1_BGL,
  VSM_RASTER_OPAQUE_GROUP1_BGL,
  VSM_RASTER_SHARED_GROUP0_BGL,
  VSM_SLOT_FLAG_OCCUPIED,
  VsmCpuPageCacheSimulator,
  VsmDynamicBudgetFeedbackController,
  validateVirtualShadowMapProfile,
} from '../virtual-shadow-map/index.js';

import {
  createMockVsmAssetEnv,
  makeMockCamera,
  makeMockCasterFixtures,
} from './virtual-shadow-map-fixtures.js';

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
  it('specializes the directional shadow source before shader compilation', () => {
    for (const withReflections of [false, true]) {
      for (const withSubsurface of [false, true]) {
        const common = { withReflections, withSubsurface };
        const csm = buildKernelDeferredLightingWgsl(common);
        const vsm = buildKernelDeferredLightingWgsl({ ...common, directionalShadow: 'virtual' });
        expect(csm).toContain('eval_dir_shadow_unified(');
        expect(csm).not.toContain('used_vsm');
        expect(csm).not.toContain('projected_visibility');
        expect(vsm).toContain('projected_visibility');
        expect(vsm).not.toContain('t_shadow_csm');
        expect(vsm).not.toContain('sample_cascade_pcf');
        expect(vsm).not.toContain('eval_dir_shadow_unified');
        expect(vsm).not.toContain('used_vsm');
        expect(vsm).toContain('sample_spot_shadow_pcf');
        expect(vsm).not.toContain('__FX_TPL_');
      }
    }
  });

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

  it('scrolls outer slots independently and invalidates them on a change of scale', () => {
    const state = createVsmRetainedProjectionState();
    const project = (x: number, shadowDistance = 64, maxPhysicalPages = 256) =>
      computeNearLayerVsmProjection(
        {
          cameraPos: [x, 2, 6],
          cameraForward: [0, 0, -1],
          lightDir: [0, -1, 0],
          firstLevelExtent: 32,
          shadowDistance,
          maxPhysicalPages,
        },
        state,
      );
    const start = project(0);
    expect(start.coarseSide).toBe(16);
    expect(start.coarseWorldPerTexel * 128).toBeCloseTo(10);
    const move = project(1);
    expect(Math.abs(move.deltaPageX)).toBe(4);
    expect(move.coarseDeltaX).toBe(0);
    expect(move.coarseDeltaY).toBe(0);
    const outerMove = project(11);
    expect(outerMove.resetReason).toBeUndefined();
    expect(Math.abs(outerMove.coarseDeltaX)).toBe(1);
    expect(outerMove.coarseDeltaY).toBe(0);
    expect(project(11, 96).resetReason).toBe('config-changed');
    const tiny = project(11, 96, 4);
    expect(tiny.coarseSide).toBe(2);
    expect(tiny.resetReason).toBe('config-changed');
    expect(Math.abs(project(12, 96, 4).coarseDeltaX)).toBe(2);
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
      [...VSM_RASTER_SHARED_GROUP0_BGL, ...VSM_RASTER_CLUSTER_GROUP1_BGL],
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
      buildVsmRasterOpaqueWgsl(true),
      buildVsmRasterOpaqueWgsl('references'),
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
    expect(allocWgsl).toContain('workgroupUniformLoad(&wg_scan_sort[255])');
    expect(allocWgsl).not.toContain('@workgroup_size(1');

    for (const rasterWgsl of [buildVsmRasterOpaqueWgsl(), buildVsmRasterMaskedWgsl()]) {
      expect(rasterWgsl).toContain('!(clean_z > 0.0 && clean_z <= 1.0)');
      expect(rasterWgsl).not.toContain('clean_z + 0.0');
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
      id: 1,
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
    // One draw per caster, with a compact list of intersecting windows in the tail.
    expect(p4?.totalRasterDrawCount).toBe(3);
    expect(env.liveBuffers.get(indirect4)?.size).toBe(16 * (5 + 4) * 4);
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
    expect(p32?.totalRasterDrawCount).toBe(3);
    expect(p32?.rasterDrawsBuffer).toBe(p4?.rasterDrawsBuffer);
    expect(env.liveBuffers.get(indirect32)?.size).toBe(16 * (5 + 32) * 4);
    const draws = env.writes.get(p32?.rasterDrawsBuffer ?? 0);
    expect(env.lastWriteBytes.get(p32?.rasterDrawsBuffer ?? 0)).toBe(3 * 256);
    if (!draws) throw new Error('Missing raster uniforms');
    const words = new Uint32Array(draws.buffer, draws.byteOffset, draws.byteLength / 4);
    expect([words[3], words[67], words[131]]).toEqual([0, 32, 64]);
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
    expect(aborted?.diagnostics.invalidRectCount).toBe(3);
    expect(aborted?.diagnostics.invalidationReasons).not.toContain('bounds-history-overflow');
    vsm.discardPreparedFrame();

    const retried = vsm.prepareFrame({
      ...baseInput,
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 32 },
    });
    expect(retried?.diagnostics.invalidationReasons).toEqual(['bounds-update']);
    expect(retried?.diagnostics.invalidRectCount).toBe(3);
    vsm.commitPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it('folds a non-monotone replacement DAG without crossing disabled or root boundaries', () => {
    // Two producers merge at a group with lower local error. A second branch
    // has a disabled ancestor and must stay closed, regardless of scale.
    const groups = new Uint8Array(5 * CLUSTER_LOD_GROUP_STRIDE_BYTES);
    const g = new DataView(groups.buffer);
    const producers = [0, 0, 1, 2, 0, 4];
    const clusters = new Uint8Array(producers.length * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
    const c = new DataView(clusters.buffer);
    producers.forEach((p, i) => {
      c.setUint32(i * CLUSTER_LOD_CLUSTER_STRIDE_BYTES, p, true);
    });
    [0.125, 0.5, 0.25, 0.125, 1].forEach((e, i) => {
      const base = i * CLUSTER_LOD_GROUP_STRIDE_BYTES;
      g.setFloat32(base + 16, e, true);
      g.setUint32(base + 20, i > 2 ? i + 1 : i, true);
      g.setUint32(base + 24, i === 2 ? 2 : 1, true);
      if (i === 3) g.setUint32(base + 28, CLUSTER_LOD_GROUP_FLAG_DISABLED, true);
    });
    const errors = buildOrthographicGroupErrors(
      {
        ...makeMinimalSingleClusterAsset(),
        groupCount: 5,
        clusterCount: producers.length,
        inputCount: producers.length,
        groupsBytes: groups,
        clustersBytes: clusters,
        inputsBytes: new Uint8Array(new Uint32Array([0, 1, 2, 3, 4, 5]).buffer),
      },
      [
        [0, 2],
        [2, 2],
        [4, 1],
      ],
    );
    expect([...errors]).toEqual([0, 0.125, 0.5, 0.5, -1, -1, -1]);
    for (const k of [0, 1, 1.9999999, 2, 2.000001, 4, 8, 12]) {
      const visible = (e: number) => 1 > Math.fround(Math.fround(k) * e);
      const accepted = Array.from(errors, (e) => e >= 0 && visible(e));
      expect(accepted).toEqual([
        true,
        visible(0.125),
        visible(0.5),
        visible(0.125) && visible(0.5) && visible(0.25),
        false,
        false,
        false,
      ]);
    }
  });

  it('admits 4096 physical pages within device and explicit byte ceilings', () => {
    expect(
      validateVirtualShadowMapProfile({ enabled: true, maxPhysicalPages: 4096 }),
    ).toBeUndefined();
    expect(validateVirtualShadowMapProfile({ enabled: true, maxPhysicalPages: 4097 })).toContain(
      'maxPhysicalPages',
    );
    const page = 65536;
    const full = 4096 * page;
    for (const [storage, buffer, requested, budget, expected] of [
      [full, full, undefined, undefined, 1024],
      [full, full, 2048, undefined, 2048],
      [full, full, 4096, undefined, 4096],
      [2048 * page, full, 4096, full, 2048],
      [full, full - 1, 4096, full, 4095],
      [full, full, 4096, 3117 * page - 1, 3116],
    ] as const) {
      const { env, input, vsm, clusterController } = makeClusterWindowFixture(2, storage, buffer);
      const plan = vsm.prepareFrame({
        ...input,
        options: { enabled: true, maxPhysicalPages: requested, maxPoolBytes: budget },
      });
      if (!plan) throw new Error('Expected a virtual shadow plan');
      expect(plan.maxPhysicalPages).toBe(expected);
      expect(plan.diagnostics.poolBytes).toBe(expected * page);
      expect(env.liveBuffers.get(plan.depthPoolBuffer)?.size).toBe(expected * page);
      vsm.discardPreparedFrame();
      vsm.dispose();
      clusterController.dispose();
    }
  });

  function makeClusterWindowFixture(count: number, maxStorage = 134_217_728, maxBuffer?: number) {
    const env = createMockVsmAssetEnv(maxStorage, maxBuffer);
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(count);
    const regRes = clusterController.registerAsset(10 as MeshId, makeMinimalSingleClusterAsset());
    expect(regRes.ok).toBe(true);

    const input: Parameters<typeof vsm.prepareFrame>[0] = {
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
          id: 1,
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    };
    return { env, maxStorage, fix, clusterController, vsm, input };
  }

  it('shares opaque raster layouts by current input values only within a shadow pass', () => {
    const { fix, input, clusterController, vsm } = makeClusterWindowFixture(9);
    const mesh = fix.meshesById.get(10 as MeshId);
    if (!mesh) throw new Error('Missing mesh');
    const position = { shaderLocation: 0, format: 'float32x3' as GPUVertexFormat, offset: 0 };
    const stream = { arrayStride: 24, size: 768, offset: 0, attributes: [position] };
    const split = { ...mesh, hasSplitStreams: true, vertexStreams: [stream] };
    fix.meshesById.set(mesh.meshId, split);
    const frame = {
      ...input,
      clusterConfig: resolveClusterLodConfig(false),
      resolveObject: (id: number) => {
        // One borrowed stream changes without replacing its mesh identifier.
        position.offset = id < 3 ? 0 : 4;
        position.format = id < 5 ? 'float32x3' : 'float32x4';
        stream.arrayStride = id < 4 ? 24 : 32;
        const obj = fix.objects.get(id);
        return id === 6 && obj ? { ...obj, objFlags: obj.objFlags | OBJ_FLAG_MASKED } : obj;
      },
    };
    const first = vsm.prepareFrame(frame);
    const draws = first?.regularDraws ?? [];
    expect(draws).toHaveLength(9);
    const specs = draws.map((draw) => draw.rasterLayout);
    expect(specs[0]).toBe(specs[1]);
    expect(specs.slice(0, 5).map((layout) => layout.key)).toEqual([
      'op:24:0:float32x3',
      'op:24:0:float32x3',
      'op:24:4:float32x3',
      'op:32:4:float32x3',
      'op:32:4:float32x4',
    ]);
    expect(specs[5]?.masked).toBe(true);
    expect(specs[6]).toEqual(specs[4]);
    expect(specs[6]).not.toBe(specs[4]);
    expect(specs[7]).toBe(specs[6]);
    vsm.discardPreparedFrame();
    const next = vsm.prepareFrame(frame);
    expect(next?.regularDraws[0]?.rasterLayout).toEqual(specs[0]);
    expect(next?.regularDraws[0]?.rasterLayout).not.toBe(specs[0]);
    vsm.commitPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it('keeps rigid draws separate from skinned layouts with the same position stream', () => {
    const { fix, input, clusterController, vsm } = makeClusterWindowFixture(3);
    const mesh = fix.meshesById.get(10 as MeshId);
    if (!mesh) throw new Error('Missing mesh');
    fix.meshesById.set(mesh.meshId, { ...mesh, vertexStrideBytes: 80 });
    const plan = vsm.prepareFrame({
      ...input,
      clusterConfig: resolveClusterLodConfig(false),
      resolveObject(id) {
        const obj = fix.objects.get(id);
        return id === 1 && obj ? { ...obj, skinned: true } : obj;
      },
    });
    const layouts = plan?.regularDraws.map((draw) => draw.rasterLayout);
    expect(layouts?.map((layout) => layout.key)).toEqual([
      'sk:op:in:80',
      'op:80:0:float32x3',
      'op:80:0:float32x3',
    ]);
    expect(layouts?.[1]).toBe(layouts?.[2]);
    vsm.discardPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it('keeps dense references opt-in on every level, with explicit index limits taking precedence', () => {
    const fine = { enabled: true, fineClusterReferences: true };
    expect(validateVirtualShadowMapProfile(fine)).toBeUndefined();
    expect(validateVirtualShadowMapProfile({ ...fine, fineClusterReferences: 1 })).toContain(
      'fineClusterReferences',
    );
    expect(normalizeVirtualShadowMapOptions(true).fineClusterReferences).toBe(false);
    expect(
      normalizeVirtualShadowMapOptions({ ...fine, fineClusterReferences: false })
        .fineClusterReferences,
    ).toBe(false);
    expect(normalizeVirtualShadowMapOptions(fine)).toMatchObject({
      fineClusterReferences: true,
      maxWindowClusterIndices: 65536,
      maxRasterWindows: 64,
      clipmapLevels: 3,
      firstLevelExtent: 64,
      maxPhysicalPages: 1024,
    });
    expect(
      normalizeVirtualShadowMapOptions({ ...fine, maxWindowClusterIndices: 65536 })
        .fineClusterReferences,
    ).toBe(false);
  });

  it('reads a committed native VSM frame using polling tickets without a promise reader', async () => {
    const { env, input, vsm, clusterController } = makeClusterWindowFixture(2);
    let next = 0;
    const pending = new Map<number, Uint8Array>();
    const delayed = new Set<number>();
    let truncate = false;
    const render = () => {
      const plan = vsm.prepareFrame({
        ...input,
        deferredPath: false,
        forwardDepthReceiver: true,
        options: { enabled: true, captureProjectedShadow: true, attributionStats: true },
      });
      if (!plan) throw new Error('Expected a Forward shadow plan');
      vsm.commitPreparedFrame();
      return plan;
    };
    const first = render();
    expect(env.assets.readBuffer).toBeUndefined();
    env.assets.beginReadBuffer = (id, size) => {
      const ticket = next++;
      const bytes = new Uint8Array(size);
      if (id === first.countersBuffer) {
        expect(size).toBe(VSM_COUNTERS_BYTES);
        const counters = new Uint32Array(bytes.buffer);
        counters[VSM_COUNTER_REQUESTED_PAGES] = 11;
        counters[VSM_COUNTER_HIT_PAGES] = 7;
      }
      if (id === first.projectedShadowReadbackBuffer) bytes[0] = 127;
      pending.set(ticket, bytes);
      return ticket;
    };
    env.assets.pollReadBuffer = (ticket) => {
      if (!delayed.has(ticket)) {
        delayed.add(ticket);
        return undefined;
      }
      const bytes = pending.get(ticket);
      pending.delete(ticket);
      return truncate ? bytes?.subarray(0, 4) : bytes;
    };
    const [tel, ownership, attr] = await Promise.all([
      vsm.readGpuTelemetry(),
      vsm.readGpuOwnership(),
      vsm.readGpuAttribution(),
    ]);
    expect(tel).toMatchObject({ frameIndex: 1, requestedPages: 11, hitPages: 7 });
    expect(ownership?.frameIndex).toBe(1);
    expect(attr?.projectedShadow?.rgba[0]).toBe(127);
    expect(pending.size).toBe(0);
    const late = vsm.readGpuOwnership();
    render();
    expect(await late).toBeUndefined();
    expect(pending.size).toBe(0);
    expect(vsm.diagnostics?.lifecycle.droppedLateReadbacks).toBe(1);
    truncate = true;
    expect(await vsm.readGpuTelemetry()).toBeUndefined();
    env.assets.beginReadBuffer = () => undefined;
    expect(await vsm.readGpuTelemetry()).toBeUndefined();
    vsm.dispose();
    clusterController.dispose();
  });

  it('bounds stalled native copies and drains expired tickets before new reads', async () => {
    const { vsm, env, input, clusterController } = makeClusterWindowFixture(1);
    let next = 0;
    let ready = false;
    env.assets.beginReadBuffer = () => next++;
    env.assets.pollReadBuffer = () => (ready ? new Uint8Array(VSM_COUNTERS_BYTES) : undefined);
    vsm.prepareFrame(input);
    vsm.commitPreparedFrame();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const pending = Array.from({ length: 20 }, () => vsm.readGpuTelemetry());
      expect(next).toBe(12);
      clock.mockReturnValue(10_001);
      await vi.advanceTimersByTimeAsync(1);
      expect((await Promise.all(pending)).every((value) => value === undefined)).toBe(true);
      expect(await vsm.readGpuTelemetry()).toBeUndefined();
      expect(next).toBe(12);
      ready = true;
      expect((await vsm.readGpuTelemetry())?.frameIndex).toBe(1);
      expect(next).toBe(13);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it.each([
    'replace',
    'disable',
    'discard',
  ] as const)('retires an aborted pool according to submitted views (%s)', async (mode) => {
    const { env, vsm, fix, input, clusterController } = makeClusterWindowFixture(2);
    const completions: (() => void)[] = [];
    env.kernel.onSubmittedWorkDone = () => new Promise<void>((done) => completions.push(done));
    try {
      const row = fix.objects.get(1);
      if (!row) throw new Error('Missing static caster');
      fix.objects.set(1, { ...row, objFlags: row.objFlags | OBJ_FLAG_STATIC });
      const regular = { ...input, clusterConfig: resolveClusterLodConfig(false) };
      vsm.beginFrameBatch();
      const view = vsm.prepareFrame(regular);
      if (!view?.staticDepthPoolBuffer) throw new Error('Expected separate static depth');
      const buffers = [view.depthPoolBuffer, view.staticDepthPoolBuffer, view.windowsBuffer];
      if (mode === 'discard') vsm.discardPreparedFrame();
      else vsm.commitPreparedFrame();
      vsm.abortFrameBatch();
      expect(vsm.diagnostics?.committedSubmissionSerial).toBe(0);

      const next = vsm.prepareFrame({
        ...regular,
        options: { enabled: mode !== 'disable', maxPhysicalPages: 128 },
      });
      expect(!!next).toBe(mode !== 'disable');
      for (const id of buffers) expect(env.liveBuffers.has(id)).toBe(mode !== 'discard');
      for (const done of completions) done();
      await Promise.resolve();
      for (const id of buffers) expect(env.destroyed.filter((b) => b === id)).toHaveLength(1);
      if (next) expect(env.liveBuffers.has(next.depthPoolBuffer)).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('invalidates both sides of mixed cluster admission without losing unrelated pages', () => {
    const { input, fix, vsm, clusterController } = makeClusterWindowFixture(5);
    const prepare = (ids: number[], maxShadowInstances = 2, target = 3) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        rowToObjectId: ids,
        options: { enabled: true, clipmapLevels: 3, firstLevelExtent: 48 },
        clusterConfig: resolveClusterLodConfig({
          maxShadowInstances,
          shadowTargetPixelsPerEdge: target,
        }),
      });
      clusterController.endFrame();
      if (!plan) throw new Error('Expected a mixed VSM plan');
      return plan.diagnostics;
    };
    const first = prepare([1, 2, 3, 4], 4);
    vsm.commitPreparedFrame();
    expect(prepare([2, 1, 4, 3], 4).invalidRectCount).toBe(0);
    vsm.commitPreparedFrame();
    // Forced interior demotion (cap 4 -> 2) invalidates both demoted casters across all 3 levels.
    const next = prepare([1, 2, 3, 4], 2);
    expect(next.cacheMode).toBe('cached');
    expect(next.projectionGeneration).toBe(first.projectionGeneration);
    expect(next.invalidationReasons).toEqual(['bounds-update']);
    expect(next.invalidRectCount).toBe(6);
    vsm.discardPreparedFrame();
    // A rejected first view leaves both footprints dirty without changing the pool.
    vsm.beginFrameBatch();
    expect(prepare([1, 2, 3, 4], 2).invalidRectCount).toBe(6);
    vsm.discardPreparedFrame();
    vsm.abortFrameBatch();
    vsm.beginFrameBatch();
    expect(prepare([1, 2, 3, 4], 2).invalidRectCount).toBe(6);
    vsm.commitPreparedFrame();
    expect(prepare([1, 2, 3, 4], 2).invalidRectCount).toBe(0);
    vsm.commitPreparedFrame();
    vsm.abortFrameBatch();
    // Both submitted views may have changed the pages. Rebuild once, then keep local updates.
    const retry = prepare([1, 2, 3, 4], 2);
    expect(retry.fullLayerInvalidated).toBe(true);
    expect(retry.resetReason).toBe('manual-invalidation');
    expect(retry.invalidRectCount).toBe(0);
    vsm.commitPreparedFrame();
    // Sticky-NewOnly retains [1, 2] across row reorder at constant cap=2 with 0 invalidations.
    expect(prepare([1, 3, 2, 4], 2)).toMatchObject({ cacheMode: 'cached', invalidRectCount: 0 });
    vsm.commitPreparedFrame();

    // Raising cap 2 -> 4 promotes [3, 4] cleanly with 6 local rects, then lowering 4 -> 2 demotes them.
    expect(prepare([1, 2, 3, 4], 4).invalidRectCount).toBe(6);
    vsm.commitPreparedFrame();
    expect(prepare([1, 2, 3, 4], 2).invalidRectCount).toBe(6);
    vsm.commitPreparedFrame();

    // A missing outgoing row has no safe footprint. A changed projection
    // policy also requires a full rebuild, even when admission is unchanged.
    fix.objects.delete(2);
    expect(prepare([1, 3, 4], 2).resetReason).toBe('config-changed');
    vsm.commitPreparedFrame();
    expect(prepare([1, 3, 4], 2, 4).resetReason).toBe('config-changed');
    vsm.commitPreparedFrame();
    // Crossing mixed: true -> false with unchanged admitted rows stays cached.
    expect(prepare([1, 3], 2, 4)).toMatchObject({
      cacheMode: 'cached',
      fullLayerInvalidated: false,
      resetReason: null,
      invalidRectCount: 0,
    });
    vsm.commitPreparedFrame();
  });

  it('never truncates mixed admission bounds when scene invalidations consume the budget', () => {
    const { input, vsm, clusterController } = makeClusterWindowFixture(4);
    const prepare = (ids: number[], maxShadowInstances: number) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        rowToObjectId: ids,
        clusterConfig: resolveClusterLodConfig({ maxShadowInstances }),
      });
      clusterController.endFrame();
      return plan?.diagnostics;
    };
    prepare([1, 2, 3], 3);
    vsm.commitPreparedFrame();
    const sceneBoxes = VSM_MAX_INVALID_BOXES - 1;
    for (let i = 0; i < sceneBoxes; i++) vsm.recordInvalidatedWorldBounds(-1, 0, -1, 1, 1, 1);
    // Demoting 2 interior casters (cap 3 -> 1) adds 2 boxes on top of 255 scene boxes (> 256).
    const overflow = prepare([1, 2, 3], 1);
    expect(overflow?.fullLayerInvalidated).toBe(true);
    expect(overflow?.invalidRectCount).toBe(0);
    vsm.discardPreparedFrame();
    expect(prepare([1, 2, 3], 3)?.invalidRectCount).toBe(sceneBoxes * 3);
  });

  it('sizes packed VSM indirect draws by admitted caster across all three levels', () => {
    const { env, vsm, input, clusterController } = makeClusterWindowFixture(2200);
    const prepare = (maxShadowInstances: number, maxRasterWindows: number) => {
      clusterController.beginFrame(true);
      const plan = vsm.prepareFrame({
        ...input,
        deferredPath: false,
        forwardDepthReceiver: true,
        options: {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          clipmapLevels: 3,
          maxRasterWindows,
        },
        clusterConfig: resolveClusterLodConfig({ enabled: true, maxShadowInstances }),
      });
      if (!plan) throw new Error('Expected an active Forward VSM plan');
      vsm.commitPreparedFrame();
      clusterController.endFrame();
      expect(clusterController.activePlans).toHaveLength(0);
      expect(plan.clusterViews).toHaveLength(3);
      expect(plan.regularCasterCount).toBe(2200 - maxShadowInstances);
      expect(plan.totalClusterWindowPairs).toBe(3 * maxShadowInstances * maxRasterWindows);
      const bytes = env.liveBuffers.get(plan.clusterIndirectArgsBuffer)?.size ?? 0;
      expect(bytes).toBeGreaterThanOrEqual(maxShadowInstances * 3 * 20);
      expect(bytes).toBeLessThan(2 * maxShadowInstances * 3 * 20);
      expect(plan.diagnostics.clusterAdmission?.map((v) => [v.admitted, v.fallbackOnly])).toEqual(
        Array(3).fill([maxShadowInstances, 2200 - maxShadowInstances]),
      );
      return plan;
    };
    const limited = prepare(256, 128);
    // Shrinking the window count keeps the pair count below its old capacity.
    // More casters still need additional indirect records.
    const expanded = prepare(2200, 8);
    expect(expanded.clusterIndirectArgsBuffer).not.toBe(limited.clusterIndirectArgsBuffer);
    const wider = prepare(2200, 128);
    expect(wider.totalRasterDrawCount).toBe(6600);
    expect(env.liveBuffers.get(wider.clusterWindowIndicesBuffer)?.size).toBe(33_554_432);
    vsm.dispose();
    clusterController.dispose();
  });

  it('leaves regular programs lazy for consumers that replace the plan resolver', () => {
    const { env, input, clusterController, vsm } = makeClusterWindowFixture(3);
    const register = env.assets.registerShaderProgram.bind(env.assets);
    let attempts = 0;
    env.assets.registerShaderProgram = (desc) => {
      if (desc.label?.startsWith('vsm.raster.')) {
        attempts++;
        return kernelErr('kernel-shader-compile-failed', 'test', 'default program', 'unavailable');
      }
      return register(desc);
    };
    const plan = vsm.prepareFrame({ ...input, clusterConfig: resolveClusterLodConfig(false) });
    if (!plan) throw new Error('Missing plan for custom raster programs');
    const shaders: typeof plan.shaders = {
      ...plan.shaders,
      resolveRasterShader: () => 777 as ShaderProgramId,
    };
    expect(plan.regularDraws.map((draw) => shaders.resolveRasterShader(draw.rasterLayout))).toEqual(
      [777, 777, 777],
    );
    expect(attempts).toBe(0);
    vsm.discardPreparedFrame();
    vsm.dispose();
    clusterController.dispose();
  });

  it('bounds 24 Cluster LOD instances strictly under 128 MiB deviceLimits and shares one immutable orthographic cut across all default levels', () => {
    const { env, maxStorage, fix, clusterController, vsm, input } = makeClusterWindowFixture(24);
    const plan = vsm.prepareFrame(input);

    expect(plan?.active).toBe(true);
    expect(plan?.diagnostics.clusterInstanceCandidateCount).toBe(24);
    expect(clusterController.activePlans).toHaveLength(0);
    expect(plan?.clusterViews.map((v) => v.viewKey)).toEqual([
      'vsm-outer-2',
      'vsm-middle-1',
      'vsm-near-0',
    ]);
    expect(plan?.totalRasterDrawCount).toBe(3 * 24);
    expect(plan?.totalClusterWindowPairs).toBe(3 * 24 * 32);
    expect(env.lastWriteBytes.get(plan?.rasterDrawsBuffer ?? 0)).toBe(3 * 24 * 256);
    for (const buf of env.liveBuffers.values()) {
      expect(buf.size).toBeLessThanOrEqual(maxStorage);
    }
    const winIdxSize = env.liveBuffers.get(plan?.clusterWindowIndicesBuffer ?? 0)?.size ?? 0;
    expect(winIdxSize).toBeLessThanOrEqual(33_554_432);
    for (const view of plan?.clusterViews ?? []) {
      expect(view.draws.every((d) => d.rowSliceBuffer === 0)).toBe(true);
      const vsmBatch = view.dispatches[0];
      expect(vsmBatch?.decisionsBuffer).toBe(0);
      expect(vsmBatch?.countersBuffer).toBe(0);
      expect(vsmBatch?.orthographicErrorsBuffer).toBeGreaterThan(0);
      expect(vsmBatch?.orthographicErrorsBuffer).toBe(
        plan?.clusterViews[0]?.dispatches[0]?.orthographicErrorsBuffer,
      );
      expect(vsmBatch?.outputIndexBuffer).toBe(0);
      expect(vsmBatch?.drawPairsBuffer).toBe(0);
    }
    vsm.commitPreparedFrame();

    // The high eight bits of a packed cluster index select its window. Large
    // vertex IDs and unsupported storage bindings must never alias a window.
    const mesh = fix.meshesById.get(10 as MeshId);
    if (!mesh) throw new Error('Missing caster fixture');
    fix.meshesById.set(mesh.meshId, { ...mesh, vertexCount: 0x1000001 });
    const oversized = vsm.prepareFrame(input);
    expect(oversized?.active).toBe(true);
    expect(oversized?.clusterBatches).toHaveLength(0);
    expect(oversized?.regularCasterCount).toBe(24);
    expect(oversized?.totalRasterDrawCount).toBe(24);
    vsm.commitPreparedFrame();
    const original = plan?.clusterViews[0]?.dispatches[0]?.orthographicErrorsBuffer;
    if (!original) throw new Error('Missing VSM error table');
    expect(env.liveBuffers.has(original)).toBe(true);
    for (let i = 0; i < 4; i++) {
      clusterController.beginFrame(true);
      clusterController.endFrame();
    }
    expect(env.liveBuffers.has(original)).toBe(false);
    fix.meshesById.set(mesh.meshId, mesh);
    const refreshed = vsm.prepareFrame(input);
    const second = refreshed?.clusterViews[0]?.dispatches[0]?.orthographicErrorsBuffer;
    if (!second) throw new Error('Missing rebuilt table');
    expect(second).not.toBe(original);
    vsm.commitPreparedFrame();
    clusterController.unregisterAsset(mesh.meshId);
    expect(env.liveBuffers.has(second)).toBe(false);
    vsm.dispose();
    clusterController.dispose();
  });

  it('updates only changed VSM input records and replays abandoned uploads', () => {
    const { env, input, fix, vsm } = makeClusterWindowFixture(3);
    const regular = { ...input, clusterConfig: resolveClusterLodConfig(undefined) };
    const row = fix.objects.get(2);
    const material = fix.materialsByKey.get('m0');
    if (!row || !material) throw new Error('Missing caster');
    const world = new Float32Array(row.world);
    const materialId = 21 as MaterialId;
    const params = new Float32Array(material.params);
    fix.objects.set(2, { ...row, world, materialId });
    fix.materialsById.set(materialId, { ...material, materialId, params, masked: true });
    fix.materialMetaById.set(materialId, { renderStateBits: 0 } as DirectRowIndirectMaterialMeta);
    const writes = vi.spyOn(env.assets, 'writeBuffer');
    const prepare = (count = 3) => {
      writes.mockClear();
      const plan = vsm.prepareFrame({
        ...regular,
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
      });
      if (!plan) throw new Error('Missing VSM plan');
      const ranges = (buffer: BufferId) =>
        writes.mock.calls
          .filter(([id]) => id === buffer)
          .map(([, offset, bytes]) => [offset, bytes.length]);
      expect(ranges(plan.frameUniformBuffer)).toHaveLength(1);
      return [ranges(plan.regularCastersBuffer), ranges(plan.rasterDrawsBuffer)];
    };
    const full = [[[0, 144]], [[0, 768]]];
    expect(prepare()).toEqual(full);
    vsm.commitPreparedFrame();
    expect(prepare()).toEqual([[], []]);
    vsm.commitPreparedFrame();

    world[12] = 1;
    expect(prepare()).toEqual([[[48, 48]], []]);
    vsm.commitPreparedFrame();
    params[6] = 0.375;
    expect(prepare()).toEqual([[], [[256, 256]]]);
    vsm.discardPreparedFrame();
    expect(prepare()).toEqual(full);
    vsm.commitPreparedFrame();
    vsm.beginFrameBatch();
    world[12] = 2;
    expect(prepare()).toEqual([[[48, 48]], []]);
    vsm.commitPreparedFrame();
    vsm.abortFrameBatch();
    expect(prepare()).toEqual(full);
    vsm.commitPreparedFrame();

    // Decoupled u_draw.metaU.w keeps unchanged prefix draws bit-identical on tail shrink and grow.
    expect(prepare(2)).toEqual([[], []]);
    vsm.commitPreparedFrame();
    expect(prepare()).toEqual([[[96, 48]], [[512, 256]]]);
    vsm.commitPreparedFrame();
    vsm.recover();
    expect(prepare()).toEqual(full);
  });

  it('keeps submitted work slices alive across a discarded partial replacement', async () => {
    const { env, vsm, input, fix, clusterController } = makeClusterWindowFixture(33);
    const completions: (() => void)[] = [];
    env.kernel.onSubmittedWorkDone = () => new Promise<void>((done) => completions.push(done));
    const prepare = (count: number) => {
      const plan = vsm.prepareFrame({
        ...input,
        options: {
          enabled: true,
          firstLevelExtent: 32,
          maxPhysicalPages: 256,
          maxRasterWindows: 4,
        },
        clusterConfig: resolveClusterLodConfig(false),
        rowToObjectId: fix.rowToObjectId.subarray(0, count),
      });
      if (!plan) throw new Error('Missing shadow plan');
      return plan;
    };
    try {
      const first = prepare(4);
      vsm.commitPreparedFrame();
      const partial = prepare(17);
      expect(partial.regularCastersBuffer).not.toBe(first.regularCastersBuffer);
      expect(partial.rasterDrawsBuffer).toBe(first.rasterDrawsBuffer);
      vsm.discardPreparedFrame();
      // A resize replaces both the unsubmitted caster slice and the inherited raster slice.
      const before = new Set(env.liveBuffers.keys());
      const wait = env.kernel.onSubmittedWorkDone;
      const unavailable = new Error('Completion unavailable');
      env.kernel.onSubmittedWorkDone = () => {
        throw unavailable;
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => prepare(33)).toThrow(unavailable);
        expect(new Set(env.liveBuffers.keys())).toEqual(before);
      }
      env.kernel.onSubmittedWorkDone = wait;
      const retry = prepare(33);
      expect(retry.rasterDrawsBuffer).not.toBe(first.rasterDrawsBuffer);
      expect(env.liveBuffers.has(partial.regularCastersBuffer)).toBe(false);
      expect(env.liveBuffers.has(first.regularCastersBuffer)).toBe(true);
      expect(env.liveBuffers.has(first.rasterDrawsBuffer)).toBe(true);
      for (const done of completions) done();
      await Promise.resolve();
      expect(env.liveBuffers.has(first.regularCastersBuffer)).toBe(false);
      expect(env.liveBuffers.has(first.rasterDrawsBuffer)).toBe(false);
      expect(env.liveBuffers.has(retry.rasterDrawsBuffer)).toBe(true);
    } finally {
      vsm.dispose();
      clusterController.dispose();
    }
  });

  it('rejects a failed caster upload and retries even after an erroneous commit', () => {
    const { env, input, fix, vsm } = makeClusterWindowFixture(1);
    const regular = { ...input, clusterConfig: resolveClusterLodConfig(undefined) };
    const first = vsm.prepareFrame(regular);
    const caster = fix.objects.get(1);
    if (!first || !caster) throw new Error('Missing caster');
    vsm.commitPreparedFrame();
    const world = new Float32Array(caster.world);
    world[12] = 1;
    fix.objects.set(1, { ...caster, world });
    const write = env.assets.writeBuffer;
    let attempts = 0;
    env.assets.writeBuffer = (id, offset, data) => {
      if (id === first.regularCastersBuffer && ++attempts === 1) {
        return kernelErr('kernel-backend-runtime-error', 'VSM test', 'upload', 'injected failure');
      }
      return write(id, offset, data);
    };
    expect(vsm.prepareFrame(regular)).toBeUndefined();
    expect(vsm.currentPlan).toBeUndefined();
    expect(vsm.diagnostics?.fallbackReason).toBe('resource-allocation-failed');
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(1);
    // A retry must repack the current bounds even if the caller moves the same object again.
    world[12] = 2;
    for (let i = 0; i < 2; i++) {
      expect(vsm.prepareFrame(regular)?.active).toBe(true);
      vsm.commitPreparedFrame();
    }
    expect(attempts).toBe(2);
    const bytes = env.writes.get(first.regularCastersBuffer);
    if (!bytes) throw new Error('Missing uploaded bounds');
    expect(new Float32Array(bytes.buffer, bytes.byteOffset, 1)[0]).toBe(1.5);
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
    objs.updateParams(opaqueRow, [1, 1, 1, 0.5, 0, 0, 0, 0], 0, 0);
    expect(objs.staticShadowChanges.hasChanges).toBe(false);
    objs.updateParams(maskedRow, [1, 1, 1, 0.5, 0, 0, 0, 0], 0, 0);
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

describe('VSM directional cache key and transactional submission (P0 / R0-02 / R0-03)', () => {
  it('normalizes directional light vectors with exact scale cancellation (R1-01) and guards non-finite or zero inputs', () => {
    const a = normalizeVsmLightDirection([-0.5, -1.0, -0.3]);
    const b = normalizeVsmLightDirection([-50, -100, -30]);
    expect(a).toEqual(b);

    const k1 = normalizeVsmLightDirection([1, -1, 1]);
    const k3 = normalizeVsmLightDirection([3, -3, 3]);
    const kHalf = normalizeVsmLightDirection([0.5, -0.5, 0.5]);
    expect(k3).toEqual(k1);
    expect(kHalf).toEqual(k1);
    expect(Object.is(k1[0], k3[0])).toBe(true);
    expect(Object.is(k1[1], k3[1])).toBe(true);
    expect(Object.is(k1[2], k3[2])).toBe(true);

    const scaleState = createVsmRetainedProjectionState();
    const frame = {
      cameraPos: [0, 4, 6] as const,
      cameraForward: [0, -0.4, -0.9165] as const,
      firstLevelExtent: 32,
      shadowDistance: 45,
      maxPhysicalPages: 1024,
    };
    const sequence = [
      [1, -1, 1],
      [3, -3, 3],
      [1, -1, 1],
    ] as const;
    const samples = sequence.map((lightDir) => {
      const r = computeNearLayerVsmProjection({ ...frame, lightDir }, scaleState);
      return {
        generation: r.projectionGeneration,
        reason: r.resetReason,
        light: [...r.lightVp],
        outer: [...r.coarseLightVp],
        cull: [...r.cullLightVp],
      };
    });
    expect(samples.map((x) => x.generation)).toEqual([1, 1, 1]);
    expect(samples.map((x) => x.reason)).toEqual(['cold-start', undefined, undefined]);
    expect(samples[1]?.light).toEqual(samples[0]?.light);
    expect(samples[2]?.light).toEqual(samples[0]?.light);
    expect(samples[1]?.outer).toEqual(samples[0]?.outer);
    expect(samples[1]?.cull).toEqual(samples[0]?.cull);

    // Opposite direction still bumps generation cleanly
    const flipped = computeNearLayerVsmProjection({ ...frame, lightDir: [-1, 1, -1] }, scaleState);
    expect(flipped.resetReason).toBe('light-direction-changed');
    expect(flipped.projectionGeneration).toBe(2);
    expect(normalizeVsmLightDirection(undefined)).toEqual(VSM_DEFAULT_NORMALIZED_LIGHT_DIR);
    expect(normalizeVsmLightDirection([0, 0, 0])).toEqual(VSM_DEFAULT_NORMALIZED_LIGHT_DIR);
    expect(normalizeVsmLightDirection([Number.NaN, -1, 0])).toEqual(
      VSM_DEFAULT_NORMALIZED_LIGHT_DIR,
    );
    expect(normalizeVsmLightDirection([Number.POSITIVE_INFINITY, -1, 0])).toEqual(
      VSM_DEFAULT_NORMALIZED_LIGHT_DIR,
    );

    const state = createVsmRetainedProjectionState();
    const p1 = computeNearLayerVsmProjection(
      { cameraPos: [0, 4, 6], cameraForward: [0, -0.4, -0.9], lightDir: [0, -1, 0] },
      state,
    );
    expect(p1.resetReason).toBe('cold-start');
    const pNan = computeNearLayerVsmProjection(
      { cameraPos: [0, 4, 6], cameraForward: [0, -0.4, -0.9], lightDir: [Number.NaN, 0, 0] },
      state,
    );
    expect(pNan.lightDir).toEqual(VSM_DEFAULT_NORMALIZED_LIGHT_DIR);
    expect(Number.isFinite(state.lightDirX)).toBe(true);
    expect(Number.isFinite(state.lightDirY)).toBe(true);
    expect(Number.isFinite(state.lightDirZ)).toBe(true);
  });

  it('triggers light-direction-changed on 0.02 deg and sub-0.001 deg turns, continuous steps, and A->B->A without tolerance', () => {
    const dirAtDeg = (deg: number): readonly [number, number, number] => {
      const r = (deg * Math.PI) / 180;
      return [Math.sin(r) * 0.6, -0.8, Math.cos(r) * 0.6];
    };
    const state = createVsmRetainedProjectionState();
    const base = {
      cameraPos: [0, 4, 6] as const,
      cameraForward: [0, -0.4, -0.9165] as const,
      firstLevelExtent: 32,
    };
    const f0 = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(0) }, state);
    expect(f0.resetReason).toBe('cold-start');
    expect(f0.projectionGeneration).toBe(1);

    const same = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(0) }, state);
    expect(same.resetReason).toBeUndefined();
    expect(same.projectionGeneration).toBe(1);

    const turn002 = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(0.02) }, state);
    expect(turn002.resetReason).toBe('light-direction-changed');
    expect(turn002.projectionGeneration).toBe(2);

    const backA = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(0) }, state);
    expect(backA.resetReason).toBe('light-direction-changed');
    expect(backA.projectionGeneration).toBe(3);

    const tiny = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(0.0005) }, state);
    expect(tiny.resetReason).toBe('light-direction-changed');
    expect(tiny.projectionGeneration).toBe(4);

    let gen = tiny.projectionGeneration;
    for (let step = 1; step <= 6; step++) {
      const p = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(step * 0.02) }, state);
      expect(p.resetReason).toBe('light-direction-changed');
      gen += 1;
      expect(p.projectionGeneration).toBe(gen);
    }
    const stopped = computeNearLayerVsmProjection({ ...base, lightDir: dirAtDeg(6 * 0.02) }, state);
    expect(stopped.resetReason).toBeUndefined();
    expect(stopped.projectionGeneration).toBe(gen);
  });

  it('preserves narrow invalidation scopes and enforces R0-03 dual abort sequences with dirty-box retention', () => {
    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(2);
    const dirA = [-0.2, -0.9, -0.35] as const;
    const rad = (0.02 * Math.PI) / 180;
    const dirB = [
      dirA[0] * Math.cos(rad) - dirA[2] * Math.sin(rad),
      dirA[1],
      dirA[0] * Math.sin(rad) + dirA[2] * Math.cos(rad),
    ] as const;
    const mkInput = (
      direction: readonly [number, number, number],
      intensity = 3,
      color: readonly [number, number, number] = [1, 1, 1],
      extent = 32,
    ) => ({
      options: {
        enabled: true,
        firstLevelExtent: extent,
        maxPhysicalPages: 256,
        maxRasterWindows: 16,
      },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      viewWidth: 128,
      viewHeight: 128,
      camera: makeMockCamera(),
      lights: [
        { id: 1, kind: 'directional' as const, direction, color, intensity, castShadow: true },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    });

    // Cold start A -> commit
    const a1 = vsm.prepareFrame(mkInput(dirA));
    expect(a1?.diagnostics.invalidationReasons).toEqual(['cold-start']);
    expect(a1?.diagnostics.submissionState).toBe('prepared');
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(1);
    expect(vsm.diagnostics?.committedProjectionGeneration).toBe(1);
    expect(vsm.diagnostics?.submissionState).toBe('committed');

    // Intensity/color change only -> zero direction invalidation
    const aColor = vsm.prepareFrame(mkInput(dirA, 9.5, [0.8, 0.9, 1.0]));
    expect(aColor?.diagnostics.invalidationReasons).toEqual([]);
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(2);
    expect(vsm.diagnostics?.committedProjectionGeneration).toBe(1);

    // R0-03 Sequence 1: A ok -> edit1 -> B abort -> edit2 -> A ok (reuses committed A + consumes edit1 & edit2)
    vsm.recordInvalidatedWorldBounds(-0.6, 0.4, -2.4, 0.4, 1.4, -1.4);
    const bAbort1 = vsm.prepareFrame(mkInput(dirB));
    expect(bAbort1?.diagnostics.invalidationReasons).toContain('light-direction-changed');
    expect(bAbort1?.diagnostics.committedProjectionGeneration).toBe(1);
    vsm.discardPreparedFrame();
    expect(vsm.diagnostics?.submissionState).toBe('discarded');
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(2);
    expect(vsm.diagnostics?.committedProjectionGeneration).toBe(1);
    vsm.recordInvalidatedWorldBounds(1.0, 0.2, -3.0, 1.8, 1.2, -2.2);

    const aResume = vsm.prepareFrame(mkInput(dirA));
    expect(aResume?.diagnostics.invalidationReasons).toEqual(['bounds-update']);
    expect(aResume?.diagnostics.invalidRectCount).toBe(6);
    expect(aResume?.diagnostics.projectionGeneration).toBe(1);
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedSubmissionSerial).toBe(3);

    // R0-03 Sequence 2: A ok -> editBefore -> B abort -> B ok (triggers light-direction-changed vs A, 0 stale A)
    vsm.recordInvalidatedWorldBounds(-0.4, 0.5, -2.2, 0.4, 1.5, -1.6);
    const bAbort2 = vsm.prepareFrame(mkInput(dirB));
    expect(bAbort2?.diagnostics.invalidationReasons).toContain('light-direction-changed');
    vsm.discardPreparedFrame();
    const bCommit = vsm.prepareFrame(mkInput(dirB));
    expect(bCommit?.diagnostics.invalidationReasons).toContain('light-direction-changed');
    expect(bCommit?.diagnostics.resetReason).toBe('light-direction-changed');
    expect(bCommit?.diagnostics.projectionGeneration).toBe(2);
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedProjectionGeneration).toBe(2);

    // Narrow scopes: manual-invalidation and config-changed bump generation without light-direction-changed
    vsm.invalidate();
    const manual = vsm.prepareFrame(mkInput(dirB));
    expect(manual?.diagnostics.invalidationReasons).toEqual(['manual-invalidation']);
    expect(manual?.diagnostics.resetReason).toBe('manual-invalidation');
    expect(manual?.diagnostics.projectionGeneration).toBe(3);
    vsm.commitPreparedFrame();

    const cfg = vsm.prepareFrame(mkInput(dirB, 3, [1, 1, 1], 48));
    expect(cfg?.diagnostics.invalidationReasons).toEqual(['config-changed']);
    expect(cfg?.diagnostics.resetReason).toBe('config-changed');
    expect(cfg?.diagnostics.projectionGeneration).toBe(4);
    vsm.commitPreparedFrame();

    // Ownership decoder flags stale-generation occupied tail slots if any remain
    const pt = new Uint32Array(32768);
    const pf = new Uint32Array(32768);
    const sm = new Uint32Array(16);
    sm[0] = 1;
    sm[1] = 5;
    sm[3] = 4;
    pt[5] = 1;
    sm[4] = 1;
    sm[5] = 9;
    sm[7] = 3; // stale generation tail slot
    const snap = decodeVirtualShadowMapOwnership({
      pageTableWords: pt,
      pageFlagsWords: pf,
      slotMetaWords: sm,
      maxPhysicalPages: 4,
      frameIndex: 5,
      committedSubmissionSerial: 5,
      projectionGeneration: 4,
    });
    expect(snap.staleGenerationOccupiedSlots).toBe(1);
    expect(snap.bidirectionalOwnershipErrors).toBeGreaterThan(0);

    vsm.dispose();
    clusterController.dispose();
  });

  it('strips unreachable HWRT dynamic branch from VSM deferred lighting while preserving #6243 HWRT on CSM and single contact shadow multiply (R1-02)', () => {
    const vsmWgsl = buildKernelDeferredLightingWgsl({ directionalShadow: 'virtual' });
    const csmWgsl = buildKernelDeferredLightingWgsl({ directionalShadow: 'cascaded' });
    expect(vsmWgsl).toContain('projected_visibility');
    expect(vsmWgsl).not.toContain('shadow_pcss_params.z');
    expect(vsmWgsl).not.toContain('t_shadow_csm');
    expect(vsmWgsl).not.toContain('eval_dir_shadow_unified');
    expect(vsmWgsl).not.toContain('sample_cascade_pcf');
    expect((vsmWgsl.match(/contact_applied = true;/g) ?? []).length).toBe(1);
    expect(csmWgsl).toContain('t_shadow_csm');
    expect(csmWgsl).toContain('u_view.shadow_pcss_params.z > 0.5');
    expect((csmWgsl.match(/contact_applied = true;/g) ?? []).length).toBe(2);
  });

  it('separates staleProjectionMappedPages from oldProjectionValidHits across 0 / WRITABLE / CACHE_HIT flags and binds readGpuOwnership strictly to committed frames (R1-04)', async () => {
    // Part 1: 3-state page flags (0, WRITABLE, CACHE_HIT) on an old-generation mapped slot
    const flagsCases = [
      { flag: 0, expectedCacheHit: 0, expectedWritable: 0, expectedOldValidHit: 0 },
      {
        flag: VSM_PAGE_FLAG_WRITABLE,
        expectedCacheHit: 0,
        expectedWritable: 1,
        expectedOldValidHit: 0,
      },
      {
        flag: VSM_PAGE_FLAG_CACHE_HIT,
        expectedCacheHit: 1,
        expectedWritable: 0,
        expectedOldValidHit: 1,
      },
    ] as const;
    for (const tc of flagsCases) {
      const pt = new Uint32Array(32768);
      const pf = new Uint32Array(32768);
      const sm = new Uint32Array(16);
      pt[0] = 1; // page 0 -> slot 0
      pf[0] = tc.flag;
      sm[0] = VSM_SLOT_FLAG_OCCUPIED;
      sm[1] = 0; // packed (0, 0)
      sm[3] = 1; // slot generation = 1 (stale vs current generation = 2)
      const decoded = decodeVirtualShadowMapOwnership({
        pageTableWords: pt,
        pageFlagsWords: pf,
        slotMetaWords: sm,
        maxPhysicalPages: 4,
        frameIndex: 2,
        committedSubmissionSerial: 2,
        projectionGeneration: 2,
      });
      expect(decoded.cacheHitPages).toBe(tc.expectedCacheHit);
      expect(decoded.writablePages).toBe(tc.expectedWritable);
      expect(decoded.staleProjectionMappedPages).toBe(1);
      expect(decoded.oldProjectionValidHits).toBe(tc.expectedOldValidHit);
      expect(decoded.bidirectionalOwnershipErrors).toBe(2); // 1 stale slot + 1 stale table entry
    }

    // Part 2: readGpuOwnership across prepared, discard, same-generation late readback, and pool swap
    const env = createMockVsmAssetEnv();
    const backing = new Map<number, Uint8Array>();
    let pendingBarrier: Promise<void> | undefined;
    (env.assets as { readBuffer?: KernelAssetApi['readBuffer'] }).readBuffer = async (
      id: BufferId,
      byteLen: number,
    ) => {
      if (pendingBarrier !== undefined) await pendingBarrier;
      const src = backing.get(id) ?? new Uint8Array(byteLen);
      return src.slice(0, byteLen);
    };

    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(1);
    const dirA = [-0.2, -0.9, -0.35] as const;
    const dirB = [0.25, -0.9, -0.3] as const;
    const mkInput = (direction: readonly [number, number, number], maxPhysicalPages = 64) => ({
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages, maxRasterWindows: 8 },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      viewWidth: 64,
      viewHeight: 64,
      camera: makeMockCamera(),
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction,
          color: [1, 1, 1] as const,
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    });

    // Cold prepared (uncommitted) -> unavailable; cold discarded -> unavailable
    const coldPrep = vsm.prepareFrame(mkInput(dirA));
    expect(coldPrep).toBeDefined();
    expect(await vsm.readGpuOwnership()).toBeUndefined();
    vsm.discardPreparedFrame();
    expect(await vsm.readGpuOwnership()).toBeUndefined();

    // Commit frame A (serial=1, frame=1, generation=1) and populate GPU buffer for A
    const planA = vsm.prepareFrame(mkInput(dirA));
    if (planA === undefined) throw new Error('expected planA');
    const tableEntries = computeVsmTableEntries(planA.clipmapLevels);
    const ptWords = new Uint32Array(tableEntries);
    const pfWords = new Uint32Array(tableEntries);
    const smWords = new Uint32Array(64 * 4);
    ptWords[0] = 1;
    pfWords[0] = VSM_PAGE_FLAG_CACHE_HIT;
    smWords[0] = VSM_SLOT_FLAG_OCCUPIED;
    smWords[1] = 0;
    smWords[3] = 1;
    backing.set(planA.pageTableBuffer, new Uint8Array(ptWords.buffer));
    backing.set(planA.pageFlagsBuffer, new Uint8Array(pfWords.buffer));
    backing.set(planA.slotMetaBuffer, new Uint8Array(smWords.buffer));
    vsm.commitPreparedFrame();

    const snapA = await vsm.readGpuOwnership();
    expect(snapA?.committedSubmissionSerial).toBe(1);
    expect(snapA?.frameIndex).toBe(1);
    expect(snapA?.projectionGeneration).toBe(1);
    expect(snapA?.oldProjectionValidHits).toBe(0);
    expect(snapA?.bidirectionalOwnershipErrors).toBe(0);

    // Frame B prepared (generation=2, uncommitted) -> MUST return undefined, never falsely report A's buffers against gen=2!
    vsm.prepareFrame(mkInput(dirB));
    expect(await vsm.readGpuOwnership()).toBeUndefined();

    // Frame B discarded -> historical snapshot matches A (serial=1, frame=1, gen=1, 0 errors)
    vsm.discardPreparedFrame();
    const afterDiscard = await vsm.readGpuOwnership();
    expect(afterDiscard?.committedSubmissionSerial).toBe(1);
    expect(afterDiscard?.frameIndex).toBe(1);
    expect(afterDiscard?.projectionGeneration).toBe(1);
    expect(afterDiscard?.bidirectionalOwnershipErrors).toBe(0);

    // Same-generation late readback: start readback on A (serial=1, gen=1), advance to A2 (serial=2, gen=1) before readback resolves
    let releaseRead!: () => void;
    pendingBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const inFlightSameGen = vsm.readGpuOwnership();
    vsm.prepareFrame(mkInput(dirA)); // same dirA -> generation stays 1!
    vsm.commitPreparedFrame(); // serial advances to 2, gen still 1
    pendingBarrier = undefined;
    releaseRead();
    expect(await inFlightSameGen).toBeUndefined();
    expect(vsm.diagnostics?.lifecycle.droppedLateReadbacks).toBeGreaterThanOrEqual(1);

    // Pool swap (64 -> 128 pages): uncommitted pool swap + discard -> new pool has no committed frame -> undefined
    vsm.prepareFrame(mkInput(dirA, 128));
    expect(await vsm.readGpuOwnership()).toBeUndefined();
    vsm.discardPreparedFrame();
    expect(await vsm.readGpuOwnership()).toBeUndefined();

    vsm.dispose();
    clusterController.dispose();
  });

  it('enforces P1 uncached fullReset flag, rebuild-on-stop transition, and abort rollback', () => {
    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(2);
    const dirAt = (deg: number): readonly [number, number, number] => {
      const r = (deg * Math.PI) / 180;
      return [Math.sin(r) * 0.55, -0.835, Math.cos(r) * 0.55];
    };
    const mk = (deg: number) => ({
      options: {
        enabled: true,
        firstLevelExtent: 32,
        maxPhysicalPages: 256,
        maxRasterWindows: 16,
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
          id: 1,
          kind: 'directional' as const,
          direction: dirAt(deg),
          color: [1, 1, 1] as const,
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    });

    // Cold start -> cached steady without stop-rebuild
    const cold = vsm.prepareFrame(mk(0));
    expect(cold?.uncachedFullReset).toBe(true);
    expect(cold?.cacheMode).toBe('uncached');
    vsm.commitPreparedFrame();

    const steady0 = vsm.prepareFrame(mk(0));
    expect(steady0?.uncachedFullReset).toBe(false);
    expect(steady0?.cacheMode).toBe('cached');
    expect(steady0?.diagnostics.invalidationReasons).toEqual([]);
    vsm.commitPreparedFrame();

    // Mode 1 (default rebuild-on-stop): turn -> abort stop1 -> commit stop1 (rebuild) -> stop2 (cached)
    const turn1 = vsm.prepareFrame(mk(0.02));
    expect(turn1?.uncachedFullReset).toBe(true);
    expect(turn1?.diagnostics.invalidationReasons).toEqual(['light-direction-changed']);
    vsm.commitPreparedFrame();

    const abortedStop1 = vsm.prepareFrame(mk(0.02));
    expect(abortedStop1?.uncachedFullReset).toBe(true);
    expect(abortedStop1?.diagnostics.invalidationReasons).toEqual(['uncached-stop-rebuild']);
    vsm.discardPreparedFrame();

    const stop1 = vsm.prepareFrame(mk(0.02));
    expect(stop1?.uncachedFullReset).toBe(true);
    expect(stop1?.diagnostics.invalidationReasons).toEqual(['uncached-stop-rebuild']);
    vsm.commitPreparedFrame();

    const stop2 = vsm.prepareFrame(mk(0.02));
    expect(stop2?.uncachedFullReset).toBe(false);
    expect(stop2?.cacheMode).toBe('cached');
    expect(stop2?.diagnostics.invalidationReasons).toEqual([]);
    vsm.commitPreparedFrame();

    // Subsequent turn + bounds overflow preserves full uncached reset on stop frame
    const turn2 = vsm.prepareFrame(mk(0.04));
    expect(turn2?.uncachedFullReset).toBe(true);
    vsm.commitPreparedFrame();
    vsm.markBoundsOverflow();
    const overflowStop = vsm.prepareFrame(mk(0.04));
    expect(overflowStop?.uncachedFullReset).toBe(true);
    expect(overflowStop?.diagnostics.invalidationReasons).toContain('bounds-history-overflow');
    vsm.commitPreparedFrame();

    vsm.dispose();
    clusterController.dispose();
  });

  it('isolates per-level dirty flags (near vs outer) without triggering full-group uncached reset or dropping on abort', () => {
    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(2);
    const input = {
      options: { enabled: true, firstLevelExtent: 32, maxPhysicalPages: 256, maxRasterWindows: 16 },
      supportsCompute: true,
      deferredPath: true,
      isMsaa: false,
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      viewWidth: 128,
      viewHeight: 128,
      camera: makeMockCamera(),
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.2, -0.9, -0.35] as const,
          color: [1, 1, 1] as const,
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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

    vsm.prepareFrame(input);
    vsm.commitPreparedFrame();
    const baseGen = vsm.diagnostics?.committedProjectionGeneration ?? 0;

    vsm.invalidate('near');
    const nearAborted = vsm.prepareFrame(input);
    expect(nearAborted?.uncachedFullReset).toBe(false);
    expect(nearAborted?.diagnostics.dirtyLevelMask).toBe(1);
    expect(nearAborted?.diagnostics.invalidationReasons).toEqual(['level-dirty']);
    expect(nearAborted?.diagnostics.projectionGeneration).toBe(baseGen);
    vsm.discardPreparedFrame();

    const nearCommitted = vsm.prepareFrame(input);
    expect(nearCommitted?.diagnostics.dirtyLevelMask).toBe(1);
    vsm.commitPreparedFrame();

    vsm.invalidate('outer');
    const outerCommitted = vsm.prepareFrame(input);
    expect(outerCommitted?.uncachedFullReset).toBe(false);
    expect(outerCommitted?.diagnostics.dirtyLevelMask).toBe(2);
    expect(outerCommitted?.diagnostics.projectionGeneration).toBe(baseGen);
    vsm.commitPreparedFrame();

    const cleanAfter = vsm.prepareFrame(input);
    expect(cleanAfter?.diagnostics.dirtyLevelMask).toBe(0);
    expect(cleanAfter?.diagnostics.invalidationReasons).toEqual([]);
    vsm.commitPreparedFrame();

    vsm.dispose();
    clusterController.dispose();
  });

  it('attributes mixed references and copied indices to the actual near, middle and outer windows', () => {
    const counters = new Uint32Array(VSM_COUNTERS_WORDS);
    counters[36] = 1;
    counters[37] = 1;
    counters[VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS] = 1;
    counters[VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES] = 6;
    const windows = new Uint32Array(6 * 8);
    // Window order is outer, near, middle. Do not assume level order.
    for (const [w, y] of [256, 0, 128].entries()) windows.set([0, y, 0, y, 0, y, 1, 0], w * 8);
    const words = new Uint32Array(40 + 4 * 3 * 3);
    words.set([384, 387, 768], 5);
    for (const [i, n] of [2, 4, 6].entries()) words.set([n, i * 8, n << 8], 40 + 12 * i);
    words.set([6, 24, 0], 40 + 3 * 11);
    const snap = decodeVirtualShadowMapAttribution({
      frameIndex: 1,
      projectionGeneration: 1,
      clipmapLevels: 3,
      cacheMode: 'uncached',
      boundsConvergenceEnabled: true,
      maxRasterWindows: 3,
      regularCasterCount: 0,
      nearClusterInstanceCount: 1,
      middleClusterInstanceCount: 2,
      outerClusterInstanceCount: 1,
      clusterBatchSlices: ([2, 0, 1, 1] as const).map((levelIndex, i) => ({
        baseDrawOffsetU32: i * 3,
        batchSize: 1,
        references: i < 3,
        levelIndex,
        coarse: levelIndex === 2,
      })),
      countersWords: counters,
      windowsWords: windows,
      pageFlagsWords: new Uint32Array(272 * 128),
      clusterWinCountersWords: words,
      clusterWinCountersHeaderWords: 40,
    });
    expect(snap.levels.map((l) => l.cluster.referenceBytes)).toEqual([16, 24, 8]);
    expect(snap.levels.map((l) => l.cluster.duplicatedTriangles)).toEqual([129, 258, 128]);
    expect(snap.totalCopiedIndexBytes).toBe(24);
    expect(snap.submitTradeoff.distinctVertexIndicesLowerBound).toBeNull();
    expect(snap.windows.map((w) => w.clusterReferences)).toEqual([1, 2, 3]);
  });

  it('decodes P2 per-level and per-window attribution, writablePageBounds, uniqueClustersEmitted vs copiedIndexBytes, and WebGPU submit tradeoff', () => {
    const counters = new Uint32Array(76);
    counters[13] = 4; // regular candidates
    counters[28] = 18; // near requested
    counters[29] = 2; // outer requested
    counters[32] = 18; // near allocated
    counters[33] = 2; // outer allocated
    counters[36] = 2; // near active windows
    counters[37] = 1; // outer active windows
    counters[38] = 0; // near overflow
    counters[39] = 0; // outer overflow
    counters[40] = 2; // reg near rejected bounds
    counters[42] = 3; // reg near rejected page test
    counters[44] = 1; // reg near unique emitted
    counters[46] = 2; // reg near pairs
    counters[48] = 4; // reg near checks
    counters[50] = 24; // reg near dup tris
    counters[52] = 1; // reg actual draws
    counters[53] = 40; // cluster near candidates
    counters[55] = 25; // cluster near rejected bounds
    counters[57] = 30; // cluster near rejected page test
    counters[59] = 10; // cluster near unique emitted
    counters[61] = 16; // cluster near window pairs (6 cross-window extra pairs)
    counters[63] = 960; // cluster near copied indices (3840 bytes)
    counters[65] = 200; // cluster near unique tris
    counters[67] = 30; // cluster near window checks
    counters[69] = 1; // cluster near actual draws

    const maxWindows = 8;
    const windowsWords = new Uint32Array((maxWindows + 2) * 8);
    // Window 0: outer [0, 128]
    windowsWords.set([0, 128, 1, 129, 2, 129, 1, 0], 0);
    // Window 1: near [56, 56]
    windowsWords.set([56, 56, 58, 60, 63, 63, 1, 0], 8);
    // Window 2: near [64, 56]
    windowsWords.set([64, 56, 64, 60, 67, 62, 1, 0], 16);
    // Trailer near at maxWindows (8 * 8 = 64)
    windowsWords.set([1, 2, 58, 60, 67, 63, 1, 0], maxWindows * 8);
    // Trailer outer at (maxWindows + 1) * 8 = 72
    windowsWords.set([0, 1, 1, 129, 2, 129, 1, 0], (maxWindows + 1) * 8);

    const pageFlags = new Uint32Array(18432);
    pageFlags[129 * 128 + 1] = 16; // WRITABLE
    pageFlags[129 * 128 + 2] = 16;
    pageFlags[60 * 128 + 58] = 16;
    pageFlags[60 * 128 + 64] = 16;

    const regIndirect = new Uint32Array(4 * (5 + maxWindows));
    regIndirect[1] = 2; // caster 0 emitted to 2 windows (window 1 & window 2)
    regIndirect[20] = 1;
    regIndirect[21] = 2;

    const clWinCounters = new Uint32Array(32 + 3 * maxWindows * 3);
    // Other batches fail on a subset of these windows. Both mask words
    // can look like real indices and must never enter emission statistics.
    const other = 32 + maxWindows * 3;
    clWinCounters.set([0x8000_0001, 0, 2, 0, 0x8000_0000, 3], other + 3);
    clWinCounters.set([0x8000_0000, 1, 1], 32 + 2 * maxWindows * 3);
    clWinCounters[32 + 1 * 3] = 540; // window 1 used indices
    clWinCounters[32 + 1 * 3 + 1] = 0; // window 1 start offset
    clWinCounters[32 + 2 * 3] = 420; // window 2 used indices
    clWinCounters[32 + 2 * 3 + 1] = 540; // window 2 start offset

    const clWinIndices = new Uint32Array(960);
    for (let i = 0; i < 540; i++) {
      clWinIndices[i] = (1 << 24) | (i % 180);
    }
    for (let i = 0; i < 420; i++) {
      clWinIndices[540 + i] = (2 << 24) | (i % 140);
    }

    const capture = {
      frameIndex: 3,
      projectionGeneration: 2,
      cacheMode: 'uncached',
      boundsConvergenceEnabled: true,
      maxRasterWindows: maxWindows,
      regularCasterCount: 4,
      nearClusterInstanceCount: 2,
      outerClusterInstanceCount: 1,
      clusterBatchSlices: [
        { baseDrawOffsetU32: 0, batchSize: 1, coarse: false },
        { baseDrawOffsetU32: maxWindows, batchSize: 1, coarse: false },
        { baseDrawOffsetU32: 2 * maxWindows, batchSize: 1, coarse: true },
      ],
      countersWords: counters,
      windowsWords,
      pageFlagsWords: pageFlags,
      regularIndirectWords: regIndirect,
      clusterWinCountersWords: clWinCounters,
      clusterWindowIndicesWords: clWinIndices,
      clusterWinCountersHeaderWords: 32,
    } as const;
    const snap = decodeVirtualShadowMapAttribution(capture);

    expect(snap.near.requestedPages).toBe(18);
    expect(snap.outer.requestedPages).toBe(2);
    expect(snap.near.writablePageBounds.empty).toBe(false);
    expect(snap.near.writablePageBounds.minPageX).toBe(58);
    expect(snap.near.writablePageBounds.maxPageX).toBe(67);
    expect(snap.near.writablePageBounds.minPageY).toBe(60);
    expect(snap.near.writablePageBounds.maxPageY).toBe(63);
    expect(snap.outer.writablePageBounds.minPageY).toBe(1);
    expect(snap.near.cluster.uniqueClustersEmitted).toBe(10);
    expect(snap.near.cluster.clusterWindowPairs).toBe(16);
    expect(snap.near.cluster.crossWindowExtraPairs).toBe(6);
    expect(snap.near.cluster.copiedIndexBytes).toBe(3840);
    expect(snap.near.cluster.duplicatedTriangles).toBe(320);
    expect(snap.near.cluster.uniqueClusterTriangles).toBe(200);
    expect(snap.totalActualDepthRasterDraws).toBe(2);
    expect(snap.indirectDrawCommandCount).toBe(7);
    expect(snap.nonEmptyIndirectDrawCount).toBe(2);
    expect(snap.actualDepthWriteCount).toBeNull();
    expect(snap.windows.length).toBe(3);
    expect(snap.windows[0]?.level).toBe('outer');
    expect(snap.windows[0]?.clusterPairFailures?.indexLimit).toBe(1);
    expect(snap.windows[0]?.copiedIndices).toBe(0);
    expect(snap.windows[1]?.clusterPairFailures?.sharedPool).toBe(1);
    expect(snap.windows[1]?.rolledBackByOverflow).toBe(true);
    expect(snap.windows[1]?.clusterInstancesEmitted).toBe(1);
    expect(snap.windows[1]?.writablePageCount).toBe(1);
    expect(snap.windows[2]?.clusterPairFailures?.sourceRange).toBe(1);
    expect(snap.windows[1]?.copiedIndexBytes).toBe(540 * 4);
    expect(snap.windows[2]?.copiedIndexBytes).toBe(420 * 4);
    expect(snap.windows[1]?.regularInstancesEmitted).toBe(1);
    expect(snap.submitTradeoff.indirectDrawCommandCount).toBe(7);
    expect(snap.submitTradeoff.nonEmptyClusterIndirectDrawCount).toBe(1);
    expect(snap.submitTradeoff.distinctVertexIndicesLowerBound).toBe(320);
    expect(snap.submitTradeoff.hypotheticalNonIndexedVertexInvocations).toBe(960);
    expect(snap.submitTradeoff.actualDepthWriteCount).toBeNull();

    // The same shared pool can hold two outer references alongside near indices.
    const outerBase = 32 + 2 * maxWindows * 3;
    clWinCounters.set([4, 960, 4 << 8], outerBase);
    clWinCounters[5] = 387;
    const pulled = decodeVirtualShadowMapAttribution({
      ...capture,
      clusterBatchSlices: capture.clusterBatchSlices.map((slice) => ({
        ...slice,
        references: slice.coarse,
      })),
    });
    expect(pulled.windows[0]?.clusterReferences).toBe(2);
    expect(pulled.windows[0]?.clusterPairFailures).toBeUndefined();
    expect(pulled.outer.cluster.referenceBytes).toBe(16);
    expect(pulled.outer.cluster.duplicatedTriangles).toBe(129);
    expect(pulled.totalCopiedIndexBytes).toBe(3840);
    expect(pulled.submitTradeoff.distinctVertexIndicesLowerBound).toBeNull();
    clWinCounters[outerBase] = 2; // Incomplete scatter must never be reported as a valid draw.
    const incomplete = decodeVirtualShadowMapAttribution({
      ...capture,
      clusterBatchSlices: capture.clusterBatchSlices.map((slice) => ({
        ...slice,
        references: slice.coarse,
      })),
    });
    expect(incomplete.windows[0]?.clusterPairFailures?.scatter).toBe(1);
    expect(incomplete.windows[0]?.clusterReferences).toBe(0);
  });

  it('tracks effective shadowLayerMask and shadowCascadeLayerMasks in committed cache validity while preserving intensity/color/scale stability and 3-state costAccounting', () => {
    expect(resolveEffectiveVsmShadowLayerMask(undefined)).toBe(0xffff_ffff);
    expect(resolveEffectiveVsmShadowLayerMask({ shadowLayerMask: 3 })).toBe(3);
    expect(
      resolveEffectiveVsmShadowLayerMask(
        {
          shadowLayerMask: 3,
          shadowCascadeLayerMasks: [5, 9],
        },
        0,
      ),
    ).toBe(5);
    expect(
      resolveEffectiveVsmShadowLayerMask(
        {
          shadowLayerMask: 3,
          shadowCascadeLayerMasks: [5, 9],
        },
        1,
      ),
    ).toBe(9);

    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(2);
    const mk = (args: {
      enabled?: boolean;
      attributionStats?: boolean;
      shadowLayerMask?: number;
      shadowCascadeLayerMasks?: readonly number[];
      direction?: readonly [number, number, number];
      intensity?: number;
      color?: readonly [number, number, number];
    }) => ({
      options:
        args.enabled === false
          ? false
          : {
              enabled: true,
              firstLevelExtent: 32,
              maxPhysicalPages: 256,
              maxRasterWindows: 16,
              attributionStats: args.attributionStats ?? false,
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
          id: 1,
          kind: 'directional' as const,
          direction: args.direction ?? ([1, -1, 1] as const),
          color: args.color ?? ([1, 1, 1] as const),
          intensity: args.intensity ?? 3,
          castShadow: true,
          shadowLayerMask: args.shadowLayerMask,
          shadowCascadeLayerMasks: args.shadowCascadeLayerMasks,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    });

    // State 1: disabled (zero diagnostics retained when disabled; inactive fallback reports 'disabled' costAccounting)
    expect(vsm.prepareFrame(mk({ enabled: false }))).toBeUndefined();
    expect(vsm.diagnostics).toBeUndefined();
    expect(vsm.prepareFrame({ ...mk({ enabled: true }), lights: [] })).toBeUndefined();
    expect(vsm.diagnostics?.costAccounting).toEqual({
      state: 'disabled',
      residentCounterWords: 0,
      residentCounterBytes: 0,
      residentWindowTrailerBytes: 0,
      fineAttributionAtomicsActive: false,
      backgroundReadbackActive: false,
    });

    // State 2: enabled-unattributed (cold start at mask=3)
    const cold3 = vsm.prepareFrame(mk({ shadowLayerMask: 3, attributionStats: false }));
    expect(cold3?.diagnostics.costAccounting).toEqual({
      state: 'enabled-unattributed',
      residentCounterWords: VSM_COUNTERS_WORDS,
      residentCounterBytes: VSM_COUNTERS_BYTES,
      residentWindowTrailerBytes: 96,
      fineAttributionAtomicsActive: false,
      backgroundReadbackActive: false,
    });
    expect(cold3?.diagnostics.resetReason).toBe('cold-start');
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedShadowLayerMask).toBe(3);

    // State 3: attributing + light intensity / color / positive collinear scaling [1,-1,1] -> [3,-3,3] -> [1,-1,1] keep generation 1!
    const steadyScaled = vsm.prepareFrame(
      mk({
        shadowLayerMask: 3,
        attributionStats: true,
        direction: [3, -3, 3],
        intensity: 8.5,
        color: [0.8, 0.9, 1.0],
      }),
    );
    expect(steadyScaled?.cacheMode).toBe('cached');
    expect(steadyScaled?.diagnostics.invalidationReasons).toEqual([]);
    expect(steadyScaled?.diagnostics.projectionGeneration).toBe(1);
    expect(steadyScaled?.diagnostics.costAccounting.state).toBe('attributing');
    expect(steadyScaled?.diagnostics.costAccounting.fineAttributionAtomicsActive).toBe(true);
    expect(steadyScaled?.diagnostics.costAccounting.backgroundReadbackActive).toBe(false);
    vsm.commitPreparedFrame();

    // 3 -> 5 aborted before submitFrame must NOT advance committed mask or lose invalidation on retry!
    const abortedMask5 = vsm.prepareFrame(mk({ shadowLayerMask: 5 }));
    expect(abortedMask5?.cacheMode).toBe('uncached');
    expect(abortedMask5?.diagnostics.resetReason).toBe('config-changed');
    expect(abortedMask5?.diagnostics.committedShadowLayerMask).toBe(3);
    vsm.discardPreparedFrame();
    expect(vsm.diagnostics?.committedShadowLayerMask).toBe(3);

    // Retry 3 -> 5 commits generation 2
    const retryMask5 = vsm.prepareFrame(mk({ shadowLayerMask: 5 }));
    expect(retryMask5?.cacheMode).toBe('uncached');
    expect(retryMask5?.diagnostics.resetReason).toBe('config-changed');
    expect(retryMask5?.diagnostics.projectionGeneration).toBe(2);
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedShadowLayerMask).toBe(5);

    // Per-cascade outer mask change [5, 5] -> [5, 9] also invalidates!
    const outerMaskChanged = vsm.prepareFrame(
      mk({ shadowLayerMask: 5, shadowCascadeLayerMasks: [5, 9] }),
    );
    expect(outerMaskChanged?.cacheMode).toBe('uncached');
    expect(outerMaskChanged?.diagnostics.resetReason).toBe('config-changed');
    expect(outerMaskChanged?.diagnostics.projectionGeneration).toBe(3);
    vsm.commitPreparedFrame();
    expect(vsm.diagnostics?.committedOuterShadowLayerMask).toBe(9);

    vsm.dispose();
    clusterController.dispose();
  });

  it('computes 3-level clipmap layout, independent integer-page scrolling, and isolated middleLevelResetOnly', () => {
    expect(computeVsmTableEntries(2)).toBe(18_432);
    expect(computeVsmTableEntries(3)).toBe(34_816);

    const state = createVsmRetainedProjectionState();
    const p0 = computeNearLayerVsmProjection(
      {
        cameraPos: [0, 2, 0],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 3,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        snapPages: 1,
        maxPhysicalPages: 1024,
        shadowDistance: 45,
        shadowLayerMask: 3,
        middleShadowLayerMask: 3,
        outerShadowLayerMask: 3,
      },
      state,
    );
    expect(p0.resetReason).toBe('cold-start');
    expect(p0.projectionGeneration).toBe(1);
    expect(p0.clipmapLevels).toBe(3);
    expect(p0.fullWidth).toBe(32);
    expect(p0.middleFullWidth).toBe(64);
    expect(p0.outerFullWidth).toBeCloseTo(112.5, 5);
    expect(p0.worldPerPage).toBeCloseTo(0.25, 6);
    expect(p0.middleWorldPerPage).toBeCloseTo(0.5, 6);
    expect(p0.levels.map((l) => l.pageTableRowOffset)).toEqual([0, 128, 256]);

    // Camera translates by +0.75 m along X: near (0.25 m/page) scrolls by 3 pages, middle (0.5 m/page) scrolls independently!
    const p1 = computeNearLayerVsmProjection(
      {
        cameraPos: [0.75, 2, 0],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 3,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        snapPages: 1,
        maxPhysicalPages: 1024,
        shadowDistance: 45,
        shadowLayerMask: 3,
        middleShadowLayerMask: 3,
        outerShadowLayerMask: 3,
      },
      state,
    );
    expect(p1.resetReason).toBeUndefined();
    expect(p1.projectionGeneration).toBe(1);
    expect(Math.abs(p1.deltaPageX)).toBe(3);
    expect(Math.abs(p1.middleDeltaPageX)).toBeGreaterThanOrEqual(1);
    expect(Math.abs(p1.middleDeltaPageX)).not.toBe(Math.abs(p1.deltaPageX));

    // Changing only middleShadowLayerMask triggers isolated middleLevelResetOnly without bumping projectionGeneration
    const p2 = computeNearLayerVsmProjection(
      {
        cameraPos: [0.75, 2, 0],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 3,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        snapPages: 1,
        maxPhysicalPages: 1024,
        shadowDistance: 45,
        shadowLayerMask: 3,
        middleShadowLayerMask: 7,
        outerShadowLayerMask: 3,
      },
      state,
    );
    expect(p2.resetReason).toBeUndefined();
    expect(p2.middleLevelResetOnly).toBe(true);
    expect(p2.projectionGeneration).toBe(1);

    // Next steady frame with middleShadowLayerMask=7 clears middleLevelResetOnly cleanly
    const p3 = computeNearLayerVsmProjection(
      {
        cameraPos: [0.75, 2, 0],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 3,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        snapPages: 1,
        maxPhysicalPages: 1024,
        shadowDistance: 45,
        shadowLayerMask: 3,
        middleShadowLayerMask: 7,
        outerShadowLayerMask: 3,
      },
      state,
    );
    expect(p3.middleLevelResetOnly).toBe(false);
    expect(p3.projectionGeneration).toBe(1);
  });

  it('evaluates open levelSelectionPolicy (declarative, Chebyshev, custom callback, and dynamicLodBias)', () => {
    const baseInput = {
      clipmapLevels: 3 as const,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      outerLevelExtent: 112.5,
      snapPages: 4,
      shadowDistance: 45,
      cameraPosition: [0, 0, 0] as const,
      cameraForward: [0, 0, -1] as const,
      clipmapOrigin: [0, 0, 0] as const,
    };

    const defaultPlan = resolveVirtualShadowMapLevelSelection(baseInput);
    expect(defaultPlan.nearMaxDistance).toBeCloseTo(6.72, 5);
    expect(defaultPlan.middleMaxDistance).toBeGreaterThan(defaultPlan.nearMaxDistance);
    expect(selectVirtualShadowMapClipmapLevel([4, 0, 0], defaultPlan, 3)).toBe('near');
    expect(selectVirtualShadowMapClipmapLevel([20, 0, 0], defaultPlan, 3)).toBe('middle');
    expect(selectVirtualShadowMapClipmapLevel([35, 0, 0], defaultPlan, 3)).toBe('outer');

    // Dynamic LOD bias +1.0 halves selection radii
    const biasedPlan = resolveVirtualShadowMapLevelSelection({
      ...baseInput,
      dynamicLodBias: 1.0,
    });
    expect(biasedPlan.nearMaxDistance).toBeCloseTo(defaultPlan.nearMaxDistance * 0.5, 5);
    expect(biasedPlan.middleMaxDistance).toBeCloseTo(defaultPlan.middleMaxDistance * 0.5, 5);

    // Custom callback policy can completely replace distance thresholds and metric
    const customPlan = resolveVirtualShadowMapLevelSelection({
      ...baseInput,
      policy: (ctx) => ({
        nearMaxDistance: ctx.firstLevelExtent * 0.25,
        middleMaxDistance: ctx.middleLevelExtent * 0.35,
        selectionOrigin: [10, 0, 0],
        distanceMetric: 'light-xy-chebyshev',
      }),
    });
    expect(customPlan.nearMaxDistance).toBeCloseTo(8, 5);
    expect(customPlan.middleMaxDistance).toBeCloseTo(22.4, 5);
    expect(customPlan.selectionOrigin).toEqual([10, 0, 0]);
    expect(customPlan.distanceMetric).toBe('light-xy-chebyshev');
  });

  it('round-trips per-pixel projected alpha attribution, top-left ROI summaries, and coverageAssessment', () => {
    const bExactNear = encodeVirtualShadowMapProjectedAlphaByte({
      isReceiver: true,
      resolved: true,
      centerCacheHit: true,
      wantedLevel: 'near',
      sampledLevel: 'near',
      crossLevelReason: 'exact-wanted',
    });
    const dExactNear = decodeVirtualShadowMapProjectedPixel(255, 128, 0, bExactNear);
    expect(dExactNear.isReceiver).toBe(true);
    expect(dExactNear.resolved).toBe(true);
    expect(dExactNear.centerCacheHit).toBe(true);
    expect(dExactNear.wantedLevel).toBe('near');
    expect(dExactNear.sampledLevel).toBe('near');
    expect(dExactNear.crossLevelReason).toBe('exact-wanted');

    const bNbrMid = encodeVirtualShadowMapProjectedAlphaByte({
      isReceiver: true,
      resolved: true,
      centerCacheHit: false,
      wantedLevel: 'near',
      sampledLevel: 'middle',
      crossLevelReason: 'filter-neighbor-incomplete',
    });
    const bUnmapped = encodeVirtualShadowMapProjectedAlphaByte({
      isReceiver: true,
      resolved: false,
      centerCacheHit: false,
      wantedLevel: 'middle',
      sampledLevel: null,
      crossLevelReason: 'unmapped',
    });

    // Build a 4x2 rgba8unorm image and decode ROI (1, 0, 3, 2)
    const img = new Uint8Array(4 * 2 * 4);
    const put = (x: number, y: number, visByteHi: number, alpha: number) => {
      const o = (y * 4 + x) * 4;
      img[o] = 255;
      img[o + 1] = visByteHi;
      img[o + 2] = 0;
      img[o + 3] = alpha;
    };
    put(0, 0, 255, 0); // sky outside ROI
    put(1, 0, 255, bExactNear);
    put(2, 0, 128, bNbrMid);
    put(3, 0, 255, bUnmapped);
    put(
      1,
      1,
      64,
      encodeVirtualShadowMapProjectedAlphaByte({
        isReceiver: true,
        resolved: true,
        centerCacheHit: false,
        wantedLevel: 'middle',
        sampledLevel: 'outer',
        crossLevelReason: 'center-page-missing',
      }),
    );

    const roi = summarizeVirtualShadowMapProjectedRoi(img, 4, 2, {
      x: 1,
      y: 0,
      width: 3,
      height: 2,
    });
    expect(roi.totalRoiPixels).toBe(6);
    expect(roi.receiverPixels).toBe(4);
    expect(roi.resolvedPixels).toBe(3);
    expect(roi.unmappedPixels).toBe(1);
    expect(roi.wantedByLevel).toEqual({ near: 2, middle: 2, outer: 0 });
    expect(roi.sampledByLevel).toEqual({ near: 1, middle: 1, outer: 1 });
    expect(roi.transitions).toEqual({ nearToMiddle: 1, nearToOuter: 0, middleToOuter: 1 });
    expect(roi.crossLevelReasons.filterNeighborIncomplete).toBe(1);
    expect(roi.crossLevelReasons.centerPageMissing).toBe(1);

    // Verify coverageAssessment detects outer-coverage-exceeds-pool-capacity
    const counters = new Uint32Array(VSM_COUNTERS_WORDS);
    counters[VSM_COUNTER_OUTER_REQUESTED_PAGES] = 8;
    counters[VSM_COUNTER_OUTER_MISSING_PAGES] = 4;
    const attr = decodeVirtualShadowMapAttribution({
      frameIndex: 1,
      projectionGeneration: 1,
      clipmapLevels: 3,
      cacheMode: 'uncached',
      boundsConvergenceEnabled: true,
      poolCapacityPages: 4,
      maxRasterWindows: 8,
      regularCasterCount: 0,
      nearClusterInstanceCount: 0,
      middleClusterInstanceCount: 0,
      outerClusterInstanceCount: 0,
      clusterBatchSlices: [],
      countersWords: counters,
      windowsWords: new Uint32Array((8 + 3) * 8),
      pageFlagsWords: new Uint32Array(computeVsmTableEntries(3)),
      clusterWinCountersHeaderWords: 8,
    });
    expect(attr.coverageAssessment).toEqual({
      poolCapacityPages: 4,
      minimumOuterCoveragePagesRequired: 8,
      coverageSatisfied: false,
      coverageFailureReason: 'outer-coverage-exceeds-pool-capacity',
    });
  });

  it('enforces async dynamic budget feedback fast surge, 10-frame hysteresis recovery, and stale-tag rejection', () => {
    const tickets = new Map<number, Uint8Array | undefined>();
    let nextTicket = 1;
    const assets = {
      beginReadBuffer(_buf: BufferId, _bytes: number) {
        const id = nextTicket++;
        tickets.set(id, undefined);
        return id;
      },
      pollReadBuffer(id: number) {
        return tickets.get(id);
      },
    } as unknown as KernelAssetApi;

    const makeSample = (
      req: number,
      hit: number,
      alloc: number,
      redraw: number,
      retained: number,
      missing: number,
    ) => {
      const words = new Uint32Array(VSM_FEEDBACK_READBACK_BYTES / 4);
      words[VSM_COUNTER_REQUESTED_PAGES] = req;
      words[VSM_COUNTER_HIT_PAGES] = hit;
      words[VSM_COUNTER_ALLOCATED_PAGES] = alloc;
      words[VSM_COUNTER_INVALIDATED_REDRAW_PAGES] = redraw;
      words[VSM_COUNTER_RETAINED_UNREQUESTED_PAGES] = retained;
      words[VSM_COUNTER_MISSING_PAGES] = missing;
      return new Uint8Array(words.buffer);
    };

    const ctrl = new VsmDynamicBudgetFeedbackController();
    const baseOpts = {
      enabled: true,
      loadLimit: 0.85,
      maxLodBias: 2.0,
      overBudgetLerp: 0.5,
      recoveryLerp: 0.1,
      recoveryDelayFrames: 10,
      maxFeedbackAgeFrames: 8,
    };

    // Disabled -> zero readbacks
    expect(
      ctrl.pollBeforePrepare({
        options: { ...baseOpts, enabled: false },
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 1,
      }),
    ).toBe(0);
    ctrl.issueAfterCommit({
      enabled: false,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 1,
      submittedLodBias: 0,
    });
    expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(0);

    // Frame 2: enable and submit over-budget frame (demand = 1500 / 1024 -> load = 1.4648 > 0.85)
    expect(
      ctrl.pollBeforePrepare({
        options: baseOpts,
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 2,
      }),
    ).toBe(0);
    ctrl.issueAfterCommit({
      enabled: true,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 2,
      submittedLodBias: 0,
    });
    expect(ctrl.snapshot().feedbackReadbacksIssued).toBe(1);
    tickets.set(1, makeSample(1500, 0, 1024, 0, 0, 476));

    // Frame 3: polls ticket 1 -> fast lerp 0.5 upward
    const surgedBias = ctrl.pollBeforePrepare({
      options: baseOpts,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 3,
    });
    expect(surgedBias).toBeGreaterThan(0.35);
    expect(surgedBias).toBeLessThanOrEqual(2.0);
    expect(ctrl.snapshot().lastUnsatisfiedDemandPages).toBe(476);

    // Frame 3 commits under-budget demand (400 / 1024 -> load = 0.39 < 0.85), polled at frame 5 (within 10-frame delay!)
    ctrl.issueAfterCommit({
      enabled: true,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 3,
      submittedLodBias: surgedBias,
    });
    tickets.set(2, makeSample(400, 400, 0, 0, 200, 0));
    const heldBias = ctrl.pollBeforePrepare({
      options: baseOpts,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 5,
    });
    expect(heldBias).toBeCloseTo(surgedBias, 6);

    // Frame 14 (> 3 + 10): under-budget feedback recovers slowly with lerp 0.1
    ctrl.issueAfterCommit({
      enabled: true,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 13,
      submittedLodBias: heldBias,
    });
    tickets.set(3, makeSample(400, 400, 0, 0, 200, 0));
    const recoveringBias = ctrl.pollBeforePrepare({
      options: baseOpts,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      committedGeneration: 1,
      currentFrameIndex: 14,
    });
    expect(recoveringBias).toBeLessThan(heldBias);
    expect(recoveringBias).toBeGreaterThan(0);

    // D3: projectionGeneration advance (1 -> 2) during sun rotation keeps same-pool pressure valid,
    // while poolBufferId / pressureEpoch discontinuity rejects stale tickets before polling!
    ctrl.issueAfterCommit({
      enabled: true,
      assets,
      deviceEpoch: 1,
      poolBufferId: 10 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      projectionGeneration: 1,
      committedFrameIndex: 14,
      submittedLodBias: recoveringBias,
    });
    tickets.set(4, makeSample(1800, 0, 1024, 0, 0, 776));
    let staleCount = 0;
    const unchangedOnStale = ctrl.pollBeforePrepare({
      options: baseOpts,
      assets,
      deviceEpoch: 1,
      poolBufferId: 11 as BufferId,
      poolCapacity: 1024,
      clipmapLevels: 3,
      committedGeneration: 2,
      currentFrameIndex: 15,
      onStaleDropped: () => {
        staleCount += 1;
      },
    });
    expect(staleCount).toBe(1);
    expect(ctrl.snapshot().droppedStaleFeedbacks).toBe(1);
    expect(unchangedOnStale).toBeCloseTo(recoveringBias, 6);
  });

  it('tracks coexistence replacementPeakBytes across 2->3 level switches, defers retirement until onSubmittedWorkDone, and recovers from below-minimum-coverage-capacity', async () => {
    const env = createMockVsmAssetEnv();
    let resolveWorkDone: (() => void) | undefined;
    (env.kernel as { onSubmittedWorkDone?: () => Promise<void> }).onSubmittedWorkDone = () =>
      new Promise<void>((resolve) => {
        resolveWorkDone = resolve;
      });

    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);
    const fix = makeMockCasterFixtures(2);
    const mk = (opts: Record<string, unknown>) => ({
      options: {
        enabled: true,
        firstLevelExtent: 32,
        maxPhysicalPages: 256,
        maxRasterWindows: 16,
        ...opts,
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
          id: 1,
          kind: 'directional' as const,
          direction: [0.3, -1, -0.2] as const,
          color: [1, 1, 1] as const,
          intensity: 3,
          castShadow: true,
        },
      ],
      shadowLightIdx: 0,
      hasContactShadow: false,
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
    });

    // Frame 1: 2-level 256 pages committed
    const p2 = vsm.prepareFrame(mk({ clipmapLevels: 2, maxPhysicalPages: 256 }));
    if (!p2) throw new Error('expected p2');
    const activeBytes2 = p2.diagnostics.activeBufferBytes;
    vsm.commitPreparedFrame();
    const destroyedBeforeSwitch = env.destroyed.length;

    // Frame 2: Switch to 3-level 128 pages (level change + pool shrink while prior GPU submission still in flight!)
    const p3 = vsm.prepareFrame(mk({ clipmapLevels: 3, maxPhysicalPages: 128 }));
    if (!p3) throw new Error('expected p3');
    expect(p3.diagnostics.clipmapLevels).toBe(3);
    expect(p3.diagnostics.retiringBufferBytes).toBeGreaterThan(0);
    expect(p3.diagnostics.replacementPeakBytes).toBeGreaterThan(activeBytes2);
    // Old pool buffers MUST NOT be destroyed before onSubmittedWorkDone resolves!
    expect(env.destroyed.length).toBe(destroyedBeforeSwitch);
    expect(vsm.diagnostics?.lifecycle.pendingRetirements).toBe(1);

    // Resolve GPU fence -> deferred buffers retired cleanly
    resolveWorkDone?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(vsm.diagnostics?.lifecycle.pendingRetirements).toBe(0);
    expect(vsm.diagnostics?.lifecycle.retiringBufferBytes).toBe(0);
    expect(env.destroyed.length).toBeGreaterThan(destroyedBeforeSwitch);
    vsm.commitPreparedFrame();

    // Below minimum coverage capacity (maxPoolBytes < 64 KiB) explicitly reports failure reason
    const tooSmall = vsm.prepareFrame(mk({ clipmapLevels: 3, maxPoolBytes: 16_384 }));
    expect(tooSmall).toBeUndefined();
    expect(vsm.diagnostics?.active).toBe(false);
    expect(vsm.diagnostics?.fallbackReason).toBe('below-minimum-coverage-capacity');

    // Restoring capacity rebuilds 3-level pool cleanly
    resolveWorkDone?.();
    await Promise.resolve();
    const recovered = vsm.prepareFrame(mk({ clipmapLevels: 3, maxPhysicalPages: 256 }));
    if (!recovered) throw new Error('expected recovered');
    expect(recovered.diagnostics.active).toBe(true);
    expect(recovered.diagnostics.poolPages).toBe(256);
    vsm.commitPreparedFrame();

    vsm.dispose();
    clusterController.dispose();
  });

  it('reclaims every feedback readback ticket 1-for-1 across toggle, pool swap, generation change, maxAge expiry, dispose, device recovery, no-discard bounded drain, and late Promises (R3-01)', async () => {
    const baseOpts = {
      enabled: true,
      loadLimit: 0.85,
      maxLodBias: 2.0,
      overBudgetLerp: 0.5,
      recoveryLerp: 0.1,
      recoveryDelayFrames: 10,
      maxFeedbackAgeFrames: 8,
    };

    const makeTicketHarness = (withDiscard = true) => {
      let nextId = 1;
      const live = new Map<number, { epoch: number; readyAtFrame: number }>();
      let currentEpoch = 1;
      let currentFrame = 1;
      let readyDelayFrames = Number.POSITIVE_INFINITY;
      let discarded = 0;
      let crossEpochDiscardAttempts = 0;
      const assets = {
        beginReadBuffer(_buf: BufferId, _bytes: number) {
          const id = nextId++;
          live.set(id, { epoch: currentEpoch, readyAtFrame: currentFrame + readyDelayFrames });
          return id;
        },
        pollReadBuffer(id: number) {
          const rec = live.get(id);
          if (!rec || rec.epoch !== currentEpoch || currentFrame < rec.readyAtFrame) {
            return undefined;
          }
          live.delete(id);
          return new Uint8Array(VSM_FEEDBACK_READBACK_BYTES);
        },
        ...(withDiscard
          ? {
              discardReadbackTicket(id: number) {
                const rec = live.get(id);
                if (!rec) return;
                if (rec.epoch !== currentEpoch) {
                  crossEpochDiscardAttempts += 1;
                  return;
                }
                live.delete(id);
                discarded += 1;
              },
            }
          : {}),
      } as unknown as KernelAssetApi;
      return {
        assets,
        live,
        setEpoch: (e: number) => {
          currentEpoch = e;
        },
        setFrame: (f: number) => {
          currentFrame = f;
        },
        setReadyDelay: (d: number) => {
          readyDelayFrames = d;
        },
        get issued() {
          return nextId - 1;
        },
        get discarded() {
          return discarded;
        },
        get crossEpochDiscardAttempts() {
          return crossEpochDiscardAttempts;
        },
      };
    };

    // 1. 32x enable -> commit -> disable on full VirtualShadowMapController
    {
      const env = createMockVsmAssetEnv();
      const th = makeTicketHarness(true);
      Object.assign(env.assets, th.assets);
      const cl = new ClusterLodController(env.kernel, env.assets, () => true);
      const vsm = new VirtualShadowMapController(env.kernel, env.assets);
      const fix = makeMockCasterFixtures(2);
      const mkInput = (enabled: boolean, pages = 256, dirX = 0.2) => ({
        options: enabled
          ? {
              enabled: true,
              clipmapLevels: 3 as const,
              firstLevelExtent: 32,
              maxPhysicalPages: pages,
              dynamicBudget: { enabled: true },
            }
          : false,
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        hdrFormat: 'rgba16float' as GPUTextureFormat,
        viewWidth: 128,
        viewHeight: 128,
        camera: makeMockCamera(),
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [dirX, -1, -0.2] as const,
            color: [1, 1, 1] as const,
            intensity: 3,
            castShadow: true,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: fix.rowToObjectId,
        resolveObject: (id: number) => fix.objects.get(id),
        meshesById: fix.meshesById,
        materialsByKey: fix.materialsByKey,
        materialsById: fix.materialsById,
        materialMetaById: fix.materialMetaById,
        clusterController: cl,
        clusterConfig: resolveClusterLodConfig(false),
      });

      for (let i = 0; i < 32; i++) {
        expect(vsm.prepareFrame(mkInput(true))).toBeDefined();
        vsm.commitPreparedFrame();
        expect(th.live.size).toBe(1);
        expect(vsm.prepareFrame(mkInput(false))).toBeUndefined();
        expect(th.live.size).toBe(0);
      }
      expect(th.issued).toBe(32);
      expect(th.discarded).toBe(32);
      expect(th.live.size).toBe(0);

      // 2. 32x pool replacement on full VirtualShadowMapController
      for (let i = 0; i < 32; i++) {
        const pages = i % 2 === 0 ? 256 : 512;
        expect(vsm.prepareFrame(mkInput(true, pages))).toBeDefined();
        vsm.commitPreparedFrame();
        expect(th.live.size).toBe(1);
      }
      vsm.dispose();
      expect(th.issued).toBe(64);
      expect(th.discarded).toBe(64);
      expect(th.live.size).toBe(0);

      // 3. Device loss / recovery (`recover()`) never discards old-epoch ticket IDs on new device
      expect(vsm.prepareFrame(mkInput(true, 256))).toBeDefined();
      vsm.commitPreparedFrame();
      expect(th.live.size).toBe(1);
      th.setEpoch(2);
      vsm.recover();
      expect(th.crossEpochDiscardAttempts).toBe(0);
      // Clear simulated dead-device map on epoch 1 and verify epoch 2 tickets work 1-for-1
      for (const [id, rec] of th.live) {
        if (rec.epoch === 1) th.live.delete(id);
      }
      expect(vsm.prepareFrame(mkInput(true, 256, 0.35))).toBeDefined();
      vsm.commitPreparedFrame();
      expect(th.live.size).toBe(1);
      vsm.dispose();
      expect(th.crossEpochDiscardAttempts).toBe(0);
      expect(th.live.size).toBe(0);
      cl.dispose();
    }

    // 4. 32x pressure discontinuity (camera-cut / pool swap) & 32x maxAge=1 expiry on feedback controller
    for (const mode of ['disc', 'age'] as const) {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      const th = makeTicketHarness(true);
      const opts = mode === 'age' ? { ...baseOpts, maxFeedbackAgeFrames: 1 } : baseOpts;
      for (let i = 1; i <= 32; i++) {
        const frame = mode === 'age' ? i * 3 : i;
        th.setFrame(frame);
        if (mode === 'disc' && i > 1) {
          ctrl.onPressureDiscontinuity(th.assets, 1);
        }
        ctrl.pollBeforePrepare({
          options: opts,
          assets: th.assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          committedGeneration: i,
          currentFrameIndex: frame,
        });
        ctrl.issueAfterCommit({
          enabled: true,
          assets: th.assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          projectionGeneration: i,
          committedFrameIndex: frame,
          submittedLodBias: 0,
        });
        expect(th.live.size).toBe(1);
      }
      expect(ctrl.snapshot().droppedStaleFeedbacks).toBe(31);
      expect(th.discarded).toBe(31);
      ctrl.reclaimAndReset(th.assets, 1, true);
      expect(th.issued).toBe(32);
      expect(th.discarded).toBe(32);
      expect(th.live.size).toBe(0);
    }

    // 5. Backend without `discardReadbackTicket` stays strictly bounded and drains all tickets to 0
    {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      const th = makeTicketHarness(false);
      th.setReadyDelay(3);
      let peakLive = 0;
      for (let f = 1; f <= 32; f++) {
        th.setFrame(f);
        if (f > 1) ctrl.onPressureDiscontinuity(th.assets, 1);
        ctrl.pollBeforePrepare({
          options: baseOpts,
          assets: th.assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          committedGeneration: f,
          currentFrameIndex: f,
        });
        ctrl.issueAfterCommit({
          enabled: true,
          assets: th.assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          projectionGeneration: f,
          committedFrameIndex: f,
          submittedLodBias: 0,
        });
        peakLive = Math.max(peakLive, th.live.size);
      }
      expect(peakLive).toBeLessThanOrEqual(5);
      for (let f = 33; f <= 38; f++) {
        th.setFrame(f);
        ctrl.reclaimAndReset(th.assets, 1, true);
      }
      expect(th.live.size).toBe(0);
      expect(ctrl.snapshot().feedbackTicketsReclaimed).toBe(
        ctrl.snapshot().feedbackReadbacksIssued,
      );
    }

    // 6. Disowned late `readBuffer` Promise never pollutes restarted feedback state
    {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      let resolveLate: ((bytes: Uint8Array) => void) | undefined;
      const promiseAssets = {
        readBuffer: () =>
          new Promise<Uint8Array>((r) => {
            resolveLate = r;
          }),
      } as unknown as KernelAssetApi;
      ctrl.pollBeforePrepare({
        options: baseOpts,
        assets: promiseAssets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 1,
      });
      ctrl.issueAfterCommit({
        enabled: true,
        assets: promiseAssets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        projectionGeneration: 1,
        committedFrameIndex: 1,
        submittedLodBias: 0,
      });
      // Disable then re-enable on identical generation & pool
      ctrl.pollBeforePrepare({
        options: { ...baseOpts, enabled: false },
        assets: promiseAssets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 2,
      });
      ctrl.pollBeforePrepare({
        options: baseOpts,
        assets: promiseAssets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 3,
      });
      const overWords = new Uint32Array(12);
      overWords[0] = 1600;
      overWords[2] = 1024;
      overWords[6] = 576;
      resolveLate?.(new Uint8Array(overWords.buffer));
      await Promise.resolve();
      const bias = ctrl.pollBeforePrepare({
        options: baseOpts,
        assets: promiseAssets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 4,
      });
      expect(bias).toBe(0);
      expect(ctrl.snapshot().feedbackUpdatesApplied).toBe(0);
    }
  });

  it('separates unique demand, served pages, physical pool shortage, window rollback, and index rollback without double-counting (R3-02)', () => {
    const evalSample = (arr: readonly number[], poolCapacity = 1024, loadLimit = 0.85) => {
      let payload: Uint8Array | undefined;
      const assets = {
        beginReadBuffer: () => 1,
        pollReadBuffer: () => payload,
        discardReadbackTicket: () => {},
      } as unknown as KernelAssetApi;
      const ctrl = new VsmDynamicBudgetFeedbackController();
      const opts = {
        enabled: true,
        loadLimit,
        maxLodBias: 2.0,
        overBudgetLerp: 0.5,
        recoveryLerp: 0.1,
        recoveryDelayFrames: 10,
        maxFeedbackAgeFrames: 8,
      };
      ctrl.pollBeforePrepare({
        options: opts,
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 1,
      });
      ctrl.issueAfterCommit({
        enabled: true,
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity,
        clipmapLevels: 3,
        projectionGeneration: 1,
        committedFrameIndex: 1,
        submittedLodBias: 0,
      });
      const words = new Uint32Array(Math.max(12, arr.length));
      words.set(arr, 0);
      payload = new Uint8Array(words.buffer);
      const bias = ctrl.pollBeforePrepare({
        options: opts,
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 2,
      });
      return {
        bias,
        snap: ctrl.snapshot(),
        breakdown: computeVsmBudgetDemandBreakdown(words, poolCapacity),
      };
    };

    // Counterexample 1: [512, 0, 512, 0, 0, 0, 400] on 1,024-page pool -> load = 0.5, lodBias = 0
    const s1 = evalSample([512, 0, 512, 0, 0, 0, 400], 1024, 0.85);
    expect(s1.breakdown.uniqueDemandPages).toBe(512);
    expect(s1.breakdown.servedPages).toBe(112);
    expect(s1.breakdown.poolShortagePages).toBe(0);
    expect(s1.breakdown.rolledBackPages).toBe(400);
    expect(s1.snap.lastObservedLoad).toBeCloseTo(0.5, 8);
    expect(s1.snap.lastSignedFreePages).toBe(512);
    expect(s1.bias).toBe(0);

    // Counterexample 2: [1000, 0, 0, 1000, 0, 0, 200] -> load = 1000 / 1024 <= 1.0 (not 1.171875)
    const s2 = evalSample([1000, 0, 0, 1000, 0, 0, 200], 1024, 1.0);
    expect(s2.breakdown.uniqueDemandPages).toBe(1000);
    expect(s2.breakdown.servedPages).toBe(800);
    expect(s2.breakdown.poolShortagePages).toBe(0);
    expect(s2.breakdown.rolledBackPages).toBe(200);
    expect(s2.snap.lastObservedLoad).toBeCloseTo(1000 / 1024, 8);
    expect(s2.snap.lastSignedFreePages).toBe(24);
    expect(s2.bias).toBe(0);

    // True pool shortage: [1499, 0, 1024, 0, 0, 0, 475] -> demand = 1499, shortage = 475, load > 1
    const s3 = evalSample([1499, 0, 1024, 0, 0, 0, 475], 1024, 0.85);
    expect(s3.breakdown.uniqueDemandPages).toBe(1499);
    expect(s3.breakdown.servedPages).toBe(1024);
    expect(s3.breakdown.poolShortagePages).toBe(475);
    expect(s3.breakdown.rolledBackPages).toBe(0);
    expect(s3.snap.lastObservedLoad).toBeCloseTo(1499 / 1024, 8);
    expect(s3.snap.lastSignedFreePages).toBe(-475);
    expect(s3.bias).toBeGreaterThan(0);

    // Simultaneous pool shortage + window rollback + index rollback via explicit 124-word counters
    const fullWords = new Uint32Array(VSM_COUNTERS_WORDS);
    fullWords[VSM_COUNTER_REQUESTED_PAGES] = 1499;
    fullWords[VSM_COUNTER_ALLOCATED_PAGES] = 1024;
    fullWords[VSM_COUNTER_MISSING_PAGES] = 675;
    fullWords[VSM_COUNTER_POOL_SHORTAGE_PAGES] = 475;
    fullWords[VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES] = 120;
    fullWords[VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES] = 80;
    fullWords[VSM_COUNTER_OUTER_REQUESTED_PAGES] = 16;
    fullWords[VSM_COUNTER_OUTER_ALLOCATED_PAGES] = 16;
    fullWords[VSM_COUNTER_OUTER_MISSING_PAGES] = 6;
    fullWords[VSM_COUNTER_OUTER_OVERFLOW_WINDOWS] = 1;
    fullWords[VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES] = 6;
    const s4 = evalSample([...fullWords], 1024, 0.85);
    expect(s4.breakdown.uniqueDemandPages).toBe(1499);
    expect(s4.breakdown.servedPages).toBe(824);
    expect(s4.breakdown.poolShortagePages).toBe(475);
    expect(s4.breakdown.windowOverflowRollbackPages).toBe(120);
    expect(s4.breakdown.indexOverflowRollbackPages).toBe(80);

    // Outer window rollback reports 'outer-window-overflow', never 'outer-coverage-exceeds-pool-capacity'
    const attrWin = decodeVirtualShadowMapAttribution({
      frameIndex: 1,
      projectionGeneration: 1,
      clipmapLevels: 3,
      cacheMode: 'uncached',
      boundsConvergenceEnabled: true,
      poolCapacityPages: 256,
      maxRasterWindows: 4,
      regularCasterCount: 0,
      nearClusterInstanceCount: 0,
      middleClusterInstanceCount: 0,
      outerClusterInstanceCount: 0,
      clusterBatchSlices: [],
      countersWords: fullWords,
      windowsWords: new Uint32Array((4 + 3) * 8),
      pageFlagsWords: new Uint32Array(computeVsmTableEntries(3)),
      clusterWinCountersHeaderWords: 8,
    });
    expect(attrWin.outer.poolShortagePages).toBe(0);
    expect(attrWin.outer.windowOverflowRollbackPages).toBe(6);
    expect(attrWin.coverageAssessment.coverageFailureReason).toBe('outer-window-overflow');

    const idxWords = new Uint32Array(VSM_COUNTERS_WORDS);
    idxWords[VSM_COUNTER_OUTER_REQUESTED_PAGES] = 16;
    idxWords[VSM_COUNTER_OUTER_ALLOCATED_PAGES] = 16;
    idxWords[VSM_COUNTER_OUTER_MISSING_PAGES] = 4;
    idxWords[VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES] = 4;
    const attrIdx = decodeVirtualShadowMapAttribution({
      frameIndex: 1,
      projectionGeneration: 1,
      clipmapLevels: 3,
      cacheMode: 'uncached',
      boundsConvergenceEnabled: true,
      poolCapacityPages: 256,
      maxRasterWindows: 4,
      regularCasterCount: 0,
      nearClusterInstanceCount: 0,
      middleClusterInstanceCount: 0,
      outerClusterInstanceCount: 0,
      clusterBatchSlices: [],
      countersWords: idxWords,
      windowsWords: new Uint32Array((4 + 3) * 8),
      pageFlagsWords: new Uint32Array(computeVsmTableEntries(3)),
      clusterWinCountersHeaderWords: 8,
    });
    expect(attrIdx.coverageAssessment.coverageFailureReason).toBe('outer-index-overflow');
  });

  it('unifies caster eligibility, cache keys, and per-level regular/cluster culling across active effective level masks (R3-03)', () => {
    expect(
      resolveEffectiveVsmActiveLevelMasks(
        { shadowLayerMask: 1, shadowCascadeLayerMasks: [1, 5, 1] },
        3,
      ),
    ).toEqual({
      clipmapLevels: 3,
      nearMask: 1,
      middleMask: 5,
      outerMask: 1,
      unionMask: 5,
    });
    expect(
      resolveEffectiveVsmActiveLevelMasks(
        { shadowLayerMask: 5, shadowCascadeLayerMasks: [1, 1] },
        2,
      ),
    ).toEqual({
      clipmapLevels: 2,
      nearMask: 1,
      middleMask: 1,
      outerMask: 1,
      unionMask: 1,
    });

    const env = createMockVsmAssetEnv();
    const clusterController = new ClusterLodController(env.kernel, env.assets, () => true);
    expect(clusterController.registerAsset(10 as MeshId, makeMinimalSingleClusterAsset()).ok).toBe(
      true,
    );
    const vsm = new VirtualShadowMapController(env.kernel, env.assets);

    const buildInput = (args: {
      clipmapLevels: 2 | 3;
      baseMask: number;
      cascadeMasks: readonly number[];
      objLayerMask: number;
      skinned?: boolean;
      customShadow?: boolean;
      useCluster?: boolean;
    }) => {
      const fix = makeMockCasterFixtures(1);
      const obj = fix.objects.get(1);
      if (!obj) throw new Error('missing mock object 1');
      fix.objects.set(1, {
        ...obj,
        layerMask: args.objLayerMask,
        skinned: args.skinned === true,
      });
      if (args.customShadow) {
        const mat = fix.materialsById.get(obj.materialId);
        if (mat) {
          fix.materialsById.set(obj.materialId, {
            ...mat,
            input: { ...mat.input, customShadowShaderKey: 'custom-vsm-deny' },
          });
        }
      }
      return {
        options: {
          enabled: true,
          clipmapLevels: args.clipmapLevels,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 256,
          maxRasterWindows: 16,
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
            id: 1,
            kind: 'directional' as const,
            direction: [-0.2, -0.9, -0.35] as const,
            color: [1, 1, 1] as const,
            intensity: 3,
            castShadow: true,
            shadowLayerMask: args.baseMask,
            shadowCascadeLayerMasks: args.cascadeMasks,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: fix.rowToObjectId,
        resolveObject: (id: number) => fix.objects.get(id),
        meshesById: fix.meshesById,
        materialsByKey: fix.materialsByKey,
        materialsById: fix.materialsById,
        materialMetaById: fix.materialMetaById,
        clusterController,
        clusterConfig: resolveClusterLodConfig(args.useCluster === true),
      };
    };

    // 1. 3-level & 2-level partial inclusion of skinned / custom-shadow casters -> natively admitted by VSM!
    const skin3 = vsm.prepareFrame(
      buildInput({
        clipmapLevels: 3,
        baseMask: 1,
        cascadeMasks: [1, 5, 1],
        objLayerMask: 4,
        skinned: true,
      }),
    );
    expect(skin3?.diagnostics.active).toBe(true);
    expect(skin3?.regularCasterCount).toBe(1);
    expect(skin3?.regularDraws[0]?.skinned).toBe(true);
    vsm.commitPreparedFrame();

    const cust3 = vsm.prepareFrame(
      buildInput({
        clipmapLevels: 3,
        baseMask: 1,
        cascadeMasks: [1, 1, 5],
        objLayerMask: 4,
        customShadow: true,
      }),
    );
    expect(cust3?.diagnostics.active).toBe(true);
    expect(cust3?.regularCasterCount).toBe(1);
    vsm.commitPreparedFrame();

    const skin2 = vsm.prepareFrame(
      buildInput({
        clipmapLevels: 2,
        baseMask: 1,
        cascadeMasks: [1, 5],
        objLayerMask: 4,
        skinned: true,
      }),
    );
    expect(skin2?.diagnostics.active).toBe(true);
    expect(skin2?.regularCasterCount).toBe(1);
    expect(skin2?.regularDraws[0]?.skinned).toBe(true);
    vsm.commitPreparedFrame();

    // 2. Reverse full exclusion: baseMask=5 includes bit 4, but all active levels [1,1,1] / [1,1] exclude bit 4
    const excl3 = vsm.prepareFrame(
      buildInput({
        clipmapLevels: 3,
        baseMask: 5,
        cascadeMasks: [1, 1, 1],
        objLayerMask: 4,
        skinned: true,
      }),
    );
    expect(excl3?.diagnostics.active).toBe(true);
    expect(excl3?.regularCasterCount).toBe(0);
    vsm.commitPreparedFrame();

    const excl2 = vsm.prepareFrame(
      buildInput({
        clipmapLevels: 2,
        baseMask: 5,
        cascadeMasks: [1, 1],
        objLayerMask: 4,
        customShadow: true,
      }),
    );
    expect(excl2?.diagnostics.active).toBe(true);
    expect(excl2?.regularCasterCount).toBe(0);
    vsm.commitPreparedFrame();

    // 3. Supported Regular & Cluster LOD partial inclusion in middle-only [1,5,1] and outer-only [1,1,5]
    // plus hot-switch and submitFrame failure (discardPreparedFrame) retry!
    for (const useCluster of [false, true]) {
      const baseAllExcluded = vsm.prepareFrame(
        buildInput({
          clipmapLevels: 3,
          baseMask: 5,
          cascadeMasks: [1, 1, 1],
          objLayerMask: 4,
          useCluster,
        }),
      );
      expect(baseAllExcluded?.diagnostics.active).toBe(true);
      expect(baseAllExcluded?.regularCasterCount).toBe(0);
      expect(baseAllExcluded?.clusterBatches.length).toBe(0);
      vsm.commitPreparedFrame();
      const genBefore = vsm.diagnostics?.committedProjectionGeneration;

      // Hot-switch to middle-only [1, 5, 1] -> abort before submit -> retry must still invalidate middle!
      const midAborted = vsm.prepareFrame(
        buildInput({
          clipmapLevels: 3,
          baseMask: 1,
          cascadeMasks: [1, 5, 1],
          objLayerMask: 4,
          useCluster,
        }),
      );
      expect(midAborted?.diagnostics.active).toBe(true);
      expect(midAborted?.diagnostics.invalidationReasons).toContain('level-dirty');
      expect(midAborted?.diagnostics.middleShadowLayerMask).toBe(5);
      if (useCluster) {
        expect(midAborted?.regularCasterCount).toBe(0);
        expect(midAborted?.clusterBatches.length).toBe(1);
      } else {
        expect(midAborted?.regularCasterCount).toBe(1);
      }
      vsm.discardPreparedFrame();
      expect(vsm.diagnostics?.committedMiddleShadowLayerMask).toBe(1);
      expect(vsm.diagnostics?.committedProjectionGeneration).toBe(genBefore);

      const midCommitted = vsm.prepareFrame(
        buildInput({
          clipmapLevels: 3,
          baseMask: 1,
          cascadeMasks: [1, 5, 1],
          objLayerMask: 4,
          useCluster,
        }),
      );
      expect(midCommitted?.diagnostics.invalidationReasons).toContain('level-dirty');
      expect(midCommitted?.diagnostics.middleShadowLayerMask).toBe(5);
      vsm.commitPreparedFrame();
      expect(vsm.diagnostics?.committedMiddleShadowLayerMask).toBe(5);

      // Hot-switch to outer-only [1, 1, 5] -> full config-changed generation advance
      const outerCommitted = vsm.prepareFrame(
        buildInput({
          clipmapLevels: 3,
          baseMask: 1,
          cascadeMasks: [1, 1, 5],
          objLayerMask: 4,
          useCluster,
        }),
      );
      expect(outerCommitted?.diagnostics.resetReason).toBe('config-changed');
      if (useCluster) {
        expect(outerCommitted?.regularCasterCount).toBe(0);
        expect(outerCommitted?.clusterBatches.length).toBe(1);
      } else {
        expect(outerCommitted?.regularCasterCount).toBe(1);
      }
      vsm.commitPreparedFrame();
      expect(vsm.diagnostics?.committedOuterShadowLayerMask).toBe(5);
    }

    vsm.dispose();
    clusterController.dispose();
  });

  it('eliminates 2-level zero-bias jump (15.9921875m filter margin), sub-page snap oscillation, and 160-frame threshold chatter while preserving explicit policies (D2 / R4a-03)', () => {
    const state = createVsmRetainedProjectionState();
    const baseProj = computeNearLayerVsmProjection(
      {
        cameraPos: [0, 2.5, 4],
        cameraForward: [0, 0, -1],
        lightDir: [0, -1, 0],
        clipmapLevels: 2,
        firstLevelExtent: 32,
        snapPages: 1,
        maxPhysicalPages: 1024,
        shadowDistance: 45,
      },
      state,
    );

    const disabledPlan = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 2,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: baseProj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 45,
      cameraPosition: [0, 2.5, 4],
      cameraForward: [0, 0, -1],
      clipmapOrigin: [0, 0, 0],
      dynamicBudgetEnabled: false,
      dynamicLodBias: 0,
    });
    expect(disabledPlan.nearMaxDistance).toBe(1e9);
    expect(disabledPlan.nearValidHalfExtent).toBeCloseTo(15.9921875, 7);

    const fp1 = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 2,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: baseProj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 45,
      cameraPosition: [0, 2.5, 4],
      cameraForward: [0, 0, -1],
      clipmapOrigin: [0, 0, 0],
      dynamicBudgetEnabled: true,
      filterMarginTexels: 1.5,
    });
    const fp3 = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 2,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: baseProj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 45,
      cameraPosition: [0, 2.5, 4],
      cameraForward: [0, 0, -1],
      clipmapOrigin: [0, 0, 0],
      dynamicBudgetEnabled: true,
      filterMarginTexels: 3.5,
    });
    expect(fp1.nearValidHalfExtent).toBeCloseTo(16 - 3 * (32 / 16384), 7);
    expect(fp3.nearValidHalfExtent).toBeCloseTo(16 - 5 * (32 / 16384), 7);

    const dyn0 = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 2,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: baseProj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 45,
      cameraPosition: [0, 2.5, 4],
      cameraForward: [0, 0, -1],
      clipmapOrigin: baseProj.clipmapOrigin,
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0,
      filterMarginTexels: 2.5,
    });
    const dynEps = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 2,
      firstLevelExtent: 32,
      middleLevelExtent: 32,
      outerLevelExtent: baseProj.outerFullWidth,
      snapPages: 1,
      shadowDistance: 45,
      cameraPosition: [0, 2.5, 4],
      cameraForward: [0, 0, -1],
      clipmapOrigin: baseProj.clipmapOrigin,
      dynamicBudgetEnabled: true,
      dynamicLodBias: 0.000497,
      filterMarginTexels: 2.5,
    });
    expect(Math.abs(dyn0.nearMaxDistance - dynEps.nearMaxDistance)).toBeLessThan(0.01);
    expect(
      selectVirtualShadowMapClipmapLevel([15, 0, 0], dyn0, 2, baseProj.lightView, baseProj.lightVp),
    ).toBe('near');
    expect(
      selectVirtualShadowMapClipmapLevel(
        [15, 0, 0],
        dynEps,
        2,
        baseProj.lightView,
        baseProj.lightVp,
      ),
    ).toBe('near');

    // R4a-03 Counterexample 1: sub-page snap crossing x = 0.1249 <-> 0.1251 at bias = 0.006988, receiver [15.92, 0, -18]
    const evalAtCamX = (camX: number) => {
      const st = createVsmRetainedProjectionState();
      const pr = computeNearLayerVsmProjection(
        {
          cameraPos: [camX, 2.5, 0],
          cameraForward: [0, 0, -1],
          lightDir: [0, -1, 0],
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 1024,
          shadowDistance: 45,
        },
        st,
      );
      const sel = resolveVirtualShadowMapLevelSelection({
        clipmapLevels: 2,
        firstLevelExtent: 32,
        middleLevelExtent: 32,
        outerLevelExtent: pr.outerFullWidth,
        snapPages: 1,
        shadowDistance: 45,
        cameraPosition: [camX, 2.5, 0],
        cameraForward: [0, 0, -1],
        clipmapOrigin: pr.clipmapOrigin,
        dynamicBudgetEnabled: true,
        dynamicLodBias: 0.006988,
        filterMarginTexels: 2.5,
      });
      return selectVirtualShadowMapClipmapLevel([15.92, 0, -18], sel, 2, pr.lightView, pr.lightVp);
    };
    expect(evalAtCamX(0.1249)).toBe('near');
    expect(evalAtCamX(0.1251)).toBe('near');

    // R4a-03 Counterexample 2: 160-frame closed-loop step pressure right on active threshold (975 vs 939 / 1136)
    const runStepLoop = (recoveryLoadRatio: number) => {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      let pendingSample: Uint8Array | undefined;
      let nextTicket = 1;
      const assets = {
        beginReadBuffer: () => nextTicket++,
        pollReadBuffer: () => {
          const out = pendingSample;
          pendingSample = undefined;
          return out;
        },
        discardReadbackTicket: () => {
          pendingSample = undefined;
        },
      } as unknown as KernelAssetApi;
      const opts = {
        enabled: true,
        loadLimit: 0.85,
        recoveryLoadRatio,
        maxLodBias: 2.0,
        overBudgetLerp: 0.5,
        recoveryLerp: 0.1,
        recoveryDelayFrames: 10,
        maxFeedbackAgeFrames: 8,
      };
      const levels: string[] = [];
      for (let f = 0; f < 166; f++) {
        const bias = ctrl.pollBeforePrepare({
          options: opts,
          assets,
          deviceEpoch: 1,
          poolBufferId: 1 as BufferId,
          poolCapacity: 1136,
          clipmapLevels: 2,
          committedGeneration: 1,
          currentFrameIndex: f,
        });
        const sel = resolveVirtualShadowMapLevelSelection({
          clipmapLevels: 2,
          firstLevelExtent: 32,
          middleLevelExtent: 32,
          outerLevelExtent: baseProj.outerFullWidth,
          snapPages: 1,
          shadowDistance: 45,
          cameraPosition: [0, 2.5, 4],
          cameraForward: [0, 0, -1],
          clipmapOrigin: baseProj.clipmapOrigin,
          dynamicBudgetEnabled: true,
          dynamicLodBias: bias,
          filterMarginTexels: 2.5,
        });
        const chosen = selectVirtualShadowMapClipmapLevel(
          [16.07, 0, 0],
          sel,
          2,
          baseProj.lightView,
        );
        levels.push(chosen);
        const demand = f < 120 ? (chosen === 'near' ? 975 : 939) : 650;
        const words = new Uint32Array(VSM_COUNTERS_WORDS);
        words[VSM_COUNTER_REQUESTED_PAGES] = demand;
        words[VSM_COUNTER_ALLOCATED_PAGES] = demand;
        pendingSample = new Uint8Array(words.buffer);
        ctrl.issueAfterCommit({
          enabled: true,
          assets,
          deviceEpoch: 1,
          poolBufferId: 1 as BufferId,
          poolCapacity: 1136,
          clipmapLevels: 2,
          projectionGeneration: 1,
          committedFrameIndex: f,
          submittedLodBias: bias,
        });
      }
      let switchesSteady = 0;
      for (let i = 1; i < 120; i++) {
        if (levels[i] !== levels[i - 1]) switchesSteady += 1;
      }
      return { switchesSteady, finalLevel: levels[165], finalBias: ctrl.currentLodBias };
    };
    const unstabilized = runStepLoop(1.0);
    const stabilized = runStepLoop(0.9);
    expect(unstabilized.switchesSteady).toBeGreaterThanOrEqual(7);
    expect(stabilized.switchesSteady).toBe(1);
    expect(stabilized.finalLevel).toBe('near');
    expect(stabilized.finalBias).toBe(0);
  });

  it('converges 2-frame delayed feedback across continuous projectionGeneration turns and blocks pre-cut ready samples in pollBeforePrepare + failed submit retry (D3 / R4a-04 / R4a-05)', () => {
    const baseOpts = {
      enabled: true,
      loadLimit: 0.85,
      maxLodBias: 2.0,
      overBudgetLerp: 0.5,
      recoveryLerp: 0.1,
      recoveryDelayFrames: 10,
      maxFeedbackAgeFrames: 8,
    };

    // 1. Multi-slot 4-ticket queue with 2-frame async delay & projectionGeneration +1 every frame (32 frames)
    {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      let nextId = 0x7000_0001;
      let curFrame = 0;
      const inPool = new Map<number, { readyFrame: number; bytes: Uint8Array }>();
      const sampleWords = new Uint32Array(VSM_COUNTERS_WORDS);
      sampleWords[VSM_COUNTER_REQUESTED_PAGES] = 1499;
      sampleWords[VSM_COUNTER_ALLOCATED_PAGES] = 1024;
      sampleWords[VSM_COUNTER_MISSING_PAGES] = 475;
      sampleWords[VSM_COUNTER_POOL_SHORTAGE_PAGES] = 475;

      const assets = {
        scheduleFrameReadBuffer: () => {
          if (inPool.size >= 4) return undefined;
          const id = nextId++;
          inPool.set(id, {
            readyFrame: curFrame + 2,
            bytes: new Uint8Array(sampleWords.slice().buffer),
          });
          return id;
        },
        pollReadBuffer: (id: number) => {
          const rec = inPool.get(id);
          if (!rec || curFrame < rec.readyFrame) return undefined;
          inPool.delete(id);
          return rec.bytes;
        },
        discardReadbackTicket: (id: number) => {
          inPool.delete(id);
        },
        abandonStagedFrameReadBuffer: (id: number) => {
          inPool.delete(id);
        },
      } as unknown as KernelAssetApi;

      for (let f = 1; f <= 32; f++) {
        curFrame = f;
        const bias = ctrl.pollBeforePrepare({
          options: baseOpts,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          committedGeneration: f,
          currentFrameIndex: f,
        });
        ctrl.stageBeforeSubmit({
          enabled: true,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          submittedLodBias: bias,
        });
        ctrl.commitStagedOrIssue({
          enabled: true,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          projectionGeneration: f,
          committedFrameIndex: f,
          submittedLodBias: bias,
        });
      }
      const snap = ctrl.snapshot();
      expect(snap.feedbackReadbacksIssued).toBe(32);
      expect(snap.feedbackUpdatesApplied).toBe(30);
      expect(snap.droppedStaleFeedbacks).toBe(0);
      expect(snap.currentLodBias).toBeGreaterThan(0.8);
      expect(snap.peakInFlightCount).toBeGreaterThanOrEqual(2);
      ctrl.reclaimAndReset(assets, 1, true);
      expect(inPool.size).toBe(0);
      expect(ctrl.snapshot().feedbackTicketsReclaimed).toBe(32);
    }

    // 2. Out-of-order completion: T_12 settles before T_11 -> applies T_12 and immediately discards T_11
    {
      const ctrl = new VsmDynamicBudgetFeedbackController();
      const ready = new Map<number, Uint8Array>();
      const discarded: number[] = [];
      let nextId = 0x7000_0100;
      const assets = {
        scheduleFrameReadBuffer: () => nextId++,
        pollReadBuffer: (id: number) => {
          const b = ready.get(id);
          if (b !== undefined) ready.delete(id);
          return b;
        },
        discardReadbackTicket: (id: number) => {
          discarded.push(id);
          ready.delete(id);
        },
      } as unknown as KernelAssetApi;

      const mkBytes = (req: number) => {
        const w = new Uint32Array(VSM_COUNTERS_WORDS);
        w[VSM_COUNTER_REQUESTED_PAGES] = req;
        w[VSM_COUNTER_ALLOCATED_PAGES] = Math.min(1024, req);
        w[VSM_COUNTER_POOL_SHORTAGE_PAGES] = Math.max(0, req - 1024);
        return new Uint8Array(w.buffer);
      };

      for (const f of [10, 11, 12]) {
        ctrl.pollBeforePrepare({
          options: baseOpts,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          committedGeneration: 1,
          currentFrameIndex: f,
        });
        ctrl.stageBeforeSubmit({
          enabled: true,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          submittedLodBias: 0,
        });
        ctrl.commitStagedOrIssue({
          enabled: true,
          assets,
          deviceEpoch: 1,
          poolBufferId: 10 as BufferId,
          poolCapacity: 1024,
          clipmapLevels: 3,
          projectionGeneration: 1,
          committedFrameIndex: f,
          submittedLodBias: 0,
        });
      }
      ready.set(0x7000_0102, mkBytes(1400));
      ctrl.pollBeforePrepare({
        options: baseOpts,
        assets,
        deviceEpoch: 1,
        poolBufferId: 10 as BufferId,
        poolCapacity: 1024,
        clipmapLevels: 3,
        committedGeneration: 1,
        currentFrameIndex: 13,
      });
      expect(ctrl.snapshot().lastFeedbackFrameIndex).toBe(12);
      expect(ctrl.snapshot().feedbackUpdatesApplied).toBe(1);
      expect(discarded).toEqual([0x7000_0100, 0x7000_0101]);
      expect(ctrl.snapshot().inFlightCount).toBe(0);
    }

    // 3. R4a-04 Camera-cut race when pre-cut sample becomes ready on the cut frame + failed submit retry!
    {
      const env = createMockVsmAssetEnv();
      const readySamples = new Map<number, Uint8Array>();
      let nextTicket = 0x7000_0200;
      let abandonedTickets = 0;
      let discardedTickets = 0;
      Object.assign(env.assets, {
        scheduleFrameReadBuffer: () => nextTicket++,
        pollReadBuffer: (id: number) => {
          const b = readySamples.get(id);
          if (b !== undefined) readySamples.delete(id);
          return b;
        },
        discardReadbackTicket: (id: number) => {
          discardedTickets += 1;
          readySamples.delete(id);
        },
        abandonStagedFrameReadBuffer: (id: number) => {
          abandonedTickets += 1;
          readySamples.delete(id);
        },
      });
      const cl = new ClusterLodController(env.kernel, env.assets, () => true);
      const vsm = new VirtualShadowMapController(env.kernel, env.assets);
      const fix = makeMockCasterFixtures(2);
      const mkFrame = (historyVersion: number) => ({
        options: {
          enabled: true,
          clipmapLevels: 3 as const,
          firstLevelExtent: 32,
          maxPhysicalPages: 256,
          dynamicBudget: { enabled: true },
        },
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        hdrFormat: 'rgba16float' as GPUTextureFormat,
        viewWidth: 128,
        viewHeight: 128,
        camera: { ...makeMockCamera(), historyVersion },
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0.2, -1, -0.2] as const,
            color: [1, 1, 1] as const,
            intensity: 3,
            castShadow: true,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: fix.rowToObjectId,
        resolveObject: (id: number) => fix.objects.get(id),
        meshesById: fix.meshesById,
        materialsByKey: fix.materialsByKey,
        materialsById: fix.materialsById,
        materialMetaById: fix.materialMetaById,
        clusterController: cl,
        clusterConfig: resolveClusterLodConfig(false),
      });

      expect(vsm.prepareFrame(mkFrame(0))).toBeDefined();
      vsm.commitPreparedFrame();
      const overWords = new Uint32Array(VSM_COUNTERS_WORDS);
      overWords[VSM_COUNTER_REQUESTED_PAGES] = 1000;
      overWords[VSM_COUNTER_ALLOCATED_PAGES] = 256;
      overWords[VSM_COUNTER_POOL_SHORTAGE_PAGES] = 744;
      readySamples.set(0x7000_0200, new Uint8Array(overWords.buffer));

      // Frame 2: Camera cut (historyVersion 0 -> 1) + simulated submitFrame failure (discardPreparedFrame)
      const cutAttempt = vsm.prepareFrame(mkFrame(1));
      expect(cutAttempt?.diagnostics.dynamicBudget.feedbackUpdatesApplied).toBe(0);
      expect(cutAttempt?.diagnostics.dynamicBudget.droppedStaleFeedbacks).toBe(1);
      expect(cutAttempt?.diagnostics.dynamicBudget.currentLodBias).toBe(0);
      expect(discardedTickets).toBe(1);
      vsm.discardPreparedFrame();
      expect(abandonedTickets).toBe(1);

      // Retry Frame 2 after failed submit: still dynamicLodBias === 0, zero extra stale drops, commits cleanly
      const cutRetry = vsm.prepareFrame(mkFrame(1));
      expect(cutRetry?.diagnostics.dynamicBudget.feedbackUpdatesApplied).toBe(0);
      expect(cutRetry?.diagnostics.dynamicBudget.droppedStaleFeedbacks).toBe(1);
      expect(cutRetry?.diagnostics.dynamicBudget.currentLodBias).toBe(0);
      vsm.commitPreparedFrame();
      expect(vsm.diagnostics?.dynamicBudget.feedbackReadbacksIssued).toBe(2);

      vsm.dispose();
      cl.dispose();
    }
  });
});

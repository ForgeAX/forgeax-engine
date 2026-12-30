import {
  FrameRecorder,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelDynamicGiRuntimeStats,
  type KernelOwnedAssetApi,
  ok,
  type RenderKernelExecutionTarget,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { standard3dPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d';
import { describe, expect, it } from 'vitest';
import { createKernelRenderHost } from '../kernel-render-host';

function makeRcStatsBytes(words: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(64);
  const view = new DataView(buf);
  for (let i = 0; i < Math.min(16, words.length); i++) {
    view.setUint32(i * 4, words[i] ?? 0, true);
  }
  return new Uint8Array(buf);
}

function createTelemetryMockKernel(
  runtimeStats: KernelDynamicGiRuntimeStats,
  rcStatsBytes: Uint8Array,
): RenderKernelExecutionTarget {
  let nextId = 1;
  let nextTicket = 100;
  const tickets = new Map<number, Uint8Array>();
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    beginReadBuffer: (_id, _size) => {
      const tid = nextTicket++;
      tickets.set(tid, rcStatsBytes);
      return tid;
    },
    pollReadBuffer: (tid) => {
      const bytes = tickets.get(tid);
      if (bytes !== undefined) tickets.delete(tid);
      return bytes;
    },
    readBuffer: async () => rcStatsBytes,
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  const recorder = new FrameRecorder();
  let nextCullId = 1;
  return {
    backendKind: 'rust-wgpu-native',
    supportsScene4Bgl: true,
    supportsCompute: true,
    supportsSceneAccel: true,
    assets,
    getDynamicGiRuntimeStats: () => runtimeStats,
    beginFrame: () => {
      recorder.reset();
      nextCullId = 1;
      return ok(recorder);
    },
    cull: () =>
      ok({
        cullId: nextCullId++ as KernelCullSummary['cullId'],
        candidateCount: 0,
        visibleOpaqueCount: 0,
        visibleMaskedCount: 0,
        visibleTransparentCount: 0,
        visibleShadowCasterCount: 0,
        visibleBoundsMin: [0, 0, 0],
        visibleBoundsMax: [0, 0, 0],
        visibleLights: [],
      } satisfies KernelCullSummary),
    submitFrame: () =>
      ok({
        frameId: 1,
        status: 'ready' as const,
        sceneRevision: 1,
        submittedPassCount: 0,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedSceneDrawCount: 0,
        submittedTriangleCount: 0,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
      }),
  };
}

describe('P0-19 KernelRenderHost DynamicGi telemetry, rc_stats & DumpStats', () => {
  it('exposes SurfaceCacheStats, SkinnedRtStats, FarField count, GPU rc_stats, and oversubscription warning', async () => {
    const runtimeStats: KernelDynamicGiRuntimeStats = {
      rayQuery: true,
      rtBlasCount: 14,
      rtCompactedBlasCount: 10,
      rtTlasInstanceCount: 42,
      rtFarFieldInstanceCount: 6,
      rtTriangleCount: 120_000,
      surfaceCache: {
        atlasSize: 2048,
        meshCardsCount: 24,
        cardsCount: 144,
        pagesCount: 64,
        capturedThisFrame: 8,
        culledCards: 12,
        downgradedCards: 3,
        evictedPages: 2,
        feedbackRequestsReceived: 18,
        feedbackHiresUpgrades: 5,
        feedbackHiresDowngrades: 1,
        exposureEpochRecaches: 2,
        occupiedTexels: 4_063_232,
        totalTexels: 4_194_304,
        estimatedAtlasVramBytes: 67_108_864,
        atlasOccupancy: 4_063_232 / 4_194_304,
        oversubscribed: true,
      },
      skinnedRt: {
        activePoseCount: 4,
        skinnedVbBytes: 262_144,
        totalVertexDispatches: 40,
        totalTriangleDispatches: 40,
        totalDynamicBlasBuilds: 4,
        totalBlasRefits: 36,
        totalPeriodicRebuilds: 2,
        totalRawTriDispatches: 8,
        totalWpoDispatches: 5,
        totalDynamicBlasSkipped: 1,
        totalDynamicPrimitivesSkipped: 1024,
      },
    };
    const rcBytes = makeRcStatsBytes([
      9, 2048, 512, 1536, 32, 8, 128, 2, 200, 1, 550, 38, 3, 256, 16, 0,
    ]);
    const kernel = createTelemetryMockKernel(runtimeStats, rcBytes);
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      dynamicGi: { enabled: true },
    }).unwrap();
    try {
      // Enable DynamicGi HWRT directly so `featureSuite.dynamicGi` & `featureSuite.dynamicGiActive` are live.
      const dynamicGiRes = host.enableDynamicGi({ giEnabled: true, reflectionsEnabled: true });
      expect(dynamicGiRes.ok).toBe(true);

      // Call 1 schedules non-blocking rc_stats readback; call 2 harvests completed ticket.
      const first = host.getDynamicGiTelemetry();
      expect(first.surfaceCache).toEqual(runtimeStats.surfaceCache);
      expect(first.skinnedRt).toEqual(runtimeStats.skinnedRt);
      expect(first.rtFarFieldInstanceCount).toBe(6);
      expect(first.atlasOccupancy).toBeCloseTo(4_063_232 / 4_194_304, 5);
      expect(first.oversubscribed).toBe(true);
      expect(first.warnings.some((w) => w.includes('surface cache atlas oversubscribed'))).toBe(
        true,
      );
      expect(
        first.warnings.some(
          (w) =>
            w.includes('dynamic RT BLAS update budget exceeded') && w.includes('skippedBlas=1'),
        ),
      ).toBe(true);

      const second = host.getDynamicGiTelemetry();
      expect(second.radianceCache).toEqual({
        frameIndex: 9,
        maxProbes: 2048,
        activeProbes: 512,
        freeProbes: 1536,
        allocatedThisFrame: 32,
        freedThisFrame: 8,
        tracedThisFrame: 128,
        overflowCount: 2,
        bucket0Count: 200,
        bucket0Downsample: 1,
        allocPtr: 550,
        freeTop: 38,
        maxUpdateBucket: 3,
        maxTraceCostFromMaxBucket: 256,
        octRes: 16,
      });
      expect(second.warnings.some((w) => w.includes('radiance cache probe pool overflowed'))).toBe(
        true,
      );

      const asyncRc = await host.readRadianceCacheStats();
      expect(asyncRc?.activeProbes).toBe(512);

      const dump = host.dumpDynamicGiSceneStats();
      expect(dump).toContain('[DynamicGiScene.DumpStats]');
      expect(dump).toContain('farFieldTlas=6');
      expect(dump).toContain('oversubscribed=true');
      expect(dump).toContain('SkinnedRT: poses=4');
      expect(dump).toContain('RadianceCache: frame=9 active=512/2048');
      expect(dump).toContain('WARNING: DynamicGi surface cache atlas oversubscribed');
      expect(dump).toContain('WARNING: DynamicGi dynamic RT BLAS update budget exceeded');
    } finally {
      host.dispose();
    }
  });

  it('omits dynamic RT BLAS warning when totalDynamicBlasSkipped === 0', () => {
    const runtimeStats: KernelDynamicGiRuntimeStats = {
      rayQuery: true,
      rtBlasCount: 4,
      rtCompactedBlasCount: 4,
      rtTlasInstanceCount: 8,
      rtFarFieldInstanceCount: 0,
      rtTriangleCount: 10_000,
      skinnedRt: {
        activePoseCount: 2,
        skinnedVbBytes: 65_536,
        totalVertexDispatches: 4,
        totalTriangleDispatches: 4,
        totalDynamicBlasBuilds: 2,
        totalBlasRefits: 2,
        totalPeriodicRebuilds: 0,
        totalRawTriDispatches: 0,
        totalWpoDispatches: 0,
        totalDynamicBlasSkipped: 0,
        totalDynamicPrimitivesSkipped: 0,
      },
    };
    const kernel = createTelemetryMockKernel(runtimeStats, makeRcStatsBytes([1, 2048, 10, 2038]));
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      dynamicGi: { enabled: true },
    }).unwrap();
    try {
      host.enableDynamicGi({ giEnabled: true }).unwrap();
      const snap = host.getDynamicGiTelemetry();
      expect(snap.warnings.some((w) => w.includes('dynamic RT BLAS'))).toBe(false);
    } finally {
      host.dispose();
    }
  });
});

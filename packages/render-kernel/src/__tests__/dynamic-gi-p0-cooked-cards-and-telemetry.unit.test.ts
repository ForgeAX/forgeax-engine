import { describe, expect, it } from 'vitest';
import {
  decodeRadianceCacheStats,
  isSurfaceCacheAtlasOversubscribed,
  type KernelMeshDesc,
  toKernelMeshCardLayoutDesc,
} from '../contract.js';
import {
  type NativeThreadStats,
  reinterleaveStandardMeshStreams,
  toKernelDynamicGiRuntimeStats,
} from '../desktop/core.js';

describe('P0-12 cooked MeshCardLayout wire conversion & stream preservation', () => {
  it('converts an offline MeshCardLayout artifact (stripping extra digest/sampling metadata) and preserves it across split-stream reinterleave', () => {
    // Matches the exact MeshCardLayout shape produced by `@forgeax/engine-geometry` `buildMeshCardLayout`.
    const cookedArtifact = {
      meshDigest: 'a'.repeat(64),
      sidednessDigest: 'b'.repeat(64),
      bounds: { min: [-1, -1, -1] as const, max: [1, 1, 1] as const },
      cards: [
        {
          origin: [-1, -1, -1] as const,
          u: [0, 0, 1] as const,
          v: [0, 1, 0] as const,
          n: [-1, 0, 0] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
        {
          origin: [1, -1, 1] as const,
          u: [0, 0, -1] as const,
          v: [0, 1, 0] as const,
          n: [1, 0, 0] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
        {
          origin: [-1, -1, -1] as const,
          u: [1, 0, 0] as const,
          v: [0, 0, 1] as const,
          n: [0, -1, 0] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
        {
          origin: [-1, 1, 1] as const,
          u: [1, 0, 0] as const,
          v: [0, 0, -1] as const,
          n: [0, 1, 0] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
        {
          origin: [1, -1, -1] as const,
          u: [-1, 0, 0] as const,
          v: [0, 1, 0] as const,
          n: [0, 0, -1] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
        {
          origin: [-1, -1, 1] as const,
          u: [1, 0, 0] as const,
          v: [0, 1, 0] as const,
          n: [0, 0, 1] as const,
          width: 2,
          height: 2,
          depth: 2,
        },
      ],
      sampling: {
        resolution: 8,
        spacing: 0.25,
        rays: 1024,
        surfels: 384,
        weightedCoverage: 12,
        representedWeight: 12,
        rejectedInside: 0,
      },
    };

    const wire = toKernelMeshCardLayoutDesc(cookedArtifact);
    expect(wire).toBeDefined();
    expect(wire?.cards.length).toBe(6);
    expect(wire?.bounds.min).toEqual([-1, -1, -1]);
    expect(wire?.bounds.max).toEqual([1, 1, 1]);
    expect(wire?.mostlyTwoSided).toBeUndefined();
    expect(JSON.parse(JSON.stringify(wire))).toEqual({
      bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
      cards: cookedArtifact.cards,
    });

    // Verify reinterleaveStandardMeshStreams preserves cardLayout on cleanDesc.
    const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
    const posBytes = new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength);
    const desc: KernelMeshDesc = {
      vertexLayoutId: 1,
      vertexCount: 3,
      indexCount: 3,
      isUint32Index: false,
      vertexStreams: [
        {
          offset: 0,
          size: posBytes.byteLength,
          arrayStride: 12,
          attributes: [{ format: 'float32x3', offset: 0, shaderLocation: 0 }],
        },
      ],
      cardLayout: wire,
      label: 'cooked-box',
    };
    const { cleanDesc } = reinterleaveStandardMeshStreams(desc, posBytes);
    expect(cleanDesc.cardLayout).toEqual(wire);
    expect(cleanDesc.vertexStreams).toBeUndefined();
  });

  it('supports mostlyTwoSided foliage layouts and rejects invalid bounds', () => {
    const foliage = toKernelMeshCardLayoutDesc(
      {
        bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
        cards: [],
      },
      true,
    );
    expect(foliage).toEqual({
      bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
      cards: [],
      mostlyTwoSided: true,
    });

    expect(
      toKernelMeshCardLayoutDesc({
        bounds: { min: [2, 0, 0], max: [1, 1, 1] },
        cards: [],
        mostlyTwoSided: true,
      }),
    ).toBeUndefined();

    expect(
      toKernelMeshCardLayoutDesc({
        bounds: { min: [NaN, 0, 0], max: [1, 1, 1] },
        cards: [],
      }),
    ).toBeUndefined();
  });
});

describe('P0-19 DynamicGi runtime stats & GPU rc_stats decoders', () => {
  it('decodes 64-byte rc_stats buffer even at non-zero byteOffset and rejects short payloads', () => {
    const backing = new ArrayBuffer(68);
    const view = new DataView(backing, 4, 64);
    const words = [12, 4096, 1024, 3072, 64, 16, 256, 3, 400, 2, 1100, 76, 4, 512, 16, 0];
    for (let i = 0; i < words.length; i++) {
      view.setUint32(i * 4, words[i] ?? 0, true);
    }
    const sliced = new Uint8Array(backing, 4, 64);
    expect(decodeRadianceCacheStats(sliced)).toEqual({
      frameIndex: 12,
      maxProbes: 4096,
      activeProbes: 1024,
      freeProbes: 3072,
      allocatedThisFrame: 64,
      freedThisFrame: 16,
      tracedThisFrame: 256,
      overflowCount: 3,
      bucket0Count: 400,
      bucket0Downsample: 2,
      allocPtr: 1100,
      freeTop: 76,
      maxUpdateBucket: 4,
      maxTraceCostFromMaxBucket: 512,
      octRes: 16,
    });
    expect(decodeRadianceCacheStats(new Uint8Array(32))).toBeUndefined();
  });

  it('projects NativeThreadStats into KernelDynamicGiRuntimeStats and flags oversubscription > 95% or downgrades/evictions', () => {
    const baseThreadStats: NativeThreadStats = {
      submittedFrames: 10,
      completedFrames: 10,
      lastCompletedFrameId: 10,
      inFlightFrames: 0,
      totalPlanUs: 100,
      totalEncodeSubmitUs: 200,
      lastPlanUs: 10,
      lastEncodeSubmitUs: 20,
      dirtyRowsUploaded: 0,
      dirtyRangeWrites: 0,
      materialUploads: 0,
      surfacePresents: 10,
      gpuMemoryBytes: 1024,
      poolMemoryBytes: 0,
      deviceGeneration: 1,
      recoveryCount: 0,
      adapterName: 'TestGPU',
      backendName: 'Metal',
      rayQuery: true,
      rtBlasCount: 5,
      rtCompactedBlasCount: 4,
      rtTlasInstanceCount: 12,
      rtFarFieldInstanceCount: 3,
      rtTriangleCount: 9000,
      surfaceCache: {
        atlasSize: 2048,
        meshCardsCount: 12,
        cardsCount: 72,
        pagesCount: 24,
        capturedThisFrame: 6,
        culledCards: 2,
        downgradedCards: 0,
        evictedPages: 0,
        feedbackRequestsReceived: 9,
        feedbackHiresUpgrades: 3,
        feedbackHiresDowngrades: 1,
        exposureEpochRecaches: 1,
        occupiedTexels: 4_000_000,
        totalTexels: 4_194_304,
        estimatedAtlasVramBytes: 67_108_864,
        atlasOccupancy: 4_000_000 / 4_194_304,
        oversubscribed: false,
      },
      skinnedRt: {
        activePoseCount: 2,
        skinnedVbBytes: 131_072,
        totalVertexDispatches: 20,
        totalTriangleDispatches: 20,
        totalDynamicBlasBuilds: 2,
        totalBlasRefits: 18,
        totalPeriodicRebuilds: 1,
        totalRawTriDispatches: 4,
        totalWpoDispatches: 3,
        totalDynamicBlasSkipped: 1,
        totalDynamicPrimitivesSkipped: 512,
      },
    };

    const runtime = toKernelDynamicGiRuntimeStats(baseThreadStats);
    expect(runtime.rtFarFieldInstanceCount).toBe(3);
    expect(runtime.surfaceCache.atlasOccupancy).toBeGreaterThan(0.95);
    expect(runtime.surfaceCache.oversubscribed).toBe(true);
    expect(runtime.skinnedRt.totalBlasRefits).toBe(18);
    expect(runtime.skinnedRt.totalDynamicPrimitivesSkipped).toBe(512);

    expect(
      isSurfaceCacheAtlasOversubscribed({
        atlasOccupancy: 0.5,
        downgradedCards: 0,
        evictedPages: 0,
      }),
    ).toBe(false);
    expect(
      isSurfaceCacheAtlasOversubscribed({
        atlasOccupancy: 0.5,
        downgradedCards: 1,
        evictedPages: 0,
      }),
    ).toBe(true);
    expect(
      isSurfaceCacheAtlasOversubscribed({
        atlasOccupancy: 0.5,
        downgradedCards: 0,
        evictedPages: 2,
      }),
    ).toBe(true);

    // Legacy addon omitting surfaceCache/skinnedRt falls back cleanly to zeroed defaults.
    const {
      surfaceCache: _sc,
      skinnedRt: _sk,
      rtFarFieldInstanceCount: _ff,
      ...legacy
    } = baseThreadStats;
    const legacyRuntime = toKernelDynamicGiRuntimeStats(legacy);
    expect(legacyRuntime.rtFarFieldInstanceCount).toBe(0);
    expect(legacyRuntime.surfaceCache.atlasSize).toBe(0);
    expect(legacyRuntime.surfaceCache.oversubscribed).toBe(false);
    expect(legacyRuntime.skinnedRt.activePoseCount).toBe(0);
  });
});

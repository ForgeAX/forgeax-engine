import { describe, expect, it, vi } from 'vitest';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../../kernel-primitives.js';
import { ok } from '../../kernel-primitives.js';
import { OBJ_FLAG_VISIBLE } from '../../scene-delta.js';
import {
  buildClusterLodBatchKey,
  buildClusterLodGroupKey,
  canReuseBatchCoreBuffers,
  indexCapacity,
  selectCapacityTierForCandidate,
} from '../cluster-lod-batch-layout.js';
import { ClusterLodController } from '../cluster-lod-controller.js';
import { CLUSTER_LOD_HZB_MAX_ROWS, canOcclude } from '../cluster-lod-hzb.js';
import {
  CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
  CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES,
  CLUSTER_LOD_TIER_SMALL_MAX_INDICES,
  type ClusterLodAssetTables,
} from '../cluster-lod-types.js';

function makeScaledAssetTables(
  clusterCount: number,
  indicesPerCluster: number,
  sectionCount = 1,
): ClusterLodAssetTables {
  const clustersBytes = new Uint8Array(clusterCount * 32);
  const clDv = new DataView(clustersBytes.buffer);
  const totalIndices = clusterCount * indicesPerCluster;
  for (let c = 0; c < clusterCount; c++) {
    const off = c * 32;
    clDv.setUint32(off + 0, 0, true);
    clDv.setUint32(off + 4, 1, true);
    clDv.setUint32(off + 8, c * indicesPerCluster, true);
    clDv.setUint32(off + 12, indicesPerCluster, true);
    clDv.setFloat32(off + 16, 0, true);
    clDv.setFloat32(off + 20, 0, true);
    clDv.setFloat32(off + 24, 0, true);
    clDv.setFloat32(off + 28, 1, true);
  }
  const indices = new Uint32Array(totalIndices);
  const fallbackPerSection = 99;
  const fallbackIndices = new Uint32Array(
    sectionCount <= 1 ? Math.min(totalIndices, 300) : fallbackPerSection * sectionCount,
  );
  if (sectionCount <= 1) {
    return {
      generation: 1,
      groupCount: 0,
      levelCount: 0,
      clusterCount,
      inputCount: 0,
      vertexCount: 3,
      maxOutputIndices: totalIndices,
      groupsBytes: new Uint8Array(0),
      levelsBytes: new Uint8Array(0),
      clustersBytes,
      inputsBytes: new Uint8Array(0),
      indices,
      fallbackIndices,
    };
  }
  const trisPerCluster = indicesPerCluster / 3;
  const trisPerSection = Math.floor(trisPerCluster / sectionCount);
  const clusterMaterialRanges = [];
  for (let c = 0; c < clusterCount; c++) {
    let firstTri = 0;
    const perCluster = [];
    for (let s = 0; s < sectionCount; s++) {
      const triCount = s === sectionCount - 1 ? trisPerCluster - firstTri : trisPerSection;
      perCluster.push({
        materialIndex: s,
        firstTriangle: firstTri,
        triangleCount: triCount,
      });
      firstTri += triCount;
    }
    clusterMaterialRanges.push(perCluster);
  }
  const materialSlots = Array.from({ length: sectionCount }, (_, s) => s);
  const fallbackSubmeshes = materialSlots.map((s) => ({
    firstIndex: s * fallbackPerSection,
    indexCount: fallbackPerSection,
    materialSlot: s,
  }));
  return {
    generation: 1,
    groupCount: 0,
    levelCount: 0,
    clusterCount,
    inputCount: 0,
    vertexCount: 3,
    maxOutputIndices: totalIndices,
    groupsBytes: new Uint8Array(0),
    levelsBytes: new Uint8Array(0),
    clustersBytes,
    inputsBytes: new Uint8Array(0),
    indices,
    fallbackIndices,
    materialSlots,
    clusterMaterialRanges,
    fallbackSubmeshes,
  };
}

function makeMultiLevelTierAsset(): ClusterLodAssetTables {
  // 5-level binary reduction DAG so different distances produce distinct cuts spanning
  // Tier 0 (<=8K tris), Tier 1 (<=32K), Tier 2 (<=128K), and multiple Tier 3 sizes (256K..2M tris).
  // Level 0 groups: 16 fine clusters of 42K tris each -> max 672K tris = 2,016,000 indices (~8 MiB).
  // Level 1..4 progressively coarsen by 2x down to 2K tris at the root.
  const levelSpecs = [
    { clusters: 16, trisPerCluster: 42_000, error: 0.01 }, // L0 finest: 672K tris (Tier 3 @ 2048K)
    { clusters: 8, trisPerCluster: 24_000, error: 0.05 }, // L1: 192K tris (Tier 3 @ 512K)
    { clusters: 4, trisPerCluster: 15_000, error: 0.25 }, // L2: 60K tris (Tier 2)
    { clusters: 2, trisPerCluster: 6_000, error: 1.0 }, // L3: 12K tris (Tier 1)
    { clusters: 1, trisPerCluster: 2_000, error: 4.0 }, // L4 coarsest: 2K tris (Tier 0)
  ] as const;

  const groupCount = 4; // 4 reduction steps between the 5 levels
  const totalClusters = levelSpecs.reduce((s, l) => s + l.clusters, 0);
  const clustersBytes = new Uint8Array(totalClusters * 32);
  const clDv = new DataView(clustersBytes.buffer);
  const groupsBytes = new Uint8Array(groupCount * 32);
  const gDv = new DataView(groupsBytes.buffer);
  const levelsBytes = new Uint8Array(groupCount * 8);
  const lDv = new DataView(levelsBytes.buffer);

  let clusterCursor = 0;
  let indexCursor = 0;
  const levelFirstCluster: number[] = [];
  for (let l = 0; l < levelSpecs.length; l++) {
    const spec = levelSpecs[l] as (typeof levelSpecs)[number];
    levelFirstCluster.push(clusterCursor);
    const producer = l === 0 ? 0 : l;
    const consumer = l === levelSpecs.length - 1 ? groupCount + 1 : l + 1;
    const idxCount = spec.trisPerCluster * 3;
    for (let c = 0; c < spec.clusters; c++) {
      const off = clusterCursor * 32;
      clDv.setUint32(off + 0, producer, true);
      clDv.setUint32(off + 4, consumer, true);
      clDv.setUint32(off + 8, indexCursor, true);
      clDv.setUint32(off + 12, idxCount, true);
      clDv.setFloat32(off + 16, 0, true);
      clDv.setFloat32(off + 20, 0, true);
      clDv.setFloat32(off + 24, 0, true);
      clDv.setFloat32(off + 28, 2, true);
      clusterCursor++;
      indexCursor += idxCount;
    }
  }

  const inputIds: number[] = [];
  for (let g = 0; g < groupCount; g++) {
    const firstInput = inputIds.length;
    const srcStart = levelFirstCluster[g] as number;
    const srcCount = levelSpecs[g]?.clusters ?? 0;
    for (let c = 0; c < srcCount; c++) inputIds.push(srcStart + c);
    const gOff = g * 32;
    gDv.setFloat32(gOff + 0, 0, true);
    gDv.setFloat32(gOff + 4, 0, true);
    gDv.setFloat32(gOff + 8, 0, true);
    gDv.setFloat32(gOff + 12, 2, true);
    gDv.setFloat32(gOff + 16, levelSpecs[g]?.error ?? 0.1, true);
    gDv.setUint32(gOff + 20, firstInput, true);
    gDv.setUint32(gOff + 24, srcCount, true);
    gDv.setUint32(gOff + 28, g, true);
    lDv.setUint32(g * 8 + 0, g, true);
    lDv.setUint32(g * 8 + 4, 1, true);
  }

  const inputsBytes = new Uint8Array(inputIds.length * 4);
  const inDv = new DataView(inputsBytes.buffer);
  for (let i = 0; i < inputIds.length; i++) inDv.setUint32(i * 4, inputIds[i] as number, true);

  return {
    generation: 1,
    groupCount,
    levelCount: groupCount,
    clusterCount: totalClusters,
    inputCount: inputIds.length,
    vertexCount: 3,
    maxOutputIndices: 2_400_000,
    groupsBytes,
    levelsBytes,
    clustersBytes,
    inputsBytes,
    indices: new Uint32Array(indexCursor),
    fallbackIndices: new Uint32Array(300),
  };
}

function createMockEnv(hardMaxBytes = CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES) {
  let nextBufId = 100;
  let nextShaderId = 10;
  const createdBuffers = new Map<number, { size: number; label: string }>();
  const destroyedBuffers: number[] = [];

  const kernel = {
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxStorageBufferBindingSize: hardMaxBytes,
      maxBufferSize: hardMaxBytes,
    }),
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
  } as unknown as KernelAssetApi;

  return { kernel, assets, createdBuffers, destroyedBuffers };
}

function makeWorldAtZ(z: number): Float32Array {
  return Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1);
}

describe('Cluster LOD batch layout & tier coalescing', () => {
  it('rounds Tier 3 strides to power-of-2 multiples of 128K tris up to 48 MiB and falls back linearly to 64 MiB', () => {
    const L = CLUSTER_LOD_TIER_LARGE_MAX_INDICES; // 393,216 indices = 128K tris = 1.5 MiB
    const hugeCap = 24_000_000; // 96 MiB > 64 MiB hard cap

    // Tiers 0, 1, 2 remain unchanged.
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: 1_000 },
        hugeCap,
        2,
        false,
      ),
    ).toEqual({
      tierIndex: 0,
      tierStrideU32: CLUSTER_LOD_TIER_SMALL_MAX_INDICES,
    });
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: 30_000 },
        hugeCap,
        2,
        false,
      ),
    ).toEqual({
      tierIndex: 1,
      tierStrideU32: CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES,
    });
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: 150_000 },
        hugeCap,
        2,
        false,
      ),
    ).toEqual({
      tierIndex: 2,
      tierStrideU32: L,
    });

    // Tier 3 power-of-2 buckets: 2L (3 MiB), 4L (6 MiB), 8L (12 MiB), 16L (24 MiB), 32L (48 MiB).
    // 1.5x..2x L -> 2L; 2.1x..4x L -> 4L; 4.1x..8x L -> 8L; 17x..32x L -> 32L.
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 0.6 },
        hugeCap,
        2,
        false,
      ).tierStrideU32,
    ).toBe(2 * L);
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 1.1 },
        hugeCap,
        2,
        false,
      ).tierStrideU32,
    ).toBe(4 * L);
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 1.9 },
        hugeCap,
        2,
        false,
      ).tierStrideU32,
    ).toBe(4 * L);
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 2.5 },
        hugeCap,
        2,
        false,
      ).tierStrideU32,
    ).toBe(8 * L);
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 9.0 },
        hugeCap,
        2,
        false,
      ).tierStrideU32,
    ).toBe(32 * L);

    // Above 48 MiB (32L) but within 64 MiB: linear fallback so 35L (~55 MiB) never rounds to 64L (96 MiB)!
    const over48MiB = selectCapacityTierForCandidate(
      { overflow: false, selectedIndices: L * 17.5 },
      hugeCap,
      2,
      false,
    );
    expect(over48MiB.tierIndex).toBe(3);
    expect(over48MiB.tierStrideU32).toBe(35 * L);
    expect(over48MiB.tierStrideU32 * 4).toBeLessThanOrEqual(CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES);

    // Explicit capacity override still uses fullStride.
    expect(
      selectCapacityTierForCandidate(
        { overflow: false, selectedIndices: L * 1.1 },
        5_000_000,
        2,
        true,
      ),
    ).toEqual({
      tierIndex: 3,
      tierStrideU32: Math.ceil(5_000_000 / 192) * 192,
    });
  });

  it('coalesces budget-pooled instances across all tiers into one stable group and isolates over-limit rows', () => {
    const hardMax = CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES;
    const poolKey = ':p65536';
    const k0 = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 0, tierStrideU32: 24_576 },
      poolKey,
      65_536,
      hardMax,
    );
    const k1 = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 1, tierStrideU32: 98_304 },
      poolKey,
      65_536,
      hardMax,
    );
    const k2 = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 2, tierStrideU32: 393_216 },
      poolKey,
      65_536,
      hardMax,
    );
    const k3a = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 3, tierStrideU32: 786_432 },
      poolKey,
      65_536,
      hardMax,
    );
    const k3b = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 3, tierStrideU32: 3_145_728 },
      poolKey,
      65_536,
      hardMax,
    );
    const kOver = buildClusterLodGroupKey(
      7 as MeshId,
      1,
      { tierIndex: 3, tierStrideU32: 20_000_000 },
      poolKey,
      65_536,
      hardMax,
    );

    expect(k0).toBe('7:1:pool-budget:p65536');
    expect(k1).toBe(k0);
    expect(k2).toBe(k0);
    expect(k3a).toBe(k0);
    expect(k3b).toBe(k0);
    // An individually over-limit row stays out of the coalesced group so it cannot poison valid rows.
    expect(kOver).toBe('7:1:3:20000000:p65536');

    // Batch key for budget pool is tier- and stride-independent.
    const b0 = buildClusterLodBatchKey(
      'main',
      7 as MeshId,
      1,
      { pool: { kind: 'budget', rowIndices: 16_384 }, tierIndex: 1, outputStrideU32: 98_304 },
      0,
    );
    const b1 = buildClusterLodBatchKey(
      'main',
      7 as MeshId,
      1,
      { pool: { kind: 'budget', rowIndices: 16_384 }, tierIndex: 3, outputStrideU32: 3_145_728 },
      0,
    );
    expect(b0).toBe('main:m7:g1:pb16384:c0');
    expect(b1).toBe(b0);

    // Budget pool buffer reuse checks pooledIndexCapacity instead of fixed outputStrideU32.
    const budgetPool = { kind: 'budget' as const, rowIndices: 16_384 };
    const cached = {
      meshId: 7 as MeshId,
      assetGeneration: 1,
      batchCapacity: 100,
      decisionStrideU32: 64,
      outputStrideU32: 393_216,
      pooledIndexCapacity: indexCapacity(budgetPool, 100, 393_216), // 1,638,400 indices
      decisionsBuffer: 1 as BufferId,
      outputIndexBuffer: 2 as BufferId,
      drawPairsBuffer: 3 as BufferId,
    };
    const widerLayout = {
      pool: budgetPool,
      emitWorkgroupsX: 1,
      tierIndex: 3 as const,
      cap: 1_572_864,
      decisionStrideU32: 64,
      outputStrideU32: 1_572_864,
      debugTriStride: 0,
      maxBatchSize: 100,
      hardMaxBatchSize: 1024,
    };
    expect(
      canReuseBatchCoreBuffers(
        cached,
        { meshId: 7 as MeshId, generation: 1 },
        100,
        widerLayout,
        false,
      ),
    ).toBe(true);
    // Exceeding pooledIndexCapacity triggers clean reallocation.
    expect(
      canReuseBatchCoreBuffers(
        cached,
        { meshId: 7 as MeshId, generation: 1 },
        100,
        { ...widerLayout, outputStrideU32: 3_145_728 },
        false,
      ),
    ).toBe(false);
  });

  it('collapses 240 multi-distance instances across Tiers 0-3 into 1 budget-pooled batch with exact per-instance caps, diagnostics, zero churn, and HZB eligibility', () => {
    const { kernel, assets, createdBuffers, destroyedBuffers } = createMockEnv();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshId = 1 as MeshId;
    const matId = 2 as MaterialId;
    expect(ctrl.registerAsset(meshId, makeMultiLevelTierAsset()).ok).toBe(true);

    // 240 instances distributed across 5 distance bands spanning Tiers 0, 1, 2, and 2 Tier 3 buckets.
    const distances = [-1200, -300, -80, -18, -5];
    const count = 240;
    const worlds = Array.from({ length: count }, (_, i) =>
      makeWorldAtZ(distances[i % distances.length] as number),
    );
    const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);

    const run = (opts: {
      pooledIndexBytesPerRow?: number | undefined;
      maxBatchByteBudgetOverride?: number | undefined;
      worldsOverride?: readonly Float32Array[];
    }) => {
      const ws = opts.worldsOverride ?? worlds;
      ctrl.beginFrame(true);
      const plan = ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta: false,
          gpuTraversalMode: 'hierarchy-frustum',
          compactVisibleReferences: true,
          twoPassOcclusion: true,
          pooledIndexBytesPerRow: opts.pooledIndexBytesPerRow,
          maxBatchByteBudgetOverride: opts.maxBatchByteBudgetOverride,
          view: {
            viewKey: 'main',
            isShadow: false,
            viewProjMatrix: identity,
            camWorldOrigin: [0, 0, 0],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1920,
            viewportHeight: 1080,
            near: 0.1,
            isOrthographic: false,
          },
          layerMask: 1,
          rowToObjectId: Array.from({ length: ws.length }, (_, i) => i + 1),
          resolveObject: (objectId) => ({
            objectId,
            meshId,
            materialId: matId,
            queue: CLUSTER_LOD_OPAQUE_QUEUE,
            objFlags: OBJ_FLAG_VISIBLE,
            layerMask: 1,
            skinned: false,
            submeshStart: 0,
            world: ws[objectId - 1] as Float32Array,
            offset: 0,
            localBoundsMin: [-2, -2, -2],
            localBoundsMax: [2, 2, 2],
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

    // Unpooled baseline: spans all 4 tiers + 2 Tier 3 buckets -> 5 batches.
    const unpooled = run({});
    expect(unpooled.draws).toHaveLength(count);
    expect(unpooled.diagnostics.tierInstanceCounts).toEqual([48, 48, 48, 96]);
    expect(unpooled.dispatches.length).toBeGreaterThanOrEqual(5);
    const unpooledCapsById = new Map(unpooled.draws.map((d) => [d.objectId, d.outputCapacity]));
    const unpooledTiersById = new Map(unpooled.draws.map((d) => [d.objectId, d.capacityTier]));

    // Pooled budget (64 KiB/row < Tier 0 96 KiB/row): ALL 240 instances across Tiers 0-3 coalesce into 1 batch!
    const pooled = run({ pooledIndexBytesPerRow: 65_536 });
    expect(pooled.draws).toHaveLength(count);
    expect(pooled.dispatches).toHaveLength(1);
    const batch = pooled.dispatches[0];
    if (!batch) throw new Error('Expected coalesced dispatch');
    expect(batch.batchSize).toBe(count);
    expect(batch.batchSize).toBeLessThanOrEqual(CLUSTER_LOD_HZB_MAX_ROWS);
    expect(canOcclude(pooled)).toBe(true);
    expect(batch.indexPool?.capacity).toBe(count * (65_536 / 4));
    expect(pooled.diagnostics.viewBatchBufferBytes).toBeLessThan(
      unpooled.diagnostics.viewBatchBufferBytes,
    );

    // Per-instance slotLogicalCap, capacityTier, and tierInstanceCounts match unpooled baseline identically.
    expect(pooled.diagnostics.tierInstanceCounts).toEqual(unpooled.diagnostics.tierInstanceCounts);
    let maxSlotCap = 0;
    for (const d of pooled.draws) {
      expect(d.outputCapacity).toBe(unpooledCapsById.get(d.objectId));
      expect(d.capacityTier).toBe(unpooledTiersById.get(d.objectId));
      if (d.outputCapacity > maxSlotCap) maxSlotCap = d.outputCapacity;
    }
    expect(batch.outputStrideU32).toBeGreaterThanOrEqual(maxSlotCap);

    // Moving all instances across tier boundaries (all to Tier 1, then mixed Tiers 0-3) incurs ZERO buffer reallocs.
    const createSpy = vi.spyOn(assets, 'createBuffer');
    const allMid = Array.from({ length: count }, () => makeWorldAtZ(-300));
    const frame2 = run({ pooledIndexBytesPerRow: 65_536, worldsOverride: allMid });
    const frame3 = run({ pooledIndexBytesPerRow: 65_536, worldsOverride: worlds });
    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(frame2.dispatches[0]?.outputIndexBuffer).toBe(batch.outputIndexBuffer);
    expect(frame3.dispatches[0]?.outputIndexBuffer).toBe(batch.outputIndexBuffer);
    expect(frame2.dispatches[0]?.batchKey).toBe(batch.batchKey);
    expect(frame3.dispatches[0]?.batchKey).toBe(batch.batchKey);
    expect(destroyedBuffers).not.toContain(batch.outputIndexBuffer);

    // Chunk splitting under tight budget tightens trailing chunk stride without inheriting chunk 0's Tier-3 floor.
    const orderedWorlds = [
      ...Array.from({ length: 16 }, () => makeWorldAtZ(-5)), // Chunk 0: Tier 3
      ...Array.from({ length: 2 }, () => makeWorldAtZ(-1200)), // Chunk 1: Tier 0 only
    ];
    const split = run({
      pooledIndexBytesPerRow: 65_536,
      maxBatchByteBudgetOverride: 16 * 65_536,
      worldsOverride: orderedWorlds,
    });
    expect(split.dispatches).toHaveLength(2);
    const c0 = split.dispatches[0];
    const c1 = split.dispatches[1];
    if (!c0 || !c1) throw new Error('Expected 2 split chunks');
    expect(c0.batchSize).toBe(16);
    expect(c1.batchSize).toBe(2);
    expect(c1.outputStrideU32).toBe(CLUSTER_LOD_TIER_SMALL_MAX_INDICES);
    expect(c1.outputStrideU32).toBeLessThan(c0.outputStrideU32);
    expect(createdBuffers.get(c1.outputIndexBuffer)?.size).toBe(
      Math.max(c1.outputStrideU32, 2 * 16_384) * 4,
    );
    ctrl.dispose();
  });

  it('preserves multi-material tuple alignment and VSM orthographicCutOnly isolation alongside coalesced main batches', () => {
    const { kernel, assets, createdBuffers } = createMockEnv();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const singleMesh = 1 as MeshId;
    const multiMesh = 2 as MeshId;
    const mat0 = 10 as MaterialId;
    const mat1 = 11 as MaterialId;
    const mat2 = 12 as MaterialId;
    expect(ctrl.registerAsset(singleMesh, makeMultiLevelTierAsset()).ok).toBe(true);
    expect(ctrl.registerAsset(multiMesh, makeScaledAssetTables(8, 900, 3)).ok).toBe(true);

    const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    const nearWorld = makeWorldAtZ(-3);
    const farWorld = makeWorldAtZ(-1200);
    const meshesById = new Map([
      [singleMesh, { meshId: singleMesh, vertexCount: 3, submeshes: [{}], skinned: false }],
      [multiMesh, { meshId: multiMesh, vertexCount: 3, submeshes: [{}, {}, {}], skinned: false }],
    ]);
    const materialsById = new Map(
      [mat0, mat1, mat2].map((id) => [
        id,
        { materialId: id, transparent: false, masked: false, canDiscard: false, input: {} },
      ]),
    );
    const materialMetaById = new Map(
      [mat0, mat1, mat2].map((id) => [
        id,
        { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 },
      ]),
    );

    ctrl.beginFrame(true);
    // 1. Main view: 2 single-section instances across Tier 0 & Tier 3 + 4 multi-material instances (12 rows).
    const mainRows = [
      { id: 1, mesh: singleMesh, sub: 0, mat: mat0, world: nearWorld },
      { id: 2, mesh: singleMesh, sub: 0, mat: mat0, world: farWorld },
      ...Array.from({ length: 4 }, (_, k) =>
        [0, 1, 2].map((s) => ({
          id: 100 + k * 3 + s,
          mesh: multiMesh,
          sub: s,
          mat: [mat0, mat1, mat2][s] as MaterialId,
          world: nearWorld,
        })),
      ).flat(),
    ];
    const mainById = new Map(mainRows.map((r) => [r.id, r]));
    const mainPlan = ctrl.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        gpuTraversalMode: 'hierarchy-frustum',
        compactVisibleReferences: true,
        twoPassOcclusion: true,
        pooledIndexBytesPerRow: 65_536,
        maxBatchByteBudgetOverride: 256 * 1024, // Forces multi-material chunking aligned to sectionCount=3
        view: {
          viewKey: 'main',
          isShadow: false,
          viewProjMatrix: identity,
          camWorldOrigin: [0, 0, 0],
          camWorldForward: [0, 0, -1],
          projYScale: 1,
          viewportWidth: 1920,
          viewportHeight: 1080,
          near: 0.1,
          isOrthographic: false,
        },
        layerMask: 1,
        rowToObjectId: mainRows.map((r) => r.id),
        resolveObject: (id) => {
          const r = mainById.get(id);
          if (!r) return undefined;
          return {
            objectId: r.id,
            meshId: r.mesh,
            materialId: r.mat,
            queue: CLUSTER_LOD_OPAQUE_QUEUE,
            objFlags: OBJ_FLAG_VISIBLE,
            layerMask: 1,
            skinned: false,
            submeshStart: r.sub,
            world: r.world,
            offset: 0,
            localBoundsMin: [-2, -2, -2],
            localBoundsMax: [2, 2, 2],
          };
        },
        meshesById: meshesById as never,
        materialsById: materialsById as never,
        materialMetaById: materialMetaById as never,
      },
      true,
    );

    // 2. VSM orthographicCutOnly shadow view on the same singleMesh with pooledIndexBytesPerRow passed.
    const vsmPlan = ctrl.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        gpuTraversalMode: 'flat',
        compactVisibleReferences: true,
        twoPassOcclusion: true,
        pooledIndexBytesPerRow: 65_536,
        view: {
          viewKey: 'vsm-near-0',
          isShadow: true,
          orthographicCutOnly: true,
          viewProjMatrix: identity,
          camWorldOrigin: [0, 0, 0],
          camWorldForward: [0, 0, -1],
          projYScale: 0.001,
          viewportWidth: 1024,
          viewportHeight: 1024,
          near: 0.1,
          isOrthographic: true,
        },
        layerMask: 1,
        rowToObjectId: [1, 2],
        resolveObject: (id) => ({
          objectId: id,
          meshId: singleMesh,
          materialId: mat0,
          queue: CLUSTER_LOD_OPAQUE_QUEUE,
          objFlags: OBJ_FLAG_VISIBLE,
          layerMask: 1,
          skinned: false,
          submeshStart: 0,
          world: id === 1 ? nearWorld : farWorld,
          offset: 0,
          localBoundsMin: [-2, -2, -2],
          localBoundsMax: [2, 2, 2],
        }),
        meshesById: meshesById as never,
        materialsById: materialsById as never,
        materialMetaById: materialMetaById as never,
      },
      true,
    );
    ctrl.endFrame();

    const singleMainBatches = mainPlan.dispatches.filter((b) => b.asset.meshId === singleMesh);
    const multiMainBatches = mainPlan.dispatches.filter((b) => b.asset.meshId === multiMesh);
    expect(singleMainBatches).toHaveLength(1);
    expect(singleMainBatches[0]?.batchSize).toBe(2);
    expect(singleMainBatches[0]?.indexPool).toBeDefined();

    // Every multi-material chunk stays a clean multiple of sectionCount = 3 and never enters budget pool.
    expect(multiMainBatches.length).toBeGreaterThanOrEqual(1);
    for (const mb of multiMainBatches) {
      expect(mb.batchSize % 3).toBe(0);
      expect(mb.indexPool).toBeUndefined();
    }

    // VSM orthographicCutOnly view stays isolated: no output IB / decisions / drawPairs / indexPool, pow2>=64 select buffer.
    expect(vsmPlan.dispatches.length).toBeGreaterThanOrEqual(1);
    for (const vb of vsmPlan.dispatches) {
      expect(vb.indexPool).toBeUndefined();
      expect(vb.decisionsBuffer).toBe(0);
      expect(vb.outputIndexBuffer).toBe(0);
      expect(vb.drawPairsBuffer).toBe(0);
      expect(vb.orthographicErrorsBuffer).toBeGreaterThan(0);
      expect(createdBuffers.get(vb.selectParamsBuffer)?.size).toBe(64 * 128);
      expect(vb.batchKey).not.toBe(singleMainBatches[0]?.batchKey);
    }
    ctrl.dispose();
  });
});

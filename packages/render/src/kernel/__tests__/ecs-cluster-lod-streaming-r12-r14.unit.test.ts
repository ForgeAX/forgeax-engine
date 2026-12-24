import {
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
  withVertexColors,
} from '@forgeax/engine-geometry';
import { buildClusterLod, createTwoToneGabledHouseMesh } from '@forgeax/engine-import';
import {
  buildClusterLodStreamingPackage,
  type ClusterLodAsset,
  decodeClusterLodRootPack,
} from '@forgeax/engine-pack';
import type { KernelAssetApi, KernelSceneSource } from '@forgeax/engine-render-kernel';
import { err, type MeshAsset, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';

function buildTemplateFromRootPack(
  rootPackBytes: Uint8Array,
  materialSlots: readonly { readonly slotName: string }[],
): MeshAsset {
  const root = decodeClusterLodRootPack(rootPackBytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const subs = (
    root.rootFallbackSubmeshes ?? [
      { firstIndex: 0, indexCount: root.rootIndexCount, materialSlot: 0 },
    ]
  ).map((s) => ({
    indexOffset: s.firstIndex,
    indexCount: s.indexCount,
    materialSlot: s.materialSlot,
    topology: 'triangle-list' as const,
    vertexCount: root.rootVertexCount,
  }));
  return {
    kind: 'mesh',
    materialSlots: [...materialSlots],
    attributes: meshAttributeLayout(layout),
    attributeStorage: 'interleaved',
    vertices: new Float32Array(root.rootVertexBytes.slice().buffer),
    indices: (root.rootFallbackIndices ?? root.rootIndices).slice(),
    clusterLodRootPack: rootPackBytes,
    aabb: Float32Array.of(...root.boundsMin, ...root.boundsMax),
    submeshes: subs,
  };
}

function createMockStreamingEnv(options?: { readonly onWorkDone?: () => Promise<void> }) {
  const liveMeshes = new Map<
    string,
    {
      readonly submeshes?: readonly {
        readonly firstIndex?: number;
        readonly indexCount?: number;
      }[];
    }
  >();
  const liveClusterTables = new Map<string, unknown>();
  let failNextEnsurePrefix: string | null = null;
  let failNextRegisterPrefix: string | null = null;
  let excludeFailKey: string | null = null;

  const source = {
    ensureMesh: (input: {
      readonly key: string;
      readonly submeshes?: readonly {
        readonly firstIndex?: number;
        readonly indexCount?: number;
      }[];
    }) => {
      if (
        failNextEnsurePrefix !== null &&
        input.key.startsWith(failNextEnsurePrefix) &&
        input.key !== excludeFailKey
      ) {
        const prefix = failNextEnsurePrefix;
        failNextEnsurePrefix = null;
        return err({
          code: 'kernel-backend-runtime-error' as const,
          scope: 'mock.ensureMesh',
          expected: 'GPU mesh allocation',
          actual: `injected ensureMesh failure for ${prefix}`,
          message: `injected ensureMesh failure for ${prefix}`,
        });
      }
      liveMeshes.set(input.key, { submeshes: input.submeshes });
      return ok(liveMeshes.size);
    },
    removeMesh: (key: string) => {
      liveMeshes.delete(key);
    },
    registerMeshClusterLod: (key: string, tables: unknown) => {
      if (
        failNextRegisterPrefix !== null &&
        key.startsWith(failNextRegisterPrefix) &&
        key !== excludeFailKey
      ) {
        failNextRegisterPrefix = null;
        return {
          ok: false as const,
          reason: 'injected-register-failure',
          detail: 'single-shot cluster table rejection',
        };
      }
      liveClusterTables.set(key, tables);
      return { ok: true as const };
    },
    unregisterMeshClusterLod: (key: string) => {
      liveClusterTables.delete(key);
    },
  } as unknown as KernelSceneSource;

  let waitCallCount = 0;
  const controller = new EcsClusterLodStreamingController(source);
  controller.bindGpuDevice({
    assets: {} as KernelAssetApi,
    onSubmittedWorkDone: () => {
      waitCallCount += 1;
      return options?.onWorkDone !== undefined ? options.onWorkDone() : Promise.resolve();
    },
  });

  return {
    controller,
    liveMeshes,
    liveClusterTables,
    getWaitCallCount: () => waitCallCount,
    injectOneShotEnsureFail: (prefix: string, excludeKey?: string) => {
      failNextEnsurePrefix = prefix;
      excludeFailKey = excludeKey ?? null;
    },
    injectOneShotRegisterFail: (prefix: string, excludeKey?: string) => {
      failNextRegisterPrefix = prefix;
      excludeFailKey = excludeKey ?? null;
    },
  };
}

describe('VG07 R12–R14 unit regressions (dynamic multi-material ranges, tight-budget rollback, true snapshot GPU upload fence)', () => {
  it('R12: derives root, refined, and coarsened submesh sections dynamically from snapshot range tables (including 1 -> 3 -> 1 section count transitions without hardcoding 2 sections)', async () => {
    const house = createTwoToneGabledHouseMesh({
      gridSegments: 12,
      halfWidth: 1.5,
      halfLength: 1.4,
      eaveHeight: 1.8,
      ridgeHeight: 3.1,
    });
    const built = buildClusterLod(house, {
      sourceKey: 'r12-unit/dynamic-ranges',
      maxClusterTriangles: 48,
      minClusterTriangles: 24,
      minGroupClusters: 2,
      maxGroupClusters: 4,
    }).unwrap();

    // Mutate clusterMaterialRanges so coarse root clusters (producer > 0) use ONLY slot 0 (1 section),
    // while finest leaf clusters (producer === 0) split across 3 slots [0, 1, 2] (1 -> 3 -> 1 dynamic sections!).
    const baseAsset = built.asset;
    const dynamicRanges = baseAsset.clusters.map((cl) => {
      const tris = Math.floor(cl.indexCount / 3);
      if (cl.producer > 0 || tris < 3) {
        return [{ materialIndex: 0, firstTriangle: 0, triangleCount: tris }];
      }
      const t0 = Math.max(1, Math.floor(tris / 3));
      const t1 = Math.max(1, Math.floor((tris - t0) / 2));
      const t2 = tris - t0 - t1;
      return [
        { materialIndex: 0, firstTriangle: 0, triangleCount: t0 },
        { materialIndex: 1, firstTriangle: t0, triangleCount: t1 },
        { materialIndex: 2, firstTriangle: t0 + t1, triangleCount: t2 },
      ];
    });
    const threeSlotAsset: ClusterLodAsset = {
      ...baseAsset,
      header: { ...baseAsset.header, materialSectionCount: 3 },
      materialSlots: [0, 1, 2],
      clusterMaterialRanges: dynamicRanges,
    };
    const pkg = buildClusterLodStreamingPackage(threeSlotAsset, {
      generation: 1,
      targetDetailPages: 2,
    });
    const env = createMockStreamingEnv();
    const template = buildTemplateFromRootPack(pkg.rootPackBytes, [
      { slotName: 'wall' },
      { slotName: 'roof' },
      { slotName: 'trim' },
    ]);

    const admitted = env.controller.admitMeshRootPack(42, pkg.rootPackBytes, template, true);
    expect(admitted).toBeDefined();
    // Root-only clusters use only slot 0 -> 1 active section!
    expect(admitted?.syntheticRootAsset.submeshes).toHaveLength(1);
    expect(admitted?.syntheticRootAsset.submeshes[0]?.materialSlot).toBe(0);
    expect(env.controller.getActiveSubmeshMeta(42)).toHaveLength(1);

    env.controller.registerPageFetcher(42, async (ctx) => {
      const blob = pkg.detailPageBlobs[ctx.pageId];
      if (!blob) throw new Error('missing page');
      return blob.slice();
    });
    for (let pid = 0; pid < pkg.detailPageBlobs.length; pid++) {
      expect(await env.controller.requestPage(42, pid).confirmed).toBe(true);
    }
    env.controller.prepareBeforeWorldSync();

    // Refined snapshot unlocks leaf clusters spanning slots [0, 1, 2] -> grows dynamically to 3 sections!
    const refinedMeta = env.controller.getActiveSubmeshMeta(42);
    expect(refinedMeta).toHaveLength(3);
    expect(env.controller.getActiveSubmeshMeta(42)).toBe(refinedMeta);
    expect(refinedMeta?.map((s) => s.materialSlot)).toEqual([0, 1, 2]);
    const refinedKey = env.controller.resolveActiveMeshKey(42) ?? '';
    expect(env.liveMeshes.get(refinedKey)?.submeshes).toHaveLength(3);

    // Evicting detail pages coarsens back to root -> shrinks dynamically back to 1 section!
    for (let pid = 0; pid < pkg.detailPageBlobs.length; pid++) {
      expect(env.controller.evictPage(42, pid)).toBe(true);
    }
    env.controller.prepareBeforeWorldSync();
    const coarsenedMeta = env.controller.getActiveSubmeshMeta(42);
    expect(coarsenedMeta).toHaveLength(1);
    expect(coarsenedMeta?.[0]?.materialSlot).toBe(0);
  });

  it('R13: under tight budget (live + 1 byte), both ensureMesh failure and registerMeshClusterLod failure restore the prior active mesh without exceeding budget or losing active state', async () => {
    const house = createTwoToneGabledHouseMesh({
      gridSegments: 10,
      halfWidth: 1.5,
      halfLength: 1.4,
      eaveHeight: 1.8,
      ridgeHeight: 3.1,
    });
    const built = buildClusterLod(house, {
      sourceKey: 'r13-unit/tight-rollback',
      maxClusterTriangles: 48,
      minClusterTriangles: 24,
      minGroupClusters: 2,
      maxGroupClusters: 4,
    }).unwrap();
    const pkg = buildClusterLodStreamingPackage(built.asset, {
      generation: 1,
      targetDetailPages: 2,
    });
    const template = buildTemplateFromRootPack(pkg.rootPackBytes, [
      { slotName: 'wall' },
      { slotName: 'roof' },
    ]);
    const env = createMockStreamingEnv();

    expect(env.controller.admitMeshRootPack(1, pkg.rootPackBytes, template, true)).toBeDefined();
    expect(env.controller.admitMeshRootPack(2, pkg.rootPackBytes, template, true)).toBeDefined();
    env.controller.registerPageFetcher(2, async (ctx) => {
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing');
      return b.slice();
    });
    for (let pid = 0; pid < pkg.detailPageBlobs.length; pid++) {
      expect(await env.controller.requestPage(2, pid).confirmed).toBe(true);
    }
    env.controller.prepareBeforeWorldSync();
    env.controller.notifyFrameSubmitted(() => Promise.resolve());
    await Promise.resolve();

    const fineKey2 = env.controller.resolveActiveMeshKey(2) ?? '';
    const statsBeforeTight = env.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    const liveBefore = statsBeforeTight.currentSimultaneousLiveGpuBytes;
    const peakBeforeTight = statsBeforeTight.peakSimultaneousConsumerGpuBytes;
    const tightBudget = liveBefore + 1;
    env.controller.setGpuBudgetBytes(tightBudget);

    // 1. Under tightBudget = live + 1 (no headroom for safe atomic create-before-destroy),
    //    eviction defers safely without destroying `fineKey2`!
    expect(env.controller.evictPage(2, 0)).toBe(false);
    expect(env.controller.resolveActiveMeshKey(2)).toBe(fineKey2);
    expect(env.liveMeshes.has(fineKey2)).toBe(true);
    expect(env.liveClusterTables.has(fineKey2)).toBe(true);
    expect(
      env.controller.getHandoverAndBudgetDiagnostics().publisherStats
        .currentSimultaneousLiveGpuBytes,
    ).toBeLessThanOrEqual(tightBudget);

    // 2. Under atomic handover budget (live + coarsened candidate footprint), inject CONSECUTIVE
    //    ensureMesh failures (2x) and registerMeshClusterLod failures (2x): `fineKey2` is NEVER
    //    destroyed before a valid replacement is created and registered!
    const handoverBudget = liveBefore + 128 * 1024;
    env.controller.setGpuBudgetBytes(handoverBudget);
    expect(env.controller.evictPage(2, 0)).toBe(true);

    for (let attempt = 0; attempt < 2; attempt++) {
      env.injectOneShotEnsureFail('clstream:2@', '');
      env.controller.prepareBeforeWorldSync();
      const afterEnsureFail = env.controller.getHandoverAndBudgetDiagnostics().publisherStats;
      expect(afterEnsureFail.activeVersionedAssets).toBe(2);
      expect(env.controller.resolveActiveMeshKey(2)).toBe(fineKey2);
      expect(env.liveMeshes.has(fineKey2)).toBe(true);
      expect(env.liveClusterTables.has(fineKey2)).toBe(true);
      expect(afterEnsureFail.currentSimultaneousLiveGpuBytes).toBeLessThanOrEqual(handoverBudget);
      expect(afterEnsureFail.peakSimultaneousConsumerGpuBytes).toBe(peakBeforeTight);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      env.injectOneShotRegisterFail('clstream:2@', '');
      env.controller.prepareBeforeWorldSync();
      const afterRegFail = env.controller.getHandoverAndBudgetDiagnostics().publisherStats;
      expect(afterRegFail.activeVersionedAssets).toBe(2);
      expect(env.controller.resolveActiveMeshKey(2)).toBe(fineKey2);
      expect(env.liveMeshes.has(fineKey2)).toBe(true);
      expect(env.liveClusterTables.has(fineKey2)).toBe(true);
      expect(afterRegFail.currentSimultaneousLiveGpuBytes).toBeLessThanOrEqual(handoverBudget);
      expect(afterRegFail.peakSimultaneousConsumerGpuBytes).toBe(peakBeforeTight);
    }

    // 3. Subsequent retry under the same handoverBudget succeeds cleanly and reclaims fineKey2!
    env.controller.prepareBeforeWorldSync();
    const coarsenedKey = env.controller.resolveActiveMeshKey(2) ?? '';
    expect(coarsenedKey).not.toBe(fineKey2);
    expect(env.liveMeshes.has(coarsenedKey)).toBe(true);
    expect(env.liveMeshes.has(fineKey2)).toBe(false);
    expect(
      env.controller.getHandoverAndBudgetDiagnostics().publisherStats
        .currentSimultaneousLiveGpuBytes,
    ).toBeLessThan(liveBefore);
  });

  it('R14: reports gpuUploadCompleted = false until actual snapshot GPU buffer creation/write and queue fence settle, with zero empty-queue waits and accurate delay/rejection handling', async () => {
    const house = createTwoToneGabledHouseMesh({
      gridSegments: 10,
      halfWidth: 1.5,
      halfLength: 1.4,
      eaveHeight: 1.8,
      ridgeHeight: 3.1,
    });
    const built = buildClusterLod(house, {
      sourceKey: 'r14-unit/true-upload-fence',
      maxClusterTriangles: 48,
      minClusterTriangles: 24,
      minGroupClusters: 2,
      maxGroupClusters: 4,
    }).unwrap();
    const pkg = buildClusterLodStreamingPackage(built.asset, {
      generation: 1,
      targetDetailPages: 2,
    });
    const template = buildTemplateFromRootPack(pkg.rootPackBytes, [
      { slotName: 'wall' },
      { slotName: 'roof' },
    ]);

    let shouldRejectNextFence = false;
    const pendingFenceResolvers: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const env = createMockStreamingEnv({
      onWorkDone: () =>
        new Promise<void>((resolve, reject) => {
          if (shouldRejectNextFence) {
            shouldRejectNextFence = false;
            setTimeout(() => reject(new Error('injected-queue-fence-rejection')), 5);
            return;
          }
          pendingFenceResolvers.push({ resolve, reject });
        }),
    });

    expect(env.controller.admitMeshRootPack(9, pkg.rootPackBytes, template, true)).toBeDefined();
    expect(env.getWaitCallCount()).toBe(0);

    env.controller.registerPageFetcher(9, async (ctx) => {
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing');
      return b.slice();
    });

    // 1. Pause confirmation on page 0 -> decode completes with ZERO empty-queue waits and gpuUploadCompleted = false!
    env.controller.setHoldPublishConfirmation(9, 0, true);
    const req0 = env.controller.requestPage(9, 0);
    expect(await req0.decoded).toBe(true);
    expect(env.getWaitCallCount()).toBe(0);
    const p0Held = env.controller.getAssetDiagnostics(9)?.pages[0];
    expect(p0Held?.decodedAndReserved).toBe(true);
    expect(p0Held?.gpuWriteSubmitted).toBe(false);
    expect(p0Held?.gpuUploadCompleted).toBe(false);

    let uploadedResolvedEarly = false;
    void req0.uploaded.then(() => {
      uploadedResolvedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(uploadedResolvedEarly).toBe(false);

    // 2. Confirm page 0 and page 1 on CPU (still before prepareBeforeWorldSync) -> STILL 0 empty-queue waits!
    expect(env.controller.confirmPagePublish(9, 0)).toBe(true);
    expect(await req0.confirmed).toBe(true);
    const req1 = env.controller.requestPage(9, 1);
    expect(await req1.confirmed).toBe(true);
    expect(env.getWaitCallCount()).toBe(0);
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.gpuUploadCompleted).toBe(false);
    expect(env.controller.getAssetDiagnostics(9)?.pages[1]?.gpuUploadCompleted).toBe(false);

    // 3. Snapshot publication writes actual GPU buffers -> triggers exactly 1 queue fence; while delayed, gpuUploadCompleted stays false!
    env.controller.prepareBeforeWorldSync();
    expect(env.getWaitCallCount()).toBe(1);
    const p0Uploading = env.controller.getAssetDiagnostics(9)?.pages[0];
    expect(p0Uploading?.gpuWriteSubmitted).toBe(true);
    expect(p0Uploading?.gpuUploadCompleted).toBe(false);
    expect(p0Uploading?.firstVisibleFrameId).toBeNull();

    await new Promise((r) => setTimeout(r, 35));
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.gpuUploadCompleted).toBe(false);
    for (const f of pendingFenceResolvers.splice(0)) f.resolve();
    expect(await Promise.all([req0.uploaded, req1.uploaded])).toEqual([true, true]);

    const p0Uploaded = env.controller.getAssetDiagnostics(9)?.pages[0];
    expect(p0Uploaded?.gpuUploadCompleted).toBe(true);
    expect(p0Uploaded?.gpuUploadDurationMs ?? 0).toBeGreaterThanOrEqual(25);
    expect(p0Uploaded?.firstVisibleFrameId).toBeNull();

    // First submitted frame drawing the asset records firstSubmittedFrameId at submit time,
    // and records firstGpuCompletedFrameId / firstVisibleFrameId only AFTER GPU completion (R20)!
    env.controller.notifyFrameSubmitted(() => Promise.resolve(), 101);
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.firstSubmittedFrameId).toBe(1);
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.firstVisibleFrameId).toBeNull();
    await Promise.resolve();
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.firstGpuCompletedFrameId).toBe(1);
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.firstVisibleFrameId).toBe(1);
    expect(env.controller.getAssetDiagnostics(9)?.pages[0]?.firstVisibleHostFrameId).toBe(101);

    // 4. Evict & reload with rejected GPU upload fence -> gpuUploadCompleted stays false and uploaded settles false!
    expect(env.controller.evictPage(9, 0)).toBe(true);
    env.controller.prepareBeforeWorldSync();
    for (const f of pendingFenceResolvers.splice(0)) f.resolve();

    const reqReject = env.controller.requestPage(9, 0);
    expect(await reqReject.confirmed).toBe(true);
    shouldRejectNextFence = true;
    env.controller.prepareBeforeWorldSync();
    expect(await reqReject.uploaded).toBe(false);
    const p0Rejected = env.controller.getAssetDiagnostics(9)?.pages[0];
    expect(p0Rejected?.gpuUploadCompleted).toBe(false);
    expect(p0Rejected?.uploadFailureCount).toBe(1);
  });

  it('admits and streams 64-byte vertex-colored multi-material FXCR root packs without stride corruption', async () => {
    const baseHouse = createTwoToneGabledHouseMesh({
      gridSegments: 10,
      halfWidth: 1.5,
      halfLength: 1.4,
      eaveHeight: 1.8,
      ridgeHeight: 3.1,
    });
    const baseVertCount = baseHouse.vertices.byteLength / 48;
    const rgba = new Float32Array(baseVertCount * 4);
    for (let i = 0; i < baseVertCount; i++) {
      rgba[i * 4] = 0.8;
      rgba[i * 4 + 1] = 0.55;
      rgba[i * 4 + 2] = 0.35;
      rgba[i * 4 + 3] = 1;
    }
    const coloredHouse = withVertexColors(baseHouse, rgba).unwrap();
    const built = buildClusterLod(coloredHouse, {
      sourceKey: 'colored-house',
      allowMultiMaterial: true,
    }).unwrap();
    const pkg = buildClusterLodStreamingPackage(built.asset, { targetDetailPages: 2 });
    expect(pkg.rootPack.vertexStrideBytes).toBe(64);
    expect(pkg.detailPageBlobs.length).toBeGreaterThanOrEqual(1);

    const root = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();
    const layout64 = deriveVertexLayoutProjectionFromMask(15 | (1 << 13)).unwrap();
    const template: MeshAsset = {
      kind: 'mesh',
      materialSlots: [...coloredHouse.materialSlots],
      attributes: meshAttributeLayout(layout64),
      attributeStorage: 'interleaved',
      vertices: new Float32Array(root.rootVertexBytes.slice().buffer),
      indices: (root.rootFallbackIndices ?? root.rootIndices).slice(),
      clusterLodRootPack: pkg.rootPackBytes,
      aabb: Float32Array.of(...root.boundsMin, ...root.boundsMax),
      submeshes: (
        root.rootFallbackSubmeshes ?? [
          { firstIndex: 0, indexCount: root.rootIndexCount, materialSlot: 0 },
        ]
      ).map((s) => ({
        indexOffset: s.firstIndex,
        indexCount: s.indexCount,
        materialSlot: s.materialSlot,
        topology: 'triangle-list' as const,
        vertexCount: root.rootVertexCount,
      })),
    };

    const env = createMockStreamingEnv();
    const admitted = env.controller.admitMeshRootPack(42, pkg.rootPackBytes, template, true);
    expect(admitted).toBeDefined();
    expect(admitted?.syntheticRootAsset.attributes.color).toBeDefined();
    expect(env.controller.getAssetDiagnostics(42)?.publishedGeneration).toBeGreaterThanOrEqual(1);

    env.controller.registerPageFetcher(42, async ({ pageId }) => {
      const blob = pkg.detailPageBlobs[pageId];
      if (!blob) throw new Error(`missing page ${pageId}`);
      return blob.slice();
    });
    const reqs = pkg.detailPageBlobs.map((_, pageId) => env.controller.requestPage(42, pageId));
    expect(await Promise.all(reqs.map((r) => r.confirmed))).toEqual(reqs.map(() => true));
    env.controller.prepareBeforeWorldSync();
    expect(await Promise.all(reqs.map((r) => r.uploaded))).toEqual(reqs.map(() => true));
    expect(env.controller.getAssetDiagnostics(42)?.residentPageIds).toContain(0);
    expect(env.controller.getAssetDiagnostics(42)?.expandedGroupCount).toBeGreaterThan(0);
  }, 30_000);
});

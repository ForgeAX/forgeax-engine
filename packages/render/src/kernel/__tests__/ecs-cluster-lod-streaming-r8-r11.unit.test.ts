import {
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import {
  buildClusterLodStreamingPackage,
  type ClusterLodAsset,
  decodeClusterLodBin,
  decodeClusterLodRootPack,
  encodeClusterLodBin,
  packClusterLodGroupFlags,
} from '@forgeax/engine-pack';
import {
  computeDetailPageReservationBytes,
  type KernelAssetApi,
  type KernelSceneSource,
  type MeshId,
  ok,
} from '@forgeax/engine-render-kernel';
import type { BufferId } from '@forgeax/engine-shader/kernel-frame';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';

function buildTestDeck(seedTag: string, pageCount: 1 | 3 = 3): ClusterLodAsset {
  const verts: number[] = [];
  const pushV = (x: number, y: number, z: number): number => {
    const idx = verts.length / 12;
    verts.push(x, y, z, 0, 1, 0, (x + 12) / 24, (z + 4) / 8, 1, 0, 0, 1);
    return idx;
  };
  const indices: number[] = [];
  const fallbackIndices: number[] = [];
  const clusters: {
    producer: number;
    consumer: number;
    firstIndex: number;
    indexCount: number;
    bounds: [number, number, number, number];
  }[] = [];
  for (let seg = 0; seg < pageCount; seg++) {
    const x0 = -12 + (24 * seg) / pageCount;
    const x1 = -12 + (24 * (seg + 1)) / pageCount;
    const first = indices.length;
    for (let sub = 0; sub < 4; sub++) {
      const sx0 = x0 + ((x1 - x0) * sub) / 4;
      const sx1 = x0 + ((x1 - x0) * (sub + 1)) / 4;
      const v00 = pushV(sx0, 0, -4);
      const v10 = pushV(sx1, 0, -4);
      const v01 = pushV(sx0, 0, 4);
      const v11 = pushV(sx1, 0, 4);
      indices.push(v00, v01, v10, v10, v01, v11);
      fallbackIndices.push(v00, v01, v10, v10, v01, v11);
    }
    clusters.push({
      producer: 0,
      consumer: 1,
      firstIndex: first,
      indexCount: indices.length - first,
      bounds: [(x0 + x1) * 0.5, 0, 0, Math.hypot((x1 - x0) * 0.5, 4) + 0.5],
    });
  }
  const rFirst = indices.length;
  const r00 = pushV(-12, 0, -4);
  const r10 = pushV(12, 0, -4);
  const r01 = pushV(-12, 0, 4);
  const r11 = pushV(12, 0, 4);
  indices.push(r00, r01, r10, r10, r01, r11);
  clusters.push({
    producer: 1,
    consumer: 2,
    firstIndex: rFirst,
    indexCount: 6,
    bounds: [0, 0, 0, 12.7],
  });
  const inputs = new Uint32Array(Array.from({ length: pageCount }, (_, i) => i));
  const vertF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: `${seedTag}-src`,
    builderConfigDigest: `${seedTag}-cfg`,
    boundsMin: [-12, -0.1, -4],
    boundsMax: [12, 0.1, 4],
    boundsSphere: [0, 0, 0, 12.7],
    groups: [
      {
        sphere: [0, 0, 0, 12.7],
        error: 2.0,
        inputFirst: 0,
        inputCount: pageCount,
        flags: packClusterLodGroupFlags(0, 0),
      },
    ],
    levels: [{ firstGroup: 0, groupCount: 1 }],
    clusters,
    inputs,
    vertexBytes: new Uint8Array(vertF32.buffer),
    indices: new Uint32Array(indices),
    fallbackIndices: new Uint32Array(fallbackIndices),
  }).unwrap();
  return decodeClusterLodBin(encoded).unwrap();
}

function buildTemplateAsset(rootPackBytes: Uint8Array): MeshAsset {
  const rootPack = decodeClusterLodRootPack(rootPackBytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const vCopy = rootPack.rootVertexBytes.slice();
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(vCopy.buffer, vCopy.byteOffset, vCopy.byteLength / 4),
    indices: rootPack.rootIndices.slice(),
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...rootPack.boundsMin, ...rootPack.boundsMax),
    materialSlots: [{ slotName: 'stone' }],
    submeshes: [
      {
        indexOffset: 0,
        indexCount: rootPack.rootIndices.length,
        vertexCount: rootPack.rootVertexCount,
        materialSlot: 0,
        topology: 'triangle-list',
      },
    ],
    clusterLodRootPack: rootPackBytes,
  };
}

function createMockEnv(physicalSlotCount = 3) {
  let nextMeshId = 1;
  let nextBufId = 100;
  const liveMeshes = new Set<string>();
  const liveClusterTables = new Set<string>();
  const liveStagingBuffers = new Map<number, number>();
  const failRegisterPrefix = new Set<string>();

  const source = {
    ensureMesh(input: { readonly key: string }) {
      liveMeshes.add(input.key);
      return ok(nextMeshId++ as MeshId);
    },
    removeMesh(key: string) {
      liveMeshes.delete(key);
    },
    registerMeshClusterLod(key: string) {
      for (const p of failRegisterPrefix) {
        if (key.startsWith(p)) {
          return { ok: false, reason: 'injected-register-fail', detail: key };
        }
      }
      liveClusterTables.add(key);
      return { ok: true };
    },
    unregisterMeshClusterLod(key: string) {
      liveClusterTables.delete(key);
    },
  } as unknown as KernelSceneSource;

  const gpuAssets = {
    createBuffer(desc: { readonly size: number }) {
      const id = nextBufId++ as BufferId;
      liveStagingBuffers.set(Number(id), desc.size);
      return ok(id);
    },
    destroyBuffer(id: BufferId) {
      liveStagingBuffers.delete(Number(id));
    },
  } as unknown as KernelAssetApi;

  const controller = new EcsClusterLodStreamingController(source, { physicalSlotCount });
  controller.bindGpuDevice({
    assets: gpuAssets,
    onSubmittedWorkDone: () => Promise.resolve(),
  });
  return { controller, liveMeshes, liveClusterTables, liveStagingBuffers, failRegisterPrefix };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('VG07 S03 review R8-R11 regressions', () => {
  it('R8: enforces pre-allocation budget reservation (single unfit, concurrent 2-page overflow, exact fit) with zero unbound staging buffers and consistent tight-budget coarsening', async () => {
    const pkg = buildClusterLodStreamingPackage(buildTestDeck('r8', 3), {
      generation: 1,
      targetDetailPages: 3,
    });
    const env = createMockEnv(3);
    const { controller } = env;
    let fetchCalls = 0;
    expect(
      controller.admitMeshRootPack(
        10,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    controller.registerPageFetcher(10, async (ctx) => {
      fetchCalls += 1;
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing-blob');
      return b.slice();
    });

    const rootDiag = controller.getAssetDiagnostics(10);
    if (!rootDiag) throw new Error('missing-root-diag');
    const rootBytes = rootDiag.activeConsumerTotalGpuBytes;
    const p0Entry = rootDiag.pageDirectory[0];
    const p1Entry = rootDiag.pageDirectory[1];
    if (!p0Entry || !p1Entry) throw new Error('missing-dir-entry');
    const p0Res = computeDetailPageReservationBytes(p0Entry, 48, true);
    const p1Res = computeDetailPageReservationBytes(p1Entry, 48, true);

    // Case 1: Single page cannot fit -> rejected BEFORE fetch/upload, 0 staging, 0 reservation
    controller.setGpuBudgetBytes(rootBytes + 64);
    const rSingle = controller.requestPage(10, 0);
    expect(await rSingle.uploaded).toBe(false);
    expect(await rSingle.confirmed).toBe(false);
    expect(fetchCalls).toBe(0);
    expect(env.liveStagingBuffers.size).toBe(0);
    expect(
      controller.getHandoverAndBudgetDiagnostics().publisherStats.reservedPageBudgetBytes,
    ).toBe(0);

    // Case 2: Concurrent 2 pages where 1 fits and 2 together exceed budget -> p1 rejected & returns reservation, p0 succeeds; cancelling/evicting p0 returns reservation
    controller.setGpuBudgetBytes(rootBytes + p0Res + 16);
    expect(p0Res + p1Res).toBeGreaterThan(p0Res + 16);
    const r0 = controller.requestPage(10, 0);
    const r1 = controller.requestPage(10, 1);
    expect(await r1.uploaded).toBe(false);
    expect(await r0.confirmed).toBe(true);
    expect(env.liveStagingBuffers.size).toBe(0);
    expect(controller.evictPage(10, 0)).toBe(true);
    expect(
      controller.getHandoverAndBudgetDiagnostics().publisherStats.reservedPageBudgetBytes,
    ).toBe(0);

    // Case 3: Exact simultaneous handover budget fit -> all 3 pages succeed and publish fine @g2
    controller.setGpuBudgetBytes(undefined);
    for (const pid of [0, 1, 2]) {
      expect(await controller.requestPage(10, pid).confirmed).toBe(true);
    }
    controller.prepareBeforeWorldSync();
    const fineDiag = controller.getAssetDiagnostics(10);
    if (!fineDiag) throw new Error('missing-fine-diag');
    const fineBytes = fineDiag.activeConsumerTotalGpuBytes;
    expect(fineDiag.expandedGroupCount).toBe(1);
    controller.evictPage(10, 0);
    controller.evictPage(10, 1);
    controller.evictPage(10, 2);
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve(), 1);
    await tick();

    // Set budget to EXACT simultaneous handover bytes (root + fine)
    controller.setGpuBudgetBytes(rootBytes + fineBytes);
    for (const pid of [0, 1, 2]) {
      expect(await controller.requestPage(10, pid).confirmed).toBe(true);
    }
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve(), 2);
    await tick();
    expect(controller.getAssetDiagnostics(10)?.expandedGroupCount).toBe(1);
    expect(env.liveStagingBuffers.size).toBe(0);

    // Tight-budget coarsening while reader frame IS in flight -> refuses eviction cleanly, zero slotId=-1
    let releaseHeld!: () => void;
    const heldGate = new Promise<void>((r) => {
      releaseHeld = r;
    });
    controller.setGpuBudgetBytes(fineBytes + 64);
    controller.notifyFrameSubmitted(() => heldGate, 3);
    expect(controller.evictPage(10, 1)).toBe(false);
    expect(controller.getAssetDiagnostics(10)?.residentPageIds).toEqual([0, 1, 2]);

    // R16 invariant: without atomic create-before-destroy headroom (`fineBytes + 64 < fineBytes + rootBytes`),
    // eviction defers safely even after the reader finishes rather than destroying the live fine mesh first!
    releaseHeld();
    await tick();
    expect(controller.evictPage(10, 1)).toBe(false);
    expect(controller.getAssetDiagnostics(10)?.residentPageIds).toEqual([0, 1, 2]);

    // With exact simultaneous atomic handover headroom (`rootBytes + fineBytes`), zero-reader coarsening
    // succeeds immediately without exceeding budget or recording slotId=-1!
    controller.setGpuBudgetBytes(rootBytes + fineBytes);
    expect(controller.evictPage(10, 1)).toBe(true);
    controller.prepareBeforeWorldSync();
    const coarseReceipt = controller.notifyFrameSubmitted(() => Promise.resolve(), 4);
    await tick();
    expect(controller.getAssetDiagnostics(10)?.expandedGroupCount).toBe(0);
    expect(coarseReceipt?.bindings[0]?.usedPageIds).toEqual([]);
    expect(coarseReceipt?.bindings[0]?.usedPhysicalSlots).toEqual([]);
  });

  it('R9: advances contiguous completion watermark across skipped prepare frames and recovers safely with bounded backlog on completion rejection', async () => {
    const pkg = buildClusterLodStreamingPackage(buildTestDeck('r9', 3), {
      generation: 1,
      targetDetailPages: 3,
    });
    const env = createMockEnv(3);
    const { controller } = env;
    expect(
      controller.admitMeshRootPack(
        10,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    controller.registerPageFetcher(10, async (ctx) => {
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing-blob');
      return b.slice();
    });

    // Skipped prepare-only frame must NOT create a completion sequence hole
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();
    controller.prepareBeforeWorldSync(); // Skipped submit!
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();

    for (const pid of [0, 1, 2]) {
      expect(await controller.requestPage(10, pid).confirmed).toBe(true);
    }
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();
    expect(controller.evictPage(10, 1)).toBe(true);
    for (let i = 0; i < 5; i++) {
      controller.prepareBeforeWorldSync();
      controller.notifyFrameSubmitted(() => Promise.resolve());
      await tick();
    }
    const afterSkip = controller.getHandoverAndBudgetDiagnostics();
    expect(afterSkip.completedFrameWatermark).toBe(afterSkip.highestSubmittedFrame);
    expect(afterSkip.inFlightFrameIds).toEqual([]);
    expect(afterSkip.outOfOrderCompletedFrameIds).toEqual([]);
    expect(afterSkip.publisherStats.retiringMeshCount).toBe(0);
    expect(afterSkip.physicalSlots[1]?.state).toBe('free');

    // Rejected completion Promise must enter safe recovery (never stall subsequent 8 completions or fake normal success)
    const env2 = createMockEnv(3);
    expect(
      env2.controller.admitMeshRootPack(
        10,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    env2.controller.prepareBeforeWorldSync();
    env2.controller.notifyFrameSubmitted(() =>
      Promise.reject(new Error('injected-completion-rejection')),
    );
    await tick();
    for (let i = 0; i < 8; i++) {
      env2.controller.prepareBeforeWorldSync();
      env2.controller.notifyFrameSubmitted(() => Promise.resolve());
      await tick();
    }
    const afterReject = env2.controller.getHandoverAndBudgetDiagnostics();
    expect(afterReject.failedCompletionCount).toBe(1);
    expect(afterReject.lastCompletionError).toContain('injected-completion-rejection');
    expect(afterReject.inFlightFrameIds).toEqual([]);
    expect(afterReject.outOfOrderCompletedFrameIds).toEqual([]);
    expect(afterReject.completedFrameWatermark).toBe(afterReject.highestSubmittedFrame);
    expect(afterReject.publisherStats.retiringMeshCount).toBe(0);
  });

  it('R10: tracks only drawn assets as readers, reclaims idle/unloaded slots across repeated 3-slot revisits without unbounded growth, and resets publisher+residency on clear()', async () => {
    const pkg = buildClusterLodStreamingPackage(buildTestDeck('r10', 3), {
      generation: 1,
      targetDetailPages: 3,
    });
    const env = createMockEnv(3);
    const { controller } = env;
    const drawnKeys = new Set<number>([10]);
    controller.setActiveMeshUsePredicate((mk) => drawnKeys.has(mk));

    expect(
      controller.admitMeshRootPack(
        10,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    controller.registerPageFetcher(10, async (ctx) => {
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing-blob');
      return b.slice();
    });
    for (const pid of [0, 1, 2]) {
      expect(await controller.requestPage(10, pid).confirmed).toBe(true);
    }
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();

    // Multi-cycle fixed 3-slot revisit: secondary join -> take slot 1 -> despawn (both cached-idle and explicit-unload modes) -> primary reloads Page 1
    for (let cycle = 0; cycle < 3; cycle++) {
      const secKey = 20 + cycle;
      drawnKeys.add(secKey);
      expect(
        controller.admitMeshRootPack(
          secKey,
          pkg.rootPackBytes,
          buildTemplateAsset(pkg.rootPackBytes),
          true,
        ),
      ).toBeDefined();
      controller.registerPageFetcher(secKey, async (ctx) => {
        const b = pkg.detailPageBlobs[ctx.pageId];
        if (!b) throw new Error('missing-blob');
        return b.slice();
      });

      let releaseInFlight!: () => void;
      const inFlightGate = new Promise<void>((r) => {
        releaseInFlight = r;
      });
      controller.prepareBeforeWorldSync();
      controller.notifyFrameSubmitted(() => inFlightGate);
      expect(controller.evictPage(10, 1)).toBe(true);
      // While reader frame is in flight, slot 1 MUST NOT be reused!
      expect(await controller.requestPage(secKey, 1).confirmed).toBe(false);
      releaseInFlight();
      await tick();

      // After reader completes, secondary takes slot 1
      expect(await controller.requestPage(secKey, 1).confirmed).toBe(true);
      controller.prepareBeforeWorldSync();
      controller.notifyFrameSubmitted(() => Promise.resolve());
      await tick();

      // Despawn secondary entity: verify receipt excludes despawned asset
      drawnKeys.delete(secKey);
      controller.prepareBeforeWorldSync();
      const postDespawnReceipt = controller.notifyFrameSubmitted(() => Promise.resolve());
      await tick();
      expect(postDespawnReceipt?.bindings.map((b) => b.meshKey)).toEqual([10]);

      if (cycle === 0) {
        // Cycle 0: test automatic idle-cache slot reclamation even before explicit unloadMesh!
        expect(await controller.requestPage(10, 1).confirmed).toBe(true);
        expect(controller.unloadMesh(secKey)).toBe(true);
      } else {
        // Cycles 1..2: explicit unloadMesh frees slot 1 and removes asset entry cleanly
        expect(controller.unloadMesh(secKey)).toBe(true);
        expect(await controller.requestPage(10, 1).confirmed).toBe(true);
      }
      controller.prepareBeforeWorldSync();
      controller.notifyFrameSubmitted(() => Promise.resolve());
      await tick();
      expect(controller.getAssetDiagnostics(10)?.expandedGroupCount).toBe(1);
      expect(controller.listStreamedAssets().length).toBe(1);
      expect(
        controller.getHandoverAndBudgetDiagnostics().publisherStats.activeVersionedAssets,
      ).toBe(1);
    }

    // clear() when all 3 slots are occupied must wipe publisher + residency so a new asset can allocate immediately
    controller.clear();
    const afterClear = controller.getHandoverAndBudgetDiagnostics();
    expect(afterClear.publisherStats.activeVersionedAssets).toBe(0);
    expect(env.liveMeshes.size).toBe(0);
    expect(afterClear.physicalSlots.every((s) => s.state === 'free')).toBe(true);

    drawnKeys.clear();
    drawnKeys.add(99);
    expect(
      controller.admitMeshRootPack(
        99,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    controller.registerPageFetcher(99, async (ctx) => {
      const b = pkg.detailPageBlobs[ctx.pageId];
      if (!b) throw new Error('missing-blob');
      return b.slice();
    });
    expect(await controller.requestPage(99, 0).confirmed).toBe(true);
  });

  it('R11: cleans held requests & GPU meshes on simulated recovery, isolates partial second-root failure without torn state, auto-retries root, and keeps root-first guarantee', async () => {
    const pkg = buildClusterLodStreamingPackage(buildTestDeck('r11', 3), {
      generation: 1,
      targetDetailPages: 3,
    });
    const env = createMockEnv(3);
    const { controller } = env;
    for (const mk of [10, 11]) {
      expect(
        controller.admitMeshRootPack(
          mk,
          pkg.rootPackBytes,
          buildTemplateAsset(pkg.rootPackBytes),
          true,
        ),
      ).toBeDefined();
      controller.registerPageFetcher(mk, async (ctx) => {
        const b = pkg.detailPageBlobs[ctx.pageId];
        if (!b) throw new Error('missing-blob');
        return b.slice();
      });
    }
    controller.prepareBeforeWorldSync();
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();

    // Hold page 0 confirmation on Asset 10, then inject second-root failure on Asset 11 during simulated recovery
    controller.setHoldPublishConfirmation(10, 0, true);
    const heldReq = controller.requestPage(10, 0);
    expect(await heldReq.decoded).toBe(true);
    expect(controller.getAssetDiagnostics(10)?.pages[0]?.gpuUploadCompleted).toBe(false);

    const oldEpoch = controller.getDeviceEpoch();
    env.failRegisterPrefix.add('clstream:11@');
    const recFail = controller.recoverDeviceRootFirst();
    expect(recFail.ok).toBe(false);
    expect(await heldReq.confirmed).toBe(false);
    expect(await heldReq.uploaded).toBe(false);

    // Zero torn state: publisher has 1 active asset (10), controller exposes 10 and undefined for 11, old meshes destroyed!
    const failedDiag = controller.getHandoverAndBudgetDiagnostics();
    expect(failedDiag.publisherStats.activeVersionedAssets).toBe(1);
    expect(controller.resolveActiveMeshKey(10)).toBeDefined();
    expect(controller.resolveActiveMeshKey(11)).toBeUndefined();
    expect(env.liveMeshes.size).toBe(1);
    expect(failedDiag.awaitingPostRecoveryRootFrame).toBe(true);

    // Late completion callback from pre-recovery epoch is rejected
    expect(controller.completeSubmittedFrame(1, oldEpoch).accepted).toBe(false);

    // Clear fault: next prepareBeforeWorldSync auto-retries Asset 11's Root Pack while STILL holding root-first frame!
    env.failRegisterPrefix.clear();
    expect(await controller.requestPage(10, 0).confirmed).toBe(true);
    expect(await controller.requestPage(10, 1).confirmed).toBe(true);
    expect(await controller.requestPage(10, 2).confirmed).toBe(true);

    controller.prepareBeforeWorldSync();
    expect(controller.getHandoverAndBudgetDiagnostics().publisherStats.activeVersionedAssets).toBe(
      2,
    );
    expect(controller.resolveActiveMeshKey(11)).toBeDefined();
    // Root-first invariant: Asset 10 MUST still be on coarse Root (0 expanded groups) on this first recovered frame!
    expect(controller.getAssetDiagnostics(10)?.expandedGroupCount).toBe(0);
    controller.notifyFrameSubmitted(() => Promise.resolve());
    await tick();
    expect(controller.getHandoverAndBudgetDiagnostics().awaitingPostRecoveryRootFrame).toBe(false);

    // Next frame after root-first submit is now allowed to refine Asset 10!
    controller.prepareBeforeWorldSync();
    expect(controller.getAssetDiagnostics(10)?.expandedGroupCount).toBe(1);
  });
});

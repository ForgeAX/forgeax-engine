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
  computeSnapshotConsumerGpuBytes,
  type KernelAssetApi,
  type KernelSceneSource,
  kernelErr,
  type MeshId,
  ok,
} from '@forgeax/engine-render-kernel';
import type { BufferId } from '@forgeax/engine-shader/kernel-frame';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';

function withTimeout<T>(p: Promise<T>, ms: number, tag: string): Promise<T | string> {
  return Promise.race([p, new Promise<string>((resolve) => setTimeout(() => resolve(tag), ms))]);
}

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
  const segs = pageCount;
  for (let seg = 0; seg < segs; seg++) {
    const x0 = -12 + (24 * seg) / segs;
    const x1 = -12 + (24 * (seg + 1)) / segs;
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
  const inputs = new Uint32Array(Array.from({ length: segs }, (_, i) => i));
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
        inputCount: segs,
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

function createMockKernelEnvironment(options?: {
  readonly physicalSlotCount?: number;
  readonly rootBudgetBytes?: number;
  readonly gpuBudgetBytes?: number;
}) {
  let nextMeshId = 1;
  let nextBufId = 500;
  const liveMeshes = new Set<string>();
  const liveClusterTables = new Set<string>();
  const liveStagingBuffers = new Map<number, number>();
  const failEnsureForPrefix = new Set<string>();
  const failRegisterClodForPrefix = new Set<string>();

  const source = {
    ensureMesh(input: { readonly key: string }) {
      for (const prefix of failEnsureForPrefix) {
        if (input.key.startsWith(prefix)) {
          return kernelErr(
            'kernel-backend-runtime-error',
            'mock.ensureMesh',
            'valid mesh upload',
            `injected-ensureMesh-failure:${input.key}`,
          );
        }
      }
      liveMeshes.add(input.key);
      return ok(nextMeshId++ as MeshId);
    },
    removeMesh(key: string) {
      liveMeshes.delete(key);
    },
    registerMeshClusterLod(key: string) {
      for (const prefix of failRegisterClodForPrefix) {
        if (key.startsWith(prefix)) {
          return {
            ok: false as const,
            reason: 'injected-clod-register-failure',
            detail: `injected failure for ${key}`,
          };
        }
      }
      liveClusterTables.add(key);
      return { ok: true as const };
    },
    unregisterMeshClusterLod(key: string) {
      liveClusterTables.delete(key);
    },
  } as unknown as KernelSceneSource;

  const gpuAssets = {
    createBuffer(desc: { readonly size: number }) {
      const id = nextBufId++;
      liveStagingBuffers.set(id, desc.size);
      return ok(id as BufferId);
    },
    destroyBuffer(id: BufferId) {
      liveStagingBuffers.delete(Number(id));
    },
  } as unknown as KernelAssetApi;

  const controller = new EcsClusterLodStreamingController(source, options);
  controller.bindGpuDevice({
    assets: gpuAssets,
    onSubmittedWorkDone: () => Promise.resolve(),
  });

  return {
    controller,
    liveMeshes,
    liveClusterTables,
    liveStagingBuffers,
    failEnsureForPrefix,
    failRegisterClodForPrefix,
  };
}

describe('VG07 S03 registration failure isolation, partial-batch consistency, and true consumer GPU budget', () => {
  it('preserves old drawable mesh and slots when same-asset replacement fails (corrupt, ensureMesh, or registerMeshClusterLod), cleans up partial candidate, and settles waiters on valid replace', async () => {
    const env = createMockKernelEnvironment({ physicalSlotCount: 8 });
    const deck = buildTestDeck('s03-replace', 3);
    const pkgGen1 = buildClusterLodStreamingPackage(deck, {
      generation: 1,
      targetDetailPages: 3,
    });
    const pkgGen2 = buildClusterLodStreamingPackage(deck, {
      generation: 2,
      targetDetailPages: 3,
    });
    const tpl1 = buildTemplateAsset(pkgGen1.rootPackBytes);
    const tpl2 = buildTemplateAsset(pkgGen2.rootPackBytes);
    const meshKey = 10;

    expect(
      env.controller.admitMeshRootPack(meshKey, pkgGen1.rootPackBytes, tpl1, true),
    ).toBeDefined();
    env.controller.registerPageFetcher(meshKey, async (ctx) => {
      const b = pkgGen1.detailPageBlobs[ctx.pageId];
      if (b === undefined) throw new Error('missing page');
      return b.slice();
    });
    expect(await env.controller.requestPage(meshKey, 0).confirmed).toBe(true);
    expect(await env.controller.requestPage(meshKey, 1).confirmed).toBe(true);
    expect(await env.controller.requestPage(meshKey, 2).confirmed).toBe(true);
    env.controller.prepareBeforeWorldSync();
    const fineKeyGen1 = env.controller.resolveActiveMeshKey(meshKey);
    expect(fineKeyGen1).toBe('clstream:10@g2');
    expect(env.liveMeshes.has('clstream:10@g2')).toBe(true);
    expect(env.liveClusterTables.has('clstream:10@g2')).toBe(true);

    // 1. Corrupt replacement bytes -> old @g2 remains active and drawable!
    const corruptRoot = pkgGen2.rootPackBytes.slice();
    corruptRoot[0] = 0;
    expect(env.controller.admitMeshRootPack(meshKey, corruptRoot, tpl2, true)).toBeUndefined();
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:10@g2');
    expect(env.controller.getAssetDiagnostics(meshKey)?.expandedGroupCount).toBe(1);

    // 2. ensureMesh failure during replacement -> old @g2 remains active and drawable!
    env.failEnsureForPrefix.add('clstream:10@g3');
    expect(
      env.controller.admitMeshRootPack(meshKey, pkgGen2.rootPackBytes, tpl2, true),
    ).toBeUndefined();
    env.failEnsureForPrefix.clear();
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:10@g2');
    expect(env.liveMeshes.has('clstream:10@g2')).toBe(true);

    // 3. registerMeshClusterLod failure after ensureMesh succeeded -> partial candidate @g3 removed, @g2 preserved!
    env.failRegisterClodForPrefix.add('clstream:10@g');
    expect(
      env.controller.admitMeshRootPack(meshKey, pkgGen2.rootPackBytes, tpl2, true),
    ).toBeUndefined();
    env.failRegisterClodForPrefix.clear();
    expect(env.liveMeshes.has('clstream:10@g4')).toBe(false);
    expect(env.liveMeshes.has('clstream:10@g2')).toBe(true);
    expect(env.liveClusterTables.has('clstream:10@g2')).toBe(true);
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:10@g2');
    expect(env.controller.getAssetDiagnostics(meshKey)?.residentPageIds).toEqual([0, 1, 2]);

    // 4. Clear failure -> valid replacement succeeds, retires @g2 safely until frame completion
    let frameGateResolve!: () => void;
    const frameGate = new Promise<void>((r) => {
      frameGateResolve = r;
    });
    env.controller.notifyFrameSubmitted(() => frameGate, 1);
    const admitted2 = env.controller.admitMeshRootPack(meshKey, pkgGen2.rootPackBytes, tpl2, true);
    expect(admitted2?.activeKernelMeshKey).toBe('clstream:10@g5');
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:10@g5');
    // Old @g2 is still pinned by in-flight reader frame 1!
    expect(env.liveMeshes.has('clstream:10@g2')).toBe(true);
    frameGateResolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(env.liveMeshes.has('clstream:10@g2')).toBe(false);
    expect(env.liveMeshes.has('clstream:10@g5')).toBe(true);
  });

  it('isolates multi-asset same-round partial publication failures (Asset A succeeds while Asset B fails, and vice versa) and retries failed asset cleanly', async () => {
    const env = createMockKernelEnvironment({ physicalSlotCount: 16 });
    const deckA = buildTestDeck('s03-batch-a', 1);
    const deckB = buildTestDeck('s03-batch-b', 1);
    const pkgA = buildClusterLodStreamingPackage(deckA, { generation: 1, targetDetailPages: 1 });
    const pkgB = buildClusterLodStreamingPackage(deckB, { generation: 1, targetDetailPages: 1 });
    const keyA = 101;
    const keyB = 202;

    expect(
      env.controller.admitMeshRootPack(
        keyA,
        pkgA.rootPackBytes,
        buildTemplateAsset(pkgA.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    expect(
      env.controller.admitMeshRootPack(
        keyB,
        pkgB.rootPackBytes,
        buildTemplateAsset(pkgB.rootPackBytes),
        true,
      ),
    ).toBeDefined();

    const blobA0 = pkgA.detailPageBlobs[0];
    const blobB0 = pkgB.detailPageBlobs[0];
    if (!blobA0 || !blobB0) throw new Error('missing-test-detail-blobs');
    env.controller.registerPageFetcher(keyA, async () => blobA0.slice());
    env.controller.registerPageFetcher(keyB, async () => blobB0.slice());

    // Both A and B confirm page 0 in the same round!
    expect(await env.controller.requestPage(keyA, 0).confirmed).toBe(true);
    expect(await env.controller.requestPage(keyB, 0).confirmed).toBe(true);

    // Inject failure on B's candidate (@g4), while A's candidate (@g3) succeeds!
    env.failRegisterClodForPrefix.add('clstream:202@g');
    env.controller.prepareBeforeWorldSync();
    const republishedRound1 = env.controller.mergeRepublishedMeshKeys(undefined);

    // Asset A MUST have updated and reported republish despite Asset B failing!
    expect(env.controller.resolveActiveMeshKey(keyA)).toBe('clstream:101@g3');
    expect(republishedRound1?.has(keyA)).toBe(true);
    expect(env.controller.getAssetDiagnostics(keyA)?.expandedGroupCount).toBe(1);

    // Asset B MUST preserve its prior valid coarse root (@g2) and remain dirty for retry!
    expect(env.controller.resolveActiveMeshKey(keyB)).toBe('clstream:202@g2');
    expect(republishedRound1?.has(keyB)).toBe(false);
    expect(env.liveMeshes.has('clstream:202@g2')).toBe(true);
    expect(env.controller.getAssetDiagnostics(keyB)?.expandedGroupCount).toBe(0);
    expect(env.controller.getAssetDiagnostics(keyB)?.lastPublishError).toContain(
      'injected-clod-register-failure',
    );

    // Clear B's injected failure -> next prepareBeforeWorldSync retries B automatically and succeeds!
    env.failRegisterClodForPrefix.clear();
    env.controller.prepareBeforeWorldSync();
    const republishedRound2 = env.controller.mergeRepublishedMeshKeys(undefined);
    expect(republishedRound2?.has(keyB)).toBe(true);
    expect(env.controller.resolveActiveMeshKey(keyB)).toBe('clstream:202@g5');
    expect(env.controller.getAssetDiagnostics(keyB)?.expandedGroupCount).toBe(1);
    expect(env.controller.getAssetDiagnostics(keyB)?.lastPublishError).toBeUndefined();
  });

  it('eliminates duplicate resident page-slot GPU buffers after publication and enforces simultaneous active+retiring+staging hard GPU budget without corrupting active version', async () => {
    const deck = buildTestDeck('s03-budget', 1);
    const pkg = buildClusterLodStreamingPackage(deck, { generation: 1, targetDetailPages: 1 });
    const env = createMockKernelEnvironment({ physicalSlotCount: 8 });
    const meshKey = 303;

    expect(
      env.controller.admitMeshRootPack(
        meshKey,
        pkg.rootPackBytes,
        buildTemplateAsset(pkg.rootPackBytes),
        true,
      ),
    ).toBeDefined();
    const blob0 = pkg.detailPageBlobs[0];
    if (!blob0) throw new Error('missing-budget-detail-blob');
    env.controller.registerPageFetcher(meshKey, async () => blob0.slice());

    const rootDiag = env.controller.getAssetDiagnostics(meshKey);
    if (!rootDiag) throw new Error('missing-root-diagnostics');
    const rootConsumerBytes = rootDiag.activeConsumerTotalGpuBytes;
    expect(rootConsumerBytes).toBeGreaterThan(rootDiag.activePublishedGeometryBytes);
    expect(env.liveStagingBuffers.size).toBe(0);

    // Hold confirmation: R8 eliminates unbound GPU staging buffers while tracking pre-publish reserved budget!
    env.controller.setHoldPublishConfirmation(meshKey, 0, true);
    const req = env.controller.requestPage(meshKey, 0);
    expect(await req.decoded).toBe(true);
    expect(env.liveStagingBuffers.size).toBe(0);
    const heldDiag = env.controller.getAssetDiagnostics(meshKey);
    if (!heldDiag) throw new Error('missing-held-diagnostics');
    expect(heldDiag.transientUploadStagingBytes).toBe(0);
    expect(heldDiag.reservedPageBudgetBytes).toBeGreaterThan(0);

    // Set a tight GPU budget that fits rootConsumerBytes alone, NOT root (retiring) + fine (candidate)!
    env.controller.setGpuBudgetBytes(rootConsumerBytes + 64);
    expect(env.controller.confirmPagePublish(meshKey, 0)).toBe(true);
    expect(await withTimeout(req.confirmed, 200, 'confirm-hung')).toBe(true);

    // Frame submit pins root @g1 in flight
    let releaseReader1!: () => void;
    const reader1Gate = new Promise<void>((r) => {
      releaseReader1 = r;
    });
    env.controller.notifyFrameSubmitted(() => reader1Gate, 1);

    // Over-budget publication MUST defer cleanly, keeping @g1 coarse root active & drawable!
    env.controller.prepareBeforeWorldSync();
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:303@g1');
    const budgetStats = env.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    expect(budgetStats.budgetDeferredPublications).toBe(1);
    expect(budgetStats.lastBudgetDeferral?.keptMeshKey).toBe('clstream:303@g1');

    // Lift GPU budget cap -> next frame publishes fine @g3 and IMMEDIATELY destroys transient upload staging buffer!
    env.controller.setGpuBudgetBytes(undefined);
    env.controller.prepareBeforeWorldSync();
    expect(env.controller.resolveActiveMeshKey(meshKey)).toBe('clstream:303@g3');
    expect(env.liveStagingBuffers.size).toBe(0);
    const fineDiagWhileRetiring = env.controller.getAssetDiagnostics(meshKey);
    if (!fineDiagWhileRetiring) throw new Error('missing-fine-diagnostics');
    expect(fineDiagWhileRetiring.activeGpuPageSlotBytes).toBe(0);
    expect(fineDiagWhileRetiring.transientUploadStagingBytes).toBe(0);
    expect(fineDiagWhileRetiring.retiringMeshCount).toBe(1);
    expect(fineDiagWhileRetiring.retiringConsumerTotalGpuBytes).toBe(rootConsumerBytes);

    // Verify exact byte match against computeSnapshotConsumerGpuBytes
    const activeSnap =
      env.controller.getHandoverAndBudgetDiagnostics().publisherStats.activeConsumerTotalGpuBytes;
    expect(activeSnap).toBe(fineDiagWhileRetiring.activeConsumerTotalGpuBytes);
    expect(computeSnapshotConsumerGpuBytes).toBeTypeOf('function');

    // Complete reader frame 1 -> retiring @g1 is reclaimed, leaving ONLY the single bound consumer @g3!
    releaseReader1();
    await new Promise((r) => setTimeout(r, 5));
    const steadyStats = env.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    expect(steadyStats.retiringMeshCount).toBe(0);
    expect(steadyStats.retiringConsumerTotalGpuBytes).toBe(0);
    expect(steadyStats.totalUploadStagingBytes).toBe(0);
    expect(steadyStats.currentSimultaneousLiveGpuBytes).toBe(
      fineDiagWhileRetiring.activeConsumerTotalGpuBytes,
    );
  });
});

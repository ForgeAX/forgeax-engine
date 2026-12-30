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
  type KernelAssetApi,
  type KernelSceneSource,
  type MeshId,
  ok,
} from '@forgeax/engine-render-kernel';
import type { BufferId } from '@forgeax/engine-shader/kernel-frame';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsClusterLodStreamingController } from '../ecs-cluster-lod-streaming';

interface DeferredGate {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(err: Error): void;
}

function createGate(): DeferredGate {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(p: Promise<T>, ms: number, tag: string): Promise<T | string> {
  return Promise.race([p, new Promise<string>((resolve) => setTimeout(() => resolve(tag), ms))]);
}

function buildThreePageTestDeck(): ClusterLodAsset {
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
  const xs = [-12, -4, 4, 12];
  for (let seg = 0; seg < 3; seg++) {
    const x0 = xs[seg] as number;
    const x1 = xs[seg + 1] as number;
    const first = indices.length;
    const v00 = pushV(x0, 0, -4);
    const v10 = pushV(x1, 0, -4);
    const v01 = pushV(x0, 0, 4);
    const v11 = pushV(x1, 0, 4);
    indices.push(v00, v01, v10, v10, v01, v11);
    fallbackIndices.push(v00, v01, v10, v10, v01, v11);
    clusters.push({
      producer: 0,
      consumer: 1,
      firstIndex: first,
      indexCount: 6,
      bounds: [(x0 + x1) * 0.5, 0, 0, 5.7],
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
  const vertF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: 'r5-three-page-deck-src',
    builderConfigDigest: 'r5-three-page-deck-cfg',
    boundsMin: [-12, -0.1, -4],
    boundsMax: [12, 0.1, 4],
    boundsSphere: [0, 0, 0, 12.7],
    groups: [
      {
        sphere: [0, 0, 0, 12.7],
        error: 2.0,
        inputFirst: 0,
        inputCount: 3,
        flags: packClusterLodGroupFlags(0, 0),
      },
    ],
    levels: [{ firstGroup: 0, groupCount: 1 }],
    clusters,
    inputs: new Uint32Array([0, 1, 2]),
    vertexBytes: new Uint8Array(vertF32.buffer),
    indices: new Uint32Array(indices),
    fallbackIndices: new Uint32Array(fallbackIndices),
  }).unwrap();
  return decodeClusterLodBin(encoded).unwrap();
}

function buildTemplateMeshAsset(rootPackBytes: Uint8Array): MeshAsset {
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
    materialSlots: [{ slotName: 'deck' }],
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

function createStreamingFixture(onWorkDone?: () => Promise<void>) {
  let nextMeshId = 1;
  let nextBufId = 100;
  const createdBuffers = new Set<number>();
  const destroyedBuffers: number[] = [];
  const meshes = new Set<string>();
  const source = {
    ensureMesh(input: { readonly key: string }) {
      meshes.add(input.key);
      return ok(nextMeshId++ as MeshId);
    },
    removeMesh(key: string) {
      meshes.delete(key);
    },
    registerMeshClusterLod() {
      return { ok: true as const };
    },
    unregisterMeshClusterLod() {},
  } as unknown as KernelSceneSource;

  const gpuAssets = {
    createBuffer() {
      const id = nextBufId++;
      createdBuffers.add(id);
      return ok(id as BufferId);
    },
    destroyBuffer(id: BufferId) {
      createdBuffers.delete(Number(id));
      destroyedBuffers.push(Number(id));
    },
  } as unknown as KernelAssetApi;

  const controller = new EcsClusterLodStreamingController(source);
  controller.bindGpuDevice({
    assets: gpuAssets,
    onSubmittedWorkDone: onWorkDone ?? (() => Promise.resolve()),
  });
  const deck = buildThreePageTestDeck();
  const pkgGen1 = buildClusterLodStreamingPackage(deck, {
    generation: 1,
    targetDetailPages: 3,
  });
  const pkgGen2 = buildClusterLodStreamingPackage(deck, {
    generation: 2,
    targetDetailPages: 3,
  });
  const template1 = buildTemplateMeshAsset(pkgGen1.rootPackBytes);
  const template2 = buildTemplateMeshAsset(pkgGen2.rootPackBytes);
  return {
    controller,
    pkgGen1,
    pkgGen2,
    template1,
    template2,
    createdBuffers,
    destroyedBuffers,
    meshes,
  };
}

async function awaitPauseOrAbort(gate: DeferredGate, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('aborted');
  await Promise.race([
    gate.promise,
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  ]);
}

describe('VG07 R5 same-page request ownership and concurrency/re-entrancy', () => {
  it('concurrentCancel: cancelling C1 and immediately starting C2 preserves C2 abort handle, rejects old p1.cancel(), and ensures C2 cancel takes effect even after gate release', async () => {
    const { controller, pkgGen1, template1 } = createStreamingFixture();
    const meshKey = 77;
    expect(
      controller.admitMeshRootPack(meshKey, pkgGen1.rootPackBytes, template1, true),
    ).toBeDefined();

    // Load A(0) and B(1) first so C(2) alone controls full-group expansion
    controller.registerPageFetcher(meshKey, async (ctx) => {
      const blob = pkgGen1.detailPageBlobs[ctx.pageId];
      if (blob === undefined) throw new Error('missing page');
      return blob.slice();
    });
    expect(await controller.requestPage(meshKey, 0).confirmed).toBe(true);
    expect(await controller.requestPage(meshKey, 1).confirmed).toBe(true);
    controller.prepareBeforeWorldSync();

    let currentGate = createGate();
    controller.registerPageFetcher(meshKey, async (ctx) => {
      const gate = currentGate;
      await awaitPauseOrAbort(gate, ctx.signal);
      const blob = pkgGen1.detailPageBlobs[ctx.pageId];
      if (blob === undefined) throw new Error('missing page');
      return blob.slice();
    });

    // Start paused C1, cancel C1, and immediately start paused C2
    const p1 = controller.requestPage(meshKey, 2);
    const c1 = controller.cancelPageRequest(meshKey, 2);
    expect(c1).toBe(true);
    currentGate.resolve();

    currentGate = createGate();
    const p2 = controller.requestPage(meshKey, 2);
    const first = await p1.confirmed;
    expect(first).toBe(false);

    // Old p1 handle MUST NOT be able to cancel active p2!
    expect(p1.cancel()).toBe(false);
    expect(controller.getAssetDiagnostics(meshKey)?.pages[2]?.stage).toBe('reading');

    // Cancelling C2 MUST return true and prevent residency even when demo pause gate opens!
    const c2 = controller.cancelPageRequest(meshKey, 2);
    currentGate.resolve();
    expect(c2).toBe(true);
    const second = await p2.confirmed;
    expect(second).toBe(false);
    expect(await p2.uploaded).toBe(false);

    controller.prepareBeforeWorldSync();
    const afterDiag = controller.getAssetDiagnostics(meshKey);
    expect(afterDiag?.pages[2]?.residencyState).toBe('absent');
    expect(afterDiag?.pages[2]?.stage).toBe('unloaded');
    expect(afterDiag?.expandedGroupCount).toBe(0);
  });

  it('duplicateHold: re-requesting C while uploaded-pending-confirm does not corrupt state, uploads only once, confirms cleanly, and resolves all callers without hanging', async () => {
    let fetchCalls = 0;
    const { controller, pkgGen1, template1 } = createStreamingFixture();
    const meshKey = 88;
    expect(
      controller.admitMeshRootPack(meshKey, pkgGen1.rootPackBytes, template1, true),
    ).toBeDefined();

    controller.registerPageFetcher(meshKey, async (ctx) => {
      if (ctx.pageId === 2) fetchCalls += 1;
      const blob = pkgGen1.detailPageBlobs[ctx.pageId];
      if (blob === undefined) throw new Error('missing page');
      return blob.slice();
    });
    expect(await controller.requestPage(meshKey, 0).confirmed).toBe(true);
    expect(await controller.requestPage(meshKey, 1).confirmed).toBe(true);

    controller.setHoldPublishConfirmation(meshKey, 2, true);
    const a = controller.requestPage(meshKey, 2);
    expect(await a.decoded).toBe(true);
    expect(fetchCalls).toBe(1);

    // Duplicate request while C is decoded-pending-confirm (R14: GPU upload has NOT occurred yet!)
    const b = controller.requestPage(meshKey, 2);
    const secondDecoded = await withTimeout(b.decoded, 200, 'decoded-hung');
    expect(secondDecoded).toBe(true);
    expect(fetchCalls).toBe(1);

    const duringPage = controller.getAssetDiagnostics(meshKey)?.pages[2];
    expect(duringPage?.stage).toBe('decoded-pending-confirm');
    expect(duringPage?.gpuUploadCompleted).toBe(false);
    expect(duringPage?.residencyState).toBe('uploaded-pending-fence');
    expect(duringPage?.uploadFailureCount).toBe(0);

    // Explicit confirm MUST return true and settle both confirmed handles promptly
    expect(controller.confirmPagePublish(meshKey, 2)).toBe(true);
    const [first, second] = await Promise.all([
      withTimeout(a.confirmed, 200, 'first-hung'),
      withTimeout(b.confirmed, 200, 'second-hung'),
    ]);
    expect(first).toBe(true);
    expect(second).toBe(true);

    // Actual GPU buffer creation & write happens during prepareBeforeWorldSync() snapshot publication!
    controller.prepareBeforeWorldSync();
    const [up1, up2] = await Promise.all([
      withTimeout(a.uploaded, 200, 'up1-hung'),
      withTimeout(b.uploaded, 200, 'up2-hung'),
    ]);
    expect(up1).toBe(true);
    expect(up2).toBe(true);
    const afterDiag = controller.getAssetDiagnostics(meshKey);
    expect(afterDiag?.pages[2]?.residencyState).toBe('resident');
    expect(afterDiag?.pages[2]?.gpuUploadCompleted).toBe(true);
    expect(afterDiag?.pages[2]?.stage).toBe('confirmed-resident');
    expect(afterDiag?.expandedGroupCount).toBe(1);
  });

  it('coalesces duplicate requests during reading/uploading and isolates late GPU upload fences, asset swaps, and clear()', async () => {
    const fenceQueue: DeferredGate[] = [];
    const { controller, pkgGen1, pkgGen2, template1, template2 } = createStreamingFixture(() => {
      const g = createGate();
      fenceQueue.push(g);
      return g.promise;
    });
    const meshKey = 99;
    expect(
      controller.admitMeshRootPack(meshKey, pkgGen1.rootPackBytes, template1, true),
    ).toBeDefined();

    let fetchCount0 = 0;
    let gate0 = createGate();
    controller.registerPageFetcher(meshKey, async (ctx) => {
      if (ctx.pageId === 0) {
        fetchCount0 += 1;
        await awaitPauseOrAbort(gate0, ctx.signal);
      }
      const blob =
        ctx.generation === 1
          ? pkgGen1.detailPageBlobs[ctx.pageId]
          : pkgGen2.detailPageBlobs[ctx.pageId];
      if (blob === undefined) throw new Error('missing page');
      return blob.slice();
    });

    // 1. Duplicate request while reading -> coalesces into single fetch; R14 emits ZERO empty-queue fences!
    const r1 = controller.requestPage(meshKey, 0);
    const r2 = controller.requestPage(meshKey, 0);
    await Promise.resolve();
    expect(fetchCount0).toBe(1);
    expect(r1.cancel()).toBe(true);
    gate0.resolve();
    expect(await Promise.all([r1.confirmed, r2.confirmed])).toEqual([false, false]);
    expect(fenceQueue.length).toBe(0);

    // Re-request all 3 pages so snapshot publication issues a real GPU upload fence (#0)
    gate0 = createGate();
    gate0.resolve();
    const r4 = controller.requestPage(meshKey, 0);
    const rB = controller.requestPage(meshKey, 1);
    const rC = controller.requestPage(meshKey, 2);
    expect(await Promise.all([r4.confirmed, rB.confirmed, rC.confirmed])).toEqual([
      true,
      true,
      true,
    ]);
    // Still 0 GPU fences before prepareBeforeWorldSync() writes snapshot buffers!
    expect(fenceQueue.length).toBe(0);
    expect(controller.getAssetDiagnostics(meshKey)?.pages[0]?.gpuUploadCompleted).toBe(false);

    controller.prepareBeforeWorldSync();
    expect(fenceQueue.length).toBe(1);
    expect(controller.getAssetDiagnostics(meshKey)?.pages[0]?.gpuWriteSubmitted).toBe(true);
    expect(controller.getAssetDiagnostics(meshKey)?.pages[0]?.gpuUploadCompleted).toBe(false);

    fenceQueue[0]?.resolve();
    expect(await Promise.all([r4.uploaded, rB.uploaded, rC.uploaded])).toEqual([true, true, true]);
    expect(controller.getAssetDiagnostics(meshKey)?.pages[0]?.gpuUploadCompleted).toBe(true);

    // 2. Asset swap while page 1 is held in decoded-pending-confirm -> settles old waiter false
    controller.evictPage(meshKey, 1);
    controller.setHoldPublishConfirmation(meshKey, 1, true);
    const heldGen1 = controller.requestPage(meshKey, 1);
    expect(await heldGen1.decoded).toBe(true);

    expect(
      controller.admitMeshRootPack(meshKey, pkgGen2.rootPackBytes, template2, true),
    ).toBeDefined();
    expect(await withTimeout(heldGen1.confirmed, 200, 'swap-hung')).toBe(false);
    expect(await withTimeout(heldGen1.uploaded, 200, 'swap-up-hung')).toBe(false);

    // 3. clear() while page 2 is held -> settles waiter false with zero hanging promises
    controller.setHoldPublishConfirmation(meshKey, 2, true);
    const heldGen2 = controller.requestPage(meshKey, 2);
    expect(await heldGen2.decoded).toBe(true);
    controller.clear();
    expect(await withTimeout(heldGen2.confirmed, 200, 'clear-hung')).toBe(false);
    expect(await withTimeout(heldGen2.uploaded, 200, 'clear-up-hung')).toBe(false);
  });
});

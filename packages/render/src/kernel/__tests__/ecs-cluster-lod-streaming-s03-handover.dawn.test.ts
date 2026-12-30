import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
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
  decodeGeometryRoutingPixelReadback,
  validateSceneGeometryInventory,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Name, propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { clusterLodStreamingPlugin } from '../../cluster-lod/plugin';
import { Camera, perspective } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

interface FrameGate {
  readonly promise: Promise<void>;
  release(): void;
}

function createFrameGate(): FrameGate {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

function buildStreamableSpanAsset(args: {
  readonly tag: string;
  readonly pageCount: 1 | 3;
  readonly fineArchHeight: number;
}): ClusterLodAsset {
  const { tag, pageCount, fineArchHeight } = args;
  const verts: number[] = [];
  const pushV = (x: number, y: number, z: number, nx: number, ny: number, nz: number): number => {
    const idx = verts.length / 12;
    verts.push(x, y, z, nx, ny, nz, (x + 8) / 16, (z + 4) / 8, 1, 0, 0, 1);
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

  // Fine clusters: curved arch relief with distinct normal slope so fine vs coarse RGBA pixels differ visibly!
  for (let seg = 0; seg < pageCount; seg++) {
    const x0 = -8 + (16 * seg) / pageCount;
    const x1 = -8 + (16 * (seg + 1)) / pageCount;
    const first = indices.length;
    const cols = 8;
    const rows = 8;
    const grid: number[][] = [];
    for (let r = 0; r <= rows; r++) {
      const row: number[] = [];
      const z = -4 + (8 * r) / rows;
      for (let c = 0; c <= cols; c++) {
        const x = x0 + ((x1 - x0) * c) / cols;
        const u = x / 8;
        const y = fineArchHeight * (1 - u * u);
        const dyDx = (-2 * fineArchHeight * u) / 8;
        const inv = 1 / Math.hypot(dyDx, 1);
        row.push(pushV(x, y, z, -dyDx * inv, inv, 0));
      }
      grid.push(row);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v00 = (grid[r] as number[])[c] as number;
        const v10 = (grid[r] as number[])[c + 1] as number;
        const v01 = (grid[r + 1] as number[])[c] as number;
        const v11 = (grid[r + 1] as number[])[c + 1] as number;
        indices.push(v00, v01, v10, v10, v01, v11);
        fallbackIndices.push(v00, v01, v10, v10, v01, v11);
      }
    }
    clusters.push({
      producer: 0,
      consumer: 1,
      firstIndex: first,
      indexCount: indices.length - first,
      bounds: [
        (x0 + x1) * 0.5,
        fineArchHeight * 0.5,
        0,
        Math.hypot((x1 - x0) * 0.5, fineArchHeight, 4) + 0.5,
      ],
    });
  }

  // Coarse Root R: flat 4-triangle deck at y=0
  const rFirst = indices.length;
  const rL0 = pushV(-8, 0, -4, 0, 1, 0);
  const rM0 = pushV(0, 0, -4, 0, 1, 0);
  const rR0 = pushV(8, 0, -4, 0, 1, 0);
  const rL1 = pushV(-8, 0, 4, 0, 1, 0);
  const rM1 = pushV(0, 0, 4, 0, 1, 0);
  const rR1 = pushV(8, 0, 4, 0, 1, 0);
  indices.push(rL0, rL1, rM0, rM0, rL1, rM1, rM0, rM1, rR0, rR0, rM1, rR1);
  clusters.push({
    producer: 1,
    consumer: 2,
    firstIndex: rFirst,
    indexCount: 12,
    bounds: [0, 0, 0, 10.0],
  });

  const inputs = new Uint32Array(Array.from({ length: pageCount }, (_, i) => i));
  const vertF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: `${tag}-src`,
    builderConfigDigest: `${tag}-cfg`,
    boundsMin: [-8, -0.1, -4],
    boundsMax: [8, fineArchHeight + 0.1, 4],
    boundsSphere: [0, fineArchHeight * 0.5, 0, 11.0],
    groups: [
      {
        sphere: [0, fineArchHeight * 0.5, 0, 11.0],
        error: 3.5,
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

function createRootOnlyAsset(rootPackBytes: Uint8Array, label: string): MeshAsset {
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
    materialSlots: [{ slotName: label }],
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
    geometryProvenance: {
      assetLabel: label,
      category: 'arch',
      sourceDownloadKey: `${label}.fxcr`,
    },
  };
}

function computeNonSkyRgbSum(rgba: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < rgba.byteLength; i += 4) {
    sum += (rgba[i] ?? 0) + (rgba[i + 1] ?? 0) + (rgba[i + 2] ?? 0);
  }
  return sum;
}

describe.skipIf(SKIP_DAWN)(
  'VG07 S03 two-frame in-flight handover, same-slot reuse, late tokens/callbacks, registration failure, budget cap, and device-loss root-first recovery',
  () => {
    it('keeps 2 in-flight reader frames intact across B eviction, reclaims mesh & physical slot strictly after last reader completes, reuses slot for Asset 2, rejects late C / same-gen old token / late completion callbacks, preserves drawable state on failed replacement & tight GPU budget, and renders Root R first on device recovery', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin(), clusterLodStreamingPlugin],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const streaming = host.ecsSource.clusterLodStreaming;
        // Constrain physical pool to 3 slots {0, 1, 2} so Asset 2 MUST contend for and reuse Asset 1's evicted slot B!
        streaming.setActivePhysicalSlotLimit(3);

        const spanADeck = buildStreamableSpanAsset({
          tag: 's03-span-a',
          pageCount: 3,
          fineArchHeight: 2.2,
        });
        const spanBDeck = buildStreamableSpanAsset({
          tag: 's03-span-b',
          pageCount: 1,
          fineArchHeight: 1.8,
        });
        const pkgA = buildClusterLodStreamingPackage(spanADeck, {
          generation: 1,
          targetDetailPages: 3,
        });
        const pkgB = buildClusterLodStreamingPackage(spanBDeck, {
          generation: 1,
          targetDetailPages: 1,
        });

        const handleA = assets
          .create(createRootOnlyAsset(pkgA.rootPackBytes, 's03_span_a'))
          .unwrap();
        const handleB = assets
          .create(createRootOnlyAsset(pkgB.rootPackBytes, 's03_span_b'))
          .unwrap();

        const matA = assets
          .create(Materials.standard({ baseColor: [0.76, 0.58, 0.38, 1], roughness: 0.65 }))
          .unwrap();
        const matB = assets
          .create(Materials.standard({ baseColor: [0.36, 0.62, 0.78, 1], roughness: 0.55 }))
          .unwrap();

        const entityA = world
          .spawn(
            { component: Name, data: { value: 's03-span-a' } },
            { component: Transform, data: { pos: Float32Array.of(-9.5, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: handleA } },
            { component: MeshRenderer, data: { materials: [matA] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const entityB = world
          .spawn(
            { component: Name, data: { value: 's03-span-b' } },
            { component: Transform, data: { pos: Float32Array.of(9.5, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: handleB } },
            { component: MeshRenderer, data: { materials: [matB] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const width = 192;
        const height = 112;
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(0, 11, 24),
                quat: Float32Array.of(-0.18, 0, 0, 0.9837),
              },
            },
            {
              component: Camera,
              data: perspective({
                fov: Math.PI / 3,
                aspect: width / height,
                near: 0.2,
                far: 200,
              }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.45, -0.78, -0.43]),
              color: new Float32Array([1, 0.98, 0.94]),
              intensity: 3.0,
              castShadow: false,
            },
          })
          .unwrap();

        let pauseLateCGate: FrameGate | undefined;
        streaming.registerPageFetcher(handleA, async (ctx) => {
          if (ctx.pageId === 2 && pauseLateCGate !== undefined) {
            const g = pauseLateCGate;
            await Promise.race([
              g.promise,
              new Promise<void>((_, rej) =>
                ctx.signal.addEventListener('abort', () => rej(new Error('aborted')), {
                  once: true,
                }),
              ),
            ]);
          }
          const b = pkgA.detailPageBlobs[ctx.pageId];
          if (b === undefined) throw new Error('missing A page');
          return b.slice();
        });
        streaming.registerPageFetcher(handleB, async (ctx) => {
          const b = pkgB.detailPageBlobs[ctx.pageId];
          if (b === undefined) throw new Error('missing B page');
          return b.slice();
        });

        let holdCompletionReceipts = false;
        const heldCompletionGates = new Map<number, FrameGate>();
        streaming.setFrameCompletionInterceptor(async (frameId, _epoch, defaultWait) => {
          await defaultWait();
          if (!holdCompletionReceipts) return;
          let gate = heldCompletionGates.get(frameId);
          if (gate === undefined) {
            gate = createFrameGate();
            heldCompletionGates.set(frameId, gate);
          }
          await gate.promise;
        });

        let hostFrameSeq = 0;
        let ticketSeq = 9800;
        const submitAndCaptureFrame = async () => {
          hostFrameSeq += 1;
          const colorTicket = ++ticketSeq;
          const routingTicket = ++ticketSeq;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: false,
              antiAliasing: 'none',
              clusterLod: { enabled: true, targetPixelsPerEdge: 0.75 },
              readbackTicketId: colorTicket,
              geometryRoutingReadbackTicketId: routingTicket,
            })
            .unwrap();
          const receiptKey = {
            frameId: hostFrameSeq,
            deviceGeneration: streaming.getDeviceEpoch(),
            graphGeneration: 1,
          };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const [colorRb, routingRb] = await Promise.all([
            host.readbackTicket(colorTicket),
            host.readbackTicket(routingTicket),
          ]);
          const colorPixels = colorRb.unwrap().pixels;
          const routingRaw = routingRb.unwrap();
          await host.resolveReceiptGeometryRoutingObservation({
            ...receiptKey,
            routingPixels: decodeGeometryRoutingPixelReadback(
              routingRaw.pixels,
              routingRaw.width,
              routingRaw.height,
            ),
          });
          await kernel.onSubmittedWorkDone();
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          const objA = inv.objects.find((o) => o.objectKey === `entity:${Number(entityA)}`);
          const objB = inv.objects.find((o) => o.objectKey === `entity:${Number(entityB)}`);
          const handover = streaming.getHandoverAndBudgetDiagnostics();
          const streamingReceipt =
            handover.submittedFrameReceipts[handover.submittedFrameReceipts.length - 1];
          return {
            hostFrameId: hostFrameSeq,
            streamingFrameId: streamingReceipt?.frameId ?? 0,
            streamingReceipt,
            colorRgbSum: computeNonSkyRgbSum(colorPixels),
            colorPixels: colorPixels.slice(),
            routingRgba: routingRaw.pixels.slice(),
            inv,
            objA,
            objB,
            handover,
          };
        };

        // 1. Boot frame (both A and B on coarse Root Pack R: 4 triangles each)
        const boot = await submitAndCaptureFrame();
        expect(boot.objA?.cost.submittedTriangles).toBe(4);
        expect(boot.objB?.cost.submittedTriangles).toBe(4);
        expect(
          validateSceneGeometryInventory(boot.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
          }).ok,
        ).toBe(true);

        // Refine Asset A across all 3 physical slots: A(0)->slot 0, B(1)->slot 1, C(2)->slot 2
        expect(await streaming.requestPage(handleA, 0).confirmed).toBe(true);
        expect(await streaming.requestPage(handleA, 1).confirmed).toBe(true);
        expect(await streaming.requestPage(handleA, 2).confirmed).toBe(true);
        const slotOfPageB = streaming.getAssetDiagnostics(handleA)?.pages[1]?.physicalSlotId ?? -1;
        expect(slotOfPageB).toBe(1);

        // 2. Hold completion receipts so TWO reader frames (F1, F2) remain in flight simultaneously!
        holdCompletionReceipts = true;
        const f1 = await submitAndCaptureFrame();
        const f2 = await submitAndCaptureFrame();
        expect(f1.objA?.cost.submittedTriangles).toBe(384);
        expect(f2.objA?.cost.submittedTriangles).toBe(384);
        expect(f1.objA?.cost.visiblePixels ?? 0).toBeGreaterThan(200);
        expect(f2.objA?.cost.visiblePixels ?? 0).toBeGreaterThan(200);
        expect(f1.colorRgbSum).toBeGreaterThan(50000);
        expect(f2.colorRgbSum).toBe(f1.colorRgbSum);

        const bindF1A = f1.streamingReceipt?.bindings.find((b) => b.meshKey === Number(handleA));
        const bindF2A = f2.streamingReceipt?.bindings.find((b) => b.meshKey === Number(handleA));
        expect(bindF1A?.usedPageIds).toEqual([0, 1, 2]);
        expect(bindF2A?.usedPageIds).toEqual([0, 1, 2]);
        expect(bindF2A?.fallbackIndexCount).toBe(384 * 3);
        // Zero unbound duplicate page-slot buffers after fine @g3 publication!
        expect(streaming.getAssetDiagnostics(handleA)?.activeGpuPageSlotBytes).toBe(0);

        const readerF1 = f1.streamingFrameId;
        const readerF2 = f2.streamingFrameId;
        expect(f2.handover.inFlightFrameIds).toEqual([readerF1, readerF2]);
        expect(f2.handover.completedFrameWatermark).toBeLessThan(readerF1);

        // 3. While F1 and F2 are BOTH in flight: evict Page B(1) on Asset A!
        // Also capture an old same-generation request handle before eviction/cancellation for late-token test!
        expect(streaming.evictPage(handleA, 1)).toBe(true);
        const handoverAfterEvict = streaming.getHandoverAndBudgetDiagnostics();
        const slot1WhileInFlight = handoverAfterEvict.physicalSlots[slotOfPageB];
        expect(slot1WhileInFlight?.state).toBe('retiring');
        expect(slot1WhileInFlight?.lastReaderFrame).toBe(readerF2);
        expect(slot1WhileInFlight?.retiredAtFrame).toBe(readerF2);

        // Asset B attempting to claim a slot BEFORE F1/F2 finish MUST be denied (slot 1 is still retiring!)
        const prematureB = streaming.requestPage(handleB, 0, { maxRetries: 0 });
        expect(await prematureB.confirmed).toBe(false);
        expect(streaming.getAssetDiagnostics(handleB)?.pages[0]?.lastError).toBe(
          'residency-slot-allocation-failed',
        );

        // Submit new Frame F3 while F1 & F2 are STILL in flight:
        // - Asset A transitions cleanly to coarse Root R (4 triangles),
        // - Old fine mesh (@g3, 384 triangles) remains alive in retiringMeshes pinned until readerF2!
        const f3Coarse = await submitAndCaptureFrame();
        expect(f3Coarse.objA?.cost.submittedTriangles).toBe(4);
        expect(f3Coarse.objA?.cost.visiblePixels ?? 0).toBeGreaterThan(200);
        expect(f3Coarse.colorRgbSum).not.toBe(f1.colorRgbSum);
        expect(f3Coarse.handover.retiringMeshes).toHaveLength(1);
        expect(f3Coarse.handover.retiringMeshes[0]?.meshKey).toBe(bindF2A?.kernelMeshKey);
        expect(f3Coarse.handover.retiringMeshes[0]?.lastReaderFrame).toBe(readerF2);

        // 4. Out-of-order completion: F2 finishes BEFORE F1 -> contiguous watermark MUST NOT advance or free slot 1 / @g3!
        heldCompletionGates.get(readerF2)?.release();
        heldCompletionGates.delete(readerF2);
        await new Promise((r) => setTimeout(r, 10));
        const afterOutOfOrderF2 = streaming.getHandoverAndBudgetDiagnostics();
        expect(afterOutOfOrderF2.outOfOrderCompletedFrameIds).toContain(readerF2);
        expect(afterOutOfOrderF2.completedFrameWatermark).toBeLessThan(readerF1);
        expect(afterOutOfOrderF2.retiringMeshes).toHaveLength(1);
        expect(afterOutOfOrderF2.physicalSlots[slotOfPageB]?.state).toBe('retiring');

        // Now F1 finishes -> contiguous watermark advances straight through F1 -> F2 (`lastReaderFrame`)!
        // Both retired fine mesh @g3 AND physical slot 1 are reclaimed at exact watermark === readerF2!
        heldCompletionGates.get(readerF1)?.release();
        heldCompletionGates.delete(readerF1);
        await new Promise((r) => setTimeout(r, 10));
        const afterLastReaderDone = streaming.getHandoverAndBudgetDiagnostics();
        expect(afterLastReaderDone.completedFrameWatermark).toBe(readerF2);
        expect(afterLastReaderDone.retiringMeshes).toHaveLength(0);
        expect(afterLastReaderDone.physicalSlots[slotOfPageB]?.state).toBe('free');
        const meshReclaimEvt = afterLastReaderDone.reclaimedMeshHistory.find(
          (e) => e.meshKey === bindF2A?.kernelMeshKey,
        );
        const slotReclaimEvt = afterLastReaderDone.reclaimedSlotHistory.find(
          (e) => e.slotId === slotOfPageB && e.prevPageId === 1,
        );
        expect(meshReclaimEvt?.lastReaderFrame).toBe(readerF2);
        expect(meshReclaimEvt?.reclaimedAtFrame).toBe(readerF2);
        expect(slotReclaimEvt?.lastReaderFrame).toBe(readerF2);
        expect(slotReclaimEvt?.reclaimedAtFrame).toBe(readerF2);

        // Release F3 and disable frame hold for subsequent steps
        holdCompletionReceipts = false;
        for (const g of heldCompletionGates.values()) g.release();
        heldCompletionGates.clear();
        await new Promise((r) => setTimeout(r, 10));

        // 5. Same-slot reuse: Asset B requests its page 0 and claims THAT EXACT physical slot 1!
        expect(await streaming.requestPage(handleB, 0).confirmed).toBe(true);
        expect(streaming.getAssetDiagnostics(handleB)?.pages[0]?.physicalSlotId).toBe(slotOfPageB);
        const f4SlotReused = await submitAndCaptureFrame();
        expect(f4SlotReused.objA?.cost.submittedTriangles).toBe(4);
        expect(f4SlotReused.objB?.cost.submittedTriangles).toBe(128);

        // 6. Late C request, same-generation old token, and late/duplicate completion callbacks arrive -> ALL rejected!
        expect(streaming.evictPage(handleA, 2)).toBe(true); // free slot 2 so late C race can run
        pauseLateCGate = createFrameGate();
        const oldSameGenCHandle = streaming.requestPage(handleA, 2);
        await Promise.resolve();
        expect(streaming.cancelPageRequest(handleA, 2)).toBe(true);
        const oldGate = pauseLateCGate;
        pauseLateCGate = createFrameGate();
        const newerSameGenCHandle = streaming.requestPage(handleA, 2);
        // Late old C wakes up + old same-generation token tries to cancel newer C -> both rejected!
        oldGate.release();
        expect(await oldSameGenCHandle.confirmed).toBe(false);
        expect(oldSameGenCHandle.cancel()).toBe(false);
        expect(streaming.getAssetDiagnostics(handleA)?.pages[2]?.stage).toBe('reading');
        // Cleanly cancel newer C as well so Asset A stays coarse
        expect(newerSameGenCHandle.cancel()).toBe(true);
        pauseLateCGate.release();
        pauseLateCGate = undefined;
        expect(await newerSameGenCHandle.confirmed).toBe(false);

        // Late / duplicate frame completion callback for already-completed F1 & wrong epoch -> rejected!
        const dupComplete = streaming.completeSubmittedFrame(readerF1, streaming.getDeviceEpoch());
        const wrongEpochComplete = streaming.completeSubmittedFrame(
          f4SlotReused.streamingFrameId,
          streaming.getDeviceEpoch() + 99,
        );
        expect(dupComplete.accepted).toBe(false);
        expect(wrongEpochComplete.accepted).toBe(false);

        const f5AfterLateNoise = await submitAndCaptureFrame();
        expect(f5AfterLateNoise.objA?.cost.submittedTriangles).toBe(4);
        expect(f5AfterLateNoise.objB?.cost.submittedTriangles).toBe(128);
        expect(streaming.getAssetDiagnostics(handleB)?.pages[0]?.physicalSlotId).toBe(slotOfPageB);

        // 7a. Corrupt root-pack replacement via ECS AssetRegistry.update -> preserves Asset B fine @g... drawable!
        const corruptRootBytes = pkgB.rootPackBytes.slice();
        corruptRootBytes[0] = 0xff;
        assets.update(handleB, { clusterLodRootPack: corruptRootBytes }).unwrap();
        const f6AfterFailedReplace = await submitAndCaptureFrame();
        expect(f6AfterFailedReplace.objB?.cost.submittedTriangles).toBe(128);
        expect(f6AfterFailedReplace.objB?.cost.visiblePixels ?? 0).toBeGreaterThan(200);

        // 7b. Formal regression for VALID root-pack cluster-table registration failure (registerMeshClusterLod single-shot rejection):
        //     Candidate @g fails registration -> partial mesh is rolled back, prior fine @g (128 tris) stays intact & drawable,
        //     and the very next frame automatically retries and admits the new valid Root R (4 tris)!
        const sceneSourceRef = (
          streaming as unknown as {
            readonly source: {
              ensureMesh: (input: { readonly key: string }) => {
                readonly ok: boolean;
                readonly value?: unknown;
                readonly error?: unknown;
              };
              registerMeshClusterLod: (
                k: string,
                t: unknown,
              ) => { readonly ok: boolean; readonly reason?: string; readonly detail?: string };
            };
          }
        ).source;
        const verifyObjectBPixelsIntact = (
          pre: Awaited<ReturnType<typeof submitAndCaptureFrame>>,
          post: Awaited<ReturnType<typeof submitAndCaptureFrame>>,
        ) => {
          const preIdB = pre.objB?.drawRecords[0]?.objectId ?? -1;
          const postIdB = post.objB?.drawRecords[0]?.objectId ?? -1;
          expect(preIdB).toBeGreaterThan(0);
          expect(postIdB).toBe(preIdB);
          const rowBytes = Math.floor(pre.routingRgba.byteLength / height);
          const preDv = new DataView(pre.routingRgba.buffer, pre.routingRgba.byteOffset);
          const postDv = new DataView(post.routingRgba.buffer, post.routingRgba.byteOffset);
          const colorStride = Math.floor(pre.colorPixels.byteLength / height);
          let matched = 0;
          let lost = 0;
          let becameSky = 0;
          let changed = 0;
          let outsideChanged = 0;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const p = y * colorStride + x * 4;
              const diff = Math.max(
                Math.abs((pre.colorPixels[p] ?? 0) - (post.colorPixels[p] ?? 0)),
                Math.abs((pre.colorPixels[p + 1] ?? 0) - (post.colorPixels[p + 1] ?? 0)),
                Math.abs((pre.colorPixels[p + 2] ?? 0) - (post.colorPixels[p + 2] ?? 0)),
              );
              const id0 = preDv.getUint32(y * rowBytes + x * 16, true);
              const id1 = postDv.getUint32(y * rowBytes + x * 16, true);
              if (id0 !== preIdB) {
                if (diff > 1) outsideChanged += 1;
                continue;
              }
              matched += 1;
              if (id1 !== postIdB) lost += 1;
              if (id1 === 0) becameSky += 1;
              if (diff > 1) changed += 1;
            }
          }
          expect(matched).toBe(621);
          expect(lost).toBe(0);
          expect(becameSky).toBe(0);
          expect(changed).toBe(0);
          expect(outsideChanged).toBe(0);
        };

        // 7b & R13/R16:
        //   (i) Under tightBudget = live + 1 (9,457 B vs 9,456 B live) where simultaneous prev + next
        //       cannot fit, publication MUST defer safely without destroying `@g5` (0 lost pixels out
        //       of 621, 0 sky holes, activeVersionedAssets === 2, peak <= 9,457 B).
        //   (ii) Under atomic handover budget (live + root candidate bytes), BOTH consecutive
        //       ensureMesh failures (2x in a row) AND consecutive registerMeshClusterLod failures
        //       (2x in a row) MUST leave `@g5` untouched & drawable (621/621 pixels, 0 sky holes,
        //       activeVersionedAssets === 2, peak <= budget), then recovery retry admits new Root R!
        const dBeforeTight = streaming.getHandoverAndBudgetDiagnostics();
        const tightBudget = dBeforeTight.publisherStats.currentSimultaneousLiveGpuBytes + 1;
        const deferBeforeTight = dBeforeTight.publisherStats.budgetDeferredPublications;
        const prevBActiveKey = streaming.resolveActiveMeshKey(Number(handleB));
        streaming.setGpuBudgetBytes(tightBudget);

        assets.update(handleB, { clusterLodRootPack: pkgB.rootPackBytes.slice() }).unwrap();
        const f6TightDeferred = await submitAndCaptureFrame();
        expect(f6TightDeferred.handover.publisherStats.budgetDeferredPublications).toBeGreaterThan(
          deferBeforeTight,
        );
        expect(streaming.resolveActiveMeshKey(Number(handleB))).toBe(prevBActiveKey);
        expect(f6TightDeferred.handover.publisherStats.activeVersionedAssets).toBe(2);
        expect(f6TightDeferred.objB?.cost.submittedTriangles).toBe(128);
        expect(
          f6TightDeferred.handover.publisherStats.currentSimultaneousLiveGpuBytes,
        ).toBeLessThanOrEqual(tightBudget);
        expect(f6TightDeferred.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        verifyObjectBPixelsIntact(f6AfterFailedReplace, f6TightDeferred);

        // Now provide atomic handover headroom (live + root footprint) and inject CONSECUTIVE failures:
        const assetADiag = streaming.getAssetDiagnostics(handleA);
        const atomicHandoverBudget =
          dBeforeTight.publisherStats.currentSimultaneousLiveGpuBytes +
          Math.max(4096, (assetADiag?.activeConsumerTotalGpuBytes ?? 2048) + 1024);
        streaming.setGpuBudgetBytes(atomicHandoverBudget);

        const origEnsureMesh = sceneSourceRef.ensureMesh;
        const origRegisterClod = sceneSourceRef.registerMeshClusterLod;
        const rejectedEnsureKeys: string[] = [];
        sceneSourceRef.ensureMesh = function (input: { readonly key: string }) {
          if (
            rejectedEnsureKeys.length < 2 &&
            input.key.startsWith(`clstream:${Number(handleB)}@`)
          ) {
            rejectedEnsureKeys.push(input.key);
            return {
              ok: false,
              error: {
                code: 'kernel-backend-runtime-error',
                scope: 'injected-consecutive-ensureMesh-failure',
                expected: 'candidate mesh creation',
                actual: `consecutive ensureMesh rejection #${rejectedEnsureKeys.length}`,
                message: `consecutive ensureMesh rejection #${rejectedEnsureKeys.length}`,
              },
            };
          }
          return origEnsureMesh.call(this, input);
        };
        try {
          const f6EnsureFail1 = await submitAndCaptureFrame();
          const f6EnsureFail2 = await submitAndCaptureFrame();
          expect(rejectedEnsureKeys.length).toBe(2);
          for (const failFrame of [f6EnsureFail1, f6EnsureFail2]) {
            expect(streaming.resolveActiveMeshKey(Number(handleB))).toBe(prevBActiveKey);
            expect(failFrame.handover.publisherStats.activeVersionedAssets).toBe(2);
            expect(failFrame.objB?.cost.submittedTriangles).toBe(128);
            expect(
              failFrame.handover.publisherStats.currentSimultaneousLiveGpuBytes,
            ).toBeLessThanOrEqual(atomicHandoverBudget);
            expect(failFrame.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
            verifyObjectBPixelsIntact(f6AfterFailedReplace, failFrame);
          }
        } finally {
          sceneSourceRef.ensureMesh = origEnsureMesh;
        }

        const rejectedRegKeys: string[] = [];
        sceneSourceRef.registerMeshClusterLod = function (k: string, t: unknown) {
          if (rejectedRegKeys.length < 2 && k.startsWith(`clstream:${Number(handleB)}@`)) {
            rejectedRegKeys.push(k);
            return {
              ok: false,
              reason: 'injected-consecutive-root-registration-failure',
              detail: `consecutive cluster table rejection #${rejectedRegKeys.length}`,
            };
          }
          return origRegisterClod.call(this, k, t);
        };
        try {
          const f6RegFail1 = await submitAndCaptureFrame();
          const f6RegFail2 = await submitAndCaptureFrame();
          expect(rejectedRegKeys.length).toBe(2);
          for (const failFrame of [f6RegFail1, f6RegFail2]) {
            expect(streaming.resolveActiveMeshKey(Number(handleB))).toBe(prevBActiveKey);
            expect(failFrame.handover.publisherStats.activeVersionedAssets).toBe(2);
            expect(failFrame.objB?.cost.submittedTriangles).toBe(128);
            expect(
              failFrame.handover.publisherStats.currentSimultaneousLiveGpuBytes,
            ).toBeLessThanOrEqual(atomicHandoverBudget);
            expect(failFrame.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
            verifyObjectBPixelsIntact(f6AfterFailedReplace, failFrame);
          }
        } finally {
          sceneSourceRef.registerMeshClusterLod = origRegisterClod;
        }

        // Next frame automatically retries unapplied AssetRegistry revision -> admits new Root R (4 tris)
        // and reclaims old fine mesh so live bytes drop strictly below tightBudget!
        const f6ValidReplaceRoot = await submitAndCaptureFrame();
        expect(f6ValidReplaceRoot.objB?.cost.submittedTriangles).toBe(4);
        expect(
          f6ValidReplaceRoot.handover.publisherStats.currentSimultaneousLiveGpuBytes,
        ).toBeLessThan(dBeforeTight.publisherStats.currentSimultaneousLiveGpuBytes);
        streaming.setGpuBudgetBytes(undefined);
        expect(await streaming.requestPage(handleB, 0).confirmed).toBe(true);
        const f6ValidReplaceFine = await submitAndCaptureFrame();
        expect(f6ValidReplaceFine.objB?.cost.submittedTriangles).toBe(128);

        // 8. Tight GPU peak budget (R8 pre-allocation gate) -> rejects over-budget page uploads BEFORE creating GPU buffers!
        streaming.setActivePhysicalSlotLimit(undefined);
        const currentConsumerTotal =
          streaming.getHandoverAndBudgetDiagnostics().publisherStats.activeConsumerTotalGpuBytes;
        streaming.setGpuBudgetBytes(currentConsumerTotal + 512);
        expect(await streaming.requestPage(handleA, 1).uploaded).toBe(false);
        expect(await streaming.requestPage(handleA, 2).confirmed).toBe(false);
        const f7OverBudget = await submitAndCaptureFrame();
        expect(f7OverBudget.objA?.cost.submittedTriangles).toBe(4); // Coarse Root R preserved, zero GPU staging buffer allocated!
        expect(f7OverBudget.handover.publisherStats.totalUploadStagingBytes).toBe(0);

        // Lift budget and re-request pages 1 & 2 -> Asset A refines to 384 triangles and replaced Asset B stays 128 triangles!
        streaming.setGpuBudgetBytes(undefined);
        expect(await streaming.requestPage(handleA, 1).confirmed).toBe(true);
        expect(await streaming.requestPage(handleA, 2).confirmed).toBe(true);
        const f8RefinedBoth = await submitAndCaptureFrame();
        expect(f8RefinedBoth.objA?.cost.submittedTriangles).toBe(384);
        expect(f8RefinedBoth.objB?.cost.submittedTriangles).toBe(128);

        // 9. Device-loss simulation (`recoverDeviceRootFirst`):
        //    - Bumps deviceEpoch, settles in-flight waiters false,
        //    - First recovered frame MUST render resident Root Pack R (4 tris each) even if a page
        //      request finishes before that first recovered frame submits!
        const preLossEpoch = streaming.getDeviceEpoch();
        expect(streaming.recoverDeviceRootFirst().ok).toBe(true);
        expect(streaming.getDeviceEpoch()).toBe(preLossEpoch + 1);
        expect(
          streaming.completeSubmittedFrame(f8RefinedBoth.streamingFrameId, preLossEpoch).accepted,
        ).toBe(false);

        // Pre-upload Asset B's single detail page BEFORE the first post-recovery frame renders!
        expect(await streaming.requestPage(handleB, 0).confirmed).toBe(true);

        // First recovered frame MUST still show resident Root Pack R first (4 tris on BOTH A and B)!
        const f9FirstRecoveredRoot = await submitAndCaptureFrame();
        expect(f9FirstRecoveredRoot.objA?.cost.submittedTriangles).toBe(4);
        expect(f9FirstRecoveredRoot.objB?.cost.submittedTriangles).toBe(4);
        expect(f9FirstRecoveredRoot.handover.firstRecoveredRootFrameId).toBe(
          f9FirstRecoveredRoot.streamingFrameId,
        );

        // Subsequent frame after root-first frame is now permitted to refine Asset B to 128 tris!
        const f10PostRecoveryRefined = await submitAndCaptureFrame();
        expect(f10PostRecoveryRefined.objB?.cost.submittedTriangles).toBe(128);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

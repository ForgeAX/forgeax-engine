import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import { buildClusterLodStreamingPackage, decodeClusterLodRootPack } from '@forgeax/engine-pack';
import {
  decodeGeometryRoutingPixelReadback,
  validateSceneGeometryInventory,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Name, propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { clusterLodStreamingPlugin } from '../../cluster-lod/plugin';
import { Camera, perspective } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

function createStubRootOnlyMeshAsset(rootPackBytes: Uint8Array): MeshAsset {
  const rootPack = decodeClusterLodRootPack(rootPackBytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const vBytes = rootPack.rootVertexBytes.slice();
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(vBytes.buffer, vBytes.byteOffset, vBytes.byteLength / 4),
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
    geometryProvenance: {
      assetLabel: 's02_bridge_span',
      category: 'arch',
      sourceDownloadKey: 's02_bridge_span.fxcr',
    },
  };
}

describe.skipIf(SKIP_DAWN)(
  'VG07 S02 root-only startup and 3-page wait streaming with moving train',
  () => {
    it('boots from FXCR root pack without full .clod, holds coarse span across B+A arrival & C request-pause / retry-x2 / upload-pending-confirm, switches atomically on C confirm with zero co-depth overdraw, falls back cleanly on B eviction, and fails closed on coarse+fine duplicate overlap', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin(), clusterLodStreamingPlugin],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const bridgeRaw = createCurvedIrregularBridgeMesh({
          length: 42,
          width: 6,
          archHeight: 4.0,
          curveAmplitude: 2.2,
          reliefAmplitude: 0.25,
          spanSegments: 96,
          crossSegments: 18,
        });
        const builtBridge = buildClusterLod(bridgeRaw, {
          sourceKey: 's02-single-span-bridge',
          targetClusterTriangles: 32,
          maxClusterTriangles: 64,
        });
        expect(builtBridge.ok).toBe(true);
        if (!builtBridge.ok) return;

        const fullAsset = builtBridge.value.asset;
        const pkg = buildClusterLodStreamingPackage(fullAsset, {
          generation: 1,
          targetDetailPages: 3,
          partitionOrder: 'spatial-x',
        });
        expect(pkg.detailPageBlobs.length).toBe(3);
        const topGroupIdx = pkg.rootPack.groupCount - 1;
        expect(pkg.rootPack.groupRequiredPages[topGroupIdx]).toEqual([0, 1, 2]);
        expect(pkg.rootPackBytes.byteLength).toBeLessThan(builtBridge.value.bytes.byteLength / 4);

        // Register ONLY the Root Pack (FXCR) -- zero full .clod bytes attached!
        const bridgeHandle = assets.create(createStubRootOnlyMeshAsset(pkg.rootPackBytes)).unwrap();
        const trainMesh = assets
          .create({
            ...createBoxGeometry(3.6, 1.8, 1.6).unwrap(),
            geometryProvenance: {
              assetLabel: 'moving_train',
              category: 'rail',
              downloadedSourceBytes: 4096,
              decodedOrGeneratedBytes: 4096,
              ordinaryReason: 'ordinary-moving-train-car',
            },
          })
          .unwrap();

        const bridgeMat = assets
          .create(Materials.standard({ baseColor: [0.68, 0.63, 0.57, 1], roughness: 0.8 }))
          .unwrap();
        const trainMat = assets
          .create(Materials.standard({ baseColor: [0.82, 0.22, 0.18, 1], roughness: 0.4 }))
          .unwrap();

        const bridgeEntity = world
          .spawn(
            { component: Name, data: { value: 'single-span-bridge' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const trainEntity = world
          .spawn(
            { component: Name, data: { value: 'train-consist' } },
            { component: Transform, data: { pos: Float32Array.of(-14, 5.2, 0) } },
            { component: MeshFilter, data: { assetHandle: trainMesh } },
            { component: MeshRenderer, data: { materials: [trainMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const width = 192;
        const height = 128;
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(0, 8.5, 22),
                quat: Float32Array.of(-0.13, 0, 0, 0.9915),
              },
            },
            {
              component: Camera,
              data: perspective({
                fov: Math.PI / 3,
                aspect: width / height,
                near: 0.2,
                far: 300,
              }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.55, -0.72, -0.42]),
              color: new Float32Array([1, 0.97, 0.92]),
              intensity: 3.2,
              castShadow: true,
            },
          })
          .unwrap();

        let frameSeq = 0;
        let ticketSeq = 9200;

        const stepTrainAndInspect = async (trainX: number) => {
          frameSeq += 1;
          const routingTicket = ++ticketSeq;
          world.set(trainEntity, Transform, { pos: Float32Array.of(trainX, 5.2, 0) }).unwrap();
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: false,
              clusterLod: { enabled: true, targetPixelsPerEdge: 0.75 },
              geometryRoutingReadbackTicketId: routingTicket,
            })
            .unwrap();
          const receiptKey = {
            frameId: frameSeq,
            deviceGeneration: 1,
            graphGeneration: 1,
          };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const rb = (await host.readbackTicket(routingTicket)).unwrap();
          await host.resolveReceiptGeometryRoutingObservation({
            ...receiptKey,
            routingPixels: decodeGeometryRoutingPixelReadback(rb.pixels, rb.width, rb.height),
          });
          await kernel.onSubmittedWorkDone();
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          const bridgeObj = inv.objects.find(
            (o) => o.objectKey === `entity:${Number(bridgeEntity)}`,
          );
          const diag = host.ecsSource.clusterLodStreaming.getAssetDiagnostics(bridgeHandle);
          return { inv, bridgeObj, diag };
        };

        // 1. Frame 1: Root-only startup (0 detail page requests!)
        const f1 = await stepTrainAndInspect(-14);
        expect(f1.diag).toBeDefined();
        expect(f1.diag?.publishedGeneration).toBe(1);
        expect(f1.diag?.residentPageIds).toEqual([]);
        expect(f1.diag?.totalDownloadedSourceBytes).toBe(pkg.rootPackBytes.byteLength);
        expect(f1.bridgeObj?.actualPath).toBe('cluster-lod-gbuffer');
        const rootTris = Math.floor(pkg.rootPack.rootIndexCount / 3);
        const rootGpuBytes = f1.bridgeObj?.gpuAllocatedBytes ?? 0;
        expect(f1.bridgeObj?.cost.submittedTriangles).toBe(rootTris);
        expect(f1.bridgeObj?.cost.visiblePixels ?? 0).toBeGreaterThan(800);
        expect(f1.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(f1.inv.visiblePixels.mainPassOmittedPixels).toBe(0);
        expect(f1.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f1.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // Configure controlled transport fetcher for Pages A(0), B(1), C(2)
        const streaming = host.ecsSource.clusterLodStreaming;
        const networkLog: { pageId: number; attempt: number; outcome: string }[] = [];
        let releasePausedC!: () => void;
        const pausedCGate = new Promise<void>((r) => {
          releasePausedC = r;
        });
        let cMode: 'pause' | 'fail-transfer-then-corrupt-then-ok' | 'ok' = 'pause';
        let cFailPhase = 0;

        streaming.registerPageFetcher(bridgeHandle, async (ctx) => {
          const cleanBytes = pkg.detailPageBlobs[ctx.pageId];
          if (cleanBytes === undefined) throw new Error(`unknown page ${ctx.pageId}`);
          if (ctx.pageId === 2 && cMode === 'pause') {
            networkLog.push({ pageId: 2, attempt: ctx.attempt, outcome: 'paused-in-flight' });
            await Promise.race([
              pausedCGate,
              new Promise<void>((_, rej) =>
                ctx.signal.addEventListener('abort', () => rej(new Error('aborted')), {
                  once: true,
                }),
              ),
            ]);
          }
          if (ctx.pageId === 2 && cMode === 'fail-transfer-then-corrupt-then-ok') {
            cFailPhase += 1;
            if (cFailPhase === 1) {
              networkLog.push({ pageId: 2, attempt: ctx.attempt, outcome: 'http-500-error' });
              throw new Error('simulated-http-500-transfer-failure');
            }
            if (cFailPhase === 2) {
              networkLog.push({ pageId: 2, attempt: ctx.attempt, outcome: 'corrupted-payload' });
              const bad = cleanBytes.slice();
              bad[bad.length - 1] = ((bad[bad.length - 1] ?? 0) ^ 0xff) & 0xff;
              return bad;
            }
          }
          networkLog.push({ pageId: ctx.pageId, attempt: ctx.attempt, outcome: '200-ok' });
          return cleanBytes.slice();
        });

        // 2. B (page 1) and A (page 0) arrive first; C (page 2) paused in reading (a) + cancelled
        const reqB = streaming.requestPage(bridgeHandle, 1);
        const reqA = streaming.requestPage(bridgeHandle, 0);
        expect(await reqB.confirmed).toBe(true);
        expect(await reqA.confirmed).toBe(true);

        const reqCPaused = streaming.requestPage(bridgeHandle, 2);
        await Promise.resolve();
        expect(streaming.getAssetDiagnostics(bridgeHandle)?.pages[2]?.stage).toBe('reading');

        // Train moves to x = -8 while B & A are resident and C is paused in reading!
        const f2 = await stepTrainAndInspect(-8);
        expect(f2.diag?.publishedGeneration).toBe(2);
        expect(f2.diag?.residentPageIds).toEqual([0, 1]);
        expect(f2.diag?.expandedGroupCount).toBe(0); // Whole group waits for C!
        expect(f2.bridgeObj?.cost.submittedTriangles).toBe(rootTris);
        expect(f2.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(f2.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f2.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // Cancel paused C request cleanly
        expect(reqCPaused.cancel()).toBe(true);
        releasePausedC();
        expect(await reqCPaused.confirmed).toBe(false);
        expect(streaming.getAssetDiagnostics(bridgeHandle)?.pages[2]?.cancelCount).toBe(1);

        // 3. C fails transfer once + fails checksum decode once -> auto-retries and uploads,
        //    holding publish confirmation pending (checkpoints b & c)!
        cMode = 'fail-transfer-then-corrupt-then-ok';
        streaming.setHoldPublishConfirmation(bridgeHandle, 2, true);
        const reqCRetry = streaming.requestPage(bridgeHandle, 2, {
          maxRetries: 3,
          retryDelayMs: 2,
        });
        expect(await reqCRetry.decoded).toBe(true);

        const diagBeforeConfirm = streaming.getAssetDiagnostics(bridgeHandle);
        const pageCBeforeConfirm = diagBeforeConfirm?.pages[2];
        expect(pageCBeforeConfirm?.transferFailureCount).toBe(1);
        expect(pageCBeforeConfirm?.decodeFailureCount).toBe(1);
        expect(pageCBeforeConfirm?.attemptCount).toBe(4); // 1 cancelled + 3 retry pipeline attempts
        expect(pageCBeforeConfirm?.decodedAndReserved).toBe(true);
        expect(pageCBeforeConfirm?.gpuWriteSubmitted).toBe(false);
        expect(pageCBeforeConfirm?.gpuUploadCompleted).toBe(false);
        expect(pageCBeforeConfirm?.stage).toBe('decoded-pending-confirm');
        expect(pageCBeforeConfirm?.residencyState).toBe('uploaded-pending-fence');

        // Train moves to x = -2 while C is uploaded on GPU but publish confirmation is still pending!
        const f3 = await stepTrainAndInspect(-2);
        expect(f3.diag?.publishedGeneration).toBe(2);
        expect(f3.diag?.residentPageIds).toEqual([0, 1]);
        expect(f3.diag?.expandedGroupCount).toBe(0);
        expect(f3.bridgeObj?.cost.submittedTriangles).toBe(rootTris);
        expect(f3.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(f3.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f3.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // 4. Release C publish confirmation -> atomic whole-group refinement on next frame!
        expect(streaming.confirmPagePublish(bridgeHandle, 2)).toBe(true);
        expect(await reqCRetry.confirmed).toBe(true);

        const f4 = await stepTrainAndInspect(4);
        expect(await reqCRetry.uploaded).toBe(true);
        expect(f4.diag?.pages[2]?.gpuWriteSubmitted).toBe(true);
        expect(f4.diag?.pages[2]?.gpuUploadCompleted).toBe(true);
        expect(f4.diag?.pages[2]?.firstVisibleFrameId).not.toBeNull();
        expect(f4.diag?.publishedGeneration).toBe(3);
        expect(f4.diag?.residentPageIds).toEqual([0, 1, 2]);
        expect(f4.diag?.expandedGroupCount).toBe(pkg.rootPack.groupCount);
        const fineTris = f4.bridgeObj?.cost.submittedTriangles ?? 0;
        const fineGpuBytes = f4.bridgeObj?.gpuAllocatedBytes ?? 0;
        expect(fineTris).toBeGreaterThan(rootTris * 2);
        expect(fineGpuBytes).toBeGreaterThan(rootGpuBytes * 2);
        expect(f4.bridgeObj?.objectKey).toBe(`entity:${Number(bridgeEntity)}`);
        expect(f4.bridgeObj?.resourceKey).toBe(`asset-handle:${Number(bridgeHandle)}`);
        expect(f4.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(f4.inv.visiblePixels.mainPassOmittedPixels).toBe(0);
        expect(f4.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f4.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // 5. Evict B (page 1) -> clean atomic fallback to coarse root & GPU budget drop!
        expect(streaming.evictPage(bridgeHandle, 1)).toBe(true);
        const f5 = await stepTrainAndInspect(10);
        expect(f5.diag?.publishedGeneration).toBe(4);
        expect(f5.diag?.residentPageIds).toEqual([0, 2]);
        expect(f5.diag?.expandedGroupCount).toBe(0);
        expect(f5.diag?.retiringMeshBytes).toBe(0);
        expect(f5.bridgeObj?.cost.submittedTriangles).toBe(rootTris);
        expect(f5.bridgeObj?.gpuAllocatedBytes).toBe(rootGpuBytes);
        expect(f5.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(f5.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f5.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // 6. Re-request B -> recovers full fine detail cleanly!
        const reqBRecover = streaming.requestPage(bridgeHandle, 1);
        expect(await reqBRecover.confirmed).toBe(true);
        const f6 = await stepTrainAndInspect(14);
        expect(f6.diag?.publishedGeneration).toBe(5);
        expect(f6.diag?.expandedGroupCount).toBe(pkg.rootPack.groupCount);
        expect(f6.diag?.residentPageIds).toEqual([0, 1, 2]);
        expect(f6.bridgeObj?.cost.submittedTriangles ?? 0).toBeGreaterThan(rootTris * 2);
        expect(f6.inv.visiblePixels.frontSurfaceOverdrawPixels).toBe(0);
        expect(
          validateSceneGeometryInventory(f6.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
            maxFrontSurfaceOverdrawPixels: 0,
          }).ok,
        ).toBe(true);

        // 7a. Fail-closed negative control (coarse + fine overlapping at identical transform):
        //     Both coarse root and fine mesh interleave across the front surface AND trigger co-depth overdraw (> 0)!
        const dupBridgeHandle = assets
          .create(
            createStubRootOnlyMeshAsset(
              buildClusterLodStreamingPackage(fullAsset, {
                generation: 99,
                targetDetailPages: 3,
                partitionOrder: 'spatial-x',
              }).rootPackBytes,
            ),
          )
          .unwrap();
        const dupCoarseEntity = world
          .spawn(
            { component: Name, data: { value: 'duplicate-coarse-fine-bridge-fault' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: dupBridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const fCoarseFineOverlap = await stepTrainAndInspect(14);
        const dupCoarseObj = fCoarseFineOverlap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(dupCoarseEntity)}`,
        );
        expect(fCoarseFineOverlap.bridgeObj?.cost.visiblePixels ?? 0).toBeGreaterThan(50);
        expect(dupCoarseObj?.cost.visiblePixels ?? 0).toBeGreaterThan(50);
        expect(
          fCoarseFineOverlap.inv.visiblePixels.frontSurfaceOverdrawPixels,
        ).toBeGreaterThanOrEqual(1);
        expect(fCoarseFineOverlap.inv.visiblePixels.maxPixelHitCount).toBeGreaterThanOrEqual(2);
        const coarseFineCheck = validateSceneGeometryInventory(fCoarseFineOverlap.inv, {
          requireVisiblePixels: true,
          requireMatchedReceipt: true,
          maxFrontSurfaceOverdrawPixels: 0,
        });
        expect(coarseFineCheck.ok).toBe(false);
        expect(coarseFineCheck.firstFailure?.code).toBe('co-depth-overdraw-detected');
        world.despawn(dupCoarseEntity).unwrap();

        // 7b. Fail-closed negative control (exact co-depth duplicate draw at identical transform):
        world
          .spawn(
            { component: Name, data: { value: 'duplicate-co-depth-bridge-fault' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const fDup = await stepTrainAndInspect(14);
        expect(fDup.inv.visiblePixels.frontSurfaceOverdrawPixels).toBeGreaterThan(500);
        expect(fDup.inv.visiblePixels.maxPixelHitCount).toBeGreaterThanOrEqual(2);
        const dupCheck = validateSceneGeometryInventory(fDup.inv, {
          requireVisiblePixels: true,
          requireMatchedReceipt: true,
          maxFrontSurfaceOverdrawPixels: 0,
        });
        expect(dupCheck.ok).toBe(false);
        expect(dupCheck.firstFailure?.code).toBe('co-depth-overdraw-detected');
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

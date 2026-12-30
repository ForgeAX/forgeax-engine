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
  extractRawUnpatchedRoutingHitCounts,
  verifyRawRoutingHitsAgainstReferenceMask,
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

function buildPlanarSingleLayerThreePageAsset(options?: {
  readonly omitCenterCell?: boolean;
}): ClusterLodAsset {
  const verts: number[] = [];
  const pushV = (x: number, y: number, z: number): number => {
    const idx = verts.length / 12;
    verts.push(x, y, z, 0, 1, 0, (x + 12) / 24, (z + 6) / 12, 1, 0, 0, 1);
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

  // 3 fine detail pages A[-12,-4], B[-4,+4], C[+4,+12] across z in [-6,+6]; each 8x8 quads = 128 tris (384 total)
  const xs = [-12, -4, 4, 12];
  for (let seg = 0; seg < 3; seg++) {
    const x0 = xs[seg] as number;
    const x1 = xs[seg + 1] as number;
    const first = indices.length;
    const cols = 8;
    const rows = 8;
    const grid: number[][] = [];
    for (let r = 0; r <= rows; r++) {
      const row: number[] = [];
      const z = -6 + (12 * r) / rows;
      for (let c = 0; c <= cols; c++) {
        const x = x0 + ((x1 - x0) * c) / cols;
        row.push(pushV(x, 0, z));
      }
      grid.push(row);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (
          options?.omitCenterCell === true &&
          seg === 1 &&
          (c === 3 || c === 4) &&
          (r === 3 || r === 4)
        ) {
          continue;
        }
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
      bounds: [(x0 + x1) * 0.5, 0, 0, 7.3],
    });
  }

  // Coarse root R: 2x1 quads = 4 triangles covering exact [-12,+12] x [-6,+6] single-layer plane at y=0
  const rFirst = indices.length;
  const rL0 = pushV(-12, 0, -6);
  const rM0 = pushV(0, 0, -6);
  const rR0 = pushV(12, 0, -6);
  const rL1 = pushV(-12, 0, 6);
  const rM1 = pushV(0, 0, 6);
  const rR1 = pushV(12, 0, 6);
  indices.push(rL0, rL1, rM0, rM0, rL1, rM1, rM0, rM1, rR0, rR0, rM1, rR1);
  clusters.push({
    producer: 1,
    consumer: 2,
    firstIndex: rFirst,
    indexCount: 12,
    bounds: [0, 0, 0, 13.5],
  });

  const vertF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: options?.omitCenterCell ? 'r6-planar-hole-src' : 'r6-planar-src',
    builderConfigDigest: 'r6-planar-cfg',
    boundsMin: [-12, -0.05, -6],
    boundsMax: [12, 0.05, 6],
    boundsSphere: [0, 0, 0, 13.5],
    groups: [
      {
        sphere: [0, 0, 0, 13.5],
        error: 4.0,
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

function createRootOnlyMeshAsset(rootPackBytes: Uint8Array, label: string): MeshAsset {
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
    materialSlots: [{ slotName: 'planar_surface' }],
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

function createOrdinaryPlanarPatchMesh(
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  label: string,
): MeshAsset {
  const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
  const vertices = new Float32Array([
    x0,
    0,
    z0,
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    0,
    1,
    x1,
    0,
    z0,
    0,
    1,
    0,
    1,
    0,
    1,
    0,
    0,
    1,
    x0,
    0,
    z1,
    0,
    1,
    0,
    0,
    1,
    1,
    0,
    0,
    1,
    x1,
    0,
    z1,
    0,
    1,
    0,
    1,
    1,
    1,
    0,
    0,
    1,
  ]);
  const indices = new Uint32Array([0, 2, 1, 1, 2, 3]);
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices,
    indices,
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(x0, -0.05, z0, x1, 0.05, z1),
    materialSlots: [{ slotName: 'planar_surface' }],
    submeshes: [
      {
        indexOffset: 0,
        indexCount: 6,
        vertexCount: 4,
        materialSlot: 0,
        topology: 'triangle-list',
      },
    ],
    geometryProvenance: {
      assetLabel: label,
      category: 'arch',
      ordinaryReason: 'independent-planar-reference-or-fault-patch',
    },
  };
}

/**
 * Computes the analytical reference coverage mask independently of any GPU pass or Cluster LOD data:
 * Top-down camera at (0, camY, 0) rotated -90 deg around X (`quat = [-sqrt(1/2), 0, 0, sqrt(1/2)]`)
 * maps world (x, 0, z) -> view (x, -z, -camY) -> NDC (x / halfW, -z / halfH).
 */
function buildAnalyticalTopDownReferenceMask(args: {
  readonly width: number;
  readonly height: number;
  readonly camY: number;
  readonly fovY: number;
  readonly xMin: number;
  readonly xMax: number;
  readonly zMin: number;
  readonly zMax: number;
}): Uint8Array {
  const { width, height, camY, fovY, xMin, xMax, zMin, zMax } = args;
  const halfH = camY * Math.tan(fovY * 0.5);
  const halfW = halfH * (width / height);
  const mask = new Uint8Array(width * height);
  for (let py = 0; py < height; py++) {
    const ndcY = 1.0 - ((py + 0.5) / height) * 2.0;
    const worldZ = -ndcY * halfH;
    for (let px = 0; px < width; px++) {
      const ndcX = ((px + 0.5) / width) * 2.0 - 1.0;
      const worldX = ndcX * halfW;
      if (worldX >= xMin && worldX <= xMax && worldZ >= zMin && worldZ <= zMax) {
        mask[py * width + px] = 1;
      }
    }
  }
  return mask;
}

describe.skipIf(SKIP_DAWN)(
  'VG07 R6 offscreen single-layer planar independent reference mask raw 1-hit coverage',
  () => {
    it('proves exact raw unpatched 1-hit inside and 0-hit outside independent reference mask across all 7 streaming commits and fails on the exact first bad frame for missing-patch and duplicate-patch negative controls', async () => {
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

        const width = 160;
        const height = 96;
        const camY = 20;
        const fovY = Math.PI / 3;

        const analyticalMask = buildAnalyticalTopDownReferenceMask({
          width,
          height,
          camY,
          fovY,
          xMin: -12,
          xMax: 12,
          zMin: -6,
          zMax: 6,
        });
        const expectedInsideCount = analyticalMask.reduce((acc, v) => acc + v, 0);
        expect(expectedInsideCount).toBe(5000);

        const surfaceMat = assets
          .create(Materials.standard({ baseColor: [0.72, 0.74, 0.76, 1], roughness: 0.7 }))
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(0, camY, 0),
                quat: Float32Array.of(-Math.SQRT1_2, 0, 0, Math.SQRT1_2),
              },
            },
            {
              component: Camera,
              data: perspective({
                fov: fovY,
                aspect: width / height,
                near: 0.5,
                far: 100,
              }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.1, -0.98, -0.15]),
              color: new Float32Array([1, 1, 1]),
              intensity: 2.5,
              castShadow: false,
            },
          })
          .unwrap();

        let frameSeq = 0;
        let ticketSeq = 9600;
        const renderAndReadRawHits = async (targetEntityKey: string) => {
          frameSeq += 1;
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
          const routingPixels = decodeGeometryRoutingPixelReadback(rb.pixels, rb.width, rb.height);
          await host.resolveReceiptGeometryRoutingObservation({
            ...receiptKey,
            routingPixels,
          });
          await kernel.onSubmittedWorkDone();
          const rawHits = extractRawUnpatchedRoutingHitCounts(rb.pixels, rb.width, rb.height);
          const check = verifyRawRoutingHitsAgainstReferenceMask(
            rawHits,
            analyticalMask,
            rb.width,
            rb.height,
          );
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          const obj = inv.objects.find((o) => o.objectKey === targetEntityKey);
          return { frameId: frameSeq, rawHits, check, inv, obj, routingPixels };
        };

        // 0. Cross-verify analytical reference mask against an independent unstreamed 2-triangle reference plane
        const refHandle = assets
          .create(createOrdinaryPlanarPatchMesh(-12, 12, -6, 6, 'unstreamed_reference_plane'))
          .unwrap();
        const refEntity = world
          .spawn(
            { component: Name, data: { value: 'unstreamed-reference-plane' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: refHandle } },
            { component: MeshRenderer, data: { materials: [surfaceMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const refSnap = await renderAndReadRawHits(`entity:${Number(refEntity)}`);
        expect(refSnap.check.ok).toBe(true);
        expect(refSnap.check.exactOneHitInsideMaskPixels).toBe(5000);
        expect(refSnap.check.zeroHitOutsideMaskPixels).toBe(width * height - 5000);
        world.despawn(refEntity).unwrap();

        // Build clean 3-page planar Cluster LOD streaming package (4 coarse root tris, 384 fine tris)
        const cleanDeck = buildPlanarSingleLayerThreePageAsset();
        const pkg = buildClusterLodStreamingPackage(cleanDeck, {
          generation: 1,
          targetDetailPages: 3,
        });
        expect(pkg.detailPageBlobs).toHaveLength(3);
        expect(pkg.rootPack.groupRequiredPages[0]).toEqual([0, 1, 2]);

        const deckHandle = assets
          .create(createRootOnlyMeshAsset(pkg.rootPackBytes, 'r6_planar_deck'))
          .unwrap();
        const deckEntity = world
          .spawn(
            { component: Name, data: { value: 'r6-planar-deck' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: deckHandle } },
            { component: MeshRenderer, data: { materials: [surfaceMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const deckKey = `entity:${Number(deckEntity)}`;
        const streaming = host.ecsSource.clusterLodStreaming;

        let releaseCAttempt3!: () => void;
        const cAttempt3Gate = new Promise<void>((r) => {
          releaseCAttempt3 = r;
        });
        let notifyCFailedTwice!: () => void;
        const cFailedTwiceReady = new Promise<void>((r) => {
          notifyCFailedTwice = r;
        });
        let cStep = 0;
        let cPlan: 'two-failures-then-gated-ok' | 'ok' = 'two-failures-then-gated-ok';

        streaming.registerPageFetcher(deckHandle, async (ctx) => {
          const cleanBytes = pkg.detailPageBlobs[ctx.pageId];
          if (cleanBytes === undefined) throw new Error(`missing page ${ctx.pageId}`);
          if (ctx.pageId === 2 && cPlan === 'two-failures-then-gated-ok') {
            cStep += 1;
            if (cStep === 1) {
              throw new Error('http-500:page2');
            }
            if (cStep === 2) {
              const bad = cleanBytes.slice();
              bad[bad.length - 1] = ((bad[bad.length - 1] ?? 0) ^ 0xff) & 0xff;
              return bad;
            }
            if (cStep === 3) {
              notifyCFailedTwice();
              await cAttempt3Gate;
            }
          }
          return cleanBytes.slice();
        });

        const commitLedger: {
          readonly label: string;
          readonly frameId: number;
          readonly representation: 'coarse-root' | 'fine-pages-ABC';
          readonly submittedTriangles: number;
          readonly expandedGroups: number;
          readonly residentPages: readonly number[];
          readonly exactOneInside: number;
          readonly zeroOutside: number;
        }[] = [];

        const recordVerifiedCommit = async (
          label: string,
          expectedRep: 'coarse-root' | 'fine-pages-ABC',
          expectedTriangles: number,
        ) => {
          const res = await renderAndReadRawHits(deckKey);
          const diag = streaming.getAssetDiagnostics(deckHandle);
          expect(res.check.ok).toBe(true);
          expect(res.check.exactOneHitInsideMaskPixels).toBe(5000);
          expect(res.check.zeroHitOutsideMaskPixels).toBe(width * height - 5000);
          expect(res.check.missingHoleInsideMaskPixels).toBe(0);
          expect(res.check.duplicateOverlapInsideMaskPixels).toBe(0);
          expect(res.check.unexpectedHitOutsideMaskPixels).toBe(0);
          expect(res.check.maxRawHitCount).toBe(1);
          expect(res.obj?.cost.submittedTriangles).toBe(expectedTriangles);
          const actualRep = (diag?.expandedGroupCount ?? 0) > 0 ? 'fine-pages-ABC' : 'coarse-root';
          expect(actualRep).toBe(expectedRep);
          commitLedger.push({
            label,
            frameId: res.frameId,
            representation: actualRep,
            submittedTriangles: res.obj?.cost.submittedTriangles ?? 0,
            expandedGroups: diag?.expandedGroupCount ?? 0,
            residentPages: diag?.residentPageIds ?? [],
            exactOneInside: res.check.exactOneHitInsideMaskPixels,
            zeroOutside: res.check.zeroHitOutsideMaskPixels,
          });
        };

        // 1. Root-only startup
        await recordVerifiedCommit('1-root-startup', 'coarse-root', 4);

        // 2. Pages B(1) and A(0) arrive first
        expect(await streaming.requestPage(deckHandle, 1).confirmed).toBe(true);
        expect(await streaming.requestPage(deckHandle, 0).confirmed).toBe(true);
        await recordVerifiedCommit('2-pages-B-and-A-arrived', 'coarse-root', 4);

        // 3. Page C(2) fails twice (HTTP 500 + checksum corruption) before attempt 3 proceeds
        streaming.setHoldPublishConfirmation(deckHandle, 2, true);
        const reqC = streaming.requestPage(deckHandle, 2, { maxRetries: 3, retryDelayMs: 1 });
        await cFailedTwiceReady;
        const pageCAfterTwoFails = streaming.getAssetDiagnostics(deckHandle)?.pages[2];
        expect(pageCAfterTwoFails?.transferFailureCount).toBe(1);
        expect(pageCAfterTwoFails?.decodeFailureCount).toBe(1);
        await recordVerifiedCommit('3-page-C-failed-twice', 'coarse-root', 4);

        // 4. Page C completes CPU decode & slot reservation, held in decoded-pending-confirm (gpuUploadCompleted still false!)
        releaseCAttempt3();
        expect(await reqC.decoded).toBe(true);
        expect(streaming.getAssetDiagnostics(deckHandle)?.pages[2]?.gpuUploadCompleted).toBe(false);
        expect(streaming.getAssetDiagnostics(deckHandle)?.pages[2]?.stage).toBe(
          'decoded-pending-confirm',
        );
        await recordVerifiedCommit('4-page-C-decoded-pending-confirm', 'coarse-root', 4);

        // 5. First safe submit after C confirmation -> atomic switch to 384 fine triangles & true GPU upload completion
        expect(streaming.confirmPagePublish(deckHandle, 2)).toBe(true);
        expect(await reqC.confirmed).toBe(true);
        await recordVerifiedCommit('5-first-safe-submit-after-C-confirm', 'fine-pages-ABC', 384);
        expect(await reqC.uploaded).toBe(true);
        expect(streaming.getAssetDiagnostics(deckHandle)?.pages[2]?.gpuUploadCompleted).toBe(true);

        // 6. Evict B(1) -> atomic fallback to 4 coarse root triangles
        expect(streaming.evictPage(deckHandle, 1)).toBe(true);
        await recordVerifiedCommit('6-evict-page-B', 'coarse-root', 4);

        // 7. Reload B(1) -> atomic re-refinement to 384 fine triangles
        cPlan = 'ok';
        expect(await streaming.requestPage(deckHandle, 1).confirmed).toBe(true);
        await recordVerifiedCommit('7-reload-page-B', 'fine-pages-ABC', 384);

        expect(commitLedger).toHaveLength(7);

        // Negative Control 1: Deliberately omit a small interior 2x2 quad patch in fine page B ->
        // MUST fail on the exact first bad frame with missing-hole (rawHits === 0 inside mask),
        // even though mainDepthUnmatchedPixels remains 0!
        const holeDeck = buildPlanarSingleLayerThreePageAsset({ omitCenterCell: true });
        const holePkg = buildClusterLodStreamingPackage(holeDeck, {
          generation: 2,
          targetDetailPages: 3,
        });
        const holeHandle = assets
          .create(createRootOnlyMeshAsset(holePkg.rootPackBytes, 'r6_planar_hole_fault'))
          .unwrap();
        streaming.registerPageFetcher(holeHandle, async (ctx) => {
          const b = holePkg.detailPageBlobs[ctx.pageId];
          if (b === undefined) throw new Error('missing hole page');
          return b.slice();
        });

        let firstHoleBadFrame: number | undefined;
        let detectedHoleViolationKind: string | undefined;
        let holeMainDepthUnmatched = -1;
        // Frame before fault: still clean
        const preHole = await renderAndReadRawHits(deckKey);
        expect(preHole.check.ok).toBe(true);

        // Swap entity to hole-fault asset and refine pages A, B, C -> next submit is the FIRST bad frame!
        world.set(deckEntity, MeshFilter, { assetHandle: holeHandle }).unwrap();
        const preRefineHoleRoot = await renderAndReadRawHits(deckKey);
        expect(preRefineHoleRoot.check.ok).toBe(true); // Root R of holePkg is still intact!
        expect(await streaming.requestPage(holeHandle, 0).confirmed).toBe(true);
        expect(await streaming.requestPage(holeHandle, 1).confirmed).toBe(true);
        expect(await streaming.requestPage(holeHandle, 2).confirmed).toBe(true);

        const expectedFirstHoleFrame = frameSeq + 1;
        const holeSnap = await renderAndReadRawHits(deckKey);
        if (!holeSnap.check.ok) {
          firstHoleBadFrame = holeSnap.frameId;
          detectedHoleViolationKind = holeSnap.check.firstViolation?.kind;
          holeMainDepthUnmatched = holeSnap.inv.visiblePixels.mainDepthUnmatchedPixels;
        }
        expect(firstHoleBadFrame).toBe(expectedFirstHoleFrame);
        expect(detectedHoleViolationKind).toBe('missing-hole');
        expect(holeSnap.check.missingHoleInsideMaskPixels).toBeGreaterThan(16);
        expect(holeSnap.check.firstViolation?.actualRawHits).toBe(0);
        // Demonstrates why R6 independent mask is essential: main depth & routing both missed the hole!
        expect(holeMainDepthUnmatched).toBe(0);

        // Restore clean fine deck and verify clean recovery before Negative Control 2
        world.set(deckEntity, MeshFilter, { assetHandle: deckHandle }).unwrap();
        const recoveredClean = await renderAndReadRawHits(deckKey);
        expect(recoveredClean.check.ok).toBe(true);

        // Negative Control 2: Deliberately spawn a small co-planar duplicate patch [-2, +2] x [-1.5, +1.5] ->
        // MUST fail on the exact first bad frame with duplicate-overlap (rawHits >= 2 inside mask)!
        const dupPatchHandle = assets
          .create(createOrdinaryPlanarPatchMesh(-2, 2, -1.5, 1.5, 'r6_duplicate_patch_fault'))
          .unwrap();
        const dupEntity = world
          .spawn(
            { component: Name, data: { value: 'r6-duplicate-patch' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: dupPatchHandle } },
            { component: MeshRenderer, data: { materials: [surfaceMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const expectedFirstDupFrame = frameSeq + 1;
        const dupSnap = await renderAndReadRawHits(deckKey);
        expect(dupSnap.check.ok).toBe(false);
        expect(dupSnap.frameId).toBe(expectedFirstDupFrame);
        expect(dupSnap.check.firstViolation?.kind).toBe('duplicate-overlap');
        expect(dupSnap.check.firstViolation?.actualRawHits).toBeGreaterThanOrEqual(2);
        expect(dupSnap.check.duplicateOverlapInsideMaskPixels).toBeGreaterThan(16);
        expect(dupSnap.check.maxRawHitCount).toBe(2);

        world.despawn(dupEntity).unwrap();
        const postDupClean = await renderAndReadRawHits(deckKey);
        expect(postDupClean.check.ok).toBe(true);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

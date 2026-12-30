import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import {
  buildClusterLod,
  createFlatPlaneClusterMesh,
  createTwoToneGabledHouseMesh,
} from '@forgeax/engine-import';
import {
  buildClusterLodStreamingPackage,
  type ClusterLodAsset,
  decodeClusterLodRootPack,
} from '@forgeax/engine-pack';
import type { ViewportOutputMode } from '@forgeax/engine-render-kernel';
import {
  decodeGeometryRoutingPixelReadback,
  extractRawUnpatchedRoutingHitCounts,
  validateSceneGeometryInventory,
  verifyRawRoutingHitsAgainstReferenceMask,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Name, propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { clusterLodStreamingPlugin } from '../../cluster-lod/plugin';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

function decodeFloat16(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function readPixelChannel(
  pixels: Uint8Array,
  dv: DataView,
  isF16: boolean,
  pixelIndex: number,
  channel: number,
): number {
  if (isF16) {
    const v = decodeFloat16(dv.getUint16(pixelIndex * 8 + channel * 2, true));
    return Number.isFinite(v) ? v : 0;
  }
  return (pixels[pixelIndex * 4 + channel] ?? 0) / 255;
}

function computeMaskedRgbMae(
  refPixels: Uint8Array,
  candPixels: Uint8Array,
  mask: Uint8Array,
): number {
  const refF16 = refPixels.byteLength >= mask.length * 8;
  const candF16 = candPixels.byteLength >= mask.length * 8;
  const refDv = new DataView(refPixels.buffer, refPixels.byteOffset, refPixels.byteLength);
  const candDv = new DataView(candPixels.buffer, candPixels.byteOffset, candPixels.byteLength);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if ((mask[i] ?? 0) !== 1) continue;
    sum +=
      (Math.abs(
        readPixelChannel(refPixels, refDv, refF16, i, 0) -
          readPixelChannel(candPixels, candDv, candF16, i, 0),
      ) +
        Math.abs(
          readPixelChannel(refPixels, refDv, refF16, i, 1) -
            readPixelChannel(candPixels, candDv, candF16, i, 1),
        ) +
        Math.abs(
          readPixelChannel(refPixels, refDv, refF16, i, 2) -
            readPixelChannel(candPixels, candDv, candF16, i, 2),
        )) /
      3;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

function maxRgbDelta(a: Uint8Array, b: Uint8Array, p: number, totalPixels: number): number {
  const aF16 = a.byteLength >= totalPixels * 8;
  const bF16 = b.byteLength >= totalPixels * 8;
  const aDv = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const bDv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Math.max(
    Math.abs(readPixelChannel(a, aDv, aF16, p, 0) - readPixelChannel(b, bDv, bF16, p, 0)),
    Math.abs(readPixelChannel(a, aDv, aF16, p, 1) - readPixelChannel(b, bDv, bF16, p, 1)),
    Math.abs(readPixelChannel(a, aDv, aF16, p, 2) - readPixelChannel(b, bDv, bF16, p, 2)),
  );
}

function classifyInteriorSeamHoles(
  rawHits: Uint8Array,
  refMask: Uint8Array,
  width: number,
  height: number,
  radius = 2,
): number {
  let interior = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if ((refMask[p] ?? 0) !== 1 || (rawHits[p] ?? 0) !== 0) continue;
      let nearEdge = false;
      for (let dy = -radius; dy <= radius && !nearEdge; dy++) {
        const ny = y + dy;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx;
          if (
            nx < 0 ||
            ny < 0 ||
            nx >= width ||
            ny >= height ||
            (refMask[ny * width + nx] ?? 0) === 0
          ) {
            nearEdge = true;
            break;
          }
        }
      }
      if (!nearEdge) interior += 1;
    }
  }
  return interior;
}

function buildHouseMaskFromRawHits(rawHits: Uint32Array, count: number): Uint8Array {
  const mask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if ((rawHits[i] ?? 0) === 1) mask[i] = 1;
  }
  return mask;
}

function buildShadowReceiverMask(
  houseMask: Uint8Array,
  offPixels: Uint8Array,
  onPixels: Uint8Array,
  count: number,
): { readonly shadowMask: Uint8Array; readonly shadowCount: number } {
  const shadowMask = new Uint8Array(count);
  let shadowCount = 0;
  for (let i = 0; i < count; i++) {
    if ((houseMask[i] ?? 0) === 0 && maxRgbDelta(offPixels, onPixels, i, count) > 0.04) {
      shadowMask[i] = 1;
      shadowCount += 1;
    }
  }
  return { shadowMask, shadowCount };
}

function countMissingShadowPixels(
  shadowMask: Uint8Array,
  offPixels: Uint8Array,
  onPixels: Uint8Array,
  count: number,
): number {
  let missing = 0;
  for (let i = 0; i < count; i++) {
    if ((shadowMask[i] ?? 0) === 1 && maxRgbDelta(offPixels, onPixels, i, count) < 0.01) {
      missing += 1;
    }
  }
  return missing;
}

function splitLeftRightMasks(
  houseMask: Uint8Array,
  width: number,
  height: number,
): { readonly leftMask: Uint8Array; readonly rightMask: Uint8Array } {
  const leftMask = new Uint8Array(width * height);
  const rightMask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if ((houseMask[idx] ?? 0) !== 1) continue;
      if (x < width * 0.48) leftMask[idx] = 1;
      if (x > width * 0.52) rightMask[idx] = 1;
    }
  }
  return { leftMask, rightMask };
}

function buildThreeSlotDynamicRanges(
  clusters: ClusterLodAsset['clusters'],
): readonly (readonly { materialIndex: number; firstTriangle: number; triangleCount: number }[])[] {
  return clusters.map((cl) => {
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
}

describe.skipIf(SKIP_DAWN)(
  'VG07 R12 streamed multi-material Cluster LOD real-GPU regression (no full .clod original) [dawn-metal-gpu]',
  () => {
    it('preserves multi-material sections across root-only startup, missing-1-page, out-of-order B/A/C arrival, eviction, reload, non-zero batch indices, slot swaps, single-instance overflow, GBuffer/VB, and side-lit shadow (0 missing roof pixels)', async () => {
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

        const width = 192;
        const height = 128;
        const ordinaryHouse = createTwoToneGabledHouseMesh({
          gridSegments: 16,
          halfWidth: 1.5,
          halfLength: 1.4,
          eaveHeight: 1.8,
          ridgeHeight: 3.1,
        });
        const built = buildClusterLod(ordinaryHouse, {
          sourceKey: 'r12-dawn/streamed-two-tone-house',
          maxClusterTriangles: 64,
          minClusterTriangles: 32,
          minGroupClusters: 3,
          maxGroupClusters: 6,
        }).unwrap();
        const pack = buildClusterLodStreamingPackage(built.asset, {
          generation: 1,
          targetDetailPages: 3,
        });
        const root = decodeClusterLodRootPack(pack.rootPackBytes).unwrap();
        expect(root.rootFallbackSubmeshes?.length).toBe(2);

        // Streamed root-only mesh asset WITHOUT full .clod original (`clusterLod: undefined`)
        const layout = deriveVertexLayoutProjectionFromMask(15).unwrap();
        const streamedHouseAsset: MeshAsset = {
          kind: 'mesh',
          materialSlots: ordinaryHouse.materialSlots,
          geometryProvenance: {
            assetLabel: 'streamed_two_tone_house_root',
            category: 'building',
          },
          attributes: meshAttributeLayout(layout),
          attributeStorage: 'interleaved',
          vertices: new Float32Array(root.rootVertexBytes.slice().buffer),
          indices: (root.rootFallbackIndices ?? root.rootIndices).slice(),
          clusterLodRootPack: pack.rootPackBytes,
          clusterLod: undefined,
          aabb: Float32Array.of(...root.boundsMin, ...root.boundsMax),
          submeshes: (root.rootFallbackSubmeshes ?? []).map((s) => ({
            indexOffset: s.firstIndex,
            indexCount: s.indexCount,
            materialSlot: s.materialSlot,
            topology: 'triangle-list' as const,
            vertexCount: root.rootVertexCount,
          })),
        };

        const pedestalBase = createFlatPlaneClusterMesh(12, 12);
        const pedestalBuilt = buildClusterLod(pedestalBase, {
          sourceKey: 'r12-dawn/preceding-pedestal',
          maxClusterTriangles: 32,
          minClusterTriangles: 12,
          minGroupClusters: 2,
          maxGroupClusters: 4,
        }).unwrap();
        const clusteredPedestal: MeshAsset = {
          ...pedestalBase,
          clusterLod: pedestalBuilt.bytes,
          geometryProvenance: {
            assetLabel: 'preceding_pedestal',
            category: 'arch',
          },
        };
        const ordinaryPedestal: MeshAsset = {
          ...pedestalBase,
          geometryProvenance: {
            assetLabel: 'preceding_pedestal_ordinary',
            category: 'arch',
            ordinaryReason: 'r12-ordinary-reference-pedestal',
          },
        };
        const groundPlane: MeshAsset = {
          ...createBoxGeometry(22, 0.2, 18).unwrap(),
          geometryProvenance: {
            assetLabel: 'shadow_receiver_ground',
            category: 'terrain',
            ordinaryReason: 'r12-ordinary-ground-receiver',
          },
        };

        const redWallMat = assets
          .create(Materials.standard({ baseColor: [0.88, 0.18, 0.16, 1], roughness: 0.72 }))
          .unwrap();
        const blueRoofMat = assets
          .create(Materials.standard({ baseColor: [0.14, 0.34, 0.92, 1], roughness: 0.58 }))
          .unwrap();
        const goldMat = assets
          .create(Materials.standard({ baseColor: [0.92, 0.78, 0.18, 1], roughness: 0.42 }))
          .unwrap();
        const groundMat = assets
          .create(Materials.standard({ baseColor: [0.76, 0.78, 0.8, 1], roughness: 0.9 }))
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(0, 3.8, 8.6),
                quat: Float32Array.of(-0.145, 0, 0, 0.98943),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3.4, aspect: width / height, near: 0.3, far: 80 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        const sideDir = Float32Array.of(0.67, -0.64, 0.37);
        const dirLight = world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: sideDir,
              color: Float32Array.of(1, 0.98, 0.95),
              intensity: 3.5,
              castShadow: true,
            },
          })
          .unwrap();

        const groundHandle = assets.create(groundPlane).unwrap();
        const pedOrdHandle = assets.create(ordinaryPedestal).unwrap();
        const pedClodHandle = assets.create(clusteredPedestal).unwrap();
        const houseOrdHandle = assets.create(ordinaryHouse).unwrap();
        const houseStreamHandle = assets.create(streamedHouseAsset).unwrap();

        const stream = host.ecsSource.clusterLodStreaming;
        stream.registerPageFetcher(houseStreamHandle, async (ctx) => {
          const blob = pack.detailPageBlobs[ctx.pageId];
          if (!blob) throw new Error(`missing detail page ${ctx.pageId}`);
          return blob.slice();
        });

        const groundEntity = world
          .spawn(
            { component: Name, data: { value: 'ground' } },
            { component: Transform, data: { pos: Float32Array.of(0, -0.1, 0) } },
            { component: MeshFilter, data: { assetHandle: groundHandle } },
            { component: MeshRenderer, data: { materials: [groundMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const pedEntity = world
          .spawn(
            { component: Name, data: { value: 'preceding-pedestal' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0.4, 2.2) } },
            { component: MeshFilter, data: { assetHandle: pedOrdHandle } },
            { component: MeshRenderer, data: { materials: [goldMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const house1 = world
          .spawn(
            { component: Name, data: { value: 'streamed-house-1' } },
            { component: Transform, data: { pos: Float32Array.of(-2.4, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: houseOrdHandle } },
            { component: MeshRenderer, data: { materials: [redWallMat, blueRoofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const house2 = world
          .spawn(
            { component: Name, data: { value: 'streamed-house-2' } },
            { component: Transform, data: { pos: Float32Array.of(2.4, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: houseOrdHandle } },
            { component: MeshRenderer, data: { materials: [blueRoofMat, redWallMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let ticketSeq = 7100;
        let frameSeq = 0;
        const capture = async (opts: {
          mode?: ViewportOutputMode;
          clusterLod: boolean;
          vb: boolean;
          tpe?: number;
          outputCapacityOverride?: number;
        }) => {
          frameSeq += 1;
          host.setViewportOutputMode(opts.mode ?? 'lit');
          const ldrTicket = ++ticketSeq;
          const routingTicket = ++ticketSeq;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: opts.vb,
              antiAliasing: 'none',
              clusterLod: opts.clusterLod
                ? {
                    enabled: true,
                    targetPixelsPerEdge: opts.tpe ?? 0.01,
                    ...(opts.outputCapacityOverride !== undefined
                      ? { outputCapacityOverride: opts.outputCapacityOverride }
                      : {}),
                  }
                : false,
              ldrReadbackTicketId: ldrTicket,
              geometryRoutingReadbackTicketId: routingTicket,
            })
            .unwrap();
          const receiptKey = {
            frameId: frameSeq,
            deviceGeneration: stream.getDeviceEpoch(),
            graphGeneration: 1,
          };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const [ldrRb, routingRb] = await Promise.all([
            host.readbackTicket(ldrTicket),
            host.readbackTicket(routingTicket),
          ]);
          const ldr = ldrRb.unwrap();
          const rrb = routingRb.unwrap();
          await host.resolveReceiptGeometryRoutingObservation({
            ...receiptKey,
            routingPixels: decodeGeometryRoutingPixelReadback(rrb.pixels, rrb.width, rrb.height),
          });
          await kernel.onSubmittedWorkDone();
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          const val = validateSceneGeometryInventory(inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
          });
          expect(val).toEqual({ ok: true, failures: [] });
          return {
            pixels: ldr.pixels,
            rawHits: extractRawUnpatchedRoutingHitCounts(rrb.pixels, rrb.width, rrb.height),
            routingRgba: rrb.pixels,
            inv,
          };
        };

        // 1. Capture isolated house silhouette mask from whole-ordinary reference
        world.set(groundEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        world.set(pedEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        const maskSnap = await capture({ clusterLod: false, vb: false });
        const houseMask = buildHouseMaskFromRawHits(maskSnap.rawHits, width * height);

        // Switch isolated houses to streamed root-only asset -> test root, B->A (missing 1 page), B->A->C, evict B, reload B
        world.set(house1, MeshFilter, { assetHandle: houseStreamHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseStreamHandle }).unwrap();

        for (const vb of [false, true]) {
          const rootSnap = await capture({ clusterLod: true, vb });
          const h1 = rootSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house1)}`);
          const h2 = rootSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`);
          expect(h1?.submeshCount).toBe(2);
          expect(h2?.submeshCount).toBe(2);
          expect(h1?.drawRecords).toHaveLength(2);
          expect(h2?.drawRecords).toHaveLength(2);
          expect(h1?.drawRecords.map((d) => d.materialSlot)).toEqual([0, 1]);
          expect(h2?.drawRecords.map((d) => d.materialSlot)).toEqual([0, 1]);
          const rootHits = verifyRawRoutingHitsAgainstReferenceMask(
            rootSnap.rawHits,
            houseMask,
            width,
            height,
          );
          expect(rootHits.duplicateOverlapInsideMaskPixels).toBe(0);
          // Zero missing roof pixels / interior holes (was 649 before R12; coarse outer silhouette <= 16 px)
          expect(classifyInteriorSeamHoles(rootSnap.rawHits, houseMask, width, height, 2)).toBe(0);
          expect(rootHits.missingHoleInsideMaskPixels).toBeLessThanOrEqual(16);
        }

        // Arrive out-of-order: B(1), then A(0) [missing C(2)], then C(2) [all 3 pages]
        expect(await stream.requestPage(houseStreamHandle, 1).confirmed).toBe(true);
        const partial1 = await capture({ clusterLod: true, vb: false });
        expect(classifyInteriorSeamHoles(partial1.rawHits, houseMask, width, height, 2)).toBe(0);

        expect(await stream.requestPage(houseStreamHandle, 0).confirmed).toBe(true);
        const partial10 = await capture({ clusterLod: true, vb: true });
        expect(classifyInteriorSeamHoles(partial10.rawHits, houseMask, width, height, 2)).toBe(0);

        expect(await stream.requestPage(houseStreamHandle, 2).confirmed).toBe(true);
        for (const vb of [false, true]) {
          const fineSnap = await capture({ clusterLod: true, vb });
          const diag = stream.getAssetDiagnostics(houseStreamHandle);
          expect(diag?.publishedUsedPageIds).toEqual([0, 1, 2]);
          const h1 = fineSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house1)}`);
          const h2 = fineSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`);
          expect(h1?.drawRecords).toHaveLength(2);
          expect(h2?.drawRecords).toHaveLength(2);
          // Exact 0 missing roof pixels (was 638 before R12!) and 0 duplicate overlap!
          const fineHits = verifyRawRoutingHitsAgainstReferenceMask(
            fineSnap.rawHits,
            houseMask,
            width,
            height,
          );
          expect(fineHits.missingHoleInsideMaskPixels).toBe(0);
          expect(fineHits.duplicateOverlapInsideMaskPixels).toBe(0);
        }

        // Evict B(1) -> coarsens with both sections intact; reload B(1) -> returns to 0 missing pixels!
        expect(stream.evictPage(houseStreamHandle, 1)).toBe(true);
        const evictedSnap = await capture({ clusterLod: true, vb: true });
        expect(classifyInteriorSeamHoles(evictedSnap.rawHits, houseMask, width, height, 2)).toBe(0);

        expect(await stream.requestPage(houseStreamHandle, 1).confirmed).toBe(true);
        const reloadedSnap = await capture({ clusterLod: true, vb: false });
        const reloadHits = verifyRawRoutingHitsAgainstReferenceMask(
          reloadedSnap.rawHits,
          houseMask,
          width,
          height,
        );
        expect(reloadHits.missingHoleInsideMaskPixels).toBe(0);
        expect(reloadHits.duplicateOverlapInsideMaskPixels).toBe(0);

        // 2. Full scene with preceding pedestal (non-zero batch index offset) + side-lit directional shadow parity!
        world.set(groundEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        world.set(pedEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        world.set(pedEntity, MeshFilter, { assetHandle: pedOrdHandle }).unwrap();
        world.set(house1, MeshFilter, { assetHandle: houseOrdHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseOrdHandle }).unwrap();

        const setShadow = (on: boolean) =>
          world
            .set(dirLight, DirectionalLight, {
              direction: sideDir,
              color: Float32Array.of(1, 0.98, 0.95),
              intensity: 3.5,
              castShadow: on,
            })
            .unwrap();

        setShadow(false);
        const refShadowOff = await capture({ clusterLod: false, vb: false });
        setShadow(true);
        const refShadowOn = await capture({ clusterLod: false, vb: false });
        const { shadowMask, shadowCount } = buildShadowReceiverMask(
          houseMask,
          refShadowOff.pixels,
          refShadowOn.pixels,
          width * height,
        );
        expect(shadowCount).toBeGreaterThanOrEqual(500);

        world.set(pedEntity, MeshFilter, { assetHandle: pedClodHandle }).unwrap();
        world.set(house1, MeshFilter, { assetHandle: houseStreamHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseStreamHandle }).unwrap();

        for (const vb of [false, true]) {
          setShadow(false);
          const candOff = await capture({ clusterLod: true, vb });
          setShadow(true);
          const candOn = await capture({ clusterLod: true, vb });
          const h2 = candOn.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`);
          expect((h2?.drawRecords[0]?.batchSlot ?? 0) >= 2).toBe(true);
          expect(computeMaskedRgbMae(refShadowOn.pixels, candOn.pixels, houseMask)).toBeLessThan(
            0.012,
          );
          expect(computeMaskedRgbMae(refShadowOn.pixels, candOn.pixels, shadowMask)).toBeLessThan(
            0.012,
          );
          const missingShadow = countMissingShadowPixels(
            shadowMask,
            candOff.pixels,
            candOn.pixels,
            width * height,
          );
          expect(missingShadow).toBe(0);
        }

        // 3. Live slot swap on streamed House 2 -> immediate change on House 2, 0 bleed on House 1
        const preSwap = await capture({ clusterLod: true, vb: true });
        world.set(house2, MeshRenderer, { materials: [goldMat, blueRoofMat] }).unwrap();
        const postSwap = await capture({ clusterLod: true, vb: true });
        const { leftMask, rightMask } = splitLeftRightMasks(houseMask, width, height);
        expect(computeMaskedRgbMae(preSwap.pixels, postSwap.pixels, leftMask)).toBeLessThan(0.002);
        expect(computeMaskedRgbMae(preSwap.pixels, postSwap.pixels, rightMask)).toBeGreaterThan(
          0.05,
        );

        // 4. Single-instance overflow on streamed multi-material: move House 2 far so near House 1 overflows while far House 2 stays clustered!
        world.set(house2, Transform, { pos: Float32Array.of(5.5, 0, -30) }).unwrap();
        const baseOvSnap = await capture({
          clusterLod: true,
          vb: false,
          tpe: 0.75,
        });
        const nearBaseTris =
          baseOvSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house1)}`)?.cost
            .submittedTriangles ?? 0;
        const farBaseTris =
          baseOvSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`)?.cost
            .submittedTriangles ?? 0;
        expect(nearBaseTris).toBeGreaterThan(farBaseTris + 20);
        const tightCap = Math.floor(((nearBaseTris + farBaseTris) * 3) / 2);
        const ovSnap = await capture({
          clusterLod: true,
          vb: false,
          tpe: 0.75,
          outputCapacityOverride: tightCap,
        });
        const ovH1 = ovSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house1)}`);
        const ovH2 = ovSnap.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`);
        expect(ovH1?.actualPath).toBe('fallback-ordinary');
        expect(ovH1?.drawRecords).toHaveLength(2);
        expect(ovH1?.cost.frontSurfaceOverdrawPixels).toBe(0);
        expect(ovH2?.actualPath).toBe('cluster-lod-gbuffer');
        expect(ovH2?.drawRecords).toHaveLength(2);

        // 5. Dynamic 1 -> 3 -> 1 active material section transition on Dawn GPU (proving zero 2-section hardcoding!)
        const dynRanges = buildThreeSlotDynamicRanges(built.asset.clusters);
        const threeSlotAsset: ClusterLodAsset = {
          ...built.asset,
          header: { ...built.asset.header, materialSectionCount: 3 },
          materialSlots: [0, 1, 2],
          clusterMaterialRanges: dynRanges,
        };
        const dynPack = buildClusterLodStreamingPackage(threeSlotAsset, {
          generation: 1,
          targetDetailPages: 2,
        });
        const dynRoot = decodeClusterLodRootPack(dynPack.rootPackBytes).unwrap();
        const dynHandle = assets
          .create({
            kind: 'mesh',
            materialSlots: [{ slotName: 's0' }, { slotName: 's1' }, { slotName: 's2' }],
            geometryProvenance: { assetLabel: 'dynamic_3slot_house', category: 'building' },
            attributes: meshAttributeLayout(layout),
            attributeStorage: 'interleaved',
            vertices: new Float32Array(dynRoot.rootVertexBytes.slice().buffer),
            indices: (dynRoot.rootFallbackIndices ?? dynRoot.rootIndices).slice(),
            clusterLodRootPack: dynPack.rootPackBytes,
            aabb: Float32Array.of(...dynRoot.boundsMin, ...dynRoot.boundsMax),
            submeshes: (dynRoot.rootFallbackSubmeshes ?? []).map((s) => ({
              indexOffset: s.firstIndex,
              indexCount: s.indexCount,
              materialSlot: s.materialSlot,
              topology: 'triangle-list' as const,
              vertexCount: dynRoot.rootVertexCount,
            })),
          })
          .unwrap();
        stream.registerPageFetcher(dynHandle, async (ctx) => {
          const b = dynPack.detailPageBlobs[ctx.pageId];
          if (!b) throw new Error('missing');
          return b.slice();
        });
        world.set(house1, MeshFilter, { assetHandle: dynHandle }).unwrap();
        world.set(house1, MeshRenderer, { materials: [redWallMat, blueRoofMat, goldMat] }).unwrap();

        const dynRootSnap = await capture({ clusterLod: true, vb: false });
        const dynH1Root = dynRootSnap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(house1)}`,
        );
        expect(dynH1Root?.drawRecords).toHaveLength(1);
        expect(dynRootSnap.inv.visiblePixels?.frontSurfaceOverdrawPixels).toBe(0);
        expect(dynH1Root?.drawRecords[0]?.visiblePixels).toBeGreaterThan(0);
        expect(dynH1Root?.drawRecords[0]?.materialSlot).toBe(0);

        for (let pid = 0; pid < dynPack.detailPageBlobs.length; pid++) {
          expect(await stream.requestPage(dynHandle, pid).confirmed).toBe(true);
        }
        const dynFineSnap = await capture({ clusterLod: true, vb: true });
        const dynH1Fine = dynFineSnap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(house1)}`,
        );
        expect(dynH1Fine?.drawRecords).toHaveLength(3);
        expect(dynH1Fine?.drawRecords.map((d) => d.materialSlot)).toEqual([0, 1, 2]);

        for (let pid = 0; pid < dynPack.detailPageBlobs.length; pid++) {
          expect(stream.evictPage(dynHandle, pid)).toBe(true);
        }
        const dynCoarseSnap = await capture({ clusterLod: true, vb: false });
        const dynH1Coarse = dynCoarseSnap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(house1)}`,
        );
        expect(dynH1Coarse?.drawRecords).toHaveLength(1);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

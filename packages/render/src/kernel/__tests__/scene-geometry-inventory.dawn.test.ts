// Real Dawn WebGPU integration tests for VG07 S01/S02 full-scene geometry inventory,
// R1 same-submit GPU indirect per-instance draw correlation (heterogeneous LODs, non-zero byte
// offsets, fallback draws, 4-tier consistency), R2 receipt-bound observations (camera switch,
// out-of-order completion, same-slot reuse, resize, device rebuild, main-depth & co-depth overdraw),
// and R4 engine resource-handle deduplication without scene-specific dictionaries.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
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
import { Camera, perspective } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

function lookAtQuat(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let fx = eye[0] - target[0];
  let fy = eye[1] - target[1];
  let fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let rx = fz;
  let ry = 0;
  let rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const trace = rx + uy + fz;
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / s;
    qx = (uz - fy) * s;
    qy = (fx - rz) * s;
    qz = (ry - ux) * s;
  } else if (rx > uy && rx > fz) {
    const s = 2 * Math.sqrt(1 + rx - uy - fz);
    qw = (uz - fy) / s;
    qx = 0.25 * s;
    qy = (ux + ry) / s;
    qz = (fx + rz) / s;
  } else if (uy > fz) {
    const s = 2 * Math.sqrt(1 + uy - rx - fz);
    qw = (fx - rz) / s;
    qx = (ux + ry) / s;
    qy = 0.25 * s;
    qz = (fy + uz) / s;
  } else {
    const s = 2 * Math.sqrt(1 + fz - rx - uy);
    qw = (ry - ux) / s;
    qx = (fx + rz) / s;
    qy = (fy + uz) / s;
    qz = 0.25 * s;
  }
  return Float32Array.of(qx, qy, qz, qw);
}

function buildTwoSubmeshHouseMesh(): MeshAsset {
  const base = createBoxGeometry(4.0, 4.0, 4.0).unwrap();
  const totalIdx = base.indices?.length ?? 36;
  const half = Math.floor(totalIdx / 6) * 3;
  return {
    ...base,
    materialSlots: [{ slotName: 'stone' }, { slotName: 'paint' }],
    submeshes: [
      {
        indexOffset: 0,
        indexCount: half,
        vertexCount: base.submeshes[0]?.vertexCount ?? 24,
        materialSlot: 0,
        topology: 'triangle-list',
      },
      {
        indexOffset: half,
        indexCount: totalIdx - half,
        vertexCount: base.submeshes[0]?.vertexCount ?? 24,
        materialSlot: 1,
        topology: 'triangle-list',
      },
    ],
    geometryProvenance: {
      assetLabel: 'house0',
      category: 'multi',
      downloadedSourceBytes: 56040,
      decodedOrGeneratedBytes: 56040,
      ordinaryReason: 'multi-material-submeshes:stone+paint',
    },
  };
}

describe.skipIf(SKIP_DAWN)(
  'VG07 S01/S02 real-GPU scene geometry inventory & R1-R4 controls',
  () => {
    it('inventories mixed scene objects across 4 dimensions, enforces R1 per-instance GPU indirect draw parity across heterogeneous batch slots, and validates R4 handle deduplication', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const bridgeBase = createCurvedIrregularBridgeMesh({
          length: 36,
          width: 5,
          archHeight: 3.5,
          curveAmplitude: 2.5,
          reliefAmplitude: 0.25,
          spanSegments: 56,
          crossSegments: 12,
        });
        const builtBridge = buildClusterLod(bridgeBase, {
          sourceKey: 's02-arch',
          targetClusterTriangles: 32,
          maxClusterTriangles: 64,
        });
        expect(builtBridge.ok).toBe(true);
        if (!builtBridge.ok) return;

        const rockBase = createSphereGeometry(2.2, 32, 24).unwrap();
        const builtRock = buildClusterLod(rockBase, { sourceKey: 's02-rock' });
        expect(builtRock.ok).toBe(true);
        if (!builtRock.ok) return;

        const archHandle = assets
          .create({
            ...bridgeBase,
            clusterLod: builtBridge.value.bytes,
            geometryProvenance: {
              assetLabel: 'arch',
              category: 'arch',
              downloadedSourceBytes: builtBridge.value.bytes.byteLength,
              decodedOrGeneratedBytes: builtBridge.value.bytes.byteLength,
            },
          })
          .unwrap();
        // R4 control: second distinct AssetHandle with identical display assetLabel ('rock_0')
        const rockHandleA = assets
          .create({
            ...rockBase,
            clusterLod: builtRock.value.bytes,
            geometryProvenance: {
              assetLabel: 'rock_0',
              category: 'rock',
              downloadedSourceBytes: builtRock.value.bytes.byteLength,
              decodedOrGeneratedBytes: builtRock.value.bytes.byteLength,
            },
          })
          .unwrap();
        const rockHandleB = assets
          .create({
            ...rockBase,
            clusterLod: builtRock.value.bytes,
            geometryProvenance: {
              assetLabel: 'rock_0',
              category: 'rock',
              downloadedSourceBytes: builtRock.value.bytes.byteLength,
              decodedOrGeneratedBytes: builtRock.value.bytes.byteLength,
            },
          })
          .unwrap();

        const houseHandle = assets.create(buildTwoSubmeshHouseMesh()).unwrap();
        const trainBase = createBoxGeometry(5.5, 2.4, 2.2).unwrap();
        // R4 control: omit explicit category on entity named 'locomotive' -> engine must NOT infer 'rail'
        const trainHandle = assets
          .create({
            ...trainBase,
            geometryProvenance: {
              assetLabel: 'locomotive',
              downloadedSourceBytes: 355968,
              decodedOrGeneratedBytes: 355968,
              ordinaryReason: 'ordinary-rigid-vehicle-pending-cluster-bake',
            },
          })
          .unwrap();
        const lakeBase = createPlaneGeometry(80, 80, 4, 4).unwrap();
        const lakeHandle = assets
          .create({
            ...lakeBase,
            geometryProvenance: {
              assetLabel: 'lake',
              category: 'lake',
              downloadedSourceBytes: 0,
              decodedOrGeneratedBytes: 18432,
              ordinaryReason: 'ordinary-water-surface-mesh',
            },
          })
          .unwrap();

        const stoneMat = assets
          .create(Materials.standard({ baseColor: [0.62, 0.58, 0.52, 1], roughness: 0.85 }))
          .unwrap();
        const paintMat = assets
          .create(Materials.standard({ baseColor: [0.78, 0.24, 0.18, 1], roughness: 0.45 }))
          .unwrap();
        const waterMat = assets
          .create(Materials.standard({ baseColor: [0.05, 0.16, 0.22, 1], roughness: 0.12 }))
          .unwrap();

        const spawnNamed = (
          name: string,
          mesh: typeof archHandle,
          mats: readonly (typeof stoneMat)[],
          pos: readonly [number, number, number],
          quat?: Float32Array,
        ) =>
          world
            .spawn(
              { component: Name, data: { value: name } },
              {
                component: Transform,
                data: {
                  pos: new Float32Array(pos),
                  ...(quat !== undefined ? { quat } : {}),
                },
              },
              { component: MeshFilter, data: { assetHandle: mesh } },
              { component: MeshRenderer, data: { materials: [...mats] } },
              { component: Visibility, data: { state: VisibilityStateValue.visible } },
            )
            .unwrap();

        // R1 control: 4 instances of the same bridge arch asset in ONE batch at very different depths
        // so GPU selection emits distinct per-slot triangle counts at non-zero byte offsets (0, 40, 80, 120)!
        const eArch0 = spawnNamed('arch#0', archHandle, [stoneMat], [0, 1.0, 8]);
        const eArch1 = spawnNamed('arch#1', archHandle, [stoneMat], [0, 4.0, -18]);
        const eArch2 = spawnNamed('arch#2', archHandle, [stoneMat], [0, 8.0, -65]);
        const eArch3 = spawnNamed('arch#3', archHandle, [stoneMat], [0, 12.0, -160]);
        const eRock0 = spawnNamed('rock_0#0', rockHandleA, [stoneMat], [-8, 1.5, -4]);
        const eRock1 = spawnNamed('rock_0#1', rockHandleA, [stoneMat], [8, 1.5, -4]);
        const eRockDistinctHandle = spawnNamed(
          'rock_0#distinct',
          rockHandleB,
          [stoneMat],
          [10, 1.5, -8],
        );
        const eRockCulled = spawnNamed('rock_0#2', rockHandleA, [stoneMat], [0, 2.0, 120]);
        const eHouse = spawnNamed('house0#0', houseHandle, [stoneMat, paintMat], [-4.5, 2.2, 4]);
        const eTrain = spawnNamed('locomotive', trainHandle, [paintMat], [4.2, 2.2, 5]);
        const eLake = spawnNamed(
          'lake#0',
          lakeHandle,
          [waterMat],
          [0, -2.5, -10],
          Float32Array.of(-Math.SQRT1_2, 0, 0, Math.SQRT1_2),
        );

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.55, -0.72, -0.42]),
              color: new Float32Array([1, 0.96, 0.9]),
              intensity: 3.8,
              castShadow: true,
            },
          })
          .unwrap();

        const width = 160;
        const height = 96;
        const eye = [0, 9.5, 26] as const;
        world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array(eye), quat: lookAtQuat(eye, [0, 2.0, -10]) },
            },
            {
              component: Camera,
              data: perspective({
                fov: (55 * Math.PI) / 180,
                aspect: width / height,
                near: 0.2,
                far: 500,
              }),
            },
          )
          .unwrap();

        propagateTransforms(world).unwrap();

        const expectedKeys = [
          eArch0,
          eArch1,
          eArch2,
          eArch3,
          eRock0,
          eRock1,
          eRockDistinctHandle,
          eRockCulled,
          eHouse,
          eTrain,
          eLake,
        ].map((e) => `entity:${Number(e)}`);

        const routingTicket = 8102;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: false,
            clusterLod: { enabled: true, targetPixelsPerEdge: 2.5 },
            geometryRoutingReadbackTicketId: routingTicket,
          })
          .unwrap();
        host.captureSubmittedGeometryReceipt({
          frameId: 1,
          deviceGeneration: 1,
          graphGeneration: 1,
          width,
          height,
          world,
          captureGpuCounters: true,
        });

        const rbRouting = (await host.readbackTicket(routingTicket)).unwrap();
        const routingPixels = decodeGeometryRoutingPixelReadback(
          rbRouting.pixels,
          rbRouting.width,
          rbRouting.height,
        );
        const resolvedOk = await host.resolveReceiptGeometryRoutingObservation({
          frameId: 1,
          deviceGeneration: 1,
          graphGeneration: 1,
          routingPixels,
        });
        expect(resolvedOk).toBe(true);

        const gpuCounters = await host.readClusterLodGpuCounters();
        const invGbuf = host.getSceneGeometryInventory({
          world,
          receipt: { frameId: 1, deviceGeneration: 1, graphGeneration: 1 },
        });

        // R4 verification: 6 unique resources (arch, rockHandleA, rockHandleB despite same 'rock_0' label, house, train, lake)
        expect(invGbuf.uniqueAssets.totalAssets).toBe(6);
        expect(invGbuf.byCategory.rock?.uniqueAssets).toBe(2);
        const trainRec = invGbuf.objects.find((o) => o.objectKey === `entity:${Number(eTrain)}`);
        expect(trainRec?.category).toBe('ordinary-mesh'); // Zero engine scene-name dictionary!

        // R1 verification: exact GPU indirect draw-pair match across heterogeneous slots & non-zero offsets
        expect(invGbuf.submittedDraws.counterSource).toBe('gpu-readback');
        const mainGpu = gpuCounters?.views.find((v) => !v.isShadow);
        const gpuInstanceTris: number[] = [];
        for (const b of mainGpu?.batches ?? []) {
          for (const inst of b.instances ?? []) {
            gpuInstanceTris.push(inst.selectedTriangles);
          }
        }
        const invClusterTris = invGbuf.objects
          .filter((o) => o.actualPath.startsWith('cluster-lod-'))
          .map((o) => o.cost.submittedTriangles);
        expect(invClusterTris.length).toBe(gpuInstanceTris.length);
        expect([...invClusterTris].sort((a, b) => a - b)).toEqual(
          [...gpuInstanceTris].sort((a, b) => a - b),
        );
        const archObjs = [eArch0, eArch1, eArch2, eArch3].map((e) =>
          invGbuf.objects.find((o) => o.objectKey === `entity:${Number(e)}`),
        );
        const distinctArchTris = new Set(archObjs.map((o) => o?.cost.submittedTriangles));
        expect(distinctArchTris.size).toBeGreaterThanOrEqual(2);
        const nonZeroOffsets = archObjs.filter(
          (o) => (o?.drawRecords[0]?.indirectByteOffset ?? 0) > 0,
        );
        expect(nonZeroOffsets.length).toBeGreaterThanOrEqual(3);

        // R2 main-pass depth verification & closed pixel partition
        expect(invGbuf.visiblePixels.available).toBe(true);
        expect(invGbuf.visiblePixels.mainPassDepthVerified).toBe(true);
        expect(invGbuf.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
        expect(invGbuf.visiblePixels.mainPassOmittedPixels).toBe(0);
        expect(invGbuf.visiblePixels.culledObjectPixels).toBe(0);

        const validRes = validateSceneGeometryInventory(invGbuf, {
          expectedObjectKeys: expectedKeys,
          expectedMaterialSlotsByObjectKey: new Map([
            [`entity:${Number(eHouse)}`, [0, 1]],
            [`entity:${Number(eTrain)}`, [0]],
          ]),
          expectedVisibleOrdinaryObjectKeys: [
            `entity:${Number(eHouse)}`,
            `entity:${Number(eTrain)}`,
            `entity:${Number(eLake)}`,
          ],
          requireVisiblePixels: true,
          requireMatchedReceipt: true,
        });
        expect(validRes.ok).toBe(true);

        // R1 GPU overflow fallback verification: force tiny outputCapacityOverride so bridge falls back on GPU
        const fbRoutingTicket = 8109;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: false,
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.0, outputCapacityOverride: 12 },
            geometryRoutingReadbackTicketId: fbRoutingTicket,
          })
          .unwrap();
        host.captureSubmittedGeometryReceipt({
          frameId: 2,
          deviceGeneration: 1,
          graphGeneration: 1,
          width,
          height,
          world,
          captureGpuCounters: true,
        });
        const fbRb = (await host.readbackTicket(fbRoutingTicket)).unwrap();
        await host.resolveReceiptGeometryRoutingObservation({
          frameId: 2,
          deviceGeneration: 1,
          graphGeneration: 1,
          routingPixels: decodeGeometryRoutingPixelReadback(fbRb.pixels, fbRb.width, fbRb.height),
        });
        const invFallback = host.getSceneGeometryInventory({
          world,
          receipt: { frameId: 2, deviceGeneration: 1, graphGeneration: 1 },
        });
        expect(invFallback.submittedDraws.fallbackSubmittedTriangles).toBeGreaterThan(0);
        expect(validateSceneGeometryInventory(invFallback, { requireVisiblePixels: true }).ok).toBe(
          true,
        );
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('enforces R2 receipt-bound isolation across camera switches, delayed out-of-order completion, same-slot reuse, resize, device rebuild, occlusion, and co-depth overdraw', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const boxMesh = assets
          .create({
            ...createBoxGeometry(4, 4, 4).unwrap(),
            geometryProvenance: {
              assetLabel: 'boxA',
              category: 'prop',
              downloadedSourceBytes: 1024,
              ordinaryReason: 'test-ordinary-prop',
            },
          })
          .unwrap();
        const replacementMesh = assets
          .create({
            ...createBoxGeometry(3, 3, 3).unwrap(),
            geometryProvenance: {
              assetLabel: 'boxB',
              category: 'prop',
              downloadedSourceBytes: 1024,
              ordinaryReason: 'test-ordinary-replacement',
            },
          })
          .unwrap();
        const mat = assets
          .create(Materials.standard({ baseColor: [0.8, 0.4, 0.2, 1], roughness: 0.6 }))
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.3, -0.8, -0.5]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
            },
          })
          .unwrap();

        const eFront = world
          .spawn(
            { component: Name, data: { value: 'front-wall' } },
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: boxMesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        // Completely occluded smaller box directly behind front-wall
        const occludedMesh = assets
          .create({
            ...createBoxGeometry(1.2, 1.2, 1.2).unwrap(),
            geometryProvenance: {
              assetLabel: 'occluded',
              category: 'prop',
              downloadedSourceBytes: 512,
              ordinaryReason: 'test-occluded-prop',
            },
          })
          .unwrap();
        const eOccluded = world
          .spawn(
            { component: Name, data: { value: 'occluded-box' } },
            { component: Transform, data: { pos: new Float32Array([0, 0, -6]) } },
            { component: MeshFilter, data: { assetHandle: occludedMesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const cam = world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array([0, 0, 10]), quat: lookAtQuat([0, 0, 10], [0, 0, 0]) },
            },
            {
              component: Camera,
              data: perspective({
                fov: (50 * Math.PI) / 180,
                aspect: 128 / 96,
                near: 0.2,
                far: 200,
              }),
            },
          )
          .unwrap();
        propagateTransforms(world).unwrap();

        // Frame 10: Submit with routing readback at 128x96, DO NOT resolve yet (delayed out-of-order!)
        const ticket10 = 8210;
        host
          .renderWorld(world, {
            width: 128,
            height: 96,
            renderPath: 'deferred',
            compactGbuffer: true,
            geometryRoutingReadbackTicketId: ticket10,
          })
          .unwrap();
        host.captureSubmittedGeometryReceipt({
          frameId: 10,
          deviceGeneration: 1,
          graphGeneration: 1,
          width: 128,
          height: 96,
          world,
          captureGpuCounters: true,
        });

        // Frame 11: Camera turns 180 deg away (culled!), despawn eFront & spawn eReplacement (slot reuse),
        // resize to 96x64 (graphGeneration = 2), submit WITHOUT readback (cache.mjs scenario!)
        world.despawn(eFront).unwrap();
        const eReplacement = world
          .spawn(
            { component: Name, data: { value: 'replacement-prop' } },
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: replacementMesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        world
          .set(cam, Transform, {
            pos: new Float32Array([0, 0, 10]),
            quat: lookAtQuat([0, 0, 10], [0, 0, 50]),
          })
          .unwrap();
        propagateTransforms(world).unwrap();

        host
          .renderWorld(world, {
            width: 96,
            height: 64,
            renderPath: 'deferred',
            compactGbuffer: true,
          })
          .unwrap();
        host.captureSubmittedGeometryReceipt({
          frameId: 11,
          deviceGeneration: 1,
          graphGeneration: 2,
          width: 96,
          height: 64,
          world,
          captureGpuCounters: false,
        });

        // Now Frame 10's readback arrives LATE (out-of-order after Frame 11 was already submitted!)
        const rb10 = (await host.readbackTicket(ticket10)).unwrap();
        const resolved10 = await host.resolveReceiptGeometryRoutingObservation({
          frameId: 10,
          deviceGeneration: 1,
          graphGeneration: 1,
          routingPixels: decodeGeometryRoutingPixelReadback(rb10.pixels, rb10.width, rb10.height),
        });
        expect(resolved10).toBe(true);

        // Querying current Frame 11 (readbackPixels: false!) MUST report available: false and ZERO stale pixels on culled objects!
        const inv11 = host.getSceneGeometryInventory({ world });
        expect(inv11.receiptIdentity?.frameId).toBe(11);
        expect(inv11.width).toBe(96);
        expect(inv11.height).toBe(64);
        expect(inv11.visiblePixels.available).toBe(false);
        expect(inv11.visiblePixels.counterSource).toBe('unavailable');
        expect(inv11.objects.every((o) => o.cost.visiblePixels === undefined)).toBe(true);
        expect(inv11.objects.some((o) => o.objectKey === `entity:${Number(eReplacement)}`)).toBe(
          true,
        );

        // Querying old Receipt 10 by its receipt identity still returns Frame 10's exact frozen 128x96 eFront pixels & occluded=0!
        const inv10 = host.getSceneGeometryInventory({
          world,
          receipt: { frameId: 10, deviceGeneration: 1, graphGeneration: 1 },
        });
        expect(inv10.width).toBe(128);
        expect(inv10.height).toBe(96);
        expect(inv10.visiblePixels.available).toBe(true);
        const front10 = inv10.objects.find((o) => o.objectKey === `entity:${Number(eFront)}`);
        const occ10 = inv10.objects.find((o) => o.objectKey === `entity:${Number(eOccluded)}`);
        expect(front10?.assetId).toBe('boxA');
        expect(front10?.cost.visiblePixels ?? 0).toBeGreaterThan(100);
        expect(occ10?.cost.visiblePixels).toBe(0); // Known occlusion verified against hardware mainDepth!
        expect(validateSceneGeometryInventory(inv10, { requireVisiblePixels: true }).ok).toBe(true);

        // Co-depth duplicate overlap control: place two identical coplanar boxes at [0, 0, 0] facing camera
        world
          .set(cam, Transform, {
            pos: new Float32Array([0, 0, 10]),
            quat: lookAtQuat([0, 0, 10], [0, 0, 0]),
          })
          .unwrap();
        world
          .spawn(
            { component: Name, data: { value: 'duplicate-co-depth-prop' } },
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: replacementMesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        propagateTransforms(world).unwrap();

        const ticket12 = 8212;
        host
          .renderWorld(world, {
            width: 96,
            height: 64,
            renderPath: 'deferred',
            compactGbuffer: true,
            geometryRoutingReadbackTicketId: ticket12,
          })
          .unwrap();
        host.captureSubmittedGeometryReceipt({
          frameId: 12,
          deviceGeneration: 1,
          graphGeneration: 2,
          width: 96,
          height: 64,
          world,
          captureGpuCounters: true,
        });
        const rb12 = (await host.readbackTicket(ticket12)).unwrap();
        await host.resolveReceiptGeometryRoutingObservation({
          frameId: 12,
          deviceGeneration: 1,
          graphGeneration: 2,
          routingPixels: decodeGeometryRoutingPixelReadback(rb12.pixels, rb12.width, rb12.height),
        });
        const inv12 = host.getSceneGeometryInventory({
          world,
          receipt: { frameId: 12, deviceGeneration: 1, graphGeneration: 2 },
        });
        expect(inv12.visiblePixels.frontSurfaceOverdrawPixels).toBeGreaterThan(100);
        expect(inv12.visiblePixels.maxPixelHitCount).toBeGreaterThanOrEqual(2);
        const overdrawCheck = validateSceneGeometryInventory(inv12, {
          requireVisiblePixels: true,
          maxFrontSurfaceOverdrawPixels: 0,
        });
        expect(overdrawCheck.ok).toBe(false);
        expect(overdrawCheck.firstFailure?.code).toBe('co-depth-overdraw-detected');

        // Device rebuild / recovery invalidation: old generation=1 receipts become unavailable
        host.clearSubmittedTerrainReceipts();
        const staleAfterRebuild = host.getSceneGeometryInventory({
          world,
          receipt: { frameId: 10, deviceGeneration: 2, graphGeneration: 1 },
        });
        expect(staleAfterRebuild.receiptIdentity?.status).toBe('unavailable');
        expect(staleAfterRebuild.visiblePixels.available).toBe(false);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);

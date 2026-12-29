import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Stage 1 Real Dawn WebGPU verification for GPU-Driven Cluster LOD light-space selection in CSM:
// 1. Off-screen casters behind the main camera AND upstream along the directional sun ray
//    (relying on 5-plane cascadeCullVps + Reverse-Z near pancaking) cast matching shadows in
//    Mode A (Regular LOD + CSM) and Mode B (Cluster LOD + CSM).
// 2. Orthographic light-space texel error governs shadow Cluster LOD independently of main-camera
//    distance, while mixed alpha-cutout leaves + regular discrete LOD meshes coexist with zero
//    spurious EcsLodSync bypass traps.
// 3. shadowLayerMask / shadowCascadeLayerMasks filtering and staticShadowCache multi-cascade
//    dynamic overlay preserve exact regular CSM semantics without re-selecting static casters.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
} from '@forgeax/engine-render-kernel';
import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { decodeAndExpandClusterLodMesh } from '../../bridge/asset-bridge';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import {
  createOwnedHeadlessKernel,
  createOwnedHeadlessKernelWithDevice,
} from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR = process.env.FORGEAX_VSM_VERIFY_DIR;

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
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return Float32Array.of((uz - fy) * s, (fx - rz) * s, (ry - ux) * s, 0.25 / s);
  }
  if (rx > uy && rx > fz) {
    const s = 2 * Math.sqrt(1 + rx - uy - fz);
    return Float32Array.of(0.25 * s, (ux + ry) / s, (fx + rz) / s, (uz - fy) / s);
  }
  if (uy > fz) {
    const s = 2 * Math.sqrt(1 + uy - rx - fz);
    return Float32Array.of((ux + ry) / s, 0.25 * s, (fy + uz) / s, (fx - rz) / s);
  }
  const s = 2 * Math.sqrt(1 + fz - rx - uy);
  return Float32Array.of((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s);
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { readonly meanLuma: number; readonly darkRatio: number; readonly sampleCount: number } {
  let sum = 0;
  let dark = 0;
  let count = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      const luma =
        (0.2126 * (pixels[idx] ?? 0) +
          0.7152 * (pixels[idx + 1] ?? 0) +
          0.0722 * (pixels[idx + 2] ?? 0)) /
        255;
      sum += luma;
      if (luma < 0.35) dark++;
      count++;
    }
  }
  return {
    meanLuma: count > 0 ? sum / count : 0,
    darkRatio: count > 0 ? dark / count : 0,
    sampleCount: count,
  };
}

function computeRoiDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { readonly meanAbsDiff: number; readonly p95AbsDiff: number } {
  const diffs: number[] = [];
  let sum = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      const d =
        (Math.abs((a[idx] ?? 0) - (b[idx] ?? 0)) +
          Math.abs((a[idx + 1] ?? 0) - (b[idx + 1] ?? 0)) +
          Math.abs((a[idx + 2] ?? 0) - (b[idx + 2] ?? 0))) /
        (3 * 255);
      diffs.push(d);
      sum += d;
    }
  }
  diffs.sort((u, v) => u - v);
  const p95Idx = Math.min(diffs.length - 1, Math.floor(diffs.length * 0.95));
  return {
    meanAbsDiff: diffs.length > 0 ? sum / diffs.length : 0,
    p95AbsDiff: diffs[p95Idx] ?? 0,
  };
}

function createLeafCutoutTexture(assets: AssetRegistry): ReturnType<AssetRegistry['create']> {
  const dim = 16;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const cellX = (x % 4) - 1.5;
      const cellY = (y % 4) - 1.5;
      const isLeaf = Math.abs(cellX) + Math.abs(cellY) <= 1.8;
      bytes[off] = 62;
      bytes[off + 1] = 128;
      bytes[off + 2] = 48;
      bytes[off + 3] = isLeaf ? 255 : 0;
    }
  }
  return assets.create({
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: dim, height: dim } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: bytes,
  } satisfies TextureAsset);
}

function saveVerifyArtifact(name: string, width: number, height: number, pixels: Uint8Array): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), encodePng(width, height, pixels));
}

function makeRigidMat4(tx: number, ty: number, tz: number, scale = 1): Float32Array {
  const m = new Float32Array(16);
  m[0] = scale;
  m[5] = scale;
  m[10] = scale;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

describe.skipIf(SKIP_DAWN)(
  'Stage 1 CSM + GPU-Driven Cluster LOD Light-Space Selection [Dawn]',
  () => {
    it('preserves upstream pancaked & behind-camera tree shadows, alpha-cutout leaves, and light-space texel error across Mode A vs Mode B', async () => {
      const width = 160;
      const height = 120;
      let recorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(device) {
          if (VERIFY_DIR) {
            recorder = (await attachGpuDeviceRecorder(device)).unwrap();
          }
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });

        const boughShape = {} as const;
        const boughFine = createCurvedIrregularBridgeMesh({
          spanSegments: 72,
          crossSegments: 12,
        });
        const boughBuilt = buildClusterLod(boughFine, {
          targetClusterTriangles: 32,
          maxClusterTriangles: 64,
        }).unwrap();
        const boughMid = assets
          .create(
            createCurvedIrregularBridgeMesh({
              ...boughShape,
              spanSegments: 32,
              crossSegments: 8,
            }),
          )
          .unwrap();
        const boughCoarse = assets
          .create(
            createCurvedIrregularBridgeMesh({
              ...boughShape,
              spanSegments: 16,
              crossSegments: 6,
            }),
          )
          .unwrap();
        const boughHandle = assets
          .create({
            ...boughFine,
            clusterLod: boughBuilt.bytes,
            lods: [
              { screenSize: 0.35, mesh: boughMid },
              { screenSize: 0.12, mesh: boughCoarse },
            ],
          } satisfies MeshAsset)
          .unwrap();

        // Alpha-cutout leaf crown ALSO carrying discrete lods + clusterLod bytes:
        // EcsSceneSource must keep alpha-cutout materials on EcsLodSync!
        const canopyFine = createSphereGeometry(1.5, 24, 18).unwrap();
        const canopyBuilt = buildClusterLod(canopyFine, {
          targetClusterTriangles: 48,
          maxClusterTriangles: 64,
        }).unwrap();
        const canopyCoarse = assets.create(createSphereGeometry(1.5, 12, 10).unwrap()).unwrap();
        const canopyHandle = assets
          .create({
            ...canopyFine,
            clusterLod: canopyBuilt.bytes,
            lods: [{ screenSize: 0.2, mesh: canopyCoarse }],
          } satisfies MeshAsset)
          .unwrap();

        const pavementHandle = assets.create(createBoxGeometry(40, 0.4, 40).unwrap()).unwrap();
        const wallHandle = assets.create(createBoxGeometry(6.0, 3.2, 0.5).unwrap()).unwrap();

        const stoneMat = assets
          .create(
            Materials.standard({
              baseColor: [0.76, 0.75, 0.72, 1],
              roughness: 0.88,
              metallic: 0.0,
            }),
          )
          .unwrap();
        const barkMat = assets
          .create(
            Materials.standard({
              baseColor: [0.42, 0.29, 0.19, 1],
              roughness: 0.82,
              metallic: 0.0,
              doubleSided: true,
            }),
          )
          .unwrap();
        const leafTex = createLeafCutoutTexture(assets).unwrap();
        const leafMat = assets
          .create(
            Materials.standard({
              baseColor: [0.75, 0.9, 0.65, 1],
              baseColorTexture: { texture: leafTex },
              alphaCutoff: 0.45,
              roughness: 0.68,
              metallic: 0.0,
              doubleSided: true,
            }),
          )
          .unwrap();

        const camPos: readonly [number, number, number] = [0, 2.4, 2.0];
        const camTarget: readonly [number, number, number] = [0, 0.2, -3.5];
        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(camPos), quat: lookAtQuat(camPos, camTarget) },
            },
            {
              component: Camera,
              data: perspective({
                fov: (55 * Math.PI) / 180,
                near: 0.2,
                far: 120,
                aspect: width / height,
              }),
            },
          )
          .unwrap();

        const rawSun = [0.0, -0.58, -0.8146] as const;
        const sunLen = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
        const sunDir = [rawSun[0] / sunLen, rawSun[1] / sunLen, rawSun[2] / sunLen] as const;
        const sunEntity = world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: Float32Array.from(sunDir),
              color: new Float32Array([1.0, 0.98, 0.94]),
              intensity: 4.0,
              castShadow: true,
              cascadeCount: 2,
              mapSize: 1024,
              shadowDistance: 12,
              shadowFilter: DirectionalShadowFilterValue.pcf3,
            },
          })
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, -0.2, -2]) } },
            { component: MeshFilter, data: { assetHandle: pavementHandle } },
            { component: MeshRenderer, data: { materials: [stoneMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([-6.5, 1.4, -7.5]) } },
            { component: MeshFilter, data: { assetHandle: wallHandle } },
            { component: MeshRenderer, data: { materials: [stoneMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Behind-camera tree (`z = +3.5`, outside main camera frustum) casting onto right pavement `[+1.45, 0, -1.4]`
        const behindTreePos = [1.45, 3.5, 3.5] as const;
        const swayBranchEntity = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([behindTreePos[0], behindTreePos[1], behindTreePos[2]]),
                scale: new Float32Array([0.025, 0.025, 0.025]),
              },
            },
            { component: MeshFilter, data: { assetHandle: boughHandle } },
            { component: MeshRenderer, data: { materials: [barkMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([behindTreePos[0], behindTreePos[1] + 0.3, behindTreePos[2]]),
                scale: new Float32Array([0.75, 0.75, 0.75]),
              },
            },
            { component: MeshFilter, data: { assetHandle: canopyHandle } },
            { component: MeshRenderer, data: { materials: [leafMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Far-upstream Cluster LOD caster 52m upstream along `-sunDir` (testing 5-plane cascadeCullVps + Reverse-Z pancaking)
        // Casting onto left pavement `[-1.45, 0, -1.6]`
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([
                  -1.45 - 52 * sunDir[0],
                  -52 * sunDir[1],
                  -1.6 - 52 * sunDir[2],
                ]),
                scale: new Float32Array([0.028, 0.028, 0.028]),
              },
            },
            { component: MeshFilter, data: { assetHandle: boughHandle } },
            { component: MeshRenderer, data: { materials: [barkMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let ticket = 8100;
        const drawMode = async (
          clusterLod:
            | false
            | {
                readonly enabled: true;
                readonly targetPixelsPerEdge?: number;
                readonly shadowTargetPixelsPerEdge?: number;
                readonly reuseShadowCuts?: boolean;
              },
          elapsed: number,
        ) => {
          const t = ++ticket;
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              clusterLod,
              deltaSeconds: 1 / 60,
              elapsedSeconds: elapsed,
              readbackTicketId: t,
            })
            .unwrap();
          return (await host.readbackTicket(t)).unwrap();
        };

        await drawMode(false, 1 / 60);
        await native.queue.onSubmittedWorkDone();
        world
          .set(swayBranchEntity, Transform, {
            pos: new Float32Array([behindTreePos[0] + 0.005, behindTreePos[1], behindTreePos[2]]),
            scale: new Float32Array([0.025, 0.025, 0.025]),
          })
          .unwrap();
        const pendingA = recorder?.captureFrame();
        if (recorder) (await recorder.frameBoundary()).unwrap();
        const imgA = await drawMode(false, 2 / 60);
        await native.queue.onSubmittedWorkDone();
        if (recorder && pendingA && VERIFY_DIR) {
          (await recorder.frameBoundary()).unwrap();
          mkdirSync(VERIFY_DIR, { recursive: true });
          writeFileSync(join(VERIFY_DIR, 'stage1-mode-A.rhitape'), (await pendingA).unwrap().bytes);
        }

        world
          .set(swayBranchEntity, Transform, {
            pos: new Float32Array([behindTreePos[0], behindTreePos[1], behindTreePos[2]]),
            scale: new Float32Array([0.025, 0.025, 0.025]),
          })
          .unwrap();
        const fineShadows = {
          enabled: true,
          targetPixelsPerEdge: 1.5,
          shadowTargetPixelsPerEdge: 0.35,
          reuseShadowCuts: true,
        } as const;
        const pendingB = recorder?.captureFrame();
        if (recorder) (await recorder.frameBoundary()).unwrap();
        await drawMode(fineShadows, 3 / 60);
        await native.queue.onSubmittedWorkDone();
        if (recorder && pendingB && VERIFY_DIR) {
          (await recorder.frameBoundary()).unwrap();
          mkdirSync(VERIFY_DIR, { recursive: true });
          writeFileSync(join(VERIFY_DIR, 'stage1-mode-B.rhitape'), (await pendingB).unwrap().bytes);
        }
        const diagFine = host.getClusterLodDiagnostics();
        const imgB = await drawMode(fineShadows, 4 / 60);
        const diagStationaryCacheHit = host.getClusterLodDiagnostics();
        expect(diagStationaryCacheHit?.views.filter((v) => v.isShadow).length ?? 0).toBe(0);
        expect(diagFine?.active).toBe(true);
        expect(host.ecsSource.lastLodStats.totalLodLevels).toBeGreaterThanOrEqual(1);
        expect(diagFine?.fallbackReasons['non-opaque-or-multi-material'] ?? 0).toBeGreaterThan(0);

        const mainViewDiag = diagFine?.views.find((v) => v.view === 'main');
        const csm0FineDiag = diagFine?.views.find((v) => v.view === 'csm-0');
        expect(mainViewDiag?.admittedInstances ?? 0).toBe(0);
        expect(csm0FineDiag?.admittedInstances).toBe(2);
        expect(csm0FineDiag?.selectedClusters ?? 0).toBeGreaterThan(0);

        // The atlas can skip a stationary layer entirely. Move the caster and
        // return it to force two real redraws with the same orthographic cut.
        const moveCaster = (offset: number) => {
          world
            .set(swayBranchEntity, Transform, {
              pos: new Float32Array([
                behindTreePos[0] + offset,
                behindTreePos[1],
                behindTreePos[2],
              ]),
              scale: new Float32Array([0.025, 0.025, 0.025]),
            })
            .unwrap();
        };
        moveCaster(0.45);
        const moved = await drawMode(fineShadows, 4 / 60);
        expect(Buffer.compare(Buffer.from(moved.pixels), Buffer.from(imgB.pixels))).not.toBe(0);
        moveCaster(0);
        const repeated = await drawMode(fineShadows, 4 / 60);
        const shadowHit = host.getClusterLodDiagnostics()?.views.find((v) => v.view === 'csm-0');
        expect(shadowHit?.reusedShadowBatches).toBeGreaterThan(0);
        expect(shadowHit?.indexCopyBytes).toBe(0);
        expect(Buffer.compare(Buffer.from(repeated.pixels), Buffer.from(imgB.pixels))).toBe(0);

        // Light-space texel error response: loosening shadowTargetPixelsPerEdge reduces shadow triangles
        world.set(sunEntity, DirectionalLight, { shadowRevision: 2 }).unwrap();
        await drawMode(
          { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 40.0 },
          5 / 60,
        );
        const diagCoarseShadow = host.getClusterLodDiagnostics();
        const csm0CoarseDiag = diagCoarseShadow?.views.find((v) => v.view === 'csm-0');
        expect(csm0CoarseDiag?.submittedTriangles ?? 0).toBeGreaterThan(0);
        expect(csm0CoarseDiag?.submittedTriangles ?? 0).toBeLessThan(
          csm0FineDiag?.submittedTriangles ?? 0,
        );

        // Swaying branch dynamic update in Mode B
        world
          .set(swayBranchEntity, Transform, {
            pos: new Float32Array([behindTreePos[0] + 0.45, behindTreePos[1], behindTreePos[2]]),
            scale: new Float32Array([0.025, 0.025, 0.025]),
          })
          .unwrap();
        const imgBSway = await drawMode(
          { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 0.35 },
          6 / 60,
        );

        // Negative control: sun castShadow = false -> both ROIs become bright!
        world.set(sunEntity, DirectionalLight, { castShadow: false }).unwrap();
        const imgUnshadowed = await drawMode(
          { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 0.35 },
          7 / 60,
        );

        const leftLit = measureRoiLuma(imgUnshadowed.pixels, width, 16, 72, 46, 108);
        const leftA = measureRoiLuma(imgA.pixels, width, 16, 72, 46, 108);
        const leftB = measureRoiLuma(imgB.pixels, width, 16, 72, 46, 108);
        expect(leftLit.meanLuma - leftA.meanLuma).toBeGreaterThan(0.04);
        expect(leftLit.meanLuma - leftB.meanLuma).toBeGreaterThan(0.04);
        expect(Math.abs(leftA.meanLuma - leftB.meanLuma)).toBeLessThan(0.03);

        const rightLit = measureRoiLuma(imgUnshadowed.pixels, width, 88, 148, 46, 108);
        const rightA = measureRoiLuma(imgA.pixels, width, 88, 148, 46, 108);
        const rightB = measureRoiLuma(imgB.pixels, width, 88, 148, 46, 108);
        expect(rightLit.meanLuma - rightA.meanLuma).toBeGreaterThan(0.05);
        expect(rightLit.meanLuma - rightB.meanLuma).toBeGreaterThan(0.05);
        expect(Math.abs(rightA.meanLuma - rightB.meanLuma)).toBeLessThan(0.03);

        const swayDelta = computeRoiDiff(imgB.pixels, imgBSway.pixels, width, 84, 154, 44, 112);
        expect(swayDelta.meanAbsDiff).toBeGreaterThan(0.005);

        const abDiff = computeRoiDiff(imgA.pixels, imgB.pixels, width, 0, width, 36, height);
        expect(abDiff.meanAbsDiff).toBeLessThan(0.03);

        saveVerifyArtifact('stage1-dawn-mode-A-regular-csm.png', width, height, imgA.pixels);
        saveVerifyArtifact('stage1-dawn-mode-B-cluster-csm.png', width, height, imgB.pixels);
        saveVerifyArtifact('stage1-dawn-mode-B-sway.png', width, height, imgBSway.pixels);
        if (VERIFY_DIR) {
          writeFileSync(
            join(VERIFY_DIR, 'stage1-dawn-ab-metrics.json'),
            JSON.stringify(
              {
                leftUpstreamPancakedRoi: { lit: leftLit, modeA: leftA, modeB: leftB },
                rightBehindCameraTreeAndCutoutLeavesRoi: {
                  lit: rightLit,
                  modeA: rightA,
                  modeB: rightB,
                },
                csm0FineTriangles: csm0FineDiag?.submittedTriangles ?? 0,
                csm0CoarseTriangles: csm0CoarseDiag?.submittedTriangles ?? 0,
                abForegroundDiff: abDiff,
                swayBranchRoiDiff: swayDelta,
              },
              null,
              2,
            ),
          );
        }
      } finally {
        host.dispose();
        if (recorder) (await recorder.dispose()).unwrap();
        kernel.dispose();
      }
    });

    it('honors shadowLayerMask and staticShadowCache multi-cascade dynamic overlay without re-selecting static casters', async () => {
      const width = 128;
      const height = 96;
      const kernel = await createOwnedHeadlessKernel();
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        const bridgeMesh = createCurvedIrregularBridgeMesh({
          spanSegments: 48,
          crossSegments: 8,
        });
        const built = buildClusterLod(bridgeMesh, {
          targetClusterTriangles: 32,
          maxClusterTriangles: 64,
        }).unwrap();
        const expanded = decodeAndExpandClusterLodMesh(
          { ...bridgeMesh, clusterLod: built.bytes },
          1,
        );
        if (expanded === undefined) throw new Error('Failed to expand Cluster LOD test mesh');
        const floorBox = createBoxGeometry(60, 0.4, 60).unwrap();

        renderer
          .ensureMesh({
            key: 'floor',
            vertices: floorBox.vertices,
            indices: floorBox.indices,
            boundsMin: [-30, -0.2, -30],
            boundsMax: [30, 0.2, 30],
          })
          .unwrap();
        renderer
          .ensureMesh({
            key: 'bough',
            vertices: expanded.expandedAsset.vertices,
            indices: expanded.expandedAsset.indices,
            boundsMin: [-65, -12, -25],
            boundsMax: [65, 12, 25],
          })
          .unwrap();
        expect(renderer.registerMeshClusterLod('bough', expanded.tables).ok).toBe(true);
        renderer
          .ensureMaterial({
            key: 'stone',
            baseColor: [0.8, 0.8, 0.8, 1],
            roughness: 0.85,
            metallic: 0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'bark',
            baseColor: [0.45, 0.3, 0.2, 1],
            roughness: 0.8,
            metallic: 0,
            doubleSided: true,
          })
          .unwrap();

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const vp = new Float32Array(16);
        const camPos: readonly [number, number, number] = [0, 3.5, 6.0];
        kernelMat4LookAt(camPos, [0, 0, -10], [0, 1, 0], view);
        kernelMat4Perspective((55 * Math.PI) / 180, width / height, 0.2, 80, proj);
        kernelMat4Multiply(proj, view, vp);

        let nearDynamicX = 0.0;
        const buildObjects = () => [
          {
            entityId: 1,
            meshKey: 'floor',
            materialKey: 'stone',
            worldMatrix: makeRigidMat4(0, -0.2, -10),
            castShadow: false,
            receiveShadow: true,
            mobility: 'static' as const,
            layerMask: 0x1,
          },
          {
            entityId: 2,
            meshKey: 'bough',
            materialKey: 'bark',
            worldMatrix: makeRigidMat4(-2.0, 2.2, -2.0, 0.025),
            castShadow: true,
            mobility: 'static' as const,
            layerMask: 0x1,
          },
          {
            entityId: 3,
            meshKey: 'bough',
            materialKey: 'bark',
            worldMatrix: makeRigidMat4(nearDynamicX, 2.2, -1.5, 0.025),
            castShadow: true,
            mobility: 'dynamic' as const,
            layerMask: 0x1,
          },
          {
            entityId: 4,
            meshKey: 'bough',
            materialKey: 'bark',
            worldMatrix: makeRigidMat4(1.8, 2.5, -18.0, 0.025),
            castShadow: true,
            mobility: 'dynamic' as const,
            layerMask: 0x1,
          },
          {
            entityId: 5,
            meshKey: 'bough',
            materialKey: 'bark',
            worldMatrix: makeRigidMat4(2.2, 2.2, -2.0, 0.025),
            castShadow: true,
            mobility: 'dynamic' as const,
            layerMask: 0x2,
          },
        ];

        let ticket = 8300;
        const renderStep = async (shadowLayerMask: number, elapsed: number) => {
          const t = ++ticket;
          renderer
            .renderFrame({
              width,
              height,
              deferredPath: true,
              clusterLod: {
                enabled: true,
                targetPixelsPerEdge: 1.5,
                shadowTargetPixelsPerEdge: 1.5,
              },
              camera: {
                viewProj: vp,
                view,
                proj,
                position: camPos,
                near: 0.2,
                far: 80,
                fov: (55 * Math.PI) / 180,
                aspect: width / height,
                cullMask: 0x1,
              },
              lights: [
                {
                  id: 1,
                  kind: 'directional',
                  direction: [0.0, -0.8, -0.6],
                  color: [1, 1, 1],
                  intensity: 3.5,
                  castShadow: true,
                  cascadeCount: 2,
                  shadowDistance: 28,
                  staticShadowCache: true,
                  shadowLayerMask,
                },
              ],
              objects: buildObjects(),
              elapsedSeconds: elapsed,
              deltaSeconds: 1 / 60,
              readbackTicketId: t,
            })
            .unwrap();
          return (await renderer.readbackTicket(t)).unwrap();
        };

        await renderStep(0x1, 1 / 60);
        const coldCsm0 = renderer.getClusterLodDiagnostics()?.views.find((v) => v.view === 'csm-0');
        expect(coldCsm0?.admittedInstances).toBe(2);

        nearDynamicX = 0.35;
        const imgAfterNearMove = await renderStep(0x1, 2 / 60);
        const dynOnlyDiag = renderer.getClusterLodDiagnostics();
        const dynCsm0 = dynOnlyDiag?.views.find((v) => v.view === 'csm-0');
        const dynCsm1 = dynOnlyDiag?.views.find((v) => v.view === 'csm-1');
        expect(dynCsm0?.admittedInstances).toBe(1);
        expect(dynCsm1?.admittedInstances).toBeGreaterThanOrEqual(1);
        expect(imgAfterNearMove.pixels.length).toBe(width * height * 4);

        await renderStep(0x3, 3 / 60);
        const maskExpandedCsm0 = renderer
          .getClusterLodDiagnostics()
          ?.views.find((v) => v.view === 'csm-0');
        expect(maskExpandedCsm0?.admittedInstances).toBe(3);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    });
  },
);

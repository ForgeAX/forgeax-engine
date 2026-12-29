// Real Dawn WebGPU + RHI Debug verification for VSM Stage 2 (Special Topic 24 P1 & P2):
// - Part A (P1): explicit uncached full-reset plan semantics, direct request-to-slot [0..alloc-1]
//   pairing with outer -> near-primary -> PCF-neighbor priority, skipped shiftSlots/classifyResident
//   dispatches, full tail-slot invalidation across Large -> Small -> Large & aborted submissions,
//   window-cap overflow rollback, per-level dirty isolation (near vs outer), rebuild-on-stop
//   transition parity, and effective directional shadowLayerMask cache validity (3 -> 5 -> 3).
// - Part B (P2): machine-readable per-level & per-window attribution for both Regular Meshes and
//   Cluster LOD (visibilityBuffer: false), UncachedPageRectBounds + compact level-window slice
//   convergence (preserving off-screen courtyard tree shadows with diffPixels === 0), reset-frame
//   RHI Debug .rhitape verification, and zero disabled cost.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  appendDirectionalLightInputs,
  type KernelStandardLightInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
  type VirtualShadowMapOptions,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type RecorderAttachment,
  summarizeFrame,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import * as THREE from '../../../../three/src/index';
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
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR = process.env.FORGEAX_VSM_VERIFY_DIR;

function courtyardSunDirectionAtDeg(deg: number): Float32Array {
  const rad = (deg * Math.PI) / 180;
  const baseX = -0.62;
  const baseZ = -0.31;
  const rx = baseX * Math.cos(rad) - baseZ * Math.sin(rad);
  const rz = baseX * Math.sin(rad) + baseZ * Math.cos(rad);
  return Float32Array.of(rx, -0.72, rz);
}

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
  const ry = 0;
  let rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const trace = rx + uy + fz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return Float32Array.of((uz - fy) * s, (fx - rz) * s, (ry - ux) * s, 0.25 / s);
  }
  const s = 2 * Math.sqrt(Math.max(1e-6, 1 + fz - rx - uy));
  return Float32Array.of((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s);
}

function diffPixelsStats(a: Uint8Array, b: Uint8Array) {
  let diffPixels = 0;
  let sum = 0;
  let maxAbsDiff = 0;
  const pxCount = Math.floor(a.byteLength / 4);
  for (let i = 0; i < pxCount; i++) {
    const off = i * 4;
    const dr = Math.abs((a[off] ?? 0) - (b[off] ?? 0));
    const dg = Math.abs((a[off + 1] ?? 0) - (b[off + 1] ?? 0));
    const db = Math.abs((a[off + 2] ?? 0) - (b[off + 2] ?? 0));
    const m = Math.max(dr, dg, db) / 255;
    if (dr > 0 || dg > 0 || db > 0) diffPixels += 1;
    sum += (dr + dg + db) / (3 * 255);
    if (m > maxAbsDiff) maxAbsDiff = m;
  }
  return {
    diffPixels,
    meanAbsDiff: pxCount > 0 ? sum / pxCount : 0,
    maxAbsDiff,
  };
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * width + x) * 4;
      sum +=
        (0.2126 * (pixels[off] ?? 0) +
          0.7152 * (pixels[off + 1] ?? 0) +
          0.0722 * (pixels[off + 2] ?? 0)) /
        255;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function saveEvidence(name: string, payload: Uint8Array | string): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), payload);
}

function summarizeTapePipelines(bytes: Uint8Array) {
  const decoded = decodeTape(bytes).unwrap();
  const model = buildFrameModel(decoded);
  const summary = summarizeFrame(model);
  return {
    commandCount: summary.commandCount,
    passCount: summary.passes.length,
    workCount: model.works.length,
    passes: summary.passes.map((p) => ({
      label: p.label ?? '',
      kind: p.kind,
      pipelines: p.pipelines.map((pl) => `${pl.label ?? ''}:${pl.count}`),
    })),
  };
}

function verifyDirectPairedSlotLayout(
  slotMetaWords: Uint32Array,
  pageTableWords: Uint32Array,
  pageFlagsWords: Uint32Array,
  allocatedPages: number,
  maxSlots: number,
  expectedGen: number,
) {
  let occupiedPrefix = 0;
  let nonZeroTailFlags = 0;
  let lastClassRank = 0;
  let priorityOrderViolations = 0;
  for (let s = 0; s < maxSlots; s++) {
    const base = s * 4;
    const flags = slotMetaWords[base] ?? 0;
    const packed = slotMetaWords[base + 1] ?? 0;
    const gen = slotMetaWords[base + 3] ?? 0;
    if (s < allocatedPages) {
      if ((flags & 1) !== 0 && gen === expectedGen) occupiedPrefix += 1;
      const px = packed & 0xffff;
      const py = (packed >>> 16) & 0xffff;
      const pIdx = py * 128 + px;
      const pf = pageFlagsWords[pIdx] ?? 0;
      // Class 0: outer (py >= 128), Class 1: near primary, Class 2: near neighbor
      const classRank = py >= 128 ? 0 : (pf & 1) !== 0 ? 1 : 2;
      if (classRank < lastClassRank) priorityOrderViolations += 1;
      lastClassRank = classRank;
      const tableEntry = pageTableWords[pIdx] ?? 0;
      if (tableEntry !== 0 && tableEntry !== s + 1) priorityOrderViolations += 1;
    } else if (flags !== 0) {
      nonZeroTailFlags += 1;
    }
  }
  return { occupiedPrefix, nonZeroTailFlags, priorityOrderViolations };
}

function buildCourtyardRegularScene(width: number, height: number) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const nearFloor = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
  const outerPlaza = assets.create(createBoxGeometry(28, 0.4, 28).unwrap()).unwrap();
  const pillarMesh = assets.create(createBoxGeometry(0.55, 3.6, 0.55).unwrap()).unwrap();
  const canopyMesh = assets.create(createBoxGeometry(2.6, 2.2, 2.6).unwrap()).unwrap();
  const branchMesh = assets.create(createBoxGeometry(1.6, 0.35, 0.45).unwrap()).unwrap();

  const stoneMat = assets
    .create(
      Materials.standard({ baseColor: [0.8, 0.79, 0.76, 1], roughness: 0.85, metallic: 0.04 }),
    )
    .unwrap();
  const woodMat = assets
    .create(
      Materials.standard({ baseColor: [0.55, 0.4, 0.28, 1], roughness: 0.75, metallic: 0.05 }),
    )
    .unwrap();

  const nearFloorEntity = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.0) } },
      { component: MeshFilter, data: { assetHandle: nearFloor } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Distant courtyard plaza outside the 24m near extent so visible pixels sample the outer level
  const outerPlazaEntity = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -34.0) } },
      { component: MeshFilter, data: { assetHandle: outerPlaza } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Visible central pillar + local swaying branch
  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(-1.4, 1.8, -2.4) } },
      { component: MeshFilter, data: { assetHandle: pillarMesh } },
      { component: MeshRenderer, data: { materials: [woodMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const localBranch = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(-0.9, 2.0, -1.8) } },
      { component: MeshFilter, data: { assetHandle: branchMesh } },
      { component: MeshRenderer, data: { materials: [woodMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Off-screen courtyard tree on sunlit +X/+Z side (outside camera frustum, casts shadow onto visible pavement)
  const offscreenTree = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(5.4, 3.2, 1.1) } },
      { component: MeshFilter, data: { assetHandle: canopyMesh } },
      { component: MeshRenderer, data: { materials: [woodMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Out-of-writable-bounds regular casters inside light ortho grid so UncachedPageRectBounds clips them out
  const peripheralCoords: readonly (readonly [number, number, number])[] = [
    [-18.5, 1.8, 14.5],
    [18.5, 1.8, 14.5],
    [-19.2, 1.8, 8.5],
    [19.2, 1.8, 10.5],
    [0.0, 1.8, 18.8],
    [-16.5, 1.8, 16.2],
  ];
  for (const pos of peripheralCoords) {
    world
      .spawn(
        { component: Transform, data: { pos: Float32Array.from(pos) } },
        { component: MeshFilter, data: { assetHandle: pillarMesh } },
        { component: MeshRenderer, data: { materials: [woodMat] } },
        { component: ShadowParticipation, data: { cast: true, receive: true } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
  }

  // Distant outer-only caster (outside 24m near extent, inside outer extent)
  const outerMover = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(3.0, 2.4, -36.0) } },
      { component: MeshFilter, data: { assetHandle: canopyMesh } },
      { component: MeshRenderer, data: { materials: [woodMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: courtyardSunDirectionAtDeg(0),
        color: Float32Array.of(1, 0.98, 0.95),
        intensity: 3.8,
        castShadow: true,
        cascadeCount: 3,
        mapSize: 1024,
        shadowDistance: 60,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    })
    .unwrap();

  const eye = [0, 3.8, 5.8] as const;
  world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, [0, 0.2, -3.2]) },
      },
      {
        component: Camera,
        data: perspective({
          fov: Math.PI / 3.4,
          near: 0.2,
          far: 120,
          aspect: width / height,
        }),
      },
    )
    .unwrap();

  const setSunDeg = (deg: number) => {
    world
      .set(sun, DirectionalLight, {
        direction: courtyardSunDirectionAtDeg(deg),
        color: Float32Array.of(1, 0.98, 0.95),
        intensity: 3.8,
        castShadow: true,
        cascadeCount: 3,
        mapSize: 1024,
        shadowDistance: 60,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      })
      .unwrap();
  };

  return {
    world,
    nearFloorEntity,
    outerPlazaEntity,
    localBranch,
    offscreenTree,
    outerMover,
    setSunDeg,
  };
}

function buildCourtyardClusterScene(width: number, height: number) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const nearFloor = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
  const outerPlaza = assets.create(createBoxGeometry(28, 0.4, 28).unwrap()).unwrap();

  const rawBridge = createCurvedIrregularBridgeMesh({ spanSegments: 64, crossSegments: 12 });
  const builtBridge = buildClusterLod(rawBridge, {
    targetClusterTriangles: 32,
    maxClusterTriangles: 64,
  }).unwrap();
  const clusterBridgeMesh = assets
    .create({ ...rawBridge, clusterLod: builtBridge.bytes } satisfies MeshAsset)
    .unwrap();

  const rawTree = createCurvedIrregularBridgeMesh({ spanSegments: 24, crossSegments: 8 });
  const builtTree = buildClusterLod(rawTree, {
    targetClusterTriangles: 24,
    maxClusterTriangles: 48,
  }).unwrap();
  const clusterTreeMesh = assets
    .create({ ...rawTree, clusterLod: builtTree.bytes } satisfies MeshAsset)
    .unwrap();

  const mat = assets
    .create(
      Materials.standard({
        baseColor: [0.8, 0.79, 0.76, 1],
        roughness: 0.82,
        metallic: 0.04,
        doubleSided: true,
      }),
    )
    .unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.0) } },
      { component: MeshFilter, data: { assetHandle: nearFloor } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -34.0) } },
      { component: MeshFilter, data: { assetHandle: outerPlaza } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Central visible Cluster LOD bridge spanning multiple VSM windows
  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(-0.4, 1.9, -2.2) } },
      { component: MeshFilter, data: { assetHandle: clusterBridgeMesh } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Off-screen Cluster LOD courtyard tree on sunlit +X/+Z side casting onto visible pavement
  const offscreenClusterTree = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(5.2, 2.9, 1.0) } },
      { component: MeshFilter, data: { assetHandle: clusterTreeMesh } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Peripheral Cluster LOD structure behind camera (inside ortho bounds, outside writablePageBounds)
  const backClusterCaster = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(-16.8, 2.0, 14.2) } },
      { component: MeshFilter, data: { assetHandle: clusterBridgeMesh } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Local swaying Cluster LOD branch
  const clusterBranch = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: Float32Array.of(-1.6, 1.5, -1.4),
          scale: Float32Array.of(0.06, 0.06, 0.06),
        },
      },
      { component: MeshFilter, data: { assetHandle: clusterTreeMesh } },
      { component: MeshRenderer, data: { materials: [mat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: courtyardSunDirectionAtDeg(0),
        color: Float32Array.of(1, 0.98, 0.95),
        intensity: 3.8,
        castShadow: true,
        cascadeCount: 3,
        mapSize: 1024,
        shadowDistance: 60,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    })
    .unwrap();

  const eye = [0, 3.8, 5.8] as const;
  world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, [0, 0.2, -3.2]) },
      },
      {
        component: Camera,
        data: perspective({
          fov: Math.PI / 3.4,
          near: 0.2,
          far: 120,
          aspect: width / height,
        }),
      },
    )
    .unwrap();

  const setSunDeg = (deg: number) => {
    world
      .set(sun, DirectionalLight, {
        direction: courtyardSunDirectionAtDeg(deg),
        color: Float32Array.of(1, 0.98, 0.95),
        intensity: 3.8,
        castShadow: true,
        cascadeCount: 3,
        mapSize: 1024,
        shadowDistance: 60,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      })
      .unwrap();
  };

  return {
    world,
    offscreenClusterTree,
    backClusterCaster,
    clusterBranch,
    setSunDeg,
  };
}

describe.skipIf(SKIP_DAWN)(
  'Virtual Shadow Map Stage 2 — Uncached P1 & Attribution/Convergence P2 (Dawn)',
  () => {
    it('verifies P1 uncached direct slot pairing, priority order, Large->Small->Large tail clearing, per-level dirty isolation, and window-cap rollback', async () => {
      const width = 320;
      const height = 240;
      let recorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice(
        VERIFY_DIR
          ? {
              async deviceCreated(device) {
                recorder = (await attachGpuDeviceRecorder(device)).unwrap();
              },
            }
          : undefined,
      );
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();

      try {
        const scene = buildCourtyardRegularScene(width, height);
        const baseVsm: VirtualShadowMapOptions = {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 96,
        };
        let ticket = 1;
        const step = async (
          vsm: boolean | VirtualShadowMapOptions,
          t: number,
          tapeName?: string,
        ) => {
          propagateTransforms(scene.world);
          await native.queue.onSubmittedWorkDone();
          const pending = tapeName && recorder ? recorder.captureFrame() : undefined;
          if (pending && recorder) (await recorder.frameBoundary()).unwrap();
          const tk = ticket++;
          host
            .renderWorld(scene.world, {
              width,
              height,
              elapsedSeconds: t,
              deltaSeconds: 0.016,
              renderPath: 'deferred',
              virtualShadowMap: vsm,
              readbackTicketId: tk,
            })
            .unwrap();
          const rb = (await host.readbackTicket(tk)).unwrap();
          await native.queue.onSubmittedWorkDone();
          let tape: ReturnType<typeof summarizeTapePipelines> | undefined;
          if (pending && recorder && tapeName) {
            (await recorder.frameBoundary()).unwrap();
            const bytes = (await pending).unwrap().bytes;
            saveEvidence(tapeName, bytes);
            tape = summarizeTapePipelines(bytes);
          }
          const on = vsm !== false;
          const diag = host.getVirtualShadowMapDiagnostics();
          const gpu = on ? await host.readVirtualShadowMapTelemetry() : undefined;
          const own = on ? await host.readVirtualShadowMapOwnership() : undefined;
          const attr = on ? await host.readVirtualShadowMapAttribution() : undefined;
          return { pixels: new Uint8Array(rb.pixels), diag, gpu, own, attr, tape };
        };

        // 1. Cold start (Large request set covering both near pavement and distant outer plaza)
        const fColdLarge = await step(baseVsm, 0.016);
        expect(fColdLarge.diag?.cacheMode).toBe('uncached');
        expect(fColdLarge.gpu?.nearRequestedPages).toBeGreaterThan(10);
        expect(fColdLarge.gpu?.outerRequestedPages).toBeGreaterThan(0);
        expect(fColdLarge.gpu?.allocatedPages).toBe(fColdLarge.gpu?.requestedPages);

        // Stationary cached frame -> 100% hit on BOTH near and outer levels
        const fCachedSteady = await step(baseVsm, 0.032, 'p1-cached-steady-regular.rhitape');
        expect(fCachedSteady.diag?.cacheMode).toBe('cached');
        expect(fCachedSteady.gpu?.nearHitPages).toBe(fCachedSteady.gpu?.nearRequestedPages);
        expect(fCachedSteady.gpu?.outerHitPages).toBe(fCachedSteady.gpu?.outerRequestedPages);
        if (fCachedSteady.tape) {
          const prepPso = fCachedSteady.tape.passes.find(
            (p) => p.label === 'vsm-prepare-invalidate',
          );
          const allocPso = fCachedSteady.tape.passes.find((p) => p.label === 'vsm-allocate-pages');
          expect(prepPso?.pipelines).toContain('vsm.shift-slots.compute:1');
          expect(allocPso?.pipelines).toContain('vsm.classify-resident.compute:1');
        }

        // 2. Per-level dirty independence: dirty ONLY 'near' -> outer stays 100% CACHE_HIT!
        host.invalidateVirtualShadowMap('near');
        const fNearDirtyOnly = await step(baseVsm, 0.048);
        expect(fNearDirtyOnly.diag?.cacheMode).toBe('cached');
        expect(fNearDirtyOnly.diag?.invalidationReasons).toEqual(['level-dirty']);
        expect(fNearDirtyOnly.gpu?.nearHitPages).toBe(0);
        expect(fNearDirtyOnly.gpu?.nearInvalidatedRedrawPages).toBe(
          fNearDirtyOnly.gpu?.nearRequestedPages,
        );
        expect(fNearDirtyOnly.gpu?.outerHitPages).toBe(fNearDirtyOnly.gpu?.outerRequestedPages);
        expect(fNearDirtyOnly.gpu?.outerInvalidatedRedrawPages).toBe(0);
        expect(fNearDirtyOnly.gpu?.outerActiveWindowCount).toBe(0);

        // Dirty ONLY 'outer' -> near stays 100% CACHE_HIT!
        host.invalidateVirtualShadowMap('outer');
        const fOuterDirtyOnly = await step(baseVsm, 0.064);
        expect(fOuterDirtyOnly.diag?.cacheMode).toBe('cached');
        expect(fOuterDirtyOnly.diag?.invalidationReasons).toEqual(['level-dirty']);
        expect(fOuterDirtyOnly.gpu?.outerHitPages).toBe(0);
        expect(fOuterDirtyOnly.gpu?.outerInvalidatedRedrawPages).toBe(
          fOuterDirtyOnly.gpu?.outerRequestedPages,
        );
        expect(fOuterDirtyOnly.gpu?.nearHitPages).toBe(fOuterDirtyOnly.gpu?.nearRequestedPages);
        expect(fOuterDirtyOnly.gpu?.nearInvalidatedRedrawPages).toBe(0);
        expect(fOuterDirtyOnly.gpu?.nearActiveWindowCount).toBe(0);

        // Distant outer-only world-AABB move (outside 24m near extent) -> near stays 100% CACHE_HIT!
        scene.world
          .set(scene.outerMover, Transform, { pos: Float32Array.of(-3.5, 2.4, -36.0) })
          .unwrap();
        const fOuterAabbOnly = await step(baseVsm, 0.08);
        expect(fOuterAabbOnly.diag?.invalidationReasons).toEqual(['bounds-update']);
        expect(fOuterAabbOnly.gpu?.nearHitPages).toBe(fOuterAabbOnly.gpu?.nearRequestedPages);
        expect(fOuterAabbOnly.gpu?.nearInvalidatedRedrawPages).toBe(0);
        expect(fOuterAabbOnly.gpu?.outerInvalidatedRedrawPages).toBeGreaterThan(0);

        // 3. Uncached turn reset + Large -> Small -> Large tail-slot clearing + direct slot pairing audit
        scene.world
          .set(scene.nearFloorEntity, Visibility, { state: VisibilityStateValue.hidden })
          .unwrap();
        scene.setSunDeg(0.02);
        const fUncachedSmall = await step(baseVsm, 0.096, 'p1-uncached-reset-regular.rhitape');
        expect(fUncachedSmall.diag?.cacheMode).toBe('uncached');
        expect(fUncachedSmall.gpu?.requestedPages).toBeLessThan(
          fColdLarge.gpu?.requestedPages ?? 0,
        );
        expect(fUncachedSmall.own?.staleGenerationOccupiedSlots).toBe(0);
        expect(fUncachedSmall.own?.oldProjectionValidHits).toBe(0);
        expect(fUncachedSmall.own?.bidirectionalOwnershipErrors).toBe(0);

        if (fUncachedSmall.tape) {
          const prepPso = fUncachedSmall.tape.passes.find(
            (p) => p.label === 'vsm-prepare-invalidate',
          );
          const allocPso = fUncachedSmall.tape.passes.find((p) => p.label === 'vsm-allocate-pages');
          expect(prepPso?.pipelines).toEqual(['vsm.reset-pages.compute:1']);
          expect(allocPso?.pipelines).not.toContain('vsm.classify-resident.compute:1');
        }

        // Direct GPU slotMeta + pageTable readback proving contiguous [0..alloc-1] priority & cleared tail
        const readBuf = host.renderer.kernel.assets?.readBuffer;
        const bufs = fUncachedSmall.diag?.buffers;
        if (!readBuf || !bufs || !fUncachedSmall.diag || !fUncachedSmall.gpu) {
          throw new Error('Missing VSM buffers for P1 direct pairing audit');
        }
        const [smBytes, ptBytes, pfBytes] = await Promise.all([
          readBuf(bufs.slotMetaBuffer, 1024 * 16),
          readBuf(bufs.pageTableBuffer, 18432 * 4),
          readBuf(bufs.pageFlagsBuffer, 18432 * 4),
        ]);
        if (!smBytes || !ptBytes || !pfBytes) throw new Error('Failed VSM buffer readback');
        const slotAudit = verifyDirectPairedSlotLayout(
          new Uint32Array(smBytes.buffer, smBytes.byteOffset, 1024 * 4),
          new Uint32Array(ptBytes.buffer, ptBytes.byteOffset, 18432),
          new Uint32Array(pfBytes.buffer, pfBytes.byteOffset, 18432),
          fUncachedSmall.gpu.allocatedPages,
          1024,
          fUncachedSmall.diag.projectionGeneration,
        );
        expect(slotAudit.occupiedPrefix).toBe(fUncachedSmall.gpu.allocatedPages);
        expect(slotAudit.nonZeroTailFlags).toBe(0);
        expect(slotAudit.priorityOrderViolations).toBe(0);

        // Settle small -> restore Large floor -> zero stale tail slots or ownership errors
        await step(baseVsm, 0.112);
        scene.world
          .set(scene.nearFloorEntity, Visibility, { state: VisibilityStateValue.visible })
          .unwrap();
        const fBackToLarge = await step(baseVsm, 0.128);
        expect(fBackToLarge.own?.staleGenerationOccupiedSlots).toBe(0);
        expect(fBackToLarge.own?.oldProjectionValidHits).toBe(0);
        expect(fBackToLarge.own?.bidirectionalOwnershipErrors).toBe(0);

        // 4. Window-cap overflow rollback on uncached direct pairing (zero overflow false hits)
        scene.setSunDeg(0.04);
        const fWinOverflow = await step({ ...baseVsm, maxRasterWindows: 1 }, 0.144);
        expect(fWinOverflow.gpu?.windowOverflowCount).toBeGreaterThan(0);
        expect(fWinOverflow.gpu?.missingPages).toBeGreaterThan(0);
        expect(fWinOverflow.own?.bidirectionalOwnershipErrors).toBe(0);

        saveEvidence(
          'stage2-p1-direct-pairing-and-isolation.json',
          JSON.stringify(
            {
              coldLarge: {
                nearRequested: fColdLarge.gpu?.nearRequestedPages,
                outerRequested: fColdLarge.gpu?.outerRequestedPages,
                allocated: fColdLarge.gpu?.allocatedPages,
              },
              cachedSteadyTape: fCachedSteady.tape,
              nearDirtyOnly: {
                nearHit: fNearDirtyOnly.gpu?.nearHitPages,
                nearRedraw: fNearDirtyOnly.gpu?.nearInvalidatedRedrawPages,
                outerHit: fNearDirtyOnly.gpu?.outerHitPages,
                outerRedraw: fNearDirtyOnly.gpu?.outerInvalidatedRedrawPages,
              },
              outerDirtyOnly: {
                nearHit: fOuterDirtyOnly.gpu?.nearHitPages,
                nearRedraw: fOuterDirtyOnly.gpu?.nearInvalidatedRedrawPages,
                outerHit: fOuterDirtyOnly.gpu?.outerHitPages,
                outerRedraw: fOuterDirtyOnly.gpu?.outerInvalidatedRedrawPages,
              },
              outerAabbOnly: {
                nearHit: fOuterAabbOnly.gpu?.nearHitPages,
                nearRedraw: fOuterAabbOnly.gpu?.nearInvalidatedRedrawPages,
                outerRedraw: fOuterAabbOnly.gpu?.outerInvalidatedRedrawPages,
              },
              uncachedSmallTurn: {
                requested: fUncachedSmall.gpu?.requestedPages,
                allocated: fUncachedSmall.gpu?.allocatedPages,
                slotAudit,
                ownership: fUncachedSmall.own,
                tape: fUncachedSmall.tape,
              },
              backToLargeOwnership: fBackToLarge.own,
              windowOverflowUncached: {
                windowOverflowCount: fWinOverflow.gpu?.windowOverflowCount,
                missingPages: fWinOverflow.gpu?.missingPages,
                ownership: fWinOverflow.own,
              },
            },
            null,
            2,
          ),
        );
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }, 120_000);

    it('verifies P1 rebuild-on-stop transition parity against cold-start reference across normal and window-overflow turn histories plus post-abort local edit', async () => {
      const width = 320;
      const height = 240;
      const runStopSequence = async (injectTurnWindowCapOverflow: boolean) => {
        const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
        const host = KernelRenderHost.create(kernel, {
          renderPlugins: [standard3dBrowserPlugin()],
          headless: true,
          outputFormat: 'rgba8unorm',
          shadowMapSize: 1024,
        }).unwrap();
        try {
          const scene = buildCourtyardRegularScene(width, height);
          const mkOpt = (maxRasterWindows = 96): VirtualShadowMapOptions => ({
            enabled: true,
            clipmapLevels: 2,
            firstLevelExtent: 48,
            maxPhysicalPages: 1024,
            maxRasterWindows,
          });
          let tk = 1;
          const step = async (t: number, opt = mkOpt(), readTelemetry = true) => {
            propagateTransforms(scene.world);
            const id = tk++;
            host
              .renderWorld(scene.world, {
                width,
                height,
                elapsedSeconds: t,
                deltaSeconds: 0.016,
                renderPath: 'deferred',
                virtualShadowMap: opt,
                readbackTicketId: id,
              })
              .unwrap();
            const px = new Uint8Array((await host.readbackTicket(id)).unwrap().pixels);
            const diag = host.getVirtualShadowMapDiagnostics();
            const gpu = readTelemetry ? await host.readVirtualShadowMapTelemetry() : undefined;
            const own = readTelemetry ? await host.readVirtualShadowMapOwnership() : undefined;
            return { px, diag, gpu, own };
          };

          await step(0.016);
          for (let i = 1; i <= 3; i++) {
            scene.setSunDeg(i * 0.02);
            await step(0.016 + i * 0.016);
          }
          scene.setSunDeg(4 * 0.02);
          const turnCap = injectTurnWindowCapOverflow ? 2 : 96;
          await step(0.08, mkOpt(turnCap), true);

          // First stationary frame after rotation always performs clean uncached-stop-rebuild
          const stop1 = await step(0.096, mkOpt(96), true);
          const stop2 = await step(0.112, mkOpt(96), true);

          // Cold reference at identical 4 * 0.02 deg sun angle
          host.invalidateVirtualShadowMap('all');
          const coldRef = await step(0.12, mkOpt(96), true);

          // Local caster edit + aborted turn + resume
          scene.world
            .set(scene.localBranch, Transform, { pos: Float32Array.of(-0.35, 2.0, -1.8) })
            .unwrap();
          const origBegin = kernel.beginFrame.bind(kernel);
          let abortOnce = true;
          kernel.beginFrame = ((...args: Parameters<typeof origBegin>) => {
            if (abortOnce) {
              abortOnce = false;
              return {
                ok: false as const,
                error: {
                  kind: 'kernel-backend-failed' as const,
                  operation: 'injectedStopEditAbort',
                  expected: 'ok',
                  actual: 'aborted',
                },
              };
            }
            return origBegin(...args);
          }) as typeof kernel.beginFrame;
          propagateTransforms(scene.world);
          const aborted = host.renderWorld(scene.world, {
            width,
            height,
            elapsedSeconds: 0.128,
            renderPath: 'deferred',
            virtualShadowMap: mkOpt(96),
          });
          expect(aborted.ok).toBe(false);
          const localEdit = await step(0.144, mkOpt(96), true);
          return { stop1, stop2, coldRef, localEdit };
        } finally {
          host.dispose();
          kernel.dispose();
          native.destroy();
        }
      };

      const normalStop = await runStopSequence(false);
      const afterOverflowStop = await runStopSequence(true);

      expect(normalStop.stop1.diag?.cacheMode).toBe('uncached');
      expect(normalStop.stop1.diag?.invalidationReasons).toEqual(['uncached-stop-rebuild']);
      expect(normalStop.stop1.gpu?.hitPages).toBe(0);
      expect(normalStop.stop2.diag?.cacheMode).toBe('cached');
      expect(normalStop.stop2.gpu?.hitPages).toBe(normalStop.stop2.gpu?.requestedPages);

      const diffStop1Cold = diffPixelsStats(normalStop.stop1.px, normalStop.coldRef.px);
      const diffStop2Cold = diffPixelsStats(normalStop.stop2.px, normalStop.coldRef.px);
      const diffOverflowStop1 = diffPixelsStats(
        afterOverflowStop.stop1.px,
        afterOverflowStop.coldRef.px,
      );
      expect(diffStop1Cold.diffPixels).toBe(0);
      expect(diffStop2Cold.diffPixels).toBe(0);
      expect(diffOverflowStop1.diffPixels).toBe(0);
      expect(normalStop.stop1.own?.bidirectionalOwnershipErrors).toBe(0);
      expect(afterOverflowStop.stop1.own?.bidirectionalOwnershipErrors).toBe(0);
      expect(normalStop.localEdit.own?.bidirectionalOwnershipErrors).toBe(0);
      expect(normalStop.localEdit.gpu?.invalidatedRedrawPages).toBeGreaterThan(0);
      expect(normalStop.localEdit.gpu?.hitPages).toBeGreaterThan(0);

      saveEvidence('p1-rebuild-on-stop1.png', encodePng(width, height, normalStop.stop1.px));
      saveEvidence(
        'stage2-p1-stop-rebuild-verification.json',
        JSON.stringify(
          {
            normalStop: {
              stop1: {
                cacheMode: normalStop.stop1.diag?.cacheMode,
                reasons: normalStop.stop1.diag?.invalidationReasons,
                hitPages: normalStop.stop1.gpu?.hitPages,
                allocatedPages: normalStop.stop1.gpu?.allocatedPages,
                ownership: normalStop.stop1.own,
              },
              stop2: {
                cacheMode: normalStop.stop2.diag?.cacheMode,
                hitPages: normalStop.stop2.gpu?.hitPages,
                requestedPages: normalStop.stop2.gpu?.requestedPages,
              },
              localEditAfterAbort: {
                reasons: normalStop.localEdit.diag?.invalidationReasons,
                hitPages: normalStop.localEdit.gpu?.hitPages,
                redrawPages: normalStop.localEdit.gpu?.invalidatedRedrawPages,
              },
            },
            pixelParity: { diffStop1Cold, diffStop2Cold, diffOverflowStop1 },
          },
          null,
          2,
        ),
      );
    }, 120_000);

    it('verifies P2 per-level/per-window attribution & UncachedPageRectBounds convergence for Regular Meshes and Cluster LOD (visibilityBuffer: false, off-screen tree 0 shadow loss, disabled 0 cost)', async () => {
      const width = 320;
      const height = 240;
      let recorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice(
        VERIFY_DIR
          ? {
              async deviceCreated(device) {
                recorder = (await attachGpuDeviceRecorder(device)).unwrap();
              },
            }
          : undefined,
      );
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();

      try {
        // =====================================================================
        // A. Regular Mesh Path Attribution & Convergence + Off-Screen Tree Shadow
        // =====================================================================
        const regScene = buildCourtyardRegularScene(width, height);
        let tk = 1;
        const stepRegular = async (vsm: boolean | VirtualShadowMapOptions, t: number) => {
          propagateTransforms(regScene.world);
          const id = tk++;
          host
            .renderWorld(regScene.world, {
              width,
              height,
              elapsedSeconds: t,
              deltaSeconds: 0.016,
              renderPath: 'deferred',
              clusterLod: { enabled: false },
              visibilityBuffer: false,
              virtualShadowMap: vsm,
              readbackTicketId: id,
            })
            .unwrap();
          const px = new Uint8Array((await host.readbackTicket(id)).unwrap().pixels);
          const on = vsm !== false;
          const attr = on ? await host.readVirtualShadowMapAttribution() : undefined;
          const diag = host.getVirtualShadowMapDiagnostics();
          const passes = [...host.renderer.getExecutedPassNames()];
          return { px, attr, diag, passes };
        };

        const regConvOpt: VirtualShadowMapOptions = {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 96,
          disablePageRectBoundsConvergence: false,
          attributionStats: true,
        };
        const regUnconvOpt: VirtualShadowMapOptions = {
          ...regConvOpt,
          disablePageRectBoundsConvergence: true,
        };

        // Turn reset frame A/B: unconverged vs converged
        await stepRegular(regUnconvOpt, 0.016);
        regScene.setSunDeg(0.02);
        const regTurnUnconv = await stepRegular(regUnconvOpt, 0.032);

        regScene.setSunDeg(0);
        await stepRegular(regConvOpt, 0.048);
        regScene.setSunDeg(0.02);
        const regTurnConv = await stepRegular(regConvOpt, 0.064);

        const regTurnDiff = diffPixelsStats(regTurnUnconv.px, regTurnConv.px);
        expect(regTurnDiff.diffPixels).toBe(0);
        expect(regTurnConv.attr?.near.regular.windowChecks).toBeLessThan(
          regTurnUnconv.attr?.near.regular.windowChecks ?? 0,
        );
        expect(regTurnConv.attr?.near.regular.rejectedByBounds).toBeGreaterThan(0);

        // Verify off-screen tree actually casts a dark shadow onto visible right-side pavement!
        regScene.world
          .set(regScene.offscreenTree, Visibility, { state: VisibilityStateValue.hidden })
          .unwrap();
        regScene.setSunDeg(0.04);
        const regNoTree = await stepRegular(regConvOpt, 0.08);
        regScene.world
          .set(regScene.offscreenTree, Visibility, { state: VisibilityStateValue.visible })
          .unwrap();
        regScene.setSunDeg(0.04);
        // Force fresh uncached reset at 0.06 deg with tree visible vs hidden at 0.06 deg
        regScene.setSunDeg(0.06);
        const regWithTree = await stepRegular(regConvOpt, 0.096);
        regScene.world
          .set(regScene.offscreenTree, Visibility, { state: VisibilityStateValue.hidden })
          .unwrap();
        host.invalidateVirtualShadowMap('all');
        const regWithoutTreeSameDir = await stepRegular(regConvOpt, 0.112);
        regScene.world
          .set(regScene.offscreenTree, Visibility, { state: VisibilityStateValue.visible })
          .unwrap();
        const regTreeShadowDiff = diffPixelsStats(regWithTree.px, regWithoutTreeSameDir.px);
        expect(regTreeShadowDiff.diffPixels).toBeGreaterThan(200);
        const treeShadowLuma = measureRoiLuma(regWithTree.px, width, 180, 290, 125, 210);
        const noTreeLuma = measureRoiLuma(regWithoutTreeSameDir.px, width, 180, 290, 125, 210);
        expect(treeShadowLuma).toBeLessThan(noTreeLuma - 0.015);
        void regNoTree;

        // =====================================================================
        // B. Cluster LOD Path (visibilityBuffer: false) Attribution & Convergence + RHI Debug .rhitape
        // =====================================================================
        const clScene = buildCourtyardClusterScene(width, height);
        const stepCluster = async (
          vsm: boolean | VirtualShadowMapOptions,
          t: number,
          tapeName?: string,
        ) => {
          propagateTransforms(clScene.world);
          await native.queue.onSubmittedWorkDone();
          const pending = tapeName && recorder ? recorder.captureFrame() : undefined;
          if (pending && recorder) (await recorder.frameBoundary()).unwrap();
          const id = tk++;
          host
            .renderWorld(clScene.world, {
              width,
              height,
              elapsedSeconds: t,
              deltaSeconds: 0.016,
              renderPath: 'deferred',
              clusterLod: { enabled: true },
              visibilityBuffer: false,
              virtualShadowMap: vsm,
              readbackTicketId: id,
            })
            .unwrap();
          const px = new Uint8Array((await host.readbackTicket(id)).unwrap().pixels);
          await native.queue.onSubmittedWorkDone();
          let tape: ReturnType<typeof summarizeTapePipelines> | undefined;
          if (pending && recorder && tapeName) {
            (await recorder.frameBoundary()).unwrap();
            const bytes = (await pending).unwrap().bytes;
            saveEvidence(tapeName, bytes);
            tape = summarizeTapePipelines(bytes);
          }
          const on = vsm !== false;
          const diag = host.getVirtualShadowMapDiagnostics();
          const gpu = on ? await host.readVirtualShadowMapTelemetry() : undefined;
          const own = on ? await host.readVirtualShadowMapOwnership() : undefined;
          const attr = on ? await host.readVirtualShadowMapAttribution() : undefined;
          const passes = [...host.renderer.getExecutedPassNames()];
          return { px, diag, gpu, own, attr, passes, tape };
        };

        const clConvOpt: VirtualShadowMapOptions = {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1536,
          maxRasterWindows: 96,
          disablePageRectBoundsConvergence: false,
          attributionStats: true,
        };
        const clUnattributedOpt: VirtualShadowMapOptions = {
          ...clConvOpt,
          attributionStats: false,
        };
        const clUnconvOpt: VirtualShadowMapOptions = {
          ...clConvOpt,
          disablePageRectBoundsConvergence: true,
        };

        // 1. Cluster LOD Turn Reset Frame: Unconverged vs Converged (+ RHI Debug .rhitape)
        await stepCluster(clUnconvOpt, 0.2);
        clScene.setSunDeg(0.02);
        const clTurnUnconv = await stepCluster(
          clUnconvOpt,
          0.216,
          'p2-cluster-reset-unconverged.rhitape',
        );

        clScene.setSunDeg(0);
        await stepCluster(clConvOpt, 0.232);
        clScene.setSunDeg(0.02);
        const clTurnConv = await stepCluster(
          clConvOpt,
          0.248,
          'p2-cluster-reset-converged.rhitape',
        );

        expect(clTurnConv.passes.some((p) => p.includes('visibility'))).toBe(false);
        const clTurnDiff = diffPixelsStats(clTurnUnconv.px, clTurnConv.px);
        expect(clTurnDiff.diffPixels).toBe(0);
        expect(clTurnConv.own?.bidirectionalOwnershipErrors).toBe(0);

        const nearClConv = clTurnConv.attr?.near.cluster;
        const nearClUnconv = clTurnUnconv.attr?.near.cluster;
        expect(nearClConv).toBeDefined();
        expect(nearClUnconv).toBeDefined();
        if (!nearClConv || !nearClUnconv || !clTurnConv.attr || !clTurnUnconv.attr) {
          throw new Error('Missing Cluster LOD attribution snapshot');
        }
        // Exact partition identity when zero overflow: candidateClusters === rejectedByPageTest + uniqueClustersEmitted
        expect(nearClConv.candidateClusters).toBe(
          nearClConv.rejectedByPageTest + nearClConv.uniqueClustersEmitted,
        );
        expect(nearClConv.uniqueClustersEmitted).toBe(nearClUnconv.uniqueClustersEmitted);
        expect(nearClConv.clusterWindowPairs).toBe(nearClUnconv.clusterWindowPairs);
        expect(nearClConv.copiedIndexBytes).toBe(nearClUnconv.copiedIndexBytes);
        expect(nearClConv.clusterWindowPairs).toBeGreaterThanOrEqual(
          nearClConv.uniqueClustersEmitted,
        );
        expect(nearClConv.rejectedByBounds).toBeGreaterThan(0);
        expect(nearClConv.windowChecks).toBeLessThan(nearClUnconv.windowChecks);
        expect(clTurnConv.attr.totalActualDepthRasterDraws).toBeGreaterThan(0);

        // 2. Cluster LOD True Sparse Local Sway Frame: identical cold-reset + warm-cache history!
        const resetBranchToRest = () => {
          clScene.world
            .set(clScene.clusterBranch, Transform, {
              pos: Float32Array.of(-1.6, 1.5, -1.4),
              scale: Float32Array.of(0.06, 0.06, 0.06),
            })
            .unwrap();
        };
        const swayBranch = () => {
          clScene.world
            .set(clScene.clusterBranch, Transform, {
              pos: Float32Array.of(-1.15, 1.5, -1.4),
              scale: Float32Array.of(0.06, 0.06, 0.06),
            })
            .unwrap();
        };

        // Arm A (unconverged P1): fresh invalidate('all') -> cold build -> steady 100% hit -> sway
        resetBranchToRest();
        host.invalidateVirtualShadowMap('all');
        await stepCluster(clUnconvOpt, 0.264);
        const clSteadyBeforeSwayUnconv = await stepCluster(clUnconvOpt, 0.28);
        swayBranch();
        const clLocalUnconv = await stepCluster(clUnconvOpt, 0.296);

        // Arm B (converged P1+P2): fresh invalidate('all') -> cold build -> steady 100% hit -> sway
        resetBranchToRest();
        host.invalidateVirtualShadowMap('all');
        await stepCluster(clConvOpt, 0.312);
        const clSteadyBeforeSwayConv = await stepCluster(clConvOpt, 0.328);
        swayBranch();
        const clLocalConv = await stepCluster(clConvOpt, 0.344);

        // Wind stops -> branch returns to rest -> shadow cleanly restores to pre-sway steady image (0 diff)
        resetBranchToRest();
        await stepCluster(clConvOpt, 0.348);
        const clAfterWindStops = await stepCluster(clConvOpt, 0.35);

        const clLocalDiff = diffPixelsStats(clLocalUnconv.px, clLocalConv.px);
        const clSwayShadowChange = diffPixelsStats(clSteadyBeforeSwayConv.px, clLocalConv.px);
        const clWindStopRestoreDiff = diffPixelsStats(
          clSteadyBeforeSwayConv.px,
          clAfterWindStops.px,
        );
        expect(clLocalDiff.diffPixels).toBe(0);
        // Both arms share bit-for-bit identical warm-cache page history!
        expect(clLocalConv.gpu?.hitPages).toBe(clLocalUnconv.gpu?.hitPages);
        expect(clLocalConv.gpu?.invalidatedRedrawPages).toBe(
          clLocalUnconv.gpu?.invalidatedRedrawPages,
        );
        expect(clLocalConv.gpu?.allocatedPages).toBe(clLocalUnconv.gpu?.allocatedPages);
        expect(clLocalConv.gpu?.hitPages ?? 0).toBeGreaterThan(0);
        expect(clLocalConv.gpu?.invalidatedRedrawPages ?? 0).toBeGreaterThan(0);
        expect(clLocalConv.gpu?.invalidatedRedrawPages ?? 0).toBeLessThan(
          (clLocalConv.gpu?.hitPages ?? 0) / 2,
        );
        expect(clSwayShadowChange.diffPixels).toBeGreaterThan(20);
        expect(clWindStopRestoreDiff.diffPixels).toBe(0);
        void clSteadyBeforeSwayUnconv;
        expect(clLocalConv.attr?.near.writablePageBounds.areaPages).toBeLessThan(
          clTurnConv.attr.near.writablePageBounds.areaPages,
        );
        expect(clLocalConv.attr?.near.cluster.windowChecks).toBeLessThan(
          clLocalUnconv.attr?.near.cluster.windowChecks ?? 0,
        );

        // Verify State 2 (enabled-unattributed, default attributionStats=false) vs State 3 (attributing)
        host.invalidateVirtualShadowMap('all');
        const clUnattributedTurn = await stepCluster(clUnattributedOpt, 0.351);
        expect(clUnattributedTurn.diag?.costAccounting).toEqual({
          state: 'enabled-unattributed',
          residentCounterWords: 124,
          residentCounterBytes: 496,
          residentWindowTrailerBytes: 96,
          fineAttributionAtomicsActive: false,
          backgroundReadbackActive: false,
        });
        expect(clTurnConv.diag?.costAccounting.state).toBe('attributing');
        expect(clTurnConv.diag?.costAccounting.fineAttributionAtomicsActive).toBe(true);

        // Near-only level dirty on Cluster LOD -> outer has 0 active windows & 0 outer cluster window checks!
        await stepCluster(clConvOpt, 0.352);
        host.invalidateVirtualShadowMap('near');
        const clNearDirtyConv = await stepCluster(clConvOpt, 0.356);
        expect(clNearDirtyConv.attr?.outer.activeWindowCount).toBe(0);
        expect(clNearDirtyConv.attr?.outer.cluster.windowChecks).toBe(0);

        // Verify off-screen Cluster LOD tree casts real shadow onto visible pavement (zero shadow loss!)
        const clWithTreePx = clTurnConv.px;
        clScene.world
          .set(clScene.offscreenClusterTree, Visibility, { state: VisibilityStateValue.hidden })
          .unwrap();
        host.invalidateVirtualShadowMap('all');
        const clWithoutTree = await stepCluster(clConvOpt, 0.36);
        const clTreeDiff = diffPixelsStats(clWithTreePx, clWithoutTree.px);
        expect(clTreeDiff.diffPixels).toBeGreaterThan(150);

        // 3. Disabled VSM -> zero buffers, zero vsm-* passes, undefined attribution
        const clDisabled = await stepCluster(false, 0.376);
        expect(clDisabled.diag).toBeUndefined();
        expect(clDisabled.attr).toBeUndefined();
        expect(clDisabled.passes.some((p) => p.startsWith('vsm-'))).toBe(false);
        expect(
          (
            host.renderer as unknown as {
              readonly slotSubs: { readonly vsm?: { hasRetainedState(): boolean } };
            }
          ).slotSubs.vsm?.hasRetainedState() ?? false,
        ).toBe(false);

        saveEvidence('p2-regular-turn-converged.png', encodePng(width, height, regTurnConv.px));
        saveEvidence('p2-cluster-turn-converged.png', encodePng(width, height, clTurnConv.px));
        saveEvidence(
          'stage2-p2-attribution-and-convergence.json',
          JSON.stringify(
            {
              regularTurnReset: {
                unconverged: regTurnUnconv.attr,
                converged: regTurnConv.attr,
                pixelDiff: regTurnDiff,
                offscreenTreeShadowDiffPixels: regTreeShadowDiff.diffPixels,
                offscreenTreeShadowLuma: Number(treeShadowLuma.toFixed(5)),
                offscreenTreeHiddenLuma: Number(noTreeLuma.toFixed(5)),
              },
              clusterTurnReset: {
                unconverged: clTurnUnconv.attr,
                converged: clTurnConv.attr,
                pixelDiff: clTurnDiff,
                offscreenClusterTreeShadowDiffPixels: clTreeDiff.diffPixels,
                convergedTape: clTurnConv.tape,
                unconvergedTape: clTurnUnconv.tape,
              },
              clusterLocalSway: {
                unconverged: clLocalUnconv.attr,
                converged: clLocalConv.attr,
                pixelDiff: clLocalDiff,
              },
              disabledZeroCost: {
                hasDiagnostics: clDisabled.diag !== undefined,
                hasAttribution: clDisabled.attr !== undefined,
                hasRetainedState:
                  (
                    host.renderer as unknown as {
                      readonly slotSubs: { readonly vsm?: { hasRetainedState(): boolean } };
                    }
                  ).slotSubs.vsm?.hasRetainedState() ?? false,
                vsmPasses: clDisabled.passes.filter((p) => p.startsWith('vsm-')),
              },
            },
            null,
            2,
          ),
        );
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }, 180_000);

    it('verifies R2-01 effective directional shadowLayerMask cache validity (3 -> 5 -> 3), mid-way submitFrame failure recovery, and intensity/color/collinear-scale cache-hit preservation across Regular Mesh and Cluster LOD', async () => {
      const width = 160;
      const height = 120;

      const makeRigidMat4 = (tx: number, ty: number, tz: number, s = 1): Float32Array =>
        Float32Array.of(s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, tx, ty, tz, 1);

      const buildThreeDirectionalLights = (args: {
        shadowCameraMask: number;
        cameraMask?: number;
        dirScale?: number;
        intensity?: number;
        colorHex?: number;
      }): KernelStandardLightInput[] => {
        const out: KernelStandardLightInput[] = [];
        const state = { id: 1, slot: 0 };
        const scale = args.dirScale ?? 1;
        const dirLight = new THREE.DirectionalLight(
          args.colorHex ?? 0xfff8f0,
          args.intensity ?? 3.8,
        );
        // Collinear direction vector target - position = [-1, -1, -1] * scale -> outgoing [-1,-1,-1] or [1,-1,1]
        // Place target at [0, 0, -3], position at [-3 * scale, 3 * scale, -3 - 3 * scale] so outgoing = [1, -1, 1] * scale!
        dirLight.target.position.set(0, 0, -3);
        dirLight.position.set(-3 * scale, 3 * scale, -3 - 3 * scale);
        dirLight.castShadow = true;
        dirLight.layers.mask = 1;
        dirLight.shadow.mapSize.set(1024, 1024);
        dirLight.shadow.camera.left = -16;
        dirLight.shadow.camera.right = 16;
        dirLight.shadow.camera.top = 16;
        dirLight.shadow.camera.bottom = -16;
        dirLight.shadow.camera.near = 0.5;
        dirLight.shadow.camera.far = 40;
        dirLight.shadow.camera.layers.mask = args.shadowCameraMask;
        dirLight.updateMatrixWorld(true);
        dirLight.target.updateMatrixWorld(true);
        dirLight.shadow.camera.updateMatrixWorld(true);
        dirLight.shadow.camera.updateProjectionMatrix();
        appendDirectionalLightInputs([dirLight], true, out, state, args.cameraMask ?? 1, 1);
        return out;
      };

      const runMaskMode = async (useCluster: boolean) => {
        let injectSubmitFault = false;
        const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
          submitFault: () => {
            if (!injectSubmitFault) return undefined;
            injectSubmitFault = false;
            return {
              code: 'injected-mask-submit-failure',
              hint: 'post-record submitFrame failure before GPU queue submission',
            };
          },
        });
        const renderer = KernelStandardSceneRenderer.create(kernel, {
          headless: true,
          outputFormat: 'rgba8unorm',
          shadowMapSize: 1024,
        }).unwrap();
        mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
        try {
          const floorBox = createBoxGeometry(16, 0.4, 16).unwrap();
          const bridgeMesh = createCurvedIrregularBridgeMesh({
            spanSegments: 48,
            crossSegments: 8,
          });
          const built = buildClusterLod(bridgeMesh, {
            targetClusterTriangles: 32,
            maxClusterTriangles: 64,
          }).unwrap();
          const expanded = decodeAndExpandClusterLodMesh(
            { ...bridgeMesh, clusterLod: built.bytes } as MeshAsset,
            1,
          );
          if (!expanded) throw new Error('Failed to expand Cluster LOD mesh');

          renderer
            .ensureMesh({
              key: 'floor',
              vertices: floorBox.vertices,
              indices: floorBox.indices,
              boundsMin: [-8, -0.2, -8],
              boundsMax: [8, 0.2, 8],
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
          if (useCluster) {
            expect(renderer.registerMeshClusterLod('bough', expanded.tables).ok).toBe(true);
          }
          renderer
            .ensureMaterial({
              key: 'stone',
              baseColor: [0.84, 0.84, 0.86, 1],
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

          const eye: readonly [number, number, number] = [0, 4.2, 6.2];
          const view = kernelMat4LookAt(eye, [0, 0, -4.5], [0, 1, 0], new Float32Array(16));
          const proj = kernelMat4Perspective(
            (55 * Math.PI) / 180,
            width / height,
            0.2,
            80,
            new Float32Array(16),
          );
          const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

          // Floor on layer 0x1 (visible to camera mask 0x1); bough caster on layer 0x2 (casts shadow ONLY when shadowLayerMask includes bit 2!)
          const objects = [
            {
              entityId: 1,
              meshKey: 'floor',
              materialKey: 'stone',
              worldMatrix: makeRigidMat4(0, -0.2, -4.5, 1),
              castShadow: false,
              receiveShadow: true,
              mobility: 'static' as const,
              layerMask: 0x1,
            },
            {
              entityId: 2,
              meshKey: 'bough',
              materialKey: 'bark',
              worldMatrix: makeRigidMat4(-2.2, 2.2, -2.2, 0.055),
              castShadow: true,
              receiveShadow: true,
              mobility: 'static' as const,
              layerMask: 0x2,
            },
          ];

          let ticket = 500;
          const renderStep = async (
            shadowCameraMask: number,
            elapsed: number,
            overrides?: { dirScale?: number; intensity?: number; colorHex?: number },
          ) => {
            const id = ++ticket;
            const lights = buildThreeDirectionalLights({
              shadowCameraMask,
              cameraMask: 0x1,
              ...overrides,
            });
            renderer
              .renderFrame({
                width,
                height,
                deferredPath: true,
                clusterLod: useCluster
                  ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
                  : false,
                virtualShadowMap: {
                  enabled: true,
                  firstLevelExtent: 48,
                  maxPhysicalPages: 1024,
                  maxRasterWindows: 96,
                },
                camera: { viewProj, view, proj, position: eye, near: 0.2, far: 80, cullMask: 0x1 },
                lights,
                skylight: {
                  skyColor: [0.22, 0.24, 0.28],
                  groundColor: [0.1, 0.1, 0.12],
                  intensity: 1.0,
                },
                objects,
                elapsedSeconds: elapsed,
                deltaSeconds: 0.016,
                readbackTicketId: id,
              })
              .unwrap();
            const px = new Uint8Array((await renderer.readbackTicket(id)).unwrap().pixels);
            const diag = renderer.getVirtualShadowMapDiagnostics();
            const tel = await renderer.readVirtualShadowMapTelemetry();
            const own = await renderer.readVirtualShadowMapOwnership();
            return { px, diag, tel, own, effectiveMask: lights[0]?.shadowLayerMask };
          };

          // 1. Cold references for mask=3 (shadow present) vs mask=5 (shadow absent)
          const cold3 = await renderStep(0x3, 0.016);
          renderer.invalidateVirtualShadowMap('all');
          const cold5 = await renderStep(0x5, 0.032);
          const coldDiff = diffPixelsStats(cold3.px, cold5.px);
          expect(coldDiff.diffPixels).toBeGreaterThan(100);

          // 2. Warm mask=3 + verify intensity / color / collinear direction scaling [1,-1,1] -> [3,-3,3] -> [1,-1,1] keep 100% cache hits
          renderer.invalidateVirtualShadowMap('all');
          const warm3 = await renderStep(0x3, 0.048, { dirScale: 1 });
          const baseGen = warm3.diag?.projectionGeneration ?? 0;
          const scaled3 = await renderStep(0x3, 0.064, {
            dirScale: 3,
            intensity: 6.2,
            colorHex: 0xffe4c4,
          });
          const unscaled3 = await renderStep(0x3, 0.08, { dirScale: 1 });
          expect(scaled3.diag?.projectionGeneration).toBe(baseGen);
          expect(unscaled3.diag?.projectionGeneration).toBe(baseGen);
          expect(scaled3.tel?.hitPages).toBe(scaled3.tel?.requestedPages);
          expect(scaled3.tel?.invalidatedRedrawPages).toBe(0);
          expect(unscaled3.tel?.hitPages).toBe(unscaled3.tel?.requestedPages);
          expect(unscaled3.tel?.invalidatedRedrawPages).toBe(0);

          // 3. Mid-way post-record submitFrame failure on 3 -> 5 must NOT lose invalidation on retry!
          injectSubmitFault = true;
          const failedLights5 = buildThreeDirectionalLights({
            shadowCameraMask: 0x5,
            cameraMask: 0x1,
          });
          const failedRes = renderer.renderFrame({
            width,
            height,
            deferredPath: true,
            clusterLod: useCluster
              ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
              : false,
            virtualShadowMap: {
              enabled: true,
              firstLevelExtent: 48,
              maxPhysicalPages: 1024,
              maxRasterWindows: 96,
            },
            camera: { viewProj, view, proj, position: eye, near: 0.2, far: 80, cullMask: 0x1 },
            lights: failedLights5,
            skylight: {
              skyColor: [0.22, 0.24, 0.28],
              groundColor: [0.1, 0.1, 0.12],
              intensity: 1.0,
            },
            objects,
            elapsedSeconds: 0.096,
            deltaSeconds: 0.016,
          });
          expect(failedRes.ok).toBe(false);
          expect(renderer.getVirtualShadowMapDiagnostics()?.submissionState).toBe('discarded');
          expect(renderer.getVirtualShadowMapDiagnostics()?.committedShadowLayerMask).toBe(0x3);

          // 4. Retry 3 -> 5 cleanly removes old shadow (0 diff vs cold5), then 5 -> 3 restores shadow (0 diff vs cold3)!
          const seq5 = await renderStep(0x5, 0.112);
          const seq3Restore = await renderStep(0x3, 0.128);
          const seq5Diff = diffPixelsStats(seq5.px, cold5.px);
          const seq3Diff = diffPixelsStats(seq3Restore.px, cold3.px);
          expect(seq5.diag?.resetReason).toBe('config-changed');
          expect(seq5.diag?.committedShadowLayerMask).toBe(0x5);
          expect(seq5.tel?.hitPages).toBe(0);
          expect(seq5Diff.diffPixels).toBe(0);
          expect(seq3Restore.diag?.resetReason).toBe('config-changed');
          expect(seq3Restore.diag?.committedShadowLayerMask).toBe(0x3);
          expect(seq3Restore.tel?.hitPages).toBe(0);
          expect(seq3Diff.diffPixels).toBe(0);
          expect(seq5.own?.bidirectionalOwnershipErrors).toBe(0);
          expect(seq3Restore.own?.bidirectionalOwnershipErrors).toBe(0);

          const tag = useCluster ? 'cluster' : 'regular';
          saveEvidence(`r2-01-${tag}-cold-mask3.png`, encodePng(width, height, cold3.px));
          saveEvidence(`r2-01-${tag}-cold-mask5.png`, encodePng(width, height, cold5.px));
          saveEvidence(`r2-01-${tag}-seq-3to5.png`, encodePng(width, height, seq5.px));
          saveEvidence(`r2-01-${tag}-seq-5to3.png`, encodePng(width, height, seq3Restore.px));

          return {
            mode: tag,
            effectiveMasks: [warm3.effectiveMask, seq5.effectiveMask, seq3Restore.effectiveMask],
            cold3VsCold5: coldDiff,
            seq5VsCold5: seq5Diff,
            seq3RestoreVsCold3: seq3Diff,
            collinearScaleSteady: {
              generations: [
                warm3.diag?.projectionGeneration,
                scaled3.diag?.projectionGeneration,
                unscaled3.diag?.projectionGeneration,
              ],
              scaledHitPages: scaled3.tel?.hitPages,
              scaledRequestedPages: scaled3.tel?.requestedPages,
              unscaledHitPages: unscaled3.tel?.hitPages,
            },
            transitions: {
              seq5ResetReason: seq5.diag?.resetReason,
              seq5HitPages: seq5.tel?.hitPages,
              seq3ResetReason: seq3Restore.diag?.resetReason,
              seq3HitPages: seq3Restore.tel?.hitPages,
            },
          };
        } finally {
          renderer.dispose();
          kernel.dispose();
          native.destroy();
        }
      };

      const regular = await runMaskMode(false);
      const cluster = await runMaskMode(true);
      saveEvidence(
        'r2-01-shadow-layer-mask-verification.json',
        JSON.stringify({ regular, cluster }, null, 2),
      );
    }, 120_000);
  },
);

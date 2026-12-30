import { readFileSync } from 'node:fs';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  computeJacobianUpscaleFactor,
  decodeEncodedBoundaryWord,
  decodeEncodedJacobianWord,
  decodeEncodedVelocityWord,
  decodeHoleFillPolarVelocity,
  decodeTape,
  openReplayOnGpu,
  prevAtomicBufferIndexCpu,
  type RecorderAttachment,
  replayTemporalUpscalerDiagnosticGrid,
  summarizePasses,
  TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY,
  TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  computeTemporalUpscalerPrevAtomicBufferBytes,
  computeTemporalUpscalerPrevAtomicBufferWords,
  evaluateTemporalUpscalerAtomicOcclusionCapability,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import * as shaderKernels from '@forgeax/engine-shader/kernel-frame';
import type { SkeletonAsset } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, orthographic, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { temporalUpscalerFeedback } from './temporal-upscaler-feedback';
import {
  captureHostGrid,
  createShaderAwareRegistry,
  createSkinnedOrRigidQuad,
  runStage232AtomicLab,
} from './temporal-upscaler-occlusion-reprojection.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

const Z_DEFORM_SURFACE_WGSL = `
#define_import_path stage232::z_deform
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.z += material.currZShift;
  return out;
}

fn deform_vertex_previous(input: SurfaceVertexInput) -> vec3<f32> {
  return input.positionOS + vec3<f32>(0.0, 0.0, material.prevZShift);
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.4, 0.7, 0.9),
    normalize(input.vertexNormalWS),
    0.0,
    0.4,
    vec3<f32>(0.1, 0.15, 0.2),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function scanDrsReadback64(pixels: Uint8Array): { finitePixels: number; maxFgR: number } {
  const f16View = new Uint16Array(pixels.buffer, pixels.byteOffset, 64 * 64 * 4);
  let finitePixels = 0;
  let maxFgR = 0;
  for (let i = 0; i < 64 * 64; i++) {
    const px = i & 63;
    const py = i >> 6;
    const o = i * 4;
    const r = halfFloat.f16ToF32(f16View[o] ?? 0);
    const g = halfFloat.f16ToF32(f16View[o + 1] ?? 0);
    const b = halfFloat.f16ToF32(f16View[o + 2] ?? 0);
    if (Number.isFinite(r + g + b)) finitePixels++;
    if (px >= 24 && px <= 44 && py >= 20 && py <= 44 && r > maxFgR) maxFgR = r;
  }
  return { finitePixels, maxFgR };
}

describe('TemporalUpscaler Stage 23.2 (Part 0 + Part A + Part B + Part C) Dawn GPU suite', () => {
  let rhiDevice: RhiDevice;
  let rhiNative: GPUDevice;
  let rhiRecorder: RecorderAttachment;

  beforeAll(async () => {
    rhiDevice = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    rhiNative = (rhiDevice as unknown as { _nativeGpuDevice: GPUDevice })._nativeGpuDevice;
    rhiRecorder = (await attachGpuDeviceRecorder(rhiNative, {})).unwrap();
  });

  afterAll(() => {
    if (rhiDevice !== undefined) webgpu.disposeDevice(rhiDevice);
  });
  it('Part 0: same-camera 11 -> 10 -> 11 toggle, moving 50%<->100% real pixels (lean & SSR), two size domains, and diagnostics fault injection', {
    timeout: 240_000,
  }, async () => {
    expect('TEMPORAL_UPSCALER_COVERAGE_DATA_CONTRACTS' in shaderKernels).toBe(false);

    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1.4, 1.4, 0.2).unwrap()).unwrap();
    const mat = assets
      .create(Materials.standard({ baseColor: [0.9, 0.35, 0.15, 1], roughness: 0.25 }))
      .unwrap();
    const mover = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-0.4, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 4,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 50 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
            clearColor: new Float32Array([0.02, 0.03, 0.05, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);
    host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();
    try {
      // 1. Same-camera 11 -> 10 -> 11 toggle at 50% input, historyScale=1
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          renderScale: 0.5,
          renderPath: 'deferred',
          deferredSsr: { enabled: false },
        })
        .unwrap();
      const g11First = await captureHostGrid(native, recorder, () => {
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            renderScale: 0.5,
            renderPath: 'deferred',
            deferredSsr: { enabled: false },
          })
          .unwrap();
      });
      const gToSsr = await captureHostGrid(native, recorder, () => {
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            renderScale: 0.5,
            renderPath: 'deferred',
            deferredSsr: { enabled: true },
          })
          .unwrap();
      });
      const gBackLean = await captureHostGrid(native, recorder, () => {
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            renderScale: 0.5,
            renderPath: 'deferred',
            deferredSsr: { enabled: false },
          })
          .unwrap();
      });

      const t11 = traceSinglePixelOnGrid(g11First, undefined, 1, 'primary', 26, 32);
      const tToSsr = traceSinglePixelOnGrid(gToSsr, undefined, 2, 'primary', 26, 32);
      const tBackLean = traceSinglePixelOnGrid(gBackLean, undefined, 3, 'primary', 26, 32);

      // Stripped / missing evidence fault injection
      const strippedGrid = {
        ...g11First,
        previousTemporal: null,
        historyGcs: null,
        stage232: null,
      };
      const strippedTrace = traceSinglePixelOnGrid(strippedGrid, undefined, 1, 'primary', 26, 32);

      expect({
        f1DilatedPrev: g11First.params.dilatedPrev,
        toSsrHistoryValid: gToSsr.params.historyValid,
        toSsrDilatedPrev: gToSsr.params.dilatedPrev,
        toSsrShareDomain: tToSsr.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain,
        backLeanHistoryValid: gBackLean.params.historyValid,
        backLeanDilatedPrev: gBackLean.params.dilatedPrev,
        backLeanShareDomain: tBackLean.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain,
        pixelFiniteAcrossToggle:
          (t11.finalBlend.finalOutputColor.value?.[0] ?? 0) > 0.15 &&
          (tToSsr.finalBlend.finalOutputColor.value?.[0] ?? 0) > 0.15 &&
          (tBackLean.finalBlend.finalOutputColor.value?.[0] ?? 0) > 0.15,
        strippedPhysicalCoverCheck:
          strippedTrace.addressing.bitMatch.previousTemporalPhysicalCoversValidRect,
        strippedShareDomain:
          strippedTrace.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain,
        strippedAnalyzeAccepted: strippedTrace.addressing.analyzeStage.historyAccepted,
        strippedReconAccepted: strippedTrace.addressing.reconstructStage.parallaxAccepted,
      }).toEqual({
        f1DilatedPrev: true,
        toSsrHistoryValid: true,
        toSsrDilatedPrev: true,
        toSsrShareDomain: true,
        backLeanHistoryValid: true,
        backLeanDilatedPrev: false,
        backLeanShareDomain: true,
        pixelFiniteAcrossToggle: true,
        strippedPhysicalCoverCheck: null,
        strippedShareDomain: null,
        strippedAnalyzeAccepted: null,
        strippedReconAccepted: null,
      });

      // 2. Two distinct size domains (32->64 = 32,768 B atomics & 32x32 old Guide; 64->32 = 8,192 B atomics & 64x64 old Guide)
      //    PLUS moving-object 50% <-> 100% real output pixels on both lean and SSR paths!
      for (const ssrEnabled of [false, true] as const) {
        world.set(mover, Transform, { pos: new Float32Array([-0.3, 0, 0]) }).unwrap();
        propagateTransforms(world);
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            renderScale: 0.5,
            renderPath: 'deferred',
            deferredSsr: { enabled: ssrEnabled },
          })
          .unwrap();

        world.set(mover, Transform, { pos: new Float32Array([0.1, 0, 0]) }).unwrap();
        propagateTransforms(world);
        const drsTicket = ssrEnabled ? 9102 : 9101;
        const g32to64 = await captureHostGrid(native, recorder, () => {
          host
            .renderWorld(world, {
              width: 64,
              height: 64,
              renderScale: 1.0,
              renderPath: 'deferred',
              deferredSsr: { enabled: ssrEnabled },
              readbackTicketId: drsTicket,
            })
            .unwrap();
        });
        const rb32to64 = (await host.readbackTicket(drsTicket)).unwrap();
        const drsScan = scanDrsReadback64(rb32to64.pixels);
        expect(drsScan.finitePixels).toBe(64 * 64);
        expect(drsScan.maxFgR).toBeGreaterThan(0.35);
        expect(g32to64.stage232?.atomicPathActive).toBe(true);
        expect(g32to64.stage232?.atomicInputExtent).toEqual([64, 64]);
        expect(computeTemporalUpscalerPrevAtomicBufferBytes(64, 64)).toBe(32768);
        expect(g32to64.stage232?.prevAtomicsByteLength).toBeGreaterThanOrEqual(32768);
        const tr32to64 = traceSinglePixelOnGrid(g32to64, undefined, 4, 'primary', 34, 32);
        const trUncovered = traceSinglePixelOnGrid(g32to64, undefined, 4, 'primary', 18, 32);
        expect(tr32to64.addressing.validRects.previousInput).toEqual([0, 0, 32, 32]);
        expect(tr32to64.finalBlend.finalOutputColor.value?.[0] ?? 0).toBeGreaterThan(0.15);
        expect(trUncovered.finalBlend.finalOutputColor.value?.[0] ?? 1).toBeLessThan(0.12);

        world.set(mover, Transform, { pos: new Float32Array([0.45, 0, 0]) }).unwrap();
        propagateTransforms(world);
        const g64to32 = await captureHostGrid(native, recorder, () => {
          host
            .renderWorld(world, {
              width: 64,
              height: 64,
              renderScale: 0.5,
              renderPath: 'deferred',
              deferredSsr: { enabled: ssrEnabled },
            })
            .unwrap();
        });
        expect(g64to32.stage232?.atomicInputExtent).toEqual([32, 32]);
        expect(computeTemporalUpscalerPrevAtomicBufferBytes(32, 32)).toBe(8192);
        const tr64to32 = traceSinglePixelOnGrid(g64to32, undefined, 5, 'primary', 40, 32);
        const trBorder = traceSinglePixelOnGrid(g64to32, undefined, 5, 'primary', 63, 63);
        expect(tr64to32.addressing.validRects.previousInput).toEqual([0, 0, 64, 64]);
        expect(tr64to32.finalBlend.finalOutputColor.value?.[0] ?? 0).toBeGreaterThan(0.15);
        expect(Number.isFinite(trBorder.finalBlend.finalOutputColor.value?.[0] ?? Number.NaN)).toBe(
          true,
        );
      }

      // 3. GPU recorder diagnostics on onlyAnalyzeCols (24/25) & onlyReconCols (26/27) + layout mismatch fault injection
      const captureLabGrid = async (opts: Parameters<typeof runStage232AtomicLab>[1]) => {
        await rhiNative.queue.onSubmittedWorkDone();
        const pend = rhiRecorder.captureFrame();
        (await rhiRecorder.frameBoundary()).unwrap();
        const labRes = await runStage232AtomicLab(rhiDevice, { ...opts, deferDispose: true });
        await rhiNative.queue.onSubmittedWorkDone();
        (await rhiRecorder.frameBoundary()).unwrap();
        labRes.dispose();
        const tape = decodeTape((await pend).unwrap().bytes).unwrap();
        const gpuLike = (globalThis as unknown as { navigator: { gpu: GPU } }).navigator.gpu;
        const rep = (await openReplayOnGpu(tape, gpuLike)).unwrap();
        try {
          return await replayTemporalUpscalerDiagnosticGrid(tape, rep.replay);
        } finally {
          rep.dispose();
        }
      };

      const gMismatchFault = await captureLabGrid({
        inW: 32,
        inH: 8,
        outW: 64,
        outH: 16,
        mask: 10,
        analyzeMaskOverride: 11,
        pixels: () => ({ motionUv: [0, 0], viewDepth: 4 }),
      });
      const trMismatch = traceSinglePixelOnGrid(gMismatchFault, undefined, 1, 'primary', 25, 8);
      expect(trMismatch.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain).toBe(false);

      // GPU recorder diagnostics on onlyAnalyzeCols (cols 24/25) & onlyReconCols (cols 26/27)
      const curJitX = 0.125 / 32;
      const slopeUv = -2.0 / 32.0;
      const matchEnc = Math.log2(1 + 2.0);
      const mismatchEnc = Math.log2(1 + 20.0);
      const gOnlyAnalyze = await captureLabGrid({
        inW: 32,
        inH: 8,
        outW: 64,
        outH: 16,
        mask: 10,
        jitterUv: [curJitX, 0],
        pixels: (x) => ({ motionUv: [(x - 12) * slopeUv, 0], viewDepth: 2.0 }),
        prevTempFill: (ox) =>
          ox === 24 || ox === 25 ? [0, 0, matchEnc, 0] : [0.25, 0, mismatchEnc, 0],
      });
      const trOnlyAnalyze = traceSinglePixelOnGrid(gOnlyAnalyze, undefined, 1, 'primary', 25, 8);
      expect(trOnlyAnalyze.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain).toBe(true);
      expect(trOnlyAnalyze.addressing.analyzeStage.baseXY[0]).toBe(24);
      expect(trOnlyAnalyze.addressing.analyzeStage.nearestXY[0]).toBe(25);
      expect(trOnlyAnalyze.addressing.analyzeStage.historyAccepted).toBe(true);
      expect(trOnlyAnalyze.addressing.reconstructStage.baseXY[0]).toBe(26);
      expect(trOnlyAnalyze.addressing.reconstructStage.nearestXY[0]).toBe(27);
      expect(trOnlyAnalyze.addressing.reconstructStage.parallaxAccepted).toBe(false);

      const gOnlyRecon = await captureLabGrid({
        inW: 32,
        inH: 8,
        outW: 64,
        outH: 16,
        mask: 10,
        jitterUv: [curJitX, 0],
        pixels: (x, y) =>
          x === 28 && y === 4
            ? { motionUv: [16 / 32, 0], viewDepth: 0.75, prevDeviceZ: 0.5 / 0.75 }
            : { motionUv: [(x - 12) * slopeUv, 0], viewDepth: 2.0 },
        prevTempFill: (ox) =>
          ox === 26 || ox === 27
            ? [(-2.0 * 0.375) / 32, 0, matchEnc, 0]
            : [0.25, 0, mismatchEnc, 0],
      });
      const trOnlyRecon = traceSinglePixelOnGrid(gOnlyRecon, undefined, 1, 'primary', 25, 8);
      expect(trOnlyRecon.addressing.bitMatch.analyzeAndReconstructShareLayoutDomain).toBe(true);
      expect(trOnlyRecon.addressing.analyzeStage.historyAccepted).toBe(false);
      expect(trOnlyRecon.addressing.reconstructStage.parallaxAccepted).toBe(true);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('Part A: DeviceZ delta on fixed-XY Z-approach, camera Z-approach (persp & ortho), skinned, deform_vertex, lateral control, and 3 fault injections', {
    timeout: 240_000,
  }, async () => {
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const { base, proxy, registerCustomMaterial, updateCustomMaterialValues } =
      createShaderAwareRegistry({
        'stage232::z_deform': Z_DEFORM_SURFACE_WGSL,
      });
    const world = new World({ assets: proxy });

    try {
      const box = base.create(createBoxGeometry(2.0, 2.0, 0.4).unwrap()).unwrap();
      const mat = base.create(Materials.standard({ baseColor: [0.2, 0.7, 0.9, 1] })).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: DirectionalLight,
            data: { color: new Float32Array([1, 1, 1]), intensity: 3 },
          },
        )
        .unwrap();

      // 1. Fixed-XY dynamic object approaching camera along Z (pos.z: -4 -> 0, camera at z=4, near=0.5)
      // Exact front-face viewDepth: 7.8 -> 3.8 => exact prevDeviceZ = 0.5 / 7.8 = 0.06410256
      const movingEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -4]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const camEnt = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 50 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();
      propagateTransforms(world);
      host.enableTemporalUpscaler({ renderScale: 1.0 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();

      world.set(movingEnt, Transform, { pos: new Float32Array([0, 0, 0]) }).unwrap();
      propagateTransforms(world);
      const gridApproach = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const passLabels = summarizePasses(gridApproach.model).map((p) => p.label);
      const centerTrace = traceSinglePixelOnGrid(gridApproach, undefined, 1, 'primary', 32, 32);
      const reconCommonSrc = readFileSync(
        new URL('../../../shader/src/temporal-upscaler-reconstruct-common.wgsl', import.meta.url),
        'utf8',
      );
      const dilateW3 =
        gridApproach.stage232?.dilateReprojectionFieldWords?.[(32 * 64 + 32) * 4 + 3] ?? 0;
      const gpuPrevDeviceZ = ((dilateW3 >>> 8) & 0xffffff) * (2.0 / 16777215.0);
      expect(gpuPrevDeviceZ).toBeCloseTo(((50 - 7.8) * 0.5) / ((50 - 0.5) * 7.8), 4);
      expect({
        hasClearPrevPass: passLabels.includes('temporal-upscaler-clear-prev-textures'),
        centerAnalyzeAccepted: centerTrace.addressing.analyzeStage.historyAccepted,
        centerReconAccepted: centerTrace.addressing.reconstructStage.parallaxAccepted,
        centerDisoccluded: centerTrace.validityAndRejection.disoccluded,
        hasGpuReprojectionField: gridApproach.reprojectionField !== null,
        noDuplicateReconJacobian: !reconCommonSrc.includes(
          'fn temporalUpscalerComputeBilateralJacobianAxes',
        ),
      }).toEqual({
        hasClearPrevPass: true,
        centerAnalyzeAccepted: true,
        centerReconAccepted: true,
        centerDisoccluded: false,
        hasGpuReprojectionField: true,
        noDuplicateReconJacobian: true,
      });

      // 2. Lateral planar translation control (Z constant at 0, X: 0 -> 0.4)
      world.set(movingEnt, Transform, { pos: new Float32Array([0.4, 0, 0]) }).unwrap();
      propagateTransforms(world);
      const gridLateral = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const trLateral = traceSinglePixelOnGrid(gridLateral, undefined, 2, 'primary', 36, 32);
      expect(trLateral.addressing.analyzeStage.historyAccepted).toBe(true);
      expect(trLateral.validityAndRejection.disoccluded).toBe(false);

      // 3. Perspective camera approaching static object along Z (cam Z: 7 -> 4)
      world
        .set(movingEnt, Transform, {
          pos: new Float32Array([0, 0, 0]),
          scale: new Float32Array([3, 3, 1]),
        })
        .unwrap();
      world
        .set(camEnt, Transform, {
          pos: new Float32Array([0, 0, 7]),
          quat: quat.fromLookAt(quat.create(), [0, 0, 7], [0, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      propagateTransforms(world);
      for (let settle = 0; settle < 4; settle++) {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      }
      world
        .set(camEnt, Transform, {
          pos: new Float32Array([0, 0, 4]),
          quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      propagateTransforms(world);
      const gridCamPersp = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const trCamPersp = traceSinglePixelOnGrid(gridCamPersp, undefined, 1, 'primary', 32, 32);
      expect(trCamPersp.addressing.analyzeStage.historyAccepted).toBe(true);
      expect(trCamPersp.validityAndRejection.disoccluded).toBe(false);

      // 4. Skinned mesh bone approaching camera along Z (joint Z: -3 -> 0)
      world.despawn(movingEnt);
      const skel: SkeletonAsset = {
        kind: 'skeleton',
        jointCount: 1,
        inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      };
      const skelH = base.create(skel).unwrap();
      const skinQuad = createSkinnedOrRigidQuad(base, true);
      const skinMat = base
        .create(Materials.standard({ baseColor: [0.7, 0.4, 0.9, 1], skinned: true }))
        .unwrap();
      const joint = world
        .spawn({ component: Transform, data: { pos: new Float32Array([0, 0, -3]) } })
        .unwrap() as EntityHandle;
      const skinEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: skinQuad } },
          { component: MeshRenderer, data: { materials: [skinMat] } },
          { component: Skin, data: { skeleton: skelH, joints: new Uint32Array([joint]) } },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      world.set(joint, Transform, { pos: new Float32Array([0, 0, 0]) }).unwrap();
      propagateTransforms(world);
      const gridSkinned = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const trSkinned = traceSinglePixelOnGrid(gridSkinned, undefined, 1, 'primary', 32, 32);
      expect(trSkinned.addressing.analyzeStage.historyAccepted).toBe(true);
      expect(trSkinned.validityAndRejection.disoccluded).toBe(false);

      // 5. Custom surface_v1 deform_vertex + deform_vertex_previous approaching along Z (-3 -> 0)
      world.despawn(skinEnt);
      const rigidQuad = createSkinnedOrRigidQuad(base, false);
      const deformMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'stage232::z_deform',
          parameters: [
            { name: 'currZShift', type: 'f32', default: -3.0 },
            { name: 'prevZShift', type: 'f32', default: -3.0 },
          ],
          values: { currZShift: -3.0, prevZShift: -3.0 },
        }),
      );
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: rigidQuad } },
          { component: MeshRenderer, data: { materials: [deformMat] } },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      updateCustomMaterialValues(deformMat, { currZShift: 0.0, prevZShift: -3.0 });
      const gridDeform = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const trDeform = traceSinglePixelOnGrid(gridDeform, undefined, 1, 'primary', 32, 32);
      expect(trDeform.addressing.analyzeStage.historyAccepted).toBe(true);
      expect(trDeform.validityAndRejection.disoccluded).toBe(false);

      // 6. Four mutually distinct velocity producer branches under non-identity camera transform:
      // Camera advanced along -Z (+2 -> 0) and shifted X (-0.25 -> 0), near = 0.5:
      //   currDeviceZ at viewDepth=4 is 0.5 / 4 = 0.125;
      //   camera-only 2D fallback maps viewDepth=4 -> prevViewDepth_cam = 6 (prevDeviceZ_cam = 0.5 / 6 = 1/12 ~ 0.083333);
      //   moving object approached from true prevViewDepth = 10 (true prevDeviceZ = 0.5 / 10 = 0.05), motionUv = [2/16, 0];
      //   foreground occluder at x >= 13 scatters occluderPrevZ = 0.070 (viewDepth ~ 7.14) into (6, 8) when enabled.
      const nonIdPrevVp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0.25, 0, 0.5, 2.0];
      const nonIdClipToPrev = [1, 0, 0, 0, 0, 1, 0, 0, 0.5, 0, 1.0, 4.0, 0, 0, 0, 1.0];
      const contrastScene = (x: number) =>
        (x % 2 === 0 ? [0.02, 0.5, 0.25, 1] : [0.98, 0.5, 0.25, 1]) as const;

      // Branch 1: Explicit 2D fallback (prevDeviceZ: null -> rg32.y = 0xffffffff -> camera-reprojected 1/12 ~ 0.083333)
      const branch2dFallback = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: () => ({
          motionUv: [2 / 16, 0],
          viewDepth: 4,
          prevDeviceZ: null as unknown as undefined,
          prevTemporalDepth: 10,
          prevTemporalMotionUv: [0, 0],
        }),
      });
      // Branch 2: Wrong-but-valid explicit previous depth (prevDeviceZ: 0.1875 -> opposite Z-delta sign, viewDepth 2.667 != 10)
      const branchWrongPrevZ = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: () => ({
          motionUv: [2 / 16, 0],
          viewDepth: 4,
          prevDeviceZ: 0.1875,
          prevTemporalDepth: 10,
          prevTemporalMotionUv: [0, 0],
        }),
      });
      // Branch 3: Missing previous pose (motionValid: false -> rg32.x = 0xffffffff hard off-screen veto)
      const branchMissingPose = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: () => ({
          motionUv: [2 / 16, 0],
          viewDepth: 4,
          prevDeviceZ: 0.05,
          motionValid: false,
          prevTemporalDepth: 10,
          prevTemporalMotionUv: [0, 0],
        }),
      });
      // Branch 4: True previous state (prevDeviceZ: 0.05 -> viewDepth 10 == prevTemporalDepth 10, accepted in both stages;
      // and when the 0.070 occluder is present, true 0.05 < 0.070 is genuinely rejected by atomic analyze!)
      const branchTrueState = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: () => ({
          motionUv: [2 / 16, 0],
          viewDepth: 4,
          prevDeviceZ: 0.05,
          prevTemporalDepth: 10,
          prevTemporalMotionUv: [0, 0],
        }),
      });
      const branchTrueOccluded = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: (x, y) =>
          x === 14 && y === 8
            ? { motionUv: [8 / 16, 0], viewDepth: 2.0, prevDeviceZ: 1 / 12 }
            : {
                motionUv: [2 / 16, 0],
                viewDepth: 4,
                prevDeviceZ: 0.05,
                prevTemporalDepth: 10,
                prevTemporalMotionUv: [0, 0],
              },
      });
      const branch2dFallbackOccluded = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        prevVpMat: nonIdPrevVp,
        clipToPrevClip: nonIdClipToPrev,
        sceneFill: contrastScene,
        pixels: (x, y) =>
          x === 14 && y === 8
            ? { motionUv: [8 / 16, 0], viewDepth: 2.0, prevDeviceZ: 1 / 12 }
            : {
                motionUv: [2 / 16, 0],
                viewDepth: 4,
                prevDeviceZ: null as unknown as undefined,
                prevTemporalDepth: 10,
                prevTemporalMotionUv: [0, 0],
              },
      });

      const px88 = 8 * 16 + 8;
      const gcsA = (r: typeof branchTrueState) => r.gcsRgba[px88 * 4 + 3] ?? Number.NaN;
      const unpackRfPrevZ = (r: typeof branchTrueState) =>
        halfFloat.f16ToF32((r.rfOut[px88 * 4 + 3] ?? 0) & 0xffff);
      const outRAt16 = (r: typeof branchTrueState) => r.colorRgba[(16 * 32 + 16) * 4] ?? Number.NaN;

      // Raw rg32uint producer encodings are mutually distinct across all 4 branches:
      expect(branch2dFallback.velWords[px88 * 2 + 1]).toBe(0xffffffff); // explicit 2D fallback sentinel
      expect(branchWrongPrevZ.velWords[px88 * 2 + 1]).not.toBe(0xffffffff);
      expect((branchWrongPrevZ.velWords[px88 * 2 + 1] ?? 0) & 1).toBe(0); // bit 0 is pixelAnim=0 on valid prevDeviceZ
      expect(branchWrongPrevZ.velWords[px88 * 2 + 1]).not.toBe(
        branchTrueState.velWords[px88 * 2 + 1],
      );
      expect(branchMissingPose.velWords[px88 * 2]).toBe(0xffffffff); // SCENE_VELOCITY_INVALID_MOTION
      expect(branchTrueState.velWords[px88 * 2 + 1]).not.toBe(0xffffffff);
      expect((branchTrueState.velWords[px88 * 2 + 1] ?? 0) & 1).toBe(0);
      expect(branchTrueState.velWords[px88 * 2]).not.toBe(0xffffffff);

      // Decoded prevDeviceZ in RF word W & first depth delta vs true 0.05:
      expect(unpackRfPrevZ(branch2dFallback)).toBeCloseTo(1 / 12, 3); // 0.083333 (delta +0.033333, != currZ 0.125)
      expect(Math.abs(unpackRfPrevZ(branch2dFallback) - 0.05)).toBeCloseTo(1 / 30, 3);
      expect(unpackRfPrevZ(branchWrongPrevZ)).toBeCloseTo(0.1875, 3); // delta +0.1375
      expect(unpackRfPrevZ(branchTrueState)).toBeCloseTo(0.05, 3); // delta 0

      // Actual stage rejection branches:
      // - 2D fallback (0.0833 > occluder 0.070) misses atomic occlusion in analyze (gcsA=1) and is rejected in reconstruct (6 != 10);
      // - True state with occluder (0.05 < occluder 0.070) is caught directly in atomic analyze (gcsA=0, bit 0x02);
      // - Wrong prevDeviceZ (0.1875 -> 2.667 != 10) is rejected in reconstruct parallax check;
      // - Missing pose (0xffffffff) is hard-vetoed in analyze as offScreen (bit 0x01, gcsA=0) and rejected in reconstruct;
      // - True state without occluder is accepted in both analyze (gcsA=1, mask=0) and reconstruct (blends prevColor at col 12 ~ 13/32 = 0.406 vs raw filtered 0.02)!
      expect(gcsA(branch2dFallback)).toBeGreaterThan(0.5);
      expect(gcsA(branch2dFallbackOccluded)).toBeGreaterThan(0.5); // 2D fallback (1/12) falsely matches occluder (1/12)
      expect(gcsA(branchTrueOccluded)).toBeLessThan(0.5); // true prevDeviceZ (0.05 < 1/12) is rejected in atomic analyze
      expect((branchTrueOccluded.decMask[px88] ?? 0) & 0x02).toBe(0x02);
      expect(gcsA(branchMissingPose)).toBeLessThan(0.5);
      expect((branchMissingPose.decMask[px88] ?? 0) & 0x01).toBe(0x01);
      expect((branchMissingPose.decMask[px88] ?? 0) & 0x02).toBe(0);
      expect(gcsA(branchTrueState)).toBeGreaterThan(0.5);
      expect(branchTrueState.decMask[px88]).toBe(0);
      expect(outRAt16(branchTrueState)).toBeGreaterThan(outRAt16(branch2dFallback) + 0.1);
      expect(outRAt16(branchTrueState)).toBeGreaterThan(outRAt16(branchWrongPrevZ) + 0.1);
      expect(outRAt16(branchTrueState)).toBeGreaterThan(outRAt16(branchMissingPose) + 0.1);
      expect(outRAt16(branch2dFallback)).toBeCloseTo(outRAt16(branchWrongPrevZ), 2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('Part A ortho: orthographic camera approaching static object along Z preserves history acceptance', {
    timeout: 240_000,
  }, async () => {
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(6, 6, 0.2).unwrap()).unwrap();
    const mat = assets.create(Materials.standard({ baseColor: [0.2, 0.8, 0.3, 1] })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    const cam = quat.fromLookAt(quat.create(), [0, 0, 10], [0, 0, 0], [0, 1, 0]);
    const camEnt = world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 10]),
            quat: cam,
          },
        },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.5, far: 25 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
            clearColor: new Float32Array([0, 0, 0, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);
    host.enableTemporalUpscaler({ renderScale: 1.0 }).unwrap();
    try {
      host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      world
        .set(camEnt, Transform, {
          pos: new Float32Array([0.25, 0, 4]),
          quat: quat.fromLookAt(quat.create(), [0.25, 0, 4], [0.25, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      propagateTransforms(world);
      const gridOrtho = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      });
      const centerTrace = traceSinglePixelOnGrid(gridOrtho, undefined, 1, 'primary', 32, 32);
      expect({
        orthoAnalyzeAccepted: centerTrace.addressing.analyzeStage.historyAccepted,
        orthoReconAccepted: centerTrace.addressing.reconstructStage.parallaxAccepted,
        orthoDisoccluded: centerTrace.validityAndRejection.disoccluded,
      }).toEqual({
        orthoAnalyzeAccepted: true,
        orthoReconAccepted: true,
        orthoDisoccluded: false,
      });
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('keeps spatial AA on disoccluded pixels when the winning motion would fill from offscreen', {
    timeout: 240_000,
  }, async () => {
    // Input x=8 moves four pixels. The foreground at x=13 competes for the
    // same previous coordinate, but applying its nine-pixel motion at x=8
    // would leave the viewport. The previous temporal buffer matches the background.
    const run = async (foreground: boolean, offset: boolean) => {
      const lab = await runStage232AtomicLab(rhiDevice, {
        inW: 32,
        inH: 16,
        mask: 11,
        jitterUv: [0.25 / 32, 0.25 / 16],
        sceneFill: (x, y) => (x === 8 && y === 8 ? [0.125, 0.125, 0.125, 1] : [2, 2, 2, 1]),
        pixels: (x) =>
          foreground && Math.abs(x - 13) <= 1
            ? { motionUv: [9 / 32, 0], viewDepth: 1 }
            : { motionUv: [4 / 32, 0], viewDepth: 3 },
        // A high low-frequency match can coexist with a fresh geometric disocclusion.
        decision: [1, 0, 1, 1 / 255],
        spatial: [0, offset ? 15 / 255 : 0, 0, 0],
      });
      const index = 8 * 32 + 8;
      expect((lab.decMask[index] ?? 0) & 0x0b).toBe(foreground ? 2 : 0);
      return lab.colorRgba[(16 * 64 + 16) * 4 + 1] ?? Number.NaN;
    };
    const visible = await run(false, false);
    expect(await run(false, true)).toBeCloseTo(visible, 4);
    const uncovered = await run(true, false);
    expect(await run(true, true)).toBeGreaterThan(uncovered + 0.05);
  });

  it('Part B: PrevAtomicBuffer 0.75 vs 0.25 order-invariant competition, equal depth, ortho 2-slice, col 7/8 tile boundary, 9x9=512 words, hole-fill disocclusion preservation, capability fallback, and 3 fault injections', {
    timeout: 240_000,
  }, async () => {
    expect(computeTemporalUpscalerPrevAtomicBufferWords(9, 9)).toBe(512);
    expect(computeTemporalUpscalerPrevAtomicBufferBytes(9, 9)).toBe(2048);
    expect(
      evaluateTemporalUpscalerAtomicOcclusionCapability({
        supportsCompute: false,
        requiredPrevAtomicsBytes: 8192,
        requiredReprojectionFieldBytes: 16384,
      }),
    ).toEqual({
      supported: false,
      fallbackReason: 'raster-backend-no-compute-storage-atomics',
    });
    expect(
      evaluateTemporalUpscalerAtomicOcclusionCapability({
        supportsCompute: true,
        maxStorageBufferBindingSize: 4096,
        requiredPrevAtomicsBytes: 8192,
        requiredReprojectionFieldBytes: 16384,
      }),
    ).toEqual({
      supported: false,
      fallbackReason: 'max-storage-buffer-binding-size-exceeded',
    });

    {
      // 1. Reverse-Z 0.75 vs 0.25 competing for previous pixel (x=2, y=4): forward & reversed order!
      // Also isolate groups >= 3x3 so 3x3 dilation doesn't merge them:
      // Group A around x=6..8 reprojects to x=2 (motion = +4/16 = +0.25);
      // Group B around x=12..14 reprojects to x=2 (motion = +10/16 = +0.625);
      // Static far pixel at x=2 (motion = 0, prevDeviceZ = 0.25) is uncovered by near surface (0.75) and hole-filled!
      const runCompetition = async (nearAtFirstGroup: boolean, enableHoleFill = true) => {
        return runStage232AtomicLab(rhiDevice, {
          inW: 16,
          inH: 8,
          sceneFill: (x) => (x % 2 === 0 ? [0.01, 0.5, 0.25, 1] : [0.99, 0.5, 0.25, 1]),
          pixels: (x) => {
            if (enableHoleFill && x >= 8 && x <= 10) {
              const z = nearAtFirstGroup ? 0.75 : 0.25;
              return { motionUv: [4 / 16, 0], viewDepth: 0.5 / z, prevDeviceZ: z };
            }
            if (enableHoleFill && x >= 13 && x <= 15) {
              const z = nearAtFirstGroup ? 0.25 : 0.75;
              return { motionUv: [9 / 16, 0], viewDepth: 0.5 / z, prevDeviceZ: z };
            }
            if (x === 5) {
              return {
                motionUv: [0, 0],
                viewDepth: 2.0,
                prevDeviceZ: 0.25,
                prevTemporalDepth: 0.5 / 0.75,
              };
            }
            return { motionUv: [0, 0], viewDepth: 10, validDepth: false };
          },
        });
      };

      const compForward = await runCompetition(true); // near at x=9 (vel +4 px), far at x=14 (vel +9 px)
      const compReversed = await runCompetition(false); // far at x=9 (vel +4 px), near at x=14 (vel +9 px)
      const compNoHoleFill = await runCompetition(true, false); // control without atomic scatter at (5, 4)
      const idx5 = prevAtomicBufferIndexCpu(5, 4, 0, 16, 8);
      const winZForward = halfFloat.f16ToF32(((compForward.atomicsOut[idx5] ?? 0) >>> 18) & 0x3fff);
      const winZReversed = halfFloat.f16ToF32(
        ((compReversed.atomicsOut[idx5] ?? 0) >>> 18) & 0x3fff,
      );
      const winVelForward = decodeHoleFillPolarVelocity(
        (compForward.atomicsOut[idx5] ?? 0) & 0x3ffff,
      );
      const winVelReversed = decodeHoleFillPolarVelocity(
        (compReversed.atomicsOut[idx5] ?? 0) & 0x3ffff,
      );
      expect(winZForward).toBeCloseTo(0.75, 3);
      expect(winZReversed).toBeCloseTo(0.75, 3);
      expect(winVelForward[0]).toBeCloseTo(4.0, 1);
      expect(winVelReversed[0]).toBeCloseTo(9.0, 1);

      // Part 0.1 verification at static uncovered pixel (5, 4) (original col 5, hole-filled +4 px -> col 1):
      // 1) Guide.rgb & Moire read original dilated motion (col 5 -> R = 6 / 34 ~ 0.17647, NOT col 1 -> 2 / 34 ~ 0.05882);
      // 2) Mask preserves disocclusion (0x02) & holeFill (0x08), RF vector is +4 px, RF Jacobian is zeroed (0x7f7f7f7f);
      // 3) Reconstruct consumes the hole-filled RF vector (landing on prevColor col 2..3 ~ 0.094 vs un-filled col 10..11 ~ 0.344).
      const px54 = 4 * 16 + 5;
      const decBitsAt5 = compForward.decMask[px54] ?? 0;
      expect(decBitsAt5 & 0x02).toBe(0x02);
      expect(decBitsAt5 & 0x08).toBe(0x08);
      expect(compForward.gcsRgba[px54 * 4]).toBeCloseTo(6 / 34, 2);
      expect(compForward.gcsRgba[px54 * 4 + 3]).toBeCloseTo(0.0, 4);
      expect(compForward.moireRgba[px54 * 4]).toBeCloseTo(6 / 34, 2);
      expect(compForward.rfOut[px54 * 4 + 1]).toBe(TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN);
      const rfVecAt5 = decodeEncodedVelocityWord(compForward.rfOut[px54 * 4] ?? 0);
      expect((rfVecAt5?.[0] ?? 0) * 16).toBeCloseTo(4.0, 1);
      const reconHoleFilledR = compForward.colorRgba[(8 * 32 + 10) * 4] ?? Number.NaN;
      const reconUnshiftedR = compNoHoleFill.colorRgba[(8 * 32 + 10) * 4] ?? Number.NaN;
      expect(reconHoleFilledR).toBeLessThan(reconUnshiftedR - 0.02);

      // Part 0.1 atomic decision authority controls (legacy prevTemp mismatch must NOT override passing atomic visibility):
      const legacyFailAtomicPass = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        pixels: () => ({
          motionUv: [0, 0],
          viewDepth: 2.0,
          prevDeviceZ: 0.25,
          prevTemporalDepth: 20.0, // legacy prevTemp depth mismatch!
        }),
      });
      const legacyPassAtomicFail = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        pixels: (x) =>
          x >= 9 && x <= 11
            ? { motionUv: [4 / 16, 0], viewDepth: 0.5 / 0.75, prevDeviceZ: 0.75 }
            : {
                motionUv: [0, 0],
                viewDepth: 2.0,
                prevDeviceZ: 0.25,
                prevTemporalDepth: 2.0, // legacy prevTemp matches, atomic occluder 0.75 > 0.25 rejects!
              },
      });
      expect(legacyFailAtomicPass.gcsRgba[px54 * 4 + 3]).toBeGreaterThan(0.5);
      expect((legacyFailAtomicPass.decMask[px54] ?? 0) & 0x02).toBe(0);
      expect(legacyPassAtomicFail.gcsRgba[px54 * 4 + 3]).toBeLessThan(0.5);
      expect((legacyPassAtomicFail.decMask[px54] ?? 0) & 0x02).toBe(0x02);

      const idx2 = prevAtomicBufferIndexCpu(2, 4, 0, 16, 8);

      // 2. Equal depth tie (0.5 vs 0.5 with vel +4 px vs +10 px -> larger encoded u32 word wins deterministically)
      const equalTie = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        pixels: (x) => {
          if (x === 6) return { motionUv: [4 / 16, 0], viewDepth: 1.0, prevDeviceZ: 0.5 };
          if (x === 12) return { motionUv: [10 / 16, 0], viewDepth: 1.0, prevDeviceZ: 0.5 };
          return { motionUv: [0, 0], viewDepth: 10, validDepth: false };
        },
      });
      const tieVel = decodeHoleFillPolarVelocity((equalTie.atomicsOut[idx2] ?? 0) & 0x3ffff);
      expect(tieVel[0]).toBeCloseTo(10.0, 1);

      // 3. Orthographic 23-bit depth + 2-slice 9-bit velocity competition (0.80 vs 0.30)
      const orthoComp = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        isOrtho: true,
        pixels: (x) => {
          if (x >= 5 && x <= 7) {
            return { motionUv: [4 / 16, 0], viewDepth: 25 - 0.3 * 24.5, prevDeviceZ: 0.3 };
          }
          if (x >= 11 && x <= 13) {
            return { motionUv: [10 / 16, 0], viewDepth: 25 - 0.8 * 24.5, prevDeviceZ: 0.8 };
          }
          return { motionUv: [0, 0], viewDepth: 20, validDepth: false };
        },
      });
      const oIdx0 = prevAtomicBufferIndexCpu(2, 4, 0, 16, 8);
      const oIdx1 = prevAtomicBufferIndexCpu(2, 4, 1, 16, 8);
      const oS0 = orthoComp.atomicsOut[oIdx0] ?? 0;
      const oS1 = orthoComp.atomicsOut[oIdx1] ?? 0;
      const orthoWinZ = ((oS0 >>> 9) & 0x7fffff) / 8388607.0;
      const orthoEnc18 = (((oS0 & 0x1ff) << 9) | (oS1 & 0x1ff)) >>> 0;
      expect(orthoWinZ).toBeCloseTo(0.8, 4);
      expect(decodeHoleFillPolarVelocity(orthoEnc18)[0]).toBeCloseTo(10.0, 1);

      // 4. Column 7/8 cross-tile boundary (prevX = 7.5 straddles tile 0 col 7 & tile 1 col 8) + 9x9=512 words + offscreen cull + next-frame clear
      const crossTile9x9 = await runStage232AtomicLab(rhiDevice, {
        inW: 9,
        inH: 9,
        initialAtomicsFill: 0x3b001234, // pre-fill residual poison to prove temporal_upscaler_clear_prev zeroes valid region!
        pixels: (x, y) => {
          // Pixel (8, 4) moves left by 0.5 px -> prev coord = 7.5 (50% col 7 in tile 0, 50% col 8 in tile 1)
          if (x === 8 && y === 4) {
            return { motionUv: [0.5 / 9, 0], viewDepth: 1.0, prevDeviceZ: 0.5 };
          }
          // Pixel (0, 0) moves off-screen (-3 px -> prevX = -2.5 < -0.5) -> must cull without writing!
          if (x === 0 && y === 0) {
            return { motionUv: [3.0 / 9, 0], viewDepth: 0.7, prevDeviceZ: 0.75 };
          }
          return { motionUv: [0, 0], viewDepth: 10, validDepth: false };
        },
      });
      expect(crossTile9x9.atomicWords).toBe(512);
      const idxCol7 = prevAtomicBufferIndexCpu(7, 4, 0, 9, 9);
      const idxCol8 = prevAtomicBufferIndexCpu(8, 4, 0, 9, 9);
      const idxUnwritten = prevAtomicBufferIndexCpu(3, 3, 0, 9, 9);
      const idxOffscreen0 = prevAtomicBufferIndexCpu(0, 0, 0, 9, 9);
      expect((crossTile9x9.atomicsOut[idxCol7] ?? 0) >>> 18).toBeGreaterThan(0);
      expect((crossTile9x9.atomicsOut[idxCol8] ?? 0) >>> 18).toBeGreaterThan(0);
      expect(crossTile9x9.atomicsOut[idxUnwritten]).toBe(0);
      expect(crossTile9x9.atomicsOut[idxOffscreen0]).toBe(0);

      // 5. Three mandatory Part B fault injections on Dawn GPU:
      // Fault B1: skip clear leaves residual 0.90 occluder word that falsely disoccludes next frame's 0.50 static pixel!
      const staleWord = ((halfFloat.f32ToF16(0.9) & 0x3fff) << 18) | 512;
      const faultSkipClear = await runStage232AtomicLab(rhiDevice, {
        inW: 8,
        inH: 8,
        skipClear: true,
        initialAtomicsFill: staleWord,
        pixels: (x, y) =>
          x === 3 && y === 3
            ? { motionUv: [0, 0], viewDepth: 1.0, prevDeviceZ: 0.5, prevTemporalDepth: 1.0 }
            : { motionUv: [0, 0], viewDepth: 10, validDepth: false },
      });
      expect((faultSkipClear.decMask[3 * 8 + 3] ?? 0) & 0x02).toBe(0x02); // falsely disoccluded!

      // Fault B2: invert depth in scatter (1.0 - clampedZ) -> far 0.25 beats near 0.75!
      const faultInvertDepth = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        dilateShaderMutator: (code) =>
          code.replace(
            'let clampedZ = clamp(prevClosestDeviceZ, 0.0, 1.999);',
            'let clampedZ = clamp(1.0 - prevClosestDeviceZ, 0.0, 1.999);',
          ),
        pixels: (x) => {
          if (x >= 5 && x <= 7)
            return { motionUv: [(x - 2) / 16, 0], viewDepth: 0.5 / 0.75, prevDeviceZ: 0.75 };
          if (x >= 11 && x <= 13)
            return { motionUv: [(x - 2) / 16, 0], viewDepth: 2.0, prevDeviceZ: 0.25 };
          return { motionUv: [0, 0], viewDepth: 10, validDepth: false };
        },
      });
      const wrongWinVel = decodeHoleFillPolarVelocity(
        (faultInvertDepth.atomicsOut[idx2] ?? 0) & 0x3ffff,
      );
      expect(wrongWinVel[0]).toBeGreaterThan(9.5); // far surface (+10..11 px) wrongly beat near surface (+4 px)!

      // Fault B3: overlap slice 0 and slice 1 indices in ortho -> corrupts 18-bit hole-fill velocity!
      const faultOverlapSlices = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 8,
        isOrtho: true,
        dilateShaderMutator: (code) =>
          code.replace(
            'let idx1 = temporalUpscalerPrevAtomicBufferIndex(tapU, 1u, inputExtent);',
            'let idx1 = temporalUpscalerPrevAtomicBufferIndex(tapU, 0u, inputExtent);',
          ),
        pixels: (x) =>
          x >= 11 && x <= 13
            ? { motionUv: [(x - 2) / 16, 0], viewDepth: 25 - 0.8 * 24.5, prevDeviceZ: 0.8 }
            : { motionUv: [0, 0], viewDepth: 20, validDepth: false },
      });
      expect(faultOverlapSlices.atomicsOut[oIdx1]).toBe(0); // slice 1 missing, low 9 bits lost!
    }
  });

  it('Part C: dilation ReprojectionField closed-form Jacobian (translation, rotation, zoom, crossing pillar boundary, isolated pixel) and resurrection snapshot override', {
    timeout: 240_000,
  }, async () => {
    {
      // 1. Pure translation (+3.0, -1.5 px): Jacobian = 0 (0x7f7f7f7f), upscaleFactor = 1.0
      const trans = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        pixels: () => ({ motionUv: [3 / 16, -1.5 / 16], viewDepth: 4.0 }),
      });
      const cOff = (8 * 16 + 8) * 4;
      expect(trans.rfOut[cOff + 1]).toBe(TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN);

      // 2. Wheel rotation around (8, 8) with omega = 0.25 rad/frame:
      // v_px(x, y) = (-0.25 * (y - 8), +0.25 * (x - 8)) => col0 = dV/dx = (0, +0.25), col1 = dV/dy = (-0.25, 0)
      const rot = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        pixels: (x, y) => ({
          motionUv: [(-0.25 * (y - 8)) / 16, (0.25 * (x - 8)) / 16],
          viewDepth: 4.0,
        }),
      });
      const rotJac = decodeEncodedJacobianWord(rot.rfOut[cOff + 1] ?? 0);
      expect(rotJac[0]).toBeCloseTo(0.0, 2);
      expect(rotJac[1]).toBeCloseTo(0.25, 1);
      expect(rotJac[2]).toBeCloseTo(-0.25, 1);
      expect(rotJac[3]).toBeCloseTo(0.0, 2);

      // 3. Looming radial zoom around (8, 8): v_px(x, y) = +0.5 * (x - 8, y - 8)
      // => col0 = (0.5, 0), col1 = (0, 0.5), upscaleFactor > 1.0
      const zoom = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        pixels: (x, y) => ({
          motionUv: [(0.5 * (x - 8)) / 16, (0.5 * (y - 8)) / 16],
          viewDepth: 4.0,
        }),
      });
      const zoomJac = decodeEncodedJacobianWord(zoom.rfOut[cOff + 1] ?? 0);
      expect(zoomJac[0]).toBeCloseTo(0.5, 1);
      expect(zoomJac[1]).toBeCloseTo(0.0, 2);
      expect(zoomJac[2]).toBeCloseTo(0.0, 2);
      expect(zoomJac[3]).toBeCloseTo(0.5, 1);
      expect(computeJacobianUpscaleFactor(zoomJac)).toBeGreaterThan(1.3);

      // 4. Opposing crossing objects (foreground pillar cols 7..9 at depth 1.5 moving +2 px right
      //    over background at depth 12.0 moving -2 px left):
      //    - Pillar interior/edge must NOT form a cross-surface velocity-jump Jacobian across the depth cliff!
      //    - Background pixel x=6 adjacent to fast-moving foreground pillar x=7 produces non-trivial 26-bit depth-AA boundary!
      const crossing = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        pixels: (x) =>
          x >= 7 && x <= 9
            ? { motionUv: [2 / 16, 0], viewDepth: 1.5 }
            : { motionUv: [-2 / 16, 0], viewDepth: 12.0 },
      });
      const pillarEdgeJac = decodeEncodedJacobianWord(crossing.rfOut[(8 * 16 + 7) * 4 + 1] ?? 0);
      expect(Math.abs(pillarEdgeJac[0])).toBeLessThan(0.1); // cross-surface jump rejected!
      const bgAdjBound = (crossing.rfOut[(8 * 16 + 6) * 4 + 2] ?? 0) & 0x03ffffff;
      expect(bgAdjBound).not.toBe(TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY);
      expect(decodeEncodedBoundaryWord(bgAdjBound).offset[0]).toBe(1);

      // 5. No trusted neighbors (isolated single valid pixel at (8, 8) surrounded by sky)
      const isolated = await runStage232AtomicLab(rhiDevice, {
        inW: 16,
        inH: 16,
        pixels: (x, y) =>
          x === 8 && y === 8
            ? { motionUv: [1 / 16, 0], viewDepth: 3.0 }
            : { motionUv: [0, 0], viewDepth: 20, validDepth: false },
      });
      expect(isolated.rfOut[cOff + 1]).toBe(TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN);
      expect(((isolated.rfOut[cOff + 2] ?? 0) & 0x80000000) >>> 0).toBe(0); // trustedJacobian === false

      // 6. Resurrection snapshot override under zoomed ClipToResurrectionClip (1.25x scale)
      const rig = temporalUpscalerFeedback(
        rhiDevice,
        (d) => webgpu.createShaderModuleImmediate(rhiDevice, d),
        16,
        32,
      );
      try {
        const snap = Array.from({ length: 16 }, () => [4, 4, 4, 1]).flat();
        const occ = Array.from({ length: 16 }, () => [0.1, 0.1, 0.1, 1]).flat();
        const zoomResMat = [1.25, 0, 0, 0, 0, 1.25, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        for (let i = 0; i < 6; i++) rig.draw(snap, { depth: 2 });
        rig.uploadResurrectionGuide(await rig.read(rig.stages.inputGcs));
        rig.uploadResurrectionHistory(
          Array(32).fill([4, 4, 4, 1]).flat(),
          Array(32).fill([1, 0, 0, 1]).flat(),
        );
        for (let i = 0; i < 4; i++) rig.draw(occ, { depth: 1 });
        const outFrame = rig.draw(snap, { depth: 2, clipToResurrectionClip: zoomResMat });
        const dec = await rig.read(rig.stages.decision, 1);
        const resBit = Math.round((dec[8 * 4 + 3] ?? 0) * 255) & 2;
        expect(resBit).toBe(2);
        const outCol = await rig.read(outFrame.color);
        expect(outCol[16 * 4] ?? 0).toBeCloseTo(4, 1);
      } finally {
        rig.dispose();
      }
    }
  });

  it('Part 0.4: runs true non-atomic compute fallback on Dawn GPU when storage limits are exceeded without RF[0] (0,0) corruption and zeroes active ledger on releaseHistory', {
    timeout: 240_000,
  }, async () => {
    const kernel = await createOwnedHeadlessKernelWithDevice({});
    const cappedHost = KernelRenderHost.create(kernel.kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const normalHost = KernelRenderHost.create(kernel.kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(16, 16, 0.2).unwrap()).unwrap();
    const mat = assets.create(Materials.unlit([0.4, 0.7, 0.9, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    const eye: [number, number, number] = [0, 0, 5];
    const camEnt = world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.5, far: 25 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
            clearColor: new Float32Array([0.1, 0.2, 0.3, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const cappedTemporalUpscaler = cappedHost
      .enableTemporalUpscaler({
        renderScale: 1.0,
        maxStorageBufferBindingSize: 4096, // 64x64 requires 32,768 B atomics & 65,536 B RF -> exceeds 4,096 B!
      })
      .unwrap();
    const normalTemporalUpscaler = normalHost.enableTemporalUpscaler({ renderScale: 1.0 }).unwrap();

    try {
      cappedHost.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      world
        .set(camEnt, Transform, {
          pos: new Float32Array([0.15, 0, 4.5]),
          quat: quat.fromLookAt(quat.create(), [0.15, 0, 4.5], [0.15, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      propagateTransforms(world);
      cappedHost
        .renderWorld(world, { width: 64, height: 64, renderScale: 1.0, readbackTicketId: 9401 })
        .unwrap();
      const cappedRb = (await cappedHost.readbackTicket(9401)).unwrap();
      const cappedInsp = cappedTemporalUpscaler.inspectAtomicOcclusion();
      expect(cappedInsp).toMatchObject({
        active: false,
        fallbackReason: 'max-storage-buffer-binding-size-exceeded',
        prevAtomicsBytes: 0,
        reprojectionFieldBytes: 0,
      });

      const cappedU16 = new Uint16Array(
        cappedRb.pixels.buffer,
        cappedRb.pixels.byteOffset,
        64 * 64 * 4,
      );
      const px00 = [
        halfFloat.f16ToF32(cappedU16[0] ?? 0),
        halfFloat.f16ToF32(cappedU16[1] ?? 0),
        halfFloat.f16ToF32(cappedU16[2] ?? 0),
      ];
      const pxCenter = [
        halfFloat.f16ToF32(cappedU16[(32 * 64 + 32) * 4] ?? 0),
        halfFloat.f16ToF32(cappedU16[(32 * 64 + 32) * 4 + 1] ?? 0),
        halfFloat.f16ToF32(cappedU16[(32 * 64 + 32) * 4 + 2] ?? 0),
      ];
      // Both (0, 0) and interior (32, 32) render the unlit sRGB-encoded [0.4, 0.7, 0.9] -> [0.665, 0.854, 0.955] wall cleanly without RF[0] dummy corruption:
      expect(px00[0]).toBeCloseTo(0.665, 1);
      expect(px00[1]).toBeCloseTo(0.854, 1);
      expect(px00[2]).toBeCloseTo(0.955, 1);
      expect(pxCenter[0]).toBeCloseTo(0.665, 1);
      expect(Math.abs((px00[0] ?? 0) - (pxCenter[0] ?? 0))).toBeLessThan(0.02);
      expect(Math.abs((px00[1] ?? 0) - (pxCenter[1] ?? 0))).toBeLessThan(0.02);

      // Normal active ledger -> releaseHistory (last-view close) -> active=false & 0 bytes -> recovery on next frame:
      normalHost.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      expect(normalTemporalUpscaler.inspectAtomicOcclusion()).toMatchObject({
        active: true,
        fallbackReason: null,
        prevAtomicsBytes: 32768,
        reprojectionFieldBytes: 65536,
      });
      const releasedCount = normalTemporalUpscaler.releaseHistory();
      expect(releasedCount).toBeGreaterThan(0);
      expect(normalTemporalUpscaler.inspectAtomicOcclusion()).toMatchObject({
        active: false,
        fallbackReason: null,
        prevAtomicsBytes: 0,
        reprojectionFieldBytes: 0,
      });
      normalHost.renderWorld(world, { width: 64, height: 64, renderScale: 1.0 }).unwrap();
      expect(normalTemporalUpscaler.inspectAtomicOcclusion().active).toBe(true);
    } finally {
      cappedHost.dispose();
      normalHost.dispose();
      kernel.kernel.dispose();
    }
  });
});

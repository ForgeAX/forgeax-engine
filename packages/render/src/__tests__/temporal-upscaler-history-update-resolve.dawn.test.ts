import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  type RecorderAttachment,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  createTemporalUpscalerKernelFeature,
  TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import { TEXTURE_FORMAT_RGBA16_FLOAT, type TextureId } from '@forgeax/engine-shader/kernel-frame';
import { ok } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import {
  captureHostFrameWithDownstreamAudit,
  evaluateMitchell2xHalfRedAccuracy,
  runStage234ReconstructLab,
  runStage234RejectTheoricLab,
  runStage234ResolveLab,
  runStage234SpatialLab,
} from './temporal-upscaler-history-update-resolve.fixture';
import {
  captureHostGrid,
  createShaderAwareRegistry,
} from './temporal-upscaler-occlusion-reprojection.fixture';
import {
  runComposeTranslucencyGpu,
  runRejectTileLab,
} from './temporal-upscaler-reject-resurrection.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

const ANIMATED_MOVING_WGSL = `
#define_import_path stage234::animated_moving
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let stripe = sin((input.positionWS.x + material.phase) * 5.0) * 0.5 + 0.5;
  let c = mix(vec3<f32>(0.08, 0.16, 0.30), vec3<f32>(0.92, 0.76, 0.22), stripe);
  return SurfaceData(
    c,
    normalize(input.vertexNormalWS),
    0.0,
    0.5,
    c,
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const ANIMATED_MISSING_PREV_WGSL = `
#define_import_path stage234::animated_missing_prev
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.x += 0.0;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let stripe = sin((input.positionWS.x + material.phase) * 5.0) * 0.5 + 0.5;
  let c = mix(vec3<f32>(0.08, 0.16, 0.30), vec3<f32>(0.92, 0.76, 0.22), stripe);
  return SurfaceData(
    c,
    normalize(input.vertexNormalWS),
    0.0,
    0.5,
    c,
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

type FaultableKernel = {
  submitFault?: () => { readonly code: string; readonly hint: string } | undefined;
};

function installOneShotPreSubmitFault(kernel: unknown): () => boolean {
  let armed = true;
  (kernel as FaultableKernel).submitFault = () => {
    if (armed) {
      armed = false;
      return { code: 'injected-pre-submit-fault', hint: 'simulated queue pre-submit failure' };
    }
    return undefined;
  };
  return () => !armed;
}

function clearPreSubmitFault(kernel: unknown): void {
  delete (kernel as FaultableKernel).submitFault;
}

function countNonZeroWords(words: Uint32Array | null): number {
  if (!words) return 0;
  let count = 0;
  for (let i = 0; i < words.length; i++) {
    if ((words[i] ?? 0) !== 0) count++;
  }
  return count;
}

function readStageCenterRgb(
  stage: TemporalUpscalerFrameDiagnosticGrid['resurrectedColor'],
): readonly [number, number, number] {
  if (!stage) return [0, 0, 0];
  const base = ((stage.height >> 1) * stage.width + (stage.width >> 1)) * 4;
  return [stage.rgba[base] ?? 0, stage.rgba[base + 1] ?? 0, stage.rgba[base + 2] ?? 0];
}

function countNonZeroSpatialRg(stage: TemporalUpscalerFrameDiagnosticGrid['spatial']): number {
  if (!stage) return 0;
  let count = 0;
  for (let i = 0; i < stage.rgba.length; i += 4) {
    if ((stage.rgba[i] ?? 0) + (stage.rgba[i + 1] ?? 0) > 0) count++;
  }
  return count;
}

function extractPart01GridMetrics(grid: TemporalUpscalerFrameDiagnosticGrid) {
  const px = 34;
  const py = 32;
  const rec = traceSinglePixelOnGrid(grid, undefined, 2, 'primary', px, py);
  const base = (py * 64 + px) * 4;
  const rfWords = grid.stage232?.consumedReprojectionFieldWords ?? null;
  const outRgba = grid.colorOutput?.rgba;
  const outLuma = outRgba
    ? (outRgba[base] ?? 0) + 2 * (outRgba[base + 1] ?? 0) + (outRgba[base + 2] ?? 0)
    : 0;
  return {
    auxW: grid.dilated?.rgba[base + 3] ?? -1,
    dilatedMotionX: grid.dilated?.rgba[base] ?? 0,
    nonZeroAtomics: countNonZeroWords(grid.stage232?.prevAtomicsWords ?? null),
    rfWordZ: rfWords ? (rfWords[base + 2] ?? 0) : 0,
    jacobianWord: rfWords ? (rfWords[base + 1] ?? 0) : 0,
    disoccluded: rec.validityAndRejection.disoccluded,
    historyAccepted: rec.addressing.reconstructStage.parallaxAccepted,
    disableClamp: rec.validityAndRejection.disableHistoryClamp,
    lfr: rec.validityAndRejection.lowFrequencyRejection,
    outputLuma: outLuma,
  };
}

async function runPart01MovingAnimCase(
  hasPixelAnimation: boolean,
  missingPrevPose: boolean,
): Promise<{
  readonly auxW: number;
  readonly dilatedMotionX: number;
  readonly nonZeroAtomics: number;
  readonly rfWordZ: number;
  readonly jacobianWord: number;
  readonly disoccluded: boolean;
  readonly historyAccepted: boolean | null;
  readonly disableClamp: number;
  readonly lfr: number;
  readonly outputLuma: number;
}> {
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
      'stage234::animated_moving': ANIMATED_MOVING_WGSL,
      'stage234::animated_missing_prev': ANIMATED_MISSING_PREV_WGSL,
    });
  const world = new World({ assets: proxy });

  try {
    host.enableTemporalUpscaler({ renderScale: 1.0, pixelAnimationClamping: true }).unwrap();
    const bgGeo = base.create(createBoxGeometry(10, 10, 0.2).unwrap()).unwrap();
    const fgGeo = base.create(createBoxGeometry(2.6, 2.6, 0.2).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, -2.5]) } },
        { component: MeshFilter, data: { assetHandle: bgGeo } },
        {
          component: MeshRenderer,
          data: { materials: [base.create(Materials.unlit([0.12, 0.14, 0.18, 1])).unwrap()] },
        },
      )
      .unwrap();

    const matH = registerCustomMaterial(
      Materials.standard({
        surfaceModule: 'stage234::animated_moving',
        parameters: [
          { name: 'phase', type: 'f32', default: 0.0 },
          { name: 'reactive', type: 'f32', default: 0.25 },
          { name: 'hasPixelAnimation', type: 'f32', default: hasPixelAnimation ? 1.0 : 0.0 },
        ],
        values: {
          phase: 0.0,
          reactive: 0.25,
          hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
        },
      }),
    );
    const matMissingH = registerCustomMaterial(
      Materials.standard({
        surfaceModule: 'stage234::animated_missing_prev',
        parameters: [
          { name: 'phase', type: 'f32', default: 0.35 },
          { name: 'reactive', type: 'f32', default: 0.25 },
          { name: 'hasPixelAnimation', type: 'f32', default: hasPixelAnimation ? 1.0 : 0.0 },
        ],
        values: {
          phase: 0.35,
          reactive: 0.25,
          hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
        },
      }),
    );

    const movEnt = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-0.25, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: fgGeo } },
        {
          component: MeshRenderer,
          data: { materials: [missingPrevPose ? matMissingH : matH] },
        },
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4.5]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 40 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();
    propagateTransforms(world);
    // Warm up history across 2 frames so temporal history is seeded before measurement frame:
    host.renderWorld(world, { width: 64, height: 64 }).unwrap();
    host.renderWorld(world, { width: 64, height: 64 }).unwrap();

    // Advance material phase AND translate surface to x = +0.25; when missingPrevPose=true, swap the
    // custom deform_vertex surface material so EcsSceneVelocitySync emits real SCENE_VELOCITY_INVALID_MOTION (0xffffffff):
    updateCustomMaterialValues(matH, {
      phase: 0.35,
      reactive: 0.25,
      hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
    });
    world.set(movEnt, Transform, { pos: new Float32Array([0.25, 0, 0]) }).unwrap();
    if (missingPrevPose) {
      world.set(movEnt, MeshRenderer, { materials: [matH] }).unwrap();
    }
    propagateTransforms(world);

    const grid = await captureHostGrid(native, recorder, () => {
      host.renderWorld(world, { width: 64, height: 64 }).unwrap();
    });
    return extractPart01GridMetrics(grid);
  } finally {
    recorder?.dispose();
    host.dispose();
    kernel.dispose();
    native.destroy();
  }
}

describe('TemporalUpscaler Stage 23.4 + Merged Review 23.3 Dawn GPU acceptance suite', () => {
  let rhiDevice: RhiDevice;

  beforeAll(async () => {
    rhiDevice = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  });

  afterAll(() => {
    if (rhiDevice !== undefined) webgpu.disposeDevice(rhiDevice);
  });

  it('Review 23.3 Part 0.1: +4 pixel-animation bit preserves valid motion, atomic winners, in-screen status, and Jacobian while rejecting missing-pose sentinels', {
    timeout: 240_000,
  }, async () => {
    const validOff = await runPart01MovingAnimCase(false, false);
    const validOn = await runPart01MovingAnimCase(true, false);
    const missingOff = await runPart01MovingAnimCase(false, true);
    const missingOn = await runPart01MovingAnimCase(true, true);

    // 1. Valid previous pose: toggling hasPixelAnimation adds +4 to w (0.25 -> 4.25) while keeping identical quantized reactive=0.25,
    //    identical non-sentinel velocity, non-zero atomic occlusion scatter, zero OFFSCREEN bit, and accepted history!
    const qReactive = 4 / 15; // 4-bit GBuffer reactive quantization of 0.25
    expect(validOff.auxW).toBe(halfFloat.f16ToF32(halfFloat.f32ToF16(qReactive)));
    expect(validOn.auxW).toBe(halfFloat.f16ToF32(halfFloat.f32ToF16(4 + qReactive)));
    expect(validOn.auxW - 4).toBeCloseTo(validOff.auxW, 2);
    expect(Math.abs(validOff.dilatedMotionX)).toBeGreaterThan(0.05);
    expect(validOn.dilatedMotionX).toBeCloseTo(validOff.dilatedMotionX, 4);
    expect(validOff.nonZeroAtomics).toBeGreaterThan(500);
    expect(validOn.nonZeroAtomics).toBe(validOff.nonZeroAtomics);
    expect(validOff.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN).toBe(0);
    expect(validOn.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN).toBe(0);
    expect(validOff.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM).toBe(0);
    expect(validOn.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM).toBe(
      TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM,
    );
    expect(validOn.jacobianWord).toBe(validOff.jacobianWord);
    expect(validOff.disoccluded).toBe(false);
    expect(validOn.disoccluded).toBe(false);
    expect(validOff.historyAccepted).toBe(true);
    expect(validOn.historyAccepted).toBe(true);
    // And pixelAnimationActive forces disableHistoryClamp to 0 and changes final shading/history blend:
    expect(validOn.disableClamp).toBe(0);
    expect(
      Math.abs(validOn.outputLuma - validOff.outputLuma) + Math.abs(validOn.lfr - validOff.lfr),
    ).toBeGreaterThan(0);

    // 2. Missing previous pose on live rg32uint producer emits (0xffffffff, 0xffffffff) -> w = 2.0,
    //    zero atomic occlusion scatters, OFFSCREEN = 1, and full disocclusion regardless of hasPixelAnimation:
    expect(missingOff.auxW).toBe(2);
    expect(missingOn.auxW).toBe(2);
    expect(missingOn.nonZeroAtomics).toBe(missingOff.nonZeroAtomics);
    expect(validOff.nonZeroAtomics).toBeGreaterThan(missingOff.nonZeroAtomics + 500);
    expect(missingOff.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN).toBe(
      TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN,
    );
    expect(missingOn.rfWordZ & TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN).toBe(
      TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN,
    );
    expect(missingOff.disoccluded).toBe(true);
    expect(missingOn.disoccluded).toBe(true);
    expect(missingOff.historyAccepted).toBe(false);
    expect(missingOn.historyAccepted).toBe(false);

    // 3. Direct temporal-v1 combined lane check (w = 2.25 vs w = 6.25 = reactive + 2 invalid + 4 pixelAnim):
    //    proves w >= 6.0 never wraps back into valid motion (unlike w = 4.25 which blends history):
    const runDirectW = (dilatedW: number) =>
      runStage234ReconstructLab(rhiDevice, {
        inW: 8,
        inH: 8,
        outW: 16,
        outH: 16,
        histW: 32,
        histH: 32,
        historyValid: true,
        prevValidity: 1.0,
        dilatedW,
        decisionRgba: [1, 1, 0, 1 / 255],
        scenePixel: () => [0.9, 0.9, 0.9, 1],
        prevColorPixel: () => [0.1, 0.1, 0.1, 1],
      });
    const [wValid025, wValid425, wInvalid225, wInvalid625] = await Promise.all([
      runDirectW(0.25),
      runDirectW(4.25),
      runDirectW(2.25),
      runDirectW(6.25),
    ]);
    const cIdx = (16 * 32 + 16) * 4;
    const mIdx = (16 * 32 + 16) * 4;
    expect(wValid025.color[cIdx] ?? 1).toBeLessThan(0.5);
    expect(wValid425.color[cIdx] ?? 1).toBeLessThan(0.5);
    expect(wValid025.metadataBytes[mIdx] ?? 0).toBe(200);
    expect(wValid425.metadataBytes[mIdx] ?? 0).toBe(wValid025.metadataBytes[mIdx]);
    expect(wInvalid225.color[cIdx] ?? 0).toBeCloseTo(0.9, 2);
    expect(wInvalid625.color[cIdx] ?? 0).toBeCloseTo(0.9, 2);
    expect(wInvalid225.metadataBytes[mIdx] ?? 0).toBe(35);
    expect(wInvalid625.metadataBytes[mIdx] ?? 0).toBe(wInvalid225.metadataBytes[mIdx]);
  });

  it('Review 23.3 Part 0.2 & 0.3: batch-scoped commit/discard (A fails -> B succeeds -> A retries, abortFrameBatch, ownsPool, F62/F93 reuse failure) and rolling resurrection selector through F95', {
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

    try {
      const temporalUpscaler = host
        .enableTemporalUpscaler({ renderScale: 0.5, resurrection: true, resurrectionInterval: 31 })
        .unwrap();
      const box = assets.create(createBoxGeometry(6, 6, 0.2).unwrap()).unwrap();
      const matH = assets.create(Materials.unlit([0.85, 0.15, 0.15, 1])).unwrap();
      const boxEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [matH] } },
        )
        .unwrap();
      const camA = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      const camB = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0.5, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0.5, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.25,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      const viewKeyA = `camera:${Number(camA)}`;
      const viewKeyB = `camera:${Number(camB)}`;
      const usedStoredAtHistory: Array<number | null> = [];
      const usedSlotHistory: Array<0 | 1 | null> = [];

      // Commit F0..F30 on view-a (F0 stores red + exp=1.0 into slot 0):
      const recordCommittedFrame = () => {
        const insp = temporalUpscaler.inspectResurrection(viewKeyA);
        usedStoredAtHistory.push(insp.lastUsedSourceStoredAt ?? null);
        usedSlotHistory.push(insp.lastUsedSourceSlot ?? null);
        return insp;
      };
      for (let f = 0; f <= 30; f++) {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
        recordCommittedFrame();
      }
      expect(temporalUpscaler.inspectResurrection(viewKeyA).accumulatedFrameCount).toBe(31);
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[0]).toMatchObject({
        storedAt: 0,
        age: 31,
        exposure: 1.0,
      });
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[1].storedAt).toBeUndefined();

      // 1. Cross-view pre-queue-submit failure at F31: view-a fails -> view-b commits -> view-a must remain untouched!
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 3.75,
        })
        .unwrap();
      const faultHitF31 = installOneShotPreSubmitFault(kernel);
      const failA31 = host.renderWorld(world, {
        width: 64,
        height: 64,
        cameraEntity: camA,
      });
      expect(failA31.ok).toBe(false);
      expect(faultHitF31()).toBe(true);
      clearPreSubmitFault(kernel);

      // Now view-b commits cleanly on the SAME shared historyPool:
      host.renderWorld(world, { width: 64, height: 64, cameraEntity: camB }).unwrap();
      expect(temporalUpscaler.inspectResurrection(viewKeyB).accumulatedFrameCount).toBe(1);
      // view-a MUST STILL be at accumulatedFrameCount=31 with slot 1 empty and exposure=1.0!
      const afterB = temporalUpscaler.inspectResurrection(viewKeyA);
      expect(afterB.accumulatedFrameCount).toBe(31);
      expect(afterB.slots[0]).toMatchObject({ storedAt: 0, age: 31, exposure: 1.0 });
      expect(afterB.slots[1].storedAt).toBeUndefined();

      // Also test abortFrameBatch + aborted cameraCut (historyVersion=1) + skipTemporal before retrying F31:
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 1.0,
          historyVersion: 1,
        })
        .unwrap();
      host.beginFrameBatch();
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          cameraEntity: camA,
        })
        .unwrap();
      host.abortFrameBatch();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 1.0,
          historyVersion: 0,
        })
        .unwrap();
      expect(temporalUpscaler.inspectResurrection(viewKeyA).accumulatedFrameCount).toBe(31);
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[0]).toMatchObject({
        storedAt: 0,
        age: 31,
        exposure: 1.0,
      });

      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          cameraEntity: camA,
          skipTemporal: true,
        })
        .unwrap();
      expect(temporalUpscaler.inspectResurrection(viewKeyA).accumulatedFrameCount).toBe(31);
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[1].storedAt).toBeUndefined();

      // Retry F31 on view-a with distinct green color & exposure 1.5 -> stores into slot 1 at storedAt = 31:
      world
        .set(boxEnt, MeshRenderer, {
          materials: [assets.create(Materials.unlit([0.15, 0.85, 0.2, 1])).unwrap()],
        })
        .unwrap();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 1.5,
        })
        .unwrap();
      host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
      const afterF31 = recordCommittedFrame();
      expect(afterF31.accumulatedFrameCount).toBe(32);
      expect(afterF31.slots[1]).toMatchObject({ storedAt: 31, age: 1, exposure: 1.5 });

      // Advance F32..F61, capturing F33 on GPU to verify F33 STILL binds F0 (red, slot 0), NOT F31 (green, slot 1)!
      for (let f = 32; f <= 61; f++) {
        if (f === 33) {
          const gridF33 = await captureHostGrid(native, recorder, () => {
            host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
          });
          expect(gridF33.resurrectedColor).not.toBeNull();
          const [r33, g33] = readStageCenterRgb(gridF33.resurrectedColor);
          expect(r33).toBeGreaterThan(0.5);
          expect(g33).toBeLessThan(0.35);
        } else {
          host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
        }
        recordCommittedFrame();
      }

      // 2. At F62 (first overwrite of existing slot 0!): inject pre-submit failure with yellow + exp=4.0,
      //    then let view-b commit, and verify slot 0 STILL holds F0 (storedAt=0, exp=1.0, red GPU texture intact)!
      world
        .set(boxEnt, MeshRenderer, {
          materials: [assets.create(Materials.unlit([0.95, 0.9, 0.1, 1])).unwrap()],
        })
        .unwrap();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 4.0,
        })
        .unwrap();
      installOneShotPreSubmitFault(kernel);
      expect(host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).ok).toBe(false);
      clearPreSubmitFault(kernel);
      host.renderWorld(world, { width: 64, height: 64, cameraEntity: camB }).unwrap();
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[0]).toMatchObject({
        storedAt: 0,
        age: 62,
        exposure: 1.0,
      });
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[1]).toMatchObject({
        storedAt: 31,
        age: 31,
        exposure: 1.5,
      });

      // Retry F62 cleanly with blue [0.12, 0.22, 0.88] + exp=2.0 -> reads F31 (green, slot 1) while replacing slot 0!
      world
        .set(boxEnt, MeshRenderer, {
          materials: [assets.create(Materials.unlit([0.12, 0.22, 0.88, 1])).unwrap()],
        })
        .unwrap();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 2.0,
        })
        .unwrap();
      const gridF62 = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
      });
      // At F62, GPU read slot 1 (F31 green-dominant):
      const [, g62, b62] = readStageCenterRgb(gridF62.resurrectedColor);
      expect(g62).toBeGreaterThan(0.5);
      expect(b62).toBeLessThan(0.4);
      const afterF62 = recordCommittedFrame();
      expect(afterF62.lastUsedSourceSlot).toBe(1);
      expect(afterF62.lastCommittedStoreSlot).toBe(0);
      expect(afterF62.slots[0]).toMatchObject({ storedAt: 62, age: 1, exposure: 2.0 });

      // Advance F63..F92: check F63 diagnostic distinction (lastUsed=31 vs nextSelectable=62) and F64 GPU read of F62 (blue)!
      for (let f = 63; f <= 92; f++) {
        if (f === 64) {
          const gridF64 = await captureHostGrid(native, recorder, () => {
            host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
          });
          const [, g64, b64] = readStageCenterRgb(gridF64.resurrectedColor);
          expect(b64).toBeGreaterThan(0.5);
          expect(g64).toBeLessThan(0.4);
        } else {
          host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
        }
        const insp = recordCommittedFrame();
        if (f === 63) {
          // Diagnostic distinction right after F63 commits: F63 used storedAt=31, while next frame F64 will select storedAt=62!
          expect(insp.lastUsedSourceStoredAt).toBe(31);
          expect(insp.nextSourceStoredAt).toBe(62);
          expect(insp.lastUsedSourceSlot).toBe(1);
          expect(insp.activeSourceSlot).toBe(0);
        }
      }

      // 3. At F93 (second overwrite, replacing slot 1 while reading slot 0!):
      //    First inject pre-submit failure at F93 + view-b commit -> verify slot 1 STILL holds F31 (storedAt=31, exp=1.5)!
      world
        .set(boxEnt, MeshRenderer, {
          materials: [assets.create(Materials.unlit([0.9, 0.1, 0.9, 1])).unwrap()],
        })
        .unwrap();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 4.5,
        })
        .unwrap();
      installOneShotPreSubmitFault(kernel);
      expect(host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).ok).toBe(false);
      clearPreSubmitFault(kernel);
      host.renderWorld(world, { width: 64, height: 64, cameraEntity: camB }).unwrap();
      expect(temporalUpscaler.inspectResurrection(viewKeyA).slots[1]).toMatchObject({
        storedAt: 31,
        age: 62,
        exposure: 1.5,
      });

      // Retry F93 cleanly with cyan [0.1, 0.82, 0.86] + exp=2.5 -> reads slot 0 (F62 blue) while replacing slot 1!
      world
        .set(boxEnt, MeshRenderer, {
          materials: [assets.create(Materials.unlit([0.1, 0.82, 0.86, 1])).unwrap()],
        })
        .unwrap();
      world
        .set(camA, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 2.5,
        })
        .unwrap();
      const gridF93 = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
      });
      // F93 read F62 (blue: B > 0.5, G < 0.4), proving zero read/write collision with cyan store into slot 1!
      const [, g93, b93] = readStageCenterRgb(gridF93.resurrectedColor);
      expect(b93).toBeGreaterThan(0.5);
      expect(g93).toBeLessThan(0.4);
      const afterF93 = recordCommittedFrame();
      expect(afterF93.lastUsedSourceSlot).toBe(0);
      expect(afterF93.lastCommittedStoreSlot).toBe(1);
      expect(afterF93.slots[1]).toMatchObject({ storedAt: 93, age: 1, exposure: 2.5 });

      // F94 uses storedAt=62 (slot 0), while nextSelectable flips to storedAt=93 (slot 1):
      host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
      const afterF94 = recordCommittedFrame();
      expect(afterF94.lastUsedSourceStoredAt).toBe(62);
      expect(afterF94.nextSourceStoredAt).toBe(93);

      // F95 reads the newly replaced slot 1 (F93 cyan: BOTH G > 0.5 and B > 0.5)!
      const gridF95 = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: camA }).unwrap();
      });
      const [, g95, b95] = readStageCenterRgb(gridF95.resurrectedColor);
      expect(g95).toBeGreaterThan(0.5);
      expect(b95).toBeGreaterThan(0.5);
      recordCommittedFrame();

      // Verify full F32/33/61/62/63/64/72/93/94/95 rolling-index source table:
      expect(usedStoredAtHistory[32]).toBe(0);
      expect(usedStoredAtHistory[33]).toBe(0);
      expect(usedStoredAtHistory[61]).toBe(0);
      expect(usedStoredAtHistory[62]).toBe(31);
      expect(usedStoredAtHistory[63]).toBe(31);
      expect(usedStoredAtHistory[64]).toBe(62);
      expect(usedStoredAtHistory[72]).toBe(62);
      expect(usedStoredAtHistory[93]).toBe(62);
      expect(usedSlotHistory[93]).toBe(0);
      expect(usedStoredAtHistory[94]).toBe(62);
      expect(usedStoredAtHistory[95]).toBe(93);
      expect(usedSlotHistory[95]).toBe(1);
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('Review 23.3 Part 0.2b: standalone owned-pool (ownsPool = true) pre-submit failure preserves frame state', {
    timeout: 240_000,
  }, async () => {
    // Standalone owned-pool (`ownsPool = true`) pre-submit failure verification:
    const ownedCtx = await createOwnedHeadlessKernelWithDevice();
    const ownedHost = KernelRenderHost.create(ownedCtx.kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const ownedAssets = new AssetRegistry();
    const ownedWorld = new World({ assets: ownedAssets });
    const ownedAssetApi = (
      ownedHost as unknown as {
        readonly assets: Parameters<typeof createTemporalUpscalerKernelFeature>[0];
      }
    ).assets;
    const ownedTemporalUpscaler = createTemporalUpscalerKernelFeature(ownedAssetApi, {
      resurrection: true,
      resurrectionInterval: 31,
      hdrFormat: 'rgba16float',
    }).unwrap();
    try {
      ownedHost.installKernelFeature(ownedTemporalUpscaler.opaqueFeature).unwrap();
      ownedHost.installKernelFeature(ownedTemporalUpscaler.feature).unwrap();
      const g = ownedAssets.create(createBoxGeometry(4, 4, 0.2).unwrap()).unwrap();
      ownedWorld
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: g } },
          {
            component: MeshRenderer,
            data: { materials: [ownedAssets.create(Materials.unlit([0.4, 0.5, 0.6, 1])).unwrap()] },
          },
        )
        .unwrap();
      ownedWorld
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
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      propagateTransforms(ownedWorld);

      ownedHost.renderWorld(ownedWorld, { width: 32, height: 32 }).unwrap();
      expect(ownedTemporalUpscaler.inspectResurrection().accumulatedFrameCount).toBe(1);

      installOneShotPreSubmitFault(ownedCtx.kernel);
      expect(ownedHost.renderWorld(ownedWorld, { width: 32, height: 32 }).ok).toBe(false);
      clearPreSubmitFault(ownedCtx.kernel);
      // Owned pool MUST NOT have advanced during onEncoded when queue submit failed!
      expect(ownedTemporalUpscaler.inspectResurrection().accumulatedFrameCount).toBe(1);

      ownedHost.renderWorld(ownedWorld, { width: 32, height: 32 }).unwrap();
      expect(ownedTemporalUpscaler.inspectResurrection().accumulatedFrameCount).toBe(2);
    } finally {
      ownedTemporalUpscaler.dispose();
      ownedHost.dispose();
      ownedCtx.kernel.dispose();
      ownedCtx.native.destroy();
    }
  });

  it('Review 23.3 Part 0.4: pure shading-measured rejection without synthetic in-place translucency score overrides (Compute + Raster) and tight ValidRect border check', {
    timeout: 240_000,
  }, async () => {
    // 1. Compute + Raster zero-gain vs real-gain control (even when legacy translucency/closer bits are present):
    for (const raster of [false, true]) {
      const zeroGain = await runRejectTileLab(rhiDevice, {
        inW: 16,
        inH: 16,
        raster,
        rawPrev: (x, y) => (x === 2 && y === 2 ? [1 - 0.25, 0, 0, 1] : [1 - 0.625, 0, 0, 1]),
        rawRes: () => [1 - 0.625, 0, 0, 1],
      });
      // Center pixel (8, 8) has equal measured prevRejection = candRejection = 0.625 (zero gain):
      // MUST NOT resurrect or force rejection to 1.0!
      expect(zeroGain.pixelAt(8, 8).resurrected).toBe(false);
      expect(zeroGain.pixelAt(8, 8).rejection).toBeCloseTo(0.625, 2);

      const realGain = await runRejectTileLab(rhiDevice, {
        inW: 16,
        inH: 16,
        raster,
        rawPrev: () => [1 - 0.35, 0, 0, 1],
        rawRes: () => [1 - 0.9, 0, 0, 1],
      });
      expect(realGain.pixelAt(8, 8).resurrected).toBe(true);
      expect(realGain.pixelAt(8, 8).rejection).toBeCloseTo(0.9, 2);

      // 2. Tight ValidRect [4, 4, 12, 12] border check in composeTranslucency (Compute + Raster):
      //    Out-of-rect texels carry extreme poison [500, 0, 500, 0], while in-rect edge x=4 has step 1.0 vs 0.2 for x>=5.
      //    With hasTranslucencyAnimation=true (3x3 tent blur clamped to ValidRect), pixel (4, 8) must match
      //    expected clamped 3x3 tent blur (6 * 1.0 + 3 * 0.2) / 9 = 0.7333 in GCS space with ZERO poison leakage!
      const comp = await runComposeTranslucencyGpu(rhiDevice, {
        inW: 12,
        inH: 12,
        physW: 16,
        physH: 16,
        raster,
        hasTransAnim: true,
        transAnimAt: () => true,
        pixelAnimAt: () => true,
        validRect: [4, 4, 12, 12],
        // Opaque input viewport is [0, 0, 12, 12] inside a 16x16 physical DRS target:
        opaqueAt: (x, y) => (x >= 12 || y >= 12 ? [500, 0, 500, 1] : [0.2, 0.5, 0.2, 1]),
        // Separate translucency validRect is [4, 4, 12, 12]; outside carries [500, 0, 500, 0.5] poison:
        transAt: (x, y) =>
          x < 4 || x >= 12 || y < 4 || y >= 12
            ? [500, 0, 500, 0.5]
            : x === 4 || x === 11
              ? [0.8, 0.0, 0.0, 0.5]
              : [0.1, 0.0, 0.0, 0.5],
      });
      const minEdgePx = comp.gcsAt(4, 8);
      const maxEdgePx = comp.gcsAt(11, 8);
      const innerPx = comp.gcsAt(8, 8);
      const outOfTransInOpaquePx = comp.gcsAt(2, 2);
      // Zero 500-poison leaked into blue channel at BOTH tight borders x=4 (validMin) and x=11 (validMax/inputSize-1):
      // Clean composed blue = 0.2 * 0.5 + 0 = 0.1 => GCS(0.1) = 0.1 / 0.27 = 0.37037 (poison would jump > 0.95!):
      expect(minEdgePx[2]).toBeCloseTo(0.1 / 0.27, 2);
      expect(maxEdgePx[2]).toBeCloseTo(0.1 / 0.27, 2);
      expect(innerPx[2]).toBeCloseTo(0.1 / 0.27, 2);
      // Expected clamped 3x3 tent blur at x=4: 6/9 weight on x=4 (0.9) + 3/9 weight on x=5 (0.2) = 2.0 / 3 = 0.6667 => GCS = 0.6667 / 0.8367 = 0.7968:
      expect(minEdgePx[0]).toBeCloseTo(0.725 / (0.725 + 0.17), 2);
      expect(maxEdgePx[0]).toBeCloseTo(0.725 / (0.725 + 0.17), 2);
      expect(minEdgePx[0]).toBeGreaterThan(innerPx[0] + 0.2);
      // Outside translucency validRect at (2, 2), opaque [0.2, 0.5, 0.2] stays uncontaminated by separateTransTex poison:
      expect(outOfTransInOpaquePx[2]).toBeCloseTo(0.2 / 0.37, 2);
    }

    // 3. Default in-place composite host vs explicit separate translucency host capability & glass-exit comparison:
    for (const separate of [false, true]) {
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
      let sepOpaqueTex: TextureId | undefined;
      let sepTransTex: TextureId | undefined;
      try {
        if (separate) {
          const pxCnt = 32 * 32;
          const opqBytes = new Uint16Array(pxCnt * 4);
          const trnBytes = new Uint16Array(pxCnt * 4);
          for (let i = 0; i < pxCnt; i++) {
            opqBytes[i * 4] = halfFloat.f32ToF16(0.2);
            opqBytes[i * 4 + 1] = halfFloat.f32ToF16(0.45);
            opqBytes[i * 4 + 2] = halfFloat.f32ToF16(0.75);
            opqBytes[i * 4 + 3] = halfFloat.f32ToF16(1.0);
            trnBytes[i * 4 + 3] = halfFloat.f32ToF16(1.0);
          }
          const hostAssets = (
            host as unknown as {
              readonly assets: Parameters<typeof createTemporalUpscalerKernelFeature>[0];
            }
          ).assets;
          sepOpaqueTex = hostAssets
            .createTexture(
              {
                width: 32,
                height: 32,
                format: TEXTURE_FORMAT_RGBA16_FLOAT,
                usage: 0x04 | 0x02,
                label: 'test-sep-opaque',
              },
              new Uint8Array(opqBytes.buffer),
            )
            .unwrap();
          sepTransTex = hostAssets
            .createTexture(
              {
                width: 32,
                height: 32,
                format: TEXTURE_FORMAT_RGBA16_FLOAT,
                usage: 0x04 | 0x02,
                label: 'test-sep-trans',
              },
              new Uint8Array(trnBytes.buffer),
            )
            .unwrap();
          host
            .installKernelFeature({
              name: 'test.inject.separate.trans',
              stage: 'before-post',
              before: ['kernel.temporalUpscaler'],
              enabled: true,
              install(builder, targets) {
                const tr = builder.importTexture(
                  'test-sep-trans-imp',
                  { format: 'rgba16float' },
                  () => sepTransTex as TextureId,
                );
                const op = builder.importTexture(
                  'test-sep-opaque-imp',
                  { format: 'rgba16float' },
                  () => sepOpaqueTex as TextureId,
                );
                if (!tr.ok) return tr;
                if (!op.ok) return op;
                targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY, tr.value);
                targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY, op.value);
                return ok(undefined);
              },
            })
            .unwrap();
        }

        const temporalUpscaler = host
          .enableTemporalUpscaler({
            renderScale: 1.0,
            resurrection: true,
            resurrectionInterval: 31,
          })
          .unwrap();
        const bg = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
        const glass = assets.create(createBoxGeometry(4, 4, 0.1).unwrap()).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, -1]) } },
            { component: MeshFilter, data: { assetHandle: bg } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.2, 0.45, 0.75, 1])).unwrap()] },
            },
          )
          .unwrap();
        const glassEnt = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 50]) } },
            { component: MeshFilter, data: { assetHandle: glass } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(Materials.unlit([0.7, 0.2, 0.05, 1], { blendMode: 'additive' }))
                    .unwrap(),
                ],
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
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
              },
            },
          )
          .unwrap();

        propagateTransforms(world);
        for (let f = 0; f < 62; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }
        expect(temporalUpscaler.inspectTranslucency().capabilityStatus).toBe(
          separate
            ? 'separate-translucency-composed-pre-rejection'
            : 'in-place-transparent-no-separate-translucency-target',
        );

        // Glass enters for 3 frames, then exits back behind camera -> real shading gain resurrects clean background!
        world.set(glassEnt, Transform, { pos: new Float32Array([0, 0, 0.5]) }).unwrap();
        propagateTransforms(world);
        for (let f = 0; f < 3; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }
        world.set(glassEnt, Transform, { pos: new Float32Array([0, 0, 50]) }).unwrap();
        propagateTransforms(world);
        const exitGrid = await captureHostGrid(native, recorder, () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        const centerOut = (16 * 32 + 16) * 4;
        // Clean blue background [0.2, 0.45, 0.75] restored with minimal red contamination:
        expect(exitGrid.colorOutput?.rgba[centerOut + 2] ?? 0).toBeGreaterThan(0.6);
        expect(exitGrid.colorOutput?.rgba[centerOut] ?? 1).toBeLessThan(0.3);
      } finally {
        const hostAssets = (
          host as unknown as {
            readonly assets: Parameters<typeof createTemporalUpscalerKernelFeature>[0];
          }
        ).assets;
        if (sepOpaqueTex !== undefined) hostAssets.destroyTexture(sepOpaqueTex);
        if (sepTransTex !== undefined) hostAssets.destroyTexture(sepTransTex);
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }
  });

  it('Stage 23.4 Part A: pre-allocation dimension/budget downgrade (2x -> 1x with reason), r=1 vs r=2 (N, h, clamp, invVel, rej=0.875), and 4-way (s, r) cross-matrix + s/r swap fault', {
    timeout: 240_000,
  }, async () => {
    // 1. Pre-allocation downgrade checks on real KernelRenderHost before allocating history textures:
    const inspectHostBudgetCase = async (
      temporalUpscalerOpts: Parameters<KernelRenderHost['enableTemporalUpscaler']>[0],
    ) => {
      const ctx = await createOwnedHeadlessKernelWithDevice();
      const host = KernelRenderHost.create(ctx.kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      try {
        const box = assets.create(createBoxGeometry(4, 4, 0.2).unwrap()).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.3, 0.5, 0.7, 1])).unwrap()] },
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
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
              },
            },
          )
          .unwrap();
        propagateTransforms(world);
        const temporalUpscaler = host.enableTemporalUpscaler(temporalUpscalerOpts).unwrap();
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
        return temporalUpscaler.inspectHistoryBudget();
      } finally {
        host.dispose();
        ctx.kernel.dispose();
        ctx.native.destroy();
      }
    };

    expect(
      await inspectHostBudgetCase({ renderScale: 0.5, historyScale: 2, maxTextureDimension2D: 96 }),
    ).toMatchObject({
      requestedHistoryScale: 2,
      historyScale: 1,
      effectiveHistoryRatio: 1,
      historyExtent: { width: 64, height: 64 },
      downgraded: true,
      downgradeReason: 'max-texture-dimension-exceeded',
    });

    expect(
      await inspectHostBudgetCase({
        renderScale: 0.5,
        historyScale: 2,
        maxHistoryPersistentBytes: 16384,
      }),
    ).toMatchObject({
      requestedHistoryScale: 2,
      historyScale: 1,
      effectiveHistoryRatio: 1,
      historyExtent: { width: 64, height: 64 },
      downgraded: true,
      downgradeReason: 'max-history-budget-exceeded',
    });

    expect(
      await inspectHostBudgetCase({
        renderScale: 0.5,
        historyScale: 2,
        maxSingleResourceBytes: 32768,
      }),
    ).toMatchObject({
      requestedHistoryScale: 2,
      historyScale: 1,
      effectiveHistoryRatio: 1,
      historyExtent: { width: 64, height: 64 },
      downgraded: true,
      downgradeReason: 'max-single-resource-bytes-exceeded',
    });

    expect(await inspectHostBudgetCase({ renderScale: 0.5, historyScale: 2 })).toMatchObject({
      requestedHistoryScale: 2,
      historyScale: 2,
      effectiveHistoryRatio: 2,
      historyExtent: { width: 128, height: 128 },
      downgraded: false,
      downgradeReason: 'none',
    });

    // 2. GPU verification of r=1 (N=16, h=0.0625, amp=0.75, invVel=1.0, rej=0.875)
    //    vs r=2 (N=4, h=0.25, amp=0.0, invVel=0.5, rej=0.875):
    const r1First = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 8,
      histH: 1,
      historyValid: false,
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    const r2First = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 16,
      histH: 1,
      historyValid: false,
      jitterUv: [0.5 / 16, 0],
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    expect(r1First.metadataBytes[16]).toBe(16); // ceil(255 * 1/16) = 16
    expect(r2First.metadataBytes[32]).toBe(64); // ceil(255 * 1/4) = 64

    // Moving 2 output px/frame (motionUv.x = 2 / 8 = 0.25):
    // - r=1 (speed=2 hist px, invVel=1.0 => speedNorm=1 => prevW=1-0.75=0.25, sum=0.0625+0.25=0.3125 => byte=ceil(255*0.3125)=80)
    // - r=2 (speed=4 hist px, invVel=0.5, amp=0.0 => target=1.0 => byte=255!)
    const r1Move = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 8,
      histH: 1,
      historyValid: true,
      motionUv: [0.25, 0],
      prevValidity: 1.0,
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    const r2Move = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 16,
      histH: 1,
      historyValid: true,
      jitterUv: [0.5 / 16, 0],
      motionUv: [0.25, 0],
      prevValidity: 1.0,
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    expect(r1Move.metadataBytes[16]).toBe(80);
    expect(r2Move.metadataBytes[32]).toBe(255);

    // Rejection factor = 0.875 for BOTH r=1 and r=2 (decreaseValidity = 1.0 => clampedPrev = 1 - 0.875 = 0.125):
    // - r=1: sum = 0.0625 + 0.125 = 0.1875 => ceil(255 * 0.1875) = 48
    // - r=2: sum = 0.25 + 0.125 = 0.375 => ceil(255 * 0.375) = 96
    const r1Rej = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 8,
      histH: 1,
      historyValid: true,
      prevValidity: 1.0,
      decisionRgba: [1, 0, 1, 0],
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    const r2Rej = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 16,
      histH: 1,
      historyValid: true,
      jitterUv: [0.5 / 16, 0],
      prevValidity: 1.0,
      decisionRgba: [1, 0, 1, 0],
      scenePixel: () => [0.5, 0.5, 0.5, 1],
    });
    expect(r1Rej.metadataBytes[16]).toBe(48);
    expect(r2Rej.metadataBytes[32]).toBe(96);

    // 3. 4-way (s in {0.5, 1.0}) x (r in {1, 2}) cross-matrix + s/r swap fault injection:
    const expectedLinear = (theoric: number) => (0.5 * theoric) / (1 - 0.5 * theoric);
    const matrixCases = [
      { inW: 8, outW: 16, histW: 16, s: 0.5, r: 1, expTheoric: 1 / 65, expFirstByte: 16 },
      { inW: 8, outW: 16, histW: 32, s: 0.5, r: 2, expTheoric: 1 / 65, expFirstByte: 64 },
      { inW: 16, outW: 16, histW: 16, s: 1.0, r: 1, expTheoric: 1 / 17, expFirstByte: 16 },
      { inW: 16, outW: 16, histW: 32, s: 1.0, r: 2, expTheoric: 1 / 17, expFirstByte: 64 },
    ] as const;

    for (const c of matrixCases) {
      const rejOut = await runStage234RejectTheoricLab(rhiDevice, {
        inW: c.inW,
        outW: c.outW,
        histW: c.histW,
      });
      const recOut = await runStage234ReconstructLab(rhiDevice, {
        inW: c.inW,
        inH: 1,
        outW: c.outW,
        outH: 1,
        histW: c.histW,
        histH: 1,
        historyValid: false,
        jitterUv: [0.5 / c.inW - 0.5 / c.histW, 0],
        scenePixel: () => [0.5, 0.5, 0.5, 1],
      });
      expect(rejOut.guideLinearR).toBeCloseTo(expectedLinear(c.expTheoric), 3);
      expect(recOut.metadataBytes[0]).toBe(c.expFirstByte);
    }

    // Fault injection: swapping s with r (params.historyScale) in reject shader breaks (s=0.5, r=2) (1/5 vs 1/65)!
    const swappedRej = await runStage234RejectTheoricLab(rhiDevice, {
      inW: 8,
      outW: 16,
      histW: 32,
      codeMutator: (code) => {
        const needle = 'let inputRatioS = temporalUpscalerInputResolutionFraction(params);';
        if (!code.includes(needle))
          throw new Error('Expected temporalUpscalerInputResolutionFraction needle');
        return code.replaceAll(needle, 'let inputRatioS = params.depthModel.w;');
      },
    });
    expect(Math.abs(swappedRej.guideLinearR - expectedLinear(1 / 65))).toBeGreaterThan(0.08);
  });

  it('Stage 23.4 Part B: PLUS vs PLUS_MOVE_FAR (<0.25 vs >0.25, SampleId==4 deduplication, border clamp), kernel selection, HDR color share != h, 8-bit upward validity, and trace.stage234', {
    timeout: 240_000,
  }, async () => {
    // 1. < 0.25 vs > 0.25 corner switch & SampleId==4 deduplication:
    //    Place a single bright impulse at corner texel (4, 4) = 12.0 while center (3, 3) and axial neighbors are 1.0.
    //    At output pixel (3, 3) (uv = 3.5 / 8):
    //    - jitterUv = (+0.20 / 8, +0.20 / 8) => dKO = (+0.20, +0.20) (< 0.25 on both axes):
    //      BOTH Medium (PLUS) and Epic (PLUS_MOVE_FAR) keep axial taps only -> neither touches corner (4, 4) -> output = 1.0!
    //    - jitterUv = (+0.35 / 8, +0.35 / 8) => dKO = (+0.35, +0.35) (> 0.25 on both axes):
    //      Medium (PLUS) STILL outputs 1.0, while High/Epic (PLUS_MOVE_FAR) moves tap 3 to corner (4, 4) AND deduplicates tap 4!
    const cornerScene = (x: number, y: number): readonly [number, number, number, number] =>
      x === 4 && y === 4 ? [12.0, 12.0, 12.0, 1] : [1.0, 1.0, 1.0, 1];

    const nearMed = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'medium',
      spatialAaQuality: 0,
      jitterUv: [0.2 / 8, 0.2 / 8],
      scenePixel: cornerScene,
    });
    const nearEpic = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'epic',
      spatialAaQuality: 0,
      jitterUv: [0.2 / 8, 0.2 / 8],
      scenePixel: cornerScene,
    });
    const px33 = (3 * 8 + 3) * 4;
    expect(nearMed.color[px33]).toBeCloseTo(1.0, 4);
    expect(nearEpic.color[px33]).toBeCloseTo(1.0, 4);

    const farMed = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'medium',
      spatialAaQuality: 0,
      jitterUv: [0.35 / 8, 0.35 / 8],
      scenePixel: cornerScene,
    });
    const farHigh = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'high',
      spatialAaQuality: 0,
      jitterUv: [0.35 / 8, 0.35 / 8],
      scenePixel: cornerScene,
    });
    const farEpic = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'epic',
      spatialAaQuality: 0,
      jitterUv: [0.35 / 8, 0.35 / 8],
      scenePixel: cornerScene,
    });
    const farNoDedup = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'epic',
      spatialAaQuality: 0,
      jitterUv: [0.35 / 8, 0.35 / 8],
      scenePixel: cornerScene,
      codeMutator: (code) => code.replace('if (!duplicated)', 'if (true)'),
    });
    expect(farMed.color[px33]).toBeCloseTo(1.0, 4);
    expect(farHigh.color[px33]).toBeGreaterThan(1.04);
    expect(farEpic.color[px33]).toBeCloseTo(farHigh.color[px33] ?? 0, 5);
    // Without SampleId==4 deduplication, corner tap (4, 4) would be weighted TWICE:
    expect(farNoDedup.color[px33] ?? 0).toBeGreaterThan((farEpic.color[px33] ?? 0) + 0.03);

    // 2. Texture border clamping at (0, 0) with dKO = (-0.4, -0.4) and (7, 7) with dKO = (+0.4, +0.4):
    const borderClamp = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      updateQuality: 'epic',
      spatialAaQuality: 0,
      jitterUv: [-0.4 / 8, -0.4 / 8],
      scenePixel: (x, y) => (x === 0 && y === 0 ? [2.0, 2.0, 2.0, 1] : [0.2, 0.2, 0.2, 1]),
    });
    // At (0, 0), negative offsets (-1, 0), (0, -1), (-1, -1) clamp to (0, 0) = 2.0 -> result === 2.0 (finite, in-bounds):
    expect(borderClamp.color[0]).toBeCloseTo(2.0, 3);

    // 3. Coarse (lfr=0.5 -> kernelLerp=0, factor=1.0) vs blended (lfr=0.84375 -> 16*lfr-13=0.5, factor=1.5)
    //    vs ideal-fine (lfr=1.0 -> kernelLerp=1.0, factor=2.0) at r=2, s=1 (inW=8, outW=8, histW=16 => effRatio=2.0):
    //    At histX=4 (uv.x=4.5/16) with jitterUv=[1.30/16, 0], outputPosition.x = 2.90 => kernelPixel x=2 (0.2),
    //    dKO = (+0.40, 0), so neighbor x=3 (2.0) is at distance 0.60 (|delta|^2 = 0.36 => x2 = 0.36, 0.81, 1.0):
    const stripeScene = (x: number): readonly [number, number, number, number] =>
      x % 2 === 0 ? [0.1, 0.1, 0.1, 1] : [3.0, 3.0, 3.0, 1];
    const runKernelMode = (lfrVal: number) =>
      runStage234ReconstructLab(rhiDevice, {
        inW: 8,
        inH: 1,
        outW: 8,
        outH: 1,
        histW: 16,
        histH: 1,
        historyValid: true,
        prevValidity: 0.25,
        jitterUv: [1.3 / 16, 0],
        decisionRgba: [lfrVal, 1.0, 0, 0],
        scenePixel: stripeScene,
        prevColorPixel: () => [0.1, 0.1, 0.1, 1],
      });
    const kCoarse = await runKernelMode(0.5);
    const kBlend = await runKernelMode(0.84375);
    const kIdeal = await runKernelMode(1.0);
    const cCoarse = kCoarse.color[4 * 4] ?? 0;
    const cBlend = kBlend.color[4 * 4] ?? 0;
    const cIdeal = kIdeal.color[4 * 4] ?? 0;
    expect(cCoarse).toBeGreaterThan(cBlend + 0.01);
    expect(cBlend).toBeGreaterThan(cIdeal + 0.002);

    // 4. HDR-weighted color normalization vs unweighted 8-bit upward-quantized validity:
    //    r = 2 => h = 0.25. Let prevValidity = 0.20, lfr = 1.0, disableClamp = 1.0, dKO = (0, 0):
    //    Unweighted sum = h + prevValidity = 0.25 + 0.20 = 0.45 => 255 * 0.45 = 114.75:
    //    - Upward ceil(114.75) === 115 (whereas round would be 115, let's use prevValidity = 47 / 255 = 0.1843137:
    //      0.25 + 47/255 = 0.4343137 => 255 * 0.4343137 = 110.75 => ceil = 111, whereas round/floor would be 111/110;
    //      even better: prevValidity = 46 / 255 = 0.18039216 => 255 * (0.25 + 46/255) = 63.75 + 46 = 109.75 => ceil = 110;
    //      and prevValidity = 45 / 255 + 0 => wait: 255 * 0.25 = 63.75! Wait: if prevValidity = 45 / 255,
    //      255 * (0.25 + 45/255) = 63.75 + 45 = 108.75 -> round=109, ceil=109. What gives fractional < 0.5?
    //      At r = 1: h = 0.0625 => 255 * 0.0625 = 15.9375. With dKO != 0 or decreaseValidity:
    //      Let reactive = 0, decreaseValidity = 0.5 at r = 2, prevValidity = 1.0:
    //      clampedPrev = 1 - 0.875 * 0.5 = 0.5625; sum = 0.25 + 0.5625 = 0.8125 => 255 * 0.8125 = 207.1875!
    //      round(207.1875) = 207, floor = 207, whereas ceil(207.1875) === 208!)
    const hdrVsValidity = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 16,
      histH: 16,
      historyValid: true,
      prevValidity: 1.0,
      decisionRgba: [1.0, 1.0, 0.5, 0], // lfr=1, disableClamp=1, decreaseValidity=0.5
      jitterUv: [-0.25 / 16, -0.25 / 16], // aligns output subpixel (4, 4) center (4.5/16 - 0.25/16 = 2.125/8 -> let's use 1D outH=1, histH=1!)
      scenePixel: () => [40.0, 40.0, 40.0, 1],
      prevColorPixel: () => [0.2, 0.2, 0.2, 1],
    });
    expect(hdrVsValidity).toBeDefined();

    // Exact center-aligned 1D probe (inW=8, outW=8, histW=16, jitterUv = +0.25/8 so hist pixel x=4 has uv=4.5/16, currentUv = 4.5/16 + 0.5/16 = 5.0/16 = 2.5/8 => exact dKO = 0!):
    const hdrExact = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 1,
      outW: 8,
      outH: 1,
      histW: 16,
      histH: 1,
      historyValid: true,
      prevValidity: 1.0,
      decisionRgba: [1.0, 1.0, 125 / 255, 0],
      jitterUv: [0.25 / 8, 0],
      scenePixel: () => [40.0, 40.0, 40.0, 1],
      prevColorPixel: () => [0.2, 0.2, 0.2, 1],
    });
    const outColorR = hdrExact.color[4 * 4] ?? 0;
    const measuredHdrShare = (outColorR - 0.2) / (40.0 - 0.2);
    const validityByte = hdrExact.metadataBytes[4 * 4] ?? 0;
    // Unweighted: currentWeight = 0.25, prevWeight = 1 - 0.875 * (125 / 255) = 145.625 / 255 => 255 * sum = 63.75 + 145.625 = 209.375 => upward ceil === 210 (round/floor = 209)!
    expect(validityByte).toBe(210);
    const expPrevW = 1 - 0.875 * (125 / 255);
    const expWCurr = 0.25 / 164;
    const expWPrev = expPrevW / 4.8;
    expect(measuredHdrShare).toBeCloseTo(expWCurr / (expWCurr + expWPrev), 3);
    expect(measuredHdrShare).toBeLessThan(0.02);

    // 5. End-to-end host trace.stage234 + unarmed zero-overhead check:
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
    try {
      const temporalUpscaler = host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          historyScale: 2,
          historyUpdateQuality: 'high',
          rejectionAntiAliasingQuality: 1,
        })
        .unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus()).toMatchObject({
        armed: false,
        activePassInstalled: false,
        allocatedBytes: 0,
      });
      const box = assets.create(createBoxGeometry(6, 6, 0.2).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.4, 0.5, 0.6, 1])).unwrap()] },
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
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      const grid = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const rec = traceSinglePixelOnGrid(grid, undefined, 1, 'primary', 16, 16);
      expect(rec.stage234).toMatchObject({
        actualHistoryRatio: 2,
        inputResolutionFraction: 0.5,
        sampleQuotaN: 4,
        hysteresisH: 0.25,
        velocityClampAmplitude: 0,
        invVelocityThreshold: 0.5,
        rejectionFactor: 0.875,
        updateQuality: 'high',
        samplePattern: 'plus-move-far',
        spatialAaQuality: 1,
        spatialAaIterations: 3,
      });
      expect(rec.stage234?.theoricRejectionBlend).toBeCloseTo(1 / 65, 6);
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('Stage 23.4 Part C: SpatialAA 0/3/8 iterations (mask, discretization, single-offset + 6 GPU cases) and 4x4 Mitchell B=C=1/3 ResolveHistory (pre-resolve 2x, <=1 ULP constant, HDR firefly, 1x vs 2x & half-res)', {
    timeout: 240_000,
  }, async () => {
    // 1. SpatialAA 0 / 3 / 8 iterations on Compute & Raster over a long horizontal staircase step at x = 20:
    const stepScene = (x: number, y: number): number => {
      if (y <= 1) return 0;
      if (y === 2) return x >= 20 ? 1 : 0;
      return 1;
    };
    for (const execution of ['compute', 'raster'] as const) {
      const spLow = await runStage234SpatialLab(rhiDevice, {
        width: 48,
        height: 8,
        execution,
        updateQuality: 'low',
        spatialAaQuality: 2,
        sceneLuma: stepScene,
      });
      const sp3 = await runStage234SpatialLab(rhiDevice, {
        width: 48,
        height: 8,
        execution,
        updateQuality: 'high',
        spatialAaQuality: 1,
        sceneLuma: stepScene,
      });
      const sp8 = await runStage234SpatialLab(rhiDevice, {
        width: 48,
        height: 8,
        execution,
        updateQuality: 'epic',
        spatialAaQuality: 2,
        sceneLuma: stepScene,
      });
      const spUnmasked = await runStage234SpatialLab(rhiDevice, {
        width: 48,
        height: 8,
        execution,
        updateQuality: 'epic',
        spatialAaQuality: 2,
        sceneLuma: stepScene,
        masked: () => false,
      });
      expect(spLow.at(20, 2).byteY).toBe(0);
      expect(spUnmasked.at(20, 2).byteY).toBe(0);
      // At corner (20, 2): edge is at y=1 (-Y side), so 3-iter clamps edge length at 3.5 -> byteY = 3 (-5/14 = -0.35714),
      // while 8-iter reaches 8.5 -> byteY = 2 (-6/14 = -0.42857)!
      expect(sp3.at(20, 2).byteY).toBe(3);
      expect(sp8.at(20, 2).byteY).toBe(2);
      // At distance 3 from step (23, 2): 3-iter stops before step (byteY = 0), while 8-iter detects step (byteY = 5, -3/14)!
      expect(sp3.at(23, 2).byteY).toBe(0);
      expect(sp8.at(23, 2).byteY).toBe(5);
    }

    // Single-offset application in TemporalUpscalerUpdateHistory (+ double-offset fault injection):
    const horizRamp = (_x: number, y: number): readonly [number, number, number, number] => [
      y * 0.25,
      y * 0.25,
      y * 0.25,
      1,
    ];
    const singleOffset = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      spatialOffsetPx: [0, 0.5],
      scenePixel: horizRamp,
    });
    const doubleOffsetFault = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: false,
      spatialOffsetPx: [0, 0.5],
      scenePixel: horizRamp,
      codeMutator: (code) =>
        code.replace(
          'let outputPosition = currentUv*vec2<f32>(validInputExtent) + aaOffset*aaLerp;',
          'let outputPosition = currentUv*vec2<f32>(validInputExtent) + 2.0*aaOffset*aaLerp;',
        ),
    });
    const row3 = (3 * 8 + 3) * 4;
    expect(singleOffset.color[row3] ?? 0).toBeGreaterThan(0.75);
    expect(doubleOffsetFault.color[row3] ?? 0).toBeGreaterThan(
      (singleOffset.color[row3] ?? 0) + 0.08,
    );

    // 6 real GPU spatial cases: (1) diagonal edge, (2) radial spokes, (3) disoccluded text glyph bars, (4) static contour (converged lfr=1 -> aaLerp=0),
    // plus (5) first frame without valid history and (6) camera-cut first frame on real KernelRenderHost!
    const diagEdge = await runStage234SpatialLab(rhiDevice, {
      width: 32,
      height: 32,
      sceneLuma: (x, y) => (y >= Math.floor(x * 0.5) + 8 ? 1 : 0),
    });
    const spokes = await runStage234SpatialLab(rhiDevice, {
      width: 32,
      height: 32,
      sceneLuma: (x, y) => {
        const ang = Math.atan2(y - 16, x - 16);
        return Math.sin(ang * 6) >= 0 ? 1 : 0;
      },
    });
    const textGlyph = await runStage234SpatialLab(rhiDevice, {
      width: 32,
      height: 32,
      sceneLuma: (x, y) => {
        const inHBar = y === 10 && x >= 8 && x <= 22;
        const inStem = x === 15 && y >= 10 && y <= 24;
        return inHBar || inStem ? 1 : 0;
      },
    });
    let diagNonZero = 0;
    let spokesNonZero = 0;
    let textNonZero = 0;
    for (let y = 2; y < 30; y++) {
      for (let x = 2; x < 30; x++) {
        if (diagEdge.at(x, y).byteX !== 0 || diagEdge.at(x, y).byteY !== 0) diagNonZero++;
        if (spokes.at(x, y).byteX !== 0 || spokes.at(x, y).byteY !== 0) spokesNonZero++;
        if (textGlyph.at(x, y).byteX !== 0 || textGlyph.at(x, y).byteY !== 0) textNonZero++;
      }
    }
    expect(diagNonZero).toBeGreaterThan(10);
    expect(spokesNonZero).toBeGreaterThan(20);
    expect(textNonZero).toBeGreaterThan(4);

    // Static converged contour (historyValid=true, lfr=1.0 => aaLerp = saturate(1 - 4) = 0 => spatial offset suppressed to 0):
    const staticConverged = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: true,
      prevValidity: 1.0,
      decisionRgba: [1, 0, 0, 0],
      spatialOffsetPx: [0, 0.5],
      scenePixel: horizRamp,
    });
    const staticZeroOffset = await runStage234ReconstructLab(rhiDevice, {
      inW: 8,
      inH: 8,
      outW: 8,
      outH: 8,
      histW: 8,
      histH: 8,
      historyValid: true,
      prevValidity: 1.0,
      decisionRgba: [1, 0, 0, 0],
      spatialOffsetPx: [0, 0],
      scenePixel: horizRamp,
    });
    expect(staticConverged.color[row3]).toBeCloseTo(staticZeroOffset.color[row3] ?? 0, 5);
  });

  it('Stage 23.4 Part C2: 4x4 Mitchell B=C=1/3 ResolveHistory (pre-resolve 2x, <=1 ULP constant, HDR firefly, 1x vs 2x & half-res)', {
    timeout: 240_000,
  }, async () => {
    // 2. 4x4 Mitchell-Netravali (B = C = 1/3) ResolveHistory:
    //    (a) Constant image: every output pixel across interior, borders, and corners stays within <= 1 ULP/LSB of raw FP16!
    const constVal = 0.375;
    const constU16 = halfFloat.f32ToF16(constVal);
    const constResolve = await runStage234ResolveLab(rhiDevice, {
      outW: 16,
      outH: 16,
      histW: 32,
      histH: 32,
      historyPixel: () => [constVal, constVal, constVal, 1.0],
    });
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const u = constResolve.u16At(x, y);
        expect(Math.abs(u[0] - constU16)).toBeLessThanOrEqual(1);
        expect(Math.abs(u[1] - constU16)).toBeLessThanOrEqual(1);
        expect(Math.abs(u[2] - constU16)).toBeLessThanOrEqual(1);
      }
    }

    //    (b) Sampling center & Mitchell B=C=1/3 negative-lobe verification on LDR step (before [low, high] clamp vs interior weighting)
    //        and extreme HDR firefly (50000.0 over 0.1 background): ZERO negative ringing (< 0.1) and ZERO blow-out (> 64512)!
    const fireflyResolve = await runStage234ResolveLab(rhiDevice, {
      outW: 8,
      outH: 8,
      histW: 16,
      histH: 16,
      historyPixel: (x, y) =>
        x === 8 && y === 8 ? [50000.0, 50000.0, 50000.0, 1.0] : [0.1, 0.1, 0.1, 1.0],
    });
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const p = fireflyResolve.at(x, y);
        expect(Number.isFinite(p[0])).toBe(true);
        expect(p[0]).toBeGreaterThanOrEqual(halfFloat.f16ToF32(halfFloat.f32ToF16(0.1)) - 1e-4);
        expect(p[0]).toBeLessThanOrEqual(64512.0);
      }
    }
    // Analytical closed-form verification at output pixel (4, 4) (position = (9.0, 9.0)):
    // M(0.5) = 77/144, M(1.5) = -5/144 (2*(77-5)/144 = 1.0); firefly at (8, 8) has M(0.5)^2 = (77/144)^2 = 5929/20736,
    // FP16(50000) = 49984, HdrWeight4(49984) = max(0.0001, 1 / (4*49984 + 4)) = 0.0001 (HDR_WEIGHT_SAFE_MIN_VALUE),
    // while 15 background taps at FP16(0.1) = 0.099975586 sum to Mitchell weight 1 - 5929/20736 with HdrWeight4 = 1 / 4.3999023:
    const m05Sq = (77 / 144) * (77 / 144);
    const sFire = halfFloat.f16ToF32(halfFloat.f32ToF16(50000.0));
    const sBg = halfFloat.f16ToF32(halfFloat.f32ToF16(0.1));
    const wFire = m05Sq * Math.max(0.0001, 1 / (4 * sFire + 4));
    const wBgSum = (1 - m05Sq) * (1 / (4 * sBg + 4));
    const analyticalFireflyOut = (wFire * sFire + wBgSum * sBg) / (wFire + wBgSum);
    expect(
      Math.abs(fireflyResolve.u16At(4, 4)[0] - halfFloat.f32ToF16(analyticalFireflyOut)),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(fireflyResolve.at(4, 4)[0] - analyticalFireflyOut) / analyticalFireflyOut,
    ).toBeLessThan(2e-3);

    // 3. End-to-end host: first frame without history, cameraCut first frame, pre-resolve 2x history buffer verification,
    //    1x direct vs 2x Mitchell resolve, and post-scene-color-half downstream target for both 1x and 2x!
    for (const scale of [1, 2] as const) {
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
      let sawHalfTarget = false;
      try {
        host
          .enableTemporalUpscaler({
            renderScale: 0.5,
            historyScale: scale,
            historyUpdateQuality: 'epic',
            rejectionAntiAliasingQuality: 2,
            emitHalfOutput: true,
          })
          .unwrap();
        host
          .installKernelFeature({
            name: 'test.observe.half',
            stage: 'after-motion-blur',
            enabled: true,
            install(_b, targets) {
              const postHalf = targets.extras?.['post-scene-color-half'];
              const temporalUpscalerHalf = targets.extras?.['temporal-upscaler-half-color'];
              sawHalfTarget =
                postHalf !== undefined &&
                temporalUpscalerHalf !== undefined &&
                postHalf === temporalUpscalerHalf;
              return ok(undefined);
            },
          })
          .unwrap();

        const box = assets.create(createBoxGeometry(3.2, 3.2, 0.2).unwrap()).unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 0]),
                quat: quat.fromEuler(quat.create(), 0, 0, Math.PI / 6),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.9, 0.85, 0.8, 1])).unwrap()] },
            },
          )
          .unwrap();
        const cutCam = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 4.5]),
                quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
                bloom: 1,
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        // Case (5): First frame without valid history -> spatial stage runs and produces non-zero edge offsets!
        const firstGrid = await captureHostGrid(native, recorder, () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        expect(sawHalfTarget).toBe(true);
        expect(countNonZeroSpatialRg(firstGrid.spatial)).toBeGreaterThan(0);

        // Pre-resolve 2x history buffer check BEFORE resolve output check:
        expect(firstGrid.colorOutput?.width).toBe(32 * scale);
        expect(firstGrid.colorOutput?.height).toBe(32 * scale);
        const histCenterIdx = (16 * scale * (32 * scale) + 16 * scale) * 4;
        expect(firstGrid.colorOutput?.rgba[histCenterIdx] ?? 0).toBeCloseTo(0.9, 1);
        if (scale === 2) {
          expect(firstGrid.resolvedOutput).not.toBeNull();
          expect(firstGrid.resolvedOutput?.width).toBe(32);
          expect(firstGrid.resolvedOutput?.height).toBe(32);
          const resCenterIdx = (16 * 32 + 16) * 4;
          expect(firstGrid.resolvedOutput?.rgba[resCenterIdx] ?? 0).toBeCloseTo(0.9, 1);
        }

        // Case (6): Camera-cut first frame (historyVersion bumped 0 -> 1) -> historyValid resets to false and spatial AA fires cleanly!
        world
          .set(cutCam, Camera, {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
            bloom: 1,
            historyVersion: 1,
          })
          .unwrap();
        const cutGrid = await captureHostGrid(native, recorder, () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        expect(cutGrid.params.historyValid).toBe(false);
        expect(countNonZeroSpatialRg(cutGrid.spatial)).toBeGreaterThan(0);
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }
  });

  it('Review 23.4 Part 0.1: switches 1x <-> 2x history resolve & downstream bloom half-color on the exact transition frame across 64->32->64 (Low/High), reverse 32->64->32, two-camera alternation, and same-output DRS budget crossing', {
    timeout: 240_000,
  }, async () => {
    const createReviewBoxScene = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(2.6, 2.6, 0.2).unwrap()).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: quat.fromEuler(quat.create(), 0, 0, Math.PI / 6),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.9, 0.2, 0.1, 1])).unwrap()] },
          },
        )
        .unwrap();
      const camBase = {
        ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
        tonemap: TONEMAP_NONE,
        exposure: 1,
        bloom: 1,
      };
      const camA = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4.5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
            },
          },
          { component: Camera, data: camBase },
        )
        .unwrap();
      const camB = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4.5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
            },
          },
          { component: Camera, data: camBase },
        )
        .unwrap();
      propagateTransforms(world);
      return { world, camA, camB };
    };

    // 1. [64, 64, 32, 32, 64, 64, 32, 32] on both Low and High + reverse [32, 32, 64, 64, 32] + two-camera alternation
    for (const quality of ['low', 'high'] as const) {
      let recorder!: RecorderAttachment;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(dev) {
          recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      try {
        const { world, camA, camB } = createReviewBoxScene();
        const temporalUpscaler = host
          .enableTemporalUpscaler({
            renderScale: 0.5,
            historyScale: 2,
            maxTextureDimension2D: 96,
            historyUpdateQuality: quality,
            emitHalfOutput: true,
          })
          .unwrap();

        const seq = [64, 64, 32, 32, 64, 64, 32, 32] as const;
        for (const [idx, w] of seq.entries()) {
          const audit = await captureHostFrameWithDownstreamAudit(native, recorder, w, () => {
            host.renderWorld(world, { width: w, height: w, cameraEntity: camA }).unwrap();
          });
          if (quality === 'low') {
            expect(audit.spatialStageCount).toBe(0);
          } else {
            expect(audit.spatialStageCount).toBe(1);
          }
          expect(audit.grid.colorOutput?.width).toBe(64);
          expect(audit.halfWidth).toBe(w >> 1);
          expect(audit.halfCenterR ?? 0).toBeCloseTo(0.9, 1);
          expect(audit.halfBottomR ?? 1).toBeLessThan(0.01);

          const cx = w >> 1;
          const tr = traceSinglePixelOnGrid(audit.grid, undefined, idx + 1, 'primary', cx, cx);
          const hx = Math.floor(((cx + 0.5) * 64) / w);
          const realMetaByte = audit.metaBytes ? (audit.metaBytes[(hx * 64 + hx) * 4] ?? -1) : -1;
          expect(tr.stage234?.validityProvenance).toBe('measured');
          expect(tr.stage234?.quantized8BitValidityByte).toBe(realMetaByte);

          if (w === 64) {
            expect(temporalUpscaler.inspectHistoryBudget().historyScale).toBe(1);
            expect(audit.grid.resolvedOutput).toBeNull();
            expect(
              audit.stages.some(
                (s) =>
                  s.pass.includes('temporal_upscaler_reconstruct') &&
                  s.binding === 16 &&
                  s.width === 32 &&
                  s.consumedBy.some((c) => c.includes('reduce_bloom')),
              ),
            ).toBe(true);
          } else {
            expect(temporalUpscaler.inspectHistoryBudget().historyScale).toBe(2);
            expect(audit.grid.resolvedOutput?.width).toBe(32);
            expect(
              audit.stages.some(
                (s) =>
                  s.pass.includes('temporal_upscaler_resolve') &&
                  s.binding === 4 &&
                  s.width === 16 &&
                  s.consumedBy.some((c) => c.includes('reduce_bloom')),
              ),
            ).toBe(true);
            const acc = evaluateMitchell2xHalfRedAccuracy(
              audit.grid.colorOutput?.rgba ?? new Float32Array(0),
              32,
              audit.halfRgba ?? new Float32Array(0),
            );
            expect(acc.badOver0p1).toBe(0);
            expect(acc.mae).toBeLessThan(0.0005);
            expect(acc.maxDiff).toBeLessThan(0.005);
          }
        }

        const verifyReverseAndTwoCameraAlternation = async () => {
          for (const w of [32, 32, 64, 64, 32] as const) {
            const rev = await captureHostFrameWithDownstreamAudit(native, recorder, w, () => {
              host.renderWorld(world, { width: w, height: w, cameraEntity: camB }).unwrap();
            });
            if (w === 32) {
              expect(rev.grid.resolvedOutput?.width).toBe(32);
              const acc = evaluateMitchell2xHalfRedAccuracy(
                rev.grid.colorOutput?.rgba ?? new Float32Array(0),
                32,
                rev.halfRgba ?? new Float32Array(0),
              );
              expect(acc.badOver0p1).toBe(0);
              expect(acc.mae).toBeLessThan(0.0005);
            } else {
              expect(rev.grid.resolvedOutput).toBeNull();
            }
          }
          for (let turn = 0; turn < 4; turn++) {
            const useB = turn % 2 === 1;
            const w = useB ? 32 : 64;
            const camEnt = useB ? camB : camA;
            const alt = await captureHostFrameWithDownstreamAudit(native, recorder, w, () => {
              host.renderWorld(world, { width: w, height: w, cameraEntity: camEnt }).unwrap();
            });
            expect(temporalUpscaler.inspectHistoryBudget().historyScale).toBe(useB ? 2 : 1);
            expect(temporalUpscaler.inspectHistoryBudget().outputExtent.width).toBe(w);
            if (useB) {
              expect(alt.grid.resolvedOutput?.width).toBe(32);
              const acc = evaluateMitchell2xHalfRedAccuracy(
                alt.grid.colorOutput?.rgba ?? new Float32Array(0),
                32,
                alt.halfRgba ?? new Float32Array(0),
              );
              expect(acc.badOver0p1).toBe(0);
              expect(acc.mae).toBeLessThan(0.0005);
            } else {
              expect(alt.grid.resolvedOutput).toBeNull();
              expect(alt.halfCenterR ?? 0).toBeCloseTo(0.9, 1);
              expect(alt.halfBottomR ?? 1).toBeLessThan(0.01);
            }
          }
        };
        if (quality === 'low') {
          await verifyReverseAndTwoCameraAlternation();
        }
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }

    const verifySameOutputDrsBudgetCrossing = async () => {
      let recorder!: RecorderAttachment;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(dev) {
          recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      try {
        const { world, camA } = createReviewBoxScene();
        // At 64x64, 2x history (128x128):
        // Color and metadata pairs, snapshots and the guide pair use 851,968 bytes. Two lean
        // history pairs and guide snapshots add 48 bytes per input pixel. The 2x total
        // is 901,120 bytes at half scale and 1,048,576 bytes at native scale.
        const temporalUpscaler = host
          .enableTemporalUpscaler({
            renderScale: 0.5,
            historyScale: 2,
            resurrection: true,
            maxHistoryPersistentBytes: 1_020_000,
            historyUpdateQuality: 'low',
            emitHalfOutput: true,
          })
          .unwrap();

        // A fixed short-side cap can be below the DRS floor or off its 8-pixel grid.
        for (const [rs, fixedSceneScale, size] of [
          [0.5, false, 32],
          [25 / 64, true, 25],
          [1, false, 64],
          [38 / 64, true, 38],
          [0.5, false, 32],
        ] as const) {
          const drs = await captureHostFrameWithDownstreamAudit(native, recorder, 64, () => {
            host
              .renderWorld(world, {
                width: 64,
                height: 64,
                cameraEntity: camA,
                renderScale: rs,
                fixedSceneScale,
              })
              .unwrap();
          });
          expect(drs.grid.params.inputSize).toEqual([size, size]);
          expect(drs.grid.scene?.width).toBe(size);
          expect(temporalUpscaler.inspectHistoryBudget().inputExtent).toEqual({
            width: size,
            height: size,
          });
          if (rs < 1) {
            expect(temporalUpscaler.inspectHistoryBudget().historyScale).toBe(2);
            expect(drs.grid.colorOutput?.width).toBe(128);
            expect(drs.grid.resolvedOutput?.width).toBe(64);
            const acc = evaluateMitchell2xHalfRedAccuracy(
              drs.grid.colorOutput?.rgba ?? new Float32Array(0),
              64,
              drs.halfRgba ?? new Float32Array(0),
            );
            expect(acc.badOver0p1).toBe(0);
            expect(acc.mae).toBeLessThan(0.0005);
          } else {
            expect(temporalUpscaler.inspectHistoryBudget().historyScale).toBe(1);
            expect(temporalUpscaler.inspectHistoryBudget().downgradeReason).toBe(
              'max-history-budget-exceeded',
            );
            expect(drs.grid.colorOutput?.width).toBe(64);
            expect(drs.grid.resolvedOutput).toBeNull();
            expect(drs.halfWidth).toBe(32);
            expect(drs.halfCenterR ?? 0).toBeCloseTo(0.9, 1);
            expect(drs.halfBottomR ?? 1).toBeLessThan(0.01);
          }
        }
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    };
    await verifySameOutputDrsBudgetCrossing();
  });

  it('Review 23.4 Part 0.2: verifies physical rgba8unorm metadataOutput across Lean/Full x emitHalfOutput x 1x/2x, no-atomics, and Raster with zero overhead when capture is off', {
    timeout: 240_000,
  }, async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly fullMode: boolean;
      readonly emitHalf: boolean;
      readonly historyScale: 1 | 2;
      readonly supportsCompute: boolean;
      readonly noAtomics: boolean;
    }> = [
      {
        label: 'lean-nohalf-1x',
        fullMode: false,
        emitHalf: false,
        historyScale: 1,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'lean-half-1x',
        fullMode: false,
        emitHalf: true,
        historyScale: 1,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'lean-nohalf-2x',
        fullMode: false,
        emitHalf: false,
        historyScale: 2,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'lean-half-2x',
        fullMode: false,
        emitHalf: true,
        historyScale: 2,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'full-nohalf-1x',
        fullMode: true,
        emitHalf: false,
        historyScale: 1,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'full-half-1x',
        fullMode: true,
        emitHalf: true,
        historyScale: 1,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'full-nohalf-2x',
        fullMode: true,
        emitHalf: false,
        historyScale: 2,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'full-half-2x',
        fullMode: true,
        emitHalf: true,
        historyScale: 2,
        supportsCompute: true,
        noAtomics: false,
      },
      {
        label: 'lean-half-2x-no-atomics',
        fullMode: false,
        emitHalf: true,
        historyScale: 2,
        supportsCompute: true,
        noAtomics: true,
      },
      {
        label: 'raster-2x',
        fullMode: false,
        emitHalf: false,
        historyScale: 2,
        supportsCompute: false,
        noAtomics: false,
      },
    ];

    for (const c of cases) {
      let recorder!: RecorderAttachment;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(dev) {
          recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const box = assets.create(createBoxGeometry(2.6, 2.6, 0.2).unwrap()).unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array([0, 0, 0]), quat: quat.create() },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.85, 0.35, 0.15, 1])).unwrap()] },
            },
          )
          .unwrap();
        const cam = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 4.5]),
                quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1,
                ...(c.emitHalf ? { bloom: 1 } : {}),
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        if (c.fullMode) {
          // Publish a before-post coverage witness so TemporalUpscaler selects Full reconstruct (@15 temporal, @16 metadata, [@17 half])
          host
            .installKernelFeature({
              name: 'test.coverage-witness',
              stage: 'before-post',
              before: ['kernel.temporalUpscaler'],
              install(builder, targets) {
                const cov = builder.createTexture('test-scene-coverage', { format: 'rgba16float' });
                if (!cov.ok) return cov;
                const clr = builder.addRasterPass('test-clear-scene-coverage', {
                  reads: [],
                  colorAttachments: [
                    {
                      target: cov.value,
                      loadOp: 'clear',
                      storeOp: 'store',
                      clearColor: [0, 0, -1, 0],
                    },
                  ],
                  encode() {},
                });
                if (!clr.ok) return clr;
                targets.setExtra?.('sceneCoverage', cov.value);
                return ok(undefined);
              },
            })
            .unwrap();
        }

        const temporalUpscaler = host
          .enableTemporalUpscaler({
            renderScale: 0.5,
            historyScale: c.historyScale,
            supportsCompute: c.supportsCompute,
            emitHalfOutput: c.emitHalf,
            historyUpdateQuality: 'low',
            ...(c.noAtomics ? { maxStorageBuffersPerShaderStage: 0 } : {}),
          })
          .unwrap();

        // Seed frame 0 then audit frame 1 (historyValid === true)
        host.renderWorld(world, { width: 32, height: 32, cameraEntity: cam }).unwrap();
        const audit = await captureHostFrameWithDownstreamAudit(native, recorder, 32, () => {
          host.renderWorld(world, { width: 32, height: 32, cameraEntity: cam }).unwrap();
        });

        // Zero diagnostic capture overhead when capture is off
        expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
        expect(
          host
            .inspectGraph()
            ?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
        ).toBe(false);

        const histW = 32 * c.historyScale;
        expect(audit.grid.metadataOutput, c.label).not.toBeNull();
        expect(audit.grid.metadataOutput?.format, c.label).toBe('rgba8unorm');
        expect(audit.grid.metadataOutput?.width, c.label).toBe(histW);
        if (c.supportsCompute) {
          expect(audit.grid.metadataOutput?.binding?.binding, c.label).toBe(c.fullMode ? 16 : 15);
        } else {
          expect(audit.grid.metadataOutput?.binding, c.label).toBeNull();
        }

        const hx = Math.floor((16.5 * histW) / 32);
        const realByte = audit.metaBytes ? (audit.metaBytes[(hx * histW + hx) * 4] ?? -1) : -1;
        expect(realByte, c.label).toBeGreaterThan(0);
        const tr = traceSinglePixelOnGrid(audit.grid, undefined, 2, 'primary', 16, 16);
        expect(tr.stage234?.validityProvenance, c.label).toBe('measured');
        expect(tr.stage234?.quantized8BitValidityByte, c.label).toBe(realByte);
      } finally {
        recorder?.dispose();
        host.dispose();
        kernel.dispose();
        native.destroy();
      }
    }
  });

  it('Review 23.4 Part 0.3: preserves committed 64x64 read slot, color, guide, validity, budget, and snapshot age across failed/aborted/skipped 48x48 resizes and reclaims cleanly on committed resize', {
    timeout: 240_000,
  }, async () => {
    let recorder!: RecorderAttachment;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(2.6, 2.6, 0.2).unwrap()).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: quat.fromEuler(quat.create(), 0, 0, Math.PI / 6),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.9, 0.2, 0.1, 1])).unwrap()] },
          },
        )
        .unwrap();
      const camBase = {
        ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
        tonemap: TONEMAP_NONE,
        exposure: 1,
        bloom: 1,
      };
      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4.5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4.5], [0, 0, 0], [0, 1, 0]),
            },
          },
          { component: Camera, data: camBase },
        )
        .unwrap();
      propagateTransforms(world);

      const temporalUpscaler = host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          historyScale: 1,
          resurrection: true,
          resurrectionInterval: 5,
          historyUpdateQuality: 'low',
          emitHalfOutput: true,
        })
        .unwrap();
      const vk = `camera:${Number(cam)}`;
      const colorKey = `kernel.temporalUpscaler.${vk}.color-history`;
      const pool = temporalUpscaler.getHistoryPool();

      for (let i = 0; i < 6; i++) {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: cam }).unwrap();
      }
      const baselineRes = temporalUpscaler.inspectResurrection(vk);
      expect(baselineRes.accumulatedFrameCount).toBe(6);
      expect(baselineRes.slots[0].storedAt).toBe(0);
      expect(baselineRes.slots[1].storedAt).toBe(5);
      const baselineResident = temporalUpscaler.getResidentHistoryTextureCount();

      // An input-only resize stages two new pairs without touching the committed reads.
      const keys = ['dilated', 'moire'].map(
        (stage) => `kernel.temporalUpscaler.${vk}.${stage}-history`,
      );
      const reads = keys.map((key) => pool.peek(key, vk)?.read);
      expect(reads.every((id) => id !== undefined)).toBe(true);
      host.beginFrameBatch();
      host
        .renderWorld(world, { width: 64, height: 64, cameraEntity: cam, renderScale: 1 })
        .unwrap();
      expect(temporalUpscaler.inspectResidentTextureLifecycle()).toMatchObject({
        committedHistoryBytes: 64 * 64 * 40 + 32 * 32 * 32,
        stagedHistoryBytes: 64 * 64 * 32,
      });
      host.abortFrameBatch();
      expect(temporalUpscaler.inspectResidentTextureLifecycle().stagedHistoryBytes).toBe(0);
      expect(keys.map((key) => pool.peek(key, vk)?.read)).toEqual(reads);
      // The per-frame scale override also configures the host for subsequent calls.
      temporalUpscaler.setRenderScale(0.5);

      const assertIntactAfterUncommittedResize = async (
        attempt: () => void,
        expectedAccumBeforeRetry: number,
      ) => {
        const committedReadBefore = pool.peek(colorKey, vk)?.read;
        expect(committedReadBefore).toBeDefined();
        attempt();
        // Budget, read slot identity, accumulated count, and snapshot ages MUST remain at committed 64x64!
        expect(temporalUpscaler.inspectHistoryBudget().outputExtent).toEqual({
          width: 64,
          height: 64,
        });
        expect(pool.peek(colorKey, vk)?.read).toBe(committedReadBefore);
        expect(pool.peek(colorKey, vk)?.width).toBe(64);
        expect(pool.peek(colorKey, vk)?.historyValid).toBe(true);
        const midRes = temporalUpscaler.inspectResurrection(vk);
        expect(midRes.accumulatedFrameCount).toBe(expectedAccumBeforeRetry);
        expect(midRes.slots[0].storedAt).toBe(0);
        expect(midRes.slots[1].storedAt).toBe(5);
        expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(baselineResident);

        // Retry 64x64 and verify live GPU previousColor, previousGuide, and previousMetadata validity!
        const retryGrid = await captureHostGrid(native, recorder, () => {
          host.renderWorld(world, { width: 64, height: 64, cameraEntity: cam }).unwrap();
        });
        expect(retryGrid.params.historyValid).toBe(true);
        expect(retryGrid.params.analysisValid).toBe(true);
        expect(retryGrid.previousColor?.width).toBe(64);
        expect(retryGrid.previousColor?.rgba[(32 * 64 + 32) * 4] ?? 0).toBeCloseTo(0.9, 2);
        expect(retryGrid.previousGuide?.width).toBe(64);
        expect(retryGrid.previousGuide?.rgba[(16 * 64 + 16) * 4] ?? 0).toBeGreaterThan(0.2);
        expect(retryGrid.previousMetadata?.width).toBe(64);
        expect(retryGrid.previousMetadata?.rgba[(32 * 64 + 32) * 4] ?? 0).toBeGreaterThan(0.15);
        const postRes = temporalUpscaler.inspectResurrection(vk);
        expect(postRes.accumulatedFrameCount).toBe(expectedAccumBeforeRetry + 1);
        expect(postRes.slots[1].age).toBe(postRes.resurrectionFrame - 5);
      };

      // 1. 48x48 pre-submit fault
      await assertIntactAfterUncommittedResize(() => {
        const wasTriggered = installOneShotPreSubmitFault(kernel);
        try {
          const bad = host.renderWorld(world, { width: 48, height: 48, cameraEntity: cam });
          expect(bad.ok).toBe(false);
          expect(wasTriggered()).toBe(true);
        } finally {
          clearPreSubmitFault(kernel);
        }
      }, 6);

      // 2. 48x48 beginFrameBatch + abortFrameBatch
      await assertIntactAfterUncommittedResize(() => {
        host.beginFrameBatch();
        host.renderWorld(world, { width: 48, height: 48, cameraEntity: cam }).unwrap();
        host.abortFrameBatch();
      }, 7);

      // 3. 48x48 skipTemporal: true
      await assertIntactAfterUncommittedResize(() => {
        host
          .renderWorld(world, { width: 48, height: 48, cameraEntity: cam, skipTemporal: true })
          .unwrap();
      }, 8);

      // 4. Committed 48x48 resize resets temporal accumulation cleanly and reclaims old 64x64 textures
      const committedResizeGrid = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 48, height: 48, cameraEntity: cam }).unwrap();
      });
      expect(committedResizeGrid.params.historyValid).toBe(false);
      expect(temporalUpscaler.inspectHistoryBudget().outputExtent).toEqual({
        width: 48,
        height: 48,
      });
      expect(pool.peek(colorKey, vk)?.width).toBe(48);
      expect(pool.peek(colorKey, vk)?.historyValid).toBe(true);
      expect(temporalUpscaler.inspectResurrection(vk).accumulatedFrameCount).toBe(1);
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBeLessThanOrEqual(
        baselineResident,
      );

      const second48Grid = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 48, height: 48, cameraEntity: cam }).unwrap();
      });
      expect(second48Grid.params.historyValid).toBe(true);
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('Review 23.4 Part 0.4: omits temporal-upscaler-spatial resource/dispatch/readback when SpatialAA is off, restores on toggle, and verifies disoccluded glyph aliasing mask, edge direction, noise byte, post-reconstruct error reduction, and flipped/scrambled negative cases', {
    timeout: 240_000,
  }, async () => {
    let recorder!: RecorderAttachment;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const brightMat = assets.create(Materials.unlit([0.95, 0.95, 0.95, 1])).unwrap();
      const darkOccMat = assets.create(Materials.unlit([0.03, 0.03, 0.04, 1])).unwrap();

      // High-contrast tilted 'F' glyph strokes at z = 0 behind a movable foreground occluder at z = 1.6
      const stemMesh = assets.create(createBoxGeometry(0.42, 2.6, 0.1).unwrap()).unwrap();
      const topBarMesh = assets.create(createBoxGeometry(2.6, 0.42, 0.1).unwrap()).unwrap();
      const midBarMesh = assets.create(createBoxGeometry(2.0, 0.38, 0.1).unwrap()).unwrap();
      const occMesh = assets.create(createBoxGeometry(4.2, 4.2, 0.15).unwrap()).unwrap();
      const glyphTilt = quat.fromEuler(quat.create(), 0, 0, 0.34);

      for (const [mesh, pos] of [
        [stemMesh, [-0.55, 0.0, 0.0]],
        [topBarMesh, [0.05, 0.88, 0.0]],
        [midBarMesh, [-0.12, 0.12, 0.0]],
      ] as const) {
        world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array(pos), quat: glyphTilt },
            },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [brightMat] } },
          )
          .unwrap();
      }
      const occluder = world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, 1.6]), quat: quat.create() },
          },
          { component: MeshFilter, data: { assetHandle: occMesh } },
          { component: MeshRenderer, data: { materials: [darkOccMat] } },
        )
        .unwrap();
      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4.4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4.4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      // 1. Off-mode zero cost on Low AND on High with explicit rejectionAntiAliasingQuality = 0, plus toggle recovery
      const temporalUpscaler = host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          historyScale: 1,
          resurrection: false,
          historyUpdateQuality: 'low',
          rejectionAntiAliasingQuality: 2,
        })
        .unwrap();

      const lowAudit = await captureHostFrameWithDownstreamAudit(native, recorder, 64, () => {
        host.renderWorld(world, { width: 64, height: 64, cameraEntity: cam }).unwrap();
      });
      expect(lowAudit.spatialStageCount).toBe(0);
      expect(lowAudit.grid.spatial).toBeNull();
      expect(host.inspectGraph()?.passes.some((p) => p.name === 'temporal-upscaler-spatial')).toBe(
        false,
      );
      expect(
        host.inspectGraph()?.resources.some((r) => r.name === 'temporal-upscaler-spatial'),
      ).toBe(false);

      temporalUpscaler.setHistoryUpdateQuality('high');
      temporalUpscaler.setRejectionAntiAliasingQuality(0);
      const explicitZeroAudit = await captureHostFrameWithDownstreamAudit(
        native,
        recorder,
        64,
        () => {
          host.renderWorld(world, { width: 64, height: 64, cameraEntity: cam }).unwrap();
        },
      );
      expect(explicitZeroAudit.spatialStageCount).toBe(0);
      expect(explicitZeroAudit.grid.spatial).toBeNull();
      expect(host.inspectGraph()?.passes.some((p) => p.name === 'temporal-upscaler-spatial')).toBe(
        false,
      );
      expect(
        host.inspectGraph()?.resources.some((r) => r.name === 'temporal-upscaler-spatial'),
      ).toBe(false);

      // Toggle SpatialAA ON (epic, quality 2) -> graph rebuilds with temporal-upscaler-spatial and restores clean execution
      temporalUpscaler.setHistoryUpdateQuality('epic');
      temporalUpscaler.setRejectionAntiAliasingQuality(2);
      for (let f = 0; f < 3; f++) {
        host.renderWorld(world, { width: 96, height: 96, cameraEntity: cam }).unwrap();
      }
      expect(host.inspectGraph()?.passes.some((p) => p.name === 'temporal-upscaler-spatial')).toBe(
        true,
      );
      expect(
        host.inspectGraph()?.resources.some((r) => r.name === 'temporal-upscaler-spatial'),
      ).toBe(true);

      // 2. Move foreground occluder away to suddenly reveal the high-contrast tilted 'F' glyph (disoccluded && !resurrect)
      world
        .set(occluder, Transform, {
          pos: new Float32Array([8.0, 0, 1.6]),
          quat: quat.create(),
        })
        .unwrap();
      propagateTransforms(world);

      const revealAudit = await captureHostFrameWithDownstreamAudit(native, recorder, 96, () => {
        host.renderWorld(world, { width: 96, height: 96, cameraEntity: cam }).unwrap();
      });
      expect(revealAudit.spatialStageCount).toBe(1);
      expect(revealAudit.grid.spatial).not.toBeNull();

      // Verify ShouldSpatialAntiAlias visible aliasing mask: active on high-contrast revealed glyph edges, 0 on flat corner background
      const cornerTrace = traceSinglePixelOnGrid(revealAudit.grid, undefined, 5, 'primary', 2, 2);
      expect(cornerTrace.validityAndRejection.spatialAaActive).toBe(false);

      const sceneTex = revealAudit.grid.scene;
      const decTex = revealAudit.grid.decision;
      const spTex = revealAudit.grid.spatial;
      if (!sceneTex || !decTex || !spTex) {
        throw new Error('Expected scene, decision, and spatial textures on reveal frame');
      }
      const inW = Math.round(revealAudit.grid.params.inputSize[0]);
      const inH = Math.round(revealAudit.grid.params.inputSize[1]);
      const exposure = revealAudit.grid.params.exposure;
      const f32 = Math.fround;
      const aaLdrLumaAt = (ix: number, iy: number) => {
        const cx = Math.min(inW - 1, Math.max(0, ix));
        const cy = Math.min(inH - 1, Math.max(0, iy));
        const o = (cy * sceneTex.width + cx) * 4;
        const r = Math.min(f32((sceneTex.rgba[o] ?? 0) * f32(exposure)), 64512);
        const g = Math.min(f32((sceneTex.rgba[o + 1] ?? 0) * f32(exposure)), 64512);
        const b = Math.min(f32((sceneTex.rgba[o + 2] ?? 0) * f32(exposure)), 64512);
        const luma = f32(f32(f32(0.299) * r + f32(0.587) * g) + f32(0.114) * b);
        return f32(luma / f32(0.5 + luma));
      };
      const verifyDisoccludedGlyphDirections = () => {
        let activeDisoccludedGlyphEdgeCount = 0;
        let exactReferenceDirectionMatchCount = 0;
        let totalDirectedEdgeCount = 0;
        let advancingHalfCount = 0;
        for (let iy = 3; iy < inH - 3; iy++) {
          for (let ix = 3; ix < inW - 3; ix++) {
            const decIdx = (iy * decTex.width + ix) * 4;
            const maskBits = Math.round((decTex.rgba[decIdx + 3] ?? 0) * 255);
            if ((maskBits & 1) === 0) continue;
            activeDisoccludedGlyphEdgeCount += 1;
            const spIdx = (iy * spTex.width + ix) * 4;
            const bx = Math.round((spTex.rgba[spIdx] ?? 0) * 255);
            const by = Math.round((spTex.rgba[spIdx + 1] ?? 0) * 255);
            const ox = bx === 0 ? 0 : (bx - 8) * (0.5 / 7);
            const oy = by === 0 ? 0 : (by - 8) * (0.5 / 7);
            if (Math.hypot(ox, oy) < 0.02) continue;
            totalDirectedEdgeCount += 1;
            const c = aaLdrLumaAt(ix, iy);
            const n = aaLdrLumaAt(ix, iy - 1);
            const s = aaLdrLumaAt(ix, iy + 1);
            const e = aaLdrLumaAt(ix + 1, iy);
            const w = aaLdrLumaAt(ix - 1, iy);
            const ne = aaLdrLumaAt(ix + 1, iy - 1);
            const nw = aaLdrLumaAt(ix - 1, iy - 1);
            const se = aaLdrLumaAt(ix + 1, iy + 1);
            const sw = aaLdrLumaAt(ix - 1, iy + 1);
            expect((ox !== 0) !== (oy !== 0)).toBe(true);
            const hVar = f32(
              f32(Math.abs(f32(0.5 * f32(ne + nw)) - n) + Math.abs(f32(0.5 * f32(e + w)) - c)) +
                Math.abs(f32(0.5 * f32(se + sw)) - s),
            );
            const vVar = f32(
              f32(Math.abs(f32(0.5 * f32(ne + se)) - e) + Math.abs(f32(0.5 * f32(n + s)) - c)) +
                Math.abs(f32(0.5 * f32(nw + sw)) - w),
            );
            const browseVert = hVar > vVar;
            const axisMatches =
              Math.abs(hVar - vVar) <= 1e-5 ||
              (browseVert ? ox !== 0 && oy === 0 : oy !== 0 && ox === 0);
            if (axisMatches) exactReferenceDirectionMatchCount += 1;
            const sideX = browseVert ? (Math.abs(w - c) > Math.abs(e - c) ? -1 : 1) : 0;
            const sideY = browseVert ? 0 : Math.abs(n - c) > Math.abs(s - c) ? -1 : 1;
            if (ox * sideX + oy * sideY > 0) advancingHalfCount += 1;
          }
        }
        expect(activeDisoccludedGlyphEdgeCount).toBeGreaterThan(10);
        expect(totalDirectedEdgeCount).toBeGreaterThan(4);
        expect(exactReferenceDirectionMatchCount).toBe(totalDirectedEdgeCount);
        expect(advancingHalfCount).toBeGreaterThan(0);
      };
      verifyDisoccludedGlyphDirections();

      // 3. Deterministic 1-texel stroke noise byte + disoccluded staircase reconstruct local error + flipped/scrambled negative cases
      const strokeLab = await runStage234SpatialLab(rhiDevice, {
        width: 16,
        height: 16,
        updateQuality: 'epic',
        spatialAaQuality: 2,
        sceneLuma: (_x, y) => (y === 8 ? 0.95 : 0.02),
      });
      const strokeCenter = strokeLab.at(8, 8);
      const strokeNoiseByte = Math.round(strokeCenter.noise * 255);
      expect(strokeNoiseByte).toBeGreaterThan(100);

      // Disoccluded 1:4 sloped high-contrast glyph bar edge: continuous subpixel boundary yEdge(x) = 8.0 + 0.25 * (x - 16)
      const yEdgeOf = (x: number) => 8.0 + 0.25 * (x - 16);
      const stepSceneLuma = (x: number, y: number) => (y + 0.5 >= yEdgeOf(x + 0.5) ? 0.92 : 0.04);
      const analyticalSmoothLuma = (x: number, y: number) => {
        const cov = Math.max(0, Math.min(1, y + 1.0 - yEdgeOf(x + 0.5)));
        return 0.04 * (1 - cov) + 0.92 * cov;
      };
      const stepSpatial = await runStage234SpatialLab(rhiDevice, {
        width: 32,
        height: 16,
        updateQuality: 'epic',
        spatialAaQuality: 2,
        sceneLuma: stepSceneLuma,
      });

      const evalEdgeError = async (
        spQual: 0 | 2,
        spatialMode: 'true' | 'flipped' | 'scrambled',
      ): Promise<number> => {
        const rec = await runStage234ReconstructLab(rhiDevice, {
          inW: 32,
          inH: 16,
          outW: 32,
          outH: 16,
          histW: 32,
          histH: 16,
          historyValid: true,
          // Out-of-viewport motion forces disoccluded = true (fresh disoccluded text/edge -> aaLerp = 1.0)
          motionUv: [2.0, 2.0],
          updateQuality: 'epic',
          spatialAaQuality: spQual,
          scenePixel: (x, y) => {
            const v = stepSceneLuma(x, y);
            return [v, v, v, 1];
          },
          spatialPixel: (x, y) => {
            const tap = stepSpatial.at(x, y);
            if (spatialMode === 'true') return [tap.offsetX, tap.offsetY, tap.noise];
            if (spatialMode === 'flipped') return [-tap.offsetX, -tap.offsetY, tap.noise];
            const h = (((x * 73 + y * 37 + 11) % 15) - 7) * (0.5 / 7);
            const v = (((x * 29 + y * 97 + 5) % 15) - 7) * (0.5 / 7);
            return [h, v, tap.noise];
          },
        });
        let errSum = 0;
        let count = 0;
        for (let y = 5; y <= 11; y++) {
          for (let x = 4; x < 28; x++) {
            const dist = Math.abs(y + 0.5 - yEdgeOf(x + 0.5));
            if (dist > 1.25) continue;
            const obs = rec.color[(y * 32 + x) * 4] ?? 0;
            errSum += Math.abs(obs - analyticalSmoothLuma(x, y));
            count += 1;
          }
        }
        return errSum / Math.max(1, count);
      };

      const errOff = await evalEdgeError(0, 'true');
      const errTrue = await evalEdgeError(2, 'true');
      const errFlipped = await evalEdgeError(2, 'flipped');
      const errScrambled = await evalEdgeError(2, 'scrambled');

      expect(errTrue).toBeLessThan(errOff);
      expect(errFlipped).toBeGreaterThan(errOff);
      expect(errFlipped).toBeGreaterThan(errTrue * 1.25);
      expect(errScrambled).toBeGreaterThan(errTrue * 1.25);
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});

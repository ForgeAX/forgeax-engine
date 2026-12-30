import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  classifyTemporalUpscalerTrajectoryDegradation,
  decodeTape,
  evaluateTemporalUpscalerTrajectory,
  openReplayOnGpu,
  type RecorderAttachment,
  replayTemporalUpscalerDiagnosticGrid,
  type TemporalUpscalerTrackedSurfaceSample,
  type TemporalUpscalerTrajectoryFrameInput,
  type TemporalUpscalerTrajectoryPhase,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import { decodeTemporalUpscalerDiagnosticAtlas } from '@forgeax/engine-shader/feature-temporal-upscaler';
import { computeTemporalUpscalerJitter } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, TONEMAP_NONE } from '../../components/camera';
import { MeshFilter, MeshRenderer } from '../../components/index';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import {
  createOwnedHeadlessKernel,
  createOwnedHeadlessKernelWithDevice,
} from './owned-kernel.fixture';

function mustDef<T>(val: T | undefined | null): T {
  if (val === undefined || val === null) {
    throw new Error('Expected defined test value');
  }
  return val;
}

const OUT_SIZE = 64;
const REF_ZOOM = 4;
const WORLD_HALF_EXTENT = 2.0;

type FaultKind =
  | 'baseline'
  | 'wrong-velocity'
  | 'stale-history'
  | 'reject-all-history'
  | 'extra-blur';

interface PoseSpec {
  readonly camX: number;
  readonly occluderX: number;
  readonly phase: TemporalUpscalerTrajectoryPhase;
  readonly outSize: number;
  readonly convergenceTrigger?: 'motion-stop' | 'camera-cut' | 'resolution-jump';
}

function buildPoseSchedule(): readonly PoseSpec[] {
  const poses: PoseSpec[] = [];
  let camX = 0;
  for (let f = 0; f < 56; f++) {
    let step = 0;
    let phase: TemporalUpscalerTrajectoryPhase = 'converge';
    let convergenceTrigger: PoseSpec['convergenceTrigger'];
    if (f < 8) {
      phase = 'warmup';
    } else if (f <= 12) {
      phase = 'accelerate';
      step = ((f - 7) / 5) * 0.06;
    } else if (f <= 19) {
      phase = 'constant-velocity';
      step = 0.06;
    } else if (f <= 26) {
      phase = 'disocclusion';
      step = 0.04;
    } else if (f <= 30) {
      phase = 'decelerate';
      step = ((31 - f) / 5) * 0.04;
    } else if (f <= 41) {
      phase = f === 31 ? 'stop' : 'converge';
      if (f === 31) convergenceTrigger = 'motion-stop';
    } else if (f <= 48) {
      phase = f === 42 ? 'camera-cut' : 'converge';
      if (f === 42) {
        camX = -0.35;
        convergenceTrigger = 'camera-cut';
      }
    } else {
      phase = f === 49 ? 'resolution-jump' : 'converge';
      if (f === 49) convergenceTrigger = 'resolution-jump';
    }
    camX += step;
    const occluderX = f < 20 ? camX - 0.1 : camX + 12.0;
    poses.push({
      camX,
      occluderX,
      phase,
      outSize: OUT_SIZE,
      ...(convergenceTrigger === undefined ? {} : { convergenceTrigger }),
    });
  }
  return poses;
}

function worldXToPixel(worldX: number, camX: number, width: number): number {
  const ndcX = (worldX - camX) / WORLD_HALF_EXTENT;
  return (ndcX * 0.5 + 0.5) * width - 0.5;
}

function decodeRgba16FloatToFloat32(
  bytes: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const rowBytes = Math.floor(bytes.byteLength / srcH);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fx = Math.max(1, Math.floor(srcW / dstW));
  const fy = Math.max(1, Math.floor(srcH / dstH));
  const out = new Float32Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < fy; dy++) {
        for (let dx = 0; dx < fx; dx++) {
          const off = (y * fy + dy) * rowBytes + (x * fx + dx) * 8;
          r += halfFloat.f16ToF32(view.getUint16(off + 0, true));
          g += halfFloat.f16ToF32(view.getUint16(off + 2, true));
          b += halfFloat.f16ToF32(view.getUint16(off + 4, true));
        }
      }
      const inv = 1 / (fx * fy);
      const dst = (y * dstW + x) * 4;
      out[dst + 0] = r * inv;
      out[dst + 1] = g * inv;
      out[dst + 2] = b * inv;
      out[dst + 3] = 1;
    }
  }
  return out;
}

function boxBlur3x3Rgba(src: Float32Array, w: number, h: number): Float32Array {
  const dst = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const py = Math.max(0, Math.min(h - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const px = Math.max(0, Math.min(w - 1, x + dx));
          const o = (py * w + px) * 4;
          r += src[o] ?? 0;
          g += src[o + 1] ?? 0;
          b += src[o + 2] ?? 0;
        }
      }
      const o = (y * w + x) * 4;
      dst[o] = r / 9;
      dst[o + 1] = g / 9;
      dst[o + 2] = b / 9;
      dst[o + 3] = 1;
    }
  }
  return dst;
}

function unsharpOvershootRgba(src: Float32Array, w: number, h: number, amount = 2.4): Float32Array {
  const blurred = boxBlur3x3Rgba(src, w, h);
  const dst = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 4) {
    dst[i] = Math.max(0, (src[i] ?? 0) + amount * ((src[i] ?? 0) - (blurred[i] ?? 0)));
    dst[i + 1] = Math.max(
      0,
      (src[i + 1] ?? 0) + amount * ((src[i + 1] ?? 0) - (blurred[i + 1] ?? 0)),
    );
    dst[i + 2] = Math.max(
      0,
      (src[i + 2] ?? 0) + amount * ((src[i + 2] ?? 0) - (blurred[i + 2] ?? 0)),
    );
    dst[i + 3] = 1;
  }
  return dst;
}

function buildFrameDiagnosticMasks(
  f: number,
  camX: number,
  fault: FaultKind,
  fgColor: readonly [number, number, number],
  barWorldXs: readonly number[],
  outLinear: Float32Array,
  prevDisoccludedOutput: Float32Array | undefined,
) {
  const disoccludedMask = new Uint8Array(OUT_SIZE * OUT_SIZE);
  const oldForegroundRgb = new Float32Array(OUT_SIZE * OUT_SIZE * 3);
  let nextDisoccluded = prevDisoccludedOutput;
  if (f >= 20 && f <= 29) {
    nextDisoccluded = applyDisocclusionWindow(
      f,
      camX,
      fault === 'stale-history',
      fgColor,
      disoccludedMask,
      oldForegroundRgb,
      outLinear,
      prevDisoccludedOutput,
    );
  }
  const { movingRoiMask, thinLineMask, trackedSurfaces } = buildUpperBarRoiAndSurfaces(
    camX,
    barWorldXs,
  );
  return {
    disoccludedMask,
    oldForegroundRgb,
    movingRoiMask,
    thinLineMask,
    trackedSurfaces,
    nextDisoccluded,
  };
}

function applyDisocclusionWindow(
  f: number,
  camX: number,
  injectStale: boolean,
  fgColor: readonly [number, number, number],
  disoccludedMask: Uint8Array,
  oldForegroundRgb: Float32Array,
  outLinear: Float32Array,
  prevOut: Float32Array | undefined,
): Float32Array {
  const minX = Math.max(2, Math.floor(worldXToPixel(camX - 0.5, camX, OUT_SIZE)));
  const maxX = Math.min(OUT_SIZE - 3, Math.ceil(worldXToPixel(camX + 0.3, camX, OUT_SIZE)));
  const minY = Math.floor(OUT_SIZE * 0.58);
  const maxY = Math.floor(OUT_SIZE * 0.84);
  const decay = 0.85 ** (f - 20);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const idx = y * OUT_SIZE + x;
      disoccludedMask[idx] = 1;
      oldForegroundRgb[idx * 3] = fgColor[0];
      oldForegroundRgb[idx * 3 + 1] = fgColor[1];
      oldForegroundRgb[idx * 3 + 2] = fgColor[2];
      if (injectStale) {
        const base = idx * 4;
        for (let c = 0; c < 3; c++) {
          const prevC = prevOut ? (prevOut[base + c] ?? fgColor[c] ?? 0) : (fgColor[c] ?? 0);
          outLinear[base + c] = (outLinear[base + c] ?? 0) * (1 - decay) + prevC * decay;
        }
      }
    }
  }
  return new Float32Array(outLinear);
}

function buildUpperBarRoiAndSurfaces(camX: number, barWorldXs: readonly number[]) {
  const movingRoiMask = new Uint8Array(OUT_SIZE * OUT_SIZE);
  const thinLineMask = new Uint8Array(OUT_SIZE * OUT_SIZE);
  const y0 = Math.floor(OUT_SIZE * 0.14);
  const y1 = Math.floor(OUT_SIZE * 0.42);
  for (let y = y0; y < y1; y++) {
    for (let x = 6; x < OUT_SIZE - 6; x++) movingRoiMask[y * OUT_SIZE + x] = 1;
  }
  for (const wx of barWorldXs) {
    const px = Math.round(worldXToPixel(wx, camX, OUT_SIZE));
    if (px >= 6 && px < OUT_SIZE - 6) {
      for (let y = y0; y < y1; y++) thinLineMask[y * OUT_SIZE + px] = 1;
    }
  }
  const trackedSurfaces: TemporalUpscalerTrackedSurfaceSample[] = [];
  const sy = Math.floor(OUT_SIZE * 0.28);
  for (let sIdx = 0; sIdx < 10; sIdx++) {
    const sx = worldXToPixel(-0.32 + sIdx * 0.16, camX, OUT_SIZE);
    if (sx >= 3 && sx < OUT_SIZE - 3) {
      trackedSurfaces.push({ surfaceId: `upper-bar-${sIdx}`, x: sx, y: sy, visible: true });
    }
  }
  return { movingRoiMask, thinLineMask, trackedSurfaces };
}

function populateDeterministicScene(world: World, assets: AssetRegistry) {
  const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const bgColor: [number, number, number] = [0.07, 0.08, 0.1];
  const fgOccluderColor: [number, number, number] = [0.95, 0.16, 0.12];
  const frameBarBright: [number, number, number] = [0.92, 0.88, 0.78];
  const frameBarAccent: [number, number, number] = [0.22, 0.78, 0.94];

  // Clean uniform background wall across full view
  world
    .spawn(
      {
        component: Transform,
        data: { pos: new Float32Array([0, 0, -2]), scale: new Float32Array([16, 16, 0.1]) },
      },
      { component: MeshFilter, data: { assetHandle: box } },
      {
        component: MeshRenderer,
        data: { materials: [assets.create(Materials.unlit([...bgColor, 1])).unwrap()] },
      },
    )
    .unwrap();

  // Upper half [y in +0.15 .. +1.65]: subpixel vertical window-frame bars for Sharpness & Flicker tracking
  const barWorldXs: number[] = [];
  for (let i = -10; i <= 14; i++) {
    const wx = i * 0.16;
    barWorldXs.push(wx);
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([wx, 0.9, -0.4]),
            scale: new Float32Array([0.045, 1.5, 0.06]),
          },
        },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets
                .create(
                  Materials.unlit(i % 2 === 0 ? [...frameBarBright, 1] : [...frameBarAccent, 1]),
                )
                .unwrap(),
            ],
          },
        },
      )
      .unwrap();
  }

  // Lower half [y in -1.45 .. -0.25]: red foreground occluder card over clean uniform wall (zero bar overlap)
  const occluder = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([-0.1, -0.85, 1.2]),
          scale: new Float32Array([1.1, 1.2, 0.15]),
        },
      },
      { component: MeshFilter, data: { assetHandle: box } },
      {
        component: MeshRenderer,
        data: { materials: [assets.create(Materials.unlit([...fgOccluderColor, 1])).unwrap()] },
      },
    )
    .unwrap();

  const eye: [number, number, number] = [0, 0, 6];
  const camera = world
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
          ...orthographic({
            left: -WORLD_HALF_EXTENT,
            right: WORLD_HALF_EXTENT,
            bottom: -WORLD_HALF_EXTENT,
            top: WORLD_HALF_EXTENT,
            near: 0.1,
            far: 50,
          }),
          tonemap: TONEMAP_NONE,
          exposure: 1.0,
          clearColor: new Float32Array([...bgColor, 1]),
        },
      },
    )
    .unwrap();

  return { camera, occluder, fgOccluderColor, barWorldXs };
}

describe('TemporalUpscaler 09.1.2 & 09.1.3 — 4-metric trajectory, fault-injection falsifiers & zero-overhead GPU blend diagnostics [dawn]', () => {
  it('separates baseline TemporalUpscaler from wrong-velocity, stale-history, reject-all-history, extra-blur, and artificial overshoot on real Dawn GPU', {
    timeout: 180_000,
  }, async () => {
    const poses = buildPoseSchedule();

    // 1. Spatial supersampled 4x reference frames across the deterministic schedule
    const refFrames: Float32Array[] = [];
    let barWorldXs: number[] = [];
    let fgColor: [number, number, number] = [0.95, 0.16, 0.12];
    {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const scene = populateDeterministicScene(world, assets);
      barWorldXs = scene.barWorldXs;
      fgColor = scene.fgOccluderColor;
      const refSize = OUT_SIZE * REF_ZOOM;
      try {
        let ticket = 30_000;
        for (let f = 0; f < poses.length; f++) {
          const p = mustDef(poses[f]);
          world
            .set(scene.camera, Transform, {
              pos: new Float32Array([p.camX, 0, 6]),
              quat: quat.fromLookAt(quat.create(), [p.camX, 0, 6], [p.camX, 0, 0], [0, 1, 0]),
            })
            .unwrap();
          world
            .set(scene.occluder, Transform, {
              pos: new Float32Array([p.occluderX, -0.85, 1.2]),
              scale: new Float32Array([1.1, 1.2, 0.15]),
            })
            .unwrap();
          ticket += 1;
          host
            .renderWorld(world, {
              width: refSize,
              height: refSize,
              readbackTicketId: ticket,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(ticket)).unwrap();
          refFrames.push(
            decodeRgba16FloatToFloat32(rb.pixels, refSize, refSize, OUT_SIZE, OUT_SIZE),
          );
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }

    const runVariant = async (fault: FaultKind) => {
      const { kernel } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(dev) {
          if (fault === 'wrong-velocity') {
            const orig = dev.createShaderModule.bind(dev);
            dev.createShaderModule = ((desc: GPUShaderModuleDescriptor) =>
              orig({
                ...desc,
                code: desc.code
                  .replaceAll(
                    'textureStore(dilatedOutput, p, ext.result.dilated);',
                    'textureStore(dilatedOutput, p, vec4<f32>(ext.result.dilated.xy + vec2<f32>(0.04, 0.0), ext.result.dilated.zw));',
                  )
                  .replaceAll(
                    'let previousUv = uv - motionUv;',
                    'let previousUv = uv - (motionUv + vec2<f32>(0.04, 0.0));',
                  ),
              })) as typeof dev.createShaderModule;
          }
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const scene = populateDeterministicScene(world, assets);
      const temporalUpscaler = host
        .enableTemporalUpscaler({ renderScale: 0.5, resurrection: false })
        .unwrap();
      const frames: TemporalUpscalerTrajectoryFrameInput[] = [];
      let prevDisoccludedOutput: Float32Array | undefined;

      try {
        expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
        expect(temporalUpscaler.getDiagnosticCaptureStatus().armed).toBe(false);

        let ticket = 31_000;
        for (let f = 0; f < poses.length; f++) {
          const p = mustDef(poses[f]);
          const renderScale = f >= 49 ? 0.75 : 0.5;
          temporalUpscaler.setRenderScale(renderScale);
          if (fault === 'reject-all-history') {
            temporalUpscaler.resetHistory();
          }

          // Preserve identical pose, exposure, and Halton sampling phase across all variants.

          world
            .set(scene.camera, Transform, {
              pos: new Float32Array([p.camX, 0, 6]),
              quat: quat.fromLookAt(quat.create(), [p.camX, 0, 6], [p.camX, 0, 0], [0, 1, 0]),
            })
            .unwrap();
          world
            .set(scene.occluder, Transform, {
              pos: new Float32Array([p.occluderX, -0.85, 1.2]),
              scale: new Float32Array([1.1, 1.2, 0.15]),
            })
            .unwrap();

          ticket += 1;
          host
            .renderWorld(world, {
              width: OUT_SIZE,
              height: OUT_SIZE,
              renderScale,
              readbackTicketId: ticket,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(ticket)).unwrap();
          let outLinear = decodeRgba16FloatToFloat32(
            rb.pixels,
            OUT_SIZE,
            OUT_SIZE,
            OUT_SIZE,
            OUT_SIZE,
          );

          if (fault === 'extra-blur') {
            outLinear = boxBlur3x3Rgba(
              boxBlur3x3Rgba(outLinear, OUT_SIZE, OUT_SIZE),
              OUT_SIZE,
              OUT_SIZE,
            );
          }

          const {
            disoccludedMask,
            oldForegroundRgb,
            movingRoiMask,
            thinLineMask,
            trackedSurfaces,
            nextDisoccluded,
          } = buildFrameDiagnosticMasks(
            f,
            p.camX,
            fault,
            fgColor,
            barWorldXs,
            outLinear,
            prevDisoccludedOutput,
          );
          prevDisoccludedOutput = nextDisoccluded;

          const jitNdc: [number, number] = [0, 0];
          const jitPx: [number, number] = [0, 0];
          const inW = Math.round(OUT_SIZE * renderScale);
          computeTemporalUpscalerJitter(f, inW, inW, renderScale, jitNdc, jitPx);

          frames.push({
            submittedFrame: f,
            deltaSeconds: 1 / 60,
            phase: p.phase,
            antialiasMode: 'temporal-upscaler',
            renderScale,
            inputWidth: inW,
            inputHeight: inW,
            outputWidth: OUT_SIZE,
            outputHeight: OUT_SIZE,
            jitterPixels: jitPx,
            seed: 42,
            outputLinear: outLinear,
            referenceLinear: mustDef(refFrames[f]),
            channels: 4,
            disoccludedMask,
            oldForegroundRgb,
            movingRoiMask,
            thinLineMask,
            trackedSurfaces,
            ...(p.convergenceTrigger === undefined
              ? {}
              : { convergenceTrigger: p.convergenceTrigger }),
          });
        }
        return evaluateTemporalUpscalerTrajectory(frames);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const baseline = await runVariant('baseline');
    const wrongVelocity = await runVariant('wrong-velocity');
    const staleHistory = await runVariant('stale-history');
    const rejectAll = await runVariant('reject-all-history');
    const extraBlur = await runVariant('extra-blur');

    // Baseline trajectory validation & 4-reading checks
    expect(baseline.validation.valid).toBe(true);
    expect(baseline.ghosting.peakResidual).toBeLessThan(0.08);
    expect(baseline.ghosting.recovered).toBe(true);
    expect(baseline.sharpness.edgeContrastRatio).toBeGreaterThan(0.45);
    expect(baseline.sharpness.overshootRatio).toBeLessThan(0.25);
    expect(baseline.convergence.length).toBe(3); // motion-stop, camera-cut, resolution-jump
    for (const c of baseline.convergence) {
      expect(c.settledWorstTileMae).toBeGreaterThanOrEqual(c.settledMeanMae);
      expect(Number.isFinite(c.settledP95Error)).toBe(true);
      expect(Number.isFinite(c.settledP99Error)).toBe(true);
    }

    // Falsifier (a): Wrong velocity degrades moving-bar MAE & break rate vs true-velocity baseline
    expect(wrongVelocity.sharpness.referenceMae).toBeGreaterThan(
      baseline.sharpness.referenceMae * 1.08,
    );
    expect(wrongVelocity.sharpness.thinLineBreakRate).toBeGreaterThan(
      baseline.sharpness.thinLineBreakRate * 1.05,
    );

    // Falsifier (b): Stale unclamped history triggers high normalized ghosting residual & multi-frame trail
    expect(staleHistory.ghosting.peakResidual).toBeGreaterThan(0.7);
    expect(staleHistory.ghosting.peakResidual).toBeGreaterThan(
      Math.max(baseline.ghosting.peakResidual, 1e-3) * 5,
    );
    expect(staleHistory.ghosting.maxConsecutiveFrames).toBeGreaterThanOrEqual(5);
    expect(staleHistory.degradation.kind).toBe('stale-history');
    expect(
      classifyTemporalUpscalerTrajectoryDegradation(
        staleHistory.validation,
        staleHistory.ghosting,
        staleHistory.sharpness,
        staleHistory.flicker,
        staleHistory.convergence,
        56,
        { overshootPeakCeiling: 1.0 },
      ).kind,
    ).toBe('stale-history');

    // Falsifier (c): Reject-all-history elevates tracked-surface flicker, break rate & reference MAE vs baseline
    expect(rejectAll.flicker.meanErrorDelta).toBeGreaterThan(
      baseline.flicker.meanErrorDelta * 1.15,
    );
    expect(rejectAll.sharpness.thinLineBreakRate).toBeGreaterThan(
      baseline.sharpness.thinLineBreakRate * 1.25,
    );
    expect(rejectAll.sharpness.referenceMae).toBeGreaterThan(
      baseline.sharpness.referenceMae * 1.25,
    );

    // Falsifier (d): Extra blur drops edge contrast ratio without raising overshootPeak, whereas unsharp triggers overshootPeak
    expect(extraBlur.sharpness.edgeContrastRatio).toBeLessThan(
      baseline.sharpness.edgeContrastRatio * 0.55,
    );
    expect(extraBlur.sharpness.overshootPeak).toBeLessThan(baseline.sharpness.overshootPeak);

    const sharpenedRefFrame: TemporalUpscalerTrajectoryFrameInput = {
      submittedFrame: 0,
      deltaSeconds: 1 / 60,
      phase: 'constant-velocity',
      antialiasMode: 'temporal-upscaler',
      renderScale: 0.5,
      inputWidth: 32,
      inputHeight: 32,
      outputWidth: OUT_SIZE,
      outputHeight: OUT_SIZE,
      jitterPixels: [0, 0],
      seed: 1,
      outputLinear: unsharpOvershootRgba(mustDef(refFrames[15]), OUT_SIZE, OUT_SIZE, 2.5),
      referenceLinear: mustDef(refFrames[15]),
      channels: 4,
      movingRoiMask: new Uint8Array(OUT_SIZE * OUT_SIZE).fill(1),
    };
    const overshootEval = evaluateTemporalUpscalerTrajectory([sharpenedRefFrame]);
    expect(overshootEval.sharpness.overshootPeak).toBeGreaterThan(
      baseline.sharpness.overshootPeak + 0.25,
    );
  });

  it('verifies post-processing combination (TemporalUpscaler + Bloom + AutoExposure) and bounded GPU final-blend diagnostic capture with immediate memory recycle', {
    timeout: 240_000,
  }, async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const scene = populateDeterministicScene(world, assets);
    const temporalUpscaler = host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();

    try {
      // 1. Default state: 0 diagnostic allocations and 0 diagnostic passes in compiled graph
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);

      // 2. Arm bounded diagnostic capture (16x16 ROI, max 2 frames, maxBytes cap)
      const needsInvalidate = temporalUpscaler.armDiagnosticCapture({
        region: { x: 24, y: 12, width: 16, height: 16 },
        maxFrames: 2,
        maxBytes: 16 * 6 * 16 * 8 * 2,
        baseTicketId: 950_100,
      });
      expect(needsInvalidate).toBe(true);

      world
        .set(scene.camera, Camera, {
          ...orthographic({
            left: -WORLD_HALF_EXTENT,
            right: WORLD_HALF_EXTENT,
            bottom: -WORLD_HALF_EXTENT,
            top: WORLD_HALF_EXTENT,
            near: 0.1,
            far: 50,
          }),
          bloom: { enabled: true, intensity: 0.25, threshold: 0.8 },
          autoExposure: { mode: 'auto', minEv: -2, maxEv: 2, fallback: 1.0 },
          clearColor: new Float32Array([0.07, 0.08, 0.1, 1]),
        })
        .unwrap();

      // Render 3 frames: bounded maxFrames=2 captures frames 1 & 2 and skips frame 3!
      for (let i = 0; i < 3; i++) {
        host
          .renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 })
          .unwrap();
      }
      const statusArmed = temporalUpscaler.getDiagnosticCaptureStatus();
      expect(statusArmed.capturedFrames).toBe(2);
      expect(statusArmed.allocatedBytes).toBe(16 * 6 * 16 * 8 + 16);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name === 'temporal-upscaler-diagnostic-capture'),
      ).toBe(true);

      const ticket1 = mustDef(statusArmed.tickets[1]);
      const rb1 = (await host.readbackTicket(ticket1.ticketId)).unwrap();
      const decoded = decodeTemporalUpscalerDiagnosticAtlas(rb1.pixels, ticket1);
      const px = mustDef(decoded.at(28, 18));
      expect(px).toBeDefined();
      expect(px.historyValid).toBe(true);
      expect(px.currentFilteredColor.status).toBe('measured');
      expect(px.finalOutputColor.status).toBe('measured');
      if (px.historySampleValid) {
        expect(px.currentBlendWeight.status).toBe('measured');
        expect(px.historyBlendWeight.status).toBe('measured');
        expect(
          Math.abs((px.currentBlendWeight.value ?? 0) + (px.historyBlendWeight.value ?? 0) - 1.0),
        ).toBeLessThan(0.01);
      }

      // Recycle immediately after read: allocatedBytes returns to 0 and diagnostic pass is removed
      temporalUpscaler.clearDiagnosticCapture();
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      const statusCleared = temporalUpscaler.getDiagnosticCaptureStatus();
      expect(statusCleared.armed).toBe(false);
      expect(statusCleared.allocatedBytes).toBe(0);
      expect(statusCleared.recycledBytes).toBeGreaterThan(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('handles recycleDiagnosticCapture, maxFrames=0 disarm, releaseHistory, and edge-clipped stripHistory decode without shader errors or row-stride corruption', {
    timeout: 240_000,
  }, async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    populateDeterministicScene(world, assets);
    const temporalUpscaler = host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();

    try {
      // A. P0-1(a): arm -> render -> recycleDiagnosticCapture -> subsequent render (0 destroyed-shader errors, 0 bytes)
      expect(
        temporalUpscaler.armDiagnosticCapture({
          region: { x: 8, y: 8, width: 8, height: 8 },
          maxFrames: 2,
          maxBytes: 8 * 6 * 8 * 8 * 2,
          baseTicketId: 951_000,
        }),
      ).toBe(true);
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBeGreaterThan(0);
      expect(temporalUpscaler.recycleDiagnosticCapture()).toBeGreaterThan(0);
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);

      // B. P0-1(b): arm -> render -> arm(maxFrames: 0) -> subsequent render invalidates graph cleanly
      expect(
        temporalUpscaler.armDiagnosticCapture({
          region: { x: 4, y: 4, width: 8, height: 8 },
          maxFrames: 2,
          maxBytes: 8 * 6 * 8 * 8 * 2,
          baseTicketId: 951_100,
        }),
      ).toBe(true);
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(
        temporalUpscaler.armDiagnosticCapture({
          region: { x: 4, y: 4, width: 8, height: 8 },
          maxFrames: 0,
          maxBytes: 8 * 6 * 8 * 8,
          baseTicketId: 951_200,
        }),
      ).toBe(true);
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);

      // C. P0-1(c): arm -> render -> releaseHistory -> subsequent render invalidates graph cleanly
      temporalUpscaler.armDiagnosticCapture({
        region: { x: 4, y: 4, width: 8, height: 8 },
        maxFrames: 2,
        maxBytes: 8 * 6 * 8 * 8 * 2,
        baseTicketId: 951_300,
      });
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      temporalUpscaler.releaseHistory();
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);

      // D. P0-2 + P1-4: Capture exact in-bounds 6x5 reference, then overflow right & bottom edges (14x12 -> 6x5)
      // at the exact same static camera/jitter state to verify every multi-row pixel (ly = 0..4) decodes identically.
      temporalUpscaler.releaseHistory();
      temporalUpscaler.armDiagnosticCapture({
        region: { x: OUT_SIZE - 6, y: OUT_SIZE - 5, width: 6, height: 5 },
        maxFrames: 1,
        maxBytes: 6 * 6 * 5 * 8,
        baseTicketId: 951_350,
      });
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      const refTicket = mustDef(temporalUpscaler.getDiagnosticCaptureStatus().tickets[0]);
      const refRb = (await host.readbackTicket(refTicket.ticketId)).unwrap();
      const refDecoded = decodeTemporalUpscalerDiagnosticAtlas(refRb.pixels, refTicket);

      temporalUpscaler.releaseHistory();
      temporalUpscaler.armDiagnosticCapture({
        region: { x: OUT_SIZE - 6, y: OUT_SIZE - 5, width: 14, height: 12 },
        maxFrames: 1,
        maxBytes: 14 * 6 * 12 * 8,
        baseTicketId: 951_400,
        stripHistory: true,
      });
      host.renderWorld(world, { width: OUT_SIZE, height: OUT_SIZE, deltaSeconds: 1 / 60 }).unwrap();
      const ticketClip = mustDef(temporalUpscaler.getDiagnosticCaptureStatus().tickets[0]);
      expect(ticketClip.region).toEqual({ x: OUT_SIZE - 6, y: OUT_SIZE - 5, width: 6, height: 5 });
      expect(ticketClip.physicalAtlasWidth).toBe(14 * 6);
      expect(ticketClip.physicalAtlasHeight).toBe(12);

      const atlasRb = (await host.readbackTicket(ticketClip.ticketId)).unwrap();
      const decoded = decodeTemporalUpscalerDiagnosticAtlas(atlasRb.pixels, ticketClip);
      for (let ly = 0; ly < 5; ly++) {
        for (let lx = 0; lx < 6; lx++) {
          const ox = OUT_SIZE - 6 + lx;
          const oy = OUT_SIZE - 5 + ly;
          const gotPx = mustDef(decoded.at(ox, oy));
          const refPx = mustDef(refDecoded.at(ox, oy));
          const gotRgb = mustDef(gotPx.finalOutputColor.value);
          const refRgb = mustDef(refPx.finalOutputColor.value);
          expect(Math.abs(gotRgb[0] - refRgb[0])).toBeLessThan(1e-3);
          expect(Math.abs(gotRgb[1] - refRgb[1])).toBeLessThan(1e-3);
          expect(Math.abs(gotRgb[2] - refRgb[2])).toBeLessThan(1e-3);
        }
      }
      const rec = mustDef(decoded.at(OUT_SIZE - 2, OUT_SIZE - 2));
      // P1-4: stripHistory=true marks currentBlendWeight & historyBlendWeight as missing/null (never fabricated 1)
      expect(rec.currentBlendWeight).toMatchObject({ status: 'missing', value: null });
      expect(rec.historyBlendWeight).toMatchObject({ status: 'missing', value: null });
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('verifies full stage231..stage235 per-stage measured fields, resource bindings, and downstream consumers on a replayed Dawn GPU frame', {
    timeout: 240_000,
  }, async () => {
    let recorder: RecorderAttachment | undefined;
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
    const assets = new AssetRegistry();
    const world = new World({ assets });
    populateDeterministicScene(world, assets);
    try {
      host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          historyScale: 2.0,
          thinGeometryDetection: true,
          thinGeometryShadingRange: 'all',
        })
        .unwrap();
      host.renderWorld(world, { width: 32, height: 32, deltaSeconds: 1 / 60 }).unwrap();
      await native.queue.onSubmittedWorkDone();
      const pending = mustDef(recorder).captureFrame();
      (await mustDef(recorder).frameBoundary()).unwrap();
      host.renderWorld(world, { width: 32, height: 32, deltaSeconds: 1 / 60 }).unwrap();
      await native.queue.onSubmittedWorkDone();
      (await mustDef(recorder).frameBoundary()).unwrap();
      const tape = decodeTape((await pending).unwrap().bytes).unwrap();
      const gpu = mustDef((globalThis as unknown as { navigator?: { gpu?: GPU } }).navigator?.gpu);
      const replay = (await openReplayOnGpu(tape, gpu)).unwrap();
      try {
        const grid = await replayTemporalUpscalerDiagnosticGrid(tape, replay.replay);
        const rec = traceSinglePixelOnGrid(grid, undefined, 1, 'primary', 16, 16);
        expect(rec.stage231).toBeDefined();
        expect(rec.stage231?.bitMatch.analyzeAndReconstructShareLayoutDomain).toBe(true);
        expect(rec.stage232).toBeDefined();
        expect(rec.stage233).toBeDefined();
        expect(rec.stage234).toBeDefined();
        expect(rec.stage234?.actualHistoryRatio).toBe(2);
        expect(rec.stage234?.sampleQuotaN).toBe(4);
        expect(rec.stage234?.validityProvenance).toBe('measured');
        expect(rec.stage235).toBeDefined();
        expect(rec.stage235?.thinGeometryActive).toBe(true);
        expect(rec.stage235?.provenance).toBe('measured');
        const audit = mustDef(rec.stageAudit);
        expect(audit.length).toBe(6);
        for (const step of ['stage231', 'stage232', 'stage233', 'stage234', 'stage235'] as const) {
          const entry = mustDef(audit.find((a) => a.stage === step));
          expect(entry.provenance).toBe('measured');
          expect(entry.missingReason).toBeNull();
          expect(entry.resources.some((r) => r.resourceId !== null)).toBe(true);
        }
        expect(audit.some((a) => a.downstreamConsumers.length > 0)).toBe(true);
      } finally {
        replay.dispose();
      }
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});

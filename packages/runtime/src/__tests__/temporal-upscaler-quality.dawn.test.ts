import { mkdir, writeFile } from 'node:fs/promises';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  DynamicResolution,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { temporalJitterSampleCount } from '@forgeax/engine-render-kernel';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import {
  buildFrameModel,
  decodeTape,
  evaluateTemporalUpscalerCiExecutionLedger,
  kernelDeviceRecorder,
  type TemporalUpscalerCiLaneRecord,
  type TemporalUpscalerTrajectoryFrameInput,
  type TemporalUpscalerTrajectoryPhase,
  validateTemporalUpscalerTrajectoryCompleteness,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { computeTemporalUpscalerJitter } from '@forgeax/engine-shader/kernel-frame';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { encodeRgbaPng, offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import {
  linearQualityFrame,
  motionStop,
  qualityWorld,
  TEMPORAL_UPSCALER_QUALITY_SIZE,
  TEMPORAL_UPSCALER_STOP_CHECKPOINT,
  temporalUpscalerMotionStopFrames,
  temporalUpscalerSettleFrames,
} from './temporal-upscaler-quality.fixture';
import {
  classifySamplingLimitVsErroneousErasure,
  evaluateExtendedRecoveryWindow,
  evaluateVisibleRoiSensitivityGate,
  injectConstantVelocityRoiErasure,
} from './temporal-upscaler-quality-stage236.fixture';

function mustDef<T>(val: T | undefined | null): T {
  if (val === undefined || val === null) {
    throw new Error('Expected defined test value');
  }
  return val;
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}
const output = process.env.FORGEAX_TEMPORAL_UPSCALER_EVIDENCE;
const size = TEMPORAL_UPSCALER_QUALITY_SIZE,
  zoom = 8;
function preview(values: number[]) {
  const bytes = new Uint8Array(size * size * 4);
  for (let i = 0; i < values.length; i++) {
    const v = Math.round(Math.max(0, Math.min(1, values[i] ?? 0)) * 255);
    bytes.set([v, v, v, 255], i * 4);
  }
  return encodeRgbaPng(bytes, size, 2);
}
interface QualityRoute {
  name: string;
  frames: number[][];
  mean: number[];
  stopped?: number[] | undefined;
  settled?: number[] | undefined;
  curve: number[][];
  input: { width: number; height: number };
}

async function beginQualityCapture(recorder: RecorderAttachment | undefined, selected: boolean) {
  if (!recorder || !selected) return undefined;
  const pending = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  return { recorder, pending };
}
async function endQualityCapture(
  capture: Awaited<ReturnType<typeof beginQualityCapture>>,
  evidence: string | undefined,
  phase0: boolean,
) {
  if (!capture) return;
  (await capture.recorder.frameBoundary()).unwrap();
  const artifact = (await capture.pending).unwrap();
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await writeFile(
    `${evidence}/${phase0 ? 'quality-temporal-upscaler-phase0' : 'quality-temporal-upscaler'}.rhitape`,
    artifact.bytes,
  );
  await writeFile(
    `${evidence}/quality-temporal-upscaler-model.json`,
    JSON.stringify(buildFrameModel(decodeTape(artifact.bytes).unwrap()), null, 2),
  );
}

function shouldObserveQualityFrame(
  index: number,
  count: number,
  rest: number,
  settle: number,
  evidence: string | undefined,
): boolean {
  return (
    (index >= count - 16 && index < count) ||
    rest === TEMPORAL_UPSCALER_STOP_CHECKPOINT ||
    rest === settle ||
    (evidence !== undefined && rest >= 0)
  );
}

function meanQualityFrame(frames: number[][]): number[] {
  return Array.from(
    { length: size * size },
    (_, p) => frames.reduce((sum, f) => sum + (f[p] ?? 0), 0) / frames.length,
  );
}

async function qualityRoute(
  manifest: string,
  name: string,
  mode: number,
  scale: number,
  extent: number,
  count: number,
  evidence: string | undefined,
): Promise<QualityRoute> {
  const recording = name === 'temporal-upscaler' ? kernelDeviceRecorder() : undefined;
  const surface = offscreenCanvas(extent),
    world = qualityWorld(mode, scale);
  const host = value(
    await constructRuntimeRendererHost(
      surface.canvas,
      recording ? { gpuDeviceObserver: recording.observer } : {},
      {
        shaderManifestUrl: manifest,
      },
    ),
  );
  value(await host.initialization);
  const renderer = host.renderer,
    lease = value(renderer.attach(world)),
    frames: number[][] = [];
  let stopped: number[] | undefined, settled: number[] | undefined;
  const curve: number[][] = [];
  const settle = temporalUpscalerSettleFrames(scale);
  const camera = [...world.query({ with: [Camera] }).unwrap()][0]?.entity;
  if (camera === undefined) throw new Error('missing quality camera');
  try {
    const total =
      count + (name === 'temporal-upscaler' ? temporalUpscalerMotionStopFrames(scale) : 0);
    for (let i = 0; i < total; i++) {
      const stop = motionStop(i, count);
      if (i >= count) world.set(camera, Transform, { pos: [stop.x, 0, 10] }).unwrap();
      propagateTransforms(world);
      world.update(1 / 60).unwrap();
      const rest = i >= count ? stop.rest : -1;
      const observe = shouldObserveQualityFrame(i, count, rest, settle, evidence);
      const capture = await beginQualityCapture(
        recording?.recorder,
        i === count - 1 || i === count - 16,
      );
      const receipt = await drawReadyFrame(
        renderer,
        { source: lease, sampleTimeSeconds: i / 60 },
        observe ? ['linear-ldr'] : undefined,
      );
      await endQualityCapture(capture, evidence, i === count - 16);
      if (!observe) continue;
      const frame = await linearQualityFrame(renderer, receipt, extent);
      if (i < count) frames.push(frame);
      else curve[rest] = frame;
      if (rest === TEMPORAL_UPSCALER_STOP_CHECKPOINT) stopped = frame;
      if (rest === settle) settled = frame;
    }
    const internal = renderer.inspect().dynamicResolution?.extent;
    return {
      name,
      frames,
      stopped,
      settled,
      curve,
      input: {
        width: internal?.internalWidth ?? extent,
        height: internal?.internalHeight ?? extent,
      },
      mean: meanQualityFrame(frames),
    };
  } finally {
    lease.dispose();
    value(await renderer.dispose());
    surface.destroy();
    await recording?.dispose();
  }
}

// The scale-independent 8x raster integral is measured once; every scale
// still owns a fresh TemporalUpscaler history and all original temporal frames.
let qualityManifest: Promise<string> | undefined;
let rasterReference: Promise<QualityRoute> | undefined;

// The oracle is the independent 8x raster integral alone, not another temporal method: TemporalUpscaler
// follows TemporalUpscaler, whose 16-sample history trades
// steady-state noise and motion-stop convergence for faster response than TAAU's ~100-sample
// history. Each ceiling is the -faithful baseline of bb20439f38 plus 5%, so any regression
// against the reference fails; an improvement lowers the baseline. Baselines are local D3D12
// measurements. The motion stop is in place, so history survives it: stoppedMae is the
// TEMPORAL_UPSCALER_STOP_CHECKPOINT rest frame and settledMae the temporalUpscalerSettleFrames rest frame (local D3D12).
// The lower scale exercises reconstruction; native scale isolates temporal quality.
const BOUNDS = {
  0.5: { mae: 0.0365, stoppedMae: 0.0646, settledMae: 0.0454, energyError: 0.34, noise: 0.0133 },
  1: { mae: 0.0248, stoppedMae: 0.0235, settledMae: 0.0237, energyError: 0.249, noise: 0.00405 },
} as const;
it.each([
  0.5, 1,
] as const)('compares static thin lines at scale %s with an independent 8x raster integral', {
  timeout: 240_000,
}, async (scale) => {
  const evidence = output ? `${output}/scale-${scale.toFixed(3)}` : undefined;
  qualityManifest ??= buildEngineShaderTemplateManifest().then(shaderManifestUrl);
  const manifest = await qualityManifest;
  rasterReference ??= qualityRoute(
    manifest,
    'reference',
    ANTIALIAS_NONE,
    1,
    size * zoom,
    1,
    undefined,
  );
  const reference = await rasterReference;
  const results: QualityRoute[] = [reference];
  // The averaged window must hold whole jitter cycles: TemporalUpscaler rounds its sample count up to a
  // prime, so a fixed 96 frames would cut the last cycle short.
  const cycle = temporalJitterSampleCount('temporal-upscaler', scale);
  const temporalUpscaler = await qualityRoute(
    manifest,
    'temporal-upscaler',
    ANTIALIAS_TEMPORAL_UPSCALER,
    scale,
    size,
    Math.ceil(96 / cycle) * cycle,
    evidence,
  );
  results.push(temporalUpscaler);
  const mae = (frame: readonly number[]) =>
    frame.reduce((s, v, p) => s + Math.abs(v - (reference.mean[p] ?? 0)), 0) / frame.length;
  const energy = reference.mean.reduce((s, v) => s + v, 0);
  const sum = (frame: readonly number[]) => frame.reduce((s, v) => s + v, 0);
  if (!temporalUpscaler.stopped || !temporalUpscaler.settled)
    throw new Error('missing motion-stop evidence');
  const b = {
    mae: mae(temporalUpscaler.mean),
    stoppedMae: mae(temporalUpscaler.stopped),
    settledMae: mae(temporalUpscaler.settled),
    energyError: Math.abs(sum(temporalUpscaler.mean) - energy) / energy,
    noise: Math.sqrt(
      temporalUpscaler.frames.reduce(
        (s, f) => s + f.reduce((t, v, p) => t + (v - (temporalUpscaler.mean[p] ?? 0)) ** 2, 0),
        0,
      ) /
        (temporalUpscaler.frames.length * temporalUpscaler.mean.length),
    ),
  };
  if (evidence) {
    for (const result of results)
      await writeFile(`${evidence}/quality-${result.name}.png`, preview(result.mean));
    for (const result of results)
      await writeFile(
        `${evidence}/quality-${result.name}-frames.f32`,
        new Uint8Array(new Float32Array(result.frames.flat()).buffer),
      );
    await writeFile(
      `${evidence}/quality-temporal-upscaler-stopped.png`,
      preview(temporalUpscaler.stopped),
    );
    await writeFile(
      `${evidence}/quality-temporal-upscaler-settled.png`,
      preview(temporalUpscaler.settled),
    );
    await writeFile(
      `${evidence}/quality.json`,
      JSON.stringify(
        {
          configuredScale: scale,
          input: temporalUpscaler.input,
          referenceEnergy: energy,
          temporalUpscaler: b,
          stopFrames: TEMPORAL_UPSCALER_STOP_CHECKPOINT,
          settleFrames: temporalUpscalerSettleFrames(scale),
          // Rest frame r: MAE and energy ratio against the reference after r frames at rest.
          stopCurve: temporalUpscaler.curve.map((frame, rest) => ({
            rest,
            mae: mae(frame),
            energyRatio: sum(frame) / energy,
          })),
        },
        null,
        2,
      ),
    );
  }
  const bound = BOUNDS[scale];
  for (const key of ['mae', 'stoppedMae', 'settledMae', 'energyError', 'noise'] as const)
    expect(b[key], key).toBeLessThanOrEqual(bound[key] * 1.05);
});

const TRAJ_EXTENT = 64;
const TRAJ_REF_ZOOM = 4;
const TRAJ_TOTAL_FRAMES = 76;

type QualityPhase =
  | Exclude<TemporalUpscalerTrajectoryPhase, 'motion-stop' | 'camera-cut' | 'resolution-jump'>
  | 'stop'
  | 'converge';

interface TrajectoryPose {
  readonly camX: number;
  readonly occluderX: number;
  readonly phase: QualityPhase;
  readonly speedPx: number;
}

function trajectoryPoseAt(frame: number): TrajectoryPose {
  // 0..7 warmup, 8..13 accelerate, 14..21 constant-velocity, 22..29 disocclusion,
  // 30..35 decelerate, 36..43 stop, 44..51 converge
  let camX = 0;
  let prevCamX = 0;
  const integrateCamX = (f: number): number => {
    let x = 0;
    for (let k = 1; k <= f; k++) {
      let v = 0;
      if (k >= 8 && k <= 13) v = ((k - 7) / 6) * 0.05;
      else if (k >= 14 && k <= 29) v = 0.05;
      else if (k >= 30 && k <= 35) v = ((36 - k) / 6) * 0.05;
      x += v;
    }
    return x;
  };
  camX = integrateCamX(frame);
  prevCamX = frame > 0 ? integrateCamX(frame - 1) : 0;
  // Foreground occluder covers center [0..21], then sweeps rapidly out of view at frame 22..25
  const occluderX = frame < 22 ? camX : camX + (frame - 21) * 1.25;
  let phase: QualityPhase = 'converge';
  if (frame < 8) phase = 'warmup';
  else if (frame <= 13) phase = 'accelerate';
  else if (frame <= 21) phase = 'constant-velocity';
  else if (frame <= 29) phase = 'disocclusion';
  else if (frame <= 35) phase = 'decelerate';
  else if (frame <= 59) phase = 'stop';
  const speedPx = (Math.abs(camX - prevCamX) / 4) * TRAJ_EXTENT;
  return { camX, occluderX, phase, speedPx };
}

function createTrajectoryWorld(mode: number, scale: number) {
  const world = new World();
  const assets = testAssets(world);
  const cube = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
  const bgMat = assets.create(Materials.unlit([0.08, 0.09, 0.11, 1])).unwrap();
  const barMatA = assets.create(Materials.unlit([0.92, 0.86, 0.72, 1])).unwrap();
  const barMatB = assets.create(Materials.unlit([0.28, 0.76, 0.94, 1])).unwrap();
  const fgMat = assets.create(Materials.unlit([0.95, 0.18, 0.12, 1])).unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, -2], scale: [12, 12, 0.1] } },
      { component: MeshFilter, data: { assetHandle: cube } },
      { component: MeshRenderer, data: { materials: [bgMat] } },
    )
    .unwrap();

  for (let i = -14; i <= 14; i++) {
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [i * 0.24, 0, -0.4],
            scale: [0.065, 3.4, 0.08],
          },
        },
        { component: MeshFilter, data: { assetHandle: cube } },
        { component: MeshRenderer, data: { materials: [i % 2 === 0 ? barMatA : barMatB] } },
      )
      .unwrap();
  }

  const occluder = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 1.5], scale: [1.1, 1.6, 0.2] } },
      { component: MeshFilter, data: { assetHandle: cube } },
      { component: MeshRenderer, data: { materials: [fgMat] } },
    )
    .unwrap();

  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 8] } },
      {
        component: Camera,
        data: {
          projection: 1,
          left: -2,
          right: 2,
          top: 2,
          bottom: -2,
          near: 0.1,
          far: 100,
          aspect: 1,
          antialias: mode,
          tonemap: TONEMAP_NONE,
          clearColor: [0.05, 0.05, 0.06, 1],
        },
      },
    )
    .unwrap();
  if (scale !== 1) {
    world
      .addComponent(camera, {
        component: DynamicResolution,
        data: { minScale: scale, maxScale: scale, targetGpuMs: 16.67 },
      })
      .unwrap();
  }
  return { world, camera, occluder };
}

async function readDownsampledRgbFrame(
  renderer: Parameters<typeof linearQualityFrame>[0],
  receipt: Parameters<typeof linearQualityFrame>[1],
  renderExtent: number,
  targetExtent: number,
): Promise<Float32Array> {
  const obs = value(
    await renderer.observe(receipt, { include: ['linear-ldr'] }),
  ).observations?.find((o) => o.domain === 'linear-ldr');
  if (!obs || obs.domain !== 'linear-ldr') throw new Error('missing linear-ldr observation');
  const raw = new DataView(obs.bytes.buffer, obs.bytes.byteOffset, obs.bytes.byteLength);
  const factor = Math.max(1, Math.floor(renderExtent / targetExtent));
  const out = new Float32Array(targetExtent * targetExtent * 4);
  const f16 = (bits: number): number => {
    const s = (bits & 0x8000) !== 0 ? -1 : 1;
    const e = (bits >> 10) & 0x1f;
    const m = bits & 0x03ff;
    if (e === 0) return m === 0 ? 0 : s * 2 ** -14 * (m / 1024);
    if (e === 0x1f) return m === 0 ? s * Infinity : NaN;
    return s * 2 ** (e - 15) * (1 + m / 1024);
  };
  for (let y = 0; y < targetExtent; y++) {
    for (let x = 0; x < targetExtent; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < factor; dy++) {
        for (let dx = 0; dx < factor; dx++) {
          const base = (y * factor + dy) * obs.metadata.bytesPerRow + (x * factor + dx) * 8;
          r += f16(raw.getUint16(base + 0, true));
          g += f16(raw.getUint16(base + 2, true));
          b += f16(raw.getUint16(base + 4, true));
        }
      }
      const inv = 1 / (factor * factor);
      const dst = (y * targetExtent + x) * 4;
      out[dst + 0] = r * inv;
      out[dst + 1] = g * inv;
      out[dst + 2] = b * inv;
      out[dst + 3] = 1;
    }
  }
  return out;
}

it('tracks every frame across acceleration, constant velocity, disocclusion, deceleration, and stop at 50% and 100% scale with verified TemporalUpscaler mode', {
  timeout: 240_000,
}, async () => {
  qualityManifest ??= buildEngineShaderTemplateManifest().then(shaderManifestUrl);
  const manifest = await qualityManifest;

  // 1. Render spatial supersampled reference at every single trajectory frame pose.
  const refFrames: Float32Array[] = [];
  {
    const refExtent = TRAJ_EXTENT * TRAJ_REF_ZOOM;
    const surface = offscreenCanvas(refExtent);
    const { world, camera, occluder } = createTrajectoryWorld(ANTIALIAS_NONE, 1);
    const host = value(
      await constructRuntimeRendererHost(surface.canvas, {}, { shaderManifestUrl: manifest }),
    );
    value(await host.initialization);
    const renderer = host.renderer;
    const lease = value(renderer.attach(world));
    try {
      for (let f = 0; f < TRAJ_TOTAL_FRAMES; f++) {
        const pose = trajectoryPoseAt(f);
        world.set(camera, Transform, { pos: [pose.camX, 0, 8] }).unwrap();
        world
          .set(occluder, Transform, { pos: [pose.occluderX, 0, 1.5], scale: [1.1, 1.6, 0.2] })
          .unwrap();
        propagateTransforms(world);
        world.update(1 / 60).unwrap();
        const receipt = await drawReadyFrame(
          renderer,
          { source: lease, sampleTimeSeconds: f / 60 },
          ['linear-ldr'],
        );
        refFrames.push(await readDownsampledRgbFrame(renderer, receipt, refExtent, TRAJ_EXTENT));
      }
    } finally {
      lease.dispose();
      value(await renderer.dispose());
      surface.destroy();
    }
  }

  const ledger: TemporalUpscalerCiLaneRecord[] = [];
  const phaseMeansByScale = new Map<number, Record<QualityPhase, number>>();
  const samplesByScale = new Map<number, TemporalUpscalerTrajectoryFrameInput[]>();

  for (const scale of [0.5, 1.0] as const) {
    const surface = offscreenCanvas(TRAJ_EXTENT);
    const { world, camera, occluder } = createTrajectoryWorld(ANTIALIAS_TEMPORAL_UPSCALER, scale);
    const host = value(
      await constructRuntimeRendererHost(surface.canvas, {}, { shaderManifestUrl: manifest }),
    );
    value(await host.initialization);
    const renderer = host.renderer;
    const lease = value(renderer.attach(world));
    const samples: TemporalUpscalerTrajectoryFrameInput[] = [];
    const phaseErrors: Record<QualityPhase, number[]> = {
      warmup: [],
      accelerate: [],
      'constant-velocity': [],
      disocclusion: [],
      decelerate: [],
      stop: [],
      converge: [],
    };

    try {
      const expectedIn = Math.round(TRAJ_EXTENT * scale);
      for (let f = 0; f < TRAJ_TOTAL_FRAMES; f++) {
        const pose = trajectoryPoseAt(f);
        world.set(camera, Transform, { pos: [pose.camX, 0, 8] }).unwrap();
        world
          .set(occluder, Transform, { pos: [pose.occluderX, 0, 1.5], scale: [1.1, 1.6, 0.2] })
          .unwrap();
        propagateTransforms(world);
        world.update(1 / 60).unwrap();
        const receipt = await drawReadyFrame(
          renderer,
          { source: lease, sampleTimeSeconds: f / 60 },
          ['linear-ldr'],
        );
        const inspected = renderer.inspect();
        const actualMode = inspected.temporal.mode;
        expect(actualMode).toBe('temporal-upscaler');
        const internalW = inspected.dynamicResolution?.extent?.internalWidth ?? TRAJ_EXTENT;
        const internalH = inspected.dynamicResolution?.extent?.internalHeight ?? TRAJ_EXTENT;
        expect(internalW).toBe(expectedIn);
        expect(internalH).toBe(expectedIn);

        const actual = await readDownsampledRgbFrame(renderer, receipt, TRAJ_EXTENT, TRAJ_EXTENT);
        const ref = mustDef(refFrames[f]);
        let errSum = 0;
        for (let i = 0; i < TRAJ_EXTENT * TRAJ_EXTENT; i++) {
          const base = i * 4;
          errSum +=
            (Math.abs((actual[base] ?? 0) - (ref[base] ?? 0)) +
              Math.abs((actual[base + 1] ?? 0) - (ref[base + 1] ?? 0)) +
              Math.abs((actual[base + 2] ?? 0) - (ref[base + 2] ?? 0))) /
            3;
        }
        const frameMae = errSum / (TRAJ_EXTENT * TRAJ_EXTENT);
        phaseErrors[pose.phase].push(frameMae);
        const jitterNdcScratch: [number, number] = [0, 0];
        const jitterPxScratch: [number, number] = [0, 0];
        computeTemporalUpscalerJitter(
          receipt.frameId,
          internalW,
          internalH,
          scale,
          jitterNdcScratch,
          jitterPxScratch,
          true,
        );
        samples.push({
          submittedFrame: f,
          deltaSeconds: 1 / 60,
          phase: pose.phase === 'stop' || pose.phase === 'converge' ? 'motion-stop' : pose.phase,
          antialiasMode: actualMode === 'temporal-upscaler' ? 'temporal-upscaler' : 'fallback',
          renderScale: scale,
          inputWidth: internalW,
          inputHeight: internalH,
          outputWidth: TRAJ_EXTENT,
          outputHeight: TRAJ_EXTENT,
          jitterPixels: [jitterPxScratch[0], jitterPxScratch[1]],
          seed: 1,
          outputLinear: actual,
          referenceLinear: ref,
          channels: 4,
        });
      }

      const completeness = validateTemporalUpscalerTrajectoryCompleteness(
        samples,
        TRAJ_TOTAL_FRAMES,
        true,
      );
      expect(completeness.valid, JSON.stringify(completeness)).toBe(true);
      expect(completeness.failureReasons).toEqual([]);

      const meanOf = (vals: readonly number[]) =>
        vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
      const means = {
        warmup: meanOf(phaseErrors.warmup),
        accelerate: meanOf(phaseErrors.accelerate),
        'constant-velocity': meanOf(phaseErrors['constant-velocity']),
        disocclusion: meanOf(phaseErrors.disocclusion),
        decelerate: meanOf(phaseErrors.decelerate),
        stop: meanOf(phaseErrors.stop),
        converge: meanOf(phaseErrors.converge),
      };
      phaseMeansByScale.set(scale, means);
      samplesByScale.set(scale, samples);

      // Every motion & recovery phase is bounded and settled convergence improves over mid-disocclusion peak.
      const maxMotionBound = scale === 0.5 ? 0.14 : 0.105;
      const maxConvergedBound = scale === 0.5 ? 0.105 : 0.055;
      expect(means.accelerate).toBeLessThan(maxMotionBound);
      expect(means['constant-velocity']).toBeLessThan(maxMotionBound);
      expect(means.disocclusion).toBeLessThan(maxMotionBound);
      expect(means.decelerate).toBeLessThan(maxMotionBound);
      expect(means.converge).toBeLessThan(maxConvergedBound);
      expect(means.converge).toBeLessThan(means.disocclusion);

      ledger.push({
        id: `temporal-upscaler-quality-full-trajectory-scale-${scale}`,
        execution: 'compute',
        required: true,
        status: 'executed',
        antialiasMode: 'temporal-upscaler',
        expectedFrames: TRAJ_TOTAL_FRAMES,
        completedFrames: samples.length,
        reason: `Observed all ${TRAJ_TOTAL_FRAMES} frames across warmup/accelerate/constant/disocclusion/decelerate/stop/converge`,
      });
    } finally {
      lease.dispose();
      value(await renderer.dispose());
      surface.destroy();
    }
  }

  const ledgerValidation = evaluateTemporalUpscalerCiExecutionLedger(ledger);
  expect(ledgerValidation.passed, JSON.stringify(ledgerValidation)).toBe(true);
  // 100% native TemporalUpscaler control stays at or below 50% upscaling error in steady convergence.
  expect(mustDef(phaseMeansByScale.get(1.0)).converge).toBeLessThanOrEqual(
    mustDef(phaseMeansByScale.get(0.5)).converge,
  );

  // Stage 23.6 Block A.1: 100%-input frames 14..21 x=1..20, y=8..55 linear (0.08, 0.09, 0.11) erasure sensitivity counterexample
  const samples50 = mustDef(samplesByScale.get(0.5));
  const samples100 = mustDef(samplesByScale.get(1.0));
  const realRoiGate = evaluateVisibleRoiSensitivityGate(samples100);
  const erased100 = injectConstantVelocityRoiErasure(samples100);
  const erasedRoiGate = evaluateVisibleRoiSensitivityGate(erased100);

  // Legacy 0.105 full-frame constant-velocity MAE fails to catch the 20x48 regional wipeout (~0.095 < 0.105),
  // whereas visible-ROI local error + edge contrast + thin-line break rate + consecutive exceedance frames catch it deterministically:
  expect(realRoiGate.legacyFullFramePassed).toBe(true);
  expect(erasedRoiGate.legacyFullFramePassed).toBe(true);
  expect(erasedRoiGate.legacyFullFrameConstantVelocityMae).toBeGreaterThan(
    realRoiGate.legacyFullFrameConstantVelocityMae + 0.012,
  );
  expect(erasedRoiGate.legacyFullFrameConstantVelocityMae).toBeLessThan(0.105);
  expect(realRoiGate.passed, JSON.stringify(realRoiGate)).toBe(true);
  expect(erasedRoiGate.passed).toBe(false);
  expect(erasedRoiGate.maxConsecutiveExceedanceFrames).toBe(8);
  expect(erasedRoiGate.minRoiEdgeContrastRatio).toBeLessThan(0.15);
  expect(erasedRoiGate.maxRoiThinLineBreakRate).toBeGreaterThan(0.85);

  // Project the known scene at the submitted jitter phase. This predicts ray
  // coverage, but cannot identify a GPU rejection decision by itself.
  const row32Roi = { minX: 2, maxX: 19, minY: 32, maxY: 32 };
  const visibleStripeRoi = { minX: 2, maxX: 17, minY: 8, maxY: 55 };
  const bucket50FirstFrame = classifySamplingLimitVsErroneousErasure(
    samples50,
    trajectoryPoseAt,
    0,
    row32Roi,
  );
  const bucket50Row = classifySamplingLimitVsErroneousErasure(
    samples50,
    trajectoryPoseAt,
    21,
    row32Roi,
  );
  const bucket100Row = classifySamplingLimitVsErroneousErasure(
    samples100,
    trajectoryPoseAt,
    21,
    row32Roi,
  );
  const bucket100Full = classifySamplingLimitVsErroneousErasure(
    samples100,
    trajectoryPoseAt,
    21,
    visibleStripeRoi,
  );
  const bucketErasedFull = classifySamplingLimitVsErroneousErasure(
    erased100,
    trajectoryPoseAt,
    21,
    visibleStripeRoi,
  );
  const missingJitterErased = erased100.map((s) =>
    s.submittedFrame === 21
      ? { ...s, jitterPixels: [Number.NaN, Number.NaN] as readonly [number, number] }
      : s,
  );
  const bucketMissingEvidence = classifySamplingLimitVsErroneousErasure(
    missingJitterErased,
    trajectoryPoseAt,
    21,
    row32Roi,
  );

  // Positive sampling-limit control (non-empty): on F0 at 50% scale, no prior history exists and unhit stripes fall strictly in samplingLimitBucket.
  expect(bucket50FirstFrame.samplingLimitBucket.length).toBeGreaterThan(0);
  expect(
    bucket50FirstFrame.samplingLimitBucket.every(
      (b) => !b.currentInputSampled && !b.priorHistorySampled && !b.previouslyVisibleInOutput,
    ),
  ).toBe(true);

  // F19 supplies real half-resolution evidence. Losing these visible stripes
  // must fail even if the full-resolution control is healthy.
  const supported = classifySamplingLimitVsErroneousErasure(
    samples50,
    trajectoryPoseAt,
    19,
    row32Roi,
  );
  expect(supported.currentInputStripeSampleCount).toBeGreaterThan(0);
  expect(supported.preservedCount).toBeGreaterThan(0);
  expect(supported.gatePassed, JSON.stringify(supported)).toBe(true);
  const erasedHalf = classifySamplingLimitVsErroneousErasure(
    injectConstantVelocityRoiErasure(samples50, row32Roi, 19, 19),
    trajectoryPoseAt,
    19,
    row32Roi,
  );
  expect(erasedHalf.gatePassed).toBe(false);
  expect(erasedHalf.erroneousErasureBucket.length).toBeGreaterThan(0);

  // F21 has no current input hits. Accept any recovered detail. Check the
  // classification and jittered addresses on a separate known-missing control.
  expect(bucket50Row.evaluatedVisibleStripePixels).toBe(7);
  expect(bucket50Row.currentInputStripeSampleCount).toBe(0);
  expect(bucket50Row.gatePassed, JSON.stringify(bucket50Row)).toBe(true);
  expect(bucket50Row.samplingLimitBucket.length).toBe(0);
  expect(bucket50Row.preservedCount + bucket50Row.previouslySampledBucket.length).toBe(7);
  const missed = classifySamplingLimitVsErroneousErasure(
    injectConstantVelocityRoiErasure(samples50, row32Roi, 20, 21),
    trajectoryPoseAt,
    21,
    row32Roi,
  );
  expect(missed.previouslySampledBucket.map((b) => [b.x, b.inputX, b.inputY])).toEqual([
    [3, 2, 16],
    [7, 4, 16],
    [11, 6, 16],
    [14, 7, 16],
    [15, 8, 16],
    [18, 9, 16],
    [19, 10, 16],
  ]);
  expect(
    missed.previouslySampledBucket.every(
      (b) => !b.currentInputSampled && b.priorHistorySampled && !b.immediateHistoryVisible,
    ),
  ).toBe(true);

  // F21 100% row y=32, x=2..19: 5 input stripe samples, all 7 reference-visible pixels preserved (0 erased, 0 sampling-limit).
  expect(bucket100Row.evaluatedVisibleStripePixels).toBe(7);
  expect(bucket100Row.currentInputStripeSampleCount).toBe(5);
  expect(bucket100Row.preservedCount).toBe(7);
  expect(bucket100Row.erroneousErasureBucket.length).toBe(0);
  expect(bucket100Row.samplingLimitBucket.length).toBe(0);
  expect(bucket100Row.previouslySampledBucket.length).toBe(0);

  // Full visible ROI positive & negative controls:
  expect(bucket100Full.gatePassed, JSON.stringify(bucket100Full)).toBe(true);
  expect(bucket100Full.erroneousErasureBucket.length).toBe(0);
  expect(bucketErasedFull.gatePassed).toBe(false);
  expect(bucketErasedFull.erroneousErasureBucket.length).toBeGreaterThan(20);
  expect(
    bucketErasedFull.erroneousErasureBucket.every(
      (b) => b.currentInputSampled || (b.immediateHistoryVisible && b.currentNeighborhoodSampled),
    ),
  ).toBe(true);

  // Insufficient-evidence negative control (non-empty): missing jitter phase fails gate without claiming samplingLimit or erroneousErasure.
  expect(bucketMissingEvidence.gatePassed).toBe(false);
  expect(bucketMissingEvidence.insufficientEvidenceBucket.length).toBeGreaterThan(0);
  expect(bucketMissingEvidence.insufficientEvidenceBucket[0]?.inputX).toBeNull();
  expect(bucketMissingEvidence.insufficientEvidenceBucket[0]?.inputY).toBeNull();
  expect(bucketMissingEvidence.samplingLimitBucket.length).toBe(0);
  expect(bucketMissingEvidence.erroneousErasureBucket.length).toBe(0);

  // Stage 23.6 Block A.3: Extended post-stop observation window (frames 36..75 vs short 16-frame window 36..51)
  const realStopExt = evaluateExtendedRecoveryWindow(
    'motion-stop',
    samples100,
    [36, TRAJ_TOTAL_FRAMES - 1],
    16,
    0.055,
    0.35,
  );
  expect(realStopExt.extendedWindowPassed, JSON.stringify(realStopExt)).toBe(true);
  expect(realStopExt.firstRecoveredFrame).not.toBeNull();
  expect(realStopExt.relapsedAfterShortWindow).toBe(false);

  // Inject post-short-window relapse on frames 56..63 (after short window end frame 51 already converged below 0.055):
  const relapsed100 = injectConstantVelocityRoiErasure(
    samples100,
    { minX: 4, maxX: 44, minY: 8, maxY: 55 },
    56,
    63,
  );
  const relapsedStopExt = evaluateExtendedRecoveryWindow(
    'motion-stop',
    relapsed100,
    [36, TRAJ_TOTAL_FRAMES - 1],
    16,
    0.055,
    0.35,
  );
  expect(relapsedStopExt.shortWindowPassed).toBe(true);
  expect(relapsedStopExt.relapsedAfterShortWindow).toBe(true);
  expect(relapsedStopExt.extendedWindowPassed).toBe(false);
});

interface PerturbationFrameInspection {
  readonly frame: number;
  readonly status: string;
  readonly resetReason: string | undefined;
  readonly historyAttempt: string;
  readonly frameIndex: number;
  readonly inputWidth: number;
}

interface PerturbationCollection {
  readonly samples: readonly TemporalUpscalerTrajectoryFrameInput[];
  readonly inspections: readonly PerturbationFrameInspection[];
}

async function collectPerturbationRecoverySamples(
  manifest: string,
  trigger: 'camera-cut' | 'camera-cut-non-cut-control' | 'resolution-jump' | 'drs-round-trip',
): Promise<PerturbationCollection> {
  const totalFrames = 36;
  const triggerFrame = 10;
  const refExtent = TRAJ_EXTENT * TRAJ_REF_ZOOM;
  const poseForFrame = (f: number) => {
    if (trigger === 'camera-cut' || trigger === 'camera-cut-non-cut-control') {
      return {
        camX: f < triggerFrame ? f * 0.04 : 1.72,
        occluderX: f < triggerFrame ? f * 0.04 : 6.0,
        scale: 1.0,
        historyVersion: trigger === 'camera-cut' && f >= triggerFrame ? 1 : 0,
      };
    }
    if (trigger === 'drs-round-trip') {
      const scale = f < 8 ? 0.5 : f < 16 ? 1.0 : f < 24 ? 0.5 : 1.0;
      return { camX: 0.28, occluderX: 6.0, scale, historyVersion: 0 };
    }
    return {
      camX: 0.28,
      occluderX: 6.0,
      scale: f < triggerFrame ? 0.5 : 1.0,
      historyVersion: 0,
    };
  };

  const refFrames: Float32Array[] = [];
  {
    const surface = offscreenCanvas(refExtent);
    const { world, camera, occluder } = createTrajectoryWorld(ANTIALIAS_NONE, 1);
    const host = value(
      await constructRuntimeRendererHost(surface.canvas, {}, { shaderManifestUrl: manifest }),
    );
    value(await host.initialization);
    const renderer = host.renderer;
    const lease = value(renderer.attach(world));
    try {
      for (let f = 0; f < totalFrames; f++) {
        const p = poseForFrame(f);
        world.set(camera, Transform, { pos: [p.camX, 0, 8] }).unwrap();
        world
          .set(occluder, Transform, { pos: [p.occluderX, 0, 1.5], scale: [1.1, 1.6, 0.2] })
          .unwrap();
        propagateTransforms(world);
        world.update(1 / 60).unwrap();
        const receipt = await drawReadyFrame(
          renderer,
          { source: lease, sampleTimeSeconds: f / 60 },
          ['linear-ldr'],
        );
        refFrames.push(await readDownsampledRgbFrame(renderer, receipt, refExtent, TRAJ_EXTENT));
      }
    } finally {
      lease.dispose();
      value(await renderer.dispose());
      surface.destroy();
    }
  }

  const surface = offscreenCanvas(TRAJ_EXTENT);
  const usesDrs = trigger === 'resolution-jump' || trigger === 'drs-round-trip';
  const { world, camera, occluder } = createTrajectoryWorld(
    ANTIALIAS_TEMPORAL_UPSCALER,
    usesDrs ? 0.5 : 1.0,
  );
  const host = value(
    await constructRuntimeRendererHost(surface.canvas, {}, { shaderManifestUrl: manifest }),
  );
  value(await host.initialization);
  const renderer = host.renderer;
  const lease = value(renderer.attach(world));
  const out: TemporalUpscalerTrajectoryFrameInput[] = [];
  const inspections: PerturbationFrameInspection[] = [];
  const phase: TemporalUpscalerTrajectoryPhase =
    trigger === 'camera-cut' || trigger === 'camera-cut-non-cut-control'
      ? 'camera-cut'
      : 'resolution-jump';
  try {
    for (let f = 0; f < totalFrames; f++) {
      const p = poseForFrame(f);
      world.set(camera, Transform, { pos: [p.camX, 0, 8] }).unwrap();
      world
        .set(occluder, Transform, { pos: [p.occluderX, 0, 1.5], scale: [1.1, 1.6, 0.2] })
        .unwrap();
      if (trigger === 'camera-cut' && f === triggerFrame) {
        world.set(camera, Camera, { historyVersion: p.historyVersion }).unwrap();
      }
      if (usesDrs) {
        world
          .set(camera, DynamicResolution, {
            minScale: p.scale,
            maxScale: p.scale,
            targetGpuMs: 16.67,
          })
          .unwrap();
      }
      propagateTransforms(world);
      world.update(1 / 60).unwrap();
      const receipt = await drawReadyFrame(renderer, { source: lease, sampleTimeSeconds: f / 60 }, [
        'linear-ldr',
      ]);
      const inspected = renderer.inspect();
      expect(inspected.temporal.mode).toBe('temporal-upscaler');
      const inW = inspected.dynamicResolution?.extent?.internalWidth ?? TRAJ_EXTENT;
      const inH = inspected.dynamicResolution?.extent?.internalHeight ?? TRAJ_EXTENT;
      inspections.push({
        frame: f,
        status: inspected.temporal.status,
        resetReason: inspected.temporal.resetReason,
        historyAttempt: inspected.temporal.historyAttempt,
        frameIndex: inspected.temporal.frameIndex,
        inputWidth: inW,
      });
      const jitterNdcScratch: [number, number] = [0, 0];
      const jitterPxScratch: [number, number] = [0, 0];
      computeTemporalUpscalerJitter(
        receipt.frameId,
        inW,
        inH,
        p.scale,
        jitterNdcScratch,
        jitterPxScratch,
        true,
      );
      out.push({
        submittedFrame: f,
        deltaSeconds: 1 / 60,
        phase,
        antialiasMode:
          inspected.temporal.mode === 'temporal-upscaler' ? 'temporal-upscaler' : 'fallback',
        renderScale: p.scale,
        inputWidth: inW,
        inputHeight: inH,
        outputWidth: TRAJ_EXTENT,
        outputHeight: TRAJ_EXTENT,
        jitterPixels: [jitterPxScratch[0], jitterPxScratch[1]],
        seed: 1,
        outputLinear: await readDownsampledRgbFrame(renderer, receipt, TRAJ_EXTENT, TRAJ_EXTENT),
        referenceLinear: mustDef(refFrames[f]),
        channels: 4,
      });
    }
    return { samples: out, inspections };
  } finally {
    lease.dispose();
    value(await renderer.dispose());
    surface.destroy();
  }
}

it('measures real camera-cut vs non-cut control, non-cut DRS round-trip, resolution-jump recovery, and extended-window negative controls', {
  timeout: 240_000,
}, async () => {
  qualityManifest ??= buildEngineShaderTemplateManifest().then(shaderManifestUrl);
  const manifest = await qualityManifest;

  const cut = await collectPerturbationRecoverySamples(manifest, 'camera-cut');
  const nonCutControl = await collectPerturbationRecoverySamples(
    manifest,
    'camera-cut-non-cut-control',
  );
  const jump = await collectPerturbationRecoverySamples(manifest, 'resolution-jump');
  const drsRoundTrip = await collectPerturbationRecoverySamples(manifest, 'drs-round-trip');

  // 1. Real camera cut via public Camera.historyVersion bump at F10 resets history; same-displacement non-cut control does NOT.
  expect(cut.inspections[9]?.status).toBe('stable');
  expect(cut.inspections[9]?.resetReason).toBeUndefined();
  expect(cut.inspections[10]?.status).toBe('reset');
  expect(cut.inspections[10]?.resetReason).toBe('history-version');
  expect(cut.inspections[10]?.historyAttempt).toBe('priming');
  expect(cut.inspections[10]?.frameIndex).toBe(0);
  expect(cut.inspections[11]?.status).toBe('stable');
  expect(cut.inspections[11]?.resetReason).toBeUndefined();
  expect(cut.inspections[11]?.frameIndex).toBe(1);

  expect(nonCutControl.inspections[10]?.status).toBe('stable');
  expect(nonCutControl.inspections[10]?.resetReason).toBeUndefined();
  expect(nonCutControl.inspections[10]?.historyAttempt).toBe('accepted');
  expect(nonCutControl.inspections[10]?.frameIndex).toBe(10);

  // 2. Resolution jump (50% -> 100%) and DRS round-trip (50% -> 100% -> 50% -> 100%) are non-cut transitions.
  expect(jump.samples[9]?.inputWidth).toBe(32);
  expect(jump.samples[10]?.inputWidth).toBe(64);
  expect(jump.inspections[10]?.status).toBe('stable');
  expect(jump.inspections[10]?.resetReason).toBeUndefined();

  expect(drsRoundTrip.samples[7]?.inputWidth).toBe(32);
  expect(drsRoundTrip.samples[8]?.inputWidth).toBe(64);
  expect(drsRoundTrip.samples[16]?.inputWidth).toBe(32);
  expect(drsRoundTrip.samples[24]?.inputWidth).toBe(64);
  for (const stepFrame of [8, 16, 24] as const) {
    expect(drsRoundTrip.inspections[stepFrame]?.status).toBe('stable');
    expect(drsRoundTrip.inspections[stepFrame]?.resetReason).toBeUndefined();
  }

  // 3. Complete predefined extended recovery window evaluation for real camera-cut and resolution-jump (no reverse bad-pixel assertions).
  const cutReport = evaluateExtendedRecoveryWindow(
    'camera-cut',
    cut.samples,
    [10, 35],
    6,
    0.065,
    0.35,
  );
  const preJumpMae = evaluateExtendedRecoveryWindow(
    'resolution-jump',
    jump.samples,
    [0, 9],
    5,
    0.15,
    0.35,
  ).finalFrameMae;
  const jumpReport = evaluateExtendedRecoveryWindow(
    'resolution-jump',
    jump.samples,
    [10, 35],
    8,
    0.065,
    0.35,
  );

  expect(cutReport.extendedWindowPassed, JSON.stringify(cutReport)).toBe(true);
  expect(cutReport.status).toBe('sustained-recovered');
  expect(cutReport.firstRecoveredFrame).not.toBeNull();
  expect(cutReport.sustainedRecoveredFrame).not.toBeNull();
  expect(cutReport.trailingPassingFrames).toBeGreaterThanOrEqual(
    cutReport.requiredSustainedWindowFrames,
  );
  expect(cutReport.relapsedAfterShortWindow).toBe(false);
  expect(cutReport.relapsedAfterRecovery).toBe(false);
  expect(cutReport.unrecoveredSamples.length).toBe(0);

  expect(jumpReport.extendedWindowPassed, JSON.stringify(jumpReport)).toBe(true);
  expect(jumpReport.status).toBe('sustained-recovered');
  // An improvement before the jump must not turn a good post-jump result into a failure.
  expect(preJumpMae).toBeLessThan(0.15);
  expect(jumpReport.finalFrameMae).toBeLessThanOrEqual(0.065);
  expect(jumpReport.trailingPassingFrames).toBeGreaterThanOrEqual(
    jumpReport.requiredSustainedWindowFrames,
  );
  expect(jumpReport.relapsedAfterShortWindow).toBe(false);
  expect(jumpReport.relapsedAfterRecovery).toBe(false);

  // 4. Independent fault detection & negative window controls:
  // (a) Persistent unrecovered patch on frames 34..35 -> unrecoveredSamples non-empty & extendedWindowPassed=false
  const unrecoveredCut = injectConstantVelocityRoiErasure(
    cut.samples,
    { minX: 4, maxX: 44, minY: 8, maxY: 55 },
    34,
    35,
  );
  const unrecoveredReport = evaluateExtendedRecoveryWindow(
    'camera-cut',
    unrecoveredCut,
    [10, 35],
    4,
    0.065,
    0.22,
  );
  expect(unrecoveredReport.unrecoveredSamples.length).toBeGreaterThan(0);
  expect(unrecoveredReport.extendedWindowPassed).toBe(false);
  expect(unrecoveredReport.status).toBe('relapsed');

  // (b) Late accidental recovery only on final frame F35 (F10..F34 all high error, F35 zero error) -> MUST fail as unverified-insufficient-window!
  const lateOnlySynthetic: TemporalUpscalerTrajectoryFrameInput[] = Array.from(
    { length: 36 },
    (_, f) => ({
      submittedFrame: f,
      deltaSeconds: 1 / 60,
      phase: 'camera-cut',
      antialiasMode: 'temporal-upscaler',
      renderScale: 1,
      inputWidth: 1,
      inputHeight: 1,
      outputWidth: 1,
      outputHeight: 1,
      jitterPixels: [0, 0],
      seed: 1,
      referenceLinear: new Float32Array([0, 0, 0, 1]),
      outputLinear:
        f === 35 ? new Float32Array([0, 0, 0, 1]) : new Float32Array([0.25, 0.25, 0.25, 1]),
      channels: 4,
    }),
  );
  const lateOnlyReport = evaluateExtendedRecoveryWindow(
    'camera-cut',
    lateOnlySynthetic,
    [10, 35],
    6,
    0.065,
    0.35,
  );
  expect(lateOnlyReport.firstRecoveredFrame).toBe(35);
  expect(lateOnlyReport.sustainedRecoveredFrame).toBeNull();
  expect(lateOnlyReport.extendedWindowPassed).toBe(false);
  expect(lateOnlyReport.status).toBe('unverified-insufficient-window');

  // (c) Mid-window relapse where short-window last frame fails (F15=0, F16..F34=0.9, F35=0 with shortWindow=16) -> MUST NOT bypass relapse!
  const midRelapseSynthetic: TemporalUpscalerTrajectoryFrameInput[] = Array.from(
    { length: 36 },
    (_, f) => ({
      submittedFrame: f,
      deltaSeconds: 1 / 60,
      phase: 'resolution-jump',
      antialiasMode: 'temporal-upscaler',
      renderScale: 1,
      inputWidth: 1,
      inputHeight: 1,
      outputWidth: 1,
      outputHeight: 1,
      jitterPixels: [0, 0],
      seed: 1,
      referenceLinear: new Float32Array([0, 0, 0, 1]),
      outputLinear:
        f === 15 || f === 35
          ? new Float32Array([0, 0, 0, 1])
          : new Float32Array([0.9, 0.9, 0.9, 1]),
      channels: 4,
    }),
  );
  const midRelapseReport = evaluateExtendedRecoveryWindow(
    'resolution-jump',
    midRelapseSynthetic,
    [10, 35],
    16,
    0.108,
    0.35,
  );
  expect(midRelapseReport.shortWindowPassed).toBe(false);
  expect(midRelapseReport.relapsedAfterShortWindow).toBe(true);
  expect(midRelapseReport.relapsedAfterRecovery).toBe(true);
  expect(midRelapseReport.sustainedRecoveredFrame).toBeNull();
  expect(midRelapseReport.extendedWindowPassed).toBe(false);
  expect(midRelapseReport.status).toBe('relapsed');
});

import { mkdir, writeFile } from 'node:fs/promises';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TSR,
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
  evaluateTsrCiExecutionLedger,
  type TsrCiLaneRecord,
  type TsrTrajectoryFrameInput,
  type TsrTrajectoryPhase,
  validateTsrTrajectoryCompleteness,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { encodeRgbaPng, offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import {
  linearQualityFrame,
  motionStop,
  qualityWorld,
  TSR_QUALITY_SIZE,
  TSR_STOP_CHECKPOINT,
  tsrMotionStopFrames,
  tsrSettleFrames,
} from './tsr-quality.fixture';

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
const output = process.env.FORGEAX_TSR_EVIDENCE;
const size = TSR_QUALITY_SIZE,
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
    `${evidence}/${phase0 ? 'quality-tsr-phase0' : 'quality-tsr'}.rhitape`,
    artifact.bytes,
  );
  await writeFile(
    `${evidence}/quality-tsr-model.json`,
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
    rest === TSR_STOP_CHECKPOINT ||
    rest === settle ||
    (evidence !== undefined && rest >= 0)
  );
}

function qualityHostOptions(recorder: RecorderAttachment | undefined) {
  return recorder
    ? {
        rhi: recorder.backend.rhi,
        rhiInstrumentation: {
          resolveSurfaceDevice: (
            device: Parameters<typeof recorder.backend.unwrapDeviceForSurface>[0],
          ) => ok(recorder.backend.unwrapDeviceForSurface(device).unwrap()),
        },
      }
    : {};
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
  const recorder = name === 'tsr' ? attachRecorder(webgpu).unwrap() : undefined;
  const surface = offscreenCanvas(extent),
    world = qualityWorld(mode, scale);
  const host = value(
    await constructRuntimeRendererHost(surface.canvas, qualityHostOptions(recorder), {
      shaderManifestUrl: manifest,
    }),
  );
  value(await host.initialization);
  const renderer = host.renderer,
    lease = value(renderer.attach(world)),
    frames: number[][] = [];
  let stopped: number[] | undefined, settled: number[] | undefined;
  const curve: number[][] = [];
  const settle = tsrSettleFrames(scale);
  const camera = [...world.query({ with: [Camera] }).unwrap()][0]?.entity;
  if (camera === undefined) throw new Error('missing quality camera');
  try {
    const total = count + (name === 'tsr' ? tsrMotionStopFrames(scale) : 0);
    for (let i = 0; i < total; i++) {
      const stop = motionStop(i, count);
      if (i >= count) world.set(camera, Transform, { pos: [stop.x, 0, 10] }).unwrap();
      propagateTransforms(world);
      world.update(1 / 60).unwrap();
      const rest = i >= count ? stop.rest : -1;
      const observe = shouldObserveQualityFrame(i, count, rest, settle, evidence);
      const capture = await beginQualityCapture(recorder, i === count - 1 || i === count - 16);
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
      if (rest === TSR_STOP_CHECKPOINT) stopped = frame;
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
    if (recorder) (await recorder.dispose()).unwrap();
  }
}

// The scale-independent 8x raster integral is measured once; every scale
// still owns a fresh TSR history and all original temporal frames.
let qualityManifest: Promise<string> | undefined;
let rasterReference: Promise<QualityRoute> | undefined;

// The oracle is the independent 8x raster integral alone, not another temporal method: TSR
// follows UE 5.8.1 TSR, whose 16-sample history (TemporalSuperResolution.cpp:45) trades
// steady-state noise and motion-stop convergence for faster response than TAAU's ~100-sample
// history. Each ceiling is the UE-faithful baseline of bb20439f38 plus 5%, so any regression
// against the reference fails; an improvement lowers the baseline. Baselines are local D3D12
// measurements. The motion stop is in place, so history survives it: stoppedMae is the
// TSR_STOP_CHECKPOINT rest frame and settledMae the tsrSettleFrames rest frame (local D3D12).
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
  // The averaged window must hold whole jitter cycles: TSR rounds its sample count up to a
  // prime, so a fixed 96 frames would cut the last cycle short.
  const cycle = temporalJitterSampleCount('tsr', scale);
  const tsr = await qualityRoute(
    manifest,
    'tsr',
    ANTIALIAS_TSR,
    scale,
    size,
    Math.ceil(96 / cycle) * cycle,
    evidence,
  );
  results.push(tsr);
  const mae = (frame: readonly number[]) =>
    frame.reduce((s, v, p) => s + Math.abs(v - (reference.mean[p] ?? 0)), 0) / frame.length;
  const energy = reference.mean.reduce((s, v) => s + v, 0);
  const sum = (frame: readonly number[]) => frame.reduce((s, v) => s + v, 0);
  if (!tsr.stopped || !tsr.settled) throw new Error('missing motion-stop evidence');
  const b = {
    mae: mae(tsr.mean),
    stoppedMae: mae(tsr.stopped),
    settledMae: mae(tsr.settled),
    energyError: Math.abs(sum(tsr.mean) - energy) / energy,
    noise: Math.sqrt(
      tsr.frames.reduce(
        (s, f) => s + f.reduce((t, v, p) => t + (v - (tsr.mean[p] ?? 0)) ** 2, 0),
        0,
      ) /
        (tsr.frames.length * tsr.mean.length),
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
    await writeFile(`${evidence}/quality-tsr-stopped.png`, preview(tsr.stopped));
    await writeFile(`${evidence}/quality-tsr-settled.png`, preview(tsr.settled));
    await writeFile(
      `${evidence}/quality.json`,
      JSON.stringify(
        {
          configuredScale: scale,
          input: tsr.input,
          referenceEnergy: energy,
          tsr: b,
          stopFrames: TSR_STOP_CHECKPOINT,
          settleFrames: tsrSettleFrames(scale),
          // Rest frame r: MAE and energy ratio against the reference after r frames at rest.
          stopCurve: tsr.curve.map((frame, rest) => ({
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

interface TrajectoryPose {
  readonly camX: number;
  readonly occluderX: number;
  readonly phase: TsrTrajectoryPhase;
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
  let phase: TsrTrajectoryPhase = 'converge';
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

it('tracks every frame across acceleration, constant velocity, disocclusion, deceleration, and stop at 50% and 100% scale with verified TSR mode', {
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

  const ledger: TsrCiLaneRecord[] = [];
  const phaseMeansByScale = new Map<number, Record<TsrTrajectoryPhase, number>>();

  for (const scale of [0.5, 1.0] as const) {
    const surface = offscreenCanvas(TRAJ_EXTENT);
    const { world, camera, occluder } = createTrajectoryWorld(ANTIALIAS_TSR, scale);
    const host = value(
      await constructRuntimeRendererHost(surface.canvas, {}, { shaderManifestUrl: manifest }),
    );
    value(await host.initialization);
    const renderer = host.renderer;
    const lease = value(renderer.attach(world));
    const samples: TsrTrajectoryFrameInput[] = [];
    const phaseErrors: Record<TsrTrajectoryPhase, number[]> = {
      warmup: [],
      accelerate: [],
      'constant-velocity': [],
      disocclusion: [],
      decelerate: [],
      stop: [],
      converge: [],
      'camera-cut': [],
      'resolution-jump': [],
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
        expect(actualMode).toBe('tsr');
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
        samples.push({
          submittedFrame: f,
          deltaSeconds: 1 / 60,
          phase: pose.phase,
          antialiasMode: actualMode === 'tsr' ? 'tsr' : 'fallback',
          renderScale: scale,
          inputWidth: internalW,
          inputHeight: internalH,
          outputWidth: TRAJ_EXTENT,
          outputHeight: TRAJ_EXTENT,
          jitterPixels: [0, 0],
          seed: 1,
          outputLinear: actual,
          referenceLinear: ref,
          channels: 4,
        });
      }

      const completeness = validateTsrTrajectoryCompleteness(samples, TRAJ_TOTAL_FRAMES, true);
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
        'camera-cut': 0,
        'resolution-jump': 0,
      };
      phaseMeansByScale.set(scale, means);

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
        id: `tsr-quality-full-trajectory-scale-${scale}`,
        execution: 'compute',
        required: true,
        status: 'executed',
        antialiasMode: 'tsr',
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

  const ledgerValidation = evaluateTsrCiExecutionLedger(ledger);
  expect(ledgerValidation.passed, JSON.stringify(ledgerValidation)).toBe(true);
  // 100% native TSR control stays at or below 50% upscaling error in steady convergence.
  expect(phaseMeansByScale.get(1.0)?.converge).toBeLessThanOrEqual(
    phaseMeansByScale.get(0.5)?.converge,
  );
});

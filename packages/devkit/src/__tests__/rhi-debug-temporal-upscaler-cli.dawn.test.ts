import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  orthographic,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import {
  type TemporalUpscalerKernelFeatureHandle,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  encodeTape,
  type RecorderAttachment,
  serializeTemporalUpscalerRunManifest,
  TEMPORAL_UPSCALER_DIAGNOSTIC_LAYERS,
  type TemporalUpscalerCapturedFrameEntry,
  type TemporalUpscalerMeasuredBlendPixel,
  type TemporalUpscalerPixelTraceOutput,
  type TemporalUpscalerRunBundle,
  type TemporalUpscalerRunSummaryOutput,
  type TemporalUpscalerTrajectoryPhase,
  tapeDigest,
} from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { ensureReady } from '../../../render-wasm/src/index';
import { decodeTemporalUpscalerDiagnosticAtlas } from '../../../shader/src/feature-temporal-upscaler';
import { computeTemporalUpscalerJitter } from '../../../shader/src/kernel-frame';
import { runCliTemporalUpscalerCommand } from '../rhi-debug/temporal-upscaler-cli';
import { runUnifiedCli } from '../unified-cli';

function mustDef<T>(val: T | undefined | null): T {
  if (val === undefined || val === null) {
    throw new Error('Expected defined test value');
  }
  return val;
}

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const OUT_SIZE = 32;
const IN_SIZE = 16;
const REF_ZOOM = 4;
const HALF_EXTENT = 2.0;

function decodeRgba16ToDownsampledF32(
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
          r += halfFloat.f16ToF32(view.getUint16(off, true));
          g += halfFloat.f16ToF32(view.getUint16(off + 2, true));
          b += halfFloat.f16ToF32(view.getUint16(off + 4, true));
        }
      }
      const inv = 1 / (fx * fy);
      const dst = (y * dstW + x) * 4;
      out[dst] = r * inv;
      out[dst + 1] = g * inv;
      out[dst + 2] = b * inv;
      out[dst + 3] = 1;
    }
  }
  return out;
}

function buildCliScene(world: World, assets: AssetRegistry) {
  const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const bg: [number, number, number] = [0.06, 0.08, 0.14];
  const fg: [number, number, number] = [0.94, 0.18, 0.12];
  world
    .spawn(
      {
        component: Transform,
        data: { pos: new Float32Array([0, 0, -2]), scale: new Float32Array([20, 20, 0.2]) },
      },
      { component: MeshFilter, data: { assetHandle: box } },
      {
        component: MeshRenderer,
        data: { materials: [assets.create(Materials.unlit([...bg, 1])).unwrap()] },
      },
    )
    .unwrap();
  for (let i = -6; i <= 8; i++) {
    const bright = i % 2 === 0 ? [0.92, 0.94, 0.98, 1] : [0.22, 0.56, 0.88, 1];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([i * 0.22, 0.85, -0.4]),
            scale: new Float32Array([0.07, 1.4, 0.08]),
          },
        },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets.create(Materials.unlit(bright as [number, number, number, number])).unwrap(),
            ],
          },
        },
      )
      .unwrap();
  }
  const occluder = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([-0.1, -0.8, 1.2]),
          scale: new Float32Array([1.3, 1.2, 0.15]),
        },
      },
      { component: MeshFilter, data: { assetHandle: box } },
      {
        component: MeshRenderer,
        data: { materials: [assets.create(Materials.unlit([...fg, 1])).unwrap()] },
      },
    )
    .unwrap();
  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([0, 0, 6]),
          quat: quat.fromLookAt(quat.create(), [0, 0, 6], [0, 0, 0], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...orthographic({
            left: -HALF_EXTENT,
            right: HALF_EXTENT,
            bottom: -HALF_EXTENT,
            top: HALF_EXTENT,
            near: 0.1,
            far: 40,
          }),
          tonemap: TONEMAP_NONE,
          exposure: 1.0,
          clearColor: new Float32Array([...bg, 1]),
        },
      },
    )
    .unwrap();
  return { camera, occluder, fg };
}

async function createRecordedDawnKernel(): Promise<{
  readonly kernel: WasmWgpuRenderKernel;
  readonly device: GPUDevice;
  readonly recorder: RecorderAttachment;
}> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  let device: GPUDevice | undefined;
  let recorder: RecorderAttachment | undefined;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: {
      async deviceCreated(dev) {
        device = dev;
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    },
  });
  if (!device || !recorder) throw new Error('Failed to attach Dawn GPU recorder');
  return { kernel, device, recorder };
}

function stripTemporalUpscalerHistoryFromTapeBytes(tapeBytes: Uint8Array): Uint8Array {
  const tape = decodeTape(tapeBytes).unwrap();
  const strippedBootstrap = tape.bootstrap.map((res) => {
    if (res.create.kind !== 'createTexture') return res;
    const label = String((res.create.desc as { label?: string } | undefined)?.label ?? '');
    if (/temporal-upscaler-(?:history|guide|moire)/i.test(label)) {
      return { ...res, initialData: [] };
    }
    return res;
  });
  return encodeTape({ ...tape, bootstrap: strippedBootstrap }).unwrap();
}

function classifyCliTrajectoryPhase(f: number): TemporalUpscalerTrajectoryPhase {
  if (f < 4) return 'warmup';
  if (f < 7) return 'constant-velocity';
  if (f <= 10) return 'disocclusion';
  return 'resolution-jump';
}

function buildCliCameraTrajectory(totalFrames: number): number[] {
  const camXs: number[] = [];
  let cx = 0;
  for (let f = 0; f < totalFrames; f++) {
    if (f >= 4) cx += 0.125;
    camXs.push(cx);
  }
  return camXs;
}

function updateCliSceneTransforms(
  world: World,
  scene: ReturnType<typeof buildCliScene>,
  camX: number,
  occX: number,
): void {
  world
    .set(scene.camera, Transform, {
      pos: new Float32Array([camX, 0, 6]),
      quat: quat.fromLookAt(quat.create(), [camX, 0, 6], [camX, 0, 0], [0, 1, 0]),
    })
    .unwrap();
  world
    .set(scene.occluder, Transform, {
      pos: new Float32Array([occX, -0.8, 1.2]),
      scale: new Float32Array([1.3, 1.2, 0.15]),
    })
    .unwrap();
}

async function renderCliReferenceFrames(camXs: readonly number[]): Promise<Float32Array[]> {
  const refFrames: Float32Array[] = [];
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const refKernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu');
  const refHost = KernelRenderHost.create(refKernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const scene = buildCliScene(world, assets);
  const refSize = OUT_SIZE * REF_ZOOM;
  try {
    for (let f = 0; f < camXs.length; f++) {
      const camX = mustDef(camXs[f]);
      updateCliSceneTransforms(world, scene, camX, f < 7 ? camX - 0.1 : camX + 12.0);
      const ticket = 40_000 + f;
      refHost
        .renderWorld(world, {
          width: refSize,
          height: refSize,
          readbackTicketId: ticket,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      const rb = (await refHost.readbackTicket(ticket)).unwrap();
      refFrames.push(decodeRgba16ToDownsampledF32(rb.pixels, refSize, refSize, OUT_SIZE, OUT_SIZE));
    }
  } finally {
    refHost.dispose();
    refKernel.dispose();
  }
  return refFrames;
}

function injectUnlabeledDisocclusionFault(
  f: number,
  outLinear: Float32Array,
  fg: readonly [number, number, number],
  prevDisoccOut: Float32Array | undefined,
): {
  readonly disoccludedMask: Uint8Array;
  readonly oldFgRgb: Float32Array;
  readonly movingRoiMask: Uint8Array;
  readonly nextPrevDisoccOut: Float32Array | undefined;
} {
  const disoccludedMask = new Uint8Array(OUT_SIZE * OUT_SIZE);
  const oldFgRgb = new Float32Array(OUT_SIZE * OUT_SIZE * 3);
  const movingRoiMask = new Uint8Array(OUT_SIZE * OUT_SIZE);
  const inFaultWindow = f >= 7 && f <= 10;
  const decay = inFaultWindow ? 0.85 ** (f - 6) : 0;
  for (let p = 0; p < OUT_SIZE * OUT_SIZE; p++) {
    const x = p % OUT_SIZE;
    const y = (p - x) / OUT_SIZE;
    if (y <= 13 && x >= 6 && x <= 25) movingRoiMask[p] = 1;
    if (!inFaultWindow || y < 19 || y > 27 || x < 9 || x > 21) continue;
    disoccludedMask[p] = 1;
    oldFgRgb[p * 3] = fg[0];
    oldFgRgb[p * 3 + 1] = fg[1];
    oldFgRgb[p * 3 + 2] = fg[2];
    const srcR = prevDisoccOut?.[p * 4] ?? fg[0];
    const srcG = prevDisoccOut?.[p * 4 + 1] ?? fg[1];
    const srcB = prevDisoccOut?.[p * 4 + 2] ?? fg[2];
    outLinear[p * 4] = (outLinear[p * 4] ?? 0) * (1 - decay) + srcR * decay;
    outLinear[p * 4 + 1] = (outLinear[p * 4 + 1] ?? 0) * (1 - decay) + srcG * decay;
    outLinear[p * 4 + 2] = (outLinear[p * 4 + 2] ?? 0) * (1 - decay) + srcB * decay;
  }
  return {
    disoccludedMask,
    oldFgRgb,
    movingRoiMask,
    nextPrevDisoccOut: inFaultWindow ? new Float32Array(outLinear) : prevDisoccOut,
  };
}

async function readMeasuredBlendForCliFrame(
  host: KernelRenderHost,
  temporalUpscaler: TemporalUpscalerKernelFeatureHandle,
  f: number,
): Promise<TemporalUpscalerCapturedFrameEntry['measuredBlend']> {
  if (f !== 8 && f !== 9) return undefined;
  const ticketMeta = temporalUpscaler.getDiagnosticCaptureStatus().tickets[f - 8];
  if (ticketMeta === undefined) return undefined;
  const atlasRb = (await host.readbackTicket(ticketMeta.ticketId)).unwrap();
  const decoded = decodeTemporalUpscalerDiagnosticAtlas(atlasRb.pixels, ticketMeta);
  const pixels: Record<string, TemporalUpscalerMeasuredBlendPixel> = {};
  for (const rec of decoded.pixels) {
    const [px, py] = rec.outputXY;
    const clampH = rec.clampedHistoryColor.value ?? [0, 0, 0];
    pixels[`${px},${py}`] = {
      currentFilteredRgb: rec.currentFilteredColor.value ?? [0, 0, 0],
      rawHistoryRgb: rec.rawHistoryColor.value ?? [0, 0, 0],
      clampedHistoryRgb: clampH,
      blendedHistoryRgb: clampH,
      normalizedCurrentWeight: rec.currentBlendWeight.value ?? 1,
      normalizedHistoryWeight: rec.historyBlendWeight.value ?? 0,
      finalOutputRgb: rec.finalOutputColor.value ?? [0, 0, 0],
    };
  }
  return { width: OUT_SIZE, height: OUT_SIZE, pixels };
}

async function captureOptionalFrameTape(
  shouldRecord: boolean,
  f: number,
  rootDir: string,
  device: GPUDevice,
  recorder: RecorderAttachment,
  renderStep: () => void,
  capturedTapes: Map<number, Uint8Array>,
): Promise<{ readonly tapeBytes?: Uint8Array; readonly tapeRelPath?: string }> {
  if (!shouldRecord) {
    renderStep();
    return {};
  }
  await device.queue.onSubmittedWorkDone();
  const pendingTape = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  renderStep();
  await device.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const tapeBytes = (await pendingTape).unwrap().bytes;
  const tapeRelPath = `frame-${f}.rhitape`;
  await writeFile(join(rootDir, tapeRelPath), tapeBytes);
  capturedTapes.set(f, tapeBytes);
  return { tapeBytes, tapeRelPath };
}

async function captureUnlabeledFaultyRun(rootDir: string): Promise<{
  readonly manifestPath: string;
  readonly bundle: TemporalUpscalerRunBundle;
  readonly capturedTapes: ReadonlyMap<number, Uint8Array>;
}> {
  const totalFrames = 12;
  const camXs = buildCliCameraTrajectory(totalFrames);
  const refFrames = await renderCliReferenceFrames(camXs);

  const { kernel, device, recorder } = await createRecordedDawnKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const scene = buildCliScene(world, assets);
  const temporalUpscaler = host
    .enableTemporalUpscaler({ renderScale: 0.5, resurrection: false })
    .unwrap();
  const frames: TemporalUpscalerCapturedFrameEntry[] = [];
  const capturedTapes = new Map<number, Uint8Array>();
  let prevDisoccOut: Float32Array | undefined;

  try {
    for (let f = 0; f < totalFrames; f++) {
      const camX = mustDef(camXs[f]);
      if (f === 8) {
        temporalUpscaler.armDiagnosticCapture({
          region: { x: 0, y: 0, width: OUT_SIZE, height: OUT_SIZE },
          maxFrames: 2,
          maxBytes: OUT_SIZE * 6 * OUT_SIZE * 8 * 2,
          baseTicketId: 960_000,
        });
      }
      updateCliSceneTransforms(world, scene, camX, f < 7 ? camX - 0.1 : camX + 12.0);
      const ticket = 41_000 + f;
      const { tapeBytes, tapeRelPath } = await captureOptionalFrameTape(
        f >= 5 && f <= 10,
        f,
        rootDir,
        device,
        recorder,
        () => {
          host
            .renderWorld(world, {
              width: OUT_SIZE,
              height: OUT_SIZE,
              renderScale: 0.5,
              readbackTicketId: ticket,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
        },
        capturedTapes,
      );

      const rb = (await host.readbackTicket(ticket)).unwrap();
      const outLinear = decodeRgba16ToDownsampledF32(
        rb.pixels,
        OUT_SIZE,
        OUT_SIZE,
        OUT_SIZE,
        OUT_SIZE,
      );
      const fault = injectUnlabeledDisocclusionFault(f, outLinear, scene.fg, prevDisoccOut);
      prevDisoccOut = fault.nextPrevDisoccOut;
      const measuredBlend = await readMeasuredBlendForCliFrame(host, temporalUpscaler, f);

      const jitNdc: [number, number] = [0, 0];
      const jitPx: [number, number] = [0, 0];
      computeTemporalUpscalerJitter(f, IN_SIZE, IN_SIZE, 0.5, jitNdc, jitPx);
      frames.push({
        submittedFrame: f,
        view: 'primary',
        deltaSeconds: 1 / 60,
        phase: classifyCliTrajectoryPhase(f),
        antialiasMode: 'temporal-upscaler',
        renderScale: 0.5,
        inputWidth: IN_SIZE,
        inputHeight: IN_SIZE,
        outputWidth: OUT_SIZE,
        outputHeight: OUT_SIZE,
        jitterPixels: jitPx,
        seed: 7,
        channels: 4,
        outputLinear: outLinear,
        referenceLinear: mustDef(refFrames[f]),
        disoccludedMask: fault.disoccludedMask,
        oldForegroundRgb: fault.oldFgRgb,
        movingRoiMask: fault.movingRoiMask,
        ...(tapeBytes !== undefined && tapeRelPath !== undefined
          ? { tapeBytes, tapePath: tapeRelPath, tapeDigest: tapeDigest(tapeBytes) }
          : {}),
        ...(measuredBlend === undefined ? {} : { measuredBlend }),
      });
    }
    temporalUpscaler.clearDiagnosticCapture();
    expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
  } finally {
    host.dispose();
    (await recorder.dispose()).unwrap();
    kernel.dispose();
  }

  const bundle: TemporalUpscalerRunBundle = {
    runId: 'unlabeled-fault-run',
    backend: 'dawn-webgpu',
    execution: 'compute',
    defaultView: 'primary',
    frames,
  };
  const manifestPath = join(rootDir, 'unlabeled-fault-run.temporal-upscaler-run.json');
  await writeFile(
    manifestPath,
    JSON.stringify(serializeTemporalUpscalerRunManifest(bundle), null, 2),
  );
  return { manifestPath, bundle, capturedTapes };
}

describe.skipIf(SKIP_DAWN)(
  'forgeax rhi temporalUpscaler headless pixel provenance & same-data visualization on Dawn',
  () => {
    it('localizes an unlabeled faulty run via headless CLI, tracks reprojected surfaces across frames, and matches visualization 1:1', {
      timeout: 180_000,
    }, async () => {
      const rootDir = await mkdtemp(join(tmpdir(), 'temporal-upscaler-cli-dawn-'));
      try {
        const { manifestPath } = await captureUnlabeledFaultyRun(rootDir);

        // Acceptance (a) Step 1: Headless summary WITHOUT pre-selected XY or UI/screenshots
        const step1Res = await runCliTemporalUpscalerCommand(rootDir, { run: manifestPath });
        expect(step1Res.ok, step1Res.ok ? undefined : JSON.stringify(step1Res.error)).toBe(true);
        if (!step1Res.ok) return;
        const summary = step1Res.value as TemporalUpscalerRunSummaryOutput;
        expect(summary.kind).toBe('temporal-upscaler-run-summary');
        expect(summary.antialiasMode).toBe('temporal-upscaler');
        expect(summary.submittedFrameCount).toBe(12);
        expect(summary.failureCode).toBe('stale-history');
        expect(summary.attributionLimited).toBe(false);
        expect(summary.firstAnomalyFrame).toBe(7);
        expect(summary.peakFrame).not.toBeNull();
        expect(summary.worstRegions.length).toBeGreaterThan(0);
        expect(summary.replayCommands[0]).toContain('forgeax rhi temporalUpscaler --run');

        // Verify unified CLI entry (`forgeax rhi temporalUpscaler --run ... --json`) returns identical JSON envelope
        const cliEnvelope = await runUnifiedCli(
          ['rhi', 'temporal-upscaler', '--run', manifestPath, '--json'],
          {},
        );
        expect(cliEnvelope.ok).toBe(true);
        if (cliEnvelope.ok) {
          const cliSummary = cliEnvelope.value as TemporalUpscalerRunSummaryOutput;
          expect(cliSummary.failureCode).toBe('stale-history');
          expect(cliSummary.firstAnomalyFrame).toBe(7);
        }

        // Acceptance (a) Step 2 & 3 + Acceptance (c) Step 4: Trace anomalous pixel + cross-frame surface tracking + visualization
        const worst = mustDef(summary.worstRegions[0]);
        const visDir = join(rootDir, 'vis-frame-8');
        const traceFrame = 8; // Frame 8 has both `.rhitape` AND bounded GPU `measuredBlend`
        const step2Res = await runCliTemporalUpscalerCommand(rootDir, {
          run: manifestPath,
          frame: traceFrame,
          x: worst.peakPixel[0],
          y: worst.peakPixel[1],
          patch: 1,
          track: 3,
          visualizeDir: visDir,
        });
        expect(step2Res.ok, step2Res.ok ? undefined : JSON.stringify(step2Res.error)).toBe(true);
        if (!step2Res.ok) return;
        const trace = step2Res.value as TemporalUpscalerPixelTraceOutput & {
          readonly visualization: {
            readonly htmlPath: string;
            readonly jsonPath: string;
            readonly layerPngs: readonly { readonly layer: string; readonly path: string }[];
          };
        };

        expect(trace.kind).toBe('temporal-upscaler-pixel-trace');
        expect(trace.center.dimensions).toMatchObject({
          inputWidth: IN_SIZE,
          inputHeight: IN_SIZE,
          outputWidth: OUT_SIZE,
          outputHeight: OUT_SIZE,
          renderScale: 0.5,
        });
        expect(trace.center.velocity.units).toBe('uv-and-output-pixels');
        expect(trace.center.firstDeviation.step).not.toBe('none');
        expect(trace.center.finalBlend.normalizedHistoryWeight.provenance).toBe('measured');
        expect(trace.center.finalBlend.normalizedCurrentWeight.provenance).toBe('measured');
        const wHist = trace.center.finalBlend.normalizedHistoryWeight.value ?? -1;
        const wCurr = trace.center.finalBlend.normalizedCurrentWeight.value ?? -1;
        expect(wHist + wCurr).toBeCloseTo(1.0, 3);
        expect(trace.center.finalBlend.finalOutputColor.workIndex).not.toBeNull();
        expect(trace.center.finalBlend.finalOutputColor.resourceId).not.toBeNull();

        // Stage 23.6 Block C: Verify full stage231..stage235 structured fields & per-stage audit (deviation, resources, workIndex, downstreamConsumers)
        expect(trace.center.stage231).toBeDefined();
        expect(trace.center.stage231?.rawFeatureFlagsMask).toBeGreaterThanOrEqual(0);
        expect(trace.center.stage232).toBeDefined();
        expect(trace.center.stage233).toBeDefined();
        expect(trace.center.stage234).toBeDefined();
        expect(trace.center.stage234?.sampleQuotaN).toBeGreaterThan(0);
        expect(trace.center.stage235).toBeDefined();
        const audit = mustDef(trace.center.stageAudit);
        expect(audit.map((a) => a.stage)).toEqual([
          'stage231',
          'stage232',
          'stage233',
          'stage234',
          'stage235',
          'final-blend',
        ]);
        expect(audit.some((a) => a.isFirstDeviation)).toBe(true);
        expect(
          audit.some((a) => a.workIndex !== null && a.resources.some((r) => r.resourceId !== null)),
        ).toBe(true);
        expect(audit.some((a) => a.downstreamConsumers.length > 0)).toBe(true);

        // Also trace a moving upper-bar pixel on frame 7 (derived from replayed tape without diagnostic atlas)
        const movingBarTraceRes = await runCliTemporalUpscalerCommand(rootDir, {
          run: manifestPath,
          frame: 7,
          x: 16,
          y: 8,
          track: 3,
        });
        expect(movingBarTraceRes.ok).toBe(true);
        if (!movingBarTraceRes.ok) return;
        const movingTrace = movingBarTraceRes.value as TemporalUpscalerPixelTraceOutput;
        expect(movingTrace.center.finalBlend.normalizedHistoryWeight.provenance).toBe('derived');
        expect(movingTrace.surfaceTrack.length).toBeGreaterThanOrEqual(2);
        expect(movingTrace.center.velocity.outputPixelSpeed).toBeGreaterThan(0.4);
        // Surface reprojection updates coordinates across frames instead of freezing at [16, 8]
        const prevStep = mustDef(movingTrace.surfaceTrack[1]);
        expect(prevStep.submittedFrame).toBe(6);
        expect(prevStep.trackedOutputXY).not.toEqual([16, 8]);

        // Acceptance (c): Visualization PNG layers + HTML + JSON match exact CLI frame & numeric values
        expect(trace.visualization.layerPngs.length).toBe(
          TEMPORAL_UPSCALER_DIAGNOSTIC_LAYERS.length,
        );
        for (const item of trace.visualization.layerPngs) {
          const pngBytes = await readFile(item.path);
          expect(pngBytes.subarray(1, 4).toString()).toBe('PNG');
        }
        const visJson = JSON.parse(await readFile(trace.visualization.jsonPath, 'utf8')) as {
          submittedFrame: number;
          outputXY: [number, number];
          viewLink: string;
          replayCommand: string;
          inspectedPixel: TemporalUpscalerPixelTraceOutput['center'];
        };
        expect(visJson.submittedFrame).toBe(trace.submittedFrame);
        expect(visJson.outputXY).toEqual(trace.outputXY);
        expect(visJson.viewLink).toBe(trace.viewLink);
        expect(visJson.replayCommand).toBe(trace.replayCommand);
        expect(visJson.inspectedPixel.finalBlend.normalizedHistoryWeight.value).toBeCloseTo(
          wHist,
          5,
        );
        expect(visJson.inspectedPixel.finalBlend.normalizedCurrentWeight.value).toBeCloseTo(
          wCurr,
          5,
        );
        expect(visJson.inspectedPixel.stageAudit?.length).toBe(6);
        const visHtml = await readFile(trace.visualization.htmlPath, 'utf8');
        expect(visHtml).toContain(`Submitted Frame: <code>${trace.submittedFrame}</code>`);
        expect(visHtml).toContain(trace.viewLink.replaceAll('&', '&amp;'));
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    });

    it('reports visual degradation when history bootstrap bytes are stripped without zero-filling or fabricating blend weights', {
      timeout: 180_000,
    }, async () => {
      const rootDir = await mkdtemp(join(tmpdir(), 'temporal-upscaler-cli-stripped-'));
      try {
        const { bundle, capturedTapes } = await captureUnlabeledFaultyRun(rootDir);
        const rawFrame8 = capturedTapes.get(8);
        expect(rawFrame8).toBeDefined();
        const strippedTapeBytes = stripTemporalUpscalerHistoryFromTapeBytes(mustDef(rawFrame8));
        const strippedModel = buildFrameModel(decodeTape(strippedTapeBytes).unwrap());
        expect(strippedModel.unseededResources.length).toBeGreaterThan(0);

        const strippedTapeRel = 'frame-8-stripped.rhitape';
        const strippedTapeAbs = join(rootDir, strippedTapeRel);
        await writeFile(strippedTapeAbs, strippedTapeBytes);

        // Build a persisted run bundle where frame 8 points to the history-stripped `.rhitape` (no historyStripped boolean hint)
        const strippedBundle: TemporalUpscalerRunBundle = {
          ...bundle,
          runId: 'stripped-history-run',
          frames: bundle.frames.map((f) => {
            if (f.submittedFrame !== 8) {
              const {
                tapeBytes: _tb,
                tapePath: _tp,
                tapeDigest: _td,
                measuredBlend: _mb,
                ...rest
              } = f;
              return rest;
            }
            const { measuredBlend: _mb, ...rest } = f;
            return {
              ...rest,
              tapeBytes: strippedTapeBytes,
              tapePath: strippedTapeRel,
              tapeDigest: tapeDigest(strippedTapeBytes),
            };
          }),
        };
        const strippedManifestPath = join(
          rootDir,
          'stripped-history-run.temporal-upscaler-run.json',
        );
        await writeFile(
          strippedManifestPath,
          JSON.stringify(serializeTemporalUpscalerRunManifest(strippedBundle), null, 2),
        );

        // Acceptance (b) Step 1: Still reports visual degradation while flagging attribution limitation
        const sumRes = await runCliTemporalUpscalerCommand(rootDir, { run: strippedManifestPath });
        expect(sumRes.ok, sumRes.ok ? undefined : JSON.stringify(sumRes.error)).toBe(true);
        if (!sumRes.ok) return;
        const sum = sumRes.value as TemporalUpscalerRunSummaryOutput;
        expect(sum.attributionLimited).toBe(true);
        expect(sum.attributionLimitedFrames).toContain(8);
        expect(sum.failureCode).toBe('missing-history-attribution-limited');
        expect(sum.trajectoryMetrics.ghostingPeakResidual).toBeGreaterThan(0.5);

        // Acceptance (b) Step 2 & 3: Marks missing/unseeded history with provenance 'missing' and null values (never 0)
        const traceRes = await runCliTemporalUpscalerCommand(rootDir, {
          run: strippedManifestPath,
          frame: 8,
          x: 15,
          y: 23,
          track: 2,
        });
        expect(traceRes.ok, traceRes.ok ? undefined : JSON.stringify(traceRes.error)).toBe(true);
        if (!traceRes.ok) return;
        const trace = traceRes.value as TemporalUpscalerPixelTraceOutput;
        expect(trace.center.attributionLimited).toBe(true);
        expect(trace.center.historySource.kind).toBe('missing-history');
        expect(trace.center.historySource.unseeded).toBe(true);
        expect(trace.center.firstDeviation.step).toBe('history-missing-unseeded');
        expect(trace.center.finalBlend.rawHistoryColor).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        expect(trace.center.finalBlend.clampedHistoryColor).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        expect(trace.center.finalBlend.blendedHistoryColor).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        expect(trace.center.finalBlend.normalizedHistoryWeight).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        expect(trace.center.finalBlend.normalizedCurrentWeight).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        expect(trace.center.accumulation.accumulatedSamples).toMatchObject({
          provenance: 'missing',
          value: null,
        });
        // Stage 23.6 Block C stripped-history audit: stops honestly at stage234/final-blend with missing + reason, zero fabrication
        const strippedAudit = mustDef(trace.center.stageAudit);
        const s234Step = mustDef(strippedAudit.find((a) => a.stage === 'stage234'));
        const finalStep = mustDef(strippedAudit.find((a) => a.stage === 'final-blend'));
        expect(s234Step.provenance).toBe('missing');
        expect(s234Step.missingReason).toBe('unseeded-or-stripped-history-bootstrap');
        expect(s234Step.isFirstDeviation).toBe(true);
        expect(finalStep.provenance).toBe('missing');
        expect(finalStep.missingReason).toBe('unseeded-or-stripped-history-bootstrap');
        // Live degraded output error is still preserved and reported
        expect(trace.center.finalBlend.finalOutputColor.provenance).toBe('measured');
        expect(trace.center.finalBlend.outputErrorL1).toBeGreaterThan(0.1);
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    });
  },
);

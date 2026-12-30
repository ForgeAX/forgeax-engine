import type { EntityHandle } from '@forgeax/engine-ecs';
import { encodePng } from '@forgeax/engine-image/png';
import { halfFloat } from '@forgeax/engine-math';
import type { Renderer } from '@forgeax/engine-render';
import {
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  CameraView,
  DynamicResolution,
  LensFlare,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  buildFrameModel,
  decodeTape,
  openReplay,
  type RecorderAttachment,
  requestReplayBackend,
  summarizeFrame,
  summarizePasses,
  tapeDigest,
} from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { checkPixels, createDisplayP3Scene } from './display-p3.fixture';
import { recordKernelDevice } from './helpers/kernel-device-recording';

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error), { cause: result.error });
  return result.value;
}

type EvidenceWriter = (name: string, bytes: Uint8Array | string) => Promise<void>;

interface ReplayReadbackResult {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly bytes: Uint8Array;
  readonly format?: string | undefined;
}

const preview = (rgba: Uint8Array) => encodePng(64, 64, rgba);

function findFusedHalfResourceId(model: ReturnType<typeof buildFrameModel>): number | undefined {
  const bindings = model.works.find(({ pipeline }) =>
    pipeline.shaders.some(({ entryPoint }) => entryPoint === 'temporal_upscaler_reconstruct'),
  )?.bindings;
  return (
    bindings?.find(({ groupIndex, binding }) => groupIndex === 0 && binding === 17) ??
    bindings?.find(({ groupIndex, binding }) => groupIndex === 0 && binding === 16)
  )?.resourceId;
}

function verifySeededTemporalUpscalerHistory(
  model: ReturnType<typeof buildFrameModel>,
  tape: ReturnType<ReturnType<typeof decodeTape>['unwrap']>,
): void {
  const retained = model.resources.filter(
    (r) =>
      r.kind === 'texture' &&
      /temporal-upscaler-(?:history|guide|moire)-/.test(JSON.stringify(r.descriptor)),
  );
  expect(retained).toHaveLength(10);
  for (const resource of retained) {
    expect(model.unseededResources.some((r) => r.resourceId === resource.resourceId)).toBe(false);
    expect(
      tape.bootstrap
        .find((r) => r.handleId === resource.resourceId)
        ?.initialData.some((b) => b.byteLength > 0),
    ).toBe(true);
  }
}

// 40 bytes of color, temporal and stability history plus two FP16 Guides, two FP16 Moire
// histories and two persistent resurrection snapshots (FP16 guide + FP16 color + RGBA8 stability).
const TEMPORAL_UPSCALER_HISTORY_BYTES = 40 + 2 * (8 + 8) + 2 * (8 + 8 + 4);
const TEMPORAL_UPSCALER_COMPUTE_DILATED_BYTES = 2 * 8;
const expectedTemporalUpscalerHistoryBytes = (raster: boolean) =>
  TEMPORAL_UPSCALER_HISTORY_BYTES + (raster ? 0 : TEMPORAL_UPSCALER_COMPUTE_DILATED_BYTES);

function expectedTemporalUpscalerEntries(raster: boolean): readonly string[] {
  const entries = [
    'temporal_upscaler_measure_opaque',
    ...(raster ? [] : ['temporal_upscaler_clear_prev']),
    'temporal_upscaler_dilate',
    'temporal_upscaler_analyze',
    'temporal_upscaler_compose_translucency',
    'temporal_upscaler_resurrect_guide',
    'temporal_upscaler_moire_clamp',
    'temporal_upscaler_moire_measure',
    'temporal_upscaler_moire_update',
    'temporal_upscaler_moire_history',
    'temporal_upscaler_clamp',
    'temporal_upscaler_measure',
    'temporal_upscaler_clamp',
    'temporal_upscaler_resurrect_measure',
    'temporal_upscaler_reject',
    'temporal_upscaler_spatial',
    'temporal_upscaler_reconstruct',
  ];
  return raster ? entries.map((entry) => `${entry}_fragment`) : entries;
}

function verifyBoxReduction(
  full: ReplayReadbackResult | undefined,
  half: ReplayReadbackResult | undefined,
  label: string,
) {
  if (!full || !half || !full.width || !full.height || !half.width || !half.height)
    throw new Error('missing post-processing HDR readback');
  expect(half.width).toBe(Math.ceil(full.width / 2));
  expect(half.height).toBe(Math.ceil(full.height / 2));
  const from = new DataView(full.bytes.buffer, full.bytes.byteOffset, full.bytes.byteLength);
  const to = new DataView(half.bytes.buffer, half.bytes.byteOffset, half.bytes.byteLength);
  const row = full.bytes.byteLength / full.height;
  const halfRow = half.bytes.byteLength / half.height;
  const texel = (x: number, y: number, c: number) =>
    halfFloat.f16ToF32(from.getUint16(y * row + x * 8 + c * 2, true));
  let maxUlp = 0;
  let worst:
    | { x: number; y: number; channel: number; expected: number; actual: number }
    | undefined;
  for (let y = 0; y < half.height; y++) {
    for (let x = 0; x < half.width; x++) {
      const right = Math.min(2 * x + 1, full.width - 1);
      const bottom = Math.min(2 * y + 1, full.height - 1);
      for (let c = 0; c < 4; c++) {
        const reference =
          (texel(2 * x, 2 * y, c) +
            texel(right, 2 * y, c) +
            texel(2 * x, bottom, c) +
            texel(right, bottom, c)) *
          0.25;
        const actual = to.getUint16(y * halfRow + x * 8 + c * 2, true);
        const expected = halfFloat.f32ToF16(reference);
        const difference = Math.abs(actual - expected);
        if (difference > maxUlp) {
          maxUlp = difference;
          worst = { x, y, channel: c, expected, actual };
        }
      }
    }
  }
  expect(maxUlp, JSON.stringify({ label, worst })).toBeLessThanOrEqual(1);
}

async function verifyPostDownsampleReplay(
  tape: Parameters<typeof openReplay>[0],
  model: ReturnType<typeof buildFrameModel>,
  raster: boolean,
  width: number,
  height: number,
  saveFailure: () => Promise<void> | undefined,
) {
  const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
  const replay = (await openReplay(tape, device)).unwrap();
  try {
    const reconstruct = model.works.find(({ pipeline }) =>
      pipeline.shaders.some(
        ({ entryPoint }) =>
          entryPoint ===
          (raster ? 'temporal_upscaler_reconstruct_fragment' : 'temporal_upscaler_reconstruct'),
      ),
    );
    if (!reconstruct) throw new Error('missing captured TemporalUpscaler reconstruction');
    const result = (await replay.inspectWork(reconstruct.workIndex, ['outputs'])).unwrap();
    const full = result.outputs
      ?.find(({ name }) => name === (raster ? 'color0' : '@group(0)@binding(14)'))
      ?.result.unwrap();
    const halfPass = raster
      ? summarizePasses(model).find(({ label }) => label === 'post-scene-color-half')
      : undefined;
    const filtered =
      halfPass === undefined
        ? undefined
        : model.works.find(({ passIndex }) => passIndex === halfPass.passIndex);
    const half =
      filtered === undefined
        ? (
            result.outputs?.find(({ name }) => name === '@group(0)@binding(17)') ??
            result.outputs?.find(({ name }) => name === '@group(0)@binding(16)')
          )?.result.unwrap()
        : (await replay.inspectWork(filtered.workIndex, ['pixels'])).unwrap().attachment;
    expect(full?.width).toBe(width);
    expect(full?.height).toBe(height);
    verifyBoxReduction(full, half, 'post-scene-color-half');
    const passes = summarizePasses(model);
    let prior: ReplayReadbackResult | undefined = half;
    for (let level = 1; level <= 4; level++) {
      const label = raster ? `bloom-downsample-${level}` : 'bloom-downsample';
      const pass = passes.find((entry) => entry.label === label);
      const work = model.works.find(({ passIndex }) => passIndex === pass?.passIndex);
      if (!work) throw new Error(`missing captured ${label}`);
      const reduced = (await replay.inspectWork(work.workIndex, ['outputs'])).unwrap();
      const target = reduced.outputs
        ?.find(({ name }) => name === (raster ? 'color0' : `@group(0)@binding(${level})`))
        ?.result.unwrap();
      verifyBoxReduction(prior, target, `bloom-downsample-${level}`);
      prior = target;
    }
  } catch (error) {
    await saveFailure();
    throw error;
  } finally {
    (await replay.dispose()).unwrap();
    device.dispose();
  }
}

function decodeReplayRgba64(final: ReplayReadbackResult): Uint8Array {
  const rgba = new Uint8Array(64 * 64 * 4);
  const stride = final.bytes.byteLength / 64;
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const src = y * stride + x * 4;
      const dst = (y * 64 + x) * 4;
      rgba.set(final.bytes.subarray(src, src + 4), dst);
      if (final.format?.startsWith('bgra')) {
        [rgba[dst], rgba[dst + 2]] = [rgba[dst + 2] ?? 0, rgba[dst] ?? 0];
      }
    }
  }
  return rgba;
}

function isQuadrantInteriorCoord(coord: number): boolean {
  return (coord >= 3 && coord <= 28) || (coord >= 35 && coord <= 60);
}

function rgbChannelDeltaSum(
  a: Uint8Array,
  ai: number,
  b: Uint8Array,
  bi: number,
): [number, number] {
  const dr = Math.abs((a[ai] ?? 0) - (b[bi] ?? 0));
  const dg = Math.abs((a[ai + 1] ?? 0) - (b[bi + 1] ?? 0));
  const db = Math.abs((a[ai + 2] ?? 0) - (b[bi + 2] ?? 0));
  return [dr + dg + db, Math.max(dr, dg, db)];
}

/**
 * Compares the live WebGL2 canvas readback against its WebGPU twin replayed on a fresh WebGPU
 * device. When both run on one rasterizer stack they match byte-for-byte; when WebGL2 and WebGPU
 * run on different rasterizers (e.g. Linux Lavapipe vs 4-bit subpixel SwiftShader), 60-frame
 * Halton-jittered cube silhouette edges at +/-1.95/+/-0.05 shift by a fraction of a subpixel while
 * all 2,704 quadrant-interior pixels (margin >= 3 from cube edges) and alpha remain invariant.
 */
function verifyWebGl2TwinReplayParity(replayed: Uint8Array, live: Uint8Array): void {
  expect(replayed.byteLength).toBe(64 * 64 * 4);
  expect(live.byteLength).toBe(64 * 64 * 4);
  expect(checkPixels(replayed, 'srgb').every((c) => c.error <= 3)).toBe(true);
  let maxAlphaDiff = 0;
  let maxInteriorDiff = 0;
  let interiorPixels = 0;
  let sumAbsRgb = 0;
  let flippedSumAbsRgb = 0;
  for (let y = 0; y < 64; y++) {
    const inInteriorY = isQuadrantInteriorCoord(y);
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      const f = ((63 - y) * 64 + x) * 4;
      const [rgbSum, maxChannel] = rgbChannelDeltaSum(replayed, i, live, i);
      const [flippedRgbSum] = rgbChannelDeltaSum(replayed, i, live, f);
      maxAlphaDiff = Math.max(maxAlphaDiff, Math.abs((replayed[i + 3] ?? 0) - (live[i + 3] ?? 0)));
      sumAbsRgb += rgbSum;
      flippedSumAbsRgb += flippedRgbSum;
      if (inInteriorY && isQuadrantInteriorCoord(x)) {
        interiorPixels += 1;
        maxInteriorDiff = Math.max(maxInteriorDiff, maxChannel);
      }
    }
  }
  const meanAbsRgb = sumAbsRgb / (64 * 64 * 3);
  const flippedMeanAbsRgb = flippedSumAbsRgb / (64 * 64 * 3);
  const diagnostics = JSON.stringify({
    interiorPixels,
    maxInteriorDiff,
    maxAlphaDiff,
    meanAbsRgb: Number(meanAbsRgb.toFixed(4)),
    flippedMeanAbsRgb: Number(flippedMeanAbsRgb.toFixed(4)),
  });
  expect(maxAlphaDiff, diagnostics).toBe(0);
  expect(maxInteriorDiff, diagnostics).toBeLessThanOrEqual(2);
  expect(meanAbsRgb, diagnostics).toBeLessThanOrEqual(2);
  expect(flippedMeanAbsRgb, diagnostics).toBeGreaterThan(50);
}

async function verifyTemporalUpscalerReplay(input: {
  readonly tape: Parameters<typeof openReplay>[0];
  readonly bytes: Uint8Array;
  readonly model: ReturnType<typeof buildFrameModel>;
  readonly temporalUpscaler: ReturnType<typeof buildFrameModel>['works'];
  readonly raster: boolean;
  readonly live: { readonly rgba: Uint8Array };
  readonly temporal: ReturnType<Renderer['inspect']>['temporal'];
  readonly save?: EvidenceWriter | undefined;
}) {
  const { tape, bytes, model, temporalUpscaler, live, temporal, save } = input;
  const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
  const replay = (await openReplay(tape, device)).unwrap();
  try {
    const attachments = input.raster
      ? [1, 2, 4, 2, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 1, 3]
      : [1, 1, 4, 5, 2, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 1, 2];
    const inspections = [];
    for (const [index, work] of temporalUpscaler.entries()) {
      const inspected = (
        await replay.inspectWork(work.workIndex, ['pipeline', 'bindings', 'outputs'])
      ).unwrap();
      expect(inspected.pipeline?.status).toBe('available');
      expect(inspected.outputs?.length).toBe(attachments[index]);
      expect(inspected.outputs?.every((o) => o.result.ok)).toBe(true);
      inspections.push(inspected);
    }
    const last = model.works.at(-1);
    if (!last) throw new Error('missing final output work');
    const final = (await replay.inspectWork(last.workIndex, ['pixels'])).unwrap().attachment;
    if (!final) throw new Error('missing fresh-device pixels');
    const rgba = decodeReplayRgba64(final);
    // Verify bit-for-bit fresh-device replay determinism on a second independent WebGPU device.
    const secondDevice = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
    const secondReplay = (await openReplay(tape, secondDevice)).unwrap();
    try {
      const secondFinal = (await secondReplay.inspectWork(last.workIndex, ['pixels'])).unwrap()
        .attachment;
      if (!secondFinal) throw new Error('missing second fresh-device pixels');
      expect([...decodeReplayRgba64(secondFinal)]).toEqual([...rgba]);
    } finally {
      (await secondReplay.dispose()).unwrap();
      secondDevice.dispose();
    }
    // Verify live WebGL2 vs WebGPU twin replay parity across all four quadrants and alpha.
    verifyWebGl2TwinReplayParity(rgba, live.rgba);
    if (save) {
      await save('stable.rhitape', bytes);
      await save('stable-live.png', preview(live.rgba));
      await save('stable-replay.png', preview(rgba));
      await save(
        'stable.json',
        JSON.stringify(
          {
            digest: await tapeDigest(bytes),
            temporal,
            summary: summarizeFrame(model),
            inspections,
          },
          null,
          2,
        ),
      );
    }
  } finally {
    (await replay.dispose()).unwrap();
    device.dispose();
  }
}

async function verifyTemporalUpscalerViews(
  scene: ReturnType<typeof createDisplayP3Scene>,
  renderer: Renderer,
  recorder: RecorderAttachment,
  camera: EntityHandle,
  save?: EvidenceWriter,
  reconstructEntry = 'temporal_upscaler_reconstruct',
  raster = false,
) {
  scene.world
    .addComponent(camera, { component: CameraView, data: { viewport: [0, 0, 0.5, 1], order: 0 } })
    .unwrap();
  const second = scene.world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 10] } },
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
          antialias: ANTIALIAS_TAA,
          tonemap: 0,
          clearColor: [0, 0, 0, 1],
        },
      },
      { component: CameraView, data: { viewport: [0.5, 0, 0.5, 1], order: 1 } },
    )
    .unwrap();
  const startup = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  try {
    await scene.drawReady();
  } finally {
    (await recorder.frameBoundary()).unwrap();
    const artifact = (await startup).unwrap();
    if (save) await save('mixed-startup.rhitape', artifact.bytes);
  }
  for (let i = 1; i < 60; i++) await scene.drawReady();
  const mixed = renderer.inspect().views;
  expect(mixed?.map((v) => v.temporal.mode)).toEqual(['temporal-upscaler', 'taa']);
  expect(mixed?.every((v) => v.temporal.historyValid)).toBe(true);
  expect(new Set(mixed?.map((v) => v.temporal.viewIdentity)).size).toBe(2);
  scene.world.set(second, Camera, { antialias: ANTIALIAS_TEMPORAL_UPSCALER }).unwrap();
  for (let i = 0; i < 60; i++) await scene.drawReady();
  const views = renderer.inspect().views;
  expect(views?.map((v) => v.temporal.mode)).toEqual(['temporal-upscaler', 'temporal-upscaler']);
  const temporalUpscalerViewHistoryBytes = expectedTemporalUpscalerHistoryBytes(raster);
  expect(
    views?.every(
      (v) => v.temporal.resources.activeBytes === (temporalUpscalerViewHistoryBytes / 2) * 64 * 64,
    ),
  ).toBe(true);
  const multiPending = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  const multiLive = await scene.readFinal();
  (await recorder.frameBoundary()).unwrap();
  const multiArtifact = (await multiPending).unwrap();
  const multiModel = buildFrameModel(decodeTape(multiArtifact.bytes).unwrap());
  expect(
    multiModel.works.filter((w) =>
      w.pipeline.shaders.some((s) => s.entryPoint === reconstructEntry),
    ),
  ).toHaveLength(2);
  const multiHistories = multiModel.resources.filter(
    (r) =>
      r.kind === 'texture' &&
      /temporal-upscaler-(?:history|guide|moire)-/.test(JSON.stringify(r.descriptor)),
  );
  expect(multiHistories).toHaveLength(20);
  expect(new Set(multiHistories.map((r) => r.resourceId)).size).toBe(20);
  for (const resource of multiHistories)
    expect(multiModel.unseededResources.some((r) => r.resourceId === resource.resourceId)).toBe(
      false,
    );
  for (let lane = 0; lane < 3; lane++) {
    const left = multiLive.rgba[(16 * 64 + 8) * 4 + lane] ?? NaN;
    const right = multiLive.rgba[(16 * 64 + 40) * 4 + lane] ?? NaN;
    expect(left).toBeGreaterThan(120);
    expect(Math.abs(left - right)).toBeLessThanOrEqual(3);
  }
  if (save) {
    await save('multi.rhitape', multiArtifact.bytes);
    await save('multi-live.png', preview(multiLive.rgba));
    await save('multi-model.json', JSON.stringify(multiModel, null, 2));
  }
  const observed = await scene.drawReady(['final-display']);
  expect(observed.graphGeneration).toBeTypeOf('number');
  for (let i = 0; i < 3; i++) await scene.drawReady();
  const observedAgain = await scene.drawReady(['final-display']);
  expect(observedAgain.graphGeneration).toBe(observed.graphGeneration);
  scene.world.set(camera, Camera, { antialias: ANTIALIAS_TAA }).unwrap();
  await scene.drawReady();
  const switched = renderer.inspect().views;
  expect(switched?.map((v) => v.temporal.mode)).toEqual(['taa', 'temporal-upscaler']);
  expect(switched?.[1]?.temporal.frameIndex).toBeGreaterThan(
    views?.[1]?.temporal.frameIndex ?? Infinity,
  );
}

it('runs TemporalUpscaler and mixed TAA views through real WebGL2, sixty-frame histories and fresh-device replay', {
  timeout: 240_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const save: EvidenceWriter = async (name, bytes) => {
    if (typeof bytes === 'string') {
      await commands.writeFile(`artifacts/ci-focus/temporal-aa/${name}`, bytes);
    } else {
      let binary = '';
      for (let start = 0; start < bytes.length; start += 8192)
        binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
      await commands.writeFile(`artifacts/ci-focus/temporal-aa/${name}`, btoa(binary), 'base64');
    }
  };
  const recording = recordKernelDevice(canvas, 'wgpu-webgl2');
  const errors: unknown[] = [];
  let host:
    | Extract<Awaited<ReturnType<typeof createKernelCompatRenderer>>, { ok: true }>['value']
    | undefined;
  try {
    host = value(
      await createKernelCompatRenderer(canvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        ...recording.options,
        bundler: { shaderManifestUrl: '/shaders/manifest.json' },
      }),
    );
    value(await host.initialization);
    const recorder = recording.recorder;
    const renderer = host.renderer;
    expect(renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
    value(renderer.setProfile({ ...renderer.inspect().profile, renderPath: 'forward' }));
    const scene = createDisplayP3Scene(renderer, errors);
    const camera = [...scene.world.query({ with: [Camera] }).unwrap()][0]?.entity;
    if (camera === undefined) throw new Error('missing camera');
    scene.world.set(camera, Camera, { antialias: ANTIALIAS_TEMPORAL_UPSCALER }).unwrap();
    scene.world
      .addComponent(camera, {
        component: DynamicResolution,
        data: { minScale: 0.5, maxScale: 0.5 },
      })
      .unwrap();
    const verifyDisocclusion = async () => {
      const mesh = scene.meshes[0];
      if (mesh === undefined) throw new Error('missing moving surface');
      scene.world.set(mesh, Transform, { pos: [5, 5, 0] }).unwrap();
      const uncoveredAlpha = 0.37;
      scene.world.set(camera, Camera, { clearColor: [0, 0, 0, uncoveredAlpha] }).unwrap();
      const uncoveredPending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      const uncovered = await scene.readFinal();
      (await recorder.frameBoundary()).unwrap();
      const uncoveredArtifact = (await uncoveredPending).unwrap();
      const uncoveredModel = buildFrameModel(decodeTape(uncoveredArtifact.bytes).unwrap());
      await save('uncovered.rhitape', uncoveredArtifact.bytes);
      await save('uncovered-live.png', preview(uncovered.rgba));
      await save('uncovered-model.json', JSON.stringify({ mesh, model: uncoveredModel }, null, 2));

      const uncoveredPixel = (16 * 64 + 16) * 4;
      const alphaByte = Math.round(uncoveredAlpha * 255);
      expect([...uncovered.rgba.slice(uncoveredPixel, uncoveredPixel + 4)]).toEqual([
        0,
        0,
        0,
        alphaByte,
      ]);
      const history = uncoveredModel.resources.find(
        (r) =>
          r.kind === 'texture' &&
          /temporal-upscaler-history-color-[ab]/.test(JSON.stringify(r.descriptor)),
      );
      expect(history?.descriptor).toMatchObject({ desc: { format: 'rgba16float' } });
      scene.world.set(camera, Camera, { clearColor: [0, 0, 0, 1] }).unwrap();
      scene.world.set(mesh, Transform, { pos: [-1, 1, 0] }).unwrap();
      await scene.drawReady();
    };
    try {
      const startup = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      try {
        await scene.drawReady();
      } catch (error) {
        await save(
          'startup-failure.json',
          JSON.stringify(
            {
              error: String(error),
              errors,
              inspection: renderer.inspect(),
            },
            null,
            2,
          ),
        );
        throw error;
      } finally {
        (await recorder.frameBoundary()).unwrap();
        const artifact = (await startup).unwrap();
        await save('startup.rhitape', artifact.bytes);
      }
      for (let i = 1; i < 60; i++) await scene.drawReady();
      const pending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      const live = await scene.readFinal();
      (await recorder.frameBoundary()).unwrap();
      const artifact = (await pending).unwrap();
      const tape = decodeTape(artifact.bytes).unwrap();
      const model = buildFrameModel(tape);
      await save('stable.rhitape', artifact.bytes);
      await save('stable-model.json', JSON.stringify(model, null, 2));
      await save('stable-live.png', preview(live.rgba));
      const temporalUpscaler = model.works.filter((w) =>
        w.pipeline.shaders.some((s) => s.entryPoint?.startsWith('temporal_upscaler_')),
      );
      const { compute, storageTexture } = renderer.inspect().capabilities;
      const raster = !compute || !storageTexture;
      expect(
        temporalUpscaler.map(
          (w) =>
            w.pipeline.shaders.find((s) => s.entryPoint !== 'temporal_upscaler_fullscreen')
              ?.entryPoint,
        ),
      ).toEqual(expectedTemporalUpscalerEntries(raster));
      if (raster)
        expect(model.works.some((work) => work.kind === 'dispatchWorkgroups')).toBe(false);
      verifySeededTemporalUpscalerHistory(model, tape);
      expect(checkPixels(live.rgba, 'srgb').every((c) => c.error <= 3)).toBe(true);
      const temporal = renderer.inspect().temporal;
      expect(temporal.mode).toBe('temporal-upscaler');
      expect(temporal.historyValid).toBe(true);
      expect(temporal.coverage).toEqual({ width: 64, height: 64 });
      await verifyTemporalUpscalerReplay({
        tape,
        bytes: artifact.bytes,
        model,
        temporalUpscaler,
        raster,
        live,
        temporal,
        save,
      });
      await verifyDisocclusion();
      scene.world.set(camera, DynamicResolution, { minScale: 0.75, maxScale: 0.75 }).unwrap();
      await scene.drawReady();
      expect(renderer.inspect().dynamicResolution?.extent?.internalWidth).toBe(48);
      expect(renderer.inspect().temporal.historyValid).toBe(true);
      scene.world.removeComponent(camera, DynamicResolution).unwrap();
      await scene.drawReady();
      expect(renderer.inspect().temporal.resources.activeBytes).toBe(
        expectedTemporalUpscalerHistoryBytes(raster) * 64 * 64,
      );
      scene.world.set(camera, Camera, { antialias: ANTIALIAS_TAA }).unwrap();
      await scene.drawReady();
      expect(renderer.inspect().temporal.mode).toBe('taa');
      expect(renderer.inspect().temporal.resources.activeBytes).toBe((34 + 8) * 64 * 64);
      const offPending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      await scene.readFinal();
      (await recorder.frameBoundary()).unwrap();
      const offArtifact = (await offPending).unwrap();
      const offModel = buildFrameModel(decodeTape(offArtifact.bytes).unwrap());
      expect(
        offModel.works.some((w) =>
          w.pipeline.shaders.some((shader) => shader.entryPoint?.startsWith('temporal_upscaler_')),
        ),
      ).toBe(false);
      await save('taa-control.rhitape', offArtifact.bytes);

      scene.world.set(camera, Camera, { antialias: ANTIALIAS_TEMPORAL_UPSCALER }).unwrap();
      await scene.drawReady();
      expect(renderer.inspect().temporal.mode).toBe('temporal-upscaler');
      const originalSize = [canvas.width, canvas.height] as const;
      canvas.width += 1;
      canvas.height += 1;
      scene.world
        .set(camera, Camera, {
          bloom: BLOOM_ENABLED,
          bloomIntensity: 0.5,
          exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
        })
        .unwrap();
      for (let frame = 0; frame < 4; frame++) await scene.drawReady();
      const postPending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      const post = await scene.readFinal();
      (await recorder.frameBoundary()).unwrap();
      const postBytes = (await postPending).unwrap().bytes;
      const postTape = decodeTape(postBytes).unwrap();
      const postModel = buildFrameModel(postTape);
      const postInspection = renderer.inspect().output;
      expect(postInspection.autoExposure?.receipt.committed).toBe(true);
      expect(postInspection.graphPassNames.includes('post-scene-color-half')).toBe(raster);
      expect(
        postModel.works.flatMap(({ pipeline }) =>
          pipeline.shaders.map(({ entryPoint }) => entryPoint),
        ),
      ).toContain(raster ? 'auto_exposure_classify_half' : 'auto_exposure_histogram_half');
      await verifyPostDownsampleReplay(
        postTape,
        postModel,
        raster,
        canvas.width,
        canvas.height,
        () => save('shared-exposure-bloom-failure.rhitape', postBytes),
      );
      expect(post.rgba.some((value, index) => index % 4 !== 3 && value > 0)).toBe(true);
      expect(post.rgba.some((value, index) => index % 4 !== 3 && value !== live.rgba[index])).toBe(
        true,
      );
      await save('shared-exposure-bloom.png', preview(post.rgba));
      for (const quality of [BLOOM_QUALITY_LOW, BLOOM_QUALITY_MEDIUM]) {
        scene.world.set(camera, Camera, { bloomQuality: quality }).unwrap();
        await scene.drawReady();
        expect(renderer.inspect().bloom).toMatchObject({
          graphStatus: 'valid',
          levelCount: quality,
          passCount: raster ? 3 * quality - 1 : 2 * quality + 1,
        });
      }
      scene.world.set(camera, Camera, { bloom: BLOOM_DISABLED }).unwrap();
      scene.world
        .addComponent(camera, { component: LensFlare, data: { threshold: 0.01 } })
        .unwrap();
      await scene.drawReady();
      const flarePending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      await scene.drawReady();
      (await recorder.frameBoundary()).unwrap();
      const flareModel = buildFrameModel(decodeTape((await flarePending).unwrap().bytes).unwrap());
      const flarePass = summarizePasses(flareModel).find(
        ({ label }) => label === 'standard-lens-flare-prefilter',
      );
      expect(flarePass?.workCounts.draw).toBe(1);
      const flareWork = flareModel.works.find(
        ({ passIndex }) => passIndex === flarePass?.passIndex,
      );
      const flareSource = flareWork?.bindings.find(
        ({ groupIndex, binding }) => groupIndex === 1 && binding === 0,
      )?.resourceId;
      const halfPass = summarizePasses(flareModel).find(
        ({ label }) => label === 'post-scene-color-half' || label === 'post-scene-color-half-lens',
      );
      const halfDraw = flareModel.works.find(({ passIndex }) => passIndex === halfPass?.passIndex);
      expect(flareSource).toBeDefined();
      expect(flareSource).toBe(
        halfDraw?.attachments?.colorViewHandleIds[0] ?? findFusedHalfResourceId(flareModel),
      );
      scene.world.removeComponent(camera, LensFlare).unwrap();
      scene.world.set(camera, Camera, { exposureMode: CAMERA_EXPOSURE_MODE_MANUAL }).unwrap();
      await scene.drawReady();
      [canvas.width, canvas.height] = originalSize;
      await scene.drawReady();
      await verifyTemporalUpscalerViews(
        scene,
        renderer,
        recorder,
        camera,
        save,
        raster ? 'temporal_upscaler_reconstruct_fragment' : 'temporal_upscaler_reconstruct',
        raster,
      );
      expect(errors).toEqual([]);
    } catch (error) {
      await save(
        'runtime-failure.json',
        JSON.stringify(
          {
            error: String(error),
            errors,
            inspection: renderer.inspect(),
          },
          null,
          2,
        ),
      );
      throw error;
    } finally {
      scene.dispose();
    }
  } finally {
    if (host !== undefined) value(await host.renderer.dispose());
    await recording.dispose();
    canvas.remove();
  }
});

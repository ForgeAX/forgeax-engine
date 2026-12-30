import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFrameModel,
  decodeTape,
  decodeToRgba8,
  imageStats,
  openReplayOnGpu,
  readbackImage,
  summarizeFrame,
  summarizePasses,
  type Tape,
  tapeDigest,
  usesAccelerationStructures,
  workOutputs,
} from '@forgeax/engine-rhi-debug';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
  openNativeRhiReplaySession,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';

function createBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    -hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    hy,
    -hz,
    hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    -hy,
    hz,
    -hx,
    hy,
    hz,
    -hx,
    hy,
    -hz,
    hx,
    -hy,
    hz,
    hx,
    -hy,
    -hz,
    hx,
    hy,
    -hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    hy,
    hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    hx,
    -hy,
    -hz,
    hx,
    -hy,
    hz,
    -hx,
    -hy,
    hz,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, -1, 0, 0, -1, 0, 0,
    -1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
  ]);
  const uvs = new Float32Array([
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
  ]);
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    const i = f * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  const packed = packKernelMeshChannels(positions, normals, uvs);
  return {
    vertices: packed.vertices,
    indices,
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
  };
}

function createCheckerTexture(size: number): Uint8Array {
  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cell = ((x >> 2) + (y >> 2)) & 1;
      const off = (y * size + x) * 4;
      bytes[off] = cell ? 235 : 40;
      bytes[off + 1] = cell ? 185 : 120;
      bytes[off + 2] = cell ? 75 : 225;
      bytes[off + 3] = 255;
    }
  }
  return bytes;
}

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function findFinalColorWorkIndex(tape: Tape, width: number, height: number): number {
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  for (let pIdx = passes.length - 1; pIdx >= 0; pIdx--) {
    const p = passes[pIdx];
    if (p === undefined || p.kind !== 'render' || p.workRange === null) continue;
    const target = p.colorTargets[0];
    if (
      target !== undefined &&
      target.width === width &&
      target.height === height &&
      target.format === 'rgba8unorm'
    ) {
      return p.workRange[1];
    }
  }
  throw new Error(`no final ${width}x${height} rgba8unorm draw work found in captured tape`);
}

function comparePixels(
  live: Uint8Array,
  replayed: Uint8Array | Uint8ClampedArray,
): { meanAbsDiff: number; maxDiff: number; nonBlackPixels: number } {
  expect(replayed.byteLength).toBe(live.byteLength);
  let sumDiff = 0;
  let maxDiff = 0;
  let nonBlackPixels = 0;
  for (let i = 0; i < live.byteLength; i += 4) {
    if ((live[i] ?? 0) + (live[i + 1] ?? 0) + (live[i + 2] ?? 0) > 24) {
      nonBlackPixels++;
    }
    for (let c = 0; c < 4; c++) {
      const d = Math.abs((live[i + c] ?? 0) - (replayed[i + c] ?? 0));
      sumDiff += d;
      if (d > maxDiff) maxDiff = d;
    }
  }
  return {
    meanAbsDiff: sumDiff / Math.max(1, live.byteLength),
    maxDiff,
    nonBlackPixels,
  };
}

async function createDawnGpu(): Promise<GPU> {
  const dawn = await import('upstream-webgpu');
  Object.assign(globalThis, dawn.globals as Record<string, unknown>);
  return (dawn.create as (opts: readonly string[]) => GPU)([
    'disable-dawn-features=timestamp_quantization',
  ]);
}

function passMatchesPattern(
  pass: ReturnType<typeof summarizePasses>[number],
  labelPattern: RegExp,
): boolean {
  if (pass.label !== null && labelPattern.test(pass.label)) return true;
  return pass.pipelines.some((p) => p.label !== null && labelPattern.test(p.label));
}

function findPassLastWork(tape: Tape, labelPattern: RegExp): number | null {
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  for (let idx = passes.length - 1; idx >= 0; idx--) {
    const pass = passes[idx];
    if (pass !== undefined && pass.workRange !== null && passMatchesPattern(pass, labelPattern)) {
      return pass.workRange[1];
    }
  }
  return null;
}

function buildDynamicGiCaptureScene(
  renderer: NonNullable<ReturnType<typeof createNativeStandardSceneRenderer>['value']>['renderer'],
  width: number,
  height: number,
) {
  renderer.ensureMesh({ key: 'back-wall', ...createBoxMesh(2.0, 1.4, 0.15) }).unwrap();
  renderer.ensureMesh({ key: 'side-wall', ...createBoxMesh(0.15, 1.4, 2.0) }).unwrap();
  renderer.ensureMesh({ key: 'floor', ...createBoxMesh(2.4, 0.15, 2.4) }).unwrap();
  renderer.ensureMesh({ key: 'hero-box', ...createBoxMesh(0.45, 0.45, 0.45) }).unwrap();
  renderer
    .ensureMaterial({
      key: 'crimson-wall',
      baseColor: [0.85, 0.14, 0.12, 1],
      metallic: 0.0,
      roughness: 0.75,
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'white-plaster',
      baseColor: [0.82, 0.82, 0.82, 1],
      metallic: 0.0,
      roughness: 0.8,
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'glossy-floor',
      baseColor: [0.68, 0.72, 0.76, 1],
      metallic: 0.15,
      roughness: 0.2,
    })
    .unwrap();

  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([0.2, 1.15, 3.0], [0, 0.55, -0.3], [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 40, proj);
  kernelMat4Multiply(proj, view, viewProj);

  return (boxX: number) => ({
    width,
    height,
    camera: {
      position: [0.2, 1.15, 3.0] as const,
      view,
      proj,
      viewProj,
      tonemap: 'aces' as const,
      exposure: 1.0,
    },
    objects: [
      {
        entityId: 1,
        meshKey: 'back-wall',
        materialKey: 'white-plaster',
        worldMatrix: translationMatrix(0, 1.0, -1.4),
      },
      {
        entityId: 2,
        meshKey: 'side-wall',
        materialKey: 'crimson-wall',
        worldMatrix: translationMatrix(-1.5, 1.0, 0),
      },
      {
        entityId: 3,
        meshKey: 'floor',
        materialKey: 'glossy-floor',
        worldMatrix: translationMatrix(0, -0.15, 0),
      },
      {
        entityId: 4,
        meshKey: 'hero-box',
        materialKey: 'white-plaster',
        worldMatrix: translationMatrix(boxX, 0.45, 0.15),
      },
    ],
    lights: [
      {
        id: 1,
        kind: 'directional' as const,
        direction: [-0.45, -0.75, -0.48] as const,
        color: [1.0, 0.96, 0.9] as const,
        intensity: 5.0,
        castShadow: true,
      },
    ],
    ambientColor: [0.02, 0.02, 0.03] as const,
    mrtGBuffer: true,
  });
}

async function verifyDynamicGiTapeReplay(
  tapeBytes: Uint8Array,
  tape: Tape,
  livePixels: Uint8Array,
  width: number,
  height: number,
): Promise<void> {
  const opened = openNativeRhiReplaySession(tapeBytes, { decodedTape: tape });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  try {
    const finalWorkIdx = findFinalColorWorkIndex(tape, width, height);
    const inspected = await opened.value.session.inspectWork(finalWorkIdx, [
      'pipeline',
      'bindings',
      'pixels',
    ]);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    const att = inspected.value.attachment;
    expect(att).toBeDefined();
    if (att?.format === undefined || att.width === undefined || att.height === undefined) return;
    const replayedRgba = decodeToRgba8(att.bytes, att.format, att.width, att.height);
    expect(replayedRgba).not.toBeNull();
    if (replayedRgba === null) return;
    const diff = comparePixels(livePixels, replayedRgba);
    expect(diff.nonBlackPixels).toBeGreaterThan(Math.floor(width * height * 0.25));
    expect(diff.meanAbsDiff).toBeLessThanOrEqual(4.0);

    // Also verify intermediate DynamicGi pass outputs decode with zero NaN/Inf.
    const giResolveWork = findPassLastWork(tape, /dynamic-gi\.gi-resolve/);
    expect(giResolveWork).not.toBeNull();
    if (giResolveWork !== null) {
      const workEntry = buildFrameModel(tape).works[giResolveWork];
      expect(workEntry).toBeDefined();
      if (workEntry !== undefined) {
        const outputs = workOutputs(workEntry);
        expect(outputs.length).toBeGreaterThan(0);
        const giInspected = await opened.value.session.inspectWork(giResolveWork, ['outputs']);
        expect(giInspected.ok).toBe(true);
        if (giInspected.ok && giInspected.value.outputs !== undefined) {
          const readable = giInspected.value.outputs.filter((o) => o.result.ok);
          expect(readable.length).toBeGreaterThan(0);
          for (const out of readable) {
            if (!out.result.ok) continue;
            const decodedImg = readbackImage(out.result.value);
            expect(decodedImg.ok).toBe(true);
            if (decodedImg.ok) {
              const stats = imageStats(decodedImg.value);
              expect(stats.nonFinite).toBe(0);
            }
          }
        }
      }
    }
  } finally {
    await opened.value.session.dispose();
  }
}

describe('NativeRenderKernel.captureRhiFrame (.rhitape v7) end-to-end', () => {
  it('captures a mid-stream multi-pass PBR frame in memory and to file, validates, and replays with pixel equivalence', async () => {
    if (!isNativeRenderKernelAvailable()) {
      return;
    }
    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0.05, 0.07, 0.12, 1],
      defaultAmbientColor: [0.08, 0.09, 0.11],
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    const tmpRoot = await mkdtemp(join(tmpdir(), 'native-rhi-capture-'));
    try {
      const { kernel, renderer } = sessionRes.value;
      renderer.ensureMesh({ key: 'back-wall', ...createBoxMesh(1.6, 1.1, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(2.4, 0.15, 2.4) }).unwrap();
      renderer.ensureMesh({ key: 'hero-box', ...createBoxMesh(0.45, 0.45, 0.45) }).unwrap();
      renderer
        .ensureTexture({
          key: 'checker-albedo',
          width: 32,
          height: 32,
          rgbaBytes: createCheckerTexture(32),
          mipLevelCount: 3,
          generateMips: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'textured-hero',
          baseColor: [1, 1, 1, 1],
          baseColorTextureKey: 'checker-albedo',
          metallic: 0.1,
          roughness: 0.45,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'crimson-wall',
          baseColor: [0.85, 0.16, 0.14, 1],
          metallic: 0.05,
          roughness: 0.7,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'slate-floor',
          baseColor: [0.72, 0.76, 0.82, 1],
          metallic: 0.0,
          roughness: 0.8,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 1.25, 3.1], [0, 0.55, -0.4], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 40, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const makeFrame = (boxX: number) => ({
        width,
        height,
        camera: {
          position: [0, 1.25, 3.1] as const,
          view,
          proj,
          viewProj,
          tonemap: 'aces' as const,
          exposure: 1.0,
        },
        objects: [
          {
            entityId: 1,
            meshKey: 'back-wall',
            materialKey: 'crimson-wall',
            worldMatrix: translationMatrix(0, 1.0, -1.25),
          },
          {
            entityId: 2,
            meshKey: 'floor',
            materialKey: 'slate-floor',
            worldMatrix: translationMatrix(0, -0.15, 0),
          },
          {
            entityId: 3,
            meshKey: 'hero-box',
            materialKey: 'textured-hero',
            worldMatrix: translationMatrix(boxX, 0.45, 0.15),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [-0.35, -0.78, -0.52] as const,
            color: [1.0, 0.96, 0.9] as const,
            intensity: 4.5,
            castShadow: true,
          },
          {
            id: 2,
            kind: 'point' as const,
            position: [0.9, 1.4, 1.2] as const,
            color: [0.35, 0.65, 1.0] as const,
            intensity: 3.0,
            range: 6.0,
          },
        ],
        ambientColor: [0.08, 0.09, 0.11] as const,
        mrtGBuffer: true,
      });

      // 1. Render 3 warm-up frames in Idle so persistent meshes, multi-mip textures,
      //    shadow maps, PSOs, and transient pool targets are pre-allocated before arming.
      for (let f = 0; f < 3; f++) {
        expect(renderer.renderFrame(makeFrame(-0.2 + f * 0.1)).ok).toBe(true);
      }

      // 2. Capture Frame 3 in-memory (`{ kind: 'bytes' }`) while rendering a live witness frame.
      const memCapturePromise = kernel.captureRhiFrame({ frames: 1 });
      const liveMemWitness = renderer.renderWitnessFrame(makeFrame(0.15)).unwrap();
      const memCaptureRes = await memCapturePromise;
      expect(memCaptureRes.ok).toBe(true);
      if (!memCaptureRes.ok) return;
      expect(memCaptureRes.value.kind).toBe('bytes');
      if (memCaptureRes.value.kind !== 'bytes') return;

      expect(memCaptureRes.value.digest).toBe(tapeDigest(memCaptureRes.value.bytes));
      const decodedMem = decodeTape(memCaptureRes.value.bytes);
      expect(decodedMem.ok).toBe(true);
      if (!decodedMem.ok) return;

      expect(decodedMem.value.events.filter((e) => e.kind === 'frameMark')).toHaveLength(1);
      expect(decodedMem.value.bootstrap.length).toBeGreaterThan(10);
      const summary = summarizeFrame(buildFrameModel(decodedMem.value));
      expect(summary.passCount).toBeGreaterThanOrEqual(2);
      // Write-before-read transient targets & full-overwritten uniform buffers are tagged
      // `seed: 'written'` and excluded from `unseededResources`.
      expect(summary.unseededResources).toEqual([]);

      // 3. Capture Frame 4 directly to atomic `.rhitape` file (`{ outputPath }`).
      const tapePath = join(tmpRoot, 'native-frame4.rhitape');
      const fileCapturePromise = kernel.captureRhiFrame({
        frames: 1,
        outputPath: tapePath,
      });
      const liveFileWitness = renderer.renderWitnessFrame(makeFrame(-0.15)).unwrap();
      const fileCaptureRes = await fileCapturePromise;
      expect(fileCaptureRes.ok).toBe(true);
      if (!fileCaptureRes.ok) return;
      expect(fileCaptureRes.value.kind).toBe('rhi-tape');
      if (fileCaptureRes.value.kind !== 'rhi-tape') return;

      expect(fileCaptureRes.value.path).toBe(tapePath);
      const diskBytes = new Uint8Array(await readFile(tapePath));
      expect(diskBytes.byteLength).toBe(fileCaptureRes.value.bytes);
      expect(tapeDigest(diskBytes)).toBe(fileCaptureRes.value.digest);

      const decodedFile = decodeTape(diskBytes);
      expect(decodedFile.ok).toBe(true);
      if (!decodedFile.ok) return;

      // 4. Replay captured `.rhitape` v7 on a fresh WebGPU device (`ReplaySession`)
      //    and verify rendered pixel equivalence against live `NativeRenderKernel` output!
      const gpu = await createDawnGpu();
      const opened = await openReplayOnGpu(decodedFile.value, gpu);
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      try {
        const finalWorkIdx = findFinalColorWorkIndex(decodedFile.value, width, height);
        const inspected = await opened.value.replay.inspectWork(finalWorkIdx, [
          'pipeline',
          'bindings',
          'pixels',
        ]);
        expect(inspected.ok).toBe(true);
        if (!inspected.ok) return;
        const att = inspected.value.attachment;
        expect(att).toBeDefined();
        if (
          att === undefined ||
          att.format === undefined ||
          att.width === undefined ||
          att.height === undefined
        )
          return;
        expect(att.width).toBe(width);
        expect(att.height).toBe(height);
        const replayedRgba = decodeToRgba8(att.bytes, att.format, att.width, att.height);
        expect(replayedRgba).not.toBeNull();
        if (replayedRgba === null) return;
        const diff = comparePixels(liveFileWitness.image.pixels, replayedRgba);
        expect(diff.nonBlackPixels).toBeGreaterThan(Math.floor(width * height * 0.25));
        expect(diff.meanAbsDiff).toBeLessThanOrEqual(1.5);
        expect(diff.maxDiff).toBeLessThanOrEqual(6);
      } finally {
        await opened.value.dispose();
      }
      expect(liveMemWitness.image.pixels.byteLength).toBe(width * height * 4);
    } finally {
      sessionRes.value.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('captures a Native DynamicGi HWRT frame with BLAS/TLAS to .rhitape v7 and replays natively with finite intermediate outputs', async () => {
    const requireRayQuery = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';
    if (!isNativeRenderKernelAvailable()) {
      if (requireRayQuery) {
        throw new Error(
          'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 is set, but native render-kernel addon is unavailable.',
        );
      }
      return;
    }
    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0.02, 0.03, 0.05, 1],
      defaultAmbientColor: [0.02, 0.02, 0.03],
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    const tmpRoot = await mkdtemp(join(tmpdir(), 'native-rhi-dynamic-gi-'));
    const { kernel, renderer } = sessionRes.value;
    const statsRes = kernel.getThreadStats();
    const hasRayQuery = statsRes.ok && statsRes.value.rayQuery === true;
    if (!hasRayQuery) {
      sessionRes.value.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
      if (requireRayQuery) {
        throw new Error(
          'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 is set, but GPU device does not expose Ray Query.',
        );
      }
      return;
    }

    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      raysPerProbe: 2,
      maxDistance: 24.0,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) {
      historyPool.dispose();
      sessionRes.value.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
      return;
    }

    try {
      renderer.registerFeature(dynamicGiRes.value.feature).unwrap();
      const width = 64;
      const height = 48;
      const makeFrame = buildDynamicGiCaptureScene(renderer, width, height);

      // Warm up TLAS/BLAS, World Radiance Cache, and Screen Probe temporal history.
      for (let f = 0; f < 4; f++) {
        expect(renderer.renderFrame(makeFrame(-0.1 + f * 0.05)).ok).toBe(true);
      }

      const tapePath = join(tmpRoot, 'dynamic-gi-frame.rhitape');
      const capturePromise = kernel.captureRhiFrame({ frames: 1, outputPath: tapePath });
      const liveWitness = renderer.renderWitnessFrame(makeFrame(0.1)).unwrap();
      const captureRes = await capturePromise;
      expect(captureRes.ok).toBe(true);
      if (!captureRes.ok || captureRes.value.kind !== 'rhi-tape') return;

      const diskBytes = new Uint8Array(await readFile(tapePath));
      expect(tapeDigest(diskBytes)).toBe(captureRes.value.digest);
      const decoded = decodeTape(diskBytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;

      const tape = decoded.value;
      expect(usesAccelerationStructures(tape)).toBe(true);

      const summary = summarizeFrame(buildFrameModel(tape));
      expect(summary.passes.some((p) => passMatchesPattern(p, /dynamic-gi\.rc-update/))).toBe(true);
      expect(summary.passes.some((p) => passMatchesPattern(p, /dynamic-gi\.sp-gather/))).toBe(true);
      expect(summary.passes.some((p) => passMatchesPattern(p, /dynamic-gi\.gi-resolve/))).toBe(
        true,
      );
      expect(summary.passes.some((p) => passMatchesPattern(p, /dynamic-gi\.composite/))).toBe(true);

      await verifyDynamicGiTapeReplay(diskBytes, tape, liveWitness.image.pixels, width, height);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      sessionRes.value.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

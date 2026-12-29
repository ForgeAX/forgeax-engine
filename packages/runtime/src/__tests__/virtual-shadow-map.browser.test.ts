import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
/// <reference types="@webgpu/types" />

// Stage 3 Real Hardware WebGPU Chromium Browser (Local + Dedicated Engine Worker + Split Render Worker)
// matched-quality A/B/C/D verification for near-layer Virtual Shadow Maps (VSM) + GPU-Driven Cluster LOD
// with v7 .rhitape capture & fresh-device replay.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Materials,
  MeshFilter,
  MeshRenderer,
  type RenderInspection,
  type RenderProfile,
  ShadowParticipation,
} from '@forgeax/engine-render';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  type PassSummary,
  type RecorderAttachment,
  requestReplayBackend,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../import/src/cluster-lod/index';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

const VIEW_W = 160;
const VIEW_H = 120;
const SHADER_MANIFEST_URL = '/shaders/manifest.json';

type ShadowVerifyMode = 'A' | 'B' | 'C' | 'D';

function unwrapResult<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) {
    throw result.error instanceof Error ? result.error : new Error(String(result.error));
  }
  return result.value;
}

function createDomCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  document.body.append(canvas);
  return canvas;
}

function normalizeDir(v: readonly [number, number, number]): readonly [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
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

function createStage3Profile(
  mode: ShadowVerifyMode,
  vsmOverrides?: NonNullable<Exclude<RenderProfile['virtualShadowMap'], boolean | undefined>>,
): RenderProfile {
  const useCluster = mode === 'B' || mode === 'D';
  const useVsm = mode === 'C' || mode === 'D';
  return {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    clusterLod: useCluster
      ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
      : false,
    virtualShadowMap: useVsm
      ? {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 32,
          ...vsmOverrides,
        }
      : false,
  };
}

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function createSeededLeafBytes(seed: number): Uint8Array {
  const rng = mulberry32(seed);
  const dim = 32;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const cellX = ((x % 8) + 0.5) / 8 - 0.5;
      const cellY = ((y % 8) + 0.5) / 8 - 0.5;
      const jitter = (rng() - 0.5) * 0.14;
      const alpha = Math.max(0, Math.min(1, 1 - Math.hypot(cellX * 1.35, cellY) * 2.15 + jitter));
      bytes[off] = 58;
      bytes[off + 1] = 124;
      bytes[off + 2] = 44;
      bytes[off + 3] = Math.round(alpha * 255);
    }
  }
  return bytes;
}

let cachedBoughPayload:
  | {
      readonly fine: MeshAsset;
      readonly mid: MeshAsset;
      readonly coarse: MeshAsset;
      readonly clusterBytes: Uint8Array;
    }
  | undefined;

function getBoughPayload() {
  if (cachedBoughPayload !== undefined) return cachedBoughPayload;
  const fine = createCurvedIrregularBridgeMesh({ spanSegments: 80, crossSegments: 14 });
  const mid = createCurvedIrregularBridgeMesh({ spanSegments: 36, crossSegments: 8 });
  const coarse = createCurvedIrregularBridgeMesh({ spanSegments: 18, crossSegments: 6 });
  const built = unwrapResult(
    buildClusterLod(fine, { targetClusterTriangles: 32, maxClusterTriangles: 64 }),
  );
  cachedBoughPayload = { fine, mid, coarse, clusterBytes: built.bytes };
  return cachedBoughPayload;
}

interface BrowserCourtyardScene {
  readonly cam: EntityHandle;
  readonly sun: EntityHandle;
  readonly trunk: EntityHandle;
  readonly boughLeft: EntityHandle;
  readonly boughRight: EntityHandle;
  readonly swayBranch: EntityHandle;
  readonly canopy: EntityHandle;
  readonly baseSunDir: readonly [number, number, number];
  readonly baseTrunkPos: readonly [number, number, number];
  readonly baseLeftPos: readonly [number, number, number];
  readonly baseRightPos: readonly [number, number, number];
  readonly baseBranchPos: readonly [number, number, number];
  readonly baseCanopyPos: readonly [number, number, number];
}

function populateCourtyardScene(world: World, assets: AssetRegistry): BrowserCourtyardScene {
  const bough = getBoughPayload();
  const boughMid = unwrapResult(assets.create(bough.mid));
  const boughCoarse = unwrapResult(assets.create(bough.coarse));
  const boughHandle: AssetHandle = unwrapResult(
    assets.create({
      ...bough.fine,
      clusterLod: bough.clusterBytes,
      lods: [
        { screenSize: 0.35, mesh: boughMid },
        { screenSize: 0.12, mesh: boughCoarse },
      ],
    } satisfies MeshAsset),
  );

  const pavementMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(11, 0.4, 13))));
  const wallMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(9.5, 3.2, 0.6))));
  const trunkMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(0.65, 3.2, 0.65))));
  const canopyMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(3.2, 0.12, 3.2))));

  const stoneMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.77, 0.76, 0.73, 1], roughness: 0.88, metallic: 0 }),
    ),
  );
  const barkMat = unwrapResult(
    assets.create(
      Materials.standard({
        baseColor: [0.42, 0.3, 0.19, 1],
        roughness: 0.84,
        metallic: 0,
        doubleSided: true,
      }),
    ),
  );
  const leafTex = unwrapResult(
    assets.create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 32, height: 32 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: createSeededLeafBytes(20261216),
    } satisfies TextureAsset),
  );
  const leafMat = unwrapResult(
    assets.create(
      Materials.standard({
        baseColor: [0.3, 0.55, 0.23, 1],
        baseColorTexture: { texture: leafTex },
        alphaCutoff: 0.42,
        doubleSided: true,
        roughness: 0.74,
        metallic: 0,
      }),
    ),
  );

  const startEye: readonly [number, number, number] = [0, 3.6, 5.2];
  const startTarget: readonly [number, number, number] = [0, 0.0, -2.5];
  const cam = unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(startEye), quat: lookAtQuat(startEye, startTarget) },
      },
      {
        component: Camera,
        data: {
          fov: (58 * Math.PI) / 180,
          aspect: VIEW_W / VIEW_H,
          near: 0.15,
          far: 90,
          antialias: 0,
          bloom: 0,
        },
      },
    ),
  );

  const baseSunDir = normalizeDir([-0.16, -0.78, -0.6]);
  const sun = unwrapResult(
    world.spawn({
      component: DirectionalLight,
      data: {
        direction: Float32Array.from(baseSunDir),
        color: Float32Array.of(1.0, 0.98, 0.94),
        intensity: 4.0,
        castShadow: true,
        cascadeCount: 2,
        mapSize: 2048,
        shadowDistance: 24,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    }),
  );

  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.0) } },
      { component: MeshFilter, data: { assetHandle: pavementMesh } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: Float32Array.of(0, 1.4, -7.8) } },
      { component: MeshFilter, data: { assetHandle: wallMesh } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );

  const baseTrunkPos: readonly [number, number, number] = [0.0, 1.4, 0.6];
  const baseLeftPos: readonly [number, number, number] = [-2.2, 2.3, -0.4];
  const baseRightPos: readonly [number, number, number] = [2.2, 2.3, -0.4];
  const baseBranchPos: readonly [number, number, number] = [-1.15, 2.55, 0.35];
  const baseCanopyPos: readonly [number, number, number] = [0.85, 2.75, 0.35];

  const trunk = unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: Float32Array.from(baseTrunkPos) } },
      { component: MeshFilter, data: { assetHandle: trunkMesh } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );
  const boughLeft = unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(baseLeftPos), scale: Float32Array.of(0.032, 0.032, 0.032) },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );
  const boughRight = unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(baseRightPos), scale: Float32Array.of(0.032, 0.032, 0.032) },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );
  const swayBranch = unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: {
          pos: Float32Array.from(baseBranchPos),
          scale: Float32Array.of(0.026, 0.026, 0.026),
        },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );
  const canopy = unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: Float32Array.from(baseCanopyPos) } },
      { component: MeshFilter, data: { assetHandle: canopyMesh } },
      { component: MeshRenderer, data: { materials: [leafMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
    ),
  );

  return {
    cam,
    sun,
    trunk,
    boughLeft,
    boughRight,
    swayBranch,
    canopy,
    baseSunDir,
    baseTrunkPos,
    baseLeftPos,
    baseRightPos,
    baseBranchPos,
    baseCanopyPos,
  };
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      sum +=
        (0.2126 * (pixels[idx] ?? 0) +
          0.7152 * (pixels[idx + 1] ?? 0) +
          0.0722 * (pixels[idx + 2] ?? 0)) /
        255;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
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
  diffs.sort((x, y) => x - y);
  return {
    meanAbsDiff: diffs.length > 0 ? sum / diffs.length : 0,
    p95AbsDiff: diffs.length > 0 ? (diffs[Math.floor(diffs.length * 0.95)] ?? 0) : 0,
  };
}

function summarizeIntervals(samplesMs: readonly number[]) {
  if (samplesMs.length === 0) {
    return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (q: number) =>
    Number((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0).toFixed(3));
  return {
    count: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(3)),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
  };
}

function inspectRecordedPasses(tapeBytes: Uint8Array): {
  readonly passes: readonly PassSummary[];
  readonly labels: readonly string[];
} {
  const tape = unwrapResult(decodeTape(tapeBytes));
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  return { passes, labels: passes.map((p) => p.label ?? '') };
}

interface SharedReplayHarness {
  verify(tapeBytes: Uint8Array): Promise<void>;
  dispose(): void;
}

function createSharedFreshReplayHarness(): SharedReplayHarness {
  let backend: Awaited<ReturnType<typeof requestReplayBackend>> extends { ok: true; value: infer B }
    ? B | undefined
    : never;
  const gpuErrors: string[] = [];
  return {
    async verify(tapeBytes: Uint8Array): Promise<void> {
      const tape = unwrapResult(decodeTape(tapeBytes));
      const model = buildFrameModel(tape);
      if (backend === undefined) {
        backend = unwrapResult(await requestReplayBackend(tape, navigator.gpu));
        backend.gpuDevice.addEventListener('uncapturederror', (event) => {
          gpuErrors.push(event.error.message);
        });
      }
      const startErrs = gpuErrors.length;
      const replay = unwrapResult(await openReplay(tape, backend));
      try {
        const lastWork = model.works[model.works.length - 1];
        if (lastWork === undefined) throw new Error('Empty recorded frame');
        unwrapResult(await replay.inspectWork(lastWork.workIndex, ['pixels']));
        expect(gpuErrors.slice(startErrs)).toEqual([]);
      } finally {
        unwrapResult(await replay.dispose());
      }
    },
    dispose(): void {
      backend?.gpuDevice.destroy();
      backend = undefined;
    },
  };
}

interface WorkerVsmModeCapture {
  readonly mode: ShadowVerifyMode;
  readonly passes: readonly string[];
  readonly displayBytes: Uint8Array;
  readonly cpuSubmitMs: number;
  readonly completedFrameMs: number;
  readonly inspection: RenderInspection;
  readonly telemetry: unknown;
  readonly errors: readonly string[];
}

interface WorkerVsmSuiteReport {
  readonly modes: Record<ShadowVerifyMode, WorkerVsmModeCapture>;
  readonly returnCacheHitPages: number;
  readonly tightBranchRedrawPages: number;
  readonly wholeTreeRedrawPages: number;
  readonly windStopGhostDiff: number;
  readonly tinyPoolMissingPages: number;
  readonly threeLevelClipmapLevels: number;
  readonly modeCClusterInputCount: number;
  readonly modeCRegularInputCount: number;
  readonly modeDClusterInputCount: number;
  readonly modeDClusterOutputCount: number;
  readonly modeDClusterDupTriangles: number;
  readonly threeLevelClusterInputCount: number;
  readonly threeLevelClusterOutputCount: number;
  readonly threeLevelMissingPages: number;
  readonly threeLevelUnmappedPixels: number;
  readonly threeLevelParityDiff: number;
  readonly disableRetiredCleanly: boolean;
}

function createStage3WorkerBlobUrl(origin: string): string {
  const source = `
globalThis.__vitest_browser_runner__ ??= { wrapDynamicImport: (fn) => fn() };
const ORIGIN = ${JSON.stringify(origin)};

function unwrap(res) {
  if (!res || !res.ok) throw (res ? res.error : new Error('Empty result'));
  return res.value;
}

function normalizeDir(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function lookAtQuat(eye, target) {
  let fx = eye[0] - target[0], fy = eye[1] - target[1], fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  let rx = fz, ry = 0, rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
  const ux = fy * rz - fz * ry, uy = fz * rx - fx * rz, uz = fx * ry - fy * rx;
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

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function buildLeafBytes(seed) {
  const rng = mulberry32(seed);
  const dim = 32;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const cellX = ((x % 8) + 0.5) / 8 - 0.5;
      const cellY = ((y % 8) + 0.5) / 8 - 0.5;
      const jitter = (rng() - 0.5) * 0.14;
      const alpha = Math.max(0, Math.min(1, 1 - Math.hypot(cellX * 1.35, cellY) * 2.15 + jitter));
      bytes[off] = 58; bytes[off + 1] = 124; bytes[off + 2] = 44;
      bytes[off + 3] = Math.round(alpha * 255);
    }
  }
  return bytes;
}

async function loadModules() {
  const [ecs, geom, render, scene, compat, readyMod, clImport, renderPluginsMod] = await Promise.all([
    import(ORIGIN + '/packages/ecs/dist/index.mjs'),
    import(ORIGIN + '/packages/geometry/dist/index.mjs'),
    import(ORIGIN + '/packages/render/src/index.ts'),
    import(ORIGIN + '/packages/scene/dist/index.mjs'),
    import(ORIGIN + '/packages/runtime/src/index.ts'),
    import(ORIGIN + '/scripts/test/ready-render-frame.mjs'),
    import(ORIGIN + '/packages/import/src/cluster-lod/index.ts'),
    import(ORIGIN + '/packages/render-kernel/src/plugins/standard-3d-browser.ts'),
  ]);
  return { ecs, geom, render, scene, compat, readyMod, clImport, renderPluginsMod };
}

function makeProfile(render, mode, vsmOverrides) {
  const useCluster = mode === 'B' || mode === 'D';
  const useVsm = mode === 'C' || mode === 'D';
  return {
    ...render.DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    clusterLod: useCluster
      ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
      : false,
    virtualShadowMap: useVsm
      ? {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 32,
          ...(vsmOverrides || {}),
        }
      : false,
  };
}

function buildCourtyard(world, assets, mods, w, h) {
  const { geom, render, scene, clImport } = mods;
  const fine = clImport.createCurvedIrregularBridgeMesh({ spanSegments: 80, crossSegments: 14 });
  const mid = unwrap(assets.create(clImport.createCurvedIrregularBridgeMesh({ spanSegments: 36, crossSegments: 8 })));
  const coarse = unwrap(assets.create(clImport.createCurvedIrregularBridgeMesh({ spanSegments: 18, crossSegments: 6 })));
  const built = unwrap(clImport.buildClusterLod(fine, { targetClusterTriangles: 32, maxClusterTriangles: 64 }));
  const boughHandle = unwrap(assets.create({
    ...fine,
    clusterLod: built.bytes,
    lods: [{ screenSize: 0.35, mesh: mid }, { screenSize: 0.12, mesh: coarse }],
  }));

  const pavementMesh = unwrap(assets.create(unwrap(geom.createBoxGeometry(11, 0.4, 13))));
  const wallMesh = unwrap(assets.create(unwrap(geom.createBoxGeometry(9.5, 3.2, 0.6))));
  const trunkMesh = unwrap(assets.create(unwrap(geom.createBoxGeometry(0.65, 3.2, 0.65))));
  const canopyMesh = unwrap(assets.create(unwrap(geom.createBoxGeometry(3.2, 0.12, 3.2))));

  const stoneMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.77, 0.76, 0.73, 1], roughness: 0.88, metallic: 0 })));
  const barkMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.42, 0.3, 0.19, 1], roughness: 0.84, metallic: 0, doubleSided: true })));
  const leafTex = unwrap(assets.create({
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 32, height: 32 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: buildLeafBytes(20261216),
  }));
  const leafMat = unwrap(assets.create(render.Materials.standard({
    baseColor: [0.3, 0.55, 0.23, 1],
    baseColorTexture: { texture: leafTex },
    alphaCutoff: 0.42,
    doubleSided: true,
    roughness: 0.74,
    metallic: 0,
  })));

  const startEye = [0, 3.6, 5.2];
  const startTarget = [0, 0.0, -2.5];
  const cam = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(startEye), quat: lookAtQuat(startEye, startTarget) } },
    { component: render.Camera, data: { fov: (58 * Math.PI) / 180, aspect: w / h, near: 0.15, far: 90, antialias: 0, bloom: 0 } },
  ));
  const sunDir = normalizeDir([-0.16, -0.78, -0.6]);
  const sun = unwrap(world.spawn({
    component: render.DirectionalLight,
    data: {
      direction: Float32Array.from(sunDir),
      color: Float32Array.of(1.0, 0.98, 0.94),
      intensity: 4.0,
      castShadow: true,
      cascadeCount: 2,
      mapSize: 2048,
      shadowDistance: 24,
      shadowFilter: render.DirectionalShadowFilterValue.pcf3,
    },
  }));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.of(0, -0.2, -2.0) } },
    { component: render.MeshFilter, data: { assetHandle: pavementMesh } },
    { component: render.MeshRenderer, data: { materials: [stoneMat] } },
    { component: render.ShadowParticipation, data: { cast: false, receive: true } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.of(0, 1.4, -7.8) } },
    { component: render.MeshFilter, data: { assetHandle: wallMesh } },
    { component: render.MeshRenderer, data: { materials: [stoneMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));

  const baseTrunkPos = [0.0, 1.4, 0.6];
  const baseLeftPos = [-2.2, 2.3, -0.4];
  const baseRightPos = [2.2, 2.3, -0.4];
  const baseBranchPos = [-1.15, 2.55, 0.35];
  const baseCanopyPos = [0.85, 2.75, 0.35];

  const trunk = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(baseTrunkPos) } },
    { component: render.MeshFilter, data: { assetHandle: trunkMesh } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));
  const boughLeft = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(baseLeftPos), scale: Float32Array.of(0.032, 0.032, 0.032) } },
    { component: render.MeshFilter, data: { assetHandle: boughHandle } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));
  const boughRight = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(baseRightPos), scale: Float32Array.of(0.032, 0.032, 0.032) } },
    { component: render.MeshFilter, data: { assetHandle: boughHandle } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));
  const swayBranch = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(baseBranchPos), scale: Float32Array.of(0.026, 0.026, 0.026) } },
    { component: render.MeshFilter, data: { assetHandle: boughHandle } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));
  const canopy = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(baseCanopyPos) } },
    { component: render.MeshFilter, data: { assetHandle: canopyMesh } },
    { component: render.MeshRenderer, data: { materials: [leafMat] } },
    { component: render.ShadowParticipation, data: { cast: true, receive: true } },
  ));

  return { cam, sun, trunk, boughLeft, boughRight, swayBranch, canopy, baseTrunkPos, baseLeftPos, baseRightPos, baseBranchPos, baseCanopyPos };
}

function roiDiff(a, b, width) {
  let sum = 0, count = 0;
  for (let y = 28; y < 114; y++) {
    for (let x = 12; x < 148; x++) {
      const idx = (y * width + x) * 4;
      sum += (Math.abs((a[idx] ?? 0) - (b[idx] ?? 0)) + Math.abs((a[idx + 1] ?? 0) - (b[idx + 1] ?? 0)) + Math.abs((a[idx + 2] ?? 0) - (b[idx + 2] ?? 0))) / (3 * 255);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

async function runDedicatedEngineWorker(msg) {
  const mods = await loadModules();
  const { ecs, render, scene, compat, readyMod, renderPluginsMod } = mods;
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.w,
    height: msg.h,
    standardProfile: makeProfile(render, 'A'),
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
  }));
  unwrap(await host.initialization);
  const errors = [];
  host.renderer.subscribe((ev) => {
    if (ev.kind === 'error') errors.push(String(ev.error?.message ?? ev.error));
  });
  const world = new ecs.World({ assets: host.assets });
  const sc = buildCourtyard(world, host.assets, mods, msg.w, msg.h);
  const lease = unwrap(host.renderer.attach(world));

  const stepWorker = async (mode, vsmOverrides) => {
    unwrap(host.renderer.setProfile(makeProfile(render, mode, vsmOverrides)));
    const t0 = performance.now();
    unwrap(world.update(1 / 60));
    unwrap(scene.propagateTransforms(world));
    const drawRes = unwrap(host.renderer.draw({ source: lease }));
    const cpuSubmitMs = performance.now() - t0;
    unwrap(await drawRes.completed);
    if (drawRes.preparationCompleted) unwrap(await drawRes.preparationCompleted);
    const receipt = await readyMod.drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    const completedFrameMs = performance.now() - t0;
    const passes = [...host.host.getExecutedPassNames()];
    const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
    const disp = obs.observations?.find((e) => e.domain === 'final-display');
    const useVsm = mode === 'C' || mode === 'D';
    const tel = useVsm ? await host.host.readVirtualShadowMapTelemetry() : null;
    return {
      mode,
      passes,
      displayBytes: disp ? new Uint8Array(disp.bytes) : new Uint8Array(0),
      cpuSubmitMs,
      completedFrameMs,
      inspection: structuredClone(host.renderer.inspect()),
      telemetry: tel ? structuredClone(tel) : null,
      errors: [...errors],
    };
  };

  // Single-draw helper so cold/hit/redraw counters reflect exact single-frame transitions
  const stepSingle = async (mode, vsmOverrides) => {
    unwrap(host.renderer.setProfile(makeProfile(render, mode, vsmOverrides)));
    if (host.renderer.requestObservation) unwrap(host.renderer.requestObservation(['final-display']));
    const t0 = performance.now();
    unwrap(world.update(1 / 60));
    unwrap(scene.propagateTransforms(world));
    const receipt = unwrap(host.renderer.draw({ source: lease }));
    const cpuSubmitMs = performance.now() - t0;
    unwrap(await receipt.completed);
    if (receipt.preparationCompleted) unwrap(await receipt.preparationCompleted);
    const completedFrameMs = performance.now() - t0;
    const passes = [...host.host.getExecutedPassNames()];
    const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
    const disp = obs.observations?.find((e) => e.domain === 'final-display');
    const useVsm = mode === 'C' || mode === 'D';
    const tel = useVsm ? await host.host.readVirtualShadowMapTelemetry() : null;
    return {
      mode,
      passes,
      displayBytes: disp ? new Uint8Array(disp.bytes) : new Uint8Array(0),
      cpuSubmitMs,
      completedFrameMs,
      inspection: structuredClone(host.renderer.inspect()),
      telemetry: tel ? structuredClone(tel) : null,
      errors: [...errors],
    };
  };

  try {
    for (let i = 0; i < 3; i++) await stepWorker('A', undefined);
    // Warm Mode B shader compilation once so single-step capture is ready
    await stepWorker('B', undefined);
    await stepSingle('A', undefined);

    const modes = {};
    for (const m of ['A', 'B', 'C', 'D']) {
      await stepSingle('A', undefined);
      modes[m] = await stepSingle(m, undefined);
    }

    // Walk forward & return in Mode D -> verify cache hit
    unwrap(world.set(sc.cam, scene.Transform, { pos: Float32Array.of(0, 2.3, -0.4), quat: lookAtQuat([0, 2.3, -0.4], [0, 0, -3.4]) }));
    await stepSingle('D', undefined);
    unwrap(world.set(sc.cam, scene.Transform, { pos: Float32Array.of(0, 3.6, 5.2), quat: lookAtQuat([0, 3.6, 5.2], [0, 0, -2.5]) }));
    const retD = await stepSingle('D', undefined);

    // Wind sway: tight branch vs whole-tree + zero ghosting
    const restD = await stepSingle('D', undefined);
    unwrap(world.set(sc.swayBranch, scene.Transform, { pos: Float32Array.of(sc.baseBranchPos[0] + 0.4, sc.baseBranchPos[1], sc.baseBranchPos[2]), scale: Float32Array.of(0.026, 0.026, 0.026) }));
    const tightF = await stepSingle('D', undefined);
    unwrap(world.set(sc.trunk, scene.Transform, { pos: Float32Array.of(sc.baseTrunkPos[0] + 0.1, sc.baseTrunkPos[1], sc.baseTrunkPos[2]) }));
    unwrap(world.set(sc.boughLeft, scene.Transform, { pos: Float32Array.of(sc.baseLeftPos[0] + 0.1, sc.baseLeftPos[1], sc.baseLeftPos[2]), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.boughRight, scene.Transform, { pos: Float32Array.of(sc.baseRightPos[0] + 0.1, sc.baseRightPos[1], sc.baseRightPos[2]), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.canopy, scene.Transform, { pos: Float32Array.of(sc.baseCanopyPos[0] + 0.1, sc.baseCanopyPos[1], sc.baseCanopyPos[2]) }));
    const wholeF = await stepSingle('D', undefined);

    unwrap(world.set(sc.trunk, scene.Transform, { pos: Float32Array.from(sc.baseTrunkPos) }));
    unwrap(world.set(sc.boughLeft, scene.Transform, { pos: Float32Array.from(sc.baseLeftPos), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.boughRight, scene.Transform, { pos: Float32Array.from(sc.baseRightPos), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.swayBranch, scene.Transform, { pos: Float32Array.from(sc.baseBranchPos), scale: Float32Array.of(0.026, 0.026, 0.026) }));
    unwrap(world.set(sc.canopy, scene.Transform, { pos: Float32Array.from(sc.baseCanopyPos) }));
    await stepSingle('D', undefined);
    const calmD = await stepSingle('D', undefined);

    // 3-level clipmap (near 16m + middle 32m + outer) + tiny pool overflow + disable
    const threeLevelF = await stepSingle('D', { clipmapLevels: 3, firstLevelExtent: 32, middleLevelExtent: 64, maxPhysicalPages: 1024, maxRasterWindows: 64 });
    const tinyF = await stepSingle('D', { maxPhysicalPages: 4, maxRasterWindows: 2 });
    const disabledF = await stepSingle('A', undefined);
    lease.dispose();

    return {
      modes,
      returnCacheHitPages: retD.telemetry?.hitPages ?? 0,
      tightBranchRedrawPages: tightF.telemetry?.invalidatedRedrawPages ?? 0,
      wholeTreeRedrawPages: wholeF.telemetry?.invalidatedRedrawPages ?? 0,
      windStopGhostDiff: roiDiff(restD.displayBytes, calmD.displayBytes, msg.w),
      tinyPoolMissingPages: tinyF.telemetry?.missingPages ?? 0,
      modeCClusterInputCount: modes.C.telemetry?.clusterInputCount ?? -1,
      modeCRegularInputCount: modes.C.telemetry?.regularCasterInputCount ?? 0,
      modeDClusterInputCount: modes.D.telemetry?.clusterInputCount ?? 0,
      modeDClusterOutputCount: modes.D.telemetry?.clusterOutputCount ?? 0,
      modeDClusterDupTriangles: modes.D.telemetry?.clusterDuplicatedTriangles ?? 0,
      threeLevelClusterInputCount: threeLevelF.telemetry?.clusterInputCount ?? 0,
      threeLevelClusterOutputCount: threeLevelF.telemetry?.clusterOutputCount ?? 0,
      threeLevelClipmapLevels: threeLevelF.inspection.virtualShadowMap?.clipmapLevels ?? 0,
      threeLevelMissingPages: threeLevelF.telemetry?.missingPages ?? -1,
      threeLevelUnmappedPixels: threeLevelF.telemetry?.unmappedPixels ?? -1,
      threeLevelParityDiff: roiDiff(restD.displayBytes, threeLevelF.displayBytes, msg.w),
      disableRetiredCleanly: disabledF.inspection.virtualShadowMap === undefined && !disabledF.passes.some((p) => p.startsWith('vsm-')),
    };
  } finally {
    unwrap(await host.renderer.dispose());
  }
}

async function runSplitEnginePublisherWorker(msg) {
  const mods = await loadModules();
  const { ecs, render, scene, compat, renderPluginsMod } = mods;
  const port = msg.port;
  const waitRenderMsg = (expectedKind) => new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      if (ev.data?.kind === 'split-error') {
        port.removeEventListener('message', onMsg);
        reject(new Error(ev.data.message));
      } else if (ev.data?.kind === expectedKind) {
        port.removeEventListener('message', onMsg);
        resolve(ev.data);
      }
    };
    port.addEventListener('message', onMsg);
    port.start?.();
  });

  const ready = await waitRenderMsg('split-render-ready');
  const localCanvas = new OffscreenCanvas(msg.w, msg.h);
  const localHost = unwrap(await compat.createKernelCompatRenderer(localCanvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.w,
    height: msg.h,
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
  }));
  unwrap(await localHost.initialization);
  const world = new ecs.World({ assets: localHost.assets });
  const sc = buildCourtyard(world, localHost.assets, mods, msg.w, msg.h);
  const publisher = compat.createRenderPublisher(world, localHost.assets, msg.identity, ready.capabilities);
  let frameSeq = 0;

  try {
    const stepPub = async (mode, vsmOverrides, capture, captureTape = false) => {
      if (mode !== undefined) {
        port.postMessage({ kind: 'split-set-mode', mode, vsmOverrides });
        await waitRenderMsg('split-mode-ack');
      }
      frameSeq += 1;
      unwrap(world.update(1 / 60));
      unwrap(scene.propagateTransforms(world));
      const candidate = unwrap(publisher.prepare(frameSeq / 60));
      const transfers = compat.renderPublicationTransfers(candidate.message);
      const packet = candidate.message;
      candidate.accept();
      const ackPromise = waitRenderMsg('split-frame-ack');
      port.postMessage({ kind: 'split-publication', packet, capture, captureTape }, transfers);
      const ack = await ackPromise;
      unwrap(publisher.recycle(packet.revision, ack.recycled));
      return ack;
    };

    const captureReadyMode = async (mode, vsmOverrides, captureTape = false) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const ack = await stepPub(
          attempt === 0 ? mode : undefined,
          attempt === 0 ? vsmOverrides : undefined,
          true,
          captureTape,
        );
        if (ack.captured) return ack.report;
      }
      throw new Error('Split render worker did not produce ready frame for mode ' + mode);
    };

    for (let f = 0; f < 3; f++) await stepPub(f === 0 ? 'A' : undefined, undefined, false);
    const modes = {};
    for (const m of ['A', 'B', 'C', 'D']) {
      await stepPub('A', undefined, false);
      modes[m] = await captureReadyMode(m, undefined);
    }

    // Walk forward & return cache hit across split worker publication packets
    unwrap(world.set(sc.cam, scene.Transform, { pos: Float32Array.of(0, 2.3, -0.4), quat: lookAtQuat([0, 2.3, -0.4], [0, 0, -3.4]) }));
    await captureReadyMode('D', undefined);
    unwrap(world.set(sc.cam, scene.Transform, { pos: Float32Array.of(0, 3.6, 5.2), quat: lookAtQuat([0, 3.6, 5.2], [0, 0, -2.5]) }));
    const retD = await captureReadyMode('D', undefined);

    // Wind sway across split publication delta packets
    const restD = await captureReadyMode('D', undefined);
    unwrap(world.set(sc.swayBranch, scene.Transform, { pos: Float32Array.of(sc.baseBranchPos[0] + 0.4, sc.baseBranchPos[1], sc.baseBranchPos[2]), scale: Float32Array.of(0.026, 0.026, 0.026) }));
    const tightF = await captureReadyMode('D', undefined);
    unwrap(world.set(sc.trunk, scene.Transform, { pos: Float32Array.of(sc.baseTrunkPos[0] + 0.1, sc.baseTrunkPos[1], sc.baseTrunkPos[2]) }));
    unwrap(world.set(sc.boughLeft, scene.Transform, { pos: Float32Array.of(sc.baseLeftPos[0] + 0.1, sc.baseLeftPos[1], sc.baseLeftPos[2]), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.boughRight, scene.Transform, { pos: Float32Array.of(sc.baseRightPos[0] + 0.1, sc.baseRightPos[1], sc.baseRightPos[2]), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.canopy, scene.Transform, { pos: Float32Array.of(sc.baseCanopyPos[0] + 0.1, sc.baseCanopyPos[1], sc.baseCanopyPos[2]) }));
    const wholeF = await captureReadyMode('D', undefined);

    unwrap(world.set(sc.trunk, scene.Transform, { pos: Float32Array.from(sc.baseTrunkPos) }));
    unwrap(world.set(sc.boughLeft, scene.Transform, { pos: Float32Array.from(sc.baseLeftPos), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.boughRight, scene.Transform, { pos: Float32Array.from(sc.baseRightPos), scale: Float32Array.of(0.032, 0.032, 0.032) }));
    unwrap(world.set(sc.swayBranch, scene.Transform, { pos: Float32Array.from(sc.baseBranchPos), scale: Float32Array.of(0.026, 0.026, 0.026) }));
    unwrap(world.set(sc.canopy, scene.Transform, { pos: Float32Array.from(sc.baseCanopyPos) }));
    await captureReadyMode('D', undefined);
    const calmD = await captureReadyMode('D', undefined);

    const threeLevelF = await captureReadyMode('D', { clipmapLevels: 3, firstLevelExtent: 32, middleLevelExtent: 64, maxPhysicalPages: 1024, maxRasterWindows: 64 }, false);
    const tinyF = await captureReadyMode('D', { maxPhysicalPages: 4, maxRasterWindows: 2 }, false);
    const disabledF = await captureReadyMode('A', undefined, true);

    port.postMessage({ kind: 'split-shutdown' });
    await waitRenderMsg('split-disposed');
    return {
      modes,
      returnCacheHitPages: retD.telemetry?.hitPages ?? 0,
      tightBranchRedrawPages: tightF.telemetry?.invalidatedRedrawPages ?? 0,
      wholeTreeRedrawPages: wholeF.telemetry?.invalidatedRedrawPages ?? 0,
      windStopGhostDiff: roiDiff(restD.displayBytes, calmD.displayBytes, msg.w),
      tinyPoolMissingPages: tinyF.telemetry?.missingPages ?? 0,
      modeCClusterInputCount: modes.C.telemetry?.clusterInputCount ?? -1,
      modeCRegularInputCount: modes.C.telemetry?.regularCasterInputCount ?? 0,
      modeDClusterInputCount: modes.D.telemetry?.clusterInputCount ?? 0,
      modeDClusterOutputCount: modes.D.telemetry?.clusterOutputCount ?? 0,
      modeDClusterDupTriangles: modes.D.telemetry?.clusterDuplicatedTriangles ?? 0,
      threeLevelClusterInputCount: threeLevelF.telemetry?.clusterInputCount ?? 0,
      threeLevelClusterOutputCount: threeLevelF.telemetry?.clusterOutputCount ?? 0,
      threeLevelClipmapLevels: threeLevelF.inspection.virtualShadowMap?.clipmapLevels ?? 0,
      threeLevelMissingPages: threeLevelF.telemetry?.missingPages ?? -1,
      threeLevelUnmappedPixels: threeLevelF.telemetry?.unmappedPixels ?? -1,
      threeLevelParityDiff: roiDiff(restD.displayBytes, threeLevelF.displayBytes, msg.w),
      disableRetiredCleanly: disabledF.inspection.virtualShadowMap === undefined && !disabledF.passes.some((p) => p.startsWith('vsm-')),
    };
  } finally {
    publisher.dispose();
    unwrap(await localHost.renderer.dispose());
  }
}

async function runSplitRenderReceiverWorker(msg) {
  const mods = await loadModules();
  const { render, compat, renderPluginsMod } = mods;
  const port = msg.port;
  let activeMode = 'A';
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.w,
    height: msg.h,
    publicationSource: msg.identity,
    standardProfile: makeProfile(render, 'A'),
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
  }));
  unwrap(await host.initialization);
  const errors = [];
  host.renderer.subscribe((ev) => {
    if (ev.kind === 'error') errors.push(String(ev.error?.message ?? ev.error));
  });

  port.onmessage = async (ev) => {
    try {
      if (ev.data?.kind === 'split-set-mode') {
        activeMode = ev.data.mode;
        unwrap(host.renderer.setProfile(makeProfile(render, ev.data.mode, ev.data.vsmOverrides)));
        port.postMessage({ kind: 'split-mode-ack' });
        return;
      }
      if (ev.data?.kind === 'split-shutdown') {
        unwrap(await host.renderer.dispose());
        port.postMessage({ kind: 'split-disposed' });
        self.postMessage({ ok: true, kind: 'render-worker-closed' });
        return;
      }
      if (ev.data?.kind !== 'split-publication') return;
      const { packet, capture } = ev.data;
      if (host.renderer.requestObservation) {
        unwrap(host.renderer.requestObservation(['final-display']));
      }
      const t0 = performance.now();
      const receipt = unwrap(host.renderer.draw({ publication: packet }));
      const cpuSubmitMs = performance.now() - t0;
      unwrap(await receipt.completed);
      if (receipt.preparationCompleted !== undefined) {
        unwrap(await receipt.preparationCompleted);
      }
      const completedFrameMs = performance.now() - t0;
      let displayBytes = new Uint8Array(0);
      if (receipt.presentation === 'ready' || receipt.observationDomains?.includes('final-display')) {
        const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
        const disp = obs.observations?.find((e) => e.domain === 'final-display');
        if (disp) displayBytes = new Uint8Array(disp.bytes);
      }
      let report;
      let didCapture = false;
      if (capture && receipt.presentation === 'ready' && displayBytes.length > 0) {
        const passes = [...host.host.getExecutedPassNames()];
        const useVsm = activeMode === 'C' || activeMode === 'D';
        const tel = useVsm ? await host.host.readVirtualShadowMapTelemetry() : null;
        didCapture = true;
        report = {
          mode: activeMode,
          passes,
          displayBytes,
          cpuSubmitMs,
          completedFrameMs,
          inspection: structuredClone(host.renderer.inspect()),
          telemetry: tel ? structuredClone(tel) : null,
          errors: [...errors],
        };
      }
      const recycled = compat.renderPublicationTransfers(packet);
      port.postMessage({ kind: 'split-frame-ack', captured: didCapture, report, recycled }, recycled);
    } catch (err) {
      const message = err instanceof Error ? err.stack || err.message : String(err);
      port.postMessage({ kind: 'split-error', message });
      self.postMessage({ ok: false, error: message });
    }
  };
  port.start?.();
  port.postMessage({
    kind: 'split-render-ready',
    capabilities: structuredClone(host.renderer.inspect().capabilities),
  });
}

self.onmessage = async (event) => {
  try {
    const data = event.data;
    if (data.mode === 'engine-worker') {
      const result = await runDedicatedEngineWorker(data);
      self.postMessage({ ok: true, result });
    } else if (data.mode === 'split-engine-worker') {
      const result = await runSplitEnginePublisherWorker(data);
      self.postMessage({ ok: true, result });
    } else if (data.mode === 'split-render-worker') {
      await runSplitRenderReceiverWorker(data);
    }
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    self.postMessage({ ok: false, error: message });
  }
};
`;
  return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
}

function awaitWorkerMessage<T>(worker: Worker, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} timed out after 120s`));
    }, 120_000);
    const onError = (ev: ErrorEvent) => {
      cleanup();
      reject(new Error(`${label} error: ${ev.message}`));
    };
    const onMessage = (
      ev: MessageEvent<{ readonly ok: boolean; readonly result?: T; readonly error?: string }>,
    ) => {
      cleanup();
      if (!ev.data?.ok) {
        reject(new Error(`${label} failed: ${ev.data?.error ?? 'unknown worker failure'}`));
        return;
      }
      resolve(ev.data.result as T);
    };
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('message', onMessage);
    };
    worker.addEventListener('error', onError);
    worker.addEventListener('message', onMessage);
  });
}

function readNaturalHeapBytes(): number | null {
  const perf = performance as Performance & {
    readonly memory?: { readonly usedJSHeapSize?: number };
  };
  return typeof perf.memory?.usedJSHeapSize === 'number' ? perf.memory.usedJSHeapSize : null;
}

interface LocalStepResult {
  readonly pixels: Uint8Array;
  readonly cpuSubmitMs: number;
  readonly completedFrameMs: number;
  readonly tapeBytes: Uint8Array | undefined;
  readonly vsmDiag: ReturnType<
    Awaited<ReturnType<typeof createKernelCompatRenderer>> extends { ok: true; value: infer H }
      ? H extends { renderer: { inspect(): { virtualShadowMap?: infer V } } }
        ? () => V
        : never
      : never
  >;
  readonly vsmTel: Awaited<
    ReturnType<
      Awaited<ReturnType<typeof createKernelCompatRenderer>> extends { ok: true; value: infer H }
        ? H extends { host: { readVirtualShadowMapTelemetry(): infer P } }
          ? () => P
          : never
        : never
    >
  >;
  readonly kernelMemoryBytes: number | null;
}

type StepSingleLocalFn = (
  mode: ShadowVerifyMode,
  vsmOverrides?: NonNullable<Exclude<RenderProfile['virtualShadowMap'], boolean | undefined>>,
  captureTape?: boolean,
) => Promise<LocalStepResult>;

const STAGE3_MODES: readonly ShadowVerifyMode[] = ['A', 'B', 'C', 'D'];
const FAR_WAYPOINT = { name: 'far', eye: [0, 3.6, 5.2] as const, target: [0, 0.0, -2.5] as const };
const PAST_TRUNK_WAYPOINT = {
  name: 'past-trunk',
  eye: [0, 2.3, -0.4] as const,
  target: [0, 0.0, -3.4] as const,
};
const WALK_WAYPOINTS: readonly {
  readonly name: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
}[] = [
  FAR_WAYPOINT,
  { name: 'approach', eye: [0, 2.8, 2.4], target: [0, 0.0, -2.5] },
  PAST_TRUNK_WAYPOINT,
  { name: 'turn-around', eye: [0, 2.6, 2.4], target: [0, 0.0, -2.5] },
  { name: 'return-far', eye: [0, 3.6, 5.2], target: [0, 0.0, -2.5] },
];

function assertWaypointModeTelemetry(
  mode: ShadowVerifyMode,
  waypointName: string,
  res: LocalStepResult,
): void {
  if (mode !== 'C' && mode !== 'D') {
    expect(res.vsmDiag).toBeUndefined();
    return;
  }
  expect(res.vsmDiag?.active).toBe(true);
  expect(res.vsmDiag?.csmFallbackBytes).toBe(0);
  expect(res.vsmDiag?.gpuPassTimingsMs).toBeNull();
  expect(res.vsmDiag?.gpuTimingUnavailableReason).toBe('timestamp-query-not-enabled');
  expect(res.vsmTel?.bidirectionalConsistencyErrors).toBe(0);
  expect(res.vsmTel?.unmappedPixels).toBe(0);
  if (waypointName === FAR_WAYPOINT.name) {
    if (mode === 'C') {
      expect(res.vsmTel?.clusterInputCount).toBe(0);
      expect(res.vsmTel?.regularCasterInputCount).toBeGreaterThan(0);
    } else if (mode === 'D') {
      expect(res.vsmTel?.clusterInputCount).toBeGreaterThan(0);
      expect(res.vsmTel?.clusterOutputCount).toBeGreaterThan(0);
      expect(res.vsmTel?.clusterDuplicatedTriangles).toBeGreaterThan(0);
    }
  }
  if (waypointName === 'return-far') {
    expect(res.vsmTel?.hitPages).toBeGreaterThan(0);
    expect(res.vsmTel?.allocatedPages).toBe(0);
  }
}

async function runWalkWaypointsAcrossModes(
  setCameraPose: (
    eye: readonly [number, number, number],
    target: readonly [number, number, number],
  ) => void,
  stepSingleLocal: StepSingleLocalFn,
): Promise<{
  readonly coldImages: Record<ShadowVerifyMode, Uint8Array>;
  readonly pastTrunkImages: Record<ShadowVerifyMode, Uint8Array>;
  readonly modeTapes: Record<ShadowVerifyMode, Uint8Array>;
  readonly localWalkByMode: Record<string, unknown>;
}> {
  const coldImages: Record<ShadowVerifyMode, Uint8Array> = {
    A: new Uint8Array(0),
    B: new Uint8Array(0),
    C: new Uint8Array(0),
    D: new Uint8Array(0),
  };
  const pastTrunkImages: Record<ShadowVerifyMode, Uint8Array> = {
    A: new Uint8Array(0),
    B: new Uint8Array(0),
    C: new Uint8Array(0),
    D: new Uint8Array(0),
  };
  const modeTapes: Record<ShadowVerifyMode, Uint8Array> = {
    A: new Uint8Array(0),
    B: new Uint8Array(0),
    C: new Uint8Array(0),
    D: new Uint8Array(0),
  };
  const localWalkByMode: Record<string, unknown> = {};

  for (const m of STAGE3_MODES) {
    setCameraPose(FAR_WAYPOINT.eye, FAR_WAYPOINT.target);
    await stepSingleLocal('A');
    const intervals: number[] = [];
    const cpuSubmits: number[] = [];

    for (const [i, wp] of WALK_WAYPOINTS.entries()) {
      setCameraPose(wp.eye, wp.target);
      const res = await stepSingleLocal(m, undefined, i === 0);
      intervals.push(res.completedFrameMs);
      cpuSubmits.push(res.cpuSubmitMs);
      if (i === 0) {
        coldImages[m] = res.pixels;
        modeTapes[m] = res.tapeBytes ?? new Uint8Array(0);
      }
      if (wp.name === 'past-trunk') {
        pastTrunkImages[m] = res.pixels;
      }
      assertWaypointModeTelemetry(m, wp.name, res);
    }
    localWalkByMode[m] = {
      completedIntervals: summarizeIntervals(intervals),
      cpuSubmitIntervals: summarizeIntervals(cpuSubmits),
    };
  }
  return { coldImages, pastTrunkImages, modeTapes, localWalkByMode };
}

async function runWindSwayAndSunScenarios(
  world: World,
  sc: ReturnType<typeof populateCourtyardScene>,
  setCameraPose: (
    eye: readonly [number, number, number],
    target: readonly [number, number, number],
  ) => void,
  stepSingleLocal: StepSingleLocalFn,
): Promise<{
  readonly windStoppedPixels: Uint8Array;
  readonly windSwayMetrics: Record<string, unknown>;
  readonly sunMetrics: Record<string, unknown>;
}> {
  setCameraPose(FAR_WAYPOINT.eye, FAR_WAYPOINT.target);
  await stepSingleLocal('A');
  const restD = await stepSingleLocal('D');
  const steadyBeforeWind = await stepSingleLocal('D');
  expect(steadyBeforeWind.vsmTel?.invalidatedRedrawPages).toBe(0);
  expect(steadyBeforeWind.vsmTel?.activeWindowCount).toBe(0);

  const tightRedraws: number[] = [];
  const tightIntervals: number[] = [];
  for (let f = 1; f <= 4; f++) {
    const dx = Math.sin(f * 1.1) * 0.45;
    unwrapResult(
      world.set(sc.swayBranch, Transform, {
        pos: Float32Array.of(sc.baseBranchPos[0] + dx, sc.baseBranchPos[1], sc.baseBranchPos[2]),
        scale: Float32Array.of(0.026, 0.026, 0.026),
      }),
    );
    const wf = await stepSingleLocal('D');
    tightRedraws.push(wf.vsmTel?.invalidatedRedrawPages ?? 0);
    tightIntervals.push(wf.completedFrameMs);
  }

  const wholeRedraws: number[] = [];
  for (let f = 1; f <= 2; f++) {
    const eps = f * 0.08;
    unwrapResult(
      world.set(sc.trunk, Transform, {
        pos: Float32Array.of(sc.baseTrunkPos[0] + eps, sc.baseTrunkPos[1], sc.baseTrunkPos[2]),
      }),
    );
    unwrapResult(
      world.set(sc.boughLeft, Transform, {
        pos: Float32Array.of(sc.baseLeftPos[0] + eps, sc.baseLeftPos[1], sc.baseLeftPos[2]),
        scale: Float32Array.of(0.032, 0.032, 0.032),
      }),
    );
    unwrapResult(
      world.set(sc.boughRight, Transform, {
        pos: Float32Array.of(sc.baseRightPos[0] + eps, sc.baseRightPos[1], sc.baseRightPos[2]),
        scale: Float32Array.of(0.032, 0.032, 0.032),
      }),
    );
    unwrapResult(
      world.set(sc.canopy, Transform, {
        pos: Float32Array.of(sc.baseCanopyPos[0] + eps, sc.baseCanopyPos[1], sc.baseCanopyPos[2]),
      }),
    );
    const wtf = await stepSingleLocal('D');
    wholeRedraws.push(wtf.vsmTel?.invalidatedRedrawPages ?? 0);
  }

  unwrapResult(world.set(sc.trunk, Transform, { pos: Float32Array.from(sc.baseTrunkPos) }));
  unwrapResult(
    world.set(sc.boughLeft, Transform, {
      pos: Float32Array.from(sc.baseLeftPos),
      scale: Float32Array.of(0.032, 0.032, 0.032),
    }),
  );
  unwrapResult(
    world.set(sc.boughRight, Transform, {
      pos: Float32Array.from(sc.baseRightPos),
      scale: Float32Array.of(0.032, 0.032, 0.032),
    }),
  );
  unwrapResult(
    world.set(sc.swayBranch, Transform, {
      pos: Float32Array.from(sc.baseBranchPos),
      scale: Float32Array.of(0.026, 0.026, 0.026),
    }),
  );
  unwrapResult(world.set(sc.canopy, Transform, { pos: Float32Array.from(sc.baseCanopyPos) }));
  await stepSingleLocal('D');
  const windStoppedSteady = await stepSingleLocal('D');
  expect(windStoppedSteady.vsmTel?.invalidatedRedrawPages).toBe(0);
  const ghostDiff = computeRoiDiff(
    restD.pixels,
    windStoppedSteady.pixels,
    VIEW_W,
    12,
    148,
    28,
    114,
  );
  expect(ghostDiff.meanAbsDiff).toBeLessThan(0.004);

  const meanTight = tightRedraws.reduce((a, b) => a + b, 0) / tightRedraws.length;
  const meanWhole = wholeRedraws.reduce((a, b) => a + b, 0) / wholeRedraws.length;
  expect(meanWhole).toBeGreaterThan(meanTight * 1.5);

  const rotatedSun = normalizeDir([0.28, -0.76, -0.58]);
  unwrapResult(world.set(sc.sun, DirectionalLight, { direction: Float32Array.from(rotatedSun) }));
  const sunRotFrame = await stepSingleLocal('D');
  expect(sunRotFrame.vsmDiag?.invalidationReasons).toContain('light-direction-changed');
  expect(sunRotFrame.vsmTel?.hitPages).toBe(0);
  expect(sunRotFrame.vsmTel?.allocatedPages).toBe(sunRotFrame.vsmTel?.requestedPages);

  setCameraPose([-4.2, 3.2, 1.2], [0.5, 0.0, -2.5]);
  const cutFrame = await stepSingleLocal('D');
  expect(cutFrame.vsmTel?.allocatedPages).toBeGreaterThan(0);
  expect(cutFrame.vsmTel?.bidirectionalConsistencyErrors).toBe(0);

  unwrapResult(
    world.set(sc.sun, DirectionalLight, { direction: Float32Array.from(sc.baseSunDir) }),
  );
  setCameraPose(FAR_WAYPOINT.eye, FAR_WAYPOINT.target);
  await stepSingleLocal('D');

  return {
    windStoppedPixels: windStoppedSteady.pixels,
    windSwayMetrics: {
      tightBranchRedrawPages: tightRedraws,
      tightBranchMeanRedrawPages: meanTight,
      tightBranchIntervals: summarizeIntervals(tightIntervals),
      wholeTreeCounterexampleRedrawPages: wholeRedraws,
      wholeTreeMeanRedrawPages: meanWhole,
      windStopGhostMeanAbsDiff: Number(ghostDiff.meanAbsDiff.toFixed(6)),
    },
    sunMetrics: {
      sunRotateReasons: sunRotFrame.vsmDiag?.invalidationReasons ?? [],
      sunRotateRequestedPages: sunRotFrame.vsmTel?.requestedPages ?? 0,
      sunRotateAllocatedPages: sunRotFrame.vsmTel?.allocatedPages ?? 0,
      cameraCutAllocatedPages: cutFrame.vsmTel?.allocatedPages ?? 0,
    },
  };
}

async function runOverflowDebugAndDisableScenarios(
  coldModeDPixels: Uint8Array,
  stepSingleLocal: StepSingleLocalFn,
  replayHarness: SharedReplayHarness,
): Promise<{
  readonly tinyPoolPixels: Uint8Array;
  readonly debugOverlayPixels: Record<string, Uint8Array>;
  readonly overflowMetrics: Record<string, unknown>;
}> {
  const tinyPoolFrame = await stepSingleLocal('D', {
    maxPhysicalPages: 4,
    maxRasterWindows: 2,
  });
  expect(tinyPoolFrame.vsmTel?.missingPages).toBeGreaterThan(0);
  expect(tinyPoolFrame.vsmTel?.coarseSampledPixels).toBeGreaterThan(0);
  expect(tinyPoolFrame.vsmTel?.unmappedPixels).toBe(0);
  expect(tinyPoolFrame.vsmTel?.outsideClipmapPixels).toBe(0);
  expect(tinyPoolFrame.vsmTel?.vsmSampledPixels).toBe(tinyPoolFrame.vsmTel?.receiverPixels);
  expect(tinyPoolFrame.vsmDiag?.replacementPeakBytes).toBeGreaterThan(
    tinyPoolFrame.vsmDiag?.poolBytes ?? 0,
  );
  const tinyParity = computeRoiDiff(
    coldModeDPixels,
    tinyPoolFrame.pixels,
    VIEW_W,
    12,
    148,
    28,
    114,
  );
  // Outer fallback evaluates the active directional PCF kernel (softer penumbra than sharp near),
  // so 4-page tiny-pool fallback stays within 0.05 meanAbsDiff of full-pool near parity.
  expect(tinyParity.meanAbsDiff).toBeLessThan(0.05);

  const tinyWorklistFrame = await stepSingleLocal('D', {
    maxPhysicalPages: 1024,
    maxRasterWindows: 32,
    maxWindowClusterIndices: 192,
  });
  expect(tinyWorklistFrame.vsmTel?.clusterWindowOverflowCount).toBeGreaterThan(0);

  const recoveredFrame = await stepSingleLocal('D', {
    maxPhysicalPages: 1024,
    maxRasterWindows: 32,
    maxWindowClusterIndices: 32768,
  });
  expect(recoveredFrame.vsmTel?.missingPages).toBe(0);
  expect(recoveredFrame.vsmTel?.clusterWindowOverflowCount).toBe(0);

  const threeLevelLocal = await stepSingleLocal(
    'D',
    {
      clipmapLevels: 3,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      maxPhysicalPages: 1024,
      maxRasterWindows: 64,
    },
    true,
  );
  expect(threeLevelLocal.vsmDiag?.clipmapLevels).toBe(3);
  expect(threeLevelLocal.vsmDiag?.levels.length).toBe(3);
  expect(threeLevelLocal.vsmTel?.clusterInputCount).toBeGreaterThan(0);
  expect(threeLevelLocal.vsmTel?.clusterOutputCount).toBeGreaterThan(0);
  expect(threeLevelLocal.vsmTel?.clusterDuplicatedTriangles).toBeGreaterThan(0);
  expect(threeLevelLocal.vsmTel?.missingPages).toBe(0);
  expect(threeLevelLocal.vsmTel?.unmappedPixels).toBe(0);
  expect(threeLevelLocal.vsmTel?.bidirectionalConsistencyErrors).toBe(0);

  // Open-courtyard dense 16m+32m over-subscription -> async dynamicBudget converges missingPages -> 0
  let dynStep = await stepSingleLocal('D', {
    clipmapLevels: 3,
    firstLevelExtent: 16,
    middleLevelExtent: 32,
    maxPhysicalPages: 1024,
    maxRasterWindows: 64,
    dynamicBudget: { enabled: true },
  });
  expect(dynStep.vsmTel?.missingPages).toBeGreaterThan(0);
  for (let f = 0; f < 6 && (dynStep.vsmTel?.missingPages ?? 1) > 0; f++) {
    dynStep = await stepSingleLocal('D', {
      clipmapLevels: 3,
      firstLevelExtent: 16,
      middleLevelExtent: 32,
      maxPhysicalPages: 1024,
      maxRasterWindows: 64,
      dynamicBudget: { enabled: true },
    });
  }
  expect(dynStep.vsmTel?.missingPages).toBe(0);
  expect(dynStep.vsmDiag?.selectionThresholds.effectiveLodBias).toBeGreaterThan(0);
  expect(dynStep.vsmDiag?.dynamicBudget.transportMode).toBe('pooled-in-frame');
  expect(dynStep.vsmDiag?.dynamicBudget.poolStats?.buffersCreated ?? 0).toBeLessThanOrEqual(4);
  const threeLevelParity = computeRoiDiff(
    coldModeDPixels,
    threeLevelLocal.pixels,
    VIEW_W,
    12,
    148,
    28,
    114,
  );
  expect(threeLevelParity.meanAbsDiff).toBeLessThan(0.02);
  await replayHarness.verify(threeLevelLocal.tapeBytes ?? new Uint8Array(0));

  const debugOverlayPixels: Record<string, Uint8Array> = {};
  for (const dm of [
    'vsm-pages',
    'vsm-slots',
    'vsm-invalidation',
    'vsm-fallback',
    'vsm-wanted-level',
    'vsm-sampled-level',
    'vsm-cross-level-reason',
  ] as const) {
    const dbg = await stepSingleLocal('D', {
      clipmapLevels: 3,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      debugMode: dm,
    });
    debugOverlayPixels[dm] = dbg.pixels;
    expect(measureRoiLuma(dbg.pixels, VIEW_W, 8, 152, 8, 112)).toBeGreaterThan(0.03);
  }

  const disabledAfterD = await stepSingleLocal('A', undefined, true);
  expect(disabledAfterD.vsmDiag).toBeUndefined();
  const disabledPasses = inspectRecordedPasses(disabledAfterD.tapeBytes ?? new Uint8Array(0));
  expect(disabledPasses.labels.some((l) => l.startsWith('vsm-'))).toBe(false);

  return {
    tinyPoolPixels: tinyPoolFrame.pixels,
    debugOverlayPixels,
    overflowMetrics: {
      tinyPoolPages: 4,
      tinyPoolMissingPages: tinyPoolFrame.vsmTel?.missingPages ?? 0,
      tinyPoolParityMeanAbsDiff: Number(tinyParity.meanAbsDiff.toFixed(5)),
      tinyWorklistOverflowWindows: tinyWorklistFrame.vsmTel?.clusterWindowOverflowCount ?? 0,
      replacementPeakBytes: tinyPoolFrame.vsmDiag?.replacementPeakBytes ?? 0,
      recoveredMissingPages: recoveredFrame.vsmTel?.missingPages ?? -1,
    },
  };
}

async function verifyLocalVisualParityAndTapes(
  unshadowedPastTrunkPixels: Uint8Array,
  pastTrunkImages: Record<ShadowVerifyMode, Uint8Array>,
  coldImages: Record<ShadowVerifyMode, Uint8Array>,
  modeTapes: Record<ShadowVerifyMode, Uint8Array>,
  replayHarness: SharedReplayHarness,
): Promise<void> {
  const unshadowedLuma = measureRoiLuma(unshadowedPastTrunkPixels, VIEW_W, 36, 124, 48, 112);
  for (const m of STAGE3_MODES) {
    const luma = measureRoiLuma(pastTrunkImages[m], VIEW_W, 36, 124, 48, 112);
    expect(unshadowedLuma - luma).toBeGreaterThan(0.035);
  }

  const diffAB = computeRoiDiff(coldImages.A, coldImages.B, VIEW_W, 12, 148, 28, 114);
  const diffCA = computeRoiDiff(coldImages.C, coldImages.A, VIEW_W, 12, 148, 28, 114);
  const diffDB = computeRoiDiff(coldImages.D, coldImages.B, VIEW_W, 12, 148, 28, 114);
  const diffDC = computeRoiDiff(coldImages.D, coldImages.C, VIEW_W, 12, 148, 28, 114);
  expect(diffAB.meanAbsDiff).toBeLessThan(0.03);
  expect(diffCA.meanAbsDiff).toBeLessThan(0.035);
  expect(diffDB.meanAbsDiff).toBeLessThan(0.035);
  expect(diffDC.meanAbsDiff).toBeLessThan(0.03);

  for (const m of STAGE3_MODES) {
    const p = inspectRecordedPasses(modeTapes[m]);
    if (m === 'C' || m === 'D') {
      expect(p.labels).toContain('vsm-mark-pages');
      expect(p.labels).toContain('vsm-raster');
      expect(p.labels).toContain('vsm-directional-projection');
    } else {
      expect(p.labels.some((l) => l.startsWith('vsm-'))).toBe(false);
    }
    if (m === 'B' || m === 'D') {
      expect(p.labels).toContain('cluster-lod-select');
    }
    await replayHarness.verify(modeTapes[m]);
  }
}

function assertWorkerSuiteReport(
  workerLabel: string,
  rep: WorkerVsmSuiteReport,
  coldModeDPixels: Uint8Array | undefined,
): void {
  for (const m of STAGE3_MODES) {
    expect(rep.modes[m].errors, `${workerLabel} mode ${m} errors`).toEqual([]);
  }
  expect(rep.modes.C.passes).toContain('vsm-directional-projection');
  expect(rep.modeCClusterInputCount).toBe(0);
  expect(rep.modeCRegularInputCount).toBeGreaterThan(0);
  expect(rep.modes.D.passes).toContain('cluster-lod-select');
  expect(rep.modes.D.passes).toContain('vsm-directional-projection');
  expect(rep.modeDClusterInputCount).toBeGreaterThan(0);
  expect(rep.modeDClusterOutputCount).toBeGreaterThan(0);
  expect(rep.modeDClusterDupTriangles).toBeGreaterThan(0);
  expect(rep.threeLevelClusterInputCount).toBeGreaterThan(0);
  expect(rep.threeLevelClusterOutputCount).toBeGreaterThan(0);
  expect(rep.returnCacheHitPages).toBeGreaterThan(0);
  expect(rep.wholeTreeRedrawPages).toBeGreaterThan(rep.tightBranchRedrawPages);
  expect(rep.windStopGhostDiff).toBeLessThan(0.005);
  expect(rep.tinyPoolMissingPages).toBeGreaterThan(0);
  expect(rep.threeLevelClipmapLevels).toBe(3);
  expect(rep.threeLevelMissingPages).toBe(0);
  expect(rep.threeLevelUnmappedPixels).toBe(0);
  expect(rep.threeLevelParityDiff).toBeLessThan(0.025);
  expect(rep.disableRetiredCleanly).toBe(true);

  const workerDC = computeRoiDiff(
    rep.modes.D.displayBytes,
    rep.modes.C.displayBytes,
    VIEW_W,
    12,
    148,
    28,
    114,
  );
  expect(workerDC.meanAbsDiff).toBeLessThan(0.03);
  if (coldModeDPixels !== undefined && coldModeDPixels.byteLength === VIEW_W * VIEW_H * 4) {
    const localVsWorkerD = computeRoiDiff(
      coldModeDPixels,
      rep.modes.D.displayBytes,
      VIEW_W,
      12,
      148,
      28,
      114,
    );
    expect(localVsWorkerD.meanAbsDiff).toBeLessThan(0.015);
  }
}

async function runDedicatedWorkerSuite(coldModeDPixels: Uint8Array | undefined): Promise<void> {
  const workerBlobUrl = createStage3WorkerBlobUrl(location.origin);
  const engineCanvas = createDomCanvas(VIEW_W, VIEW_H);
  const engineWorker = new Worker(workerBlobUrl, {
    type: 'module',
    name: 'stage3-vsm-engine-worker',
  });
  let engineRes: WorkerVsmSuiteReport;
  try {
    const engineOffscreen = engineCanvas.transferControlToOffscreen();
    const enginePromise = awaitWorkerMessage<WorkerVsmSuiteReport>(
      engineWorker,
      'Stage 3 VSM Dedicated Engine Worker',
    );
    engineWorker.postMessage(
      { mode: 'engine-worker', canvas: engineOffscreen, w: VIEW_W, h: VIEW_H },
      [engineOffscreen],
    );
    engineRes = await enginePromise;
  } finally {
    engineWorker.terminate();
    URL.revokeObjectURL(workerBlobUrl);
    engineCanvas.remove();
  }
  assertWorkerSuiteReport('dedicated-engine-worker', engineRes, coldModeDPixels);
}

async function runSplitWorkerSuite(coldModeDPixels: Uint8Array | undefined): Promise<void> {
  const workerBlobUrl = createStage3WorkerBlobUrl(location.origin);
  const splitCanvas = createDomCanvas(VIEW_W, VIEW_H);
  const splitEngineWorker = new Worker(workerBlobUrl, {
    type: 'module',
    name: 'stage3-vsm-split-publisher',
  });
  const splitRenderWorker = new Worker(workerBlobUrl, {
    type: 'module',
    name: 'stage3-vsm-split-renderer',
  });
  let splitRes: WorkerVsmSuiteReport;
  try {
    const channel = new MessageChannel();
    const splitOffscreen = splitCanvas.transferControlToOffscreen();
    const identity = { source: 'stage3-vsm-split', epoch: 1 };
    const renderClosePromise = awaitWorkerMessage<unknown>(
      splitRenderWorker,
      'Stage 3 VSM Split Render Worker',
    );
    const splitPromise = awaitWorkerMessage<WorkerVsmSuiteReport>(
      splitEngineWorker,
      'Stage 3 VSM Split Publisher Worker',
    );
    splitRenderWorker.postMessage(
      {
        mode: 'split-render-worker',
        canvas: splitOffscreen,
        port: channel.port2,
        identity,
        w: VIEW_W,
        h: VIEW_H,
      },
      [splitOffscreen, channel.port2],
    );
    splitEngineWorker.postMessage(
      { mode: 'split-engine-worker', port: channel.port1, identity, w: VIEW_W, h: VIEW_H },
      [channel.port1],
    );
    splitRes = await splitPromise;
    await renderClosePromise;
  } finally {
    splitEngineWorker.terminate();
    splitRenderWorker.terminate();
    URL.revokeObjectURL(workerBlobUrl);
    splitCanvas.remove();
  }
  assertWorkerSuiteReport('split-render-worker', splitRes, coldModeDPixels);
}

describe('VSM browser parity', () => {
  let sharedColdModeDPixels: Uint8Array | undefined;

  it('verifies local modes and tape replay', { timeout: 180_000 }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);
    const adapter = await navigator.gpu.requestAdapter();
    expect(adapter).not.toBeNull();
    const naturalHeapStartBytes = readNaturalHeapBytes();
    const replayHarness = createSharedFreshReplayHarness();

    const localCanvas = createDomCanvas(VIEW_W, VIEW_H);
    const surface = localCanvas.getContext('webgpu') ?? undefined;
    let recorder: RecorderAttachment | undefined;
    const compatHost = unwrapResult(
      await createKernelCompatRenderer(localCanvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        renderBackend: 'webgpu',
        width: VIEW_W,
        height: VIEW_H,
        standardProfile: createStage3Profile('A'),
        bundler: { shaderManifestUrl: SHADER_MANIFEST_URL },
        gpuDeviceObserver: {
          async deviceCreated(device: GPUDevice) {
            recorder = unwrapResult(
              await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface }),
            );
          },
          frameSubmitted: () => void recorder?.frameBoundary(),
        },
      }),
    );
    unwrapResult(await compatHost.initialization);
    if (recorder === undefined) throw new Error('Kernel did not expose GPUDevice to observer');

    const localErrors: unknown[] = [];
    compatHost.renderer.subscribe((event) => {
      if (event.kind === 'error') localErrors.push(event.error);
    });

    const world = new World({ assets: compatHost.assets });
    const sc = populateCourtyardScene(world, compatHost.assets);
    const lease = unwrapResult(compatHost.renderer.attach(world));

    const setCameraPose = (
      eye: readonly [number, number, number],
      target: readonly [number, number, number],
    ) => {
      unwrapResult(
        world.set(sc.cam, Transform, {
          pos: Float32Array.from(eye),
          quat: lookAtQuat(eye, target),
        }),
      );
    };

    const stepSingleLocal: StepSingleLocalFn = async (mode, vsmOverrides, captureTape = false) => {
      unwrapResult(compatHost.renderer.setProfile(createStage3Profile(mode, vsmOverrides)));
      if (compatHost.renderer.requestObservation) {
        unwrapResult(compatHost.renderer.requestObservation(['final-display']));
      }
      const pending = captureTape && recorder ? recorder.captureFrame() : undefined;
      if (pending && recorder) unwrapResult(await recorder.frameBoundary());
      const t0 = performance.now();
      unwrapResult(world.update(1 / 60));
      unwrapResult(propagateTransforms(world));
      const receipt = unwrapResult(compatHost.renderer.draw({ source: lease }));
      const cpuSubmitMs = performance.now() - t0;
      unwrapResult(await receipt.completed);
      if (receipt.preparationCompleted !== undefined) {
        unwrapResult(await receipt.preparationCompleted);
      }
      const completedFrameMs = performance.now() - t0;
      const tapeBytes = pending ? new Uint8Array(unwrapResult(await pending).bytes) : undefined;
      const obs = unwrapResult(
        await compatHost.renderer.observe(receipt, { include: ['final-display'] }),
      );
      const disp = obs.observations?.find((e) => e.domain === 'final-display');
      if (!disp) throw new Error(`Missing final-display for mode ${mode}`);
      const vsmTel =
        mode === 'C' || mode === 'D'
          ? await compatHost.host.readVirtualShadowMapTelemetry()
          : undefined;
      const inspection = structuredClone(compatHost.renderer.inspect());
      return {
        pixels: new Uint8Array(disp.bytes),
        cpuSubmitMs,
        completedFrameMs,
        tapeBytes,
        vsmDiag: inspection.virtualShadowMap,
        vsmTel,
        kernelMemoryBytes: inspection.deviceMemory?.kernelBytes ?? null,
      };
    };

    let walkOut: Awaited<ReturnType<typeof runWalkWaypointsAcrossModes>>;
    let unshadowedPastTrunkPixels = new Uint8Array(0);
    let windOut: Awaited<ReturnType<typeof runWindSwayAndSunScenarios>>;
    let ovfOut: Awaited<ReturnType<typeof runOverflowDebugAndDisableScenarios>>;

    try {
      for (let w = 0; w < 3; w++) {
        unwrapResult(world.update(1 / 60));
        unwrapResult(propagateTransforms(world));
        await drawReadyFrame(compatHost.renderer, { source: lease }, ['final-display']);
      }
      unwrapResult(compatHost.renderer.setProfile(createStage3Profile('B')));
      unwrapResult(world.update(1 / 60));
      unwrapResult(propagateTransforms(world));
      await drawReadyFrame(compatHost.renderer, { source: lease }, ['final-display']);
      await stepSingleLocal('A');

      walkOut = await runWalkWaypointsAcrossModes(setCameraPose, stepSingleLocal);
      sharedColdModeDPixels = walkOut.coldImages.D;

      setCameraPose(PAST_TRUNK_WAYPOINT.eye, PAST_TRUNK_WAYPOINT.target);
      unwrapResult(world.set(sc.sun, DirectionalLight, { castShadow: false }));
      unshadowedPastTrunkPixels = (await stepSingleLocal('A')).pixels;
      unwrapResult(world.set(sc.sun, DirectionalLight, { castShadow: true }));

      windOut = await runWindSwayAndSunScenarios(world, sc, setCameraPose, stepSingleLocal);
      ovfOut = await runOverflowDebugAndDisableScenarios(
        walkOut.coldImages.D,
        stepSingleLocal,
        replayHarness,
      );

      expect(localErrors).toEqual([]);
      lease.dispose();
      await verifyLocalVisualParityAndTapes(
        unshadowedPastTrunkPixels,
        walkOut.pastTrunkImages,
        walkOut.coldImages,
        walkOut.modeTapes,
        replayHarness,
      );
    } finally {
      replayHarness.dispose();
      unwrapResult(await compatHost.renderer.dispose());
      unwrapResult(await recorder.dispose());
      localCanvas.remove();
    }

    const naturalHeapEndBytes = readNaturalHeapBytes();
    expect(Object.keys(walkOut.localWalkByMode)).toEqual(['A', 'B', 'C', 'D']);
    expect(Object.keys(ovfOut.debugOverlayPixels).length).toBe(7);
    expect(windOut.windStoppedPixels.byteLength).toBe(VIEW_W * VIEW_H * 4);
    expect(ovfOut.tinyPoolPixels.byteLength).toBe(VIEW_W * VIEW_H * 4);
    expect(Object.keys(ovfOut.overflowMetrics)).toContain('recoveredMissingPages');
    expect(naturalHeapStartBytes === null || naturalHeapEndBytes !== null).toBe(true);
  });

  it('verifies dedicated engine worker', { timeout: 180_000 }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);
    await runDedicatedWorkerSuite(sharedColdModeDPixels);
  });

  it('verifies split render worker', { timeout: 180_000 }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);
    await runSplitWorkerSuite(sharedColdModeDPixels);
  });
});

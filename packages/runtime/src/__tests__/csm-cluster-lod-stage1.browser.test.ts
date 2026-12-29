import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
/// <reference types="@webgpu/types" />

// Stage 1 Real WebGPU Chromium Browser (Local + Dedicated Engine Worker + Split Render Worker)
// matched Mode A (Regular discrete LOD + CSM) vs Mode B (GPU-Driven Cluster LOD + CSM) verification
// with v7 .rhitape capture & fresh-device replay.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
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
import type { MeshAsset, TextureAsset } from '@forgeax/engine-types';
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

function createStage1Profile(
  clusterLod:
    | false
    | {
        readonly enabled: true;
        readonly targetPixelsPerEdge?: number;
        readonly shadowTargetPixelsPerEdge?: number;
      },
): RenderProfile {
  return {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    ...(clusterLod === false ? { clusterLod: false } : { clusterLod }),
  };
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
  const fine = createCurvedIrregularBridgeMesh({ spanSegments: 64, crossSegments: 10 });
  const mid = createCurvedIrregularBridgeMesh({ spanSegments: 28, crossSegments: 8 });
  const coarse = createCurvedIrregularBridgeMesh({ spanSegments: 16, crossSegments: 6 });
  const built = unwrapResult(
    buildClusterLod(fine, { targetClusterTriangles: 32, maxClusterTriangles: 64 }),
  );
  cachedBoughPayload = { fine, mid, coarse, clusterBytes: built.bytes };
  return cachedBoughPayload;
}

function createLeafCutoutBytes(): Uint8Array {
  const dim = 16;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const isLeaf = Math.abs((x % 4) - 1.5) + Math.abs((y % 4) - 1.5) <= 1.8;
      bytes[off] = 62;
      bytes[off + 1] = 128;
      bytes[off + 2] = 48;
      bytes[off + 3] = isLeaf ? 255 : 0;
    }
  }
  return bytes;
}

function populateStage1Scene(world: World, assets: AssetRegistry) {
  const bough = getBoughPayload();
  const midHandle = unwrapResult(assets.create(bough.mid));
  const coarseHandle = unwrapResult(assets.create(bough.coarse));
  const boughHandle = unwrapResult(
    assets.create({
      ...bough.fine,
      clusterLod: bough.clusterBytes,
      lods: [
        { screenSize: 0.35, mesh: midHandle },
        { screenSize: 0.12, mesh: coarseHandle },
      ],
    } satisfies MeshAsset),
  );

  const canopyFine = unwrapResult(createSphereGeometry(1.5, 22, 16));
  const canopyBuilt = unwrapResult(
    buildClusterLod(canopyFine, { targetClusterTriangles: 48, maxClusterTriangles: 64 }),
  );
  const canopyCoarse = unwrapResult(assets.create(unwrapResult(createSphereGeometry(1.5, 12, 10))));
  const canopyHandle = unwrapResult(
    assets.create({
      ...canopyFine,
      clusterLod: canopyBuilt.bytes,
      lods: [{ screenSize: 0.2, mesh: canopyCoarse }],
    } satisfies MeshAsset),
  );

  const pavementHandle = unwrapResult(assets.create(unwrapResult(createBoxGeometry(40, 0.4, 40))));
  const wallHandle = unwrapResult(assets.create(unwrapResult(createBoxGeometry(6.0, 3.2, 0.5))));

  const stoneMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.76, 0.75, 0.72, 1], roughness: 0.88, metallic: 0 }),
    ),
  );
  const barkMat = unwrapResult(
    assets.create(
      Materials.standard({
        baseColor: [0.42, 0.29, 0.19, 1],
        roughness: 0.82,
        metallic: 0,
        doubleSided: true,
      }),
    ),
  );
  const leafTex = unwrapResult(
    assets.create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 16, height: 16 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: createLeafCutoutBytes(),
    } satisfies TextureAsset),
  );
  const leafMat = unwrapResult(
    assets.create(
      Materials.standard({
        baseColor: [0.75, 0.9, 0.65, 1],
        baseColorTexture: { texture: leafTex },
        alphaCutoff: 0.45,
        roughness: 0.68,
        metallic: 0,
        doubleSided: true,
      }),
    ),
  );

  const camPos: readonly [number, number, number] = [0, 2.4, 2.0];
  const camTarget: readonly [number, number, number] = [0, 0.2, -3.5];
  unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(camPos), quat: lookAtQuat(camPos, camTarget) },
      },
      {
        component: Camera,
        data: {
          fov: (55 * Math.PI) / 180,
          aspect: VIEW_W / VIEW_H,
          near: 0.2,
          far: 120,
          antialias: 0,
          bloom: 0,
        },
      },
    ),
  );

  const rawSun = [0.0, -0.58, -0.8146] as const;
  const sunLen = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
  const sunDir = [rawSun[0] / sunLen, rawSun[1] / sunLen, rawSun[2] / sunLen] as const;
  const sunEntity = unwrapResult(
    world.spawn({
      component: DirectionalLight,
      data: {
        direction: Float32Array.from(sunDir),
        color: new Float32Array([1.0, 0.98, 0.94]),
        intensity: 4.0,
        castShadow: true,
        cascadeCount: 2,
        mapSize: 1024,
        shadowDistance: 12,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    }),
  );

  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [0, -0.2, -2] } },
      { component: MeshFilter, data: { assetHandle: pavementHandle } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [-6.5, 1.4, -7.5] } },
      { component: MeshFilter, data: { assetHandle: wallHandle } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
    ),
  );

  const behindTreePos = [1.45, 3.5, 3.5] as const;
  const swayBranchEntity = unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: {
          pos: [behindTreePos[0], behindTreePos[1], behindTreePos[2]],
          scale: [0.025, 0.025, 0.025],
        },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: {
          pos: [behindTreePos[0], behindTreePos[1] + 0.3, behindTreePos[2]],
          scale: [0.75, 0.75, 0.75],
        },
      },
      { component: MeshFilter, data: { assetHandle: canopyHandle } },
      { component: MeshRenderer, data: { materials: [leafMat] } },
    ),
  );

  unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: {
          pos: [-1.45 - 52 * sunDir[0], -52 * sunDir[1], -1.6 - 52 * sunDir[2]],
          scale: [0.028, 0.028, 0.028],
        },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
    ),
  );

  return { sunEntity, swayBranchEntity, behindTreePos };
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

function computeMeanAbsDiff(
  a: Uint8Array,
  b: Uint8Array,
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
        (Math.abs((a[idx] ?? 0) - (b[idx] ?? 0)) +
          Math.abs((a[idx + 1] ?? 0) - (b[idx + 1] ?? 0)) +
          Math.abs((a[idx + 2] ?? 0) - (b[idx + 2] ?? 0))) /
        (3 * 255);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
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

async function verifyTapeReplaysOnFreshWebGpuDevice(tapeBytes: Uint8Array): Promise<void> {
  const tape = unwrapResult(decodeTape(tapeBytes));
  const model = buildFrameModel(tape);
  const backend = unwrapResult(await requestReplayBackend(tape, navigator.gpu));
  const gpuErrors: string[] = [];
  backend.gpuDevice.addEventListener('uncapturederror', (event) => {
    gpuErrors.push(event.error.message);
  });
  const replay = unwrapResult(await openReplay(tape, backend));
  try {
    const lastWork = model.works[model.works.length - 1];
    if (lastWork === undefined) throw new Error('Empty recorded frame');
    unwrapResult(await replay.inspectWork(lastWork.workIndex, ['pixels']));
    expect(gpuErrors).toEqual([]);
  } finally {
    unwrapResult(await replay.dispose());
    backend.gpuDevice.destroy();
  }
}

interface WorkerStage1ModeReport {
  readonly inspection: RenderInspection;
  readonly passes: readonly {
    readonly passIndex: number;
    readonly kind: string;
    readonly label: string | null;
  }[];
  readonly displayBytes: Uint8Array;
  readonly cpuFrameMs: number;
  readonly errors: readonly string[];
}

function createStage1WorkerBlobUrl(origin: string): string {
  const source = `
globalThis.__vitest_browser_runner__ ??= { wrapDynamicImport: (fn) => fn() };
const ORIGIN = ${JSON.stringify(origin)};

function unwrap(res) {
  if (!res || !res.ok) throw (res ? res.error : new Error('Empty result'));
  return res.value;
}

function lookAtQuat(eye, target) {
  let fx = eye[0] - target[0];
  let fy = eye[1] - target[1];
  let fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  let rx = fz, ry = 0, rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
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

async function loadModules() {
  const [ecs, geom, render, rhiDebug, scene, compat, readyMod, clImport, renderPluginsMod] = await Promise.all([
    import(ORIGIN + '/packages/ecs/dist/index.mjs'),
    import(ORIGIN + '/packages/geometry/dist/index.mjs'),
    import(ORIGIN + '/packages/render/src/index.ts'),
    import(ORIGIN + '/packages/rhi-debug/src/index.ts'),
    import(ORIGIN + '/packages/scene/dist/index.mjs'),
    import(ORIGIN + '/packages/runtime/src/index.ts'),
    import(ORIGIN + '/scripts/test/ready-render-frame.mjs'),
    import(ORIGIN + '/packages/import/src/cluster-lod/index.ts'),
    import(ORIGIN + '/packages/render-kernel/src/plugins/standard-3d-browser.ts'),
  ]);
  return { ecs, geom, render, rhiDebug, scene, compat, readyMod, clImport, renderPluginsMod };
}

function buildLeafBytes() {
  const dim = 16;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const isLeaf = Math.abs((x % 4) - 1.5) + Math.abs((y % 4) - 1.5) <= 1.8;
      bytes[off] = 62; bytes[off + 1] = 128; bytes[off + 2] = 48;
      bytes[off + 3] = isLeaf ? 255 : 0;
    }
  }
  return bytes;
}

function buildScene(world, assets, mods, w, h) {
  const { geom, render, scene, clImport } = mods;
  const fine = clImport.createCurvedIrregularBridgeMesh({ spanSegments: 64, crossSegments: 10 });
  const mid = unwrap(assets.create(clImport.createCurvedIrregularBridgeMesh({ spanSegments: 28, crossSegments: 8 })));
  const coarse = unwrap(assets.create(clImport.createCurvedIrregularBridgeMesh({ spanSegments: 16, crossSegments: 6 })));
  const built = unwrap(clImport.buildClusterLod(fine, { targetClusterTriangles: 32, maxClusterTriangles: 64 }));
  const boughHandle = unwrap(assets.create({
    ...fine,
    clusterLod: built.bytes,
    lods: [{ screenSize: 0.35, mesh: mid }, { screenSize: 0.12, mesh: coarse }],
  }));

  const canopyFine = unwrap(geom.createSphereGeometry(1.5, 22, 16));
  const canopyBuilt = unwrap(clImport.buildClusterLod(canopyFine, { targetClusterTriangles: 48, maxClusterTriangles: 64 }));
  const canopyCoarse = unwrap(assets.create(unwrap(geom.createSphereGeometry(1.5, 12, 10))));
  const canopyHandle = unwrap(assets.create({
    ...canopyFine,
    clusterLod: canopyBuilt.bytes,
    lods: [{ screenSize: 0.2, mesh: canopyCoarse }],
  }));

  const pavementHandle = unwrap(assets.create(unwrap(geom.createBoxGeometry(40, 0.4, 40))));
  const wallHandle = unwrap(assets.create(unwrap(geom.createBoxGeometry(6.0, 3.2, 0.5))));
  const stoneMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.76, 0.75, 0.72, 1], roughness: 0.88, metallic: 0 })));
  const barkMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.42, 0.29, 0.19, 1], roughness: 0.82, metallic: 0, doubleSided: true })));
  const leafTex = unwrap(assets.create({
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 16, height: 16 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: buildLeafBytes(),
  }));
  const leafMat = unwrap(assets.create(render.Materials.standard({
    baseColor: [0.75, 0.9, 0.65, 1],
    baseColorTexture: { texture: leafTex },
    alphaCutoff: 0.45,
    roughness: 0.68,
    metallic: 0,
    doubleSided: true,
  })));

  const camPos = [0, 2.4, 2.0];
  const camTarget = [0, 0.2, -3.5];
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: Float32Array.from(camPos), quat: lookAtQuat(camPos, camTarget) } },
    { component: render.Camera, data: { fov: (55 * Math.PI) / 180, aspect: w / h, near: 0.2, far: 120, antialias: 0, bloom: 0 } },
  ));
  const rawSun = [0.0, -0.58, -0.8146];
  const sl = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
  const sunDir = [rawSun[0] / sl, rawSun[1] / sl, rawSun[2] / sl];
  const sunEntity = unwrap(world.spawn({
    component: render.DirectionalLight,
    data: {
      direction: Float32Array.from(sunDir),
      color: new Float32Array([1.0, 0.98, 0.94]),
      intensity: 4.0,
      castShadow: true,
      cascadeCount: 2,
      mapSize: 1024,
      shadowDistance: 12,
      shadowFilter: render.DirectionalShadowFilterValue.pcf3,
    },
  }));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, -0.2, -2] } },
    { component: render.MeshFilter, data: { assetHandle: pavementHandle } },
    { component: render.MeshRenderer, data: { materials: [stoneMat] } },
    { component: render.ShadowParticipation, data: { cast: false, receive: true } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [-6.5, 1.4, -7.5] } },
    { component: render.MeshFilter, data: { assetHandle: wallHandle } },
    { component: render.MeshRenderer, data: { materials: [stoneMat] } },
  ));
  const swayEntity = unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [1.45, 3.5, 3.5], scale: [0.025, 0.025, 0.025] } },
    { component: render.MeshFilter, data: { assetHandle: boughHandle } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [1.45, 3.8, 3.5], scale: [0.75, 0.75, 0.75] } },
    { component: render.MeshFilter, data: { assetHandle: canopyHandle } },
    { component: render.MeshRenderer, data: { materials: [leafMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [-1.45 - 52 * sunDir[0], -52 * sunDir[1], -1.6 - 52 * sunDir[2]], scale: [0.028, 0.028, 0.028] } },
    { component: render.MeshFilter, data: { assetHandle: boughHandle } },
    { component: render.MeshRenderer, data: { materials: [barkMat] } },
  ));
  return { sunEntity, swayEntity };
}

function makeProfile(render, clusterEnabled) {
  return {
    ...render.DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    clusterLod: clusterEnabled
      ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 0.35 }
      : false,
  };
}

async function runDedicatedEngineWorker(msg) {
  const mods = await loadModules();
  const { ecs, render, rhiDebug, scene, compat, readyMod, renderPluginsMod } = mods;
  const surface = msg.canvas.getContext('webgpu') ?? undefined;
  let recorder;
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.w,
    height: msg.h,
    standardProfile: makeProfile(render, false),
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
    gpuDeviceObserver: {
      async deviceCreated(device) {
        recorder = unwrap(await rhiDebug.attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface }));
      },
      frameSubmitted: () => void recorder?.frameBoundary(),
    },
  }));
  unwrap(await host.initialization);
  const errors = [];
  host.renderer.subscribe((ev) => {
    if (ev.kind === 'error') errors.push(String(ev.error?.message ?? ev.error));
  });
  const world = new ecs.World({ assets: host.assets });
  const { swayEntity } = buildScene(world, host.assets, mods, msg.w, msg.h);
  const lease = unwrap(host.renderer.attach(world));

  const captureMode = async (clusterEnabled, swayOffset) => {
    unwrap(host.renderer.setProfile(makeProfile(render, clusterEnabled)));
    unwrap(world.set(swayEntity, scene.Transform, {
      pos: [1.45 + swayOffset, 3.5, 3.5],
      scale: [0.025, 0.025, 0.025],
    }));
    const pending = recorder.captureFrame();
    unwrap(await recorder.frameBoundary());
    const t0 = performance.now();
    unwrap(world.update(1 / 60));
    unwrap(scene.propagateTransforms(world));
    const receipt = await readyMod.drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    const cpuFrameMs = performance.now() - t0;
    const captured = unwrap(await pending);
    const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
    const disp = obs.observations?.find((e) => e.domain === 'final-display');
    const passes = rhiDebug.summarizePasses(rhiDebug.buildFrameModel(unwrap(rhiDebug.decodeTape(captured.bytes))));
    return {
      inspection: structuredClone(host.renderer.inspect()),
      passes: passes.map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label })),
      displayBytes: disp ? new Uint8Array(disp.bytes) : new Uint8Array(0),
      cpuFrameMs,
      errors: [...errors],
    };
  };

  try {
    for (let i = 0; i < 3; i++) {
      unwrap(world.update(1 / 60));
      unwrap(scene.propagateTransforms(world));
      await readyMod.drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    }
    const modeA = await captureMode(false, 0.01);
    const modeB = await captureMode(true, 0.0);
    lease.dispose();
    return { modeA, modeB };
  } finally {
    unwrap(await host.renderer.dispose());
    if (recorder) unwrap(await recorder.dispose());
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
  const { swayEntity } = buildScene(world, localHost.assets, mods, msg.w, msg.h);
  const publisher = compat.createRenderPublisher(world, localHost.assets, msg.identity, ready.capabilities);
  try {
    const stepPub = async (capture, clusterEnabled, frameIdx) => {
      if (clusterEnabled !== undefined) {
        port.postMessage({ kind: 'split-set-mode', clusterEnabled });
        await waitRenderMsg('split-mode-ack');
      }
      unwrap(world.set(swayEntity, scene.Transform, {
        pos: [1.45 + frameIdx * 0.001, 3.5, 3.5],
        scale: [0.025, 0.025, 0.025],
      }));
      unwrap(world.update(1 / 60));
      unwrap(scene.propagateTransforms(world));
      const candidate = unwrap(publisher.prepare((frameIdx + 1) / 60));
      const transfers = compat.renderPublicationTransfers(candidate.message);
      const packet = candidate.message;
      candidate.accept();
      const ackPromise = waitRenderMsg('split-frame-ack');
      port.postMessage({ kind: 'split-publication', packet, capture }, transfers);
      const ack = await ackPromise;
      unwrap(publisher.recycle(packet.revision, ack.recycled));
      return ack;
    };

    for (let f = 0; f < 4; f++) await stepPub(false, f === 0 ? false : undefined, f);
    let modeA;
    for (let f = 4; f < 10; f++) {
      const ack = await stepPub(true, f === 4 ? false : undefined, f);
      if (ack.captured) { modeA = ack.report; break; }
    }
    let modeB;
    for (let f = 10; f < 18; f++) {
      const ack = await stepPub(true, f === 10 ? true : undefined, f);
      if (ack.captured) { modeB = ack.report; break; }
    }
    port.postMessage({ kind: 'split-shutdown' });
    await waitRenderMsg('split-disposed');
    return { modeA, modeB };
  } finally {
    publisher.dispose();
    unwrap(await localHost.renderer.dispose());
  }
}

async function runSplitRenderReceiverWorker(msg) {
  const mods = await loadModules();
  const { render, rhiDebug, compat, renderPluginsMod } = mods;
  const port = msg.port;
  const surface = msg.canvas.getContext('webgpu') ?? undefined;
  let recorder;
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.w,
    height: msg.h,
    publicationSource: msg.identity,
    standardProfile: makeProfile(render, false),
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
    gpuDeviceObserver: {
      async deviceCreated(device) {
        recorder = unwrap(await rhiDebug.attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface }));
      },
      frameSubmitted: () => void recorder?.frameBoundary(),
    },
  }));
  unwrap(await host.initialization);
  const errors = [];
  host.renderer.subscribe((ev) => {
    if (ev.kind === 'error') errors.push(String(ev.error?.message ?? ev.error));
  });

  port.onmessage = async (ev) => {
    try {
      if (ev.data?.kind === 'split-set-mode') {
        unwrap(host.renderer.setProfile(makeProfile(render, ev.data.clusterEnabled)));
        port.postMessage({ kind: 'split-mode-ack' });
        return;
      }
      if (ev.data?.kind === 'split-shutdown') {
        unwrap(await host.renderer.dispose());
        if (recorder) unwrap(await recorder.dispose());
        port.postMessage({ kind: 'split-disposed' });
        self.postMessage({ ok: true, kind: 'render-worker-closed' });
        return;
      }
      if (ev.data?.kind !== 'split-publication') return;
      const { packet, capture } = ev.data;
      if (host.renderer.requestObservation) {
        unwrap(host.renderer.requestObservation(['final-display']));
      }
      let pending;
      if (capture) {
        pending = recorder.captureFrame();
        unwrap(await recorder.frameBoundary());
      }
      const t0 = performance.now();
      const receipt = unwrap(host.renderer.draw({ publication: packet }));
      unwrap(await receipt.completed);
      if (receipt.preparationCompleted !== undefined) {
        unwrap(await receipt.preparationCompleted);
      }
      const cpuFrameMs = performance.now() - t0;
      let displayBytes = new Uint8Array(0);
      if (receipt.presentation === 'ready' || receipt.observationDomains?.includes('final-display')) {
        const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
        const disp = obs.observations?.find((e) => e.domain === 'final-display');
        if (disp) displayBytes = new Uint8Array(disp.bytes);
      }
      let report;
      let didCapture = false;
      if (pending !== undefined) {
        const tapeBytes = new Uint8Array(unwrap(await pending).bytes);
        if (receipt.presentation === 'ready' && displayBytes.length > 0) {
          const passes = rhiDebug
            .summarizePasses(rhiDebug.buildFrameModel(unwrap(rhiDebug.decodeTape(tapeBytes))))
            .map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label }));
          didCapture = true;
          report = {
            inspection: structuredClone(host.renderer.inspect()),
            passes,
            displayBytes,
            cpuFrameMs,
            errors: [...errors],
          };
        }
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
      reject(new Error(`${label} timed out after 60s`));
    }, 60_000);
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

describe('Stage 1 CSM + GPU-Driven Cluster LOD Light-Space Selection [Browser Local + Worker]', () => {
  it('matches Mode A (Regular LOD + CSM) vs Mode B (Cluster LOD + CSM) across Local, Dedicated Engine Worker, and Split Render Worker with v7 .rhitape verification', {
    timeout: 120_000,
  }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);

    const adapter = await navigator.gpu.requestAdapter();
    const adapterInfo = adapter?.info
      ? {
          vendor: adapter.info.vendor,
          architecture: adapter.info.architecture,
          device: adapter.info.device,
          description: adapter.info.description,
          isFallbackAdapter: (adapter.info as { readonly isFallbackAdapter?: boolean })
            .isFallbackAdapter,
        }
      : null;

    // 1. Local Main-Thread WebGPU Mode A vs Mode B + Sun-Shadow-Off Negative Control
    const localCanvas = createDomCanvas(VIEW_W, VIEW_H);
    const surface = localCanvas.getContext('webgpu') ?? undefined;
    let recorder: RecorderAttachment | undefined;
    const host = unwrapResult(
      await createKernelCompatRenderer(localCanvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        renderBackend: 'webgpu',
        width: VIEW_W,
        height: VIEW_H,
        standardProfile: createStage1Profile(false),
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
    unwrapResult(await host.initialization);
    if (recorder === undefined) throw new Error('Kernel did not expose GPUDevice to observer');

    const localErrors: unknown[] = [];
    host.renderer.subscribe((event) => {
      if (event.kind === 'error') localErrors.push(event.error);
    });

    const world = new World({ assets: host.assets });
    const { sunEntity, swayBranchEntity, behindTreePos } = populateStage1Scene(world, host.assets);
    const lease = unwrapResult(host.renderer.attach(world));

    const stepLocal = async () => {
      unwrapResult(world.update(1 / 60));
      unwrapResult(propagateTransforms(world));
      return drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    };

    let localPixelsA = new Uint8Array(0);
    let localPixelsB = new Uint8Array(0);
    let localPixelsUnshadowed = new Uint8Array(0);
    let localTapeA = new Uint8Array(0);
    let localTapeB = new Uint8Array(0);
    let localDiagB: RenderInspection['clusterLod'] | undefined;
    let localCpuMsA = 0;
    let localCpuMsB = 0;

    try {
      for (let warm = 0; warm < 3; warm++) await stepLocal();

      unwrapResult(
        world.set(swayBranchEntity, Transform, {
          pos: [behindTreePos[0] + 0.01, behindTreePos[1], behindTreePos[2]],
          scale: [0.025, 0.025, 0.025],
        }),
      );
      const pendingA = recorder.captureFrame();
      unwrapResult(await recorder.frameBoundary());
      const tA0 = performance.now();
      const recA = await stepLocal();
      localCpuMsA = performance.now() - tA0;
      localTapeA = new Uint8Array(unwrapResult(await pendingA).bytes);
      const obsA = unwrapResult(await host.renderer.observe(recA, { include: ['final-display'] }));
      const dispA = obsA.observations?.find((e) => e.domain === 'final-display');
      if (!dispA) throw new Error('Missing Mode A final-display');
      localPixelsA = new Uint8Array(dispA.bytes);

      unwrapResult(
        host.renderer.setProfile(
          createStage1Profile({
            enabled: true,
            targetPixelsPerEdge: 1.5,
            shadowTargetPixelsPerEdge: 0.35,
          }),
        ),
      );
      unwrapResult(
        world.set(swayBranchEntity, Transform, {
          pos: [behindTreePos[0], behindTreePos[1], behindTreePos[2]],
          scale: [0.025, 0.025, 0.025],
        }),
      );
      const pendingB = recorder.captureFrame();
      unwrapResult(await recorder.frameBoundary());
      const tB0 = performance.now();
      const recB = await stepLocal();
      localCpuMsB = performance.now() - tB0;
      localTapeB = new Uint8Array(unwrapResult(await pendingB).bytes);
      const obsB = unwrapResult(await host.renderer.observe(recB, { include: ['final-display'] }));
      const dispB = obsB.observations?.find((e) => e.domain === 'final-display');
      if (!dispB) throw new Error('Missing Mode B final-display');
      localPixelsB = new Uint8Array(dispB.bytes);
      localDiagB = structuredClone(host.renderer.inspect().clusterLod);

      unwrapResult(world.set(sunEntity, DirectionalLight, { castShadow: false }));
      const recLit = await stepLocal();
      const obsLit = unwrapResult(
        await host.renderer.observe(recLit, { include: ['final-display'] }),
      );
      const dispLit = obsLit.observations?.find((e) => e.domain === 'final-display');
      if (!dispLit) throw new Error('Missing negative-control final-display');
      localPixelsUnshadowed = new Uint8Array(dispLit.bytes);

      expect(localErrors).toEqual([]);
      lease.dispose();
    } finally {
      unwrapResult(await host.renderer.dispose());
      unwrapResult(await recorder.dispose());
      localCanvas.remove();
    }

    const passesA = inspectRecordedPasses(localTapeA);
    const passesB = inspectRecordedPasses(localTapeB);
    expect(passesA.labels).not.toContain('cluster-lod-select');
    expect(passesB.labels).toContain('cluster-lod-select');
    expect(passesB.labels.some((l) => l.startsWith('standard-shadow-csm-'))).toBe(true);
    await verifyTapeReplaysOnFreshWebGpuDevice(localTapeA);
    await verifyTapeReplaysOnFreshWebGpuDevice(localTapeB);

    expect(localDiagB?.active).toBe(true);
    const localMainDiag = localDiagB?.views.find((v) => v.view === 'main');
    const localCsm0Diag = localDiagB?.views.find((v) => v.view === 'csm-0');
    expect(localMainDiag?.admittedInstances ?? 0).toBe(0);
    expect(localCsm0Diag?.admittedInstances).toBe(2);

    const leftLit = measureRoiLuma(localPixelsUnshadowed, VIEW_W, 16, 72, 46, 108);
    const leftLocalA = measureRoiLuma(localPixelsA, VIEW_W, 16, 72, 46, 108);
    const leftLocalB = measureRoiLuma(localPixelsB, VIEW_W, 16, 72, 46, 108);
    expect(leftLit - leftLocalA).toBeGreaterThan(0.04);
    expect(leftLit - leftLocalB).toBeGreaterThan(0.04);
    expect(Math.abs(leftLocalA - leftLocalB)).toBeLessThan(0.03);

    const rightLit = measureRoiLuma(localPixelsUnshadowed, VIEW_W, 88, 148, 46, 108);
    const rightLocalA = measureRoiLuma(localPixelsA, VIEW_W, 88, 148, 46, 108);
    const rightLocalB = measureRoiLuma(localPixelsB, VIEW_W, 88, 148, 46, 108);
    expect(rightLit - rightLocalA).toBeGreaterThan(0.05);
    expect(rightLit - rightLocalB).toBeGreaterThan(0.05);
    expect(Math.abs(rightLocalA - rightLocalB)).toBeLessThan(0.03);

    const localAbDiff = computeMeanAbsDiff(
      localPixelsA,
      localPixelsB,
      VIEW_W,
      0,
      VIEW_W,
      36,
      VIEW_H,
    );
    expect(localAbDiff).toBeLessThan(0.03);

    // 2. Worker WebGPU Mode A vs Mode B (Dedicated Engine Worker + Split Render Worker)
    const workerBlobUrl = createStage1WorkerBlobUrl(location.origin);
    const engineCanvas = createDomCanvas(VIEW_W, VIEW_H);
    const splitCanvas = createDomCanvas(VIEW_W, VIEW_H);
    const engineWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'stage1-engine-worker',
    });
    const splitEngineWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'stage1-split-publisher',
    });
    const splitRenderWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'stage1-split-renderer',
    });

    try {
      const engineOffscreen = engineCanvas.transferControlToOffscreen();
      const enginePromise = awaitWorkerMessage<{
        readonly modeA: WorkerStage1ModeReport;
        readonly modeB: WorkerStage1ModeReport;
      }>(engineWorker, 'Stage 1 Dedicated Engine Worker');
      engineWorker.postMessage(
        { mode: 'engine-worker', canvas: engineOffscreen, w: VIEW_W, h: VIEW_H },
        [engineOffscreen],
      );
      const engineRes = await enginePromise;
      expect(engineRes.modeA.errors).toEqual([]);
      expect(engineRes.modeB.errors).toEqual([]);
      expect(engineRes.modeA.passes.map((p) => p.label)).not.toContain('cluster-lod-select');
      expect(engineRes.modeB.passes.map((p) => p.label)).toContain('cluster-lod-select');
      expect(
        engineRes.modeB.inspection.clusterLod?.views.find((v) => v.view === 'csm-0')
          ?.admittedInstances,
      ).toBe(2);
      const engineAbDiff = computeMeanAbsDiff(
        engineRes.modeA.displayBytes,
        engineRes.modeB.displayBytes,
        VIEW_W,
        0,
        VIEW_W,
        36,
        VIEW_H,
      );
      expect(engineAbDiff).toBeLessThan(0.03);
      const localVsEngineBDiff = computeMeanAbsDiff(
        localPixelsB,
        engineRes.modeB.displayBytes,
        VIEW_W,
        0,
        VIEW_W,
        36,
        VIEW_H,
      );
      expect(localVsEngineBDiff).toBeLessThan(0.01);

      const channel = new MessageChannel();
      const splitOffscreen = splitCanvas.transferControlToOffscreen();
      const identity = { source: 'stage1-csm-cluster-split', epoch: 1 };
      const renderClosePromise = awaitWorkerMessage<unknown>(
        splitRenderWorker,
        'Stage 1 Split Render Worker',
      );
      const splitPromise = awaitWorkerMessage<{
        readonly modeA: WorkerStage1ModeReport;
        readonly modeB: WorkerStage1ModeReport;
      }>(splitEngineWorker, 'Stage 1 Split Publisher Worker');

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

      const splitRes = await splitPromise;
      await renderClosePromise;
      expect(splitRes.modeA.errors).toEqual([]);
      expect(splitRes.modeB.errors).toEqual([]);
      expect(splitRes.modeA.passes.map((p) => p.label)).not.toContain('cluster-lod-select');
      expect(splitRes.modeB.passes.map((p) => p.label)).toContain('cluster-lod-select');
      expect(
        splitRes.modeB.inspection.clusterLod?.views.find((v) => v.view === 'csm-0')
          ?.admittedInstances,
      ).toBe(2);
      const splitAbDiff = computeMeanAbsDiff(
        splitRes.modeA.displayBytes,
        splitRes.modeB.displayBytes,
        VIEW_W,
        0,
        VIEW_W,
        36,
        VIEW_H,
      );
      expect(splitAbDiff).toBeLessThan(0.03);
      const localVsSplitBDiff = computeMeanAbsDiff(
        localPixelsB,
        splitRes.modeB.displayBytes,
        VIEW_W,
        0,
        VIEW_W,
        36,
        VIEW_H,
      );
      expect(localVsSplitBDiff).toBeLessThan(0.01);
      expect(adapterInfo).not.toBeNull();
      expect(localCpuMsA).toBeGreaterThan(0);
      expect(localCpuMsB).toBeGreaterThan(0);
    } finally {
      engineWorker.terminate();
      splitEngineWorker.terminate();
      splitRenderWorker.terminate();
      URL.revokeObjectURL(workerBlobUrl);
      engineCanvas.remove();
      splitCanvas.remove();
    }
  });
});

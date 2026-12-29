import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
/// <reference types="@webgpu/types" />

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type RenderInspection,
  type RenderProfile,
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
import { describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

const VIEW_SIZE = 96;
const SHADER_MANIFEST_URL = '/shaders/manifest.json';

const VISIBILITY_BUFFER_PASS_SEQUENCE = [
  'visibility-init',
  'visibility-raster',
  'material-bin-count',
  'material-bin-reserve',
  'material-bin-scatter',
  'shade-compact-gbuffer',
] as const;

type VisibilityBufferFailureStage =
  | 'view-admission'
  | 'draw-admission'
  | 'material-eligibility'
  | 'capacity-validation'
  | 'shader-compilation';

interface VisibilityBufferDiagnosticsView {
  readonly view: string;
  readonly requested: boolean;
  readonly active: boolean;
  readonly selectedPipeline: 'visibility-buffer' | 'standard-deferred' | 'forward';
  readonly shadeMode: 'surface' | 'fixed-value';
  readonly rasterMode: 'primitive-index' | 'manual-index' | 'none';
  readonly firstFailingStage?: VisibilityBufferFailureStage;
  readonly reason?: string;
  readonly detail?: string;
  readonly actualLimits: {
    readonly supportsCompute: boolean;
    readonly supportsPrimitiveIndex: boolean;
    readonly storageTextures: number;
    readonly storageBuffers: number;
    readonly sampledTextures: number;
    readonly samplers: number;
    readonly uniformBuffers: number;
  };
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly shaderProgramCount: number;
  readonly bindingComboCount: number;
  readonly pageComboCount: number;
  readonly finalBinCount: number;
  readonly wgslBuildCount: number;
  readonly peakMeshRetiringBytes: number;
}

type ProfileWithVisibilityBuffer = RenderProfile & {
  readonly visibilityBuffer?: boolean;
};

type InspectionWithVisibilityBuffer = RenderInspection & {
  readonly visibilityBuffer?: VisibilityBufferDiagnosticsView;
};

function unwrapResult<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function createCompactDeferredProfile(
  visibilityBuffer?: boolean,
  includeCompactGbuffer = true,
): ProfileWithVisibilityBuffer {
  return {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    ...(includeCompactGbuffer ? { gbufferFormat: 'default' as const } : {}),
    ambientOcclusion: { enabled: false, method: 'gtao' },
    ...(visibilityBuffer === undefined ? {} : { visibilityBuffer }),
  };
}

function createDomCanvas(size = VIEW_SIZE): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  document.body.append(canvas);
  return canvas;
}

function populateMultiMaterialScene(world: World, assets: AssetRegistry): void {
  const floorMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.78, 0.78, 0.82, 1], metallic: 0.0, roughness: 0.82 }),
    ),
  );
  const copperMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.95, 0.36, 0.14, 1], metallic: 0.25, roughness: 0.42 }),
    ),
  );
  const cobaltMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.14, 0.52, 0.96, 1], metallic: 0.1, roughness: 0.36 }),
    ),
  );
  const planeMesh = unwrapResult(assets.create(unwrapResult(createPlaneGeometry(8, 8))));
  const boxMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(1.15, 1.15, 1.15))));
  const sphereMesh = unwrapResult(assets.create(unwrapResult(createSphereGeometry(0.7, 24, 16))));

  unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: [0, -1.0, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
      },
      { component: MeshFilter, data: { assetHandle: planeMesh } },
      { component: MeshRenderer, data: { materials: [floorMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [-0.82, -0.15, 0.0] } },
      { component: MeshFilter, data: { assetHandle: boxMesh } },
      { component: MeshRenderer, data: { materials: [copperMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [0.82, -0.15, 0.15] } },
      { component: MeshFilter, data: { assetHandle: sphereMesh } },
      { component: MeshRenderer, data: { materials: [cobaltMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [0, 0.25, 4.1] } },
      {
        component: Camera,
        data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 40, antialias: 0, bloom: 0 },
      },
    ),
  );
  unwrapResult(
    world.spawn({
      component: DirectionalLight,
      data: {
        castShadow: true,
        direction: [-0.35, -1.0, -0.45],
        color: [1, 0.98, 0.95],
        intensity: 3.2,
      },
    }),
  );
}

function decodeLinearHdrHalfFloats(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number,
): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowBase = y * bytesPerRow;
    for (let i = 0; i < width * 4; i++) {
      out[y * width * 4 + i] = halfFloat.f16ToF32(view.getUint16(rowBase + i * 2, true));
    }
  }
  return out;
}

function compareHdrFloatFrames(reference: Float32Array, candidate: Float32Array) {
  let sumSq = 0;
  let sumAbs = 0;
  let maxAbs = 0;
  let refLit = 0;
  let candLit = 0;
  let nonFinite = 0;
  const rgbSamples = Math.floor(reference.length / 4) * 3;
  for (let i = 0; i < reference.length; i += 4) {
    let rLit = false;
    let cLit = false;
    for (let c = 0; c < 3; c++) {
      const a = reference[i + c] ?? 0;
      const b = candidate[i + c] ?? 0;
      if (!Number.isFinite(a) || !Number.isFinite(b)) nonFinite += 1;
      const diff = Math.abs(a - b);
      sumSq += diff * diff;
      sumAbs += diff;
      if (diff > maxAbs) maxAbs = diff;
      if (a > 0.025) rLit = true;
      if (b > 0.025) cLit = true;
    }
    if (rLit) refLit += 1;
    if (cLit) candLit += 1;
  }
  return {
    rmse: Math.sqrt(sumSq / Math.max(1, rgbSamples)),
    mae: sumAbs / Math.max(1, rgbSamples),
    maxAbs,
    refLit,
    candLit,
    nonFinite,
  };
}

function summarizeDisplayPixels(bytes: Uint8Array) {
  let litPixels = 0;
  let warmCopperPixels = 0;
  let coolCobaltPixels = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i] ?? 0;
    const g = bytes[i + 1] ?? 0;
    const b = bytes[i + 2] ?? 0;
    if (r > 24 || g > 24 || b > 24) litPixels += 1;
    if (r > 75 && r > g * 1.3 && r > b * 1.6) warmCopperPixels += 1;
    if (b > 75 && b > r * 1.4 && b > g * 1.1) coolCobaltPixels += 1;
  }
  return { litPixels, warmCopperPixels, coolCobaltPixels };
}

async function readDomCanvasScreenshotPixels(
  canvas: HTMLCanvasElement,
): Promise<Uint8ClampedArray> {
  const shot = await page.elementLocator(canvas).screenshot({ base64: true });
  const encoded = typeof shot === 'string' ? shot : shot.base64;
  const pngBytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([pngBytes], { type: 'image/png' }));
  const offscreen = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = offscreen.getContext('2d');
  if (ctx === null) throw new Error('2D pixel readback context unavailable');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, offscreen.width, offscreen.height).data;
}

function inspectTapePasses(tapeBytes: Uint8Array): {
  readonly passes: readonly PassSummary[];
  readonly labels: readonly string[];
  readonly visibilityPasses: readonly PassSummary[];
} {
  const tape = unwrapResult(decodeTape(tapeBytes));
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  const labels = passes.map((entry) => entry.label ?? '');
  const vbSet = new Set<string>(VISIBILITY_BUFFER_PASS_SEQUENCE);
  const visibilityPasses = passes.filter((entry) => entry.label !== null && vbSet.has(entry.label));
  return { passes, labels, visibilityPasses };
}

function assertSixVisibilityPassesInOrder(tapeBytes: Uint8Array): void {
  const { passes, labels, visibilityPasses } = inspectTapePasses(tapeBytes);
  expect(visibilityPasses.map((entry) => entry.label)).toEqual([
    ...VISIBILITY_BUFFER_PASS_SEQUENCE,
  ]);

  const expectedKinds: Readonly<Record<(typeof VISIBILITY_BUFFER_PASS_SEQUENCE)[number], string>> =
    {
      'visibility-init': 'render',
      'visibility-raster': 'render',
      'material-bin-count': 'compute',
      'material-bin-reserve': 'compute',
      'material-bin-scatter': 'compute',
      'shade-compact-gbuffer': 'compute',
    };
  for (const pass of visibilityPasses) {
    const label = pass.label as (typeof VISIBILITY_BUFFER_PASS_SEQUENCE)[number];
    expect(pass.kind, `pass kind for ${label}`).toBe(expectedKinds[label]);
    if (label !== 'visibility-init') {
      const totalWorks = Object.values(pass.workCounts).reduce((sum, count) => sum + count, 0);
      expect(totalWorks, `non-empty work count for ${label}`).toBeGreaterThan(0);
    }
  }

  let prevPassIndex = -1;
  for (const name of VISIBILITY_BUFFER_PASS_SEQUENCE) {
    const found = passes.find((entry) => entry.label === name);
    if (found === undefined) throw new Error(`Missing recorded pass ${name}`);
    expect(found.passIndex).toBeGreaterThan(prevPassIndex);
    prevPassIndex = found.passIndex;
  }

  // Main-view legacy raster GBuffer pass must not execute alongside the 6 Visibility Buffer passes.
  expect(labels).not.toContain('standard-gbuffer');
}

function assertActiveVisibilityDiagnostics(vb: VisibilityBufferDiagnosticsView | undefined): void {
  expect(vb).toBeDefined();
  expect(vb?.requested).toBe(true);
  expect(vb?.active).toBe(true);
  expect(vb?.selectedPipeline).toBe('visibility-buffer');
  expect(vb?.shadeMode).toBe('surface');
  expect(['primitive-index', 'manual-index']).toContain(vb?.rasterMode);
  expect(vb?.firstFailingStage).toBeUndefined();
  expect(vb?.reason).toBeUndefined();
  expect(vb?.actualLimits.supportsCompute).toBe(true);
  expect(vb?.drawRowCount).toBeGreaterThanOrEqual(3);
  expect(vb?.meshSliceCount).toBeGreaterThanOrEqual(3);
  expect(vb?.finalBinCount).toBeGreaterThanOrEqual(3);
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

interface CapturedWebGpuRun {
  readonly tapeBytes: Uint8Array;
  readonly hdrFloats: Float32Array;
  readonly displayBytes: Uint8Array;
  readonly inspection: InspectionWithVisibilityBuffer;
  readonly toggledOffTapeBytes?: Uint8Array;
  readonly toggledOffInspection?: InspectionWithVisibilityBuffer;
}

async function captureWebGpuVisibilityRun(
  profile: ProfileWithVisibilityBuffer,
  verifyDynamicDisable = false,
): Promise<CapturedWebGpuRun> {
  const canvas = createDomCanvas(VIEW_SIZE);
  const surface = canvas.getContext('webgpu') ?? undefined;
  let recorder: RecorderAttachment | undefined;
  const host = unwrapResult(
    await createKernelCompatRenderer(canvas, {
      renderPlugins: [standard3dBrowserPlugin()],
      renderBackend: 'webgpu',
      width: VIEW_SIZE,
      height: VIEW_SIZE,
      standardProfile: profile,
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

  const errors: unknown[] = [];
  host.renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });

  const world = new World({ assets: host.assets });
  populateMultiMaterialScene(world, host.assets);
  const lease = unwrapResult(host.renderer.attach(world));

  const stepAndDraw = async (domains: readonly ('linear-hdr' | 'final-display')[]) => {
    unwrapResult(world.update(1 / 60));
    unwrapResult(propagateTransforms(world));
    return drawReadyFrame(host.renderer, { source: lease }, [...domains]);
  };

  try {
    for (let warm = 0; warm < 4; warm++) await stepAndDraw(['linear-hdr', 'final-display']);

    const pending = recorder.captureFrame();
    unwrapResult(await recorder.frameBoundary());
    const receipt = await stepAndDraw(['linear-hdr', 'final-display']);
    const captured = unwrapResult(await pending);

    const observed = unwrapResult(
      await host.renderer.observe(receipt, { include: ['linear-hdr', 'final-display'] }),
    );
    const hdrEntry = observed.observations?.find((entry) => entry.domain === 'linear-hdr');
    const displayEntry = observed.observations?.find((entry) => entry.domain === 'final-display');
    if (hdrEntry === undefined || displayEntry === undefined) {
      throw new Error('Missing linear-hdr or final-display observation');
    }
    const hdrFloats = decodeLinearHdrHalfFloats(
      hdrEntry.bytes,
      VIEW_SIZE,
      VIEW_SIZE,
      hdrEntry.metadata.bytesPerRow,
    );
    const displayBytes = new Uint8Array(displayEntry.bytes);
    const inspection = host.renderer.inspect() as InspectionWithVisibilityBuffer;
    expect(errors).toEqual([]);

    if (!verifyDynamicDisable) {
      lease.dispose();
      return { tapeBytes: captured.bytes, hdrFloats, displayBytes, inspection };
    }

    unwrapResult(host.renderer.setProfile(createCompactDeferredProfile(false) as never));
    await stepAndDraw(['final-display']);
    const offPending = recorder.captureFrame();
    unwrapResult(await recorder.frameBoundary());
    await stepAndDraw(['final-display']);
    const offCaptured = unwrapResult(await offPending);
    const toggledOffInspection = host.renderer.inspect() as InspectionWithVisibilityBuffer;
    expect(errors).toEqual([]);
    lease.dispose();
    return {
      tapeBytes: captured.bytes,
      hdrFloats,
      displayBytes,
      inspection,
      toggledOffTapeBytes: offCaptured.bytes,
      toggledOffInspection,
    };
  } finally {
    unwrapResult(await host.renderer.dispose());
    const disposed = await recorder.dispose();
    unwrapResult(disposed);
    canvas.remove();
  }
}

function createWorkerModuleBlobUrl(origin: string): string {
  const source = `
globalThis.__vitest_browser_runner__ ??= { wrapDynamicImport: (fn) => fn() };
const ORIGIN = ${JSON.stringify(origin)};

function unwrap(res) {
  if (!res || !res.ok) throw (res ? res.error : new Error('Empty result'));
  return res.value;
}

async function loadModules() {
  const [ecs, geom, render, rhiDebug, scene, compat, readyMod, renderPluginsMod] = await Promise.all([
    import(ORIGIN + '/packages/ecs/dist/index.mjs'),
    import(ORIGIN + '/packages/geometry/dist/index.mjs'),
    import(ORIGIN + '/packages/render/src/index.ts'),
    import(ORIGIN + '/packages/rhi-debug/src/index.ts'),
    import(ORIGIN + '/packages/scene/dist/index.mjs'),
    import(ORIGIN + '/packages/runtime/src/index.ts'),
    import(ORIGIN + '/scripts/test/ready-render-frame.mjs'),
    import(ORIGIN + '/packages/render-kernel/src/plugins/standard-3d-browser.ts'),
  ]);
  return { ecs, geom, render, rhiDebug, scene, compat, readyMod, renderPluginsMod };
}

function buildScene(world, assets, mods) {
  const { geom, render, scene } = mods;
  const floorMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.78, 0.78, 0.82, 1], metallic: 0, roughness: 0.82 })));
  const copperMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.95, 0.36, 0.14, 1], metallic: 0.25, roughness: 0.42 })));
  const cobaltMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.14, 0.52, 0.96, 1], metallic: 0.1, roughness: 0.36 })));
  const planeMesh = unwrap(assets.create(unwrap(geom.createPlaneGeometry(8, 8))));
  const boxMesh = unwrap(assets.create(unwrap(geom.createBoxGeometry(1.15, 1.15, 1.15))));
  const sphereMesh = unwrap(assets.create(unwrap(geom.createSphereGeometry(0.7, 24, 16))));

  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, -1.0, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
    { component: render.MeshFilter, data: { assetHandle: planeMesh } },
    { component: render.MeshRenderer, data: { materials: [floorMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [-0.82, -0.15, 0.0] } },
    { component: render.MeshFilter, data: { assetHandle: boxMesh } },
    { component: render.MeshRenderer, data: { materials: [copperMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0.82, -0.15, 0.15] } },
    { component: render.MeshFilter, data: { assetHandle: sphereMesh } },
    { component: render.MeshRenderer, data: { materials: [cobaltMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, 0.25, 4.1] } },
    { component: render.Camera, data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 40, antialias: 0, bloom: 0 } },
  ));
  unwrap(world.spawn({
    component: render.DirectionalLight,
    data: { castShadow: true, direction: [-0.35, -1.0, -0.45], color: [1, 0.98, 0.95], intensity: 3.2 },
  }));
}

async function runDedicatedEngineWorker(msg) {
  const mods = await loadModules();
  const { ecs, render, rhiDebug, scene, compat, readyMod, renderPluginsMod } = mods;
  const surface = msg.canvas.getContext('webgpu') ?? undefined;
  let recorder;
  const profile = {
    ...render.DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    visibilityBuffer: true,
  };
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.size,
    height: msg.size,
    standardProfile: profile,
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
  buildScene(world, host.assets, mods);
  const lease = unwrap(host.renderer.attach(world));
  try {
    for (let i = 0; i < 4; i++) {
      unwrap(world.update(1 / 60));
      unwrap(scene.propagateTransforms(world));
      await readyMod.drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    }
    const pending = recorder.captureFrame();
    unwrap(await recorder.frameBoundary());
    unwrap(world.update(1 / 60));
    unwrap(scene.propagateTransforms(world));
    const receipt = await readyMod.drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    const captured = unwrap(await pending);
    const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
    const disp = obs.observations?.find((e) => e.domain === 'final-display');
    const passes = rhiDebug.summarizePasses(rhiDebug.buildFrameModel(unwrap(rhiDebug.decodeTape(captured.bytes))));
    const inspection = structuredClone(host.renderer.inspect());
    lease.dispose();
    return {
      inspection,
      passes: passes.map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label, workCounts: p.workCounts })),
      displayBytes: disp ? new Uint8Array(disp.bytes) : new Uint8Array(0),
      errors,
    };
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
  const localCanvas = new OffscreenCanvas(msg.size, msg.size);
  const localHost = unwrap(await compat.createKernelCompatRenderer(localCanvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.size,
    height: msg.size,
    bundler: { shaderManifestUrl: ORIGIN + '/shaders/manifest.json' },
  }));
  unwrap(await localHost.initialization);
  const world = new ecs.World({ assets: localHost.assets });
  buildScene(world, localHost.assets, mods);
  const publisher = compat.createRenderPublisher(world, localHost.assets, msg.identity, ready.capabilities);
  try {
    let finalReport;
    for (let frame = 0; frame < 12; frame++) {
      unwrap(world.update(1 / 60));
      unwrap(scene.propagateTransforms(world));
      const captureThisFrame = frame >= 4;
      const candidate = unwrap(publisher.prepare((frame + 1) / 60));
      const transfers = compat.renderPublicationTransfers(candidate.message);
      const packet = candidate.message;
      candidate.accept();
      const ackPromise = waitRenderMsg('split-frame-ack');
      port.postMessage({ kind: 'split-publication', packet, capture: captureThisFrame }, transfers);
      const ack = await ackPromise;
      unwrap(publisher.recycle(packet.revision, ack.recycled));
      if (ack.captured) {
        finalReport = ack;
        break;
      }
    }
    port.postMessage({ kind: 'split-shutdown' });
    await waitRenderMsg('split-disposed');
    return finalReport;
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
  const profile = {
    ...render.DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    visibilityBuffer: true,
  };
  const host = unwrap(await compat.createKernelCompatRenderer(msg.canvas, { renderPlugins: [renderPluginsMod.standard3dBrowserPlugin()],
    renderBackend: 'webgpu',
    width: msg.size,
    height: msg.size,
    publicationSource: msg.identity,
    standardProfile: profile,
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
      const receipt = unwrap(host.renderer.draw({ publication: packet }));
      unwrap(await receipt.completed);
      if (receipt.preparationCompleted !== undefined) {
        unwrap(await receipt.preparationCompleted);
      }
      let displayBytes = new Uint8Array(0);
      if (receipt.presentation === 'ready' || receipt.observationDomains?.includes('final-display')) {
        const obs = unwrap(await host.renderer.observe(receipt, { include: ['final-display'] }));
        const disp = obs.observations?.find((e) => e.domain === 'final-display');
        if (disp) displayBytes = new Uint8Array(disp.bytes);
      }
      let passes = [];
      let didCapture = false;
      if (pending !== undefined) {
        const tapeBytes = unwrap(await pending).bytes;
        if (receipt.presentation === 'ready' && displayBytes.length > 0) {
          passes = rhiDebug
            .summarizePasses(rhiDebug.buildFrameModel(unwrap(rhiDebug.decodeTape(tapeBytes))))
            .map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label, workCounts: p.workCounts }));
          didCapture = true;
        }
      }
      const recycled = compat.renderPublicationTransfers(packet);
      const inspection = structuredClone(host.renderer.inspect());
      port.postMessage(
        {
          kind: 'split-frame-ack',
          captured: didCapture,
          inspection,
          passes,
          displayBytes,
          errors: [...errors],
          recycled,
        },
        recycled,
      );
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

interface WorkerVisibilityReport {
  readonly inspection: InspectionWithVisibilityBuffer;
  readonly passes: readonly {
    readonly passIndex: number;
    readonly kind: string;
    readonly label: string | null;
    readonly workCounts: Readonly<Record<string, number>>;
  }[];
  readonly displayBytes: Uint8Array;
  readonly errors: readonly string[];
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

function assertWorkerVisibilityReport(report: WorkerVisibilityReport): void {
  expect(report.errors).toEqual([]);
  assertActiveVisibilityDiagnostics(report.inspection.visibilityBuffer);

  const vbSet = new Set<string>(VISIBILITY_BUFFER_PASS_SEQUENCE);
  const vbPasses = report.passes.filter((entry) => entry.label !== null && vbSet.has(entry.label));
  expect(vbPasses.map((entry) => entry.label)).toEqual([...VISIBILITY_BUFFER_PASS_SEQUENCE]);
  expect(report.passes.map((entry) => entry.label)).not.toContain('standard-gbuffer');

  const pixelStats = summarizeDisplayPixels(report.displayBytes);
  expect(pixelStats.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.25);
  expect(pixelStats.warmCopperPixels).toBeGreaterThan(24);
  expect(pixelStats.coolCobaltPixels).toBeGreaterThan(24);
}

describe('Visibility Buffer browser and Worker acceptance', () => {
  it('executes all 6 Visibility Buffer passes on Chromium WebGPU with visual parity and leaves the default-off Compact Deferred path untouched', {
    timeout: 120_000,
  }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');

    const baselineOff = await captureWebGpuVisibilityRun(createCompactDeferredProfile(undefined));
    expect(baselineOff.inspection.capabilities.backendKind).toBe('webgpu');
    expect(baselineOff.inspection.capabilities.compute).toBe(true);
    expect(baselineOff.inspection.visibilityBuffer).toBeUndefined();

    const offTape = inspectTapePasses(baselineOff.tapeBytes);
    expect(offTape.visibilityPasses).toEqual([]);
    expect(offTape.labels).toContain('standard-gbuffer');

    const enabledRun = await captureWebGpuVisibilityRun(createCompactDeferredProfile(true), true);
    assertActiveVisibilityDiagnostics(enabledRun.inspection.visibilityBuffer);
    assertSixVisibilityPassesInOrder(enabledRun.tapeBytes);
    await verifyTapeReplaysOnFreshWebGpuDevice(enabledRun.tapeBytes);

    const hdrParity = compareHdrFloatFrames(baselineOff.hdrFloats, enabledRun.hdrFloats);
    expect(hdrParity.nonFinite).toBe(0);
    expect(hdrParity.candLit).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.25);
    expect(Math.abs(hdrParity.candLit - hdrParity.refLit)).toBeLessThanOrEqual(
      Math.ceil(VIEW_SIZE * VIEW_SIZE * 0.02),
    );
    expect(hdrParity.rmse).toBeLessThanOrEqual(0.03);
    expect(hdrParity.mae).toBeLessThanOrEqual(0.012);

    const displaySummary = summarizeDisplayPixels(enabledRun.displayBytes);
    expect(displaySummary.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.25);
    expect(displaySummary.warmCopperPixels).toBeGreaterThan(24);
    expect(displaySummary.coolCobaltPixels).toBeGreaterThan(24);

    expect(enabledRun.toggledOffInspection?.visibilityBuffer).toBeUndefined();
    if (enabledRun.toggledOffTapeBytes === undefined) {
      throw new Error('Missing toggled-off tape bytes');
    }
    const toggledOffTape = inspectTapePasses(enabledRun.toggledOffTapeBytes);
    expect(toggledOffTape.visibilityPasses).toEqual([]);
    expect(toggledOffTape.labels).toContain('standard-gbuffer');
  });

  it('automatically falls back without errors on Chromium WebGL2 and non-compact Deferred views while reporting structured diagnostics', {
    timeout: 120_000,
  }, async () => {
    const webglCanvas = createDomCanvas(VIEW_SIZE);
    const webglHost = unwrapResult(
      await createKernelCompatRenderer(webglCanvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        renderBackend: 'webgl2',
        width: VIEW_SIZE,
        height: VIEW_SIZE,
        standardProfile: createCompactDeferredProfile(true),
        bundler: { shaderManifestUrl: SHADER_MANIFEST_URL },
      }),
    );
    unwrapResult(await webglHost.initialization);
    const webglErrors: unknown[] = [];
    webglHost.renderer.subscribe((event) => {
      if (event.kind === 'error') webglErrors.push(event.error);
    });

    try {
      const world = new World({ assets: webglHost.assets });
      populateMultiMaterialScene(world, webglHost.assets);
      const lease = unwrapResult(webglHost.renderer.attach(world));
      for (let frame = 0; frame < 6; frame++) {
        unwrapResult(world.update(1 / 60));
        unwrapResult(propagateTransforms(world));
        await drawReadyFrame(webglHost.renderer, { source: lease });
      }
      unwrapResult(world.update(1 / 60));
      unwrapResult(propagateTransforms(world));
      const receipt = await drawReadyFrame(webglHost.renderer, { source: lease }, [
        'final-display',
      ]);
      const observed = unwrapResult(
        await webglHost.renderer.observe(receipt, { include: ['final-display'] }),
      );
      const display = observed.observations?.find((entry) => entry.domain === 'final-display');
      if (display === undefined) throw new Error('Missing WebGL2 final-display observation');
      expect(webglErrors).toEqual([]);

      const inspection = webglHost.renderer.inspect() as InspectionWithVisibilityBuffer;
      expect(inspection.capabilities.backendKind).toBe('wgpu-webgl2');
      expect(inspection.capabilities.compute).toBe(false);

      const vb = inspection.visibilityBuffer;
      expect(vb).toBeDefined();
      expect(vb?.requested).toBe(true);
      expect(vb?.active).toBe(false);
      expect(vb?.rasterMode).toBe('none');
      expect(vb?.firstFailingStage).toBe('view-admission');
      expect(vb?.actualLimits.supportsCompute).toBe(false);
      expect(['compute-unsupported', 'not-deferred-path']).toContain(vb?.reason);
      expect(['standard-deferred', 'forward']).toContain(vb?.selectedPipeline);

      const pixelSummary = summarizeDisplayPixels(display.bytes);
      expect(pixelSummary.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);
      expect(pixelSummary.warmCopperPixels).toBeGreaterThan(16);
      expect(pixelSummary.coolCobaltPixels).toBeGreaterThan(16);
      lease.dispose();
    } finally {
      unwrapResult(await webglHost.renderer.dispose());
      webglCanvas.remove();
    }

    if (navigator.gpu) {
      const fullGbufferRun = await captureWebGpuVisibilityRun(
        createCompactDeferredProfile(true, false),
      );
      const fullVb = fullGbufferRun.inspection.visibilityBuffer;
      expect(fullVb?.requested).toBe(true);
      expect(fullVb?.active).toBe(false);
      expect(fullVb?.selectedPipeline).toBe('standard-deferred');
      expect(fullVb?.firstFailingStage).toBe('view-admission');
      expect(fullVb?.reason).toBe('non-compact-gbuffer');
      expect(inspectTapePasses(fullGbufferRun.tapeBytes).visibilityPasses).toEqual([]);
    }
  });

  it('activates Visibility Buffer across Dedicated Engine Worker and Split Render Worker paths and round-trips diagnostics to the main thread', {
    timeout: 120_000,
  }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);

    const workerBlobUrl = createWorkerModuleBlobUrl(location.origin);
    const engineCanvas = createDomCanvas(VIEW_SIZE);
    const splitCanvas = createDomCanvas(VIEW_SIZE);
    const engineWorker = new Worker(workerBlobUrl, { type: 'module', name: 'vb-engine-worker' });
    const splitEngineWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'vb-split-publisher',
    });
    const splitRenderWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'vb-split-renderer',
    });

    try {
      // (A) Single Dedicated Engine Worker owning World + OffscreenCanvas WebGPU kernel.
      const engineOffscreen = engineCanvas.transferControlToOffscreen();
      const enginePromise = awaitWorkerMessage<WorkerVisibilityReport>(
        engineWorker,
        'Dedicated Engine Worker',
      );
      engineWorker.postMessage(
        { mode: 'engine-worker', canvas: engineOffscreen, size: VIEW_SIZE },
        [engineOffscreen],
      );
      const engineReport = await enginePromise;
      assertWorkerVisibilityReport(engineReport);

      const engineDomPixels = await readDomCanvasScreenshotPixels(engineCanvas);
      const engineDomStats = summarizeDisplayPixels(
        new Uint8Array(
          engineDomPixels.buffer,
          engineDomPixels.byteOffset,
          engineDomPixels.byteLength,
        ),
      );
      expect(engineDomStats.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);

      // (B) Split Engine Worker + Render Worker linked via transferable RenderPublication channel.
      const channel = new MessageChannel();
      const splitOffscreen = splitCanvas.transferControlToOffscreen();
      const identity = { source: 'vb-split-worker-test', epoch: 1 };

      const renderClosePromise = awaitWorkerMessage<unknown>(
        splitRenderWorker,
        'Split Render Worker',
      );
      const splitPromise = awaitWorkerMessage<WorkerVisibilityReport>(
        splitEngineWorker,
        'Split Engine Publisher Worker',
      );

      splitRenderWorker.postMessage(
        {
          mode: 'split-render-worker',
          canvas: splitOffscreen,
          port: channel.port2,
          identity,
          size: VIEW_SIZE,
        },
        [splitOffscreen, channel.port2],
      );
      splitEngineWorker.postMessage(
        {
          mode: 'split-engine-worker',
          port: channel.port1,
          identity,
          size: VIEW_SIZE,
        },
        [channel.port1],
      );

      const splitReport = await splitPromise;
      await renderClosePromise;
      assertWorkerVisibilityReport(splitReport);

      const splitDomPixels = await readDomCanvasScreenshotPixels(splitCanvas);
      const splitDomStats = summarizeDisplayPixels(
        new Uint8Array(splitDomPixels.buffer, splitDomPixels.byteOffset, splitDomPixels.byteLength),
      );
      expect(splitDomStats.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);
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

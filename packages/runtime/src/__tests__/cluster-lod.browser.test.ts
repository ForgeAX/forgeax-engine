import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
/// <reference types="@webgpu/types" />

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type RenderInspection,
  type RenderProfile,
  type ViewportOutputMode,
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
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../import/src/cluster-lod/index';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

const VIEW_SIZE = 112;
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

function createDomCanvas(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  document.body.append(canvas);
  return canvas;
}

function createClusterLodProfile(
  clusterLod:
    | boolean
    | { readonly enabled?: boolean; readonly targetPixelsPerEdge?: number }
    | undefined,
  visibilityBuffer = false,
): RenderProfile {
  return {
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    ...(visibilityBuffer ? { visibilityBuffer: true } : {}),
    ...(clusterLod === undefined ? {} : { clusterLod }),
  };
}

let cachedBridgePayload:
  | {
      readonly baseMesh: ReturnType<typeof createCurvedIrregularBridgeMesh>;
      readonly clusterBytes: Uint8Array;
    }
  | undefined;

function getBridgeClusterPayload() {
  if (cachedBridgePayload !== undefined) return cachedBridgePayload;
  const baseMesh = createCurvedIrregularBridgeMesh({ lengthSegments: 48, widthSegments: 8 });
  const built = unwrapResult(
    buildClusterLod(baseMesh, { targetClusterTriangles: 48, maxClusterTriangles: 64 }),
  );
  cachedBridgePayload = { baseMesh, clusterBytes: built.bytes };
  return cachedBridgePayload;
}

function populateClusterLodScene(world: World, assets: AssetRegistry): void {
  const { baseMesh, clusterBytes } = getBridgeClusterPayload();
  const floorMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.62, 0.64, 0.68, 1], metallic: 0.0, roughness: 0.84 }),
    ),
  );
  const bridgeMat = unwrapResult(
    assets.create(
      Materials.standard({
        baseColor: [0.92, 0.56, 0.24, 1],
        metallic: 0.15,
        roughness: 0.4,
        doubleSided: true,
      }),
    ),
  );
  const cobaltMat = unwrapResult(
    assets.create(
      Materials.standard({ baseColor: [0.16, 0.54, 0.94, 1], metallic: 0.1, roughness: 0.34 }),
    ),
  );
  const planeMesh = unwrapResult(assets.create(unwrapResult(createPlaneGeometry(40, 40))));
  const bridgeMesh = unwrapResult(assets.create({ ...baseMesh, clusterLod: clusterBytes }));
  const sphereMesh = unwrapResult(assets.create(unwrapResult(createSphereGeometry(1.1, 20, 14))));
  const boxMesh = unwrapResult(assets.create(unwrapResult(createBoxGeometry(1.4, 1.4, 1.4))));

  unwrapResult(
    world.spawn(
      {
        component: Transform,
        data: { pos: [0, -2.2, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
      },
      { component: MeshFilter, data: { assetHandle: planeMesh } },
      { component: MeshRenderer, data: { materials: [floorMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [0, 0.2, -2.5], scale: [0.35, 0.35, 0.35] } },
      { component: MeshFilter, data: { assetHandle: bridgeMesh } },
      { component: MeshRenderer, data: { materials: [bridgeMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [-2.2, -0.5, 1.0] } },
      { component: MeshFilter, data: { assetHandle: sphereMesh } },
      { component: MeshRenderer, data: { materials: [cobaltMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [2.2, -0.5, 0.8] } },
      { component: MeshFilter, data: { assetHandle: boxMesh } },
      { component: MeshRenderer, data: { materials: [cobaltMat] } },
    ),
  );
  unwrapResult(
    world.spawn(
      { component: Transform, data: { pos: [0, 1.6, 8.5] } },
      {
        component: Camera,
        data: { fov: Math.PI / 3, aspect: 1, near: 0.15, far: 160, antialias: 0, bloom: 0 },
      },
    ),
  );
  unwrapResult(
    world.spawn({
      component: DirectionalLight,
      data: {
        castShadow: true,
        direction: [-0.35, -0.9, -0.45],
        color: [1, 0.98, 0.94],
        intensity: 3.1,
      },
    }),
  );
}

function summarizePixels(bytes: Uint8Array) {
  let litPixels = 0;
  const buckets = new Set<number>();
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i] ?? 0;
    const g = bytes[i + 1] ?? 0;
    const b = bytes[i + 2] ?? 0;
    if (r > 20 || g > 20 || b > 20) {
      litPixels += 1;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
  }
  return { litPixels, distinctBuckets: buckets.size };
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

function assertActiveClusterLodDiagnostics(inspection: RenderInspection): void {
  const cl = inspection.clusterLod;
  expect(cl).toBeDefined();
  expect(cl?.enabled).toBe(true);
  expect(cl?.active).toBe(true);
  expect(cl?.registeredAssets).toBeGreaterThanOrEqual(1);
  expect(cl?.admittedInstances).toBeGreaterThanOrEqual(1);
  expect(cl?.selectedClusters).toBeGreaterThan(0);
  expect(cl?.submittedTriangles).toBeGreaterThan(0);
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

function buildScene(world, assets, mods) {
  const { geom, render, scene, clImport } = mods;
  const baseBridge = clImport.createCurvedIrregularBridgeMesh({ lengthSegments: 40, widthSegments: 8 });
  const built = unwrap(clImport.buildClusterLod(baseBridge, { targetClusterTriangles: 48, maxClusterTriangles: 64 }));
  const floorMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.64, 0.66, 0.70, 1], metallic: 0, roughness: 0.84 })));
  const bridgeMat = unwrap(assets.create(render.Materials.standard({ baseColor: [0.92, 0.56, 0.24, 1], metallic: 0.15, roughness: 0.4, doubleSided: true })));
  const planeMesh = unwrap(assets.create(unwrap(geom.createPlaneGeometry(40, 40))));
  const bridgeMesh = unwrap(assets.create({ ...baseBridge, clusterLod: built.bytes }));

  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, -2.2, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
    { component: render.MeshFilter, data: { assetHandle: planeMesh } },
    { component: render.MeshRenderer, data: { materials: [floorMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, 0.2, -2.5], scale: [0.35, 0.35, 0.35] } },
    { component: render.MeshFilter, data: { assetHandle: bridgeMesh } },
    { component: render.MeshRenderer, data: { materials: [bridgeMat] } },
  ));
  unwrap(world.spawn(
    { component: scene.Transform, data: { pos: [0, 1.6, 8.5] } },
    { component: render.Camera, data: { fov: Math.PI / 3, aspect: 1, near: 0.15, far: 160, antialias: 0, bloom: 0 } },
  ));
  unwrap(world.spawn({
    component: render.DirectionalLight,
    data: { castShadow: true, direction: [-0.35, -0.9, -0.45], color: [1, 0.98, 0.94], intensity: 3.1 },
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
    clusterLod: { enabled: true, targetPixelsPerEdge: 1.8 },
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
      passes: passes.map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label })),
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
    clusterLod: { enabled: true, targetPixelsPerEdge: 1.8 },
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
            .map((p) => ({ passIndex: p.passIndex, kind: p.kind, label: p.label }));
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

interface WorkerClusterLodReport {
  readonly inspection: RenderInspection;
  readonly passes: readonly {
    readonly passIndex: number;
    readonly kind: string;
    readonly label: string | null;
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

function assertWorkerClusterLodReport(report: WorkerClusterLodReport): void {
  expect(report.errors).toEqual([]);
  assertActiveClusterLodDiagnostics(report.inspection);
  expect(report.inspection.visibilityBuffer?.active).toBe(true);
  const labels = report.passes.map((p) => p.label);
  expect(labels).toContain('cluster-lod-select');
  expect(labels).toContain('visibility-raster');
  expect(labels).toContain('shade-compact-gbuffer');
  expect(summarizePixels(report.displayBytes).litPixels).toBeGreaterThan(
    VIEW_SIZE * VIEW_SIZE * 0.2,
  );
}

describe('GPU-Driven Cluster LOD v1 + Viewport Visualizations browser and Worker acceptance', () => {
  it('executes Cluster LOD + Visibility Buffer + Debug Visualizations on Chromium WebGPU with v7 .rhitape replay and zero overhead when disabled', {
    timeout: 120_000,
  }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');

    const canvas = createDomCanvas(VIEW_SIZE);
    const surface = canvas.getContext('webgpu') ?? undefined;
    let recorder: RecorderAttachment | undefined;
    const host = unwrapResult(
      await createKernelCompatRenderer(canvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        renderBackend: 'webgpu',
        width: VIEW_SIZE,
        height: VIEW_SIZE,
        standardProfile: createClusterLodProfile({ enabled: true, targetPixelsPerEdge: 1.8 }, true),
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
    populateClusterLodScene(world, host.assets);
    const lease = unwrapResult(host.renderer.attach(world));

    const stepAndDraw = async () => {
      unwrapResult(world.update(1 / 60));
      unwrapResult(propagateTransforms(world));
      return drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
    };

    try {
      for (let warm = 0; warm < 4; warm++) await stepAndDraw();

      const pending = recorder.captureFrame();
      unwrapResult(await recorder.frameBoundary());
      const receipt = await stepAndDraw();
      const captured = unwrapResult(await pending);
      const observed = unwrapResult(
        await host.renderer.observe(receipt, { include: ['final-display'] }),
      );
      const displayEntry = observed.observations?.find((e) => e.domain === 'final-display');
      if (displayEntry === undefined) throw new Error('Missing final-display observation');

      expect(errors).toEqual([]);
      const inspection = host.renderer.inspect();
      assertActiveClusterLodDiagnostics(inspection);
      expect(inspection.visibilityBuffer?.active).toBe(true);

      const { labels } = inspectRecordedPasses(captured.bytes);
      expect(labels).toContain('cluster-lod-select');
      expect(labels).toContain('visibility-raster');
      expect(labels).not.toContain('cluster-lod-debug-raster');
      await verifyTapeReplaysOnFreshWebGpuDevice(captured.bytes);
      expect(summarizePixels(displayEntry.bytes).litPixels).toBeGreaterThan(
        VIEW_SIZE * VIEW_SIZE * 0.2,
      );

      // Verify runtime ViewportOutputMode switching across Cluster LOD & Visibility modes
      const debugModes: readonly ViewportOutputMode[] = [
        'cluster-lod-clusters',
        'cluster-lod-overview',
        'visibility-triangles',
        'visibility-overview',
      ];
      for (const mode of debugModes) {
        const modeInsp = unwrapResult(host.renderer.setViewportOutput(mode));
        expect(modeInsp.effectiveMode).toBe(mode);
        const r = await stepAndDraw();
        const obs = unwrapResult(await host.renderer.observe(r, { include: ['final-display'] }));
        const disp = obs.observations?.find((e) => e.domain === 'final-display');
        if (disp === undefined) throw new Error(`Missing final-display for ${mode}`);
        const stats = summarizePixels(disp.bytes);
        expect(stats.litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.15);
        expect(stats.distinctBuckets).toBeGreaterThanOrEqual(8);
      }

      // Restore 'lit' and dynamically disable Cluster LOD via setProfile
      unwrapResult(host.renderer.setViewportOutput('lit'));
      unwrapResult(host.renderer.setProfile(createClusterLodProfile(undefined, false)));
      await stepAndDraw();
      const offPending = recorder.captureFrame();
      unwrapResult(await recorder.frameBoundary());
      await stepAndDraw();
      const offCaptured = unwrapResult(await offPending);
      expect(host.renderer.inspect().clusterLod).toBeUndefined();
      expect(inspectRecordedPasses(offCaptured.bytes).labels).not.toContain('cluster-lod-select');
      expect(errors).toEqual([]);
      lease.dispose();
    } finally {
      unwrapResult(await host.renderer.dispose());
      unwrapResult(await recorder.dispose());
      canvas.remove();
    }
  });

  it('automatically falls back without errors or disappearing geometry on Chromium WebGL2 while reporting structured diagnostics', {
    timeout: 120_000,
  }, async () => {
    const webglCanvas = createDomCanvas(VIEW_SIZE);
    const webglHost = unwrapResult(
      await createKernelCompatRenderer(webglCanvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        renderBackend: 'webgl2',
        width: VIEW_SIZE,
        height: VIEW_SIZE,
        standardProfile: createClusterLodProfile(true, false),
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
      populateClusterLodScene(world, webglHost.assets);
      const lease = unwrapResult(webglHost.renderer.attach(world));
      for (let frame = 0; frame < 5; frame++) {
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
      const display = observed.observations?.find((e) => e.domain === 'final-display');
      if (display === undefined) throw new Error('Missing WebGL2 final-display observation');
      expect(webglErrors).toEqual([]);

      const inspection = webglHost.renderer.inspect();
      expect(inspection.capabilities.backendKind).toBe('wgpu-webgl2');
      expect(inspection.capabilities.compute).toBe(false);
      expect(inspection.clusterLod).toBeDefined();
      expect(inspection.clusterLod?.enabled).toBe(true);
      expect(inspection.clusterLod?.active).toBe(false);
      expect(inspection.clusterLod?.fallbackReasons['compute-unsupported']).toBeGreaterThanOrEqual(
        1,
      );
      expect(summarizePixels(display.bytes).litPixels).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);
      lease.dispose();
    } finally {
      unwrapResult(await webglHost.renderer.dispose());
      webglCanvas.remove();
    }
  });

  it('activates Cluster LOD + Visibility Buffer across Dedicated Engine Worker and Split Render Worker paths and round-trips diagnostics', {
    timeout: 120_000,
  }, async () => {
    if (!navigator.gpu) throw new Error('WebGPU is required in Chromium browser gate');
    await page.viewport(640, 480);

    const workerBlobUrl = createWorkerModuleBlobUrl(location.origin);
    const engineCanvas = createDomCanvas(VIEW_SIZE);
    const splitCanvas = createDomCanvas(VIEW_SIZE);
    const engineWorker = new Worker(workerBlobUrl, { type: 'module', name: 'cl-engine-worker' });
    const splitEngineWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'cl-split-publisher',
    });
    const splitRenderWorker = new Worker(workerBlobUrl, {
      type: 'module',
      name: 'cl-split-renderer',
    });

    try {
      const engineOffscreen = engineCanvas.transferControlToOffscreen();
      const enginePromise = awaitWorkerMessage<WorkerClusterLodReport>(
        engineWorker,
        'Dedicated Engine Worker',
      );
      engineWorker.postMessage(
        { mode: 'engine-worker', canvas: engineOffscreen, size: VIEW_SIZE },
        [engineOffscreen],
      );
      const engineReport = await enginePromise;
      assertWorkerClusterLodReport(engineReport);
      const engineDomPixels = await readDomCanvasScreenshotPixels(engineCanvas);
      expect(
        summarizePixels(
          new Uint8Array(
            engineDomPixels.buffer,
            engineDomPixels.byteOffset,
            engineDomPixels.byteLength,
          ),
        ).litPixels,
      ).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);

      const channel = new MessageChannel();
      const splitOffscreen = splitCanvas.transferControlToOffscreen();
      const identity = { source: 'cl-split-worker-test', epoch: 1 };
      const renderClosePromise = awaitWorkerMessage<unknown>(
        splitRenderWorker,
        'Split Render Worker',
      );
      const splitPromise = awaitWorkerMessage<WorkerClusterLodReport>(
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
      assertWorkerClusterLodReport(splitReport);
      const splitDomPixels = await readDomCanvasScreenshotPixels(splitCanvas);
      expect(
        summarizePixels(
          new Uint8Array(
            splitDomPixels.buffer,
            splitDomPixels.byteOffset,
            splitDomPixels.byteLength,
          ),
        ).litPixels,
      ).toBeGreaterThan(VIEW_SIZE * VIEW_SIZE * 0.2);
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

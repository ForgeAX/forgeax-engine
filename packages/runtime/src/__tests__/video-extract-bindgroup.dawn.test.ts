import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import type { AssetHandle } from '@forgeax/engine-types';
import { publishRuntimeAssets } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { installDefaultAssetDecoders } from '../asset-contributions';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';
// feat-20260623-world-space-video-asset M4 / w13 — AC-06: a VideoAsset GUID
// embedded in a MaterialAsset.values texture field flows through the
// extract layer and produces a bind group without blowing up.
//
// AC-06 (requirements.md): video reuses the existing values texture
// channel (no new MaterialAsset top-level field). The extract layer's
// resolveTexLike must recognise `payload.kind === 'video'` (D-5) and route it
// as a video source rather than minting a TextureAsset handle (which would then
// crash the record stage's ensureResident, whose switch has no `video` arm).
//
// R-7 (plan-strategy §4): the field the video GUID occupies (baseColorTexture)
// MUST be in the shader's `derive(paramSchema).textureFieldNames` traversal set
// — otherwise extract never even looks at it and the video silently fails to
// render. This test asserts that membership explicitly (the R-7 anchor) so a
// future schema edit that drops baseColorTexture surfaces here.
//
// Two layers of assertion:
//   1. CPU (deterministic) — extractFrame on a world with a standard-PBR
//      material whose baseColorTexture paramValue is a catalogued VideoAsset
//      GUID. The produced MaterialSnapshot must (a) flag baseColorTexture as a
//      video-sourced field (videoTextureFields), and (b) NOT carry it as a
//      static TextureAsset handle (no ensureResident pollution, AC-08). This is
//      the RED anchor before w14 (extract resolveTexLike video branch).
//   2. dawn (structural) — a full renderer frame with the same material draws
//      with zero RhiError, proving the extract->record->bind-group path does
//      not blow up on a video-sourced texture field (the bind group is produced;
//      the per-frame upload itself lands in w16, here the field falls back to the
//      default view until a frame is uploaded).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { Camera, MeshFilter, MeshRenderer, type Renderer } from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, MaterialPass, MeshAsset, VideoAsset } from '@forgeax/engine-types';
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';
import {
  Camera as SourceCamera,
  MeshFilter as SourceMeshFilter,
  MeshRenderer as SourceMeshRenderer,
} from '../../../render/src/components';
import { prepareExtractContext } from '../../../render/src/render-system-extract';
import { extractFrame } from '../../../render/src/render-system-extract-tail';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { makeMockShaderRegistry } from './helpers/mock-shader-registry';
import type { RhiDevice } from './test-rhi-types.fixture';

const WIDTH = 128;
const HEIGHT = 128;
const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;

const STANDARD_PBR_SHADER = 'forgeax::default-standard-pbr';
const FORWARD_PBR_PASS: MaterialPass = {
  name: 'Forward',
  program: { module: STANDARD_PBR_SHADER },
};

/** Reach resource binding after the selected native pipeline has completed. */
async function submitVideoBindingFrame(
  renderer: Renderer,
  device: RhiDevice,
  request: Parameters<Renderer['draw']>[0],
  observedUnsupported: () => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const receipt = renderValue(renderer.draw(request));
    if (receipt.preparationCompleted !== undefined) renderValue(await receipt.preparationCompleted);
    renderValue(await receipt.completed);
    await device.queue.onSubmittedWorkDone();
    if (observedUnsupported() || receipt.presentation === 'ready') return;
  }
  throw new Error('Video binding was not reached after native pipeline preparation');
}

function transformData(x: number, y: number, z: number) {
  return {
    pos: [x, y, z],
    quat: [0, 0, 0, 1],
    scale: [1, 1, 1],
  };
}

function registerTestMesh(world: World) {
  const mesh: MeshAsset = {
    kind: 'mesh',
    vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    indices: new Uint16Array([0, 1, 2]),
    attributes: {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    },
    aabb: new Float32Array([0, 0, 0, 1, 1, 1]),
    submeshes: [
      { indexOffset: 0, indexCount: 3, vertexCount: 3, topology: 'triangle-list', materialSlot: 0 },
    ],

    materialSlots: [{ slotName: 'Default' }],
  };
  return testAssets(world).create(mesh).unwrap();
}

/**
 * Catalog a VideoAsset GUID + a standard-PBR material whose baseColorTexture
 * paramValue references it; return the material column handle to spawn with.
 */
async function catalogVideoMaterial(
  world: World,
  assets: AssetRegistry,
): Promise<{ matHandle: AssetHandle<'material'>; videoGuid: AssetGuid }> {
  const videoGuid = AssetGuid.random();
  const videoGuidStr = AssetGuid.format(videoGuid);
  const video: VideoAsset = { kind: 'video', url: 'extract-bindgroup-clip.webm' };
  publishRuntimeAssets(assets, [{ guid: videoGuidStr, asset: video }]);
  (await assets.load(videoGuid, 'video')).unwrap();

  const material: MaterialAsset = {
    kind: 'material',
    passes: [FORWARD_PBR_PASS],
    // The video GUID occupies the baseColorTexture texture2d slot — exactly the
    // shape a static texture would (D-5 reuse of the texture2d slot).
    values: { baseColor: [1, 1, 1], baseColorTexture: { texture: videoGuidStr as never } },
  } as MaterialAsset;
  const matHandle = testAssets(world).create(material).unwrap();
  return { matHandle, videoGuid };
}

describe('AC-06 / R-7 — video GUID in values is a recognised texture field (M4 / w13)', () => {
  it('R-7: baseColorTexture is in the standard-PBR shader textureFieldNames set', () => {
    const assets = new AssetRegistry({ shaderRegistry: makeMockShaderRegistry() });
    const fields = assets.materialShaderTextureFieldNames(STANDARD_PBR_SHADER);
    expect(fields, 'standard-PBR shader must declare texture fields').toBeDefined();
    expect(fields?.has('baseColorTexture')).toBe(true);
  });

  it('extract flags the video-sourced field and does NOT carry it as a static TextureAsset handle', async () => {
    const assets = new AssetRegistry({ shaderRegistry: makeMockShaderRegistry() });
    installDefaultAssetDecoders(assets);
    const world = new World({ assets });
    const mesh = registerTestMesh(world);
    const { matHandle } = await catalogVideoMaterial(world, assets);

    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 5) },
        { component: SourceCamera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 0) },
        { component: SourceMeshFilter, data: { assetHandle: mesh } },
        { component: SourceMeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();

    propagateTransforms(world);
    const frame = extractFrame(world, prepareExtractContext(world, { assets, cull: 'none' }));
    expect(frame.renderables.length).toBe(1);
    const mat = frame.renderables.at(0)?.material.snapshot;
    expect(mat).toBeDefined();

    // Desired post-w14 behavior (RED before w14):
    //   (a) the baseColorTexture field is flagged as video-sourced.
    expect(mat?.videoTextureFields?.has('baseColorTexture')).toBe(true);
    //   (b) it is NOT carried as a static TextureAsset handle (would pollute the
    //       ensureResident cache + crash on a video POD, AC-08).
    expect(mat?.textureHandles?.has('baseColorTexture')).not.toBe(true);
    expect(mat?.baseColorTexture).toBeUndefined();
  });
});

interface DawnHarness {
  renderer: import('@forgeax/engine-render').Renderer;
  assets: AssetRegistry;
  device: GPUDevice;
}

const ENGINE_MANIFEST = await (async () => {
  const { buildEngineShaderTemplateManifest } = await import('@forgeax/engine-vite-plugin-shader');
  return buildEngineShaderTemplateManifest();
})();
const ENGINE_MANIFEST_URL = shaderManifestUrl(ENGINE_MANIFEST);

async function bootDawn(
  observePhase?: (phase: string) => void,
  observeDevice?: (device: RhiDevice) => void,
): Promise<DawnHarness | null> {
  observePhase?.('boot.adapter-wiring');
  const dawnAvailable = typeof globalThis.navigator?.gpu?.requestAdapter === 'function';
  if (!dawnAvailable) {
    throw new Error('dawn-node navigator.gpu not injected; vitest.setup-webgpu.ts regressed');
  }
  let sharedDevice: GPUDevice | undefined;
  const originalRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(
    globalThis.navigator.gpu,
  );
  globalThis.navigator.gpu.requestAdapter = async (opts) => {
    observePhase?.('boot.adapter-request');
    const rawAdapter = await originalRequestAdapter(opts);
    observePhase?.('boot.adapter-returned');
    if (rawAdapter === null) return rawAdapter;
    const originalRequestDevice = rawAdapter.requestDevice.bind(rawAdapter);
    rawAdapter.requestDevice = async (desc) => {
      observePhase?.('boot.device-request');
      const dev = await originalRequestDevice(desc);
      observePhase?.('boot.device-returned');
      if (observeDevice !== undefined) {
        dev.addEventListener('uncapturederror', (event) => {
          console.error(
            `[video-bindgroup] native-error=${JSON.stringify({ message: event.error.message })}`,
          );
        });
      }
      if (sharedDevice === undefined) sharedDevice = dev;
      return dev;
    };
    return rawAdapter;
  };

  let renderTarget: GPUTexture | undefined;
  const ensureRenderTarget = (device: GPUDevice, format: GPUTextureFormat): GPUTexture => {
    if (renderTarget !== undefined) return renderTarget;
    renderTarget = device.createTexture({
      size: { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
      format,
      usage: TEXTURE_USAGE_RENDER_ATTACHMENT | TEXTURE_USAGE_COPY_SRC,
      viewFormats: ['rgba8unorm-srgb'],
    });
    return renderTarget;
  };
  const mockCanvas = {
    width: WIDTH,
    height: HEIGHT,
    getContext(kind: string): unknown {
      if (kind !== 'webgpu') return null;
      return {
        configure(desc: { device: GPUDevice; format?: GPUTextureFormat }) {
          ensureRenderTarget(desc.device, desc.format ?? 'rgba8unorm');
        },
        unconfigure() {},
        getCurrentTexture(): GPUTexture {
          if (renderTarget === undefined) {
            if (sharedDevice === undefined) {
              throw new Error('render target requested before device captured');
            }
            return ensureRenderTarget(sharedDevice, 'rgba8unorm');
          }
          return renderTarget;
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;

  let host: Awaited<ReturnType<typeof constructRuntimeRendererHost>>;
  try {
    observePhase?.('boot.renderer-construction');
    host = await constructRuntimeRendererHost(
      mockCanvas,
      observeDevice === undefined
        ? {}
        : {
            rhiInstrumentation: {
              deviceLost(device) {
                const candidate = device as RhiDevice | undefined;
                if (candidate === undefined) return new Promise<never>(() => {});
                observeDevice(candidate);
                return candidate.lost;
              },
            },
          },
      {
        shaderManifestUrl: ENGINE_MANIFEST_URL,
      },
    );
    observePhase?.('boot.renderer-returned');
  } finally {
    globalThis.navigator.gpu.requestAdapter = originalRequestAdapter;
  }
  expect(host.ok).toBe(true);
  if (!host.ok) throw host.error;
  const { renderer, assets } = host.value;
  expect(renderer.inspect().state).toBe('alive');
  if (sharedDevice === undefined) throw new Error('dawn device never captured');
  ensureRenderTarget(sharedDevice, 'rgba8unorm');
  return { renderer, assets, device: sharedDevice };
}

describe('AC-06 — extract->record->bind group does not blow up on a video field (dawn) (M4 / w13)', () => {
  it('a renderer frame with a video-sourced baseColorTexture draws with 0 RhiError', async () => {
    const startedAt = performance.now();
    let phase = 'boot.start';
    let currentRenderer: DawnHarness['renderer'] | undefined;
    let bootDevice: RhiDevice | undefined;
    let bootObserver: ReturnType<typeof setInterval> | undefined;
    let previousBootProgress: string | undefined;
    const observePhase = (next: string) => {
      phase = next;
      console.error(
        `[video-bindgroup] ${JSON.stringify({ phase, elapsedMs: performance.now() - startedAt })}`,
      );
    };
    const observeBootProgress = () => {
      if (currentRenderer !== undefined) return;
      const library = bootDevice?.pipelineLibrary?.inspect({ runtimeRequests: true });
      if (library === undefined) return;
      const progress = {
        shaders: library.shaders,
        compilationPending: library.compilationPending,
        compilationCompleted: library.compilationCompleted,
        failures: library.failures,
        latestSequence: library.runtimeRequests?.latestSequence,
        overwritten: library.runtimeRequests?.overwritten,
        requests: library.runtimeRequests?.requests.map((request) => ({
          sequence: request.sequence,
          kind: request.kind,
          mode: request.mode,
          label: request.label,
          outcome: request.outcome,
          requestedAtMs: request.requestedAtMs,
          startedAtMs: request.startedAtMs,
          completedAtMs: request.completedAtMs,
          localIdentity: request.pipeline?.localIdentity,
          recipe: request.pipeline?.recipe,
          shaders: request.pipeline?.shaders,
        })),
      };
      const encoded = JSON.stringify(progress);
      if (encoded === previousBootProgress) return;
      previousBootProgress = encoded;
      console.error(
        `[video-bindgroup] boot-progress=${JSON.stringify({ elapsedMs: performance.now() - startedAt, ...progress })}`,
      );
    };
    onTestFinished(() => clearInterval(bootObserver));
    onTestFailed(() => {
      observeBootProgress();
      console.error(
        `[video-bindgroup] failure=${JSON.stringify({
          phase,
          elapsedMs: performance.now() - startedAt,
          bootPipelineLibrary: bootDevice?.pipelineLibrary?.inspect({ runtimeRequests: true }),
          renderer: currentRenderer?.inspect({
            fields: ['pipelineLibrary', 'frame'],
            runtimeRequests: true,
          }),
        })}`,
      );
    });
    observePhase(phase);
    const harness = await bootDawn(observePhase, (device) => {
      bootDevice = device;
      observePhase('boot.rhi-device-admitted');
      observeBootProgress();
      bootObserver = setInterval(observeBootProgress, 1000);
      bootObserver.unref();
    });
    if (harness === null) return;
    const { renderer, assets, device } = harness;
    currentRenderer = renderer;
    clearInterval(bootObserver);

    const videoGuid = AssetGuid.random();
    const videoGuidStr = AssetGuid.format(videoGuid);
    const video: VideoAsset = { kind: 'video', url: 'extract-bindgroup-clip.webm' };
    publishRuntimeAssets(assets, [{ guid: videoGuidStr, asset: video }]);
    observePhase('video.asset-load');
    (await assets.load(videoGuid, 'video')).unwrap();
    observePhase('video.asset-loaded');

    const materialPayload: MaterialAsset = {
      kind: 'material' as const,
      passes: [FORWARD_PBR_PASS],
      values: {
        baseColor: [1, 1, 1],
        baseColorTexture: { texture: videoGuidStr as never },
      },
    };

    const errorCodes: Array<{ code: string; causeCode?: string }> = [];
    const unsub = renderer.subscribe((event) => {
      if (event.kind !== 'error') return;
      errorCodes.push({
        code: event.error.code,
        ...(event.error.code === 'device-operation-failed'
          ? { causeCode: event.error.detail.cause.code }
          : {}),
      });
    });

    const world = new World({ assets });
    const matHandle = testAssets(world).create(materialPayload).unwrap();
    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 0) },
        {
          component: MeshFilter,
          data: {
            assetHandle: testAssets(world).create(createPrimitiveMesh('cube').unwrap()).unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 5) },
        { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 } },
      )
      .unwrap();

    // This is an expected unsupported-resource submission, not a ready picture.
    const lease = renderValue(renderer.attach(world));
    observePhase('world.update');
    world.update(1 / 60).unwrap();
    observePhase('renderer.draw');
    const drawn = renderer.draw({ source: lease });
    observePhase('renderer.draw-returned');
    expect(drawn.ok).toBe(true);
    observePhase('queue.completion');
    await device.queue.onSubmittedWorkDone();
    observePhase('queue.completed');
    if (typeof unsub === 'function') unsub();

    // The video-sourced texture field must not trip any WebGPU VALIDATION error
    // (the bind group is well-formed; the field falls back to the default view).
    // The expected, structured `video-upload-unsupported` signal (AC-10, asserted
    // below) is NOT a validation error and is excluded here.
    const validationErrors = errorCodes.filter(
      (event) =>
        event.code !== 'video-upload-unsupported' && event.causeCode !== 'video-upload-unsupported',
    );
    expect(
      validationErrors,
      'a video-sourced texture field must not trip any WebGPU validation error',
    ).toEqual([]);
  });

  // AC-10 PRODUCTION-PATH assertion: with no VideoSourceProvider registered
  // (dawn has no HTMLVideoElement) and no high-perf GPUExternalTexture capability,
  // the REAL per-frame upload path (render-system-record videoTextureView) hits
  // the double-miss and MUST fire the structured VideoUploadUnsupportedError on
  // the engine error channel — NOT silently bind a default view. This exercises
  // the production draw path end-to-end, replacing the prior orphan pure-function
  // test (resolveVideoUpload) that the production render path never called.
  it('AC-10: production draw fires video-upload-unsupported on capability double-miss', async () => {
    const harness = await bootDawn();
    if (harness === null) return;
    const { renderer, assets, device } = harness;

    const videoGuid = AssetGuid.random();
    const videoGuidStr = AssetGuid.format(videoGuid);
    const video: VideoAsset = { kind: 'video', url: 'double-miss-clip.webm' };
    publishRuntimeAssets(assets, [{ guid: videoGuidStr, asset: video }]);
    (await assets.load(videoGuid, 'video')).unwrap();

    // Mirror the demo recipe exactly: unlit shader + HANDLE_QUAD. The video
    // upload path (videoTextureView) is reached via the per-submesh user-region
    // bind-group loop, which iterates the shader's textureFieldNames; unlit
    // declares baseColorTexture there. (The earlier standard-PBR + HANDLE_CUBE
    // shape routes through a different builtin-cube pipeline branch that does not
    // hit the user-region video loop — not the production demo path.)
    const materialPayload: MaterialAsset = {
      kind: 'material' as const,
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::default-unlit' },
          renderState: { tags: { LightMode: 'Forward' } },
        },
      ],
      values: {
        baseColor: [1, 1, 1],
        baseColorTexture: { texture: videoGuidStr as never },
      },
    };

    const fired: { code: string; causeCode?: string; hint: string }[] = [];
    const unsub = renderer.subscribe((event) => {
      if (event.kind !== 'error') return;
      fired.push({
        code: event.error.code,
        ...(event.error.code === 'device-operation-failed'
          ? { causeCode: event.error.detail.cause.code }
          : {}),
        hint: event.error.hint,
      });
    });

    const world = new World({ assets });
    // NB: NO VIDEO_SOURCE_PROVIDER_KEY resource inserted -> the production
    // upload path resolves element===undefined; high-perf path is absent on
    // dawn -> genuine AC-10 double-miss.
    const matHandle = testAssets(world).create(materialPayload).unwrap();
    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 0) },
        {
          component: MeshFilter,
          data: {
            assetHandle: testAssets(world).create(createPrimitiveMesh('quad').unwrap()).unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: transformData(0, 0, 5) },
        { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 } },
      )
      .unwrap();

    // This is an expected unsupported-resource submission, not a ready picture.
    const lease = renderValue(renderer.attach(world));
    world.update(1 / 60).unwrap();
    await submitVideoBindingFrame(renderer, device, { source: lease }, () =>
      fired.some(
        (event) =>
          event.code === 'video-upload-unsupported' ||
          event.causeCode === 'video-upload-unsupported',
      ),
    );
    if (typeof unsub === 'function') unsub();

    const unsupported = fired.filter(
      (event) =>
        event.code === 'video-upload-unsupported' || event.causeCode === 'video-upload-unsupported',
    );
    expect(
      unsupported.length,
      'production videoTextureView must fire video-upload-unsupported on double-miss (AC-10), not silently bind default',
    ).toBeGreaterThan(0);
    // The signal is property-accessible (charter P3): AI users branch on .code
    // and read .hint without string-parsing the human message.
    expect(unsupported[0]?.hint.length ?? 0).toBeGreaterThan(0);
  });
});

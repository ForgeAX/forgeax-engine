import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  CameraView,
  createRenderPublisher,
  DirectionalLight,
  LightFunction,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  RectAreaLight,
  type RenderFeature,
  readLightFunctionAtlasStats,
  renderFeatureTextureSource,
  SpotLight,
  setLightFunctionAtlasSettings,
} from '@forgeax/engine-render';
import {
  buildFrameModel,
  decodeTape,
  kernelDeviceRecorder,
  type RecorderAttachment,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { IES_PROFILE_BYTE_LENGTH, LIGHT_FUNCTION_ATLAS_FORMATS, ok } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets';
import { readPixel } from '../../../../runtime/src/__tests__/oit.fixture';
import { shaderManifestUrl } from '../../../../runtime/src/__tests__/shader-manifest-url.fixture';
import {
  createKernelCompatRenderer,
  type KernelCompatRendererHost,
} from '../../../../runtime/src/createKernelCompatRenderer';
import {
  LIGHT_FUNCTION_ATLAS_BAKE_LABEL,
  LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL,
} from '../../kernel/light-function-atlas-bake';
import {
  type CookedLfBundle,
  cookTestLightFunction,
  pickFormatVariant,
  registerCookedLfMaterial,
} from './light-function-cook.fixture';

const FRAME_SIZE = 96;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function createUniformHalfIesProfile(valueHalfBits: number) {
  const bytes = new Uint8Array(IES_PROFILE_BYTE_LENGTH);
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset < IES_PROFILE_BYTE_LENGTH; offset += 2) {
    view.setUint16(offset, valueHalfBits, true);
  }
  return {
    kind: 'ies-profile' as const,
    data: bytes,
  };
}

function createUniformRgba8Texture(r: number, g: number, b: number, a = 255) {
  const width = 4;
  const height = 4;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return {
    kind: 'texture' as const,
    shape: { viewDimension: '2d' as const, extent: { width, height } },
    format: 'rgba8unorm' as const,
    colorSpace: 'linear' as const,
    mips: { kind: 'none' as const },
    data,
  };
}

function createOffscreenCanvas(size: number) {
  let texture: GPUTexture | undefined;
  return {
    canvas: {
      width: size,
      height: size,
      getContext: () => ({
        configure: (config: GPUCanvasConfiguration) => {
          texture?.destroy();
          texture = config.device.createTexture({
            size: [size, size],
            format: config.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
            viewFormats: [config.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
          });
        },
        unconfigure: () => {},
        getCurrentTexture: () => texture,
      }),
    },
    destroy: () => {
      texture?.destroy();
      texture = undefined;
    },
  };
}

function summarizePasses(tapeBytes: Uint8Array) {
  const tape = decodeTape(tapeBytes).unwrap();
  const model = buildFrameModel(tape);
  const passes = model.passes.map((pass) => {
    const event = tape.events[pass.beginEventIndex];
    const label = event?.kind === 'beginRenderPass' ? (event.desc.label ?? '') : '';
    return {
      label,
      draws: pass.workIndices.length,
    };
  });
  const gBufferDraws = passes.reduce(
    (total, pass) => total + (pass.label === 'standard-gbuffer' ? pass.draws : 0),
    0,
  );
  return { passes, gBufferDraws };
}

describe('Light Function Atlas RenderGraph pass (Dawn GPU)', { timeout: 180_000 }, () => {
  let lfRed: CookedLfBundle;
  let lfGray: CookedLfBundle;
  let lfHdr: CookedLfBundle;
  let lfGreen: CookedLfBundle;
  let lfBlue: CookedLfBundle;
  let lfCyan: CookedLfBundle;
  let lfYellow: CookedLfBundle;

  let canvasOwner: ReturnType<typeof createOffscreenCanvas>;
  let recording: ReturnType<typeof kernelDeviceRecorder>;
  let recorder: RecorderAttachment;
  let kernelDevice: GPUDevice | undefined;
  let host: KernelCompatRendererHost;

  beforeAll(async () => {
    [lfRed, lfGray, lfHdr, lfGreen, lfBlue, lfCyan, lfYellow] = await Promise.all([
      cookTestLightFunction('lf-red', 'test_lf::red', 'vec3<f32>(1.0, 0.08, 0.08)'),
      cookTestLightFunction('lf-gray', 'test_lf::gray', 'vec3<f32>(0.25, 0.25, 0.25)'),
      cookTestLightFunction('lf-hdr', 'test_lf::hdr', 'vec3<f32>(3.0, 3.0, 3.0)'),
      cookTestLightFunction('lf-green', 'test_lf::green', 'vec3<f32>(0.08, 1.0, 0.08)'),
      cookTestLightFunction('lf-blue', 'test_lf::blue', 'vec3<f32>(0.08, 0.08, 1.0)'),
      cookTestLightFunction('lf-cyan', 'test_lf::cyan', 'vec3<f32>(0.08, 1.0, 1.0)'),
      cookTestLightFunction('lf-yellow', 'test_lf::yellow', 'vec3<f32>(1.0, 1.0, 0.08)'),
    ]);

    canvasOwner = createOffscreenCanvas(FRAME_SIZE);
    recording = kernelDeviceRecorder();
    const constructed = await createKernelCompatRenderer(canvasOwner.canvas, {
      gpuDeviceObserver: {
        async deviceCreated(device) {
          kernelDevice = device;
          await recording.observer.deviceCreated(device);
        },
      },
      bundler: { shaderManifestUrl: manifestUrl },
    });
    if (!constructed.ok) throw new Error(JSON.stringify(constructed.error));
    host = constructed.value;
    recorder = recording.recorder;
    (await host.initialization).unwrap();
    for (const bundle of [lfRed, lfGray, lfHdr, lfGreen, lfBlue, lfCyan, lfYellow]) {
      for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
        const v = pickFormatVariant(bundle.variants, format);
        if (!host.assets.shaderRegistry.findMaterialArtifact(v.shaderKey).ok) {
          host.assets.shaderRegistry.installMaterialArtifact(v.shaderKey, {
            source: v.wgsl,
            paramSchema: [],
          });
        }
      }
    }
  });

  afterAll(async () => {
    host?.renderer.dispose();
    await recording?.dispose();
    canvasOwner?.destroy();
  });

  function createReceiverWorld(renderPath: 'deferred' | 'forward' = 'deferred') {
    const world = new World();
    const assets = testAssets(world);
    const lease = host.renderer.attach(world).unwrap();
    const profile = host.renderer.inspect().profile;
    host.renderer
      .setProfile({
        ...profile,
        renderPath,
        ambientOcclusion: { enabled: false },
      })
      .unwrap();

    // Large matte white plane at z = 0 facing +Z toward the camera at z = 4.
    const planeMesh = assets.create(createPlaneGeometry(10, 10).unwrap()).unwrap();
    const whiteMat = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          metallic: 0,
          roughness: 1,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: planeMesh } },
        { component: MeshRenderer, data: { materials: [whiteMat] } },
      )
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: {
            projection: 1,
            left: -2,
            right: 2,
            bottom: -2,
            top: 2,
            near: 0.1,
            far: 20,
            aspect: 1,
            antialias: 0,
            tonemap: 1,
            bloom: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
      )
      .unwrap();

    const errors: unknown[] = [];
    const unsubscribe = host.renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });

    const renderAndSample = async (
      domain: 'linear-hdr' | 'final-display' = 'linear-hdr',
      captureTape = false,
      warmUp = true,
    ) => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      // Warm one frame if topology changed, then capture/observe.
      if (warmUp) {
        const warm = await drawReadyFrame(host.renderer, { source: lease });
        await warm.completed;
      }

      const pending = captureTape ? recorder.captureFrame() : undefined;
      if (pending !== undefined) (await recorder.frameBoundary()).unwrap();
      const frame = await drawReadyFrame(host.renderer, { source: lease }, [domain]);
      if (pending !== undefined) (await recorder.frameBoundary()).unwrap();
      const observed = (await host.renderer.observe(frame, { include: [domain] })).unwrap();
      const obs = observed.observations?.find((entry) => entry.domain === domain);
      if (obs === undefined) throw new Error(`Missing ${domain} observation`);
      const center = readPixel(obs.bytes, obs.metadata, FRAME_SIZE >> 1, FRAME_SIZE >> 1);
      const topRight = readPixel(obs.bytes, obs.metadata, FRAME_SIZE - 8, 8);
      const pipSlot0 = readPixel(obs.bytes, obs.metadata, FRAME_SIZE - 28, 4);
      const tapeSummary =
        pending !== undefined ? summarizePasses((await pending).unwrap().bytes) : undefined;
      expect(center.every(Number.isFinite)).toBe(true);
      const readAt = (x: number, y: number) => readPixel(obs.bytes, obs.metadata, x, y);
      return {
        center,
        topRight,
        pipSlot0,
        readAt,
        tapeSummary,
        stats: readLightFunctionAtlasStats(world),
      };
    };

    const cleanup = () => {
      unsubscribe();
      lease.dispose();
    };

    const registerLf = (bundle: CookedLfBundle) =>
      registerCookedLfMaterial(world, bundle, host.assets.shaderRegistry);

    return { world, assets, registerLf, errors, renderAndSample, cleanup };
  }

  it('modulates all 4 light types (Directional, Point, Spot, RectArea) and skips bake when disabled', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const redHandle = registerCookedLfMaterial(world, lfRed);
      const cases: Array<{
        readonly name: string;
        readonly spawn: () => EntityHandle;
      }> = [
        {
          name: 'directional',
          spawn: () =>
            world
              .spawn(
                { component: Transform, data: { pos: [0, 0, 5] } },
                {
                  component: DirectionalLight,
                  data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 2.0 },
                },
                {
                  component: LightFunction,
                  data: { material: redHandle, scale: [4, 4, 4], fadeDistance: 100 },
                },
              )
              .unwrap(),
        },
        {
          name: 'point',
          spawn: () =>
            world
              .spawn(
                { component: Transform, data: { pos: [0, 0, 1.5] } },
                {
                  component: PointLight,
                  data: { color: [1, 1, 1], intensity: 12.0, range: 10, decay: 2 },
                },
                {
                  component: LightFunction,
                  data: { material: redHandle, scale: [1, 1, 1], fadeDistance: 100 },
                },
              )
              .unwrap(),
        },
        {
          name: 'spot',
          spawn: () =>
            world
              .spawn(
                { component: Transform, data: { pos: [0, 0, 2.0] } },
                {
                  component: SpotLight,
                  data: {
                    direction: [0, 0, -1],
                    color: [1, 1, 1],
                    intensity: 16.0,
                    range: 12,
                    decay: 2,
                    innerConeDeg: 35,
                    outerConeDeg: 55,
                  },
                },
                {
                  component: LightFunction,
                  data: { material: redHandle, scale: [1, 1, 1], fadeDistance: 100 },
                },
              )
              .unwrap(),
        },
        {
          name: 'rect-area',
          spawn: () =>
            world
              .spawn(
                // RectAreaLight emits along local +cross(axisX, axisY) = +Z; rotate 180 deg around Y to face -Z toward plane.
                { component: Transform, data: { pos: [0, 0, 1.5], quat: [0, 1, 0, 0] } },
                {
                  component: RectAreaLight,
                  data: { color: [1, 1, 1], intensity: 6.0, width: 2.0, height: 2.0, range: 12 },
                },
                {
                  component: LightFunction,
                  data: { material: redHandle, scale: [1, 1, 1], fadeDistance: 100 },
                },
              )
              .unwrap(),
        },
      ];

      for (const testCase of cases) {
        const entity = testCase.spawn();
        setLightFunctionAtlasSettings(world, {
          enabled: true,
          format: 'rgba8unorm',
          edgeSize: 4,
          slotResolution: 128,
          debugPreview: false,
        });
        const active = await renderAndSample('linear-hdr', true);
        const bakePasses = active.tapeSummary?.passes.filter((p) =>
          p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
        );
        expect(bakePasses?.length, `${testCase.name}: bake pass present`).toBe(1);
        expect(bakePasses?.[0]?.draws, `${testCase.name}: 1 bake draw`).toBe(1);
        expect(active.stats.activeLights, `${testCase.name}: activeLights`).toBe(1);
        expect(active.stats.uniqueSlots, `${testCase.name}: uniqueSlots`).toBe(1);
        expect(active.center[0], `${testCase.name}: lit red channel`).toBeGreaterThan(0.15);
        expect(active.center[0], `${testCase.name}: red >> green`).toBeGreaterThan(
          active.center[1] * 4,
        );

        // Disable LF -> 0 bake passes/draws and neutral white radiance (R ~= G ~= B).
        setLightFunctionAtlasSettings(world, { enabled: false });
        const disabled = await renderAndSample('linear-hdr', true);
        const disabledBakePasses = disabled.tapeSummary?.passes.filter((p) =>
          p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
        );
        expect(disabledBakePasses?.length, `${testCase.name}: 0 bake passes when disabled`).toBe(0);
        expect(Math.abs(disabled.center[0] - disabled.center[1])).toBeLessThan(0.05);

        world.despawn(entity).unwrap();
      }
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('bakes the current frame of a feature-produced material texture', async () => {
    const { world, registerLf, errors, renderAndSample, cleanup } = createReceiverWorld();
    const targetName = 'lf-live-color';
    const identity = 'test.lf-live-color';
    let color = [1, 0, 0, 1];
    const feature: RenderFeature<Float32Array> = {
      identity,
      placement: 'environment',
      extract: () => ok(new Float32Array(color)),
      plan: (data, context) =>
        ok({
          work: [
            {
              scope: 'frame',
              resources: [
                {
                  kind: 'graph-texture',
                  name: targetName,
                  allocationKey: targetName,
                  materialSource: true,
                  descriptor: {
                    format: 'rgba16float',
                    lifetime: 'persistent',
                    usage: 0x0c,
                    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
                  },
                },
                {
                  kind: 'prepared-gpu-resource',
                  name: 'color-view',
                  resource: { kind: 'texture-view', value: undefined },
                  logicalTarget: {
                    kind: 'feature-texture',
                    featureIdentity: identity,
                    name: targetName,
                    viewIdentity: context.views[0]?.identity ?? 'main',
                    format: 'rgba16float',
                    sampleCount: 1,
                  },
                },
                { kind: 'buffer', name: 'color-params', size: 16, usage: ['uniform'], data },
                {
                  kind: 'compute-program',
                  name: 'paint-program',
                  program: {
                    wgsl: `@group(0) @binding(0) var<uniform> color: vec4<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(1) fn paint() { textureStore(output, vec2<i32>(0), color); }`,
                    entryPoints: ['paint'],
                  },
                },
                {
                  kind: 'compute-bindings',
                  name: 'paint-bindings',
                  program: 'paint-program',
                  entries: [
                    { binding: 0, resource: 'color-params' },
                    { binding: 1, resource: 'color-view' },
                  ],
                },
              ],
              passes: [
                {
                  kind: 'compute',
                  name: 'paint',
                  program: 'paint-program',
                  bindings: 'paint-bindings',
                  dispatches: [{ kind: 'direct', entryPoint: 'paint', workgroups: [1, 1, 1] }],
                },
              ],
            },
          ],
        }),
    };
    try {
      host.host.installRenderFeature(feature).unwrap();
      const bundle = await cookTestLightFunction(
        'lf-live-color',
        'test_lf::live_color',
        'textureSample(liveTex, liveTex_sampler, _uv).rgb',
        {
          imports: 'liveTex, liveTex_sampler',
          parameters: [{ name: 'liveTex', type: 'texture' }],
          values: { liveTex: { source: renderFeatureTextureSource(targetName) } },
        },
      );
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 1 },
          },
          { component: LightFunction, data: { material: registerLf(bundle), scale: [4, 4, 4] } },
        )
        .unwrap();
      setLightFunctionAtlasSettings(world, { enabled: true, edgeSize: 2, slotResolution: 32 });
      const red = (await renderAndSample()).center;
      color = [0, 1, 0, 1];
      const green = (await renderAndSample('linear-hdr', false, false)).center;
      expect(red[0]).toBeGreaterThan(0.05);
      expect(red[1]).toBeLessThan(red[0] * 0.1);
      expect(green[1]).toBeGreaterThan(0.05);
      expect(green[0]).toBeLessThan(green[1] * 0.1);
      expect(errors).toEqual([]);
    } finally {
      host.host.uninstallFeature(identity);
      cleanup();
    }
  });

  it.each([
    {
      axis: 'u',
      type: 'texture',
      shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
      coordinates: 'vec2<f32>(1.25, 0.5)',
    },
    {
      axis: 'w',
      type: 'texture_3d',
      shape: { viewDimension: '3d', extent: { width: 1, height: 1, depth: 2 } },
      coordinates: 'vec3<f32>(0.5, 0.5, 1.25)',
    },
  ] as const)('honors the authored repeat sampler on axis $axis during atlas bake', async (test) => {
    const { world, assets, registerLf, errors, renderAndSample, cleanup } = createReceiverWorld();
    try {
      // At 1.25, repeat selects the first (red) texel and clamp selects the last (green).
      const texture = assets
        .create({
          kind: 'texture',
          shape: test.shape,
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
        })
        .unwrap();
      const sampler = assets
        .create({
          kind: 'sampler',
          addressModeU: 'repeat',
          addressModeW: 'repeat',
          minFilter: 'nearest',
          magFilter: 'nearest',
        })
        .unwrap();
      const material = await cookTestLightFunction(
        `lf-repeat-${test.axis}`,
        `test_lf::repeat_${test.axis}`,
        `textureSample(pattern, pattern_sampler, ${test.coordinates}).rgb`,
        {
          imports: 'pattern, pattern_sampler',
          parameters: [{ name: 'pattern', type: test.type }],
          values: { pattern: { texture, sampler } },
        },
      );
      world
        .spawn(
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 1 },
          },
          { component: LightFunction, data: { material: registerLf(material), scale: [4, 4, 4] } },
        )
        .unwrap();
      setLightFunctionAtlasSettings(world, { enabled: true, edgeSize: 2, slotResolution: 32 });
      const { center } = await renderAndSample();
      expect(center[0]).toBeGreaterThan(0.05);
      expect(center[0]).toBeGreaterThan(center[1] * 4);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('supports rgba8unorm, r8unorm, and rgba16float (>1.0 HDR peak) Atlas formats', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const grayHandle = registerCookedLfMaterial(world, lfGray);
      const hdrHandle = registerCookedLfMaterial(world, lfHdr);
      const light = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 1.0 },
          },
          {
            component: LightFunction,
            data: { material: grayHandle, scale: [4, 4, 4], fadeDistance: 100 },
          },
        )
        .unwrap();

      // Baseline unmodulated radiance (LF disabled).
      setLightFunctionAtlasSettings(world, { enabled: false, format: 'rgba8unorm' });
      const baseline = await renderAndSample('linear-hdr');

      // r8unorm grayscale 0.25 -> ~25% uniform radiance across R/G/B.
      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'r8unorm',
        edgeSize: 4,
        slotResolution: 64,
      });
      const r8 = await renderAndSample('linear-hdr');
      expect(r8.stats.format).toBe('r8unorm');
      expect(r8.stats.atlasMemoryBytes).toBe(256 * 256 * 1);
      expect(r8.center[0]).toBeGreaterThan(0.02);
      expect(r8.center[0]).toBeLessThan(baseline.center[0] * 0.4);
      expect(Math.abs(r8.center[0] - r8.center[1])).toBeLessThan(0.02);
      expect(Math.abs(r8.center[1] - r8.center[2])).toBeLessThan(0.02);

      // Switch light to HDR 3.0x LightFunction: rgba8unorm clamps at 1.0, rgba16float outputs ~3.0x!
      world.set(light, LightFunction, { material: hdrHandle }).unwrap();
      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
      });
      const ldrClamped = await renderAndSample('linear-hdr');

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba16float',
        edgeSize: 4,
        slotResolution: 64,
      });
      const hdrPeak = await renderAndSample('linear-hdr');
      expect(hdrPeak.stats.format).toBe('rgba16float');
      expect(hdrPeak.stats.atlasMemoryBytes).toBe(256 * 256 * 8);
      expect(hdrPeak.center[0]).toBeGreaterThan(ldrClamped.center[0] * 2.2);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('deduplicates shared MIC across multiple lights into 1 Atlas bake draw', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const redHandle = registerCookedLfMaterial(world, lfRed);
      for (let i = 0; i < 4; i += 1) {
        world
          .spawn(
            { component: Transform, data: { pos: [-0.9 + i * 0.6, 0, 2.0] } },
            {
              component: PointLight,
              data: { color: [1, 1, 1], intensity: 4.0, range: 10, decay: 2 },
            },
            {
              component: LightFunction,
              data: { material: redHandle, scale: [1, 1, 1], fadeDistance: 100 },
            },
          )
          .unwrap();
      }
      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
      });
      const res = await renderAndSample('linear-hdr', true);
      const bake = res.tapeSummary?.passes.find((p) =>
        p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
      );
      expect(bake?.draws).toBe(1);
      expect(res.stats.activeLights).toBe(4);
      expect(res.stats.uniqueSlots).toBe(1);
      expect(res.stats.deduplicatedCount).toBe(3);
      expect(res.stats.evictedCount).toBe(0);
      expect(res.center[0]).toBeGreaterThan(res.center[1] * 4);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('multiplies IES x Cookie x LightFunction orthogonally on SpotLight', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const redHandle = registerCookedLfMaterial(world, lfRed);
      // float16 0.5 = 0x3800
      const iesHandle = testAssets(world).create(createUniformHalfIesProfile(0x3800)).unwrap();
      const cookieHandle = testAssets(world)
        .create(createUniformRgba8Texture(128, 128, 128, 255))
        .unwrap();

      const spot = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.0] } },
          {
            component: SpotLight,
            data: {
              direction: [0, 0, -1],
              color: [1, 1, 1],
              intensity: 20.0,
              range: 12,
              decay: 2,
              innerConeDeg: 35,
              outerConeDeg: 55,
            },
          },
          {
            component: LightFunction,
            data: { material: redHandle, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, { enabled: false });
      const plain = await renderAndSample('linear-hdr');
      expect(plain.center[0]).toBeGreaterThan(0.2);
      world.set(spot, SpotLight, { iesProfile: iesHandle }).unwrap();
      const iesOnly = await renderAndSample('linear-hdr');
      expect(iesOnly.center[0] / plain.center[0]).toBeCloseTo(0.5, 1);
      world.set(spot, SpotLight, { cookie: cookieHandle }).unwrap();
      const iesAndCookieOnly = await renderAndSample('linear-hdr');
      expect(iesAndCookieOnly.center[0]).toBeGreaterThan(0.05);
      expect(iesAndCookieOnly.center[0] / iesOnly.center[0]).toBeCloseTo(128 / 255, 1);
      expect(Math.abs(iesAndCookieOnly.center[0] - iesAndCookieOnly.center[1])).toBeLessThan(0.05);

      // IES + Cookie + LightFunction (red tint)
      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
      });
      const stacked = await renderAndSample('linear-hdr');
      expect(stacked.center[0]).toBeGreaterThan(0.05);
      expect(stacked.center[1]).toBeLessThan(iesAndCookieOnly.center[1] * 0.25);
      expect(stacked.center[0]).toBeGreaterThan(stacked.center[1] * 4);

      if (kernelDevice?.features.has('texture-compression-bc') === true) {
        const compressedCookie = testAssets(world)
          .create({
            kind: 'texture',
            shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
            format: 'bc1-rgba-unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
            data: new Uint8Array([0x00, 0xf8, 0, 0, 0, 0, 0, 0]),
          })
          .unwrap();
        world.set(spot, SpotLight, { cookie: compressedCookie }).unwrap();
        setLightFunctionAtlasSettings(world, { enabled: false });
        const compressed = await renderAndSample('linear-hdr');
        expect(compressed.center[0] / iesOnly.center[0]).toBeCloseTo(1, 1);
        expect(compressed.center[1]).toBeLessThan(0.005);
      }

      world.despawn(spot).unwrap();
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('achieves Deferred vs Forward lighting parity with Light Functions enabled', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const redHandle = registerCookedLfMaterial(world, lfRed);
      const blueHandle = registerCookedLfMaterial(world, lfBlue);
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 1.5 },
          },
          {
            component: LightFunction,
            data: { material: redHandle, scale: [4, 4, 4], fadeDistance: 100 },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.0] } },
          {
            component: SpotLight,
            data: {
              direction: [0, 0, -1],
              color: [1, 1, 1],
              intensity: 10.0,
              range: 12,
              decay: 2,
              innerConeDeg: 35,
              outerConeDeg: 55,
            },
          },
          {
            component: LightFunction,
            data: { material: blueHandle, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
      });
      const deferred = await renderAndSample('linear-hdr', true);
      expect(deferred.tapeSummary?.gBufferDraws).toBeGreaterThan(0);

      const profile = host.renderer.inspect().profile;
      host.renderer
        .setProfile({ ...profile, renderPath: 'forward', ambientOcclusion: { enabled: false } })
        .unwrap();
      const forward = await renderAndSample('linear-hdr', true);
      expect(forward.tapeSummary?.gBufferDraws).toBe(0);

      // Both paths should see red (Directional) + blue (Spot) >> green, with close RGB parity.
      expect(deferred.center[0]).toBeGreaterThan(deferred.center[1] * 3);
      expect(deferred.center[2]).toBeGreaterThan(deferred.center[1] * 3);
      for (const c of [0, 1, 2] as const) {
        expect(Math.abs(deferred.center[c] - forward.center[c])).toBeLessThan(0.05);
      }
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('evicts lowest-priority lights beyond maxSlots and applies disabledBrightness fallback', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const mat0 = registerCookedLfMaterial(world, lfRed);
      const mat1 = registerCookedLfMaterial(world, lfGreen);
      const mat2 = registerCookedLfMaterial(world, lfBlue);
      const mat3 = registerCookedLfMaterial(world, lfCyan);
      const mat4 = registerCookedLfMaterial(world, lfYellow);
      const mat5 = registerCookedLfMaterial(world, lfGray);
      // 4 close high-priority lights (occupy all 4 slots of edgeSize=2) + 2 far lower-priority lights (evicted).
      // Far evicted lights still have huge range so we can measure their disabledBrightness contribution directly.
      for (const material of [mat0, mat1, mat2, mat5]) {
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 3.8] } },
            {
              component: PointLight,
              data: { color: [1, 1, 1], intensity: 0.001, range: 0.5, decay: 2 },
            },
            {
              component: LightFunction,
              data: { material, scale: [1, 1, 1], fadeDistance: 100 },
            },
          )
          .unwrap();
      }
      const evictedA = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.0] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 16.0, range: 20, decay: 2 },
          },
          {
            component: LightFunction,
            data: {
              material: mat3,
              scale: [1, 1, 1],
              fadeDistance: 100,
              disabledBrightness: 0.25,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 1.0] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 0.001, range: 0.5, decay: 2 },
          },
          {
            component: LightFunction,
            data: {
              material: mat4,
              scale: [1, 1, 1],
              fadeDistance: 100,
              disabledBrightness: 0.0,
            },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 2, // maxSlots = 4
        slotResolution: 64,
        debugPreview: false,
      });
      const withQuarter = await renderAndSample('linear-hdr', true);
      const bake = withQuarter.tapeSummary?.passes.find((p) =>
        p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
      );
      expect(bake?.draws).toBe(4);
      expect(withQuarter.stats.maxSlots).toBe(4);
      expect(withQuarter.stats.uniqueSlots).toBe(4);
      expect(withQuarter.stats.evictedCount).toBe(2);
      expect(withQuarter.center[0]).toBeGreaterThan(0.05);

      // Set evicted light's disabledBrightness to 0.0 -> receiver drops near dark.
      world.set(evictedA, LightFunction, { disabledBrightness: 0.0 }).unwrap();
      const withZero = await renderAndSample('linear-hdr');
      expect(withZero.center[0]).toBeLessThan(withQuarter.center[0] * 0.2);

      // Set evicted light's disabledBrightness to 1.0 -> ~4x brighter than 0.25.
      world.set(evictedA, LightFunction, { disabledBrightness: 1.0 }).unwrap();
      const withFull = await renderAndSample('linear-hdr');
      expect(withFull.center[0]).toBeGreaterThan(withQuarter.center[0] * 3.0);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('draws zero-copy Debug PiP pass only when debugPreview === true', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const redHandle = registerCookedLfMaterial(world, lfRed);
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 0.01 },
          },
          {
            component: LightFunction,
            data: { material: redHandle, scale: [4, 4, 4], fadeDistance: 100 },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
        debugPreview: false,
        debugPreviewLayout: { sizePx: 32, rightPx: 0, topPx: 0, gridOpacity: 0.0 },
      });
      const pipOff = await renderAndSample('final-display', true);
      const pipOffPasses = pipOff.tapeSummary?.passes.filter((p) =>
        p.label.includes(LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL),
      );
      expect(pipOffPasses?.length).toBe(0);
      expect(pipOff.pipSlot0[0]).toBeLessThan(0.15);
      expect(pipOff.topRight[0]).toBeLessThan(0.15);

      setLightFunctionAtlasSettings(world, { debugPreview: true });
      const pipOn = await renderAndSample('final-display', true);
      const pipOnPasses = pipOn.tapeSummary?.passes.filter((p) =>
        p.label.includes(LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL),
      );
      expect(pipOnPasses?.length).toBe(1);
      expect(pipOnPasses?.[0]?.draws).toBe(1);
      // Slot 0 in the top-left of the 4x4 PiP renders the live baked red LightFunction.
      expect(pipOn.pipSlot0[0]).toBeGreaterThan(0.8);
      expect(pipOn.pipSlot0[0]).toBeGreaterThan(pipOn.pipSlot0[1] * 2.5);
      // Unused slots in the 4x4 Atlas are cleared to black [0, 0, 0, 1] to prevent white cross-slot bleed.
      expect(pipOn.topRight[0]).toBeLessThan(0.05);
      expect(pipOn.topRight[1]).toBeLessThan(0.05);
      expect(pipOn.topRight[2]).toBeLessThan(0.05);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('bakes Light Function Atlas once across multi-view CameraViews with consistent slot mapping', async () => {
    const world = new World();
    const assets = testAssets(world);
    const lease = host.renderer.attach(world).unwrap();
    const errors: unknown[] = [];
    const unsubscribe = host.renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    try {
      const profile = host.renderer.inspect().profile;
      host.renderer
        .setProfile({
          ...profile,
          renderPath: 'deferred',
          ambientOcclusion: { enabled: false },
        })
        .unwrap();

      const planeMesh = assets.create(createPlaneGeometry(8, 8).unwrap()).unwrap();
      const whiteMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            metallic: 0,
            roughness: 1,
          }),
        )
        .unwrap();

      for (const x of [-20, 20]) {
        world
          .spawn(
            { component: Transform, data: { pos: [x, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: planeMesh } },
            { component: MeshRenderer, data: { materials: [whiteMat] } },
          )
          .unwrap();
      }

      const redMat = registerCookedLfMaterial(world, lfRed);
      const greenMat = registerCookedLfMaterial(world, lfGreen);
      const blueMat = registerCookedLfMaterial(world, lfBlue);
      const cyanMat = registerCookedLfMaterial(world, lfCyan);

      // Left cluster at x = -20: red receiver light (2m from left cam, 40m from right cam)
      world
        .spawn(
          { component: Transform, data: { pos: [-20, 0, 2] } },
          { component: PointLight, data: { color: [1, 1, 1], intensity: 14, range: 10, decay: 2 } },
          {
            component: LightFunction,
            data: { material: redMat, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      // Right cluster at x = +20: green receiver light + 2 tiny close lights that alter per-camera distance order
      world
        .spawn(
          { component: Transform, data: { pos: [20, 0, 2] } },
          { component: PointLight, data: { color: [1, 1, 1], intensity: 14, range: 10, decay: 2 } },
          {
            component: LightFunction,
            data: { material: greenMat, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();
      for (const mat of [blueMat, cyanMat]) {
        world
          .spawn(
            { component: Transform, data: { pos: [20, 0, 3.8] } },
            {
              component: PointLight,
              data: { color: [1, 1, 1], intensity: 0.001, range: 0.4, decay: 2 },
            },
            {
              component: LightFunction,
              data: { material: mat, scale: [1, 1, 1], fadeDistance: 100 },
            },
          )
          .unwrap();
      }

      // Split-screen: View 0 (left half) at x=-20, View 1 (right half) at x=+20
      for (const [index, x] of [
        [0, -20],
        [1, 20],
      ] as const) {
        world
          .spawn(
            { component: Transform, data: { pos: [x, 0, 4] } },
            {
              component: Camera,
              data: {
                projection: 1,
                left: -2,
                right: 2,
                bottom: -2,
                top: 2,
                near: 0.1,
                far: 20,
                aspect: 0.5,
                antialias: 0,
                tonemap: 1,
                bloom: 0,
                clearColor: [0, 0, 0, 1],
              },
            },
            {
              component: CameraView,
              data: { viewport: [index * 0.5, 0, 0.5, 1], order: index },
            },
          )
          .unwrap();
      }

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 2, // 4 slots total
        slotResolution: 64,
        debugPreview: false,
      });

      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const warm = await drawReadyFrame(host.renderer, { source: lease });
      await warm.completed;

      const pending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      const frame = await drawReadyFrame(host.renderer, { source: lease }, ['final-display']);
      (await recorder.frameBoundary()).unwrap();
      const tapeSummary = summarizePasses((await pending).unwrap().bytes);

      const bakePasses = tapeSummary.passes.filter((p) =>
        p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
      );
      expect(bakePasses).toHaveLength(1);
      expect(bakePasses[0]?.draws).toBe(4);

      const observed = (
        await host.renderer.observe(frame, { include: ['final-display'] })
      ).unwrap();
      const obs = observed.observations?.find((entry) => entry.domain === 'final-display');
      if (obs === undefined) throw new Error('Missing final-display observation');

      const leftPixel = readPixel(
        obs.bytes,
        obs.metadata,
        Math.floor(FRAME_SIZE * 0.25),
        FRAME_SIZE >> 1,
      );
      const rightPixel = readPixel(
        obs.bytes,
        obs.metadata,
        Math.floor(FRAME_SIZE * 0.75),
        FRAME_SIZE >> 1,
      );

      expect(leftPixel[0]).toBeGreaterThan(0.2);
      expect(leftPixel[0]).toBeGreaterThan(leftPixel[1] * 2.5);
      expect(rightPixel[1]).toBeGreaterThan(0.2);
      expect(rightPixel[1]).toBeGreaterThan(rightPixel[0] * 2.5);
      expect(errors).toEqual([]);
    } finally {
      unsubscribe();
      lease.dispose();
    }
  });

  it('preserves exact zero and non-zero lighting across cluster back-face, rect-horizon, and zero-modifier spot shadow gates', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const zeroLf = await cookTestLightFunction(
        'lf-zero',
        'test_lf::zero',
        'vec3<f32>(0.0, 0.0, 0.0)',
      );
      for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
        const v = pickFormatVariant(zeroLf.variants, format);
        if (!host.assets.shaderRegistry.findMaterialArtifact(v.shaderKey).ok) {
          host.assets.shaderRegistry.installMaterialArtifact(v.shaderKey, {
            source: v.wgsl,
            paramSchema: [],
          });
        }
      }
      const zeroMat = registerCookedLfMaterial(world, zeroLf);
      const greenMat = registerCookedLfMaterial(world, lfGreen);
      const redMat = registerCookedLfMaterial(world, lfRed);

      // 1. Shadow-casting SpotLight in front of receiver (z = 2.5 -> z = 0) with zero LF modifier -> must contribute 0
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.5] } },
          {
            component: SpotLight,
            data: {
              direction: [0, 0, -1],
              color: [1, 0, 0],
              intensity: 40,
              range: 15,
              innerConeDeg: 25,
              outerConeDeg: 45,
              castShadow: true,
              mapSize: 512,
            },
          },
          {
            component: LightFunction,
            data: { material: zeroMat, scale: [2, 2, 2], fadeDistance: 100 },
          },
        )
        .unwrap();

      // 2. PointLight BEHIND the +Z-facing opaque plane (z = -2.0 -> N.L < 0) with red LF -> must contribute 0
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -2.0] } },
          {
            component: PointLight,
            data: { color: [1, 0.2, 0.2], intensity: 30, range: 15, decay: 2 },
          },
          {
            component: LightFunction,
            data: { material: redMat, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      // 3. RectAreaLight facing AWAY from receiver (+Z emitter at z = 2.0 -> receiver at z = 0 is behind emitter) -> must contribute 0
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.0] } },
          {
            component: RectAreaLight,
            data: { color: [0, 0, 1], intensity: 25, width: 2, height: 2, range: 15 },
          },
          {
            component: LightFunction,
            data: { material: redMat, scale: [2, 2, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 64,
        debugPreview: false,
      });

      const allCulled = await renderAndSample('linear-hdr');
      expect(allCulled.center[0]).toBeLessThan(1e-4);
      expect(allCulled.center[1]).toBeLessThan(1e-4);
      expect(allCulled.center[2]).toBeLessThan(1e-4);

      // 4. Add a front-side PointLight (z = +2.0 -> N.L > 0) with green LF -> receiver lights up green cleanly
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.0] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 12, range: 15, decay: 2 },
          },
          {
            component: LightFunction,
            data: { material: greenMat, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      const frontLit = await renderAndSample('linear-hdr');
      expect(frontLit.center[1]).toBeGreaterThan(0.2);
      expect(frontLit.center[1]).toBeGreaterThan(frontLit.center[0] * 4.0);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('degrades cleanly on <28 sampled-texture devices and applies disabledBrightness', async () => {
    const lowCapCanvas = createOffscreenCanvas(FRAME_SIZE);
    const lowCapRecording = kernelDeviceRecorder();
    // The kernel asks for its adapter's limits; cap the device it receives at 24 sampled
    // textures per stage (<28), so the limit is real rather than reported.
    const gpu = globalThis.navigator.gpu;
    const originalRequestAdapter = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options) => {
      const adapter = await originalRequestAdapter(options);
      if (adapter === null) return adapter;
      const requestDevice = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = (descriptor) =>
        requestDevice({
          ...descriptor,
          requiredLimits: { ...descriptor?.requiredLimits, maxSampledTexturesPerShaderStage: 24 },
        });
      return adapter;
    };
    let lowCapDevice: GPUDevice | undefined;
    const lowHostRes = await createKernelCompatRenderer(lowCapCanvas.canvas, {
      gpuDeviceObserver: {
        async deviceCreated(device) {
          lowCapDevice = device;
          await lowCapRecording.observer.deviceCreated(device);
        },
      },
      bundler: { shaderManifestUrl: manifestUrl },
    }).finally(() => {
      gpu.requestAdapter = originalRequestAdapter;
    });
    expect(lowCapDevice?.limits.maxSampledTexturesPerShaderStage).toBe(24);
    expect(lowHostRes.ok, JSON.stringify(lowHostRes.ok ? {} : lowHostRes.error)).toBe(true);
    if (!lowHostRes.ok) throw new Error('low-cap host failed');
    const lowHost = lowHostRes.value;
    const lowCapRecorder = lowCapRecording.recorder;
    const world = new World({ assets: lowHost.assets });
    const lease = lowHost.renderer.attach(world).unwrap();
    try {
      const planeMesh = world.assets.create(createPlaneGeometry(10, 10).unwrap()).unwrap();
      const whiteMat = world.assets
        .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1 }))
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [whiteMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              projection: 1,
              left: -2,
              right: 2,
              bottom: -2,
              top: 2,
              near: 0.1,
              far: 20,
              aspect: 1,
              antialias: 0,
              tonemap: 1,
              bloom: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();

      const redHandle = registerCookedLfMaterial(world, lfRed);
      const dir = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 2.0 },
          },
          {
            component: LightFunction,
            data: {
              material: redHandle,
              scale: [4, 4, 4],
              fadeDistance: 100,
              disabledBrightness: 0.25,
            },
          },
        )
        .unwrap();

      const sample = async (captureTape = false) => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const warm = await drawReadyFrame(lowHost.renderer, { source: lease });
        await warm.completed;
        const pending = captureTape ? lowCapRecorder.captureFrame() : undefined;
        if (pending !== undefined) (await lowCapRecorder.frameBoundary()).unwrap();
        const frame = await drawReadyFrame(lowHost.renderer, { source: lease }, ['linear-hdr']);
        if (pending !== undefined) (await lowCapRecorder.frameBoundary()).unwrap();
        const observed = (
          await lowHost.renderer.observe(frame, { include: ['linear-hdr'] })
        ).unwrap();
        const obs = observed.observations?.find((entry) => entry.domain === 'linear-hdr');
        if (obs === undefined) throw new Error('Missing linear-hdr observation');
        const center = readPixel(obs.bytes, obs.metadata, FRAME_SIZE >> 1, FRAME_SIZE >> 1);
        const tapeSummary =
          pending !== undefined ? summarizePasses((await pending).unwrap().bytes) : undefined;
        return { center, tapeSummary, stats: readLightFunctionAtlasStats(world) };
      };

      setLightFunctionAtlasSettings(world, { enabled: true, format: 'rgba8unorm' });
      const degradedQuarter = await sample(true);
      expect(degradedQuarter.stats.degraded).toBe(true);
      expect(degradedQuarter.stats.uniqueSlots).toBe(0);
      expect(
        degradedQuarter.tapeSummary?.passes.filter((p) =>
          p.label.includes(LIGHT_FUNCTION_ATLAS_BAKE_LABEL),
        ),
      ).toHaveLength(0);
      // Neutral gray (not red!) scaled to 0.25x.
      expect(Math.abs(degradedQuarter.center[0] - degradedQuarter.center[1])).toBeLessThan(0.02);

      world.set(dir, LightFunction, { disabledBrightness: 1.0 }).unwrap();
      const degradedFull = await sample(false);
      expect(degradedFull.center[0]).toBeGreaterThan(degradedQuarter.center[0] * 3.2);
    } finally {
      lease.dispose();
      lowHost.renderer.dispose();
      (await lowCapRecorder.dispose()).unwrap();
      lowCapCanvas.destroy();
    }
  });

  it('modulates two-sided foliage diffuse transmission and preserves normal-only UV transforms', async () => {
    const { world, assets, registerLf, errors, renderAndSample, cleanup } =
      createReceiverWorld('forward');
    try {
      const zeroLf = await cookTestLightFunction(
        'lf-zero-foliage',
        'test_lf::zero_foliage',
        'vec3<f32>(0.0)',
      );
      const zeroHandle = registerLf(zeroLf);
      const redHandle = registerCookedLfMaterial(world, lfRed);

      // Clear default white plane and spawn a +Z-facing two-sided foliage plane at z = 0.
      const existingMeshEntities = [...world.query({ read: [MeshRenderer] }).unwrap()].map(
        (row) => row.entity,
      );
      for (const entity of existingMeshEntities) {
        world.despawn(entity);
      }
      const planeMesh = assets.create(createPlaneGeometry(10, 10).unwrap()).unwrap();
      const foliageMat = assets
        .create(
          Materials.standard({
            baseColor: [0.18, 0.42, 0.18, 1],
            metallic: 0,
            roughness: 0.8,
            doubleSided: true,
            diffuseTransmission: 0.75,
            diffuseTransmissionColor: [0.85, 0.85, 0.85],
          }),
        )
        .unwrap();
      const foliageEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [foliageMat] } },
        )
        .unwrap();

      // PointLight BEHIND the foliage plane (z = -1.8) shining toward +Z.
      const backLight = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -1.8] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 28, range: 12, decay: 2 },
          },
          {
            component: LightFunction,
            data: { material: zeroHandle, scale: [1, 1, 1], fadeDistance: 100 },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, { enabled: true, format: 'rgba8unorm', edgeSize: 2 });
      const zeroTransmitted = await renderAndSample('linear-hdr');
      expect(zeroTransmitted.center[0]).toBeLessThan(1e-4);
      expect(zeroTransmitted.center[1]).toBeLessThan(1e-4);

      world.set(backLight, LightFunction, { material: redHandle }).unwrap();
      const redTransmitted = await renderAndSample('linear-hdr');
      expect(redTransmitted.center[0]).toBeGreaterThan(0.02);
      expect(redTransmitted.center[0]).toBeGreaterThan(redTransmitted.center[1] * 4);

      // Verify normal-only material retains authored uvTransform scale without baseColorTexture.
      world.despawn(foliageEntity).unwrap();
      world.despawn(backLight).unwrap();
      const normalData = new Uint8Array([
        220, 128, 255, 255, 36, 128, 255, 255, 220, 128, 255, 255, 36, 128, 255, 255,
      ]);
      const normalTex = assets
        .create({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: normalData,
        })
        .unwrap();
      const nearestSampler = assets
        .create({
          kind: 'sampler',
          addressModeU: 'repeat',
          addressModeV: 'repeat',
          minFilter: 'nearest',
          magFilter: 'nearest',
        })
        .unwrap();
      const makeNormalMat = (uvScale: number) =>
        assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              metallic: 0,
              roughness: 0.7,
              normalScale: [1.5, 1.5],
              normalTexture: {
                texture: normalTex,
                sampler: nearestSampler,
                coordinates: { transform: { scale: [uvScale, uvScale] } },
              },
            }),
          )
          .unwrap();
      const mat1x = makeNormalMat(1);
      const mat3x = makeNormalMat(2.5);
      const normalPlane = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [mat1x] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [3, 0, 2] } },
          {
            component: DirectionalLight,
            data: { direction: [-0.8, 0, -0.6], color: [1, 1, 1], intensity: 2.5 },
          },
        )
        .unwrap();

      const sample1x = await renderAndSample('linear-hdr');
      world.set(normalPlane, MeshRenderer, { materials: [mat3x] }).unwrap();
      const sample3x = await renderAndSample('linear-hdr');
      expect(Math.abs(sample1x.center[0] - sample3x.center[0])).toBeGreaterThan(0.02);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('mirrors LightFunction, RectAreaLight, and Atlas settings across RenderPublication frames', async () => {
    const sourceWorld = new World();
    const sourceAssets = testAssets(sourceWorld);
    const identity = { source: 'lf-compat-publication-test', epoch: 1 };
    const publisher = createRenderPublisher(sourceWorld, sourceAssets, identity, host.device?.caps);
    try {
      const planeMesh = sourceAssets.create(createPlaneGeometry(10, 10).unwrap()).unwrap();
      const whiteMat = sourceAssets
        .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1 }))
        .unwrap();
      sourceWorld
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [whiteMat] } },
        )
        .unwrap();
      sourceWorld
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              projection: 1,
              left: -2,
              right: 2,
              bottom: -2,
              top: 2,
              near: 0.1,
              far: 20,
              aspect: 1,
              antialias: 0,
              tonemap: 1,
              bloom: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();

      const greenLfHandle = registerCookedLfMaterial(
        sourceWorld,
        lfGreen,
        host.assets.shaderRegistry,
      );
      // RectAreaLight at z = 2 rotated 180 deg around Y so its +Z emitter faces -Z toward z = 0.
      sourceWorld
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2], quat: [0, 1, 0, 0] } },
          {
            component: RectAreaLight,
            data: { color: [1, 1, 1], intensity: 24, width: 3, height: 3, range: 15 },
          },
          {
            component: LightFunction,
            data: { material: greenLfHandle, scale: [3, 3, 1], fadeDistance: 100 },
          },
        )
        .unwrap();
      setLightFunctionAtlasSettings(sourceWorld, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 2,
        slotResolution: 64,
      });

      sourceWorld.update(1 / 60).unwrap();
      propagateTransforms(sourceWorld).unwrap();
      const c1 = publisher.prepare(0).unwrap();
      const warm = await drawReadyFrame(host.renderer, { publication: c1.message } as never);
      c1.accept();
      await warm.completed;

      sourceWorld.update(1 / 60).unwrap();
      propagateTransforms(sourceWorld).unwrap();
      const c2 = publisher.prepare(1 / 60).unwrap();
      const frame = await drawReadyFrame(host.renderer, { publication: c2.message } as never, [
        'linear-hdr',
      ]);
      c2.accept();
      const observed = (await host.renderer.observe(frame, { include: ['linear-hdr'] })).unwrap();
      const obs = observed.observations?.find((entry) => entry.domain === 'linear-hdr');
      if (obs === undefined) throw new Error('Missing linear-hdr observation');
      const center = readPixel(obs.bytes, obs.metadata, FRAME_SIZE >> 1, FRAME_SIZE >> 1);
      expect(center[1]).toBeGreaterThan(0.06);
      expect(center[1]).toBeGreaterThan(center[0] * 4);
    } finally {
      publisher.dispose();
      sourceAssets.dispose();
    }
  });

  it('renders integer-periodic directional LightFunction seamlessly across repeat UV wrap boundary', async () => {
    const { world, registerLf, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      const periodicLf = await cookTestLightFunction(
        'lf-periodic-2x',
        'test::lf_periodic_2x',
        'vec3<f32>(0.5 + 0.25 * sin(_uv.x * 6.2831853) + 0.25 * cos(_uv.x * 12.5663706 + 0.37))',
      );
      const nonIntegerLf = await cookTestLightFunction(
        'lf-non-integer-175x',
        'test::lf_non_integer_175x',
        'vec3<f32>(0.5 + 0.45 * sin(_uv.x * 1.75 * 6.2831853))',
      );
      const periodicHandle = registerLf(periodicLf);
      const nonIntegerHandle = registerLf(nonIntegerLf);

      // Camera spans world X in [-2, 2] across FRAME_SIZE=96 pixels.
      // Directional projection uses uv = fract(local / scale + 0.5), so with scale=[2,2,2],
      // world X=-1 (pixel boundary x=23|24) lies on the exact u=0/1 wrap seam.
      const dirLight = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: DirectionalLight,
            data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 2.0 },
          },
          {
            component: LightFunction,
            data: {
              material: periodicHandle,
              scale: [2, 2, 2],
              fadeDistance: 100,
              uvMode: 0, // repeat
            },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 128,
      });

      const midY = FRAME_SIZE >> 1;
      const seamX = FRAME_SIZE >> 2;
      const periodicRes = await renderAndSample('linear-hdr');
      const periodicLeft = periodicRes.readAt(seamX - 1, midY)[0];
      const periodicRight = periodicRes.readAt(seamX, midY)[0];
      const periodicInteriorDelta = Math.abs(
        periodicRes.readAt(seamX + 1, midY)[0] - periodicRes.readAt(seamX + 2, midY)[0],
      );
      const periodicJump = Math.abs(periodicLeft - periodicRight);
      // Wrap jump must remain continuous (no crosshair seam).
      expect(periodicJump).toBeLessThan(Math.max(0.03, periodicInteriorDelta * 2.5));

      // Contrast against non-integer 1.75x frequency which produces a sharp wrap seam.
      world.set(dirLight, LightFunction, { material: nonIntegerHandle }).unwrap();
      const seamRes = await renderAndSample('linear-hdr');
      const seamJump = Math.abs(
        seamRes.readAt(seamX - 1, midY)[0] - seamRes.readAt(seamX, midY)[0],
      );
      expect(seamJump).toBeGreaterThan(0.15);
      expect(seamJump).toBeGreaterThan(periodicJump * 4);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('suppresses perspective SpotLight shadow acne on grazing unoccluded wall with default depthBias', async () => {
    const { world, errors, renderAndSample, cleanup } = createReceiverWorld('deferred');
    try {
      // Mirrors L_A2 grazing spot projection onto the z=0 receiver plane (no occluders).
      const spot = world
        .spawn(
          { component: Transform, data: { pos: [0, 2.2, 1.1] } },
          {
            component: SpotLight,
            data: {
              direction: [0, -0.8944, -0.4472],
              color: [1, 1, 1],
              intensity: 30,
              range: 12,
              decay: 2,
              innerConeDeg: 30,
              outerConeDeg: 52,
              castShadow: false,
              mapSize: 512,
              depthBias: 0.00001,
              normalBias: 0,
              nearPlane: 0.25,
              farPlane: 8.5,
            },
          },
        )
        .unwrap();

      setLightFunctionAtlasSettings(world, { enabled: false });
      const unshadowed = await renderAndSample('linear-hdr');

      world.set(spot, SpotLight, { castShadow: true }).unwrap();
      const shadowed = await renderAndSample('linear-hdr');

      const midX = FRAME_SIZE >> 1;
      let checkedPixels = 0;
      let minRatio = 1;
      for (let y = 16; y < FRAME_SIZE - 16; y += 3) {
        const refLum = unshadowed.readAt(midX, y)[0];
        if (refLum > 0.05) {
          const shLum = shadowed.readAt(midX, y)[0];
          const ratio = shLum / refLum;
          if (ratio < minRatio) minRatio = ratio;
          checkedPixels += 1;
        }
      }
      expect(checkedPixels).toBeGreaterThanOrEqual(8);
      // Every lit pixel on the unoccluded grazing wall must stay free of self-shadowing acne rings.
      expect(minRatio).toBeGreaterThan(0.92);
      expect(errors).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

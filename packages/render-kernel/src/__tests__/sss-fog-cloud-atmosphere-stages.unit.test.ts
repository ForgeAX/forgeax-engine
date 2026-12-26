import { World } from '@forgeax/engine-ecs';
import {
  SUBSURFACE_DIFFUSION_COMPACT_WGSL,
  SUBSURFACE_DIFFUSION_WGSL,
} from '@forgeax/engine-shader';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  ANALYTIC_FOG_1X_WGSL,
  ANALYTIC_FOG_BLEND_STATE,
  ANALYTIC_FOG_MSAA_WGSL,
  ANALYTIC_FOG_PASS_NAME,
  ATMOSPHERE_EXTINCTION_BLEND_STATE,
  ATMOSPHERE_FAST_AERIAL_BLEND_STATE,
  ATMOSPHERE_INSCATTER_BLEND_STATE,
  ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME,
  addOpaqueFogPasses,
  createOpaqueFogKernelFeature,
  createOpaqueFogShaderCache,
  forwardOpaqueFogSplit,
  ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL as KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  linearizeAnalyticFogReverseZDepth as linearizeReverseZDepth,
  packAnalyticFogViewUniform,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  type EcsAmbientOcclusionInput,
  type EcsAutowireHostAdapter,
  EcsAutowireSync,
} from '../../../render/src/bridge/feature-syncers.js';
import {
  buildCloudComposeInPlaceWgsl,
  buildCloudDepthMinMaxHalfWgsl,
  CLOUD_DEPTH_MINMAX_HALF_PASS,
  CLOUD_DEPTH_MINMAX_QUARTER_PASS,
  CLOUD_IN_PLACE_RESOLVE_BLEND_STATE,
  CLOUD_KERNEL_FEATURE,
  CLOUD_KERNEL_SHADOW_FEATURE,
  type CloudKernelLayer,
  createCloudKernelFeature,
  standardCloudCompositesInPlace,
} from '../../../render/src/cloud/kernel-feature.js';
import { CLOUD_FRAME } from '../../../render/src/cloud/kernel-wgsl.js';
import {
  type CloudSyncHostAdapter,
  EcsCloudSync,
} from '../../../render/src/cloud/syncer/cloud-sync.js';
import { AmbientOcclusion } from '../../../render/src/components/ambient-occlusion.js';
import { DirectionalLight, SpotLight } from '../../../render/src/components/index.js';
import { VolumetricCloudLayer } from '../../../render/src/components/volumetric-cloud-layer.js';
import { VolumetricFog } from '../../../render/src/volume/component.js';
import type {
  KernelAssetApi,
  KernelBufferDesc,
  KernelOwnedAssetApi,
  KernelShaderProgramDesc,
  KernelTextureDesc,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA16_FLOAT, TEXTURE_FORMAT_RGBA32_FLOAT } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { createPipelineTargets, KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  KernelGraphFrameResources,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
} from '../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import {
  ATMOSPHERE_BACKGROUND_PASS_NAME,
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY,
  ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY,
  ATMOSPHERE_COMPOSITION_PASS_NAME,
  ATMOSPHERE_EXTRAS_KEY,
  ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY,
  buildPreOpaqueAtmosphereBackgroundWgsl,
  createAtmosphereSkyKernelFeature,
  hasPreOpaqueAtmosphereBackground,
  readGraphAtmosphereBundle,
  readGraphAtmosphereCloudSources,
} from '../pipeline/features/atmosphere-sky-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import {
  createSubsurfaceScatterKernelFeature,
  encodeSubsurfaceCompactProfile,
  installDeferredSubsurfaceScatterFeature,
  packSubsurfaceDiffusionParams,
  SUBSURFACE_COMPOSE_PASS_NAME,
  SUBSURFACE_GBUFFER_COMPACT_PIPELINE_CONSTANTS,
  SUBSURFACE_GBUFFER_LAYOUT_OVERRIDE_ID,
  SUBSURFACE_GBUFFER_V2_PIPELINE_CONSTANTS,
  SUBSURFACE_SCATTER_FEATURE_NAME,
} from '../pipeline/features/subsurface-scatter-feature.js';

const GPU_BUF_STORAGE = 0x80;
const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function requireDefined<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function createMockAssets() {
  let nextShader = 10;
  let nextBuffer = 100;
  let nextTexture = 200;
  let nextSampler = 300;
  const shaders: (KernelShaderProgramDesc & { readonly id: ShaderProgramId })[] = [];
  const buffers: (KernelBufferDesc & { readonly id: BufferId })[] = [];
  const textures: (KernelTextureDesc & { readonly id: TextureId })[] = [];

  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(1 as MeshId),
    updateMesh: () => ok(undefined),
    destroyMesh: () => {},
    createTexture: (desc) => {
      const id = ++nextTexture as TextureId;
      textures.push({ ...desc, id });
      return ok(id);
    },
    destroyTexture: () => {},
    createSampler: () => ok(++nextSampler as SamplerId),
    destroySampler: () => {},
    createBuffer: (desc) => {
      const id = ++nextBuffer as BufferId;
      buffers.push({ ...desc, id });
      return ok(id);
    },
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => {},
    registerShaderProgram: (desc) => {
      const id = ++nextShader as ShaderProgramId;
      shaders.push({ ...desc, id });
      return ok(id);
    },
    destroyShaderProgram: () => {},
  };

  return { assets, shaders, buffers, textures };
}

function makeDummyFrame(
  overrides: Partial<KernelStandardPipelineFrame> = {},
): KernelStandardPipelineFrame {
  return {
    width: 1280,
    height: 720,
    sampleCount: 1,
    supportsScene4Bgl: true,
    camera: {
      position: [0, 2, 5],
      viewProj: IDENT_MAT4,
      unjitteredViewProj: IDENT_MAT4,
      near: 0.1,
      far: 1000,
      fov: Math.PI / 3,
      aspect: 1280 / 720,
    },
    lights: [{ kind: 'directional', direction: [0, -0.7, -0.7], color: [1, 1, 1], intensity: 2 }],
    objects: [],
    defaultWhiteTexture: 1 as TextureId,
    defaultBlackTexture: 2 as TextureId,
    defaultNormalTexture: 3 as TextureId,
    defaultShadowTexture: 4 as TextureId,
    defaultShadowSampler: 5 as SamplerId,
    postSampler: 6 as SamplerId,
    linearSampler: 7 as SamplerId,
    ...overrides,
  } as KernelStandardPipelineFrame;
}

interface CapturedRasterPass {
  readonly name: string;
  readonly desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>;
}

function createCapturingBuilder() {
  let nextTexId = 1;
  const createdTextures: Array<{
    readonly name: string;
    readonly format: GPUTextureFormat;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly scale?: number | undefined;
    readonly arrayLayerCount?: number | undefined;
  }> = [];
  const importedTextures: Array<{ readonly name: string; readonly format: GPUTextureFormat }> = [];
  const rasterPasses: CapturedRasterPass[] = [];
  const computePasses: Array<{
    readonly name: string;
    readonly desc?: {
      readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
      readonly prepare?: (
        frame: KernelStandardPipelineFrame,
        resources: KernelGraphFrameResources,
      ) => void;
    };
  }> = [];

  const makeHandle = (name: string, format: GPUTextureFormat): KernelGraphTextureHandle => ({
    kind: 'graph-texture',
    id: nextTexId++,
    name,
    origin: 'transient',
    format,
  });

  const builder = {
    createTexture(
      name: string,
      desc: {
        readonly format: GPUTextureFormat;
        readonly width?: number;
        readonly height?: number;
        readonly scale?: number;
        readonly arrayLayerCount?: number;
      },
    ) {
      createdTextures.push({
        name,
        format: desc.format,
        width: desc.width,
        height: desc.height,
        scale: desc.scale,
        arrayLayerCount: desc.arrayLayerCount,
      });
      return ok(makeHandle(name, desc.format));
    },
    importTexture(name: string, desc: { readonly format: GPUTextureFormat }) {
      importedTextures.push({ name, format: desc.format });
      return ok({ ...makeHandle(name, desc.format), origin: 'imported' as const });
    },
    importSurface(name: string, desc: { readonly format: GPUTextureFormat }) {
      return ok({ ...makeHandle(name, desc.format), origin: 'surface' as const });
    },
    importBuffer(name: string) {
      return ok({ kind: 'graph-buffer' as const, id: nextTexId++, name });
    },
    view(
      texture: KernelGraphTextureHandle,
      desc: { readonly aspect?: 'all' | 'depth-only' | 'stencil-only' },
    ) {
      return {
        kind: 'graph-texture-view' as const,
        texture,
        baseMipLevel: 0,
        baseArrayLayer: 0,
        aspect: desc.aspect ?? 'all',
      };
    },
    addRasterPass(name: string, desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>) {
      rasterPasses.push({ name, desc });
      return ok(undefined);
    },
    addComputePass(
      name: string,
      desc?: {
        readonly prepare?: (
          frame: KernelStandardPipelineFrame,
          resources: KernelGraphFrameResources,
        ) => void;
      },
    ) {
      computePasses.push({ name, desc });
      return ok(undefined);
    },
    addCopyTexturePass: () => ok(undefined),
    addNativeUiPass: () => ok(undefined),
    addCopyBufferPass: () => ok(undefined),
    addMipGenPass: () => ok(undefined),
    addReadbackPass: () => ok(undefined),
    installFeatures: () => ok(undefined),
  };

  return { builder, createdTextures, importedTextures, rasterPasses, computePasses, makeHandle };
}

function runPassPrepareAndEncode(pass: CapturedRasterPass, frame: KernelStandardPipelineFrame) {
  const uniforms: Uint8Array[] = [];
  const boundGraphTextures = new Map<number, KernelGraphTextureRef>();
  const boundRawTextures = new Map<number, TextureId>();
  const scissors: number[][] = [];
  const draws: Array<{ readonly shader: ShaderProgramId; readonly bg: BindingSetId }> = [];

  const resources: KernelGraphFrameResources = {
    writeUniform(bytes) {
      uniforms.push(new Uint8Array(bytes));
      return { offset: 0, length: bytes.byteLength };
    },
    beginBindingSet() {
      const b = {
        bindUniformSlice: () => b,
        bindTexture: (slot: number, id: TextureId) => {
          boundRawTextures.set(slot, id);
          return b;
        },
        bindTextureView: () => b,
        bindSampler: () => b,
        bindBuffer: () => b,
        finish: () => 42 as BindingSetId,
      };
      return b;
    },
    bindTexture(_b, slot, ref) {
      boundGraphTextures.set(slot, ref);
    },
    bindTextureView(_b, slot, ref) {
      boundGraphTextures.set(slot, ref);
    },
    resolveTextureId: () => 1 as TextureId,
    resolveTempTextureId: () => 0 as never,
    resolveBufferId: () => 1 as BufferId,
  };

  pass.desc.prepare?.(frame, resources);
  pass.desc.encode(
    {
      drawFullscreen(shader: ShaderProgramId, bg: BindingSetId) {
        draws.push({ shader, bg });
      },
      setShaderPipeline() {},
      setBindGroup() {},
      draw() {},
      setScissor(...rect: number[]) {
        scissors.push(rect);
      },
    } as never,
    frame,
    resources,
  );
  return { uniforms, boundGraphTextures, boundRawTextures, draws, scissors };
}

describe('Stream B3: Subsurface Scattering (E-P0-8)', () => {
  it('binds deferredGbufSpecular (gbuffer-b) to @binding(16), selects compact @id(64003)=2 shader, and scales by sceneExtent', () => {
    expect(SUBSURFACE_GBUFFER_LAYOUT_OVERRIDE_ID).toBe(64003);
    expect(SUBSURFACE_GBUFFER_V2_PIPELINE_CONSTANTS).toEqual({ 64003: 1 });
    expect(SUBSURFACE_GBUFFER_COMPACT_PIPELINE_CONSTANTS).toEqual({ 64003: 2 });

    const { assets, shaders } = createMockAssets();
    const sss = createSubsurfaceScatterKernelFeature(assets, { hdrFormat: 'rgba16float' }).unwrap();
    expect(sss.featureName).toBe(SUBSURFACE_SCATTER_FEATURE_NAME);
    expect(sss.feature.after).toContain('baked-field');
    expect(sss.feature.after).toContain('kernel.baked-field');
    expect(sss.feature.after).toContain('lumen-hwrt');
    expect(sss.feature.before).not.toContain('baked-field');
    expect(sss.feature.before).not.toContain('lumen-hwrt');
    expect(sss.feature.before).toEqual(
      expect.arrayContaining([
        'kernel.tsr.opaque',
        'kernel.ssr',
        'kernel.opaque-fog',
        'kernel.volumetric-cloud',
      ]),
    );

    const { builder, rasterPasses, makeHandle } = createCapturingBuilder();
    const sceneColor = makeHandle('scene-color', 'rgba16float');
    const sceneDepth = makeHandle('scene-depth', 'depth32float');
    const outputTarget = makeHandle('output', 'rgba8unorm');
    const gbufDiffuse = makeHandle('deferred-sss-diffuse', 'rgba16float');
    const gbufContext = makeHandle('gbuffer-d', 'r32uint');
    const gbufNormal = makeHandle('gbuffer-a', 'r32uint');
    const gbufAlbedo = makeHandle('gbuffer-c', 'r32uint');
    const gbufSpecular = makeHandle('gbuffer-b', 'r32uint');

    const targets = createPipelineTargets({
      sceneColor,
      sceneDepth,
      outputTarget,
      sceneScale: 0.5,
      sceneExtent: { width: 640, height: 360 },
      extras: {
        deferredSubsurfaceDiffuse: gbufDiffuse,
        deferredGbufContext: gbufContext,
        deferredGbufNormalPacked: gbufNormal,
        deferredGbufAlbedo: gbufAlbedo,
        deferredGbufSpecular: gbufSpecular,
      },
    });

    const installed = installDeferredSubsurfaceScatterFeature(
      builder,
      [sss.feature],
      targets,
    ).unwrap();
    expect(installed).toBe(true);
    expect(rasterPasses).toHaveLength(1);
    const composePass = requireDefined(rasterPasses[0], 'subsurface compose pass');
    expect(composePass.name).toBe(SUBSURFACE_COMPOSE_PASS_NAME);
    expect(composePass.desc.reads).toContain(gbufSpecular);

    sss.setParams({ active: true, quality: 'high', profileRgb: [6, 3, 1.5] });
    const frame = makeDummyFrame({ width: 1280, height: 720, renderScale: 0.5 });
    const exec = runPassPrepareAndEncode(composePass, frame);

    // @binding(1) = gbuffer-d (profiles), @binding(16) = gbuffer-b (materialModel / deferredGbufSpecular).
    expect(exec.boundGraphTextures.get(0)).toBe(gbufDiffuse);
    expect(exec.boundGraphTextures.get(1)).toBe(gbufContext);
    expect(exec.boundGraphTextures.get(2)).toBe(gbufNormal);
    expect(exec.boundGraphTextures.get(5)).toBe(gbufAlbedo);
    expect(exec.boundGraphTextures.get(16)).toBe(gbufSpecular);
    expect(exec.boundGraphTextures.get(16)).not.toBe(gbufContext);

    // Compact GBuffer (`r32uint`) selects `SUBSURFACE_DIFFUSION_COMPACT_WGSL` (`standardSceneNormalLayout = 2u`).
    expect(shaders).toHaveLength(1);
    expect(shaders[0]?.code).toBe(SUBSURFACE_DIFFUSION_COMPACT_WGSL);
    expect(shaders[0]?.code).toContain('const standardSceneNormalLayout : u32 = 2u;');

    // Verify `scale.xy` used render-domain `sceneExtent` (640x360), NOT full 1280x720.
    const uboBytes = requireDefined(exec.uniforms[0], 'subsurface uniform');
    const uboF32 = new Float32Array(uboBytes.buffer, uboBytes.byteOffset, 8);
    const uboU32 = new Uint32Array(uboBytes.buffer, uboBytes.byteOffset + 32, 16);
    const expectedFocalY = 0.5 / Math.tan(Math.PI / 6);
    const expectedFocalX = expectedFocalY / (1280 / 720);
    expect(uboF32[4]).toBeCloseTo(0.001 * expectedFocalX * 640, 5);
    expect(uboF32[5]).toBeCloseTo(0.001 * expectedFocalY * 360, 5);
    expect(uboU32[0]).toBe(encodeSubsurfaceCompactProfile([6, 3, 1.5]));

    // Full GBuffer (`rg32uint`) selects full `SUBSURFACE_DIFFUSION_WGSL` (`standardSceneNormalLayout = 1u`).
    const fullCapture = createCapturingBuilder();
    const fullTargets = createPipelineTargets({
      sceneColor: fullCapture.makeHandle('scene-color', 'rgba16float'),
      sceneDepth: fullCapture.makeHandle('scene-depth', 'depth32float'),
      outputTarget: fullCapture.makeHandle('output', 'rgba8unorm'),
      extras: {
        deferredSubsurfaceDiffuse: fullCapture.makeHandle('diff', 'rgba16float'),
        deferredGbufContext: fullCapture.makeHandle('gbuf-d', 'rg32uint'),
        deferredGbufNormalPacked: fullCapture.makeHandle('gbuf-a', 'rg32uint'),
        deferredGbufAlbedo: fullCapture.makeHandle('gbuf-c', 'r32uint'),
        deferredGbufSpecular: fullCapture.makeHandle('gbuf-b', 'r32uint'),
      },
    });
    sss.feature.install(fullCapture.builder, fullTargets).unwrap();
    runPassPrepareAndEncode(
      requireDefined(fullCapture.rasterPasses[0], 'full gbuffer compose pass'),
      frame,
    );
    expect(shaders).toHaveLength(2);
    expect(shaders[1]?.code).toBe(SUBSURFACE_DIFFUSION_WGSL);
    expect(shaders[1]?.code).toContain('const standardSceneNormalLayout : u32 = 1u;');

    // Direct helper test: packSubsurfaceDiffusionParams respects renderScale fallback when sceneExtent omitted.
    const viewF32 = new Float32Array(8);
    const profU32 = new Uint32Array(16);
    packSubsurfaceDiffusionParams(
      makeDummyFrame({ width: 1000, height: 500, renderScale: 0.75 }),
      { active: true, quality: 'low', compactProfiles: [0x112233] },
      viewF32,
      profU32,
    );
    expect(viewF32[3]).toBe(4);
    expect(viewF32[5]).toBeCloseTo(0.001 * expectedFocalY * 375, 5);
    expect(profU32[0]).toBe(0x112233);

    // R1-P0-9: infinite Reverse-Z (`far: Infinity`) never writes Infinity/NaN into SSS UBO.
    const infViewF32 = new Float32Array(8);
    const infProfU32 = new Uint32Array(16);
    packSubsurfaceDiffusionParams(
      makeDummyFrame({
        camera: {
          position: [0, 2, 5],
          viewProj: IDENT_MAT4,
          near: 0.1,
          far: Number.POSITIVE_INFINITY,
          fov: Math.PI / 3,
          aspect: 16 / 9,
        },
      }),
      { active: true, quality: 'high' },
      infViewF32,
      infProfU32,
    );
    for (let i = 0; i < infViewF32.length; i++) {
      expect(Number.isFinite(infViewF32[i])).toBe(true);
    }

    sss.dispose();
  });
});

describe('Stream B3: Volumetric Fog & Autowire (E-P0-9)', () => {
  it('pairs submitted endpoint and scattering histories across cuts, discard, trim and release', () => {
    const { assets } = createMockAssets();
    const pool = new TemporalHistoryPool(assets);
    const fog = createFroxelVolumetricFogFeature(assets, {
      historyPool: pool,
      initialMedia: [
        {
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          extinction: [0.02, 0.02, 0.02],
          anisotropy: 0,
          maxDistance: 40,
          albedo: [1, 1, 1],
        },
      ],
    }).unwrap();
    fog.configureExtent(1024, 576);
    const cap = createCapturingBuilder();
    fog.feature
      .install(
        cap.builder,
        createPipelineTargets({
          sceneColor: cap.makeHandle('hdr', 'rgba16float'),
          sceneDepth: cap.makeHandle('depth', 'depth32float'),
          outputTarget: cap.makeHandle('out', 'rgba8unorm'),
        }),
      )
      .unwrap();
    const key = `${fog.featureName}.scatter3d-history`;
    const frame = makeDummyFrame();
    const prepare = (historyVersion: number) => {
      expect(
        cap.computePasses[0]?.desc?.when?.({
          ...frame,
          camera: { ...frame.camera, historyVersion },
        }),
      ).toBe(true);
      return fog.inspect(undefined).historyValid;
    };
    expect(pool.peekEntryLifecycle(key).committedBytes).toBe(0);
    expect(prepare(0)).toBe(false);
    pool.advanceFrame();
    expect(pool.peekEntryLifecycle(key).committedBytes).toBe(256 * 144 * 64 * 8 * 2);
    expect(prepare(0)).toBe(true);
    pool.discardPendingFrame();
    expect(prepare(0)).toBe(false);
    pool.advanceFrame();
    expect(prepare(1)).toBe(false);
    pool.advanceFrame();
    expect(prepare(1)).toBe(true);
    pool.advanceFrame();
    fog.trimHistory();
    expect(pool.peekEntryLifecycle(key).committedBytes).toBe(0);
    expect(prepare(1)).toBe(false);
    fog.dispose();
    expect(pool.peekEntryLifecycle(key).committedBytes).toBe(0);
    pool.dispose();
  });

  it('bounds packed layers per medium and rejects history across a depth-only resize', () => {
    const { assets } = createMockAssets();
    const pool = new TemporalHistoryPool(assets);
    const medium = {
      lightKind: 'directional',
      lightDirection: [0, -1, 0],
      extinction: [0.02, 0.02, 0.02],
      albedo: [1, 1, 1],
      anisotropy: 0,
      maxDistance: 40,
    } as const;
    const fog = createFroxelVolumetricFogFeature(assets, {
      historyPool: pool,
      initialMedia: [medium],
    }).unwrap();
    const install = (depth3d: number) => {
      const cap = createCapturingBuilder();
      fog.feature
        .install(
          cap.builder,
          createPipelineTargets({
            sceneColor: cap.makeHandle('hdr', 'rgba16float'),
            sceneDepth: cap.makeHandle('depth', 'depth32float'),
            outputTarget: cap.makeHandle('out', 'rgba8unorm'),
          }),
        )
        .unwrap();
      expect(cap.createdTextures.find((t) => t.name === 'volume-vbuffer-a')?.arrayLayerCount).toBe(
        depth3d,
      );
      expect(
        cap.createdTextures.find((t) => t.name === 'volume-integrated-3d')?.arrayLayerCount,
      ).toBe(depth3d);
      return () => {
        expect(cap.computePasses[0]?.desc?.when?.(makeDummyFrame())).toBe(true);
        pool.advanceFrame();
        return fog.inspect().historyValid;
      };
    };
    try {
      const initial = install(64);
      expect(initial()).toBe(false);
      expect(initial()).toBe(true);
      expect(fog.configureExtent(64, 64, 33)).toBe(true);
      const resized = install(33);
      expect(resized()).toBe(false);
      expect(resized()).toBe(true);
      const key = () => fog.feature.topologyKey?.({});
      const single = key();
      expect(fog.setMedia([{ ...medium, anisotropy: 0.4 }])).toBe(false);
      expect(key()).toBe(single);
      expect(resized()).toBe(false);
      expect(fog.setMedia(Array.from({ length: 12 }, () => medium))).toBe(true);
      expect(key()).not.toBe(single);
      expect(fog.inspect().ownerCount).toBe(11);
      install(33);
      fog.configureExtent(64, 64, 128);
      install(128);
      expect(fog.setGlobalFog({ density: 0.1 })).toBe(true);
      install(128);
      fog.configureExtent(64, 64, 4);
      install(4);
    } finally {
      fog.dispose();
      pool.dispose();
    }
  });

  it('projects and restores volume-composite scissors in the HDR attachment coordinates', () => {
    const fog = createFroxelVolumetricFogFeature(createMockAssets().assets, {
      supportsCompute: true,
      froxelTileSize: 4,
      initialMedia: [
        {
          boundsMin: [-2, -2, 0.1],
          boundsMax: [0.844, 2, 0.5],
          extinction: [0.1, 0.1, 0.1],
          albedo: [1, 1, 1],
          anisotropy: 0,
          maxDistance: 20,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
        },
      ],
    }).unwrap();
    try {
      for (const [width, height, outputWidth, outputHeight, right] of [
        [1920, 1080, 3840, 2160, 1785],
        [1368, 768, 2739, 1539, 1276],
        [1920, 1080, 1920, 1080, 1785],
        [3840, 2160, 3840, 2160, 3555],
      ] as const) {
        const scaled = outputWidth !== width;
        const scene = { width, height };
        fog.configureExtent(width, height);
        const cap = createCapturingBuilder();
        const targets = createPipelineTargets({
          sceneColor: cap.makeHandle('hdr', 'rgba16float'),
          sceneDepth: cap.makeHandle('depth', 'depth32float'),
          outputTarget: cap.makeHandle('out', 'rgba8unorm'),
          ...(scaled ? { sceneExtent: scene } : {}),
        });
        fog.feature.install(cap.builder, targets).unwrap();
        const frame = makeDummyFrame(
          scaled ? { width: outputWidth, height: outputHeight, renderScale: 0.5 } : scene,
        );
        expect(cap.computePasses[0]?.desc?.when?.(frame)).toBe(true);
        const composite = cap.rasterPasses[0];
        if (!composite || composite.name !== 'volume-composite')
          throw new Error('Missing fog composite');
        const { scissors, draws } = runPassPrepareAndEncode(composite, frame);
        expect(draws).toHaveLength(1);
        // NDC right edge 0.844, padded by three resolved texels and two scene pixels.
        expect(scissors).toEqual([
          [0, 0, right, height],
          [0, 0, width, height],
        ]);
      }
    } finally {
      fog.dispose();
    }
  });

  it('runs after-transparent with exact ordering, canonical passes, and zero storage buffers on WebGL2 (!supportsCompute)', () => {
    const { assets, buffers } = createMockAssets();
    const noComputeFog = createFroxelVolumetricFogFeature(assets, {
      supportsCompute: false,
    }).unwrap();
    expect(noComputeFog.feature.stage).toBe('after-transparent');
    expect(noComputeFog.feature.after).toEqual(
      expect.arrayContaining([
        'kernel.oit',
        'kernel.vfx',
        'kernel.water-advanced',
        'kernel.volumetric-cloud',
      ]),
    );
    expect(noComputeFog.feature.before).toEqual(
      expect.arrayContaining(['kernel.depth-of-field', 'kernel.taa', 'kernel.tsr']),
    );
    expect(buffers.filter((b) => (b.usage & GPU_BUF_STORAGE) !== 0)).toHaveLength(0);

    const noComputeCap = createCapturingBuilder();
    const noComputeTargets = createPipelineTargets({
      sceneColor: noComputeCap.makeHandle('color', 'rgba16float'),
      sceneDepth: noComputeCap.makeHandle('depth', 'depth32float'),
      outputTarget: noComputeCap.makeHandle('out', 'rgba8unorm'),
    });
    noComputeFog.feature.install(noComputeCap.builder, noComputeTargets).unwrap();
    expect(noComputeCap.computePasses).toHaveLength(0);
    expect(noComputeCap.rasterPasses).toHaveLength(0);
    noComputeFog.dispose();

    const computeMock = createMockAssets();
    const fog = createFroxelVolumetricFogFeature(computeMock.assets, {
      supportsCompute: true,
    }).unwrap();
    const cap = createCapturingBuilder();
    const targets = createPipelineTargets({
      sceneColor: cap.makeHandle('color', 'rgba16float'),
      sceneDepth: cap.makeHandle('depth', 'depth32float'),
      outputTarget: cap.makeHandle('out', 'rgba8unorm'),
    });
    fog.feature.install(cap.builder, targets).unwrap();
    expect(cap.computePasses.map((p) => p.name)).toEqual([
      'volume-inject',
      'volume-temporal',
      'volume-integrate',
    ]);
    expect(cap.rasterPasses.map((p) => p.name)).toEqual(['volume-composite']);
    expect(
      cap.importedTextures.filter(
        (tex) => tex.name === 'volume-scatter-history' || tex.name === 'volume-temporal',
      ),
    ).toEqual([
      { name: 'volume-scatter-history', format: 'rgba16float' },
      { name: 'volume-temporal', format: 'rgba16float' },
    ]);
    expect(noComputeCap.importedTextures).toHaveLength(0);

    // R1-P0-9: infinite Reverse-Z (`far: Infinity`) never writes Infinity/NaN into froxel volumetric fog UBOs.
    const writtenUniforms: Uint8Array[] = [];
    const fogInfFrame = makeDummyFrame({
      camera: {
        position: [0, 2, 5],
        viewProj: IDENT_MAT4,
        unjitteredViewProj: IDENT_MAT4,
        near: 0.1,
        far: Number.POSITIVE_INFINITY,
        fov: Math.PI / 3,
        aspect: 16 / 9,
      },
    });
    const injectPass = cap.computePasses[0];
    injectPass?.desc?.prepare?.(fogInfFrame, {
      writeUniform(bytes) {
        writtenUniforms.push(new Uint8Array(bytes));
        return { offset: 0, length: bytes.byteLength };
      },
      beginBindingSet() {
        const b = {
          bindUniformSlice: () => b,
          bindTexture: () => b,
          bindTextureView: () => b,
          bindSampler: () => b,
          bindBuffer: () => b,
          finish: () => 1 as BindingSetId,
        };
        return b;
      },
      bindTexture() {},
      bindTextureView() {},
      resolveTextureId: () => 1 as TextureId,
      resolveTempTextureId: () => 0 as never,
      resolveBufferId: () => 1 as BufferId,
    });
    expect(writtenUniforms.length).toBeGreaterThan(0);
    for (const buf of writtenUniforms) {
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
      for (let i = 0; i < f32.length; i++) {
        expect(Number.isFinite(f32[i])).toBe(true);
      }
    }
    fog.dispose();
  });

  it('EcsAutowireSync installs volumetric fog at after-transparent and routes AO through pre-opaque HDRP AO', () => {
    const world = new World();
    world
      .spawn({
        component: VolumetricFog,
        data: {
          extinction: new Float32Array([0.05, 0.05, 0.05]),
          albedo: new Float32Array([0.8, 0.85, 0.9]),
        },
      })
      .unwrap();
    world
      .spawn({
        component: AmbientOcclusion,
        data: { enabled: true, radius: 1.5, intensity: 1.4, bias: 0.03, power: 1.8 },
      })
      .unwrap();

    let fogStage: string | undefined;
    let gtaoCalled = false;
    let preOpaqueAo: EcsAmbientOcclusionInput | undefined;
    const host: EcsAutowireHostAdapter = {
      outputFormat: 'rgba8unorm',
      enableAtmosphereSky: () => ok({} as never),
      setPreOpaqueAoConfig(cfg) {
        preOpaqueAo = cfg;
      },
      enableGtao() {
        gtaoCalled = true;
        return ok({} as never);
      },
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({} as never),
      enableSmaa: () => ok({} as never),
      enableVolumetricFog(opts) {
        fogStage = opts?.stage;
        return ok({
          featureName: opts?.name ?? 'kernel.volumetric-fog',
          setMedia: () => false,
          configureExtent: () => false,
          setLightFunctionAtlas: () => {},
        } as never);
      },
      enableLumenHwrt: () => ok({} as never),
      setFeatureEnabled: () => true,
    };

    const sync = new EcsAutowireSync();
    sync.sync(world, host);
    expect(fogStage).toBe('after-transparent');
    expect(gtaoCalled).toBe(false);
    expect(preOpaqueAo).toMatchObject({
      enabled: true,
      radius: expect.closeTo(1.5, 4),
      intensity: expect.closeTo(1, 4),
      bias: expect.closeTo(0.03, 4),
      power: expect.closeTo(1.8, 4),
    });
    expect(sync.getAmbientOcclusionInput()).toEqual(preOpaqueAo);
  });

  it('admits only explicitly linked spots with both dynamic and volumetric shadows', () => {
    const world = new World();
    const shadows: unknown[] = [];
    const host: EcsAutowireHostAdapter = {
      outputFormat: 'rgba8unorm',
      enableAtmosphereSky: () => ok({} as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({} as never),
      enableSmaa: () => ok({} as never),
      enableLumenHwrt: () => ok({} as never),
      setFeatureEnabled: () => true,
      enableVolumetricFog(opts) {
        return ok({
          featureName: opts?.name ?? 'kernel.volumetric-fog',
          setMedia: (media: readonly { spotLight?: { shadowEntity?: number } }[]) => {
            for (const m of media) shadows.push(m.spotLight?.shadowEntity);
            return false;
          },
        } as never);
      },
    };
    const sync = new EcsAutowireSync();
    sync.sync(world, host);
    expect(sync.getVolumetricFogHandle()).toBeUndefined();
    const ids = [
      { castShadow: true },
      { castVolumetricShadow: true },
      { castShadow: true, castVolumetricShadow: true },
    ].map((data) => {
      const light = world.spawn({ component: SpotLight, data }).unwrap();
      world
        .spawn({
          component: VolumetricFog,
          data: { light, extinction: new Float32Array([0.05, 0.05, 0.05]) },
        })
        .unwrap();
      return Number(light);
    });
    sync.sync(world, host);
    expect(shadows).toEqual([undefined, undefined, ids[2]]);
  });

  it('EcsAutowireSync applies Planckian Kelvin temperature to VolumetricFog directional light scattering', () => {
    const world = new World();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0.3, -0.8, 0.5]),
          color: new Float32Array([1, 1, 1]),
          useTemperature: true,
          temperature: 4000,
          intensity: 6,
          castShadow: true,
        },
      })
      .unwrap();
    world
      .spawn({
        component: VolumetricFog,
        data: {
          extinction: new Float32Array([0.02, 0.02, 0.02]),
          albedo: new Float32Array([0.9, 0.9, 0.9]),
        },
      })
      .unwrap();

    let capturedMedia: readonly { readonly lightColor?: readonly [number, number, number] }[] = [];
    const host: EcsAutowireHostAdapter = {
      outputFormat: 'rgba8unorm',
      enableAtmosphereSky: () => ok({} as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({} as never),
      enableSmaa: () => ok({} as never),
      enableVolumetricFog(opts) {
        return ok({
          featureName: opts?.name ?? 'kernel.volumetric-fog',
          setMedia: (
            media: readonly { readonly lightColor?: readonly [number, number, number] }[],
          ) => {
            capturedMedia = media;
            return false;
          },
          configureExtent: () => false,
          setLightFunctionAtlas: () => {},
        } as never);
      },
      enableLumenHwrt: () => ok({} as never),
      setFeatureEnabled: () => true,
    };

    const sync = new EcsAutowireSync();
    sync.sync(world, host);
    expect(capturedMedia.length).toBe(1);
    expect(capturedMedia[0]).toMatchObject({ primaryLightUnits: 'photometric' });
    const lc = capturedMedia[0]?.lightColor;
    expect(lc).toBeDefined();
    if (lc !== undefined) {
      expect(lc[0]).toBeGreaterThan(lc[1]);
      expect(lc[1]).toBeGreaterThan(lc[2]);
    }
  });
});

describe('Stream B3: Volumetric Cloud (E-P0-10)', () => {
  it('uses kernel.volumetric-cloud naming, ordering, depth-minmax pyramid, in-place resolve, and atmosphereCloudSources', () => {
    expect(CLOUD_KERNEL_FEATURE).toBe('kernel.volumetric-cloud');
    expect(CLOUD_KERNEL_SHADOW_FEATURE).toBe('kernel.volumetric-cloud.shadow');
    expect(standardCloudCompositesInPlace()).toBe(true);
    expect(standardCloudCompositesInPlace({ samplesMotionInput: true })).toBe(false);

    const { assets, shaders } = createMockAssets();
    const historyPool = new TemporalHistoryPool(assets);
    const cloud = createCloudKernelFeature(assets, {
      historyPool,
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: false,
    }).unwrap();

    expect(cloud.feature.name).toBe('kernel.volumetric-cloud');
    expect(cloud.shadowFeature.name).toBe('kernel.volumetric-cloud.shadow');
    expect(cloud.feature.stage).toBe('after-opaque');
    expect(cloud.feature.after).toEqual([
      'kernel.subsurface-scatter',
      'kernel.ssr',
      'kernel.atmosphere-sky.aerial',
      'kernel.opaque-fog',
    ]);
    expect(cloud.feature.before).toEqual(['kernel.points-lines', 'kernel.water-advanced']);

    // In-place compose shader omits t_color and registers premultiplied transmittance blend.
    expect(buildCloudComposeInPlaceWgsl(false)).not.toContain('var t_color');
    const inPlaceShader = shaders.find(
      (s) => s.label === 'kernel.volumetric-cloud.compose.in-place',
    );
    expect(inPlaceShader?.colorTargets?.[0]?.blendState).toEqual(
      CLOUD_IN_PLACE_RESOLVE_BLEND_STATE,
    );

    const cap = createCapturingBuilder();
    const sceneColor = cap.makeHandle('scene-color', 'rgba16float');
    const sceneDepth = cap.makeHandle('scene-depth', 'depth32float');
    const atmoTrans = cap.makeHandle('atmo-trans', 'rgba16float');
    const atmoDistant = cap.makeHandle('atmo-distant', 'rgba16float');
    const targets = createPipelineTargets({
      sceneColor,
      sceneDepth,
      outputTarget: cap.makeHandle('out', 'rgba8unorm'),
      extras: {
        [ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY]: {
          transmittance: atmoTrans,
          distantSkyLight: atmoDistant,
        } as unknown as KernelGraphTextureHandle,
      },
    });

    cloud.shadowFeature.install(cap.builder, targets).unwrap();
    cloud.feature.install(cap.builder, targets).unwrap();

    const passNames = cap.rasterPasses.map((p) => p.name);
    expect(passNames).toEqual([
      'cloud-layer-shadow',
      'cloud-layer-shadow-filter',
      'cloud-layer-shadow-filter-2',
      'cloud-layer-shadow-filter-3',
      'cloud-layer-shadow-filter-4',
      CLOUD_DEPTH_MINMAX_HALF_PASS,
      CLOUD_DEPTH_MINMAX_QUARTER_PASS,
      'cloud-sampled-trace',
      'cloud-analytic-trace',
      'cloud-mode0-probe',
      'cloud-layer-transport',
      'cloud-layer-resolve',
    ]);

    // Depth min/max textures are rg16float half and quarter; NO full-res cloud output texture allocated!
    expect(cap.createdTextures).toContainEqual(
      expect.objectContaining({
        name: CLOUD_DEPTH_MINMAX_HALF_PASS,
        format: 'rg16float',
        scale: 0.5,
      }),
    );
    expect(cap.createdTextures).toContainEqual(
      expect.objectContaining({
        name: CLOUD_DEPTH_MINMAX_QUARTER_PASS,
        format: 'rg16float',
        scale: 0.25,
      }),
    );
    expect(cap.createdTextures.some((t) => t.name.endsWith('.output'))).toBe(false);

    // In-place resolve blends directly onto sceneColor with loadOp='load' and does not read sceneColor.
    const resolvePass = requireDefined(
      cap.rasterPasses.find((p) => p.name === 'cloud-layer-resolve'),
      'cloud-layer-resolve pass',
    );
    expect(resolvePass.desc.colorAttachments[0]?.target).toBe(sceneColor);
    expect(resolvePass.desc.colorAttachments[0]?.loadOp).toBe('load');
    expect(resolvePass.desc.reads).not.toContain(sceneColor);
    expect(targets.currentColor).toBe(sceneColor);

    // Trace pass reads quarter depth min/max + atmosphereCloudSources.
    const tracePass = requireDefined(
      cap.rasterPasses.find((p) => p.name === 'cloud-sampled-trace'),
      'cloud-sampled-trace pass',
    );
    expect(tracePass.desc.reads).toEqual(expect.arrayContaining([atmoTrans, atmoDistant]));

    // EcsCloudSync forwards atmosphereSources into CloudKernelLayer and toggles 'kernel.volumetric-cloud'.
    const world = new World();
    world.spawn({ component: VolumetricCloudLayer, data: { enabled: true } }).unwrap();
    const toggled: Array<{ name: string; enabled: boolean }> = [];
    let syncedLayer: unknown;
    const syncHost: CloudSyncHostAdapter = {
      enableCloudLayer: () =>
        ok({
          ...cloud,
          setLayer(layer) {
            syncedLayer = layer;
            return cloud.setLayer(layer);
          },
        }),
      setFeatureEnabled(name, enabled) {
        toggled.push({ name, enabled });
        return true;
      },
      resolveCloudTexture: () => undefined,
      surfaceCloudShadow: true,
    };
    const ecsCloudSync = new EcsCloudSync();
    ecsCloudSync.sync(
      world,
      syncHost,
      { towardSun: [0, 0.7, 0.7], color: [1, 1, 1], intensity: 2 },
      [0.3, 0.4, 0.5],
      undefined,
      { transmittance: 501 as TextureId, distantSkyLight: 502 as TextureId },
    );
    expect(toggled).toContainEqual({ name: 'kernel.volumetric-cloud', enabled: true });
    expect((syncedLayer as { atmosphereSources?: unknown })?.atmosphereSources).toEqual({
      transmittance: 501,
      distantSkyLight: 502,
    });

    // R1-P0-7 & R1-P1-4 checks:
    // 1. MSAA depth min/max reduces across ALL 4 samples (`0..3`), not just sample 0.
    const msaaMinMaxWgsl = buildCloudDepthMinMaxHalfWgsl(true);
    expect(msaaMinMaxWgsl).toContain('for (var s = 0; s < 4; s += 1)');
    expect(msaaMinMaxWgsl).toContain('textureLoad(opaqueDepth, px, s)');

    // 2. Dynamic pass name switching (`cloud-sampled-trace` vs `cloud-analytic-trace`) via setLayer().
    const sampledPass = requireDefined(
      cap.rasterPasses.find((p) => p.name === 'cloud-sampled-trace'),
      'cloud-sampled-trace',
    );
    const analyticPass = requireDefined(
      cap.rasterPasses.find((p) => p.name === 'cloud-analytic-trace'),
      'cloud-analytic-trace',
    );
    const baseCloudLayer: CloudKernelLayer = {
      medium: 'sampled',
      bottomMeters: 1500,
      thicknessMeters: 2000,
      entryLimitMeters: 50000,
      traceLimitMeters: 50000,
      layoutScaleMeters: 20000,
      coverageBias: 0,
      extinctionPerMeter: 0.01,
      albedo: [0.9, 0.9, 0.9, 1],
      weights: [1, 1, 1, 1, 0.2],
      windOffsetMeters: [0, 0, 0],
      useDetail: false,
      skipEmpty: true,
      viewSampleCountScale: 1,
      viewMinSamples: 2,
      viewDistanceToMaxSamplesMeters: 15000,
      viewTraceDownsample: 4,
      stopTransmittance: 0.01,
      viewBlueNoise: false,
      phase: [0.5, -0.2, 0.5],
      multipleScattering: [0.5, 0.5, 0.5, 1],
      selfShadow: false,
      shadowSamples: 4,
      shadowDistanceMeters: 1000,
      skyRadiance: [0.2, 0.3, 0.4],
      skyLight: true,
      directionToLight: [0, 0.7, 0.7],
      sunIlluminance: [3, 3, 3],
      emissivePerMeter: [0, 0, 0],
      diagnosticMode: 1,
      groundSolarTransmittance: [0.8, 0.6, 0.4],
      historyEpoch: 1,
    };
    cloud.setLayer(baseCloudLayer).unwrap();
    expect(sampledPass.desc.when?.(makeDummyFrame())).toBe(true);
    expect(analyticPass.desc.when?.(makeDummyFrame())).toBe(false);
    // Trace shader replaces stub AtmosphereMedium with real Bruneton transmittance LUT lookup!
    const traceShader = shaders.find((s) => s.label === 'kernel.volumetric-cloud.trace.sampled');
    expect(traceShader?.code).toContain('originRadius: vec4f');
    expect(traceShader?.code).toContain('textureSampleLevel(transmittance, filtering, subUv, 0.0)');
    // !supportsCompute uses rgba16float probe texture & shader (zero rgba32float)!
    const probeShader = shaders.find((s) => s.label === 'kernel.volumetric-cloud.probe.sampled');
    expect(probeShader?.colorFormats).toEqual(['rgba16float']);
    expect(
      cap.importedTextures.find((t) => t.name === 'kernel.volumetric-cloud.probe')?.format,
    ).toBe('rgba16float');
    // Execute trace prepare to verify AtmosphereMedium + groundSolar packed into CloudFrame UBO.
    const traceExec = runPassPrepareAndEncode(sampledPass, makeDummyFrame());
    const cloudUboBytes = requireDefined(traceExec.uniforms[0], 'cloud frame uniform');
    const cloudUboF32 = new Float32Array(
      cloudUboBytes.buffer,
      cloudUboBytes.byteOffset,
      CLOUD_FRAME.floats,
    );
    expect(cloudUboF32[CLOUD_FRAME.skyAmbient + 3]).toBe(1);
    expect(cloudUboF32[CLOUD_FRAME.environment]).toBe(1);
    expect(cloudUboF32[CLOUD_FRAME.groundSolar]).toBeCloseTo(0.8, 5);
    expect(cloudUboF32[CLOUD_FRAME.atmosphereOriginRadius + 3]).toBeCloseTo(6360, 3);
    expect(cloudUboF32[CLOUD_FRAME.atmosphereGeometry]).toBeCloseTo(60, 3);

    cloud.setLayer({ ...baseCloudLayer, medium: 'analytic' }).unwrap();
    expect(sampledPass.desc.when?.(makeDummyFrame())).toBe(false);
    expect(analyticPass.desc.when?.(makeDummyFrame())).toBe(true);

    // 3. Odd sceneExtent (`1365x769`) sizes minmax half (`683x385`) and quarter (`342x193`) explicitly.
    const oddMock = createMockAssets();
    const oddPool = new TemporalHistoryPool(oddMock.assets);
    const oddCloud = createCloudKernelFeature(oddMock.assets, {
      historyPool: oddPool,
      supportsCompute: false,
      supportsMsaaDepth: false,
    }).unwrap();
    const oddCap = createCapturingBuilder();
    const oddTargets = createPipelineTargets({
      sceneColor: oddCap.makeHandle('scene-color', 'rgba16float'),
      sceneDepth: oddCap.makeHandle('scene-depth', 'depth32float'),
      outputTarget: oddCap.makeHandle('out', 'rgba8unorm'),
      sceneExtent: { width: 1365, height: 769 },
    });
    oddCloud.feature.install(oddCap.builder, oddTargets).unwrap();
    expect(oddCap.createdTextures).toContainEqual(
      expect.objectContaining({ name: CLOUD_DEPTH_MINMAX_HALF_PASS, width: 683, height: 385 }),
    );
    expect(oddCap.createdTextures).toContainEqual(
      expect.objectContaining({ name: CLOUD_DEPTH_MINMAX_QUARTER_PASS, width: 342, height: 193 }),
    );
    oddCloud.setLayer({ ...baseCloudLayer, diagnosticMode: 1 }).unwrap();
    expect(oddMock.textures.some((t) => t.format === TEXTURE_FORMAT_RGBA32_FLOAT)).toBe(false);
    expect(oddMock.textures.some((t) => t.format === TEXTURE_FORMAT_RGBA16_FLOAT)).toBe(true);
    oddCloud.dispose();
    oddPool.dispose();

    cloud.dispose();
    historyPool.dispose();
  });
});

describe('Stream B3: Pre-Opaque Atmosphere & Analytic Opaque Fog (E-P0-13, CAP-P0-11, DTL-P0-6)', () => {
  it.each([
    true,
    false,
  ])('shares the mobile AP layer count with the producer and consumer (compute %s)', (supportsCompute) => {
    const mock = createMockAssets();
    const atmo = createAtmosphereSkyKernelFeature(mock.assets, {
      supportsCompute,
      aerialPerspectiveQuality: 'fast',
      fastAerialDepth: 4,
      sampleCountMaxPerSlice: 1,
    }).unwrap();
    const cap = createCapturingBuilder();
    const targets = createPipelineTargets({
      sceneColor: cap.makeHandle('scene', 'rgba16float'),
      sceneDepth: cap.makeHandle('depth', 'depth32float'),
      outputTarget: cap.makeHandle('out', 'rgba8unorm'),
    });
    atmo.feature.install(cap.builder, targets).unwrap();
    const bundle = readGraphAtmosphereBundle(targets);
    const ubo = new Float32Array(352);
    bundle?.packViewUniform(ubo, makeDummyFrame({}));
    expect(ubo[316]).toBe(-1);
    expect((ubo[319] ?? 0) >>> 8).toBe(4);
    expect(bundle?.isFastAerialPerspective()).toBe(true);
    atmo.setParams({ aerialPerspectiveQuality: 'rgb', skyAtmosphereAffectsHeightFog: false });
    bundle?.packViewUniform(ubo, makeDummyFrame({}));
    expect(ubo[319]).toBeLessThan(16);
    expect((ubo[319] ?? 0) & 8).toBe(8);
    atmo.setParams({ aerialPerspectiveQuality: 'fast', sampleCountMaxPerSlice: 3 });
    bundle?.packViewUniform(ubo, makeDummyFrame({}));
    expect(ubo[316]).toBe(-3);
    expect((ubo[319] ?? 0) >>> 8).toBe(4);
    atmo.dispose();
  });

  it('runs LUTs pre-opaque and sky background post-opaque by default (UE 5.8.1), preserves opt-in pre-opaque background, publishes atmosphereCloudSources, and uses rgba16float on WebGL2', () => {
    // 1. Default compute path (UE 5.8.1): compute LUTs pre-opaque; sky background + aerial composition post-opaque.
    const computeMock = createMockAssets();
    const atmoCompute = createAtmosphereSkyKernelFeature(computeMock.assets, {
      supportsCompute: true,
    }).unwrap();
    expect(atmoCompute.feature.stage).toBe('before-opaque');
    expect(hasPreOpaqueAtmosphereBackground([atmoCompute.feature])).toBe(false);
    expect(atmoCompute.aerialFeature?.stage).toBe('after-opaque');
    expect(atmoCompute.aerialFeature?.after).toEqual(
      expect.arrayContaining(['kernel.ssr', 'kernel.opaque-fog', 'lumen-hwrt']),
    );
    expect(atmoCompute.aerialFeature?.before).toEqual(
      expect.arrayContaining(['kernel.volumetric-cloud', 'kernel.water-advanced']),
    );

    const compCap = createCapturingBuilder();
    const sceneColor = compCap.makeHandle('scene-color', 'rgba16float');
    const sceneDepth = compCap.makeHandle('scene-depth', 'depth32float');
    const compTargets = createPipelineTargets({
      sceneColor,
      sceneDepth,
      outputTarget: compCap.makeHandle('out', 'rgba8unorm'),
    });
    atmoCompute.feature.install(compCap.builder, compTargets).unwrap();
    expect(compCap.computePasses.map((p) => p.name)).toEqual([
      'atmosphere-transmittance',
      'atmosphere-multiple-scattering',
      'atmosphere-distant-sky-light',
      'atmosphere-sky-view',
      'atmosphere-aerial-perspective',
      'atmosphere-aerial-perspective-fast',
    ]);
    expect(compCap.rasterPasses.map((p) => p.name)).toEqual([]);
    expect(buildPreOpaqueAtmosphereBackgroundWgsl()).not.toContain('atmosphereDepth');

    // Extras published for clouds, opaque solar transmittance, and addOpaqueFogPasses.
    const cloudSources = readGraphAtmosphereCloudSources(compTargets);
    expect(cloudSources?.transmittance).toBeDefined();
    expect(cloudSources?.multipleScattering).toBeDefined();
    expect(cloudSources?.distantSkyLight).toBeDefined();
    const bundle = readGraphAtmosphereBundle(compTargets);
    expect(bundle?.aerialPerspective).toBeDefined();
    expect(compTargets.extras[ATMOSPHERE_EXTRAS_KEY]).toBeDefined();

    // R1-P0-9: infinite Reverse-Z (`far: Infinity`) never writes Infinity/NaN into atmosphere UBO.
    const atmoUbo = new Float32Array(352);
    bundle?.packViewUniform(
      atmoUbo,
      makeDummyFrame({
        camera: {
          position: [0, 2, 5],
          viewProj: IDENT_MAT4,
          near: 0.1,
          far: Number.POSITIVE_INFINITY,
        },
      }),
    );
    for (let i = 0; i < atmoUbo.length; i++) {
      expect(Number.isFinite(atmoUbo[i])).toBe(true);
    }

    // Post-opaque aerialFeature reuses pre-opaque LUTs, emits depth-tested atmosphere-background +
    // atmosphere-opaque-composition, and sets ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY.
    requireDefined(atmoCompute.aerialFeature, 'aerialFeature')
      .install(compCap.builder, compTargets)
      .unwrap();
    expect(compCap.rasterPasses.map((p) => p.name)).toEqual([
      ATMOSPHERE_BACKGROUND_PASS_NAME,
      ATMOSPHERE_COMPOSITION_PASS_NAME,
    ]);
    const bgPass = requireDefined(compCap.rasterPasses[0], 'atmosphere-background pass');
    expect(bgPass.desc.colorAttachments[0]?.loadOp).toBe('load');
    const air = requireDefined(compCap.rasterPasses[1], 'atmosphere composition').desc;
    expect(air.allowEarlyWhen).toBe(true);
    expect(air.colorAttachments[0]).toMatchObject({
      target: sceneColor,
      loadOp: 'load',
      storeOp: 'store',
    });
    const active = requireDefined(air.when, 'aerial predicate');
    expect(active(makeDummyFrame())).toBe(true);
    atmoCompute.setParams({ aerialPerspectiveDistanceScale: 0 });
    expect(active(makeDummyFrame())).toBe(false);
    expect(
      active(
        makeDummyFrame({
          fog: {
            mode: 'height',
            color: [0.5, 0.6, 0.7],
            density: 0.02,
            heightFalloff: 0.1,
            maxOpacity: 0.9,
          },
        }),
      ),
    ).toBe(true);
    atmoCompute.setParams({ aerialPerspectiveDistanceScale: 1 });
    expect(active(makeDummyFrame())).toBe(true);
    expect(compTargets.extras[ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY]).toBe(sceneColor);

    // R1-P1-3: when frame.sampleCount === 4 but no targets.extras.msaaColor exists (target is 1x sceneColor),
    // atmosphere-background MUST draw with a 1x shader (never sampleCount=4 shader on 1x target!).
    const bgExec4xOn1x = runPassPrepareAndEncode(bgPass, makeDummyFrame({ sampleCount: 4 }));
    const bgDrawnShader = computeMock.shaders.find((s) => s.id === bgExec4xOn1x.draws[0]?.shader);
    expect(bgDrawnShader?.sampleCount ?? 1).toBe(1);

    // Explicit opt-in `stage: 'before-opaque'` preserves legacy pre-opaque clear background (zero depth read).
    const preOptMock = createMockAssets();
    const atmoPre = createAtmosphereSkyKernelFeature(preOptMock.assets, {
      supportsCompute: true,
      stage: 'before-opaque',
    }).unwrap();
    expect(hasPreOpaqueAtmosphereBackground([atmoPre.feature])).toBe(true);
    const preCap = createCapturingBuilder();
    const preColor = preCap.makeHandle('scene-color', 'rgba16float');
    const preDepth = preCap.makeHandle('scene-depth', 'depth32float');
    const preTargets = createPipelineTargets({
      sceneColor: preColor,
      sceneDepth: preDepth,
      outputTarget: preCap.makeHandle('out', 'rgba8unorm'),
    });
    atmoPre.feature.install(preCap.builder, preTargets).unwrap();
    expect(preCap.rasterPasses.map((p) => p.name)).toEqual([ATMOSPHERE_BACKGROUND_PASS_NAME]);
    expect(preCap.rasterPasses[0]?.desc.colorAttachments[0]?.loadOp).toBe('clear');
    expect(preCap.rasterPasses[0]?.desc.reads?.some((r) => r === preDepth)).toBe(false);
    expect(preTargets.extras[ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY]).toBe(preColor);
    atmoPre.dispose();

    // R1-P0-8 / R4-P0-9: running addOpaqueFogPasses AFTER aerialFeature emits ZERO duplicate passes!
    const dupFogCache = createOpaqueFogShaderCache(computeMock.assets);
    const dupCap = createCapturingBuilder();
    addOpaqueFogPasses(dupCap.builder, {
      shaders: dupFogCache,
      color: sceneColor,
      depth: sceneDepth,
      atmosphere: bundle,
      targets: compTargets,
    }).unwrap();
    expect(dupCap.rasterPasses).toHaveLength(0);
    dupFogCache.dispose();
    atmoCompute.dispose();

    // 2. WebGL2 non-compute path: -fragment LUTs and ZERO rgba32float render targets (CAP-P0-11).
    const glMock = createMockAssets();
    const atmoGl = createAtmosphereSkyKernelFeature(glMock.assets, {
      supportsCompute: false,
    }).unwrap();
    atmoGl.syncIbl?.(true, 'sig-1');
    const glCap = createCapturingBuilder();
    const glTargets = createPipelineTargets({
      sceneColor: glCap.makeHandle('scene-color', 'rgba16float'),
      sceneDepth: glCap.makeHandle('scene-depth', 'depth32float'),
      outputTarget: glCap.makeHandle('out', 'rgba8unorm'),
    });
    atmoGl.feature.install(glCap.builder, glTargets).unwrap();
    requireDefined(atmoGl.iblFeature, 'iblFeature').install(glCap.builder, glTargets).unwrap();
    requireDefined(atmoGl.aerialFeature, 'aerialFeature')
      .install(glCap.builder, glTargets)
      .unwrap();

    expect(glCap.computePasses).toHaveLength(0);
    expect(glCap.rasterPasses.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        'atmosphere-transmittance-fragment',
        'atmosphere-multiple-scattering-fragment',
        'atmosphere-distant-sky-light-fragment',
        'atmosphere-sky-view-fragment',
        'atmosphere-packed-medium-fragment',
        'atmosphere-packed-aerial-fragment',
        ATMOSPHERE_BACKGROUND_PASS_NAME,
      ]),
    );
    expect(glMock.textures.some((t) => t.format === TEXTURE_FORMAT_RGBA32_FLOAT)).toBe(false);
    expect(glCap.importedTextures.some((t) => t.format === 'rgba32float')).toBe(false);
    expect(
      glMock.shaders.some((s) => s.colorTargets?.some((ct) => ct.format === 'rgba32float')),
    ).toBe(false);
    atmoGl.dispose();
  });

  it('addOpaqueFogPasses handles standalone 1x/4x MSAA analytic-fog, full atmosphere fast/RGB, forwardOpaqueFogSplit, and infinite Reverse-Z', () => {
    // Infinite Reverse-Z depth linearizer (DTL-P0-6).
    expect(linearizeReverseZDepth(0.5, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.2, 6);
    expect(Number.isFinite(linearizeReverseZDepth(0.0, 0.1, Number.POSITIVE_INFINITY))).toBe(true);
    expect(linearizeReverseZDepth(1.0, 0.1, 1000)).toBeCloseTo(0.1, 6);
    expect(linearizeReverseZDepth(0.0, 0.1, 1000)).toBeCloseTo(1000, 3);
    expect(linearizeReverseZDepth(0.5, 1, 101, true)).toBeCloseTo(51, 5);
    expect(KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL).toContain(
      'near_z / max(d + (1.0 - d) * near_z * inv_far, 1e-7)',
    );

    // forwardOpaqueFogSplit contract (requires full atmosphere: atmosphere === true && atmosphereBackgroundOnly !== true).
    expect(
      forwardOpaqueFogSplit({
        atmosphere: true,
        analyticFog: true,
        clouds: false,
        hasUnfoggedOpaque: true,
      }),
    ).toBe(true);
    expect(
      forwardOpaqueFogSplit({
        atmosphere: false,
        analyticFog: true,
        clouds: false,
        hasUnfoggedOpaque: true,
      }),
    ).toBe(false);
    expect(
      forwardOpaqueFogSplit({
        atmosphere: true,
        atmosphereBackgroundOnly: true,
        analyticFog: true,
        clouds: false,
        hasUnfoggedOpaque: true,
      }),
    ).toBe(false);
    expect(
      forwardOpaqueFogSplit({ analyticFog: true, clouds: false, hasUnfoggedOpaque: true }),
    ).toBe(false);
    expect(
      forwardOpaqueFogSplit({
        atmosphere: true,
        analyticFog: true,
        clouds: true,
        hasUnfoggedOpaque: true,
      }),
    ).toBe(false);
    expect(
      forwardOpaqueFogSplit({
        atmosphere: true,
        analyticFog: true,
        clouds: false,
        hasUnfoggedOpaque: false,
      }),
    ).toBe(false);
    expect(
      forwardOpaqueFogSplit({
        lane: 'deferred',
        atmosphere: true,
        analyticFog: true,
        clouds: false,
        hasUnfoggedOpaque: true,
      }),
    ).toBe(false);

    // 1x standalone analytic-fog (`fs_main`, @binding(1), zero texture_depth_multisampled_2d).
    const fogMock = createMockAssets();
    const cache = createOpaqueFogShaderCache(fogMock.assets);
    const cap1x = createCapturingBuilder();
    const color1x = cap1x.makeHandle('color-1x', 'rgba16float');
    const depth1x = cap1x.makeHandle('depth-1x', 'depth32float');
    addOpaqueFogPasses(cap1x.builder, {
      shaders: cache,
      color: color1x,
      depth: depth1x,
      sampleCount: 1,
      analyticFog: true,
    }).unwrap();
    expect(cap1x.rasterPasses.map((p) => p.name)).toEqual([ANALYTIC_FOG_PASS_NAME]);
    const fogFrame = makeDummyFrame({
      camera: {
        position: [0, 2, 5],
        viewProj: IDENT_MAT4,
        near: 0.1,
        far: Number.POSITIVE_INFINITY,
      },
      fog: {
        mode: 'height',
        color: [0.5, 0.6, 0.7],
        density: 0.02,
        heightFalloff: 0.1,
        maxOpacity: 0.9,
      },
    });
    const exec1x = runPassPrepareAndEncode(
      requireDefined(cap1x.rasterPasses[0], 'analytic-fog 1x pass'),
      fogFrame,
    );
    expect(exec1x.boundGraphTextures.get(1)?.kind).toBe('graph-texture-view');
    expect(exec1x.boundGraphTextures.get(2)).toBeUndefined();
    expect(fogMock.shaders[0]?.code).toBe(ANALYTIC_FOG_1X_WGSL);
    expect(fogMock.shaders[0]?.code).not.toContain('texture_depth_multisampled_2d');
    expect(fogMock.shaders[0]?.fragmentEntryPoint).toBe('fs_main');
    expect(fogMock.shaders[0]?.colorTargets?.[0]?.blendState).toEqual(ANALYTIC_FOG_BLEND_STATE);
    // Infinite far packed cleanly without Infinity/NaN.
    const fogUbo = new Float32Array(352);
    packAnalyticFogViewUniform(fogUbo, fogFrame, new Float32Array(16));
    expect(fogUbo[228]).toBeCloseTo(0.1, 6);
    expect(fogUbo[229]).toBe(0);
    expect(fogUbo[231]).toBe(0);

    // 4x MSAA standalone analytic-fog (`fs_msaa` with `@builtin(sample_index)`, @binding(2), BEFORE MSAA resolve).
    const cap4x = createCapturingBuilder();
    const msaaColor = cap4x.makeHandle('msaa-color', 'rgba16float');
    const resolvedColor = cap4x.makeHandle('resolved-color', 'rgba16float');
    const msaaDepth = cap4x.makeHandle('msaa-depth', 'depth32float');
    addOpaqueFogPasses(cap4x.builder, {
      shaders: cache,
      color: msaaColor,
      resolveTarget: resolvedColor,
      depth: msaaDepth,
      sampleCount: 4,
      analyticFog: true,
    }).unwrap();
    const pass4x = requireDefined(cap4x.rasterPasses[0], 'analytic-fog 4x pass');
    expect(pass4x.desc.colorAttachments[0]?.target).toBe(msaaColor);
    expect(pass4x.desc.colorAttachments[0]?.resolveTarget).toBe(resolvedColor);
    const exec4x = runPassPrepareAndEncode(pass4x, fogFrame);
    expect(exec4x.boundGraphTextures.get(2)?.kind).toBe('graph-texture-view');
    expect(fogMock.shaders[1]?.code).toBe(ANALYTIC_FOG_MSAA_WGSL);
    expect(fogMock.shaders[1]?.code).toContain('@builtin(sample_index)');
    expect(fogMock.shaders[1]?.fragmentEntryPoint).toBe('fs_msaa');
    expect(fogMock.shaders[1]?.sampleCount).toBe(4);

    // Full atmosphere mode: fast aerial (1 draw one+src-alpha) & full RGB (2 draws extinction + inscatter).
    const atmoCap = createCapturingBuilder();
    const atmoColor = atmoCap.makeHandle('atmo-color', 'rgba16float');
    const atmoDepth = atmoCap.makeHandle('atmo-depth', 'depth32float');
    const atmoTargets = createPipelineTargets({
      sceneColor: atmoColor,
      sceneDepth: atmoDepth,
      outputTarget: atmoCap.makeHandle('out', 'rgba8unorm'),
    });
    let fastMode = false;
    const fakeBundle = {
      supportsCompute: true,
      transmittance: atmoCap.makeHandle('t', 'rgba16float'),
      multipleScattering: atmoCap.makeHandle('m', 'rgba16float'),
      skyView: atmoCap.makeHandle('sv', 'rgba16float'),
      distantSkyLight: atmoCap.makeHandle('d', 'rgba16float'),
      aerialPerspective: atmoCap.makeHandle('ap', 'rgba16float'),
      aerialTransmittance: atmoCap.makeHandle('ae', 'rgba16float'),
      aerialFast: atmoCap.makeHandle('af', 'rgba16float'),
      cloudSources: { transmittance: atmoCap.makeHandle('ct', 'rgba16float') },
      isBackgroundOnly: () => false,
      isFastAerialPerspective: () => fastMode,
      hasAerialPerspective: () => true,
      packViewUniform: (out: Float32Array) => out.fill(0),
    };
    addOpaqueFogPasses(atmoCap.builder, {
      shaders: cache,
      color: atmoColor,
      depth: atmoDepth,
      atmosphere: fakeBundle,
      targets: atmoTargets,
    }).unwrap();
    expect(atmoCap.rasterPasses.map((p) => p.name)).toEqual([
      ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME,
    ]);
    expect(atmoTargets.extras[ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY]).toBe(atmoColor);

    const rgbExec = runPassPrepareAndEncode(
      requireDefined(atmoCap.rasterPasses[0], 'atmosphere compose RGB pass'),
      fogFrame,
    );
    expect(rgbExec.draws).toHaveLength(2);
    expect(
      fogMock.shaders.find((s) => s.id === rgbExec.draws[0]?.shader)?.colorTargets?.[0]?.blendState,
    ).toEqual(ATMOSPHERE_EXTINCTION_BLEND_STATE);
    expect(
      fogMock.shaders.find((s) => s.id === rgbExec.draws[1]?.shader)?.colorTargets?.[0]?.blendState,
    ).toEqual(ATMOSPHERE_INSCATTER_BLEND_STATE);

    fastMode = true;
    const fastExec = runPassPrepareAndEncode(
      requireDefined(atmoCap.rasterPasses[0], 'atmosphere compose fast pass'),
      fogFrame,
    );
    expect(fastExec.draws).toHaveLength(1);
    expect(fastExec.boundGraphTextures.get(2)).toBe(fakeBundle.transmittance);
    expect(fastExec.boundGraphTextures.get(6)).toBe(fakeBundle.distantSkyLight);
    expect(fastExec.boundGraphTextures.get(4)).toBe(fakeBundle.aerialFast);
    expect(fastExec.boundGraphTextures.has(3)).toBe(false);
    expect(
      fogMock.shaders.find((s) => s.id === fastExec.draws[0]?.shader)?.colorTargets?.[0]
        ?.blendState,
    ).toEqual(ATMOSPHERE_FAST_AERIAL_BLEND_STATE);

    // KernelRenderFeature ordering smoke: kernel.opaque-fog + kernel.volumetric-cloud + kernel.subsurface-scatter.
    const opaqueFogFeature = createOpaqueFogKernelFeature(fogMock.assets).unwrap();
    const graphBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const gColor = graphBuilder.createTexture('c', { format: 'rgba16float' }).unwrap();
    const gDepth = graphBuilder.createTexture('d', { format: 'depth32float' }).unwrap();
    const gOut = graphBuilder.importSurface('out', { format: 'rgba8unorm' }).unwrap();
    const sss = createSubsurfaceScatterKernelFeature(fogMock.assets).unwrap();
    const orderTargets = createPipelineTargets({
      sceneColor: gColor,
      sceneDepth: gDepth,
      outputTarget: gOut,
    });
    const order: string[] = [];
    const probeFeature = (base: KernelRenderFeature<KernelStandardPipelineFrame>) => ({
      ...base,
      enabled: true,
      install: () => {
        order.push(base.name);
        return ok(undefined);
      },
    });
    const historyPool = new TemporalHistoryPool(fogMock.assets);
    const cloud = createCloudKernelFeature(fogMock.assets, {
      historyPool,
      supportsMsaaDepth: false,
    }).unwrap();
    graphBuilder
      .installFeatures(
        'after-opaque',
        [
          probeFeature(cloud.feature),
          probeFeature(opaqueFogFeature.feature),
          probeFeature(sss.feature),
        ],
        orderTargets,
      )
      .unwrap();
    expect(order).toEqual([
      'kernel.subsurface-scatter',
      'kernel.opaque-fog',
      'kernel.volumetric-cloud',
    ]);

    cloud.dispose();
    historyPool.dispose();
    sss.dispose();
    opaqueFogFeature.dispose();
    cache.dispose();
  });

  it('decouples 3D volumetric fog underwater and avoids duplicate passes when compute + opaqueComposite companions are installed', () => {
    const mock = createMockAssets();
    const fog = createFroxelVolumetricFogFeature(mock.assets, {
      supportsCompute: true,
      initialMedia: [
        {
          boundsMin: [-10, -10, -10],
          boundsMax: [10, 10, 10],
          extinction: [0.05, 0.05, 0.05],
          albedo: [1, 1, 1],
          anisotropy: 0.2,
          maxDistance: 40,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
        },
      ],
    }).unwrap();
    try {
      const cap = createCapturingBuilder();
      const targets = createPipelineTargets({
        sceneColor: cap.makeHandle('color', 'rgba16float'),
        sceneDepth: cap.makeHandle('depth', 'depth32float'),
        outputTarget: cap.makeHandle('out', 'rgba8unorm'),
      });
      fog.computeFeature.install(cap.builder, targets).unwrap();
      expect(targets.extras?.['volumetric-fog-integrated-3d']).toBeDefined();
      fog.opaqueCompositeFeature.install(cap.builder, targets).unwrap();
      fog.feature.install(cap.builder, targets).unwrap();
      expect(cap.computePasses.map((p) => p.name)).toEqual([
        'volume-inject',
        'volume-temporal',
        'volume-integrate',
      ]);
      expect(cap.rasterPasses.map((p) => p.name)).toEqual(['volume-composite']);
      expect(cap.computePasses[0]?.desc?.when?.(makeDummyFrame({ waterUnderwater: true }))).toBe(
        false,
      );
      expect(cap.computePasses[0]?.desc?.when?.(makeDummyFrame({ waterUnderwater: false }))).toBe(
        true,
      );
    } finally {
      fog.dispose();
    }
  });
});

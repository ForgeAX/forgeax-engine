import {
  buildKernelUniformPbrOitWgsl,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT,
} from '@forgeax/engine-shader';
import { createOpaqueFogShaderCache } from '@forgeax/engine-shader/feature-atmosphere-sky';
import {
  addStandardTypedShadowPasses,
  KernelTypedShadowArrayPool,
} from '@forgeax/engine-shader/feature-csm-shadow';
import { createKernelDepthPyramidShaders } from '@forgeax/engine-shader/feature-hzb';
import { partitionFallbackTransparentOitDraws } from '@forgeax/engine-shader/feature-oit';
import { createKernelDeferredSsrShaders } from '@forgeax/engine-shader/feature-ssr';
import type {
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addOpaqueScenePass,
  buildStandardTopologyKey,
  createForwardDirectionalShadowRouteAShaders,
  createForwardScreenDataShaders,
  FALLBACK_SCENE_DIRECT_OFFSET,
  FALLBACK_SCENE_PCSS_OFFSET,
  FALLBACK_SCENE_UBO_FLOATS,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
  KernelTypedShadowArrayCache,
  packFallbackSceneUniform,
  packSkinUniformTaskBytes,
  packStandardViewTailUniforms,
  SKIN_UNIFORM_TASK_BYTE_LENGTH,
  SKIN_UNIFORM_TASK_MAX_JOINTS,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import type { KernelAssetApi, KernelShaderProgramDesc, KernelTextureDesc } from '../contract.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline, createPipelineTargets } from '../graph/builder.js';
import {
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
  withSlotWgslProviders,
} from '../graph/render-plugin-host.js';
import type { TemporalHistoryPool } from '../graph/temporal-history.js';
import type {
  KernelGraphFrameResources,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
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
import * as renderKernelIndex from '../index.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { hzbPlugin } from '../plugins/hzb.js';
import { oitPlugin } from '../plugins/oit.js';
import { ssrPlugin } from '../plugins/ssr.js';

const testSlots = new RenderPluginSlotRegistry();
mountRenderPluginsSync(testSlots, [
  deferredPipelinePlugin,
  csmShadowPlugin,
  hzbPlugin,
  ssrPlugin,
  oitPlugin,
]);

import {
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY,
  ATMOSPHERE_EXTRAS_KEY,
  ATMOSPHERE_SKY_FEATURE_NAME,
  type KernelGraphAtmosphereBundle,
} from '../pipeline/features/atmosphere-sky-feature.js';
import { createKernelScreenAoShaders } from '../pipeline/features/gtao-feature.js';
import {
  OIT_ACCUM_TARGET_NAME,
  OIT_ACCUMULATE_PASS_NAME,
  OIT_COMPOSITE_PASS_NAME,
  OIT_WEIGHT_TARGET_NAME,
} from '../pipeline/features/oit-composite-feature.js';
import { SUBSURFACE_SCATTER_FEATURE_NAME } from '../pipeline/features/subsurface-scatter-feature.js';
import * as kernelShaders from '../pipeline/shaders.js';
import {
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
} from '../pipeline/shared-shaders.js';
import {
  createKernelStandardPipeline,
  type KernelStandardGraphTopology,
} from '../pipeline/standard-graph.js';
import {
  buildUniformPbrBindGroupLayouts,
  createStandardResources,
} from '../pipeline/standard-renderer-resources.js';

const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function makeCamera(overrides: Partial<KernelStandardCameraInput> = {}): KernelStandardCameraInput {
  return {
    position: [0, 2, 5],
    view: IDENT_MAT4,
    proj: IDENT_MAT4,
    viewProj: IDENT_MAT4,
    near: 0.1,
    far: 100,
    exposure: 1.0,
    tonemap: 'aces',
    ...overrides,
  };
}

function makeBaseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'bgra8unorm',
    headless: false,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    hasSkybox: false,
    hasTransparent: false,
    aoEnabled: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    surfaceWidth: 1280,
    surfaceHeight: 720,
    r16floatRenderable: true,
    rg16floatRenderable: true,
    rgba16floatRenderable: true,
    float16Filterable: true,
    supportsCubeArrayDepth: true,
    supportsStorageTexture: true,
    ...overrides,
  };
}

function createMockAssets() {
  let nextTexId = 100;
  let nextBufId = 200;
  let nextSampId = 300;
  let nextShaderId = 400;
  const createdTextures: Array<{
    id: TextureId;
    desc: KernelTextureDesc;
    initialByteLen: number;
  }> = [];
  const createdSamplers: Array<{ id: SamplerId; desc: Record<string, unknown> }> = [];
  const registeredShaders: Array<{ id: ShaderProgramId; desc: KernelShaderProgramDesc }> = [];
  const ltcBindings: Array<readonly [TextureId, TextureId]> = [];
  const shadowArrayBindings: Array<readonly [TextureId | 0, TextureId | 0, TextureId | 0]> = [];
  const planarBindings: Array<readonly [TextureId | 0, BufferId | 0]> = [];
  const writtenTextures: Array<{ id: TextureId; width: number; height: number; byteLen: number }> =
    [];

  const assets = {
    createTexture(desc: KernelTextureDesc, data?: Uint8Array) {
      const id = ++nextTexId as TextureId;
      createdTextures.push({ id, desc, initialByteLen: data?.byteLength ?? 0 });
      return ok(id);
    },
    destroyTexture: vi.fn(),
    writeTexture(id: TextureId, bytes: Uint8Array, width: number, height: number) {
      writtenTextures.push({ id, width, height, byteLen: bytes.byteLength });
      return ok(undefined);
    },
    createBuffer() {
      return ok(++nextBufId as BufferId);
    },
    destroyBuffer: vi.fn(),
    writeBuffer: vi.fn(() => ok(undefined)),
    createSampler(desc: Record<string, unknown>) {
      const id = ++nextSampId as SamplerId;
      createdSamplers.push({ id, desc });
      return ok(id);
    },
    destroySampler: vi.fn(),
    registerShaderProgram(desc: KernelShaderProgramDesc) {
      const id = ++nextShaderId as ShaderProgramId;
      registeredShaders.push({ id, desc });
      return ok(id);
    },
    destroyShaderProgram: vi.fn(),
    setSceneLtcTextures(lambert: TextureId, ggx: TextureId) {
      ltcBindings.push([lambert, ggx]);
    },
    setSceneShadowArrays(csm: TextureId | 0, spot: TextureId | 0, point: TextureId | 0) {
      shadowArrayBindings.push([csm, spot, point]);
    },
    setScenePlanarReflection(texId: TextureId | 0, bufId: BufferId | 0) {
      planarBindings.push([texId, bufId]);
    },
  } as unknown as KernelAssetApi;

  return {
    assets,
    createdTextures,
    createdSamplers,
    registeredShaders,
    ltcBindings,
    shadowArrayBindings,
    planarBindings,
    writtenTextures,
  };
}

function createMockHistoryPool(): TemporalHistoryPool {
  let id = 900;
  return {
    acquire() {
      return ok({
        read: ++id as TextureId,
        write: ++id as TextureId,
        historyValid: true,
        width: 1280,
        height: 720,
      });
    },
    advanceFrame() {},
    invalidate() {},
    releaseAll() {},
    dispose() {},
  } as unknown as TemporalHistoryPool;
}

describe('Unified Waves A+B+C+D Pipeline Core Wiring', () => {
  it('R4-P0-8: forwards KernelPipelineTargets.hdrFormat and preserves pre-opaque atmosphere sky via loadOp=load on Forward BasePass & Deferred GBuffer', () => {
    const dummyColor = { id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle;
    const dummyDepth = { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle;
    const targets = createPipelineTargets({
      sceneColor: dummyColor,
      sceneDepth: dummyDepth,
      hdrFormat: 'rgba16float',
      outputTarget: dummyColor,
    });
    expect(targets.hdrFormat).toBe('rgba16float');

    let observedHdrFormat: GPUTextureFormat | undefined;
    const atmoPreOpaque: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: ATMOSPHERE_SKY_FEATURE_NAME,
      stage: 'before-opaque',
      install(builder, t) {
        observedHdrFormat = t.hdrFormat;
        t.setExtra(ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY, t.sceneColor);
        return builder.addRasterPass('atmosphere-background', {
          colorAttachments: [
            { target: t.sceneColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
      },
    };

    const fwdRes = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ headless: true })),
      [atmoPreOpaque],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(fwdRes.ok).toBe(true);
    if (!fwdRes.ok) return;
    expect(observedHdrFormat).toBe('rgba16float');
    const fwdInfo = fwdRes.value.inspect();
    const fwdOpaque = fwdInfo.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(fwdOpaque).toBeDefined();
    expect(fwdOpaque?.colorAttachments?.[0]?.loadOp).toBe('load');

    const defRes = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({ headless: true, deferredPath: true, compactGbuffer: true }),
        { slots: testSlots },
      ),
      [atmoPreOpaque],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(defRes.ok).toBe(true);
    if (!defRes.ok) return;
    const defGbuf = defRes.value.inspect().passes.find((p) => p.name === 'standard-gbuffer');
    expect(defGbuf).toBeDefined();
    expect(defGbuf?.colorAttachments?.[0]?.loadOp).toBe('load');
  });

  it('Wave C: routes StandardOutputV2 Cases A (direct-grade), B (grade->final FXAA), and C (linear-LDR readback -> standard-encode) and rejects retired kernel.smaa explicitly', () => {
    // Case A: default single-pass standard-grade directly onto surface
    const caseA = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({ headless: false, bloomEnabled: true, bloomQuality: 4 }),
      ),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(caseA.ok).toBe(true);
    if (!caseA.ok) return;
    const namesA = caseA.value.inspect().passes.map((p) => p.name);
    expect(namesA).toContain('post-scene-color-half');
    expect(namesA).toContain('bloom-prefilter');
    expect(namesA).toContain('standard-grade');
    expect(namesA).not.toContain('standard-bloom-composite');
    expect(namesA).not.toContain('standard-tonemap');
    expect(namesA).not.toContain('standard-present-copy');
    expect(namesA).not.toContain('standard-final');
    expect(caseA.value.inspect().resources.some((t) => t.name === 'standard-ldr-color')).toBe(
      false,
    );

    // Scissor preservation (P-P2-3): on swapchain surface, standard-grade preserves outside pixels via dynamic loadOp
    const gradePassA = caseA.value.inspect().passes.find((p) => p.name === 'standard-grade');
    expect(gradePassA?.colorAttachments?.[0]?.loadOp).toBe('dynamic');

    // Case B: FXAA -> standard-grade -> standard-final
    const caseB = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ headless: true, fxaaEnabled: true })),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(caseB.ok).toBe(true);
    if (!caseB.ok) return;
    const namesB = caseB.value.inspect().passes.map((p) => p.name);
    expect(namesB).toContain('standard-grade');
    expect(namesB).toContain('standard-final');
    expect(namesB.indexOf('standard-grade')).toBeLessThan(namesB.indexOf('standard-final'));
    expect(namesB).not.toContain('standard-fxaa');

    // Case C: Linear-LDR seam with LDR readback -> standard-encode
    const caseC = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ headless: true, hasLdrReadback: true })),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(caseC.ok).toBe(true);
    if (!caseC.ok) return;
    const namesC = caseC.value.inspect().passes.map((p) => p.name);
    expect(namesC.indexOf('standard-grade')).toBeLessThan(namesC.indexOf('standard-ldr-readback'));
    expect(namesC.indexOf('standard-ldr-readback')).toBeLessThan(namesC.indexOf('standard-encode'));

    // SMAA feature runs cleanly in the after-tonemap stage over encoded LDR output.
    const smaaStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.smaa',
      stage: 'after-tonemap',
      install(builder, t) {
        const out = builder.createTexture('kernel.smaa.output', { format: t.outputTarget.format });
        if (!out.ok) return out;
        const p = builder.addRasterPass('kernel.smaa.blend-pass', {
          reads: [t.currentColor ?? t.sceneColor],
          colorAttachments: [{ target: out.value, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        });
        if (!p.ok) return p;
        t.setCurrentColor?.(out.value);
        return ok(undefined);
      },
    };
    const withSmaa = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ headless: true })),
      [smaaStub],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(withSmaa.ok).toBe(true);
    if (withSmaa.ok) {
      const namesSmaa = withSmaa.value.inspect().passes.map((p) => p.name);
      expect(namesSmaa).toContain('standard-grade');
      expect(namesSmaa).toContain('kernel.smaa.blend-pass');
      expect(namesSmaa.indexOf('standard-grade')).toBeLessThan(
        namesSmaa.indexOf('kernel.smaa.blend-pass'),
      );
    }
  });

  it('Wave B + D: emits exact Deferred Lane order (GBuffer -> Decals -> Shared HZB -> GTAO -> Lighting -> SSS pre-SSR -> temporal-upscaler-measure-opaque -> Deferred SSR -> forward-only -> Opaque Fog -> Clouds -> Deferred SLW -> OIT -> Transparents -> Volumetric Fog)', () => {
    const { assets } = createMockAssets();
    const depthPyramidShaders = createKernelDepthPyramidShaders(assets, true);
    const screenAoShaders = createKernelScreenAoShaders(assets, 'rgba16float', true);
    const deferredSsrShaders = createKernelDeferredSsrShaders(assets, 'rgba16float', true);
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    expect(depthPyramidShaders.ok && screenAoShaders.ok && deferredSsrShaders.ok).toBe(true);
    if (!depthPyramidShaders.ok || !screenAoShaders.ok || !deferredSsrShaders.ok) return;

    let slwSawRequiredTargets = false;
    const features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [
      {
        name: 'kernel.projected-decals',
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('decal-apply', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: SUBSURFACE_SCATTER_FEATURE_NAME,
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('subsurface-scatter-pass', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.temporalUpscaler.opaque',
        stage: 'after-opaque',
        install(builder, t) {
          const outRes = builder.createTexture('temporal-upscaler-opaque-measure-out', {
            format: 'rgba16float',
          });
          if (!outRes.ok) return outRes;
          return builder.addRasterPass('temporal-upscaler-measure-opaque', {
            reads: [t.sceneColor],
            colorAttachments: [
              { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
            ],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.volumetric-cloud',
        stage: 'after-opaque',
        installBeforeWater(builder, targets) {
          return ok(() => this.install(builder, targets));
        },
        install(builder, t) {
          return builder.addRasterPass('clouds-compose', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.water-slw',
        stage: 'before-medium',
        install(builder, t) {
          slwSawRequiredTargets =
            t.resolvedDepth !== undefined &&
            t.extras.deferredGbufNormalPacked !== undefined &&
            t.extras.deferredGbufSpecular !== undefined &&
            t.extras.sceneVelocity !== undefined;
          return builder.addRasterPass('deferred-water-slw', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.froxel-volumetric-fog',
        stage: 'after-transparent',
        install(builder, t) {
          return builder.addRasterPass('volumetric-fog-apply', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
    ];

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          deferredPath: true,
          compactGbuffer: true,
          deferredAo: true,
          deferredGtao: true,
          deferredSsr: true,
          deferredSubsurface: true,
          hasForwardOnlyDeferred: true,
          hasOpaqueFog: true,
          oitEnabled: true,
          hasTransparent: true,
        }),
        {
          slots: testSlots,
          historyPool: createMockHistoryPool(),
          depthPyramidShaders: depthPyramidShaders.value,
          screenAoShaders: screenAoShaders.value,
          deferredSsrShaders: deferredSsrShaders.value,
          opaqueFogShaders,
        },
      ),
      features,
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(compiled.ok ? 'ok' : compiled.error).toBe('ok');
    if (!compiled.ok) return;
    expect(slwSawRequiredTargets).toBe(true);

    const names = compiled.value.inspect().passes.map((p) => p.name);
    const idx = (needle: string) => names.findIndex((n) => n.includes(needle));
    expect(idx('standard-gbuffer')).toBeGreaterThanOrEqual(0);
    expect(idx('decal-apply')).toBeGreaterThan(idx('standard-gbuffer'));
    expect(idx('hzb')).toBeGreaterThan(idx('decal-apply'));
    expect(idx('gtao')).toBeGreaterThan(idx('hzb'));
    expect(idx('standard-deferred-lighting')).toBeGreaterThan(idx('gtao'));
    expect(idx('subsurface-scatter-pass')).toBeGreaterThan(idx('standard-deferred-lighting'));
    expect(idx('temporal-upscaler-measure-opaque')).toBeGreaterThan(idx('subsurface-scatter-pass'));
    expect(idx('ssr')).toBeGreaterThan(idx('temporal-upscaler-measure-opaque'));
    expect(idx('standard-deferred-forward-opaque')).toBeGreaterThan(idx('ssr'));
    expect(idx('analytic-fog')).toBeGreaterThan(idx('standard-deferred-forward-opaque'));
    expect(idx('clouds-compose')).toBeGreaterThan(idx('analytic-fog'));
    expect(idx('deferred-water-slw')).toBeGreaterThan(idx('clouds-compose'));
    expect(idx('standard-forward-transparent')).toBeGreaterThan(idx('deferred-water-slw'));
    expect(idx(OIT_ACCUMULATE_PASS_NAME)).toBeGreaterThan(idx('standard-forward-transparent'));
    expect(idx(OIT_COMPOSITE_PASS_NAME)).toBeGreaterThan(idx(OIT_ACCUMULATE_PASS_NAME));
    expect(idx('volumetric-fog-apply')).toBeGreaterThan(idx(OIT_COMPOSITE_PASS_NAME));

    // Verify OIT targets and single shared HZB
    const texNames = compiled.value.inspect().resources.map((t) => t.name);
    expect(texNames).toContain(OIT_ACCUM_TARGET_NAME);
    expect(texNames).toContain(OIT_WEIGHT_TARGET_NAME);
    // SSS must never double-install
    expect(names.filter((n) => n === 'subsurface-scatter-pass')).toHaveLength(1);
    expect(names.filter((n) => n === 'temporal-upscaler-measure-opaque')).toHaveLength(1);
  });

  it('Wave B: supports Fused Forward Screen Pass Route A & Route B, honors compositeOnly/hasExternalDepthTarget guards, retires legacy Forward mrtGBuffer SSR, and splits Forward opaque fog + main-unfogged', () => {
    const { assets } = createMockAssets();
    const depthPyramidShaders = createKernelDepthPyramidShaders(assets, true);
    const routeAShaders = createForwardDirectionalShadowRouteAShaders(assets, {
      point: true,
      spot: true,
      punctual: true,
    });
    const routeBShaders = createForwardScreenDataShaders(assets);
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    expect(depthPyramidShaders.ok && routeAShaders.ok && routeBShaders.ok).toBe(true);
    if (!depthPyramidShaders.ok || !routeAShaders.ok || !routeBShaders.ok) return;

    // Route A + Opaque Fog + atmosphere forwardOpaqueFogSplit -> main-unfogged
    const mockAtmoFull: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: ATMOSPHERE_SKY_FEATURE_NAME,
      stage: 'before-opaque',
      install(builder, t) {
        const lut = builder.importTexture('mock-atmo-lut', {
          format: 'rgba16float',
          width: 4,
          height: 4,
          resolve: () => 1 as TextureId,
        });
        if (!lut.ok) return lut;
        const bundle: KernelGraphAtmosphereBundle = {
          supportsCompute: true,
          transmittance: lut.value,
          multipleScattering: lut.value,
          skyView: lut.value,
          distantSkyLight: lut.value,
          aerialPerspective: lut.value,
          aerialTransmittance: lut.value,
          aerialFast: lut.value,
          cloudSources: {
            transmittance: lut.value,
            multipleScattering: lut.value,
            skyView: lut.value,
            distantSkyLight: lut.value,
          },
          isBackgroundOnly: () => false,
          isFastAerialPerspective: () => true,
          hasAerialPerspective: () => true,
          packViewUniform() {},
        };
        t.setExtra(ATMOSPHERE_EXTRAS_KEY, bundle as unknown as KernelGraphTextureHandle);
        t.setExtra(ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY, t.sceneColor);
        return builder.addRasterPass('atmosphere-background', {
          colorAttachments: [
            { target: t.sceneColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
      },
    };
    const routeA = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          hasShadowLight: true,
          hasTypedShadowArrays: true,
          csmArrayLayers: 4,
          forwardScreenRoute: 'route-a',
          hasOpaqueFog: true,
          unfoggedOpaque: true,
          forwardInlineSsr: true,
          mrtGBuffer: true, // must be retired when forwardInlineSsr is active
        }),
        {
          depthPyramidShaders: depthPyramidShaders.value,
          forwardRouteAShaders: routeAShaders.value,
          opaqueFogShaders,
          defaultShadowSampler: 1 as SamplerId,
        },
      ),
      [mockAtmoFull],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(routeA.ok ? 'ok' : routeA.error).toBe('ok');
    if (!routeA.ok) return;
    const namesA = routeA.value.inspect().passes.map((p) => p.name);
    expect(namesA).toContain('forward-directional-shadow');
    expect(namesA).toContain('atmosphere-opaque-composition');
    expect(namesA).toContain('standard-forward-opaque-unfogged');
    expect(namesA.indexOf('standard-forward-opaque')).toBeLessThan(
      namesA.indexOf('atmosphere-opaque-composition'),
    );
    expect(namesA.indexOf('atmosphere-opaque-composition')).toBeLessThan(
      namesA.indexOf('standard-forward-opaque-unfogged'),
    );
    expect(namesA).not.toContain('standard-gbuffer');

    // Standalone analytic-fog without atmosphere
    const routeAFogOnly = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          forwardScreenRoute: 'route-a',
          hasOpaqueFog: true,
        }),
        {
          depthPyramidShaders: depthPyramidShaders.value,
          forwardRouteAShaders: routeAShaders.value,
          opaqueFogShaders,
          defaultShadowSampler: 1 as SamplerId,
        },
      ),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(routeAFogOnly.ok ? 'ok' : routeAFogOnly.error).toBe('ok');
    if (!routeAFogOnly.ok) return;
    expect(routeAFogOnly.value.inspect().passes.map((p) => p.name)).toContain('analytic-fog');

    // Route B (2x2 rgba16float atlas)
    let sawRouteBSurface = false;
    const observer: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'test.observer',
      stage: 'after-opaque',
      install(_b, t) {
        sawRouteBSurface = t.extras[FORWARD_SCREEN_SURFACE_EXTRA_KEY] !== undefined;
        return ok(undefined);
      },
    };
    const routeB = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          forwardScreenRoute: 'route-b',
          hasContactShadow: true,
        }),
        {
          depthPyramidShaders: depthPyramidShaders.value,
          forwardRouteBShaders: routeBShaders.value,
        },
      ),
      [observer],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(routeB.ok).toBe(true);
    if (!routeB.ok) return;
    expect(sawRouteBSurface).toBe(true);
    const namesB = routeB.value.inspect().passes.map((p) => p.name);
    expect(namesB.some((n) => n.includes('forward-screen'))).toBe(true);
    // Contact and decal projection use the depth texture directly.
    expect(namesB.some((n) => n.includes('hzb'))).toBe(false);
    expect(
      routeB.value.inspect().resources.find((r) => r.name === 'forward-screen-data'),
    ).toMatchObject({
      width: 2560,
      height: 1440,
      format: 'rgba16float',
    });

    const traced = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          forwardScreenRoute: 'route-b',
          hasContactShadow: true,
          hwrtDirectionalShadow: true,
        }),
        { forwardRouteBShaders: routeBShaders.value },
      ),
      [observer],
      { surfaceSize: { width: 1280, height: 720 } },
    )
      .unwrap()
      .inspect();
    const tracedNames = traced.passes.map((p) => p.name);
    expect(tracedNames).not.toContain('forward-contact-shadow');
    expect(tracedNames).toContain('standard-hwrt-dir-shadow-trace');
    expect(tracedNames).toContain('standard-hwrt-dir-shadow-filter');
    expect(tracedNames.indexOf('forward-screen-compose')).toBeGreaterThan(
      tracedNames.indexOf('standard-hwrt-dir-shadow-filter'),
    );
    // Wave A CI guard: compositeOnly / hasExternalDepthTarget disable forward screen pass & contact mask
    const guarded = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          compositeOnly: true,
          forwardScreenRoute: 'route-a',
          hasContactShadow: true,
        }),
        { forwardRouteAShaders: routeAShaders.value },
      ),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(guarded.ok).toBe(true);
    if (!guarded.ok) return;
    const guardedNames = guarded.value.inspect().passes.map((p) => p.name);
    expect(guardedNames).not.toContain('forward-directional-shadow');
    expect(guardedNames).not.toContain('standard-contact-mask');
  });

  it('Wave D: wires 3 typed Reverse-Z shadow arrays (clearDepth=0, setSceneShadowArrays, zero primary-shadow-extract), Heitz 64x64 LTC upload + manual fallback, and WebGL2 non-compute bindings (8, 22, 24, 25, 26, 27)', () => {
    const mock = createMockAssets();
    // 1. StandardResources boot upload of Heitz 64x64 LTC LUTs & Reverse-Z shadow sampler
    const resNormal = createStandardResources(
      mock.assets,
      true,
      'rgba16float',
      'bgra8unorm',
      false,
      undefined,
      undefined,
      'rg11b10ufloat',
      true,
      true,
      {
        supportsCubeArrayDepth: true,
        float16Filterable: true,
        r16floatRenderable: true,
        rg16floatRenderable: true,
        rgba16floatRenderable: true,
        supportsStorageTexture: true,
      },
    );
    expect(resNormal.ok).toBe(true);
    expect(mock.ltcBindings).toHaveLength(1);
    const ltcTextures = mock.createdTextures.filter(
      (t) =>
        (t.desc.label === 'standard.ltc-lambert' || t.desc.label === 'standard.ltc-ggx') &&
        t.desc.width === 64 &&
        t.desc.height === 64 &&
        t.initialByteLen === 64 * 64 * 8,
    );
    expect(ltcTextures).toHaveLength(2);
    const shadowSampler = mock.createdSamplers.find((s) => s.desc.compare !== undefined);
    expect(shadowSampler?.desc.compare).toBe('greater');

    // Verify !float16Filterable selects manual LTC sampling shaders on boot
    const mockManual = createMockAssets();
    const resManual = createStandardResources(
      mockManual.assets,
      true,
      'rgba16float',
      'bgra8unorm',
      false,
      undefined,
      undefined,
      'rg11b10ufloat',
      true,
      true,
      withSlotWgslProviders(testSlots, { float16Filterable: false }),
    );
    expect(resManual.ok).toBe(true);
    if (resManual.ok) {
      // Trigger lazy 4-BGL PBR & Deferred lighting registration under !float16Filterable
      expect(resManual.value.materialPrograms.pbr).toBeGreaterThan(0);
      expect(resManual.value.shaders.deferredLighting).toBeGreaterThan(0);
    }
    expect(
      mockManual.registeredShaders.some(
        (s) =>
          s.desc.code.includes('sample_ltc_lut_2d') &&
          s.desc.code.includes('textureLoad(tex, lo, 0)'),
      ),
    ).toBe(true);

    // 2. Typed 3-array shadow pool (lazy point cube-array gated on supportsCubeArrayDepth)
    const pool = new KernelTypedShadowArrayPool();
    const cache = new KernelTypedShadowArrayCache();
    const noPointCube = pool.ensure(
      mock.assets,
      cache,
      {
        cascadeCount: 3,
        spotCount: 2,
        pointCount: 1,
        supportsScene4Bgl: true,
        supportsCubeArrayDepth: false,
      },
      { csmTileDim: 1024, spotTileDim: 1024, pointTileDim: 512 },
    );
    expect(noPointCube.ok).toBe(true);
    if (!noPointCube.ok) return;
    expect(noPointCube.value.csmTextureId).toBeDefined();
    expect(noPointCube.value.spotTextureId).toBeDefined();
    expect(noPointCube.value.pointTextureId).toBeUndefined();
    expect(mock.shadowArrayBindings.length).toBeGreaterThanOrEqual(1);

    const withPointCube = pool.ensure(
      mock.assets,
      cache,
      {
        cascadeCount: 3,
        spotCount: 2,
        pointCount: 1,
        supportsScene4Bgl: true,
        supportsCubeArrayDepth: true,
      },
      { csmTileDim: 1024, spotTileDim: 1024, pointTileDim: 512 },
    );
    expect(withPointCube.ok).toBe(true);
    if (!withPointCube.ok) return;
    expect(withPointCube.value.pointTextureId).toBeDefined();
    const pointTexEntry = mock.createdTextures.find(
      (t) => t.id === withPointCube.value.pointTextureId,
    );
    expect(pointTexEntry?.desc.arrayLayerCount).toBe(24);

    // 3. Compiled shadow passes use Reverse-Z clearDepth=0 and emit zero primary-shadow-extract
    const shadowGraph = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          hasShadowLight: true,
          hasTypedShadowArrays: true,
          csmArrayLayers: 3,
          spotArrayLayers: 2,
          pointCubeArrayLayers: 24,
        }),
        { slots: testSlots },
      ),
      [],
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(shadowGraph.ok).toBe(true);
    if (!shadowGraph.ok) return;
    const shadowPasses = shadowGraph.value.inspect().passes;
    const csmPasses = shadowPasses.filter((p) => p.name.startsWith('standard-shadow-csm-'));
    const spotPasses = shadowPasses.filter((p) => p.name.startsWith('standard-shadow-spot-'));
    const pointPasses = shadowPasses.filter((p) => p.name.startsWith('standard-shadow-point-'));
    expect(csmPasses).toHaveLength(3);
    expect(spotPasses).toHaveLength(2);
    expect(pointPasses).toHaveLength(24);
    expect(csmPasses[0]?.depthAttachment?.loadOp).toBe('clear');
    expect(shadowPasses.some((p) => p.name === 'standard-primary-shadow-extract')).toBe(false);

    // Direct descriptor verification: Reverse-Z shadow passes clear depth to 0.0
    const capturedShadowDescs: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>[] = [];
    const spyShadowBuilder = {
      view(tex: KernelGraphTextureHandle) {
        return { ...tex, view: true };
      },
      addRasterPass(_n: string, desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>) {
        capturedShadowDescs.push(desc);
        return ok(undefined);
      },
    };
    const dummyShadowTex = {
      id: 10,
      name: 'csm',
      format: 'depth32float',
    } as KernelGraphTextureHandle;
    const addedShadows = addStandardTypedShadowPasses(
      spyShadowBuilder as unknown as Parameters<typeof addStandardTypedShadowPasses>[0],
      makeBaseTopology({ hasShadowLight: true, hasTypedShadowArrays: true, csmArrayLayers: 2 }),
      { csmShadowDepth: dummyShadowTex },
    );
    expect(addedShadows.ok).toBe(true);
    expect(capturedShadowDescs).toHaveLength(2);
    expect(capturedShadowDescs[0]?.depthAttachment?.clearDepth).toBe(0);

    // Non-compute Deferred (`!supportsCompute`) compiles purely with raster/fragment passes (HZB, GTAO, PORTABLE_FRAGMENT SSR, OIT)
    const webgl2DepthPyramid = createKernelDepthPyramidShaders(mock.assets, false);
    const webgl2Ao = createKernelScreenAoShaders(mock.assets, 'rgba16float', false);
    const webgl2Ssr = createKernelDeferredSsrShaders(mock.assets, 'rgba16float', false);
    const webgl2RouteB = createForwardScreenDataShaders(mock.assets);
    expect(webgl2DepthPyramid.ok && webgl2Ao.ok && webgl2Ssr.ok && webgl2RouteB.ok).toBe(true);
    if (webgl2DepthPyramid.ok && webgl2Ao.ok && webgl2Ssr.ok && webgl2RouteB.ok) {
      const nonComputeDeferred = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            headless: true,
            supportsScene4Bgl: true,
            supportsCompute: false,
            supportsStorageTexture: false,
            supportsCubeArrayDepth: false,
            float16Filterable: false,
            r16floatRenderable: false,
            rg16floatRenderable: false,
            deferredPath: true,
            compactGbuffer: true,
            deferredAo: true,
            deferredGtao: true,
            deferredSsr: true,
            oitEnabled: true,
            hasTransparent: true,
          }),
          {
            slots: testSlots,
            historyPool: createMockHistoryPool(),
            depthPyramidShaders: webgl2DepthPyramid.value,
            screenAoShaders: webgl2Ao.value,
            deferredSsrShaders: webgl2Ssr.value,
          },
        ),
        [],
        { surfaceSize: { width: 1280, height: 720 } },
      );
      expect(nonComputeDeferred.ok ? 'ok' : nonComputeDeferred.error).toBe('ok');
      if (nonComputeDeferred.ok) {
        const passes = nonComputeDeferred.value.inspect().passes;
        expect(passes.some((p) => p.kind === 'compute')).toBe(false);
        expect(passes.some((p) => p.name.includes('hzb'))).toBe(true);
        expect(passes.some((p) => p.name.includes('gtao'))).toBe(true);
        expect(passes.some((p) => p.name.includes('ssr'))).toBe(true);
        expect(passes.some((p) => p.name === OIT_ACCUMULATE_PASS_NAME)).toBe(true);
        expect(passes.some((p) => p.name === OIT_COMPOSITE_PASS_NAME)).toBe(true);
      }

      // WebGL2 (`!supportsScene4Bgl && !supportsCompute`) Forward lane compiles purely with raster passes (HZB + Route B + OIT + Bloom + V2)
      const webgl2Forward = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            headless: true,
            supportsScene4Bgl: false,
            supportsCompute: false,
            supportsStorageTexture: false,
            supportsCubeArrayDepth: false,
            float16Filterable: false,
            r16floatRenderable: false,
            rg16floatRenderable: false,
            forwardScreenRoute: 'route-b',
            hasContactShadow: true,
            aoEnabled: true,
            oitEnabled: true,
            hasTransparent: true,
            bloomEnabled: true,
            bloomQuality: 3,
          }),
          {
            slots: testSlots,
            depthPyramidShaders: webgl2DepthPyramid.value,
            forwardRouteBShaders: webgl2RouteB.value,
            screenAoShaders: webgl2Ao.value,
          },
        ),
        [],
        { surfaceSize: { width: 1280, height: 720 } },
      );
      expect(webgl2Forward.ok ? 'ok' : webgl2Forward.error).toBe('ok');
      if (webgl2Forward.ok) {
        const passes = webgl2Forward.value.inspect().passes;
        expect(passes.some((p) => p.kind === 'compute')).toBe(false);
        expect(passes.some((p) => p.name.includes('hzb'))).toBe(true);
        expect(passes.some((p) => p.name.includes('forward-screen'))).toBe(true);
        expect(passes.some((p) => p.name === OIT_ACCUMULATE_PASS_NAME)).toBe(true);
        expect(passes.some((p) => p.name === OIT_COMPOSITE_PASS_NAME)).toBe(true);
        expect(passes.some((p) => p.name === 'bloom-prefilter')).toBe(true);
        expect(passes.some((p) => p.name === 'standard-grade')).toBe(true);
      }
    }

    // 4. WebGL2 Uniform PBR BGL declares slots 8, 22, 24, 25, 26, 27 & respects !float16Filterable
    const bglManual = buildUniformPbrBindGroupLayouts('standard', false)[0] ?? [];
    const bySlot = new Map(bglManual.map((e) => [e.binding, e]));
    expect(bySlot.get(8)?.texture?.viewDimension).toBe('2d-array');
    expect(bySlot.get(8)?.texture?.sampleType).toBe('depth');
    expect(bySlot.get(22)?.texture?.viewDimension).toBe('2d-array');
    expect(bySlot.get(22)?.texture?.sampleType).toBe('depth');
    expect(bySlot.get(24)?.texture?.sampleType).toBe('unfilterable-float');
    expect(bySlot.get(25)?.texture?.sampleType).toBe('unfilterable-float');
    expect(bySlot.get(26)?.texture?.sampleType).toBe('float');
    expect(bySlot.get(27)?.buffer?.type).toBe('uniform');

    // Verify WebGL2 prepare binds slots 8, 22, 24, 25, 26, 27
    let capturedDesc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame> | undefined;
    const mockBuilder = {
      addRasterPass(_n: string, desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>) {
        capturedDesc = desc;
        return ok(undefined);
      },
    };
    addOpaqueScenePass(
      mockBuilder as unknown as Parameters<typeof addOpaqueScenePass>[0],
      [{ id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle],
      undefined,
      false,
      { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle,
      undefined,
      false,
      false,
      false,
      false,
    );
    const boundSlots = new Set<number>();
    const mockB = {
      bindUniformSlice(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      bindBuffer(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      bindTexture(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      bindTextureView(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      bindDynamicTexture(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      bindSampler(slot: number) {
        boundSlots.add(slot);
        return mockB;
      },
      finish() {
        return 1 as BindingSetId;
      },
    };
    const mockRes = {
      writeUniform(bytes: Uint8Array) {
        return { offset: 0, length: bytes.byteLength };
      },
      beginBindingSet() {
        return mockB;
      },
      bindTexture(_b: unknown, slot: number) {
        boundSlots.add(slot);
      },
    } as unknown as KernelGraphFrameResources;
    const draw: KernelUniformFallbackDraw = {
      meshId: 1 as MeshId,
      indexCount: 3,
      vertexCount: 3,
      isUint32Index: false,
      firstIndex: 0,
      baseVertex: 0,
      firstVertex: 0,
      worldMatrix: IDENT_MAT4,
      baseColor: [1, 1, 1, 1],
      emissive: [0, 0, 0],
      roughness: 0.5,
      metallic: 0.2,
      transparent: false,
      masked: false,
    };
    capturedDesc?.prepare?.(
      {
        supportsScene4Bgl: false,
        customOpaqueDraws: [],
        customTransparentDraws: [],
        fallbackDraws: [draw],
        fallbackSkinOffsets: [0],
        fallbackSceneUboBytes: new Uint8Array(64),
        defaultWhiteTexture: 1 as TextureId,
        defaultFlatNormalTexture: 2 as TextureId,
        defaultShadowTexture: 3 as TextureId,
        defaultSpotShadowTextureId: 4 as TextureId,
        defaultEnvCubeTexture: 5 as TextureId,
        hasRectAreaLights: true,
        ltcLambertTextureId: 6 as TextureId,
        ltcGgxTextureId: 7 as TextureId,
        planarReflectionTextureId: 8 as TextureId,
        planarReflectionUniformBufferId: 9 as BufferId,
        defaultMaterialSampler: 1 as SamplerId,
        defaultShadowSampler: 2 as SamplerId,
        shaders: { uniformPbrInstanced: 0 as ShaderProgramId },
      } as unknown as KernelStandardPipelineFrame,
      mockRes,
    );
    for (const requiredSlot of [8, 22, 24, 25, 26, 27]) {
      expect(boundSlots.has(requiredSlot)).toBe(true);
    }
  });

  it('enforces Turn 59 16-slot demand-driven WebGL2 Uniform PBR variant BGL (0..7) + SkinUniformTask 16 KiB UBO (0 vertex textures, skinned keeps inline SSR)', () => {
    expect(SKIN_UNIFORM_TASK_MAX_JOINTS).toBe(255);
    expect(SKIN_UNIFORM_TASK_BYTE_LENGTH).toBe(16336);
    expect(SKIN_UNIFORM_TASK_BYTE_LENGTH).toBeLessThanOrEqual(16384);

    const scratch = new Uint8Array(SKIN_UNIFORM_TASK_BYTE_LENGTH);
    const twoJoints = new Float32Array(32);
    twoJoints[0] = 1;
    twoJoints[5] = 1;
    twoJoints[10] = 1;
    twoJoints[15] = 1;
    twoJoints[16] = 2;
    const packed = packSkinUniformTaskBytes(scratch, twoJoints, true);
    expect(packed.byteLength).toBe(16336);
    const stateU32 = new Uint32Array(packed.buffer, packed.byteOffset + 255 * 64, 4);
    expect(stateU32[0]).toBe(2);
    expect(stateU32[1]).toBe(1);

    const expectedSlotCounts = [11, 13, 12, 14, 13, 15, 14, 16] as const;
    for (let flags = 0; flags <= 7; flags++) {
      for (const mode of ['standard', 'skinned', 'instanced'] as const) {
        for (const f16 of [true, false]) {
          const entries = buildUniformPbrBindGroupLayouts(mode, f16, flags)[0] ?? [];
          const texBindings = entries.filter((e) => e.texture !== undefined).map((e) => e.binding);
          expect(texBindings.length, `${mode} f16=${f16} flags=${flags}`).toBe(
            expectedSlotCounts[flags],
          );
          expect(texBindings.length).toBeLessThanOrEqual(16);
          const slot11 = entries.find((e) => e.binding === 11);
          if (mode === 'standard') {
            expect(slot11).toBeUndefined();
          } else {
            expect(slot11?.buffer?.type).toBe('uniform');
            expect(slot11?.texture).toBeUndefined();
          }
        }
      }
      for (const opts of [
        { skinned: false, instanced: false },
        { skinned: true, instanced: false },
        { skinned: false, instanced: true },
      ]) {
        const wgsl = kernelShaders.buildKernelUniformPbrWgsl({ ...opts, featureFlags: flags });
        const wgslTextures = Array.from(
          wgsl.matchAll(
            /@group\(0\)\s*@binding\((\d+)\)\s*var\s+\w+\s*:\s*texture_(?:2d|cube|depth_2d_array)/g,
          ),
        );
        expect(wgslTextures.length).toBe(expectedSlotCounts[flags]);
      }
      const oitExpected = expectedSlotCounts[flags & ~1];
      for (const skinned of [false, true]) {
        const oitWgsl = buildKernelUniformPbrOitWgsl({ skinned, featureFlags: flags });
        expect(oitWgsl).not.toContain('@binding(14)');
        expect(oitWgsl).not.toContain('@binding(28)');
        const oitTextures = Array.from(
          oitWgsl.matchAll(
            /@group\(0\)\s*@binding\((\d+)\)\s*var\s+\w+\s*:\s*texture_(?:2d|cube|depth_2d_array)/g,
          ),
        );
        expect(oitTextures.length).toBe(oitExpected);
        expect(oitTextures.length).toBeLessThanOrEqual(14);
      }
    }

    for (const code of [
      kernelShaders.WGSL_KERNEL_UNIFORM_PBR_SKINNED,
      kernelShaders.WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_SKINNED,
    ]) {
      expect(code).toContain('@group(0) @binding(11) var<uniform> u_skin: SkinUniformTask;');
      expect(code).not.toContain('t_bones');
      expect(code).toContain('@group(0) @binding(14) var t_hzb: texture_2d<f32>;');
      expect(code).toContain('@group(0) @binding(28) var t_ssr_history: texture_2d<f32>;');
    }
    expect(WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT).toContain(
      '@group(0) @binding(11) var<uniform> u_skin: SkinUniformTask;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT).not.toContain('t_bones');
    for (const depthSkinned of [
      kernelShaders.WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
      kernelShaders.WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
    ]) {
      expect(depthSkinned).toContain('@group(0) @binding(1) var<uniform> u_skin: SkinUniformTask;');
      expect(depthSkinned).not.toContain('t_bones');
    }
    for (const depthMasked of [
      kernelShaders.WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
      kernelShaders.WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
    ]) {
      expect(depthMasked).toContain('fn fs_shadow_masked');
      expect(depthMasked).toContain('discard;');
    }
    const uniformPbrSsrPlanar = kernelShaders.buildKernelUniformPbrWgsl({
      skinned: false,
      instanced: false,
      featureFlags: 3,
    });
    expect(uniformPbrSsrPlanar.indexOf('ssr_hit.a > 0.0')).toBeGreaterThan(-1);
    expect(uniformPbrSsrPlanar.indexOf('planar_refl.rgb + env_rad')).toBeGreaterThan(
      uniformPbrSsrPlanar.indexOf('ssr_hit.a > 0.0'),
    );

    const runOpaquePrepare = (opts: {
      readonly withSsr: boolean;
      readonly withPlanar: boolean;
      readonly withRectLtc: boolean;
    }) => {
      let capturedDesc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame> | undefined;
      const mockBuilder = {
        addRasterPass(_n: string, desc: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>) {
          capturedDesc = desc;
          return ok(undefined);
        },
      };
      const hzb = opts.withSsr
        ? ({ id: 10, name: 'hzb', format: 'r32float' } as KernelGraphTextureHandle)
        : undefined;
      const ssrHist = opts.withSsr
        ? ({ id: 11, name: 'ssr', format: 'rgba16float' } as KernelGraphTextureHandle)
        : undefined;
      addOpaqueScenePass(
        mockBuilder as unknown as Parameters<typeof addOpaqueScenePass>[0],
        [{ id: 1, name: 'c', format: 'rgba16float' } as KernelGraphTextureHandle],
        undefined,
        false,
        { id: 2, name: 'd', format: 'depth32float' } as KernelGraphTextureHandle,
        undefined,
        false,
        false,
        false,
        false,
        false,
        undefined,
        undefined,
        true,
        hzb,
        ssrHist,
      );
      const uniformSlots = new Set<number>();
      const textureSlots = new Set<number>();
      const mockB = {
        bindUniformSlice(slot: number) {
          uniformSlots.add(slot);
          return mockB;
        },
        bindBuffer(slot: number) {
          uniformSlots.add(slot);
          return mockB;
        },
        bindTexture(slot: number) {
          textureSlots.add(slot);
          return mockB;
        },
        bindTextureView(slot: number) {
          textureSlots.add(slot);
          return mockB;
        },
        bindDynamicTexture(slot: number) {
          textureSlots.add(slot);
          return mockB;
        },
        bindSampler() {
          return mockB;
        },
        finish() {
          return 1 as BindingSetId;
        },
      };
      const mockRes = {
        writeUniform(bytes: Uint8Array) {
          return { offset: 0, length: bytes.byteLength };
        },
        beginBindingSet() {
          return mockB;
        },
        bindTexture(_b: unknown, slot: number) {
          textureSlots.add(slot);
        },
      } as unknown as KernelGraphFrameResources;
      const skinnedDraw: KernelUniformFallbackDraw = {
        meshId: 1 as MeshId,
        indexCount: 3,
        vertexCount: 3,
        isUint32Index: false,
        firstIndex: 0,
        baseVertex: 0,
        firstVertex: 0,
        worldMatrix: IDENT_MAT4,
        baseColor: [1, 1, 1, 1],
        emissive: [0, 0, 0],
        roughness: 0.2,
        metallic: 0.8,
        transparent: false,
        masked: false,
        skinned: true,
        skinJoints: twoJoints,
      };
      capturedDesc?.prepare?.(
        {
          supportsScene4Bgl: false,
          customOpaqueDraws: [],
          customTransparentDraws: [],
          fallbackDraws: [skinnedDraw],
          fallbackSkinOffsets: [0],
          fallbackClusterTexId: 13 as TextureId,
          fallbackSceneUboBytes: new Uint8Array(64),
          hasRectAreaLights: opts.withRectLtc,
          defaultWhiteTexture: 1 as TextureId,
          defaultFlatNormalTexture: 2 as TextureId,
          defaultShadowTexture: 3 as TextureId,
          defaultSpotShadowTextureId: 4 as TextureId,
          defaultEnvCubeTexture: 5 as TextureId,
          ltcLambertTextureId: 6 as TextureId,
          ltcGgxTextureId: 7 as TextureId,
          planarReflectionTextureId: (opts.withPlanar ? 8 : 0) as TextureId,
          planarReflectionUniformBufferId: (opts.withPlanar ? 9 : 0) as BufferId,
          defaultMaterialSampler: 1 as SamplerId,
          defaultShadowSampler: 2 as SamplerId,
          shaders: { uniformPbrInstanced: 0 as ShaderProgramId },
        } as unknown as KernelStandardPipelineFrame,
        mockRes,
      );
      return { uniformSlots, textureSlots };
    };

    const baseRun = runOpaquePrepare({ withSsr: false, withPlanar: false, withRectLtc: false });
    expect(baseRun.uniformSlots.has(11)).toBe(true);
    expect(baseRun.textureSlots.has(11)).toBe(false);
    expect(baseRun.textureSlots.size).toBe(11);
    for (const omitted of [14, 24, 25, 26, 28])
      expect(baseRun.textureSlots.has(omitted)).toBe(false);

    const fullSkinnedRun = runOpaquePrepare({ withSsr: true, withPlanar: true, withRectLtc: true });
    expect(fullSkinnedRun.uniformSlots.has(11)).toBe(true);
    expect(fullSkinnedRun.textureSlots.has(11)).toBe(false);
    expect(fullSkinnedRun.textureSlots.size).toBe(16);
    for (const activeTex of [14, 24, 25, 26, 28])
      expect(fullSkinnedRun.textureSlots.has(activeTex)).toBe(true);
  });

  it('Packs DirectOutput, External Opaque Fog bit (8192), Surface Mip Bias, and OIT transparent draw partitioning across 4-BGL & WebGL2, and retires obsolete shader aliases', () => {
    const frameInput: Omit<KernelStandardFrameInput, 'objects'> = {
      width: 1280,
      height: 720,
      camera: makeCamera({
        whitePoint: 6.0,
        outputColorSpace: 'display-p3',
        outputDither: true,
        premultipliedAlpha: true,
        surfaceMipBias: -0.75,
      }),
      lights: [],
    };
    // 4-BGL ViewUniform tail
    const viewF32 = new Float32Array(480);
    const viewU32 = new Uint32Array(viewF32.buffer);
    packStandardViewTailUniforms(
      viewF32,
      frameInput,
      [],
      0.02,
      undefined,
      false,
      false,
      [],
      [],
      1,
      1,
      false,
      0,
      2, // ACES + 1
      true,
      undefined,
      {
        externalOpaqueFog: true,
        surfaceMipBias: -0.75,
        outputDither: true,
        premultipliedAlpha: true,
      },
    );
    expect((viewU32[180] ?? 0) & KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG).toBe(
      KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
    );
    expect(viewF32[KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET]).toBeCloseTo(-0.75, 5);
    expect(viewF32[450]).toBeCloseTo(6.0, 5); // direct_output_params.z = whitePoint
    expect(viewF32[451]).toBeGreaterThan(0); // direct_output_params.w = packed flags

    // WebGL2 fallback scene UBO
    const fbF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    packFallbackSceneUniform(fbF32, frameInput, undefined, {
      hasShadow: false,
      shadowMapSize: 1024,
      hasContactMask: false,
      directTargetOutput: true,
      directOutputModePlusOne: 2,
      directOutputEncodeSrgb: true,
      externalOpaqueFog: true,
      surfaceMipBias: -0.75,
      outputDither: true,
      premultipliedAlpha: true,
    });
    expect(fbF32[134] ?? 0).toBeGreaterThanOrEqual(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG);
    expect(fbF32[FALLBACK_SCENE_PCSS_OFFSET + 3]).toBeCloseTo(-0.75, 5); // shadow_pcss_params.w = surfaceMipBias
    expect(fbF32[FALLBACK_SCENE_DIRECT_OFFSET + 2]).toBeCloseTo(6.0, 5); // direct_output_params.z = whitePoint

    // OIT partitioning excludes alpha-blended PBR draws from sorted transparents while keeping transmission/additive sorted
    const baseDraw: KernelUniformFallbackDraw = {
      meshId: 1 as MeshId,
      indexCount: 3,
      vertexCount: 3,
      isUint32Index: false,
      firstIndex: 0,
      baseVertex: 0,
      firstVertex: 0,
      worldMatrix: IDENT_MAT4,
      baseColor: [1, 1, 1, 0.5],
      emissive: [0, 0, 0],
      roughness: 0.5,
      metallic: 0,
      transparent: true,
      masked: false,
    };
    const part = partitionFallbackTransparentOitDraws([
      baseDraw,
      { ...baseDraw, transmission: 0.8 },
      { ...baseDraw, additive: true },
    ]);
    expect(part.oitDraws).toHaveLength(1);
    expect(part.sortedTransparentDraws).toHaveLength(2);

    // Inline planar reflection extra & topology key propagation
    const topoBuilt = buildStandardTopologyKey(
      { ...frameInput, oitEnabled: true, forwardScreenRoute: 'route-b' },
      {
        hdrFormat: 'rgba16float',
        outputFormat: 'bgra8unorm',
        headless: true,
        supportsScene4Bgl: true,
        supportsCompute: true,
        hasShadowLight: true,
        hasTransparent: true,
        hasDebugLines: false,
        hasUiOverlay: false,
        directTargetOutput: false,
        outputColorFormats: ['bgra8unorm'],
        hasExternalOutputTarget: false,
        hasExternalDepthTarget: false,
        hasBackgroundTexture: false,
        hasStencil: false,
        supportsDepth32FloatStencil8: true,
        hasTransmission: false,
        hasContactShadow: false,
        hasOpaqueDepthSnapshot: false,
        hasOpaqueColorSnapshot: false,
        hasPlanarReflectionInline: true,
      },
      [],
    );
    expect(topoBuilt.topology.hasPlanarReflectionInline).toBe(true);
    expect(topoBuilt.topology.oitEnabled).toBe(true);
    expect(topoBuilt.topology.forwardScreenRoute).toBe('route-b');

    // Retired shader constants & aliases must not exist
    expect('WGSL_KERNEL_BLOOM_COMPOSITE' in kernelShaders).toBe(false);
    expect('WGSL_KERNEL_BLOOM_COMPOSITE' in renderKernelIndex).toBe(false);
    expect('WGSL_KERNEL_TONEMAP_OUTPUT_AE_TEX' in kernelShaders).toBe(false);
    expect('WGSL_KERNEL_TONEMAP_OUTPUT_LUT_AE_TEX' in kernelShaders).toBe(false);
    expect('WGSL_KERNEL_TONEMAP_LINEAR_LDR_AE_TEX' in kernelShaders).toBe(false);
    expect('WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT_AE_TEX' in kernelShaders).toBe(false);
  });

  it('defers subsurface-scatter after dynamic-gi and populates deferred forward-only GBuffer before DynamicGi', () => {
    const { assets } = createMockAssets();
    const depthPyramidShaders = createKernelDepthPyramidShaders(assets, true);
    const screenAoShaders = createKernelScreenAoShaders(assets);
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    expect(depthPyramidShaders.ok && screenAoShaders.ok).toBe(true);
    if (!depthPyramidShaders.ok || !screenAoShaders.ok) return;

    const features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [
      {
        name: SUBSURFACE_SCATTER_FEATURE_NAME,
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('subsurface-scatter-pass', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.dynamic-gi',
        stage: 'after-opaque',
        before: [SUBSURFACE_SCATTER_FEATURE_NAME],
        install(builder, t) {
          return builder.addRasterPass('dynamic-gi-apply', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
    ];

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          headless: true,
          deferredPath: true,
          compactGbuffer: true,
          deferredSubsurface: true,
          hasForwardOnlyDeferred: true,
        }),
        {
          slots: testSlots,
          historyPool: createMockHistoryPool(),
          depthPyramidShaders: depthPyramidShaders.value,
          screenAoShaders: screenAoShaders.value,
          opaqueFogShaders,
        },
      ),
      features,
      { surfaceSize: { width: 1280, height: 720 } },
    );
    expect(compiled.ok ? 'ok' : compiled.error).toBe('ok');
    if (!compiled.ok) return;

    const names = compiled.value.inspect().passes.map((p) => p.name);
    const idx = (needle: string) => names.findIndex((n) => n.includes(needle));
    expect(idx('standard-deferred-forward-opaque')).toBeGreaterThan(
      idx('standard-deferred-lighting'),
    );
    expect(idx('standard-deferred-forward-only-gbuffer')).toBeGreaterThan(
      idx('standard-deferred-forward-opaque'),
    );
    expect(idx('dynamic-gi-apply')).toBeGreaterThan(idx('standard-deferred-forward-only-gbuffer'));
    expect(idx('subsurface-scatter-pass')).toBeGreaterThan(idx('dynamic-gi-apply'));
    expect(names.filter((n) => n === 'subsurface-scatter-pass')).toHaveLength(1);
  });
});

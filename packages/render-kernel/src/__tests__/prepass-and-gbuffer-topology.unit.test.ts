import {
  createAtmosphereSkyKernelFeature,
  createOpaqueFogShaderCache,
} from '@forgeax/engine-shader/feature-atmosphere-sky';
import { createKernelScreenAoShaders } from '@forgeax/engine-shader/feature-gtao';
import { createKernelDepthPyramidShaders } from '@forgeax/engine-shader/feature-hzb';
import type {
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import {
  addGBufferPass,
  buildStandardTopologyKey,
  createForwardDirectionalShadowRouteAShaders,
  createForwardScreenDataShaders,
  type KernelStandardGraphTopology,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { CMD_DRAW_FULLSCREEN, DRAW_FLAG_SEEDED_DEPTH, FrameRecorder } from '../command-stream.js';
import type { KernelOwnedAssetApi } from '../contract.js';
import { textureFormatBytesPerPixel } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type {
  CompiledKernelGraphInfo,
  KernelGraphTextureHandle,
  KernelRenderFeature,
} from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  KernelStandardSceneRenderer,
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
} from '../index.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';

const GPU_TEX_COPY_SRC = 0x01;
const IDENT_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createMockAssets(): KernelOwnedAssetApi {
  let nextId = 1;
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'createTexture') return () => ok(nextId++ as TextureId);
        if (prop === 'registerShaderProgram') return () => ok(nextId++ as ShaderProgramId);
        if (prop === 'createSampler') return () => ok(nextId++ as SamplerId);
        if (prop === 'createBuffer') return () => ok(nextId++ as BufferId);
        return () => ok(undefined);
      },
    },
  ) as unknown as KernelOwnedAssetApi;
}

function makeBaseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    surfaceWidth: 256,
    surfaceHeight: 144,
    ...overrides,
  };
}

function makeKeyBase(overrides: Partial<Parameters<typeof buildStandardTopologyKey>[1]> = {}) {
  return {
    hdrFormat: 'rgba16float' as GPUTextureFormat,
    outputFormat: 'rgba8unorm' as GPUTextureFormat,
    headless: true,
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    shadowAtlasHeight: 0,
    primaryShadowTileDim: 0,
    hasTransparent: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    directTargetOutput: false,
    outputColorFormats: ['rgba8unorm' as GPUTextureFormat],
    hasExternalOutputTarget: false,
    hasExternalDepthTarget: false,
    hasBackgroundTexture: false,
    hasStencil: false,
    supportsDepth32FloatStencil8: true,
    hasTransmission: false,
    hasContactShadow: false,
    hasOpaqueDepthSnapshot: false,
    hasOpaqueColorSnapshot: false,
    ...overrides,
  };
}

function makeFrameInput(
  overrides: Partial<Omit<KernelStandardFrameInput, 'objects'>> = {},
): Omit<KernelStandardFrameInput, 'objects'> {
  return {
    width: 256,
    height: 144,
    camera: {
      view: IDENT_MAT4,
      proj: IDENT_MAT4,
      viewProj: IDENT_MAT4,
      position: [0, 1, 5] as const,
      ...overrides.camera,
    },
    lights: [],
    ...overrides,
  };
}

function makeDecalStubFeature(
  onSeenDepth?: (depth: KernelGraphTextureHandle | undefined) => void,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name: 'kernel.projected-decals',
    stage: 'after-opaque',
    install(builder, targets) {
      const depth = targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      onSeenDepth?.(depth);
      const src = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture('decal-stub-out', { format: src.format });
      if (!outRes.ok) return outRes;
      const pRes = builder.addRasterPass('decal-apply', {
        reads: depth !== undefined ? [src, depth] : [src],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        encode() {},
      });
      if (!pRes.ok) return pRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };
}

function sumPassColorBytesPerPixel(info: CompiledKernelGraphInfo, passName: string): number {
  const pass = info.passes.find((p) => p.name === passName);
  expect(pass).toBeDefined();
  let total = 0;
  for (const att of pass?.colorAttachments ?? []) {
    const res = info.resources.find((r) => r.name === att.target);
    expect(res).toBeDefined();
    if (res !== undefined) {
      total += textureFormatBytesPerPixel(res.format);
    }
  }
  return total;
}

describe('Unified 4-state Forward Prepass & 24 B/px Compact Deferred GBuffer topology (C-P0-4..8)', () => {
  it('separates scaled AO graphs only when the view requests Forward visibility', () => {
    const plan = (scale: number, enabled: boolean) =>
      buildStandardTopologyKey(
        makeFrameInput({
          forwardSsaoScale: scale,
          forwardFullDepthSsao: { enabled, radius: 2, bias: 3, intensity: 0.5 },
        }),
        makeKeyBase(),
        [],
      );
    expect(plan(0.5, true).topology.forwardSsaoScale).toBe(0.5);
    expect(plan(0.5, true).topoKey).not.toBe(plan(1, true).topoKey);
    expect(plan(0.25, true).topoKey).not.toBe(plan(0.5, true).topoKey);
    expect(plan(0.5, false).topoKey).toBe(plan(1, false).topoKey);
  });

  it.each([
    'none',
    'route-b',
    'route-a',
    'inline-ssr',
  ] as const)('resolves scaled SSAO before Forward %s without shrinking scene depth', (route) => {
    const assets = createMockAssets();
    const deps = {
      depthPyramidShaders: createKernelDepthPyramidShaders(assets, true).unwrap(),
      screenAoShaders: createKernelScreenAoShaders(assets, 'rgba16float', true).unwrap(),
      forwardRouteAShaders: createForwardDirectionalShadowRouteAShaders(assets, {
        point: true,
        spot: true,
        punctual: true,
      }).unwrap(),
      forwardRouteBShaders: createForwardScreenDataShaders(assets).unwrap(),
      defaultShadowSampler: 1 as SamplerId,
    };
    for (const scale of [1, 0.5, 0.25]) {
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            surfaceWidth: 257,
            surfaceHeight: 145,
            sampleCount: 1,
            forwardScreenRoute: route === 'inline-ssr' ? 'none' : route,
            forwardInlineSsr: route === 'inline-ssr',
            forwardFullDepthSsao: route !== 'route-a',
            forwardSsaoScale: scale,
            ...(route === 'route-a'
              ? {
                  hasShadowLight: true,
                  hasTypedShadowArrays: true,
                  csmArrayLayers: 2,
                  shadowAtlasDim: 1024,
                  forwardScreenShadow: { format: 'rgba8unorm' as const, neutral: false },
                }
              : {}),
          }),
          deps,
        ),
        [],
        { surfaceSize: { width: 257, height: 145 } },
      )
        .unwrap()
        .inspect();
      const names = info.passes.map((p) => p.name);
      const raw = info.resources.find((r) => r.name === 'standard-scaled-ssao');
      expect(info.resources.find((r) => r.name === 'standard-scene-depth')).toMatchObject({
        width: 257,
        height: 145,
      });
      if (scale === 1) {
        expect(raw).toBeUndefined();
        expect(names).not.toContain('ssao-upsample');
        continue;
      }
      expect(raw).toMatchObject({
        width: Math.ceil(257 * scale),
        height: Math.ceil(145 * scale),
        format: 'rgba8unorm',
      });
      expect(names.filter((n) => n === 'ssao-calc')).toHaveLength(1);
      expect(names.indexOf('ssao-upsample')).toBeGreaterThan(names.indexOf('ssao-calc'));
      expect(names.indexOf('ssao-upsample')).toBeLessThan(
        names.indexOf(
          route === 'route-a' ? 'forward-directional-shadow' : 'standard-forward-opaque',
        ),
      );
      const output = info.passes.find((p) => p.name === 'ssao-upsample')?.colorAttachments?.[0]
        ?.target;
      expect(info.resources.find((r) => r.name === output)).toMatchObject({
        width: 257,
        height: 145,
        format: 'r8unorm',
      });
    }
    deps.screenAoShaders.dispose();
    deps.depthPyramidShaders.dispose?.();
  });

  it('lets Forward opaque own depth until an early reader needs the complete view', () => {
    const late = makeDecalStubFeature();
    const plan = (forwardPrepass: 'auto' | boolean) =>
      buildStandardTopologyKey(
        makeFrameInput({ forwardPrepass, needOpaqueDepthSnapshot: true }),
        makeKeyBase({ hasShadowLight: true, hasTransparent: true, hasOpaqueDepthSnapshot: true }),
        [late],
      );
    const auto = plan('auto');
    const force = plan(true);
    expect(auto.topology.prepassMode).toBe('none');
    expect(force.topology.prepassMode).toBe('single-sample');
    expect(auto.topoKey).not.toBe(force.topoKey);
    for (const topology of [
      auto.topology,
      makeBaseTopology({
        forwardPrepass: 'auto',
        hasOpaqueDepthSnapshot: true,
        hasTransparent: true,
      }),
    ]) {
      const info = compileKernelRenderPipeline(createKernelStandardPipeline(topology), [late], {
        surfaceSize: { width: 256, height: 144 },
      })
        .unwrap()
        .inspect();
      const names = info.passes.map((p) => p.name);
      expect(names).not.toContain('standard-scene-surface-data');
      const opaque = names.indexOf('standard-forward-opaque');
      expect(info.passes[opaque]?.depthAttachment?.loadOp).toBe('clear');
      expect(names.indexOf('decal-apply')).toBeGreaterThan(opaque);
      expect(names.indexOf('standard-opaque-depth-snapshot')).toBeGreaterThan(opaque);
    }
  });

  it('keeps the screen projection while changing only the receiver layout', () => {
    const frame = makeFrameInput({ forwardPrepass: 'auto' });
    const plan = (sceneReceiver: boolean) =>
      buildStandardTopologyKey(
        frame,
        makeKeyBase({ forwardScreenShadow: { format: 'r8unorm', neutral: false, sceneReceiver } }),
        [],
      );
    const scene = plan(true);
    const dedicated = plan(false);
    expect(scene.topoKey).not.toBe(dedicated.topoKey);
    for (const { topology } of [scene, dedicated]) {
      expect(topology.prepassMode).toBe('single-sample');
      expect(topology.forwardScreenRoute).toBe('route-a');
    }
    expect(scene.topology.forwardScreenShadow?.sceneReceiver).toBe(true);
  });

  it('plans early visibility independent of position-only vertex support', () => {
    const auto = { forwardPrepass: 'auto' } as const;
    const frame = makeFrameInput(auto);
    const base = makeKeyBase({ forwardPositionOnlyDepth: false });
    for (const [input, caps] of [
      [frame, { ...base, hasContactShadow: true }],
      [frame, { ...base, forwardScreenRoute: 'route-b' }],
      [frame, { ...base, forwardScreenShadow: { format: 'r8unorm', neutral: false } }],
      [
        { ...frame, forwardFullDepthSsao: { enabled: true, radius: 2, bias: 1, intensity: 1 } },
        base,
      ],
      [{ ...frame, forwardInlineSsr: { enabled: true } }, base],
      [{ ...frame, forwardPrepass: true }, base],
    ] as const) {
      const { topology } = buildStandardTopologyKey(input, caps, []);
      expect(topology.prepassMode).toBe('single-sample');
      const off = buildStandardTopologyKey({ ...input, forwardPrepass: false }, caps, []);
      expect(off.topology.prepassMode).toBe('none');
      expect(off.topology.forwardScreenRoute).not.toBe('route-b');
    }
    const msaa = { ...frame, camera: { ...frame.camera, sampleCount: 4 as const } };
    expect(buildStandardTopologyKey(msaa, makeKeyBase(), []).topology.prepassMode).toBe('none');
    expect(
      buildStandardTopologyKey(msaa, base, [makeDecalStubFeature()]).topology.needsMsaaDepthResolve,
    ).toBe(true);
    expect(
      buildStandardTopologyKey({ ...msaa, forwardPrepass: true }, base, []).topology.prepassMode,
    ).toBe('msaa-native');
    expect(
      buildStandardTopologyKey(
        { ...frame, forwardPrepass: true },
        { ...base, hasExternalDepthTarget: true },
        [],
      ).topology.prepassMode,
    ).toBe('none');
  });

  it('uses explicit 4x depth requirements independently of feature names', () => {
    const frame = makeFrameInput({ forwardPrepass: 'auto' });
    const msaa = { ...frame, camera: { ...frame.camera, sampleCount: 4 as const } };
    const base = makeKeyBase({ supportsCompute: true, supportsScene4Bgl: true });
    const feature = { ...makeDecalStubFeature(), name: 'custom.reader', needsResolvedDepth: true };
    const bypass = { ...feature, name: 'custom.atmosphere', needsResolvedDepth: false };
    const needs = (features: KernelRenderFeature<KernelStandardPipelineFrame>[]) =>
      buildStandardTopologyKey(msaa, base, features).topology.needsMsaaDepthResolve;
    expect(needs([bypass])).toBe(false);
    expect(needs([feature, bypass])).toBe(true);
    expect(needs([{ ...feature, enabled: false }, bypass])).toBe(false);
  });

  it('Mode 0 (none / forwardPrepass: false): omits prepass & depth consumers across 1x/4x/FXAA while keeping main depth clear', () => {
    for (const cfg of [
      { sampleCount: 1 as const, fxaa: false },
      { sampleCount: 1 as const, fxaa: true },
      { sampleCount: 4 as const, fxaa: false },
      { sampleCount: 4 as const, fxaa: true },
    ]) {
      const { topology } = buildStandardTopologyKey(
        makeFrameInput({
          forwardPrepass: false,
          forwardInlineSsr: { enabled: true },
          forwardFullDepthSsao: { enabled: true },
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5],
            sampleCount: cfg.sampleCount,
            fxaa: cfg.fxaa,
            ao: { enabled: true },
            motionBlur: { shutterAngle: 180, maxRadiusPixels: 16 },
          },
        }),
        makeKeyBase({
          hasContactShadow: true,
          forwardScreenShadow: { format: 'r8unorm', neutral: false },
        }),
        [],
      );

      expect(topology.prepassMode).toBe('none');
      expect(topology.forwardPrepass).toBe(false);
      expect(topology.needsMsaaDepthResolve).toBe(false);
      expect(topology.aoEnabled).toBe(false);
      expect(topology.forwardFullDepthSsao).toBe(false);
      expect(topology.forwardInlineSsr).toBe(false);
      expect(topology.hasContactShadow).toBe(false);
      expect(topology.forwardScreenShadow).toBeUndefined();
      expect(topology.fxaaEnabled).toBe(cfg.fxaa);
      if (cfg.sampleCount === 4) {
        expect(topology.hasMotionBlur).toBe(false);
      }

      const compiled = compileKernelRenderPipeline(createKernelStandardPipeline(topology), [], {
        surfaceSize: { width: 256, height: 144 },
      }).unwrap();
      const info = compiled.inspect();
      const passNames = info.passes.map((p) => p.name);

      expect(passNames).not.toContain('standard-scene-surface-data');
      expect(passNames).not.toContain('standard-depth-prepass');
      expect(passNames).not.toContain('standard-scene-surface-center');
      expect(passNames).not.toContain('standard-forward-depth-prepass');
      expect(passNames).not.toContain('forward-screen-depth-resolve');
      expect(passNames).not.toContain('hzb-seed');
      expect(passNames).not.toContain('ssao-calc');
      expect(passNames).not.toContain('standard-contact-mask');
      if (cfg.sampleCount === 4) {
        expect(passNames).not.toContain('standard-motion-blur');
      }
      expect(passNames.includes('standard-final')).toBe(cfg.fxaa);

      const mainPass = info.passes.find((p) => p.name === 'standard-forward-opaque');
      expect(mainPass?.depthAttachment).toMatchObject({
        target: 'standard-scene-depth',
        loadOp: 'clear',
      });
      expect(info.resources.find((r) => r.name === 'standard-scene-depth')?.sampleCount).toBe(
        cfg.sampleCount,
      );
    }
  });

  it('Mode 1 (single-sample): emits colorless prepass or split static-depth + moving-velocity without clearing depth twice', () => {
    // 1a. Plain 1x Forward: colorless `standard-scene-surface-data` primes `standard-scene-depth`; main loads it.
    const plain = compileKernelRenderPipeline(
      createKernelStandardPipeline(makeBaseTopology({ sampleCount: 1 })),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const plainInfo = plain.inspect();
    const plainPre = plainInfo.passes.find((p) => p.name === 'standard-scene-surface-data');
    const plainMain = plainInfo.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(plainPre?.colorAttachments).toEqual([]);
    expect(plainPre?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
      storeOp: 'store',
    });
    expect(plainMain?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'load',
    });

    // 1b. Split 1x velocity prepass: `standard-depth-prepass` (colorless) + `standard-depth-velocity` (r32uint, loadOp:'load')
    //     -> `standard-forward-opaque` (loadOp:'load'), zero duplicate `standard-scene-surface-data`.
    const vel = createSceneVelocityKernelFeature(createMockAssets()).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    try {
      const { topology } = buildStandardTopologyKey(makeFrameInput(), makeKeyBase(), [vel.feature]);
      expect(topology.prepassMode).toBe('single-sample');
      expect(topology.hasVelocityFeature).toBe(true);
      const splitInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline(topology),
        [vel.feature],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const splitNames = splitInfo.passes.map((p) => p.name);
      expect(splitNames).toContain('standard-depth-prepass');
      expect(splitNames).toContain('standard-depth-velocity');
      expect(splitNames).not.toContain('standard-scene-surface-data');
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-depth-prepass')?.colorAttachments,
      ).toEqual([]);
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-depth-velocity')?.depthAttachment?.loadOp,
      ).toBe('load');
      expect(
        splitInfo.passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment?.loadOp,
      ).toBe('load');
      expect(splitInfo.resources.find((r) => r.name === 'standard-scene-velocity')?.format).toBe(
        'r32uint',
      );
    } finally {
      vel.dispose();
    }
  });

  it('Mode 2 (msaa-native): supports pre-opaque colorless & motion-matched depth resolve, hzbSeedMsaa resolve-skip, and single merged sky+opaque+transparent auto-discard batch', () => {
    // 2a. Pre-opaque colorless `forward-screen-depth-resolve` + merged `sky + opaque + transparent` with auto-discard.
    const { topology: contactTopo } = buildStandardTopologyKey(
      makeFrameInput({
        skybox: { zenith: [0.1, 0.2, 0.5], horizon: [0.5, 0.6, 0.8], ground: [0.2, 0.2, 0.2] },
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({ hasTransparent: true, hasContactShadow: true }),
      [],
    );
    expect(contactTopo.prepassMode).toBe('msaa-native');
    expect(contactTopo.needsMsaaDepthResolve).toBe(true);
    expect(contactTopo.msaaTemporal).toBe(false);

    const contactInfo = compileKernelRenderPipeline(createKernelStandardPipeline(contactTopo), [], {
      surfaceSize: { width: 256, height: 144 },
    })
      .unwrap()
      .inspect();
    const contactNames = contactInfo.passes.map((p) => p.name);
    expect(contactNames.indexOf('standard-scene-surface-data')).toBeLessThan(
      contactNames.indexOf('forward-screen-depth-resolve'),
    );
    expect(contactNames.indexOf('forward-screen-depth-resolve')).toBeLessThan(
      contactNames.indexOf('standard-contact-mask'),
    );
    expect(contactNames.indexOf('standard-contact-mask')).toBeLessThan(
      contactNames.indexOf('standard-skybox'),
    );
    expect(contactNames).not.toContain('standard-scene-surface-center');
    expect(contactNames).not.toContain('standard-msaa-color-sync');

    // Colorless resolve: 0 color attachments, outputs 1x depth32float.
    const colorlessResolve = contactInfo.passes.find(
      (p) => p.name === 'forward-screen-depth-resolve',
    );
    expect(colorlessResolve?.colorAttachments).toEqual([]);
    expect(colorlessResolve?.depthAttachment?.target).toBe('forward-screen-depth-resolve-depth');

    // Single merged MSAA color pass (`sky + opaque + transparent`) with 1 resolve + auto-discard.
    const mergedBatch = contactInfo.rasterBatches.find(
      (b) => b.name === 'standard-skybox + standard-forward-opaque + standard-forward-transparent',
    );
    expect(mergedBatch).toBeDefined();
    expect(mergedBatch?.colorAttachments[0]).toMatchObject({
      target: 'standard-hdr-msaa',
      resolveTarget: 'standard-hdr-color',
      loadOp: 'clear',
      storeOp: 'discard',
    });

    // 2b. Motion-matched MSAA depth+temporal co-resolve (`msaaTemporal: true`): 1 rgba16float color attachment (no r32float aux).
    const vel = createSceneVelocityKernelFeature(createMockAssets()).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    try {
      const { topology: motionTopo } = buildStandardTopologyKey(
        makeFrameInput({
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5],
            sampleCount: 4,
            motionBlur: { shutterAngle: 180, maxRadiusPixels: 16 },
          },
        }),
        makeKeyBase(),
        [vel.feature],
      );
      expect(motionTopo.prepassMode).toBe('msaa-native');
      expect(motionTopo.msaaTemporal).toBe(true);
      expect(motionTopo.needsMsaaDepthResolve).toBe(true);

      const motionInfo = compileKernelRenderPipeline(
        createKernelStandardPipeline(motionTopo),
        [vel.feature],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const velPass = motionInfo.passes.find((p) => p.name === 'standard-depth-velocity');
      expect(velPass?.colorAttachments?.map((c) => c.target)).toEqual(['scene-temporal-msaa']);
      expect(motionInfo.resources.find((r) => r.name === 'scene-temporal-msaa')).toMatchObject({
        format: 'rgba16float',
        sampleCount: 4,
      });
      const pairedResolve = motionInfo.passes.find(
        (p) => p.name === 'forward-screen-depth-resolve',
      );
      expect(pairedResolve?.colorAttachments?.map((c) => c.target)).toEqual([
        'standard-scene-temporal',
      ]);
      expect(motionInfo.resources.find((r) => r.name === 'standard-scene-temporal')).toMatchObject({
        format: 'rgba16float',
        sampleCount: 1,
      });
      expect(pairedResolve?.depthAttachment?.target).toBe('forward-screen-depth-resolve-depth');
      expect(motionInfo.passes.map((p) => p.name)).not.toContain('standard-scene-surface-data');
    } finally {
      vel.dispose();
    }

    // 2c. Inline SSR without 1x depth consumers on compute-capable WebGPU skips `forward-screen-depth-resolve`
    //     and feeds 4x `standard-scene-depth` directly into `hzb-seed` (`hzbSeedMsaa`).
    const { topology: ssrSkipTopo } = buildStandardTopologyKey(
      makeFrameInput({
        forwardInlineSsr: { enabled: true },
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({ supportsCompute: true }),
      [],
    );
    expect(ssrSkipTopo.prepassMode).toBe('msaa-native');
    expect(ssrSkipTopo.needsMsaaDepthResolve).toBe(false);

    const ssrSkipCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(ssrSkipTopo),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const ssrSkipInfo = ssrSkipCompiled.inspect();
    expect(ssrSkipInfo.passes.map((p) => p.name)).not.toContain('forward-screen-depth-resolve');
    expect(ssrSkipInfo.passes.map((p) => p.name)).toContain('hzb-seed');
    expect(
      ssrSkipInfo.dependencies.some(
        (d) =>
          d.kind === 'RAW' &&
          d.resource === 'standard-scene-depth' &&
          d.fromPass === 'standard-scene-surface-data' &&
          d.toPass === 'hzb-seed',
      ),
    ).toBe(true);

    // Confirm `hzb-seed` binds `hzbSeedMsaa` shader when skipping depth resolve.
    const rec = new FrameRecorder();
    ssrSkipCompiled.record(rec, {
      width: 256,
      height: 144,
      compositeOnly: false,
      supportsScene4Bgl: true,
      skipScene4BglDraw: true,
      camera: { viewProj: IDENT_MAT4, position: [0, 1, 5] },
      clearColor: [0, 0, 0, 1],
      clearColorOp: 'clear',
      clearDepthOp: 'clear',
      customOpaqueDraws: [],
      customTransparentDraws: [],
      customShadowQueues: [],
      fallbackDraws: [],
      ssrHistoryReadId: 10,
      ssrHistoryWriteId: 11,
      tonemapUboBytes: new Uint8Array(64),
      postSampler: 1,
      colorLutTextureId: 0,
      shaders: {
        hzbSeed: 700 as ShaderProgramId,
        hzbSeedMsaa: 777 as ShaderProgramId,
        hzbReduce: 701 as ShaderProgramId,
        ssrHistoryCopy: 702 as ShaderProgramId,
        tonemapOutput: 703 as ShaderProgramId,
        tonemapLdr: 704 as ShaderProgramId,
      },
    } as unknown as KernelStandardPipelineFrame);
    const fullscreenShaders: number[] = [];
    const words = rec.commandSlice;
    for (let cursor = 0; cursor < words.length; ) {
      const hdr = words[cursor] as number;
      const op = hdr & 0xffff;
      const len = hdr >>> 16;
      if (op === CMD_DRAW_FULLSCREEN) {
        fullscreenShaders.push(words[cursor + 1] as number);
      }
      cursor += len;
    }
    expect(fullscreenShaders).toContain(777);
    expect(fullscreenShaders).not.toContain(700);
  });

  it('Mode 3 (msaa-center-only / WebGL2): keeps 4x MSAA on main targets and emits 1x colorless standard-scene-surface-center for early depth consumers', () => {
    let seenDecalDepth: KernelGraphTextureHandle | undefined;
    const decalStub = makeDecalStubFeature((d) => {
      seenDecalDepth = d;
    });

    const { topology } = buildStandardTopologyKey(
      makeFrameInput({
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 4,
        },
      }),
      makeKeyBase({
        supportsScene4Bgl: false,
        supportsCompute: false,
        hasContactShadow: true,
      }),
      [decalStub],
    );

    // WebGL2 4x MSAA MUST NOT be silently downgraded to 1x!
    expect(topology.sampleCount).toBe(4);
    expect(topology.prepassMode).toBe('msaa-center-only');
    expect(topology.needsMsaaDepthResolve).toBe(false);

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(topology),
      [decalStub],
      { surfaceSize: { width: 256, height: 144 } },
    ).unwrap();
    const info = compiled.inspect();
    const passNames = info.passes.map((p) => p.name);

    expect(passNames).toContain('standard-scene-surface-center');
    expect(passNames).not.toContain('standard-scene-surface-data');
    expect(passNames).not.toContain('forward-screen-depth-resolve');

    const centerPass = info.passes.find((p) => p.name === 'standard-scene-surface-center');
    expect(centerPass?.colorAttachments).toEqual([]);
    expect(centerPass?.depthAttachment).toMatchObject({
      target: 'standard-scene-surface-depth',
      loadOp: 'clear',
      storeOp: 'store',
    });

    // Main targets remain 4x MSAA and main opaque pass clears 4x depth directly.
    expect(info.resources.find((r) => r.name === 'standard-hdr-msaa')?.sampleCount).toBe(4);
    expect(info.resources.find((r) => r.name === 'standard-scene-depth')?.sampleCount).toBe(4);
    expect(info.resources.find((r) => r.name === 'standard-scene-surface-depth')).toMatchObject({
      format: 'depth32float',
      sampleCount: 1,
    });
    expect(
      info.passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment,
    ).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
    });
    expect(seenDecalDepth?.name).toBe('standard-scene-surface-depth');
  });

  it('enforces 0 B/px normal/roughness in Forward Prepass and no COPY_SRC on sampled-only scene-depth', () => {
    const scenarios: readonly {
      readonly label: string;
      readonly topology: KernelStandardGraphTopology;
      readonly features?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
    }[] = [
      {
        label: 'forward-contact-shadow',
        topology: makeBaseTopology({ hasContactShadow: true }),
      },
      {
        label: 'forward-full-depth-ssao',
        topology: makeBaseTopology({ forwardFullDepthSsao: true }),
      },
      {
        label: 'forward-inline-ssr',
        topology: makeBaseTopology({ forwardInlineSsr: true, hzbMipCount: 4 }),
      },
      {
        label: 'forward-decals-1x',
        topology: makeBaseTopology(),
        features: [makeDecalStubFeature()],
      },
      {
        label: 'forward-decals-4x',
        topology: makeBaseTopology({ sampleCount: 4 }),
        features: [makeDecalStubFeature()],
      },
    ];

    for (const s of scenarios) {
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(s.topology),
        s.features ?? [],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const resNames = info.resources.map((r) => r.name);
      const passNames = info.passes.map((p) => p.name);
      expect(resNames, s.label).not.toContain('standard-scene-surface-normal');
      expect(resNames, s.label).not.toContain('standard-gbuf-normal');
      expect(passNames, s.label).not.toContain('standard-gbuffer');

      const prepass = info.passes.find(
        (p) => p.name === 'standard-scene-surface-data' || p.name === 'standard-depth-prepass',
      );
      expect(prepass, s.label).toBeDefined();
      expect(prepass?.colorAttachments, s.label).toEqual([]);

      const depthRes = info.resources.find((r) => r.name === 'standard-scene-depth');
      expect(depthRes, s.label).toBeDefined();
      expect((depthRes?.derivedUsage ?? 0) & GPU_TEX_COPY_SRC, s.label).toBe(0);
    }
  });

  it('enforces 24 B/px Compact Deferred standard-gbuffer/4 (even with SSS/foliage) and 28 B/px with compactGbufferChannels', () => {
    const defSlots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(defSlots, [deferredPipelinePlugin]);
    // 1. Default Compact Deferred: 5 MRTs = rgba16float (8) + 4x r32uint (16) = 24 B/px.
    const compactDefault = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
        }),
        { slots: defSlots },
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const compactPass = compactDefault.passes.find((p) => p.name === 'standard-gbuffer');
    expect(compactPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
    ]);
    expect(
      compactPass?.colorAttachments?.map(
        (c) => compactDefault.resources.find((r) => r.name === c.target)?.format,
      ),
    ).toEqual(['rgba16float', 'r32uint', 'r32uint', 'r32uint', 'r32uint']);
    expect(sumPassColorBytesPerPixel(compactDefault, 'standard-gbuffer')).toBe(24);

    // 2. Compact Deferred WITH SSS / foliage (`deferredSubsurface: true`): GBuffer stays 24 B/px (5 MRTs)!
    const compactSss = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
          deferredSubsurface: true,
        }),
        { slots: defSlots },
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const compactSssPass = compactSss.passes.find((p) => p.name === 'standard-gbuffer');
    expect(compactSssPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
    ]);
    expect(sumPassColorBytesPerPixel(compactSss, 'standard-gbuffer')).toBe(24);
    expect(
      compactSss.passes
        .find((p) => p.name === 'standard-deferred-lighting')
        ?.colorAttachments?.map((c) => c.target),
    ).toContain('standard-subsurface-diffuse');

    // 3. Compact Deferred with optional `compactGbufferChannels: true`: +4 B/px r32uint = 28 B/px (NOT 36 B/px!).
    const compactChannels = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: true,
          compactGbufferChannels: true,
        }),
        { slots: defSlots },
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    const channelsPass = compactChannels.passes.find((p) => p.name === 'standard-gbuffer');
    expect(channelsPass?.colorAttachments?.map((c) => c.target)).toEqual([
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
      'deferred-lighting-channels',
    ]);
    expect(
      compactChannels.resources.find((r) => r.name === 'deferred-lighting-channels')?.format,
    ).toBe('r32uint');
    expect(sumPassColorBytesPerPixel(compactChannels, 'standard-gbuffer')).toBe(28);

    // 4. Full Deferred (`compactGbuffer: false`) comparison: 36 B/px (40 B/px with SSS).
    const fullDef = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          deferredPath: true,
          compactGbuffer: false,
        }),
        { slots: defSlots },
      ),
      [],
      { surfaceSize: { width: 256, height: 144 } },
    )
      .unwrap()
      .inspect();
    expect(fullDef.resources.find((r) => r.name === 'standard-gbuffer-normal-packed')?.format).toBe(
      'rg32uint',
    );
    expect(sumPassColorBytesPerPixel(fullDef, 'standard-gbuffer')).toBe(36);
  });

  it('allocates distinct queues when materials share a customShadowShaderKey with different customGBufferShaderKey overrides', () => {
    let nextShaderId = 100;
    const assets = {
      createSampler: () => ok(1),
      destroySampler: () => {},
      createTexture: () => ok(1),
      destroyTexture: () => {},
      createDynamicTexture: () => ok(1),
      destroyDynamicTexture: () => {},
      createBuffer: () => ok(1),
      destroyBuffer: () => {},
      registerShaderProgram: () => ok(nextShaderId++),
      destroyShaderProgram: () => {},
    };
    const kernel = {
      backendKind: 'webgpu',
      supportsScene4Bgl: () => true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      assets,
    } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [deferredPipelinePlugin]);
    try {
      const shadowId = renderer.registerCustomShader('cull-front-shadow', '/* shadow */').unwrap();
      const gbufA = renderer.registerCustomShader('tsl-gbuf-a', '/* gbuf a */').unwrap();
      const gbufB = renderer.registerCustomShader('tsl-gbuf-b', '/* gbuf b */').unwrap();

      const internal = renderer as unknown as {
        resolveEffectiveMaterialInput(input: Record<string, unknown>): { queue?: number };
        customShadowQueueList: readonly { queue: number; shaderId: number }[];
        customGBufferQueueList: readonly { queue: number; shaderId: number }[];
      };

      // Standard PBR FrontSide (shared shadow shader, NO custom G-Buffer)
      const qStd = internal.resolveEffectiveMaterialInput({
        customShadowShaderKey: 'cull-front-shadow',
      }).queue;
      // TSL Material A (same shared shadow shader + custom G-Buffer A)
      const qA = internal.resolveEffectiveMaterialInput({
        customShadowShaderKey: 'cull-front-shadow',
        customGBufferShaderKey: 'tsl-gbuf-a',
      }).queue;
      // TSL Material B (same shared shadow shader + custom G-Buffer B)
      const qB = internal.resolveEffectiveMaterialInput({
        customShadowShaderKey: 'cull-front-shadow',
        customGBufferShaderKey: 'tsl-gbuf-b',
      }).queue;
      // Identical tuple reuses qA
      const qA2 = internal.resolveEffectiveMaterialInput({
        customShadowShaderKey: 'cull-front-shadow',
        customGBufferShaderKey: 'tsl-gbuf-a',
      }).queue;

      expect(qStd).toBeDefined();
      expect(qA).toBeDefined();
      expect(qB).toBeDefined();
      expect(qA).not.toBe(qStd);
      expect(qB).not.toBe(qStd);
      expect(qB).not.toBe(qA);
      expect(qA2).toBe(qA);

      // Standard PBR queue must NOT appear in customGBufferQueueList; A and B must both survive.
      expect(internal.customGBufferQueueList).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ queue: qA, shaderId: gbufA }),
          expect.objectContaining({ queue: qB, shaderId: gbufB }),
        ]),
      );
      expect(internal.customGBufferQueueList.some((e) => e.queue === qStd)).toBe(false);
      expect(internal.customShadowQueueList).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ queue: qStd, shaderId: shadowId }),
          expect.objectContaining({ queue: qA, shaderId: shadowId }),
          expect.objectContaining({ queue: qB, shaderId: shadowId }),
        ]),
      );

      // Removing gbufA purges only qA without disturbing qStd or qB.
      renderer.removeCustomShader('tsl-gbuf-a');
      expect(internal.customGBufferQueueList.some((e) => e.queue === qA)).toBe(false);
      expect(internal.customShadowQueueList.some((e) => e.queue === qA)).toBe(false);
      expect(internal.customGBufferQueueList.some((e) => e.queue === qB)).toBe(true);
      expect(internal.customShadowQueueList.some((e) => e.queue === qStd)).toBe(true);
    } finally {
      renderer.dispose();
    }
  });

  it('emits DRAW_FLAG_SEEDED_DEPTH in forward-mrt standard-gbuffer when forward opaque already seeded mainDepth', () => {
    const collectDrawFlags = (depthAlreadySeeded: boolean, frameSeededDepth: boolean): number[] => {
      const captured: number[] = [];
      let encodeFn: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
      const builder = {
        addRasterPass: (_name: string, desc: { encode?: typeof encodeFn }) => {
          encodeFn = desc.encode;
          return ok(undefined);
        },
      };
      const tex = {
        id: 1,
        name: 't',
        format: 'rgba16float',
      } as unknown as KernelGraphTextureHandle;
      const depthTex = {
        id: 2,
        name: 'd',
        format: 'depth32float',
      } as unknown as KernelGraphTextureHandle;
      const res = addGBufferPass(
        builder as unknown as Parameters<typeof addGBufferPass>[0],
        {
          normal: tex,
          diffuse: tex,
          metalRough: tex,
          roughness: tex,
          depth: depthTex,
        },
        false,
        depthAlreadySeeded,
      );
      expect(res.ok).toBe(true);
      const fakePass = {
        setViewport: () => {},
        setScissorRect: () => {},
        drawRenderers: (desc: { drawFlags: number }) => {
          captured.push(desc.drawFlags);
        },
      };
      const fakeFrame = {
        supportsScene4Bgl: true,
        skipScene4BglDraw: false,
        width: 1280,
        height: 720,
        camera: { cullMask: 0xffff_ffff },
        shaders: { gbuffer: 1, gbufferSkinned: 2, gbufferCompact: 3, gbufferCompactSkinned: 4 },
        seededDepth: frameSeededDepth,
        mainCullId: 1,
        viewUniformOffset: 0,
        viewUniformLength: 64,
        skinnedObjectCount: 1,
        customGBufferQueues: [],
      } as unknown as KernelStandardPipelineFrame;
      encodeFn?.(fakePass, fakeFrame);
      return captured;
    };

    const seededAfterOpaque = collectDrawFlags(true, false);
    expect(seededAfterOpaque.length).toBeGreaterThan(0);
    expect(seededAfterOpaque.every((f) => (f & DRAW_FLAG_SEEDED_DEPTH) !== 0)).toBe(true);

    const unseededSplitFog = collectDrawFlags(false, false);
    expect(unseededSplitFog.length).toBeGreaterThan(0);
    expect(unseededSplitFog.every((f) => (f & DRAW_FLAG_SEEDED_DEPTH) === 0)).toBe(true);
  });

  it('single-sample Forward with forwardPrepass: false + opaque depth snapshot omits standard-scene-surface-data and copies mainDepth before transparent', () => {
    const { topology } = buildStandardTopologyKey(
      makeFrameInput({
        forwardPrepass: false,
        needOpaqueDepthSnapshot: true,
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5],
          sampleCount: 1,
        },
      }),
      makeKeyBase({ hasTransparent: true, hasOpaqueDepthSnapshot: true }),
      [],
    );
    expect(topology.prepassMode).toBe('none');
    expect(topology.hasOpaqueDepthSnapshot).toBe(true);

    const info = compileKernelRenderPipeline(createKernelStandardPipeline(topology), [], {
      surfaceSize: { width: 256, height: 144 },
    })
      .unwrap()
      .inspect();
    const names = info.passes.map((p) => p.name);
    expect(names).not.toContain('standard-scene-surface-data');
    expect(names).not.toContain('standard-depth-prepass');
    expect(names).toContain('standard-forward-opaque');
    expect(names).toContain('standard-opaque-depth-snapshot');
    expect(names).toContain('standard-forward-transparent');
    expect(names.indexOf('standard-forward-opaque')).toBeLessThan(
      names.indexOf('standard-opaque-depth-snapshot'),
    );
    expect(names.indexOf('standard-opaque-depth-snapshot')).toBeLessThan(
      names.indexOf('standard-forward-transparent'),
    );
  });

  it('skips un-prepassed custom masked queues (e.g. foliage cutout queue 2364) in depth prepass and clears DRAW_FLAG_SEEDED_DEPTH in opaque color pass', async () => {
    const { addUnifiedDepthPrepass, addOpaqueScenePass } = await import(
      '@forgeax/engine-shader/kernel-frame'
    );
    const { DRAW_FLAG_SEEDED_DEPTH } = await import('../command-stream.js');

    const fakeFrame = {
      supportsScene4Bgl: true,
      skipScene4BglDraw: false,
      compositeOnly: false,
      width: 1280,
      height: 720,
      camera: { cullMask: 0xffff_ffff },
      overrideShaderId: 0,
      forwardScreenRoute: 'none',
      seededDepth: true,
      seededMaskedPrepass: false,
      hasMaterialClipping: false,
      hasAlphaToCoverage: false,
      occlusionCandidates: false,
      geometryLane: 'direct',
      mainCullId: 1,
      viewUniformOffset: 0,
      viewUniformLength: 64,
      skinnedObjectCount: 0,
      customOpaqueDraws: [],
      customTransparentDraws: [],
      customShadowQueues: [
        { queue: 2364, shaderId: 40, masked: true },
        { queue: 2365, shaderId: 41, depthPrepassShaderId: 42, masked: true },
      ],
      customGBufferQueues: [],
      shaders: {
        depthPositionOnly: 10,
        depthPrepass: 11,
        depthPrepassMasked: 12,
        depthPrepassSkinned: 13,
        depthPrepassMaskedSkinned: 14,
        pbrOpaque: 15,
      },
    } as unknown as KernelStandardPipelineFrame;

    // 1. Depth prepass must NEVER draw queue 2364 (masked without depthPrepassShaderId),
    //    while queue 2365 (with dedicated depthPrepassShaderId=42) IS drawn with shader 42.
    let prepassEncode: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
    const prepassBuilder = {
      addRasterPass: (
        _name: string,
        desc: { encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void },
      ) => {
        prepassEncode = desc.encode;
        return { ok: true as const, value: undefined };
      },
    } as unknown as Parameters<typeof addUnifiedDepthPrepass>[0];
    const depthTex = {
      id: 1,
      name: 'mainDepth',
      format: 'depth32float',
    } as unknown as Parameters<typeof addUnifiedDepthPrepass>[2];
    expect(
      addUnifiedDepthPrepass(prepassBuilder, 'standard-scene-surface-data', depthTex, true).ok,
    ).toBe(true);
    const prepassDraws: { queueMin: number; queueMax: number; overrideShader?: number }[] = [];
    prepassEncode?.(
      {
        setViewport: () => {},
        setScissorRect: () => {},
        drawRenderers: (d: { queueMin: number; queueMax: number; overrideShader?: number }) => {
          prepassDraws.push(d);
        },
      },
      fakeFrame,
    );
    const covers2364 = prepassDraws.filter((d) => d.queueMin <= 2364 && d.queueMax >= 2364);
    expect(covers2364).toEqual([]);
    const covers2365 = prepassDraws.filter((d) => d.queueMin <= 2365 && d.queueMax >= 2365);
    expect(covers2365).toEqual([
      expect.objectContaining({ queueMin: 2365, queueMax: 2365, overrideShader: 42 }),
    ]);

    // 2. Opaque color pass with seededDepth=true must clear DRAW_FLAG_SEEDED_DEPTH on queue 2364
    //    while preserving DRAW_FLAG_SEEDED_DEPTH on prepassed ranges (including queue 2365).
    let opaqueEncode: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
    const opaqueBuilder = {
      addRasterPass: (
        _name: string,
        desc: { encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void },
      ) => {
        opaqueEncode = desc.encode;
        return { ok: true as const, value: undefined };
      },
    } as unknown as Parameters<typeof addOpaqueScenePass>[0];
    const colorTex = {
      id: 2,
      name: 'hdrColor',
      format: 'rgba16float',
    } as unknown as Parameters<typeof addOpaqueScenePass>[1][number];
    expect(
      addOpaqueScenePass(
        opaqueBuilder,
        [colorTex],
        undefined,
        false,
        depthTex,
        undefined,
        false,
        false,
        false,
        false,
        false,
        undefined,
        undefined,
        true,
      ).ok,
    ).toBe(true);
    const opaqueDraws: { queueMin: number; queueMax: number; drawFlags: number }[] = [];
    opaqueEncode?.(
      {
        setViewport: () => {},
        setScissorRect: () => {},
        drawRenderers: (d: { queueMin: number; queueMax: number; drawFlags: number }) => {
          opaqueDraws.push(d);
        },
      },
      fakeFrame,
    );
    const draw2364 = opaqueDraws.filter((d) => d.queueMin <= 2364 && d.queueMax >= 2364);
    expect(draw2364.length).toBe(1);
    expect(((draw2364[0]?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH) === 0).toBe(true);
    const draw2365 = opaqueDraws.filter((d) => d.queueMin <= 2365 && d.queueMax >= 2365);
    expect(draw2365.length).toBe(1);
    expect(((draw2365[0]?.drawFlags ?? 0) & DRAW_FLAG_SEEDED_DEPTH) !== 0).toBe(true);
  });
});

it('keys planar prefilter independently of the native UI overlay route', () => {
  const frame = makeFrameInput();
  const keys = new Set<string>();
  for (const nativeUi of [undefined, 'compositor', 'texture'] as const) {
    for (const enabled of [false, true]) {
      const camera = {
        ...frame.camera,
        planarPrefilter: {
          planeNormal: [0, 1, 0] as const,
          planeDistance: 0,
          prefilterRoughness: enabled ? 0.2 : 0,
          prefilterRoughnessDistance: 100,
        },
      };
      const { topoKey, topology } = buildStandardTopologyKey(
        { ...frame, camera },
        makeKeyBase({ directTargetOutput: true, nativeUi }),
        [],
      );
      expect(topology.planarDepthPrefilter).toBe(enabled);
      keys.add(topoKey);
    }
  }
  expect(keys.size).toBe(6);
});

describe('WebGL2 4x MSAA 1x-depth routing (no multisampled texture binding or orphan textures)', () => {
  const GPU_TEX_TEXTURE_BINDING = 0x04;

  function assertNoSampledMsaaTextures(info: CompiledKernelGraphInfo): void {
    const offending = info.resources.filter(
      (r) => r.sampleCount > 1 && (r.derivedUsage & GPU_TEX_TEXTURE_BINDING) !== 0,
    );
    expect(offending).toEqual([]);
  }

  function assertNoOrphanTransientTextures(info: CompiledKernelGraphInfo): void {
    const orphans = info.resources.filter(
      (r) => r.origin === 'transient' && (r.firstPass < 0 || r.lastPass < r.firstPass),
    );
    expect(orphans).toEqual([]);
  }

  it('routes atmosphere, opaque fog, medium snapshot, and debug lines through 1x center depth on WebGL2 4x MSAA', () => {
    const assets = createMockAssets();
    const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: false }).unwrap();
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    try {
      const features = [atmo.feature, ...(atmo.aerialFeature ? [atmo.aerialFeature] : [])];
      const built = buildStandardTopologyKey(
        makeFrameInput({
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5] as const,
            sampleCount: 4,
          },
          fog: { mode: 'exp2', color: [0.6, 0.7, 0.8], density: 0.01 },
          needOpaqueDepthSnapshot: true,
        }),
        makeKeyBase({
          supportsScene4Bgl: false,
          supportsCompute: false,
          hasSingleLayerMedium: true,
          hasOpaqueDepthSnapshot: true,
          hasDebugLines: true,
        }),
        features,
      );
      expect(built.topology.prepassMode).toBe('msaa-center-only');
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(built.topology, { opaqueFogShaders }),
        features,
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toContain('standard-scene-surface-center');
      expect(passNames).toContain('atmosphere-background');
      expect(passNames).toContain('atmosphere-opaque-composition');
      expect(passNames).toContain('standard-opaque-depth-snapshot');
      expect(passNames).not.toContain('single-layer-medium-opaque-resolve');
      assertNoSampledMsaaTextures(info);
      assertNoOrphanTransientTextures(info);
    } finally {
      opaqueFogShaders.dispose();
      atmo.dispose();
    }
  });

  it('schedules msaa-center-only prepass for standalone analytic fog on WebGL2 4x MSAA', () => {
    const assets = createMockAssets();
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    try {
      const built = buildStandardTopologyKey(
        makeFrameInput({
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5] as const,
            sampleCount: 4,
          },
          fog: { mode: 'linear', color: [0.5, 0.6, 0.7], near: 10, far: 100 },
          hasWaterSlw: true,
        }),
        makeKeyBase({
          supportsScene4Bgl: false,
          supportsCompute: false,
        }),
        [],
      );
      expect(built.topology.hasOpaqueFog).toBe(true);
      expect(built.topology.prepassMode).toBe('msaa-center-only');
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(built.topology, { opaqueFogShaders }),
        [],
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toContain('standard-scene-surface-center');
      expect(passNames).toContain('analytic-fog');
      assertNoSampledMsaaTextures(info);
      assertNoOrphanTransientTextures(info);
    } finally {
      opaqueFogShaders.dispose();
    }
  });

  it('avoids orphan debug-depth texture when WebGL2 4x MSAA disables forwardPrepass under renderScale < 1', () => {
    const built = buildStandardTopologyKey(
      makeFrameInput({
        forwardPrepass: false,
        renderScale: 0.5,
        camera: {
          view: IDENT_MAT4,
          proj: IDENT_MAT4,
          viewProj: IDENT_MAT4,
          position: [0, 1, 5] as const,
          sampleCount: 4,
        },
      }),
      makeKeyBase({
        supportsScene4Bgl: false,
        supportsCompute: false,
        hasDebugLines: true,
      }),
      [],
    );
    expect(built.topology.prepassMode).toBe('none');
    const info = compileKernelRenderPipeline(createKernelStandardPipeline(built.topology), [], {
      surfaceSize: { width: 256, height: 144 },
    })
      .unwrap()
      .inspect();
    expect(info.resources.find((r) => r.name === 'standard-debug-lines-depth')).toBeUndefined();
    assertNoSampledMsaaTextures(info);
    assertNoOrphanTransientTextures(info);
  });

  it('derives automatic 4x depth work from atmosphere inputs and independent readers', () => {
    const assets = createMockAssets();
    const frame = makeFrameInput({ forwardPrepass: 'auto' });
    const msaa = { ...frame, camera: { ...frame.camera, sampleCount: 4 as const } };
    for (const native of [true, false]) {
      const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: native }).unwrap();
      try {
        const features = [atmo.feature, ...(atmo.aerialFeature ? [atmo.aerialFeature] : [])];
        const base = makeKeyBase({ supportsScene4Bgl: native, supportsCompute: native });
        const { topology } = buildStandardTopologyKey(msaa, base, features);
        expect(topology.prepassMode).toBe(native ? 'none' : 'msaa-center-only');
        expect(topology.needsMsaaDepthResolve).toBe(false);
        const info = compileKernelRenderPipeline(createKernelStandardPipeline(topology), features, {
          surfaceSize: { width: 256, height: 144 },
        })
          .unwrap()
          .inspect();
        const names = info.passes.map((pass) => pass.name);
        expect(names).toContain('atmosphere-background');
        expect(names).toContain('atmosphere-opaque-composition');
        expect(names).not.toContain('forward-screen-depth-resolve');
        const opaque = info.passes.find((pass) => pass.name === 'standard-forward-opaque');
        expect(opaque?.depthAttachment?.loadOp).toBe('clear');
        if (native) {
          expect(names).not.toContain('standard-scene-surface-data');
          expect(info.resources.some((r) => r.name === 'forward-screen-depth-resolve-depth')).toBe(
            false,
          );
          const forced = buildStandardTopologyKey(
            { ...msaa, forwardPrepass: true },
            base,
            features,
          );
          expect(forced.topology.prepassMode).toBe('msaa-native');
          expect(forced.topology.needsMsaaDepthResolve).toBe(false);
          const decal = makeDecalStubFeature();
          const mixed = buildStandardTopologyKey(msaa, base, [...features, decal]);
          expect(mixed.topology.needsMsaaDepthResolve).toBe(true);
          expect(mixed.topoKey).not.toBe(forced.topoKey);
        } else {
          expect(names).toContain('standard-scene-surface-center');
        }
      } finally {
        atmo.dispose();
      }
    }
  });

  it('keeps native 4x MSAA depth sampling intact on WebGPU with atmosphere and opaque fog', () => {
    const assets = createMockAssets();
    const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);
    try {
      const features = [atmo.feature, ...(atmo.aerialFeature ? [atmo.aerialFeature] : [])];
      const built = buildStandardTopologyKey(
        makeFrameInput({
          camera: {
            view: IDENT_MAT4,
            proj: IDENT_MAT4,
            viewProj: IDENT_MAT4,
            position: [0, 1, 5] as const,
            sampleCount: 4,
          },
          fog: { mode: 'exp2', color: [0.6, 0.7, 0.8], density: 0.01 },
        }),
        makeKeyBase({
          supportsScene4Bgl: true,
          supportsCompute: true,
        }),
        features,
      );
      expect(built.topology.prepassMode).toBe('msaa-native');
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(built.topology, { opaqueFogShaders }),
        features,
        { surfaceSize: { width: 256, height: 144 } },
      )
        .unwrap()
        .inspect();
      const passNames = info.passes.map((p) => p.name);
      expect(passNames).toContain('atmosphere-background');
      expect(passNames).toContain('atmosphere-opaque-composition');
      const sceneDepth = info.resources.find((r) => r.name === 'standard-scene-depth');
      expect(sceneDepth?.sampleCount).toBe(4);
      expect(((sceneDepth?.derivedUsage ?? 0) & GPU_TEX_TEXTURE_BINDING) !== 0).toBe(true);
      assertNoOrphanTransientTextures(info);
    } finally {
      opaqueFogShaders.dispose();
      atmo.dispose();
    }
  });
});

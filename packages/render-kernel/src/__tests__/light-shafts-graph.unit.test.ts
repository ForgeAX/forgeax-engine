import {
  addOpaqueFogPasses,
  createOpaqueFogShaderCache,
  packAnalyticFogViewUniform,
} from '@forgeax/engine-shader/feature-atmosphere-sky';
import { buildStandardTopologyKey } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { CMD_DEF_BINDING_SET, CMD_DRAW_FULLSCREEN } from '../command-stream.js';
import {
  type BufferId,
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  createPipelineTargets,
  type KernelStandardPipelineFrame as Frame,
  FrameRecorder,
  type KernelAssetApi,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  KernelRenderGraphBuilder,
  type KernelShaderProgramDesc,
  type KernelStandardGraphTopology,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
  ok,
  RenderPluginSlotRegistry,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../index.js';
import {
  createAtmosphereSkyKernelFeature,
  readGraphAtmosphereBundle,
} from '../pipeline/features/atmosphere-sky-feature.js';
import { createAutoExposureKernelFeature } from '../pipeline/features/auto-exposure-feature.js';
import { createCameraPostEffectsKernelFeature } from '../pipeline/features/camera-post-effects-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import {
  createLightShaftBloomKernelFeature,
  createLightShaftOcclusionKernelFeature,
  DEFAULT_LIGHT_SHAFTS_PROFILE,
  LIGHT_SHAFT_BLOOM_FEATURE_NAME,
  LIGHT_SHAFT_OCCLUSION_EXTRA_KEY,
  LIGHT_SHAFT_OCCLUSION_FEATURE_NAME,
  LIGHT_SHAFT_PARAMS_BYTES,
  lightShaftScaledExtent,
  MAX_LIGHT_SHAFT_BLOOM_LIGHTS,
  packLightShaftParams,
  projectLightShaftOrigin,
  resolveLightShaftBloomFormat,
  resolveLightShaftBlurFraction,
  resolveLightShaftEffectiveDirection,
  resolveLightShaftOcclusionFormat,
} from '../pipeline/features/light-shafts-feature.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';
import { createTaaKernelFeature } from '../pipeline/features/taa-feature.js';
import { createTemporalUpscalerKernelFeature } from '../pipeline/features/temporal-upscaler-feature.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { motionBlurPlugin } from '../plugins/motion-blur.js';

const camera = {
  viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0]),
  position: [0, 0, 0] as const,
};
const size = { width: 641, height: 361 };
const sun = { direction: [0, 0, 1], lightEntityId: 1, occlusionDepthRange: 1000 };
const occ = {
  ...sun,
  active: true,
  occlusionMaskDarkness: 0.05,
  consumers: { atmosphere: false, analyticFog: true, volumetricFog: false },
  camera,
};
const light = {
  ...sun,
  bloomScale: 0.2,
  bloomMaxBrightness: 100,
  bloomTint: [1, 1, 1],
  bloomThreshold: 0,
};
const bloom = {
  lights: [light],
  autoExposureActive: false,
  manualExposure: 1,
  camera,
};

interface CompileGraphOptions {
  readonly surfaceSize?: { readonly width: number; readonly height: number };
  readonly sceneExtent?: { readonly width: number; readonly height: number } | undefined;
  readonly sceneScale?: number | undefined;
  readonly hdrFormat?: GPUTextureFormat;
  readonly withUpstreamResolve?: boolean;
}

function setup() {
  let id = 0;
  const shaders: KernelShaderProgramDesc[] = [];
  const programs = new Map<number, KernelShaderProgramDesc>();
  const destroyed: number[] = [];
  const assets = {
    registerShaderProgram(desc: KernelShaderProgramDesc) {
      shaders.push(desc);
      programs.set(id + 1, desc);
      return ok(++id as ShaderProgramId);
    },
    destroyShaderProgram() {
      return ok(undefined);
    },
    createBuffer() {
      return ok(++id as BufferId);
    },
    destroyBuffer() {
      return ok(undefined);
    },
    writeBuffer() {
      return ok(undefined);
    },
    createSampler() {
      return ok(++id as SamplerId);
    },
    destroySampler() {
      return ok(undefined);
    },
    createTexture() {
      return ok(++id as TextureId);
    },
    destroyTexture(t: number) {
      destroyed.push(t);
      return ok(undefined);
    },
  } as unknown as KernelOwnedAssetApi & KernelAssetApi;

  const a = createLightShaftOcclusionKernelFeature(assets, {
    r16floatRenderable: true,
  }).unwrap();
  const b = createLightShaftBloomKernelFeature(assets, {
    rg11b10ufloatRenderable: true,
  }).unwrap();

  const compile = (
    feature: KernelRenderFeature<Frame>,
    extent = size,
    opts: CompileGraphOptions = {},
  ) => {
    const surfaceSize = opts.surfaceSize ?? extent;
    const hdrFormat = opts.hdrFormat ?? 'rgba16float';
    const hasCustomExtent = 'sceneExtent' in opts;
    const sceneExtent = hasCustomExtent ? opts.sceneExtent : extent;
    const builder = new KernelRenderGraphBuilder<Frame>();
    const sceneColor = builder
      .importTexture(
        'color',
        {
          format: hdrFormat,
          ...(sceneExtent !== undefined
            ? sceneExtent
            : opts.sceneScale !== undefined
              ? { scale: opts.sceneScale }
              : {}),
        },
        () => 100 as TextureId,
      )
      .unwrap();
    const sceneDepth = builder
      .importTexture(
        'depth',
        {
          format: 'depth32float',
          ...(sceneExtent !== undefined
            ? sceneExtent
            : opts.sceneScale !== undefined
              ? { scale: opts.sceneScale }
              : {}),
        },
        () => 101 as TextureId,
      )
      .unwrap();
    const targets = createPipelineTargets({
      sceneColor,
      sceneDepth,
      ...(sceneExtent !== undefined ? { sceneExtent } : {}),
      ...(opts.sceneScale !== undefined ? { sceneScale: opts.sceneScale } : {}),
      hdrFormat,
      outputTarget: sceneColor,
    });
    let resolvedHistory: KernelGraphTextureHandle | undefined;
    if (opts.withUpstreamResolve === true) {
      resolvedHistory = builder
        .importTexture('clean-history', { format: hdrFormat }, () => 103 as TextureId)
        .unwrap();
      builder
        .addRasterPass('taa-resolve', {
          reads: [sceneColor],
          colorAttachments: [{ target: resolvedHistory, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        })
        .unwrap();
      targets.setCurrentColor?.(resolvedHistory);
    }
    feature.install(builder, targets).unwrap();
    const graph = builder.compile({ surfaceSize }).unwrap();
    const capture = (cam = camera, sampleCount = 1, extraFrame: Partial<Frame> = {}) => {
      const rec = new FrameRecorder();
      graph.record(rec, {
        ...surfaceSize,
        camera: cam,
        postSampler: 5,
        sampleCount,
        lights: [],
        objects: [],
        ...extraFrame,
      } as unknown as Frame);
      return rec;
    };
    const record = (cam = camera, extraFrame: Partial<Frame> = {}) => {
      const rec = capture(cam, 1, extraFrame);
      return new Float32Array(rec.uniformDataSlice.buffer, 0, rec.uniformDataSlice.length / 4);
    };
    const draws = (sampleCount = 1) => {
      const words = capture(camera, sampleCount).commandSlice;
      const sets = new Map<number, number[]>();
      const result = [];
      for (let i = 0; i < words.length; i += Number(words[i]) >>> 16) {
        const op = Number(words[i]) & 0xffff;
        const wordId = Number(words[i + 1]);
        const arg = Number(words[i + 2]);
        if (op === CMD_DEF_BINDING_SET) {
          sets.set(
            wordId,
            Array.from({ length: arg }, (_, j) => Number(words[i + 3 + j * 3]) & 0xffff).sort(),
          );
        } else if (op === CMD_DRAW_FULLSCREEN) {
          result.push({ shader: programs.get(wordId), set: arg, slots: sets.get(arg) });
        }
      }
      return result;
    };
    return { targets, resolvedHistory, graph, info: graph.inspect(), record, draws };
  };
  return { a, b, assets, shaders, destroyed, compile };
}

describe('Directional light shafts (Main TAA architecture)', () => {
  // The graph publishes the 352-float View prefix, two incident lights and sky
  // parameters (4 vec4s), then the two cloud projections (2 mat3x4s).
  const atmosphereFrameFloats = 352 + 4 * 4 + 2 * 12;
  function atmosphereGraph(path: 'sky' | 'fog', supportsCompute: boolean) {
    const { assets, a, compile, shaders } = setup();
    const sky = createAtmosphereSkyKernelFeature(assets, { supportsCompute }).unwrap();
    const cache = createOpaqueFogShaderCache(assets);
    const rebuild = (active: boolean, aerialPerspectiveQuality: 'rgb' | 'fast') => {
      sky.setParams({ aerialPerspectiveQuality });
      a.setParams({
        ...occ,
        active,
        consumers: { ...occ.consumers, atmosphere: true, analyticFog: false },
      });
      return compile({
        name: 'atmosphere-test',
        stage: 'after-opaque',
        install(builder, targets) {
          sky.feature.install(builder, targets).unwrap();
          a.feature.install(builder, targets).unwrap();
          if (path === 'fog' && targets.sceneDepth) {
            return addOpaqueFogPasses(builder, {
              color: targets.sceneColor,
              depth: targets.sceneDepth,
              shaders: cache,
              targets,
            });
          }
          if (!sky.aerialFeature) throw new Error('Missing aerial perspective feature');
          return sky.aerialFeature.install(builder, targets);
        },
      });
    };
    return { rebuild, shaders };
  }

  it('applies opaque fog in the aerial pass only when the frame delegates it', () => {
    const { targets, graph, info } = atmosphereGraph('sky', true).rebuild(false, 'rgb');
    const bundle = readGraphAtmosphereBundle(targets);
    if (!bundle) throw new Error('missing atmosphere');
    // The final pass writes the last view uniform in this graph.
    expect(info.passes.at(-1)?.name).toBe('atmosphere-opaque-composition');
    const out = new Float32Array(atmosphereFrameFloats);
    for (const externalOpaqueFog of [true, false, undefined]) {
      const frame = {
        ...size,
        camera,
        postSampler: 5,
        sampleCount: 1,
        lights: [],
        objects: [],
        externalOpaqueFog,
        fog: { mode: 'exp', color: [0, 0, 0], directionalInscatteringLuminance: [0.5, 0.25, 0.1] },
      } as unknown as Frame;
      const recorder = new FrameRecorder();
      graph.record(recorder, frame);
      const bytes = recorder.uniformDataSlice;
      const view = new Float32Array(bytes.buffer, bytes.byteOffset + bytes.length - out.byteLength);
      const expected = externalOpaqueFog ? 0 : 1;
      expect([view[321], view[324], view[331]]).toEqual([expected, 0, 0]);
      bundle.packViewUniform(out, frame);
      expect([out[321], out[324], out[331]]).toEqual([expected, 0, 0]);
      bundle.packViewUniform(out, frame, { ownsOpaqueFog: !externalOpaqueFog });
      expect(out[321]).toBe(1 - expected);
    }
  });

  it.each([
    'rgb',
    'fast',
  ] as const)('packs %s directional inscattering luminance separately from opaque ownership', (quality) => {
    const { targets } = atmosphereGraph('fog', true).rebuild(true, quality);
    const bundle = readGraphAtmosphereBundle(targets);
    if (!bundle) throw new Error('missing atmosphere');
    const out = new Float32Array(352);
    const inverse = new Float32Array(16);
    const dirLum = [0.2, 0.4, 0.8] as const;
    const sunColor = [1, 1, 1] as const;
    const sunLum = 0.2126 * sunColor[0] + 0.7152 * sunColor[1] + 0.0722 * sunColor[2];
    const lights = [{ kind: 'directional', direction: [0, -1, 0], color: sunColor, intensity: 2 }];
    for (const [mode, expectedHasPrimary] of [
      ['exp', 1],
      ['none', 0],
      ['linear', 0],
      ['exp2', 0],
    ] as const) {
      const frame = {
        ...size,
        camera,
        lights,
        fog: {
          mode,
          color: [0, 0, 0],
          directionalInscatteringLuminance: dirLum,
          directionalInscatteringExponent: 5000,
        },
      } as unknown as Frame;
      for (const ownsOpaqueFog of [false, true]) {
        out.fill(-1);
        bundle.packViewUniform(out, frame, { ownsOpaqueFog });
        expect([...out.slice(320, 325)]).toEqual([
          0,
          ownsOpaqueFog && mode !== 'none' ? 0 : 1,
          0,
          0,
          0,
        ]);
        expect(out[331]).toBe(expectedHasPrimary);
        if (expectedHasPrimary === 1) {
          expect(out[328]).toBeCloseTo(dirLum[0] * 2 * sunLum, 5);
          expect(out[329]).toBeCloseTo(dirLum[1] * 2 * sunLum, 5);
          expect(out[330]).toBeCloseTo(dirLum[2] * 2 * sunLum, 5);
          expect(out[235]).toBe(1000);
        } else {
          expect([...out.slice(328, 331)]).toEqual([0, 0, 0]);
        }
      }
      out.fill(-1);
      packAnalyticFogViewUniform(out, frame, inverse);
      // Analytic fog clamps directional exponent to [1e-6, 1000] and gates
      // directional RGB strictly to exponential height fog with a primary light.
      expect([...out.slice(320, 326)]).toEqual([
        0,
        0,
        0,
        mode === 'none' ? 0 : 100,
        expectedHasPrimary,
        mode === 'none' ? 0 : 1000,
      ]);
      if (expectedHasPrimary === 1) {
        expect(out[328]).toBeCloseTo(dirLum[0] * 2 * sunLum, 5);
        expect(out[329]).toBeCloseTo(dirLum[1] * 2 * sunLum, 5);
        expect(out[330]).toBeCloseTo(dirLum[2] * 2 * sunLum, 5);
      } else {
        expect([...out.slice(328, 331)]).toEqual([0, 0, 0]);
      }
    }
  });

  it.each([
    128,
    Infinity,
  ])('preserves the sun angle at surface and sky depth with far=%s', (far) => {
    const { targets } = atmosphereGraph('fog', true).rebuild(false, 'rgb');
    const bundle = readGraphAtmosphereBundle(targets);
    if (!bundle) throw new Error('missing atmosphere');
    const position = [3, 4, 5] as const;
    const proj = kernelMat4Perspective(Math.PI / 2, 1, 1, far, new Float32Array(16));
    expect(proj.every(Number.isFinite)).toBe(true);
    const view = kernelMat4LookAt(position, [3, 4, 4], [0, 1, 0], new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    const frame = {
      ...size,
      camera: { position, viewProj, proj, far, near: 1 },
      lights: [{ kind: 'directional', direction: [0, 0, 1], color: [1, 1, 1], intensity: 1 }],
      fog: { mode: 'exp', color: [0, 0, 0] },
    } as unknown as Frame;
    const out = new Float32Array(352);
    bundle.packViewUniform(out, frame, { ownsOpaqueFog: true });
    const inv = out.slice(44, 60);
    // At 90 degrees FOV the off-axis ray (3/4, 0, -1) has cosine 4/5 with -Z.
    for (const depth of [0, 0.25]) {
      const project = (r: number) =>
        0.75 * Number(inv[r]) + depth * Number(inv[8 + r]) + Number(inv[12 + r]);
      const w = project(3);
      expect(w === 0).toBe(depth === 0 && far === Infinity);
      const delta = position.map((eye, i) => (w === 0 ? project(i) : project(i) / w - eye));
      const cosine =
        delta.reduce((sum, value, i) => sum - value * Number(out[16 + i]), 0) /
        Math.hypot(...delta);
      expect(cosine).toBeCloseTo(0.8, 6);
    }
  });

  it('reuses each sky compose program across graph rebuilds', () => {
    const { rebuild, shaders } = atmosphereGraph('sky', true);
    for (const active of [true, false]) {
      for (const quality of ['rgb', 'fast'] as const) {
        for (const samples of [1, 4]) {
          rebuild(active, quality).draws(samples);
          const count = shaders.length;
          rebuild(active, quality).draws(samples);
          expect(shaders).toHaveLength(count);
        }
      }
    }
  });

  for (const path of ['sky', 'fog'] as const) {
    it.each([
      true,
      false,
    ])(`binds occlusion only for scattering via ${path} with compute=%s`, (compute) => {
      const { rebuild } = atmosphereGraph(path, compute);
      const compose = (active: boolean, quality: 'rgb' | 'fast') =>
        rebuild(active, quality)
          .draws()
          .filter((d) => d.shader?.vertexEntryPoint === 'atmosphere_compose_vs');
      const [ext, scatter] = compose(true, 'rgb');
      const base = compute ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3, 6, 7, 8];
      expect(ext?.shader?.fragmentEntryPoint).toMatch(/extinction_fs$/);
      expect(ext?.slots).toEqual(base);
      expect(scatter?.shader?.fragmentEntryPoint).toMatch(/inscatter_fs$/);
      expect(scatter?.slots).toEqual([...base, 9]);
      const fast = compose(true, 'fast');
      expect(fast).toHaveLength(1);
      expect(fast[0]?.slots).toContain(9);
      const plain = compose(false, 'rgb');
      expect(plain).toHaveLength(2);
      expect(plain[0]?.slots).toEqual(base);
      expect(plain[1]?.set).toBe(plain[0]?.set);
    });
  }

  it('selects occluded fog and scattering shaders without changing extinction', () => {
    const { assets, shaders } = setup();
    const cache = createOpaqueFogShaderCache(assets);
    for (const count of [1, 4] as const) {
      cache.getAnalyticFogShader('rgba16float', count, true);
      expect(shaders.at(-1)?.code).toContain('fog.inscatter * preExposure * occ');
      for (const compute of [true, false]) {
        const ext = cache.getAtmosphereComposeShader('extinction', 'rgba16float', compute, count);
        expect(shaders.at(-1)?.code).not.toContain('light_shaft_occlusion');
        expect(
          cache.getAtmosphereComposeShader('extinction', 'rgba16float', compute, count, true),
        ).toBe(ext);
        for (const kind of ['fast', 'inscatter'] as const) {
          cache.getAtmosphereComposeShader(kind, 'rgba16float', compute, count, true);
          expect(shaders.at(-1)?.code).toContain('exposed * saturate(atmosphere_shaft_mask(uv))');
        }
      }
    }
    cache.dispose();
  });

  it('projects a distant sun, bounds the horizon and rejects negative w', () => {
    const out = new Float32Array(24);
    expect(projectLightShaftOrigin(camera.viewProj, [0, 0, -1], 2, 1, out)).toBe(false);
    const d = resolveLightShaftEffectiveDirection([0, 0, -1], [0, 0, 4], new Float32Array(3));
    expect(projectLightShaftOrigin(camera.viewProj, d, 2, 1, out)).toBe(true);
    expect([...out.slice(0, 6)]).toEqual([0.5, 0.25, 1, 2, 1, 0.5]);
    expect(projectLightShaftOrigin(camera.viewProj, [1, 0, 0.000002], 2, 1, out)).toBe(true);
    expect(out[0]).toBeCloseTo(-99.5);
    expect(lightShaftScaledExtent(size, 10)).toEqual({ width: 81, height: 46 });
    expect(resolveLightShaftBlurFraction(0.1, 12, 1)).toBeCloseTo(0.48);
    expect(resolveLightShaftBlurFraction(0.1, 12, 2)).toBe(1);
    expect(resolveLightShaftOcclusionFormat(false)).toBe('rgba16float');
    expect(resolveLightShaftBloomFormat(false)).toBe('rgba16float');
  });

  it('runs occlusion at after-opaque before main TAA/TemporalUpscaler with direct scattering reads and zero private TAA or occlusion-apply passes', () => {
    const { a, b, assets, compile } = setup();
    expect(a.feature.name).toBe(LIGHT_SHAFT_OCCLUSION_FEATURE_NAME);
    expect(a.feature.stage).toBe('after-opaque');

    a.setParams({ ...occ, blurPasses: 3, numSamples: 12 });
    const fused = compile(a.feature);
    expect(fused.targets.extras[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY]?.name).toBe('ls-occ-final');
    expect(fused.info.passes.map((p) => p.name)).toEqual([
      'light-shaft-occlusion-downsample',
      'light-shaft-occlusion-blur-0',
      'light-shaft-occlusion-blur-1',
      'light-shaft-occlusion-blur-2',
    ]);
    expect(fused.info.passes.map((p) => p.name)).toEqual(a.inspect().passNames);
    expect(fused.info.passes.some((p) => p.name.endsWith('-taa'))).toBe(false);
    expect(fused.info.passes.some((p) => p.name.endsWith('-occlusion-apply'))).toBe(false);
    expect(fused.info.resources.filter((r) => r.origin === 'transient').map((r) => r.name)).toEqual(
      ['ls-occ-a', 'ls-occ-final'],
    );
    expect(fused.info.resources.some((r) => r.name === 'ls-bloom-composite')).toBe(false);
    expect(a.inspect().format).toBe('r16float');
    const fusedDraws = fused.draws();
    expect(fusedDraws.at(-1)?.shader?.label).toContain('blur-finish-12');
    expect(fusedDraws.at(-1)?.shader?.code).toContain('const count = 12u;');
    expect(fusedDraws.at(-1)?.shader?.code).toContain('let finalOcc =');

    // Even blur count ping-pongs cleanly into ls-occ-final
    a.setParams({ ...occ, blurPasses: 2, numSamples: 16 });
    const even = compile(a.feature);
    expect(even.info.passes.map((p) => p.name)).toEqual([
      'light-shaft-occlusion-downsample',
      'light-shaft-occlusion-blur-0',
      'light-shaft-occlusion-blur-1',
    ]);
    expect(even.info.passes.at(-1)?.colorAttachments?.[0]?.target).toBe('ls-occ-final');
    expect(even.draws().at(-1)?.shader?.label).toContain('blur-finish.');
    expect(even.draws().at(-1)?.shader?.code).toContain('round(params.blurAndExposure.y)');

    // blurPasses === 0 uses standalone occlusion finish pass with zero private TAA
    a.setParams({ ...occ, blurPasses: 0 });
    const zero = compile(a.feature);
    expect(zero.info.passes.map((p) => p.name)).toEqual([
      'light-shaft-occlusion-downsample',
      'light-shaft-occlusion-finish',
    ]);

    // Fixed-12 vs dynamic sample count updates Bloom cache key as well
    b.setParams({ ...bloom, numSamples: 12 });
    const key12 = b.prepareView(camera, false);
    expect(compile(b.feature).draws()[1]?.shader?.label).toContain('blur-12');
    b.setParams({ ...bloom, numSamples: 8 });
    const key8 = b.prepareView(camera, false);
    expect(key8).not.toBe(key12);
    expect(compile(b.feature).draws()[1]?.shader?.label).toContain('.blur.');

    // Verify all 3 scattering consumers (atmosphere-opaque-composition, analytic-fog, volume-composite)
    // directly read ls-occ-final strictly before main TAA/TemporalUpscaler, with no ls-bloom-composite when Bloom is off.
    const sky = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    const volFog = createFroxelVolumetricFogFeature(assets, {
      supportsCompute: true,
      enabled: true,
    }).unwrap();
    const taa = createTaaKernelFeature(assets, { hdrFormat: 'rgba16float' }).unwrap();
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);

    a.setParams({
      ...occ,
      blurPasses: 3,
      consumers: { atmosphere: true, analyticFog: true, volumetricFog: true },
    });

    const baseTopo: KernelStandardGraphTopology = {
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: true,
      supportsScene4Bgl: true,
      supportsCompute: true,
      hasShadowLight: false,
      shadowAtlasDim: 0,
      hasSkybox: false,
      hasOpaqueFog: true,
      hasTransparent: false,
      bloomEnabled: false,
      fxaaEnabled: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      hasReadback: false,
    };

    try {
      const fogAndVolGraph = compileKernelRenderPipeline(
        createKernelStandardPipeline(baseTopo, { opaqueFogShaders }),
        [a.feature, volFog.feature, taa.feature],
        { surfaceSize: { width: 128, height: 128 } },
      ).unwrap();
      const fogInfo = fogAndVolGraph.inspect();
      const fogPasses = fogInfo.passes.map((p) => p.name);
      expect(fogPasses.some((n) => n.endsWith('-taa'))).toBe(false);
      expect(fogPasses.some((n) => n.endsWith('-occlusion-apply'))).toBe(false);
      expect(fogInfo.resources.some((r) => r.name === 'ls-bloom-composite')).toBe(false);

      expect(fogInfo.dependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'RAW',
            resource: 'ls-occ-final',
            fromPass: 'light-shaft-occlusion-blur-2',
            toPass: 'analytic-fog',
          }),
          expect.objectContaining({
            kind: 'RAW',
            resource: 'ls-occ-final',
            fromPass: 'light-shaft-occlusion-blur-2',
            toPass: 'volume-composite',
          }),
        ]),
      );
      expect(fogPasses.indexOf('light-shaft-occlusion-blur-2')).toBeLessThan(
        fogPasses.indexOf('analytic-fog'),
      );
      expect(fogPasses.indexOf('analytic-fog')).toBeLessThan(fogPasses.indexOf('volume-composite'));
      expect(fogPasses.indexOf('volume-composite')).toBeLessThan(
        fogPasses.indexOf('kernel.taa.resolve'),
      );

      const skyFeatures: KernelRenderFeature<Frame>[] = [
        sky.feature,
        a.feature,
        ...(sky.aerialFeature !== undefined ? [sky.aerialFeature] : []),
        volFog.feature,
        taa.feature,
      ];
      const skyGraph = compileKernelRenderPipeline(
        createKernelStandardPipeline({ ...baseTopo, hasOpaqueFog: false }),
        skyFeatures,
        { surfaceSize: { width: 128, height: 128 } },
      ).unwrap();
      const skyInfo = skyGraph.inspect();
      const skyPasses = skyInfo.passes.map((p) => p.name);
      expect(skyInfo.dependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'RAW',
            resource: 'ls-occ-final',
            fromPass: 'light-shaft-occlusion-blur-2',
            toPass: 'atmosphere-opaque-composition',
          }),
        ]),
      );
      expect(skyPasses.indexOf('light-shaft-occlusion-blur-2')).toBeLessThan(
        skyPasses.indexOf('atmosphere-opaque-composition'),
      );
      expect(skyPasses.indexOf('atmosphere-opaque-composition')).toBeLessThan(
        skyPasses.indexOf('kernel.taa.resolve'),
      );
    } finally {
      opaqueFogShaders.dispose();
      taa.dispose();
      volFog.dispose();
      sky.dispose();
      b.dispose();
      a.dispose();
    }
  });

  it('orders Bloom in after-transparent after VolumetricFog and before DoF, TAA/TemporalUpscaler, MotionBlur, and AutoExposure across Forward and Deferred', () => {
    const { a, b, assets } = setup();
    a.setParams(occ);
    b.setParams(bloom);

    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    vel.setActive(true);
    vel.setEmitCoverage(false);
    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const moved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);
    vel.setDraws([
      {
        vertexBuf: 22 as BufferId,
        vertexCount: 6,
        indexBuf: undefined,
        indexCount: 0,
        isUint32: false,
        currModel: moved,
        prevModel: ident,
        writeVelocity: true,
        motionValid: true,
        reactive: 0,
      },
    ]);

    const taa = createTaaKernelFeature(assets, { hdrFormat: 'rgba16float' }).unwrap();
    const temporalUpscaler = createTemporalUpscalerKernelFeature(assets, {
      historyScale: 2,
    }).unwrap();
    const autoExp = createAutoExposureKernelFeature(assets, { supportsCompute: true }).unwrap();
    const camPost = createCameraPostEffectsKernelFeature(assets, {
      hdrFormat: 'rgba16float',
    }).unwrap();
    camPost.setEffects([
      {
        shaderKey: 'test-post',
        code: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } @fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(0.0); }',
        usesDepth: false,
        paramBytes: new Uint8Array(16),
      },
    ]);
    const opaqueFogShaders = createOpaqueFogShaderCache(assets);

    expect(b.feature.name).toBe(LIGHT_SHAFT_BLOOM_FEATURE_NAME);
    expect(b.feature.stage).toBe('after-transparent');

    const marker = (
      name: string,
      stage: KernelRenderFeature<Frame>['stage'],
      after?: readonly string[],
    ): KernelRenderFeature<Frame> => ({
      name,
      stage,
      ...(after === undefined ? {} : { after }),
      install(builder, targets) {
        return builder.addRasterPass(name, {
          colorAttachments: [
            {
              target: targets.currentColor ?? targets.sceneColor,
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
          encode() {},
        });
      },
    });

    try {
      for (const deferredPath of [false, true]) {
        for (const aaKind of ['taa', 'temporal-upscaler'] as const) {
          for (const hasMotionBlur of [false, true]) {
            const aaFeatures =
              aaKind === 'taa'
                ? [taa.feature]
                : [temporalUpscaler.opaqueFeature, temporalUpscaler.feature];
            const aaResolvePass = aaKind === 'taa' ? 'taa-resolve' : 'temporal-upscaler-resolve';
            const features: KernelRenderFeature<Frame>[] = [
              camPost.feature,
              autoExp.feature,
              b.feature,
              ...aaFeatures,
              marker('kernel.depth-of-field', 'after-transparent', ['kernel.volumetric-fog']),
              marker('kernel.volumetric-fog', 'after-transparent'),
              a.feature,
              vel.feature,
            ];
            const topo: KernelStandardGraphTopology = {
              hdrFormat: 'rgba16float',
              outputFormat: 'rgba8unorm',
              headless: true,
              supportsScene4Bgl: true,
              supportsCompute: true,
              deferredPath,
              compactGbuffer: deferredPath,
              hasMotionBlur,
              hasOpaqueFog: true,
              hasShadowLight: false,
              shadowAtlasDim: 0,
              hasSkybox: false,
              hasTransparent: false,
              bloomEnabled: false,
              fxaaEnabled: false,
              hasDebugLines: false,
              hasUiOverlay: false,
              hasReadback: false,
            };
            const slots = new RenderPluginSlotRegistry();
            mountRenderPluginsSync(slots, [deferredPipelinePlugin, motionBlurPlugin]);
            const compiled = compileKernelRenderPipeline(
              createKernelStandardPipeline(topo, { opaqueFogShaders, slots }),
              features,
              { surfaceSize: { width: 128, height: 128 } },
            ).unwrap();
            const passes = compiled.inspect().passes.map((p) => p.name);
            const idx = (n: string) => passes.indexOf(n);

            expect(idx('light-shaft-occlusion-downsample')).toBeGreaterThanOrEqual(0);
            expect(idx('light-shaft-occlusion-blur-2')).toBeLessThan(idx('analytic-fog'));
            expect(idx('analytic-fog')).toBeLessThan(idx('kernel.volumetric-fog'));
            expect(idx('kernel.volumetric-fog')).toBeLessThan(idx('light-shaft-bloom-downsample'));
            expect(idx('light-shaft-bloom-downsample')).toBeLessThan(
              idx('light-shaft-bloom-blur-0'),
            );
            expect(idx('light-shaft-bloom-blur-2')).toBeLessThan(idx('light-shaft-bloom-apply'));
            expect(idx('light-shaft-bloom-apply')).toBeLessThan(idx('kernel.depth-of-field'));
            expect(idx('kernel.depth-of-field')).toBeLessThan(idx(aaResolvePass));

            const mbIndices = passes
              .map((n, i) => (n.includes('motion-blur') ? i : -1))
              .filter((i) => i >= 0);
            if (hasMotionBlur) {
              expect(mbIndices.length).toBeGreaterThan(0);
              expect(idx(aaResolvePass)).toBeLessThan(Math.min(...mbIndices));
            } else {
              expect(mbIndices).toHaveLength(0);
            }
            expect(idx(aaResolvePass)).toBeLessThan(idx('kernel.camera-post-effects.pass-0'));
            expect(idx(aaResolvePass)).toBeLessThan(idx('auto-exposure-meter'));
            expect(idx(aaResolvePass)).toBeLessThan(idx('standard-grade'));
          }
        }
      }

      // Verify buildStandardTopologyKey delegates opaque fog when occlusion is visible and updates key when hidden.
      const base = {
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: true,
        supportsScene4Bgl: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        shadowAtlasHeight: 0,
        primaryShadowTileDim: 0,
        hasTransparent: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        directTargetOutput: false,
        outputColorFormats: ['rgba8unorm'],
        hasExternalOutputTarget: false,
        hasExternalDepthTarget: false,
        hasBackgroundTexture: false,
        hasStencil: false,
        supportsDepth32FloatStencil8: true,
        hasTransmission: false,
        hasContactShadow: false,
        hasOpaqueDepthSnapshot: false,
        hasOpaqueColorSnapshot: false,
      } as const;
      const input = {
        ...size,
        camera,
        lights: [],
        fog: { mode: 'exp' as const, color: [1, 1, 1] as const },
      };
      const visibleTopo = buildStandardTopologyKey(input, base, [a.feature, b.feature]);
      expect(visibleTopo.topology.hasOpaqueFog).toBe(true);
      a.setParams({ ...occ, direction: [0, 0, -1] });
      const hiddenTopo = buildStandardTopologyKey(input, base, [a.feature, b.feature]);
      expect(hiddenTopo.topology.hasOpaqueFog).not.toBe(true);
      expect(hiddenTopo.topoKey).not.toBe(visibleTopo.topoKey);
    } finally {
      opaqueFogShaders.dispose();
      camPost.dispose();
      autoExp.dispose();
      temporalUpscaler.dispose();
      taa.dispose();
      vel.dispose();
      b.dispose();
      a.dispose();
    }
  });

  it.each([
    0, 1, 2, 3, 6,
  ])('additively applies Bloom onto sceneColor and reuses ls-bloom-a/b across 4 lights (%i blurs)', (blurPasses) => {
    const { b, compile, shaders } = setup();
    b.setParams({
      ...bloom,
      blurPasses,
      lights: [
        { ...light, bloomScale: 0 },
        ...Array.from({ length: 5 }, (_, i) => ({ ...light, lightEntityId: i + 1 })),
      ],
    });
    const { targets, info, record, draws } = compile(b.feature, size, {
      hdrFormat: 'rgba16float',
    });

    expect(MAX_LIGHT_SHAFT_BLOOM_LIGHTS).toBe(4);
    expect(targets.currentColor).toBe(targets.sceneColor);

    const transients = info.resources.filter((r) => r.origin === 'transient').map((r) => r.name);
    expect(transients).toEqual(['ls-bloom-a', 'ls-bloom-b']);
    expect(transients.some((n) => n.startsWith('ls-bloom-result-'))).toBe(false);

    const bloomPasses = info.passes;
    expect(bloomPasses.map((p) => p.name)).toEqual(b.inspect().passNames);
    expect(bloomPasses).toHaveLength(4 * (2 + blurPasses));
    expect(bloomPasses.some((p) => p.name.endsWith('-taa'))).toBe(false);

    const applyPasses = bloomPasses.filter((p) => p.name.endsWith('-apply'));
    expect(applyPasses.map((p) => p.name)).toEqual([
      'light-shaft-bloom-apply',
      'light-shaft-bloom-1-apply',
      'light-shaft-bloom-2-apply',
      'light-shaft-bloom-3-apply',
    ]);
    for (const additivePass of applyPasses) {
      expect(additivePass.colorAttachments?.[0]).toMatchObject({
        target: targets.sceneColor.name,
        loadOp: 'load',
        storeOp: 'store',
      });
    }

    expect(shaders.find((s) => s.label?.includes('.apply'))?.colorTargets?.[0]).toMatchObject({
      format: 'rgba16float',
      writeMask: 7,
      blendState: {
        color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
        alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
      },
    });

    const allDraws = draws();
    const lightStride = 2 + blurPasses;
    for (let i = 1; i <= 4; i++) {
      expect(allDraws[i * lightStride - 1]?.slots).toEqual([0, 1, 2, 3]);
    }

    const data = record();
    if (blurPasses >= 3) {
      expect(data[64 + 20]).toBeCloseTo(0.1);
      expect(data[128 + 20]).toBeCloseTo(0.48);
      expect(data[192 + 20]).toBe(1);
    }
    expect(b.inspect()).toMatchObject({
      status: 'active',
      activeLightCount: 4,
      format: 'rg11b10ufloat',
      estimatedTransientBytes: 2 * 321 * 181 * 4,
    });
    b.dispose();
  });

  it('sizes ls-bloom-a/b from internal sceneExtent under renderScale < 1 and from surfaceExtent ceil on native odd extents', () => {
    const { assets, b, compile } = setup();
    const taa = createTaaKernelFeature(assets, { hdrFormat: 'rgba16float' }).unwrap();

    try {
      // 1. renderScale = 0.75 (pre-temporal internal extent 960x536 -> 480x268):
      b.setParams({ ...bloom, downSampleFactor: 2 });
      const scaledStandard = compileKernelRenderPipeline(
        createKernelStandardPipeline({
          hdrFormat: 'rgba16float',
          outputFormat: 'rgba8unorm',
          headless: true,
          supportsScene4Bgl: true,
          surfaceWidth: 1280,
          surfaceHeight: 720,
          renderScale: 0.75,
          hasShadowLight: false,
          shadowAtlasDim: 0,
          hasSkybox: false,
          hasTransparent: false,
          bloomEnabled: false,
          fxaaEnabled: false,
          hasDebugLines: false,
          hasUiOverlay: false,
          hasReadback: false,
        }),
        [taa.feature, b.feature],
        { surfaceSize: { width: 1280, height: 720 } },
      ).unwrap();
      const scaledInfo = scaledStandard.inspect();
      expect(scaledInfo.resources.find((r) => r.name === 'standard-hdr-color')).toMatchObject({
        width: 960,
        height: 536,
      });
      expect(scaledInfo.resources.some((r) => r.name === 'ls-bloom-composite')).toBe(false);
      expect(scaledInfo.resources.find((r) => r.name === 'ls-bloom-a')).toMatchObject({
        width: 480,
        height: 268,
      });
      expect(scaledInfo.resources.find((r) => r.name === 'ls-bloom-b')).toMatchObject({
        width: 480,
        height: 268,
      });
      const intUbo = compile(b.feature, size, {
        surfaceSize: { width: 1280, height: 720 },
        sceneExtent: { width: 960, height: 536 },
        sceneScale: 0.75,
      }).record();
      expect(intUbo[6]).toBeCloseTo(0.5 / 480, 7);
      expect(intUbo[7]).toBeCloseTo(0.5 / 268, 7);

      // 2. renderScale = 1.0 with odd native extent 641x361 and divisor = 3:
      //    preserves lightShaftScaledExtent ceil semantics (ceil(641/3) = 214, ceil(361/3) = 121).
      b.setParams({ ...bloom, downSampleFactor: 3 });
      const nativeOdd = compile(b.feature, { width: 641, height: 361 });
      expect(nativeOdd.info.resources.find((r) => r.name === 'ls-bloom-a')).toMatchObject({
        width: 214,
        height: 121,
      });
      const nativeOddData = nativeOdd.record();
      expect(nativeOddData[6]).toBeCloseTo(0.5 / 214, 7);
      expect(nativeOddData[7]).toBeCloseTo(0.5 / 121, 7);
    } finally {
      taa.dispose();
      b.dispose();
    }
  });

  it('packs 96-byte LightShaftParams with 11th parameter oneOverPreExposure for Bloom while preserving occlusionMaskDarkness for Occlusion', () => {
    expect(LIGHT_SHAFT_PARAMS_BYTES).toBe(96);
    const origin = [0.5, 0.25, 1, 2, 1, 0.5] as const;
    const ext = { width: 320, height: 180 };
    const out = new Float32Array(24);

    // Occlusion always writes occlusionMaskDarkness to out[15].
    packLightShaftParams(occ, origin, ext, 0.1, 1000, 0.1, 12, 1, false, out);
    expect(out.byteLength).toBe(96);
    expect(out[15]).toBeCloseTo(0.05, 7);
    packLightShaftParams(occ, origin, ext, 0.1, 1000, 0.1, 12, 1, false, out, 0.25);
    expect(out[15]).toBeCloseTo(0.05, 7);

    // Bloom writes oneOverPreExposure to out[15], defaulting to 1 and guarding invalid/non-positive inputs.
    packLightShaftParams(light, origin, ext, 0.1, 1000, 0.1, 12, 1, false, out);
    expect(out[15]).toBe(1);
    packLightShaftParams(light, origin, ext, 0.1, 1000, 0.1, 12, 1, false, out, 0.25);
    expect(out[15]).toBeCloseTo(0.25, 7);
    for (const invalid of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      packLightShaftParams(light, origin, ext, 0.1, 1000, 0.1, 12, 1, false, out, invalid);
      expect(out[15]).toBe(1);
    }

    // End-to-end graph prepare() reads frame.oneOverPreExposure (or 1 / frame.preExposure) into Bloom uniforms.
    const { a, b, compile } = setup();
    b.setEyeAdaptationSource(() => 45 as BufferId);
    b.setParams({ ...bloom, autoExposureActive: true });
    const compiledBloom = compile(b.feature);
    expect(compiledBloom.record()[15]).toBe(1);
    expect(b.inspect().exposureSource).toBe('auto');
    expect(compiledBloom.record(camera, { oneOverPreExposure: 0.25 })[15]).toBeCloseTo(0.25, 7);
    expect(compiledBloom.record(camera, { preExposure: 4 })[15]).toBeCloseTo(0.25, 7);
    expect(compiledBloom.record(camera, { oneOverPreExposure: 0 })[15]).toBe(1);
    expect(compiledBloom.record(camera, { oneOverPreExposure: Number.NaN })[15]).toBe(1);

    a.setParams({ ...occ, occlusionMaskDarkness: 0.2 });
    const compiledOcc = compile(a.feature);
    expect(compiledOcc.record(camera, { oneOverPreExposure: 0.25 })[15]).toBeCloseTo(0.2, 7);

    b.dispose();
    a.dispose();
  });

  it('omits retired temporal fields from profile/handles/inspect and incurs zero passes or transient bytes on empty frames', () => {
    const { a, b, compile } = setup();

    expect(DEFAULT_LIGHT_SHAFTS_PROFILE).not.toHaveProperty('allowTaa');
    expect(a).not.toHaveProperty('resetHistory');
    expect(b).not.toHaveProperty('resetHistory');

    a.setParams(occ);
    b.setParams(bloom);
    compile(a.feature).record();
    compile(b.feature).record();
    expect(a.inspect()).not.toHaveProperty('taaActive');
    expect(a.inspect()).not.toHaveProperty('historyPoolSlots');
    expect(b.inspect()).not.toHaveProperty('taaActive');
    expect(b.inspect()).not.toHaveProperty('historyPoolSlots');

    // Occlusion elision cases: 0 passes, 0 transient bytes, no occlusion extra published.
    for (const [overrides, reason] of [
      [{ consumers: { ...occ.consumers, analyticFog: false } }, 'no-scattering-consumer'],
      [{ active: false }, 'disabled'],
      [{ occlusionMaskDarkness: 1 }, 'disabled'],
      [{ enabled: false }, 'profile-disabled'],
      [{ direction: [0, 0, -1] }, 'behind-camera'],
      [{ captureView: true }, 'unsupported-view'],
      [{ isOrtho: true }, 'unsupported-view'],
      [{ postProcessing: false }, 'unsupported-view'],
      [{ camera: { ...camera, postProcessing: false, skipTemporal: true } }, 'unsupported-view'],
      [{ directOutput: true }, 'unsupported-view'],
    ] as const) {
      a.setParams({ ...occ, ...overrides });
      const { targets, info } = compile(a.feature);
      expect(info.passes).toHaveLength(0);
      expect(info.resources.filter((r) => r.origin === 'transient')).toHaveLength(0);
      expect(targets.extras[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY]).toBeUndefined();
      expect(a.inspect()).toMatchObject({
        status: 'skipped',
        skipReason: reason,
        passNames: [],
        estimatedTransientBytes: 0,
      });
    }

    // Bloom elision cases: 0 passes, 0 transient bytes, no ls-bloom-composite allocated.
    for (const [overrides, reason] of [
      [{ lights: [] }, 'disabled'],
      [{ lights: [{ ...light, bloomScale: 0 }] }, 'disabled'],
      [{ enabled: false }, 'profile-disabled'],
      [{ lights: [{ ...light, direction: [0, 0, -1] }] }, 'behind-camera'],
      [{ captureView: true }, 'unsupported-view'],
      [{ isOrtho: true }, 'unsupported-view'],
      [{ postProcessing: false }, 'unsupported-view'],
      [{ directOutput: true }, 'unsupported-view'],
    ] as const) {
      b.setParams({ ...bloom, ...overrides });
      const { info } = compile(b.feature, size, { withUpstreamResolve: true });
      const bloomPasses = info.passes.filter((p) => p.name !== 'taa-resolve');
      expect(bloomPasses).toHaveLength(0);
      expect(info.resources.filter((r) => r.origin === 'transient')).toHaveLength(0);
      expect(info.resources.some((r) => r.name === 'ls-bloom-composite')).toBe(false);
      expect(b.inspect()).toMatchObject({
        status: 'skipped',
        skipReason: reason,
        activeLightCount: 0,
        passNames: [],
        estimatedTransientBytes: 0,
      });
    }

    b.dispose();
    a.dispose();
  });

  it('aligns atmosphere-background and atmosphere-opaque-composition with jittered viewProj while keeping LUTs unjittered', () => {
    const { targets, graph, info } = atmosphereGraph('sky', true).rebuild(false, 'rgb');
    const bundle = readGraphAtmosphereBundle(targets);
    if (!bundle) throw new Error('missing atmosphere');
    const unjittered = new Float32Array(camera.viewProj);
    const jittered = new Float32Array(camera.viewProj);
    jittered[8] = 0.125;
    const jitterCam = {
      ...camera,
      viewProj: jittered,
      unjitteredViewProj: unjittered,
      jitterNdc: [0.125, 0] as const,
    };
    const out = new Float32Array(atmosphereFrameFloats);
    const frame = {
      ...size,
      camera: jitterCam,
      postSampler: 5,
      sampleCount: 1,
      lights: [],
      objects: [],
      fog: { mode: 'exp', color: [0, 0, 0] },
    } as unknown as Frame;
    bundle.packViewUniform(out, frame);
    expect(out[8]).toBeCloseTo(0.125);
    const fogOut = new Float32Array(352);
    packAnalyticFogViewUniform(fogOut, frame, new Float32Array(16));
    expect(fogOut[8]).toBeCloseTo(0.125);

    const recorder = new FrameRecorder();
    graph.record(recorder, frame);
    const passNames = info.passes.map((p) => p.name);
    expect(passNames).toContain('atmosphere-background');
    expect(passNames.at(-1)).toBe('atmosphere-opaque-composition');
    const bytes = recorder.uniformDataSlice;
    // First uniform slice belongs to LUT pass (unjittered, [8] === 0); last belongs to composition (jittered, [8] === 0.125)
    const firstUbo = new Float32Array(bytes.buffer, bytes.byteOffset, 16);
    const lastUbo = new Float32Array(
      bytes.buffer,
      bytes.byteOffset + bytes.length - out.byteLength,
      16,
    );
    expect(firstUbo[8]).toBeCloseTo(0);
    expect(lastUbo[8]).toBeCloseTo(0.125);
  });

  it('declares ls-bloom-eye bufferReads and keeps slice 0 blurAndExposure clean for pre-temporal bloom', () => {
    const { b, compile } = setup();
    b.setEyeAdaptationSource(() => 77 as BufferId);
    b.setParams({ ...bloom, autoExposureActive: true, numSamples: 14 });
    // Spy on KernelRenderGraphBuilder to verify ls-bloom-eye importBuffer and bufferReads on both passes.
    const spyBuilder = new KernelRenderGraphBuilder<Frame>();
    const importedBuffers: string[] = [];
    const origImportBuffer = spyBuilder.importBuffer.bind(spyBuilder);
    spyBuilder.importBuffer = ((name: string, resolveFn: (f: Frame) => BufferId) => {
      importedBuffers.push(name);
      return origImportBuffer(name, resolveFn);
    }) as typeof spyBuilder.importBuffer;
    const passBufferReads = new Map<string, number>();
    const origAddRasterPass = spyBuilder.addRasterPass.bind(spyBuilder);
    spyBuilder.addRasterPass = ((name: string, desc: Parameters<typeof origAddRasterPass>[1]) => {
      passBufferReads.set(name, desc.bufferReads?.length ?? 0);
      return origAddRasterPass(name, desc);
    }) as typeof spyBuilder.addRasterPass;
    const spyColor = spyBuilder
      .importTexture('c', { format: 'rgba16float' }, () => 1 as TextureId)
      .unwrap();
    const spyDepth = spyBuilder
      .importTexture('d', { format: 'depth32float' }, () => 2 as TextureId)
      .unwrap();
    const spyTargets = createPipelineTargets({
      sceneColor: spyColor,
      sceneDepth: spyDepth,
      hdrFormat: 'rgba16float',
      outputTarget: spyColor,
    });
    b.feature.install(spyBuilder, spyTargets).unwrap();
    expect(importedBuffers).toContain('ls-bloom-eye');
    expect(passBufferReads.get('light-shaft-bloom-downsample')).toBe(1);
    expect(passBufferReads.get('light-shaft-bloom-apply')).toBe(1);

    const compiledBloom = compile(b.feature, size);
    const jitterCam = { ...camera, jitterNdc: [0.25, -0.5] as const };
    const uboF32 = compiledBloom.record(jitterCam);
    expect(uboF32[20]).toBe(0);
    expect(uboF32[21]).toBe(14);
    expect(uboF32[64 + 20]).toBeCloseTo(resolveLightShaftBlurFraction(0.1, 14, 0), 6);
    expect(uboF32[64 + 21]).toBe(14);

    b.dispose();
  });
});

import {
  addKernelDepthPyramidPasses,
  buildKernelDepthPyramidPlan,
  createKernelDepthPyramidShaders,
  createKernelViewHzb,
  createKernelViewHzbRegistry,
  DEPTH_PYRAMID_EMPTY_DEPTH,
  DEPTH_PYRAMID_SEED_MSAA_BINDING,
  extractProjectionNearFar,
  FORWARD_AO_ONLY_HZB_MIPS,
  KERNEL_INFINITE_REVERSE_Z_FAR,
  linearizeReverseZDepth,
  projectReverseZViewDepth,
  readKernelDepthPyramidPlan,
  resolveKernelViewHzbMipLimit,
  SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY,
  SHARED_VIEW_HZB_PLAN_EXTRA_KEY,
  standardAoHzbLevels,
} from '@forgeax/engine-shader/feature-hzb';
import {
  addKernelDeferredSsrPasses,
  addKernelSsrSceneColorHistoryCapturePass,
  createKernelDeferredSsrShaders,
  createSsrKernelFeature,
  importKernelForwardInlineSsrHistory,
  packSsrViewUbo,
  SSR_COMPACT_COMPOSE_MATERIAL_BINDING,
  SSR_COMPACT_TRACE_MATERIAL_BINDING,
  SSR_COMPOSE_COMPACT_WGSL,
  SSR_COMPOSE_FRAGMENT_COMPACT_WGSL,
  SSR_COMPOSE_FRAGMENT_WGSL,
  SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING,
  SSR_REFLECTION_MIP_FRAGMENT_WGSL,
  SSR_SECONDARY_REACTIVITY_ALIAS_KEY,
  SSR_SECONDARY_REACTIVITY_EXTRA_KEY,
  SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL,
  SSR_TEMPORAL_FRAGMENT_WGSL,
  SSR_TRACE_COMPACT_COMPUTE_WGSL,
  SSR_TRACE_FRAGMENT_COMPACT_WGSL,
  SSR_TRACE_FRAGMENT_WGSL,
  STANDARD_GBUFFER_COMPACT_PIPELINE_CONSTANTS,
} from '@forgeax/engine-shader/feature-ssr';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import {
  FORWARD_INLINE_SSR_HZB_MIPS,
  invertKernelProjectionMat4,
  type KernelDeferredSsrGraphOutput,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  SHARED_VIEW_HZB_EXTRA_KEY,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import type {
  KernelAssetApi,
  KernelOwnedAssetApi,
  KernelShaderProgramDesc,
  KernelTextureDesc,
} from '../contract.js';
import { TEXTURE_FORMAT_RG11B10_UFLOAT } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelGraphTextureHandle, MutableKernelPipelineTargets } from '../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../handles.js';
import {
  createDepthPyramidKernelFeature,
  createSharedHzbKernelFeature,
} from '../pipeline/features/depth-pyramid-feature.js';
import {
  addKernelDeferredGtaoPasses,
  addKernelDeferredSsaoPasses,
  addKernelForwardSsaoPasses,
  addKernelPreOpaqueScreenSsaoPass,
  createGtaoKernelFeature,
  createKernelScreenAoShaders,
  FORWARD_SCREEN_AO_EXTRA_KEY,
  invertProjectionMat4,
  SCREEN_SSAO_FULL_DEPTH_WGSL,
  writeScreenAoCameraMatrices,
} from '../pipeline/features/gtao-feature.js';

interface RecordedShader {
  readonly id: ShaderProgramId;
  readonly desc: KernelShaderProgramDesc;
}

interface RecordedTexture {
  readonly id: TextureId;
  readonly desc: KernelTextureDesc;
}

function createRecordingAssets() {
  let nextId = 1;
  const shaders: RecordedShader[] = [];
  const textures: RecordedTexture[] = [];
  const destroyedShaders: ShaderProgramId[] = [];
  const destroyedSamplers: SamplerId[] = [];
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: (desc) => {
      const id = nextId++ as TextureId;
      textures.push({ id, desc });
      return ok(id);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(undefined),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: (id) => {
      destroyedSamplers.push(id);
      return ok(undefined);
    },
    registerShaderProgram: (desc) => {
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, desc });
      return ok(id);
    },
    destroyShaderProgram: (id) => {
      destroyedShaders.push(id);
      return ok(undefined);
    },
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, shaders, textures, destroyedShaders, destroyedSamplers };
}

function createMutableTargets(
  sceneColor: KernelGraphTextureHandle,
  sceneDepth: KernelGraphTextureHandle,
  width = 64,
  height = 64,
): MutableKernelPipelineTargets {
  const extras: Record<string, KernelGraphTextureHandle> = {};
  const extraBuffers: Record<string, never> = {};
  const extraBufferResolvers: Record<string, () => BufferId> = {};
  const targets: MutableKernelPipelineTargets = {
    sceneColor,
    sceneDepth,
    currentColor: sceneColor,
    outputTarget: sceneColor,
    sceneExtent: { width, height },
    extras,
    extraBuffers,
    extraBufferResolvers,
    setCurrentColor(next) {
      targets.currentColor = next;
    },
    setExtra(name, handle) {
      extras[name] = handle;
    },
    setExtraBuffer(name, handle, resolveId) {
      extraBuffers[name] = handle as never;
      if (resolveId !== undefined) extraBufferResolvers[name] = resolveId;
    },
  };
  return targets;
}

function seedTestTargets(
  builder: KernelRenderGraphBuilder<KernelStandardPipelineFrame>,
  colors: readonly KernelGraphTextureHandle[],
  depth?: KernelGraphTextureHandle,
  passName = 'seed-inputs',
): void {
  builder
    .addRasterPass(passName, {
      colorAttachments: colors.map((target) => ({
        target,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor: [0, 0, 0, 1] as const,
      })),
      ...(depth === undefined
        ? {}
        : {
            depthAttachment: {
              target: depth,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearDepth: 0,
            },
          }),
      encode: () => undefined,
    })
    .unwrap();
}

function makeInfiniteReverseZProj(fovYRad: number, aspect: number, near: number): Float32Array {
  const f = 1 / Math.tan(fovYRad * 0.5);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = 0; // infinite far plane
  out[11] = -1;
  out[14] = near;
  out[15] = 0;
  return out;
}

function makeFrame(
  width: number,
  height: number,
  overrides: {
    readonly sampleCount?: 1 | 4;
    readonly supportsScene4Bgl?: boolean;
    readonly proj?: Float32Array;
    readonly far?: number;
  } = {},
): KernelStandardPipelineFrame {
  const view = new Float32Array(16);
  const proj = overrides.proj ?? new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([0, 2, 5], [0, 0, 0], [0, 1, 0], view);
  if (overrides.proj === undefined) {
    kernelMat4Perspective((50 * Math.PI) / 180, width / height, 0.1, 100, proj);
  }
  kernelMat4Multiply(proj, view, viewProj);
  return {
    width,
    height,
    sampleCount: overrides.sampleCount ?? 1,
    supportsScene4Bgl: overrides.supportsScene4Bgl ?? true,
    compositeOnly: false,
    postSampler: 1 as SamplerId,
    defaultWhiteTexture: 1 as TextureId,
    camera: {
      view,
      proj,
      viewProj,
      near: 0.1,
      far: overrides.far ?? 100,
      position: [0, 2, 5],
      jitterNdc: [0.002, -0.003],
    },
  } as unknown as KernelStandardPipelineFrame;
}

function createFakeExecutionEnv() {
  const boundTextureSlots: {
    readonly pass: string;
    readonly slot: number;
    readonly refName: string;
  }[] = [];
  const boundUniformSlots: {
    readonly pass: string;
    readonly slot: number;
    readonly bytes: Uint8Array;
  }[] = [];
  const dispatchedShaders: { readonly pass: string; readonly shader: ShaderProgramId }[] = [];
  const drawnShaders: { readonly pass: string; readonly shader: ShaderProgramId }[] = [];
  let activePass = '';
  let nextBg = 1;
  const uniformPayloads: Uint8Array[] = [];

  const resources = {
    texture: () => 1 as TextureOrTempId,
    buffer: () => 1 as BufferId,
    writeUniform(data: ArrayBufferView) {
      const copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      const idx = uniformPayloads.push(copy) - 1;
      return { offset: idx, length: copy.byteLength };
    },
    beginBindingSet() {
      const bg = nextBg++ as BindingSetId;
      return {
        bindUniformSlice(slot: number, offset: number, _length: number) {
          boundUniformSlots.push({
            pass: activePass,
            slot,
            bytes: uniformPayloads[offset] as Uint8Array,
          });
        },
        bindSampler() {},
        bindTexture() {},
        finish: () => bg,
      };
    },
    bindTexture(
      _b: unknown,
      slot: number,
      ref: { readonly name?: string; readonly texture?: { readonly name: string } },
    ) {
      const refName = ref.name ?? ref.texture?.name ?? 'unknown';
      boundTextureSlots.push({ pass: activePass, slot, refName });
    },
  };

  const computePass = {
    dispatch(shader: ShaderProgramId) {
      dispatchedShaders.push({ pass: activePass, shader });
    },
  };
  const rasterPass = {
    drawFullscreen(shader: ShaderProgramId) {
      drawnShaders.push({ pass: activePass, shader });
    },
    setShaderPipeline(shader: ShaderProgramId) {
      drawnShaders.push({ pass: activePass, shader });
    },
    setBindGroup() {},
    draw() {},
    setViewport() {},
    setScissor() {},
  };

  return {
    setActivePass: (name: string) => {
      activePass = name;
    },
    resources,
    computePass,
    rasterPass,
    boundTextureSlots,
    boundUniformSlots,
    dispatchedShaders,
    drawnShaders,
  };
}

describe('Stream B2 — Shared Per-View HZB (`depth-pyramid.ts` & `depth-pyramid-feature.ts`)', () => {
  it('computes padded power-of-2 HZB extents and exact mipLevelLimit budgets', () => {
    // Padded pow2: mip0 = nextPow2(ceil(W / 2)) x nextPow2(ceil(H / 2))
    const p1080 = buildKernelDepthPyramidPlan(1920, 1080, { paddedView: true });
    expect(p1080.extent).toEqual({ width: 1024, height: 1024 });
    expect(p1080.mipLevelCount).toBe(11);

    const pOdd = buildKernelDepthPyramidPlan(90, 54, { paddedView: true });
    expect(pOdd.extent).toEqual({ width: 64, height: 32 });
    expect(pOdd.levels.map((l) => [l.width, l.height])).toEqual([
      [64, 32],
      [32, 16],
      [16, 8],
      [8, 4],
      [4, 2],
      [2, 1],
      [1, 1],
    ]);

    const pLimited = buildKernelDepthPyramidPlan(1920, 1080, {
      paddedView: true,
      mipLevelLimit: FORWARD_INLINE_SSR_HZB_MIPS,
    });
    expect(pLimited.mipLevelCount).toBe(6);

    // Explicit mipLevelLimit budgets matching `standard-view-hzb.ts`
    expect(resolveKernelViewHzbMipLimit({ renderPath: 'forward', ambientOcclusion: true })).toBe(
      FORWARD_AO_ONLY_HZB_MIPS,
    );
    expect(resolveKernelViewHzbMipLimit({ renderPath: 'forward', inlineSsr: true })).toBe(
      FORWARD_INLINE_SSR_HZB_MIPS,
    );
    expect(
      resolveKernelViewHzbMipLimit({
        renderPath: 'forward',
        ambientOcclusion: true,
        inlineSsr: true,
      }),
    ).toBe(FORWARD_INLINE_SSR_HZB_MIPS);
    expect(
      standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao', aoQualityPermutation: 0 }),
    ).toBe(5);
    expect(
      standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao', aoQualityPermutation: 1 }),
    ).toBe(4);
    expect(
      standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao', aoQualityPermutation: 3 }),
    ).toBe(3);
    expect(
      resolveKernelViewHzbMipLimit({
        renderPath: 'deferred',
        ambientOcclusion: true,
        aoMethod: 'gtao',
        aoQualityPermutation: 1,
      }),
    ).toBe(4);
    expect(
      resolveKernelViewHzbMipLimit({ renderPath: 'deferred', deferredSsr: true }),
    ).toBeUndefined();
    expect(
      resolveKernelViewHzbMipLimit({ renderPath: 'deferred', occlusionCulling: true }),
    ).toBeUndefined();
  });

  it('memoizes ONE per-view furthest HZB per depth version and only builds hzb-closest on demand', () => {
    const { assets } = createRecordingAssets();
    const shaders = createKernelDepthPyramidShaders(assets, true).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 24 })
      .unwrap();
    const color = builder
      .createTexture('scene-color', { format: 'rgba16float', width: 32, height: 24 })
      .unwrap();
    const targets = createMutableTargets(color, depth, 32, 24);
    builder
      .addRasterPass('prepass', {
        colorAttachments: [],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode: () => undefined,
      })
      .unwrap();

    const registry = createKernelViewHzbRegistry(builder, {
      width: 32,
      height: 24,
      paddedView: true,
      supportsCompute: true,
      shaders,
      targets,
    });
    // Lazy: nothing built yet!
    expect(registry.has(depth, 'furthest')).toBe(false);
    expect(registry.has(depth, 'closest')).toBe(false);

    const first = registry.furthest(depth).unwrap();
    const second = registry.furthest(depth).unwrap();
    expect(second).toBe(first);
    expect(targets.extras[SHARED_VIEW_HZB_EXTRA_KEY]).toBe(first.texture);
    expect(targets.extras[SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY]).toBeUndefined();

    // Direct `createKernelViewHzb` memoizes identically
    const lazySingle = createKernelViewHzb(builder, {
      label: 'hzb-alt',
      depth,
      width: 32,
      height: 24,
      mipLevelLimit: 1,
      supportsCompute: true,
      shaders,
    });
    const alt1 = lazySingle().unwrap();
    const alt2 = lazySingle().unwrap();
    expect(alt1).toBe(alt2);
    expect(alt1.plan.mipLevelCount).toBe(1);

    // Closest built only when requested
    const closest = registry.closest(depth).unwrap();
    expect(targets.extras[SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY]).toBe(closest.texture);

    const compiled = builder.compile({ surfaceSize: { width: 32, height: 24 } }).unwrap();
    const passNames = compiled.inspect().passes.map((p) => p.name);
    expect(passNames.filter((n) => n === 'hzb-seed')).toHaveLength(1);
    expect(passNames.filter((n) => n === 'hzb-closest-seed')).toHaveLength(1);
  });

  it('uses direct MSAA compute seed at @binding(3) when depth.sampleCount > 1 && compute+storage', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const hzbShaders = createKernelDepthPyramidShaders(assets, true, true).unwrap();
    const msaaResolve = registered.find((s) => s.id === hzbShaders.seedFurthestMsaaCompute);
    const msaaAll = registered.find((s) => s.id === hzbShaders.seedFurthestMsaaAllSamplesCompute);

    expect(msaaResolve?.desc.computeEntryPoint).toBe('depth_pyramid_seed_furthest_resolve_msaa');
    expect(msaaResolve?.desc.code).toContain(
      `@group(0) @binding(${DEPTH_PYRAMID_SEED_MSAA_BINDING}) var sourceDepthMultisampled : texture_depth_multisampled_2d;`,
    );
    expect(msaaAll?.desc.computeEntryPoint).toBe('depth_pyramid_seed_furthest_multisampled');
    expect(msaaAll?.desc.code).toContain(
      `@group(0) @binding(${DEPTH_PYRAMID_SEED_MSAA_BINDING}) var sourceDepthMultisampled : texture_depth_multisampled_2d;`,
    );

    // Verify prepare/encode binds MSAA depth to @binding(3) and dispatches the MSAA compute seed
    const env = createFakeExecutionEnv();
    const fakeBuilder = {
      createTexture: (name: string) =>
        ok({ kind: 'graph-texture', id: 10, name, origin: 'transient', format: 'r32float' }),
      view: (texture: KernelGraphTextureHandle, desc: Record<string, unknown>) => ({
        kind: 'graph-texture-view',
        texture,
        baseMipLevel: (desc.baseMipLevel as number | undefined) ?? 0,
        mipLevelCount: desc.mipLevelCount as number | undefined,
        baseArrayLayer: 0,
        aspect: (desc.aspect as 'all' | 'depth-only' | undefined) ?? 'all',
      }),
      addComputePass(
        name: string,
        desc: {
          prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
          encode: (pass: unknown, frame: KernelStandardPipelineFrame, res: unknown) => void;
        },
      ) {
        env.setActivePass(name);
        const frame = makeFrame(32, 32, { sampleCount: 4 });
        desc.prepare?.(frame, env.resources);
        desc.encode(env.computePass, frame, env.resources);
        return ok(undefined);
      },
      addRasterPass: () => ok(undefined),
      addCopyTexturePass: () => ok(undefined),
    } as unknown as KernelRenderGraphBuilder<KernelStandardPipelineFrame>;

    const depthHandle: KernelGraphTextureHandle = {
      kind: 'graph-texture',
      id: 1,
      name: 'scene-depth-msaa',
      origin: 'transient',
      format: 'depth32float',
    };
    const out = addKernelDepthPyramidPasses(fakeBuilder, {
      depth: depthHandle,
      depthSampleCount: 4,
      multisampled: 'nearest',
      width: 32,
      height: 32,
      mipLevelLimit: 1,
      supportsCompute: true,
      supportsStorageTexture: true,
      shaders: hzbShaders,
    }).unwrap();

    expect(out.execution).toBe('compute');
    expect(env.boundTextureSlots).toContainEqual({
      pass: 'hzb-seed',
      slot: DEPTH_PYRAMID_SEED_MSAA_BINDING,
      refName: 'scene-depth-msaa',
    });
    expect(env.dispatchedShaders).toContainEqual({
      pass: 'hzb-seed',
      shader: hzbShaders.seedFurthestMsaaCompute,
    });
  });

  it('CAP-P0-9: WebGL2 / non-compute HZB fragment fallback alternates odd-mip scratch+copy with zero same-texture feedback', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const hzbShaders = createKernelDepthPyramidShaders(assets, false, false).unwrap();

    // Zero compute or MSAA depth shaders compiled on WebGL2!
    expect(hzbShaders.seedFurthestCompute).toBe(0);
    expect(hzbShaders.seedFurthestMsaaCompute).toBe(0);
    expect(registered.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
    expect(registered.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
      false,
    );

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    builder
      .addRasterPass('prepass', {
        colorAttachments: [],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode: () => undefined,
      })
      .unwrap();

    // Record reads & color targets of every raster pass to prove zero same-texture mip feedback
    const rasterIO: {
      readonly name: string;
      readonly reads: string[];
      readonly targets: string[];
    }[] = [];
    const origAddRaster = builder.addRasterPass.bind(builder);
    builder.addRasterPass = ((name, desc) => {
      const refName = (r: { kind: string; name?: string; texture?: { name: string } }) =>
        r.kind === 'graph-texture-view' ? (r.texture?.name ?? '') : (r.name ?? '');
      rasterIO.push({
        name,
        reads: (desc.reads ?? []).map((r) => refName(r as never)),
        targets: desc.colorAttachments.map((a) => refName(a.target as never)),
      });
      return origAddRaster(name, desc);
    }) as typeof builder.addRasterPass;

    const hzb = addKernelDepthPyramidPasses(builder, {
      depth,
      width: 32,
      height: 32,
      paddedView: true,
      supportsCompute: false,
      supportsStorageTexture: false,
      shaders: hzbShaders,
    }).unwrap();

    expect(hzb.execution).toBe('fragment');
    expect(hzb.plan.extent).toEqual({ width: 16, height: 16 });
    expect(hzb.plan.mipLevelCount).toBe(5); // mips 0..4

    const compiled = builder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
    const passNames = compiled.inspect().passes.map((p) => p.name);
    expect(passNames).toEqual([
      'prepass',
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-1-publish',
      'hzb-reduce-2',
      'hzb-reduce-3',
      'hzb-reduce-3-publish',
      'hzb-reduce-4',
    ]);

    // Verify ZERO same-texture read/write feedback loop at every single HZB raster pass!
    for (const io of rasterIO) {
      for (const target of io.targets) {
        expect(io.reads).not.toContain(target);
      }
    }
    // Odd mips target `-scratch`, even mips target `hzb-furthest` reading previous `-scratch`
    expect(rasterIO.find((p) => p.name === 'hzb-reduce-1')?.targets).toEqual([
      'hzb-reduce-1-scratch',
    ]);
    expect(rasterIO.find((p) => p.name === 'hzb-reduce-2')?.reads).toEqual([
      'hzb-reduce-1-scratch',
    ]);
    expect(rasterIO.find((p) => p.name === 'hzb-reduce-2')?.targets).toEqual(['hzb-furthest']);
    expect(rasterIO.find((p) => p.name === 'hzb-reduce-3')?.targets).toEqual([
      'hzb-reduce-3-scratch',
    ]);
    expect(rasterIO.find((p) => p.name === 'hzb-reduce-4')?.reads).toEqual([
      'hzb-reduce-3-scratch',
    ]);
  });

  it('depth-pyramid-feature shared-hzb mode delegates cleanly to depth-pyramid.ts without duplicate pyramids or MSAA shaders on WebGL2', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const shared = createSharedHzbKernelFeature(assets, {
      supportsCompute: false,
      supportsMsaaDepth: false,
      mipLevelLimit: 3,
    }).unwrap();
    const legacyDefault = createDepthPyramidKernelFeature(assets, {
      supportsMsaaDepth: false,
    }).unwrap();

    // Neither feature compiles `texture_depth_multisampled_2d` on WebGL2
    expect(registered.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
      false,
    );

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder
      .createTexture('scene-color', { format: 'rgba16float', width: 64, height: 64 })
      .unwrap();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 64, height: 64 })
      .unwrap();
    seedTestTargets(builder, [color], depth);
    const targets = createMutableTargets(color, depth, 64, 64);

    shared.feature.install(builder, targets).unwrap();
    const hzbTex = targets.extras[SHARED_VIEW_HZB_EXTRA_KEY];
    expect(hzbTex).toBeDefined();
    expect(shared.sharedOutput?.()?.plan.mipLevelCount).toBe(3);

    // Installing a second time reuses `targets.extras.hzb` without duplicating passes!
    shared.feature.install(builder, targets).unwrap();
    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    expect(compiled.inspect().passes.filter((p) => p.name === 'hzb-seed')).toHaveLength(1);

    shared.dispose();
    legacyDefault.dispose();
  });

  it('R1-P1-1 / R1-P1-2: sizes odd-mip scratch explicitly on non-pow2 widths, publishes hzbPlan, decouples 1x compute HZB from supportsMsaaDepth, and destroys owned shaders', () => {
    // 1. Odd non-pow2 width (1366x768, unpadded): mip0 = 683x384, scratch mip1 = 341x192 (NOT round(1366*0.25)=342!)
    const rec = createRecordingAssets();
    const fragShaders = createKernelDepthPyramidShaders(rec.assets, false, false).unwrap();
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder
      .createTexture('scene-color', { format: 'rgba16float', width: 1366, height: 768 })
      .unwrap();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 1366, height: 768 })
      .unwrap();
    seedTestTargets(builder, [color], depth);
    const targets = createMutableTargets(color, depth, 1366, 768);
    const hzb = addKernelDepthPyramidPasses(builder, {
      depth,
      width: 1366,
      height: 768,
      paddedView: false,
      mipLevelLimit: 4,
      supportsCompute: false,
      supportsStorageTexture: false,
      shaders: fragShaders,
      targets,
    }).unwrap();
    expect(readKernelDepthPyramidPlan(targets)).toEqual(hzb.plan);
    expect(targets.extras[SHARED_VIEW_HZB_PLAN_EXTRA_KEY]).toBeDefined();
    const compiled = builder.compile({ surfaceSize: { width: 1366, height: 768 } }).unwrap();
    const res1 = compiled.inspect().resources.find((r) => r.name === 'hzb-reduce-1-scratch');
    const res3 = compiled.inspect().resources.find((r) => r.name === 'hzb-reduce-3-scratch');
    expect(res1).toMatchObject({ width: 341, height: 192 });
    expect(res3).toMatchObject({ width: 85, height: 48 });
    fragShaders.dispose();

    // 2. depth-pyramid-feature decouples 1x compute HZB from supportsMsaaDepth and destroys owned shaders on dispose()
    const compRec = createRecordingAssets();
    const feat = createSharedHzbKernelFeature(compRec.assets, {
      supportsCompute: true,
      supportsMsaaDepth: false,
      mipLevelLimit: 3,
    }).unwrap();
    const cb = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const c2 = cb
      .createTexture('scene-color', { format: 'rgba16float', width: 64, height: 64 })
      .unwrap();
    const d2 = cb
      .createTexture('scene-depth', { format: 'depth32float', width: 64, height: 64 })
      .unwrap();
    seedTestTargets(cb, [c2], d2);
    const t2 = createMutableTargets(c2, d2, 64, 64);
    feat.feature.install(cb, t2).unwrap();
    expect(feat.sharedOutput?.()?.execution).toBe('compute');
    expect(compRec.shaders.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(true);
    expect(compRec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
      false,
    );
    const createdShaderIds = compRec.shaders.map((s) => s.id);
    expect(createdShaderIds.length).toBeGreaterThan(0);
    feat.dispose();
    for (const id of createdShaderIds) {
      expect(compRec.destroyedShaders).toContain(id);
    }
  });
});

describe('Stream B2 — GTAO/SSAO Unification (`gtao-feature.ts`)', () => {
  it('retires post-opaque HDR-multiplying Forward SSAO and exposes pre-opaque single-channel AO', () => {
    const { assets } = createRecordingAssets();
    const hzbShaders = createKernelDepthPyramidShaders(assets, false).unwrap();
    const aoShaders = createKernelScreenAoShaders(assets, 'rgba16float', false).unwrap();

    expect(aoShaders.forwardModulate).toBe(0);
    expect(aoShaders.screenSsaoFullDepth).toBeGreaterThan(0);
    expect(SCREEN_SSAO_FULL_DEPTH_WGSL).toContain('fn fs_ssao_full_depth(');
    expect(SCREEN_SSAO_FULL_DEPTH_WGSL).not.toContain('gbuffer_normal');

    // Legacy post-opaque call (without `destination`) is a clean retired no-op — never multiplies HDR color!
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder
      .createTexture('scene-color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    const targets = createMutableTargets(color, depth, 32, 32);

    addKernelForwardSsaoPasses(builder, {
      targets,
      mainDepth: depth,
      hdrFormat: 'rgba16float',
      isMsaaDepth: false,
      shaders: aoShaders,
    }).unwrap();

    expect(targets.currentColor).toBe(color);
    const retiredCompiled = builder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
    expect(retiredCompiled.inspect().passes).toHaveLength(0);
    expect(retiredCompiled.inspect().resources.some((r) => r.name === 'standard-hdr-ao')).toBe(
      false,
    );

    // Pre-opaque single-channel Forward SSAO writes `r8unorm` destination without touching `currentColor`
    const preBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const preColor = preBuilder
      .createTexture('scene-color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const preDepth = preBuilder
      .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    const aoDest = preBuilder
      .createTexture('forward-ao', { format: 'r8unorm', width: 32, height: 32 })
      .unwrap();
    seedTestTargets(preBuilder, [preColor], preDepth);
    const preTargets = createMutableTargets(preColor, preDepth, 32, 32);
    const hzb = addKernelDepthPyramidPasses(preBuilder, {
      depth: preDepth,
      width: 32,
      height: 32,
      mipLevelLimit: FORWARD_AO_ONLY_HZB_MIPS,
      supportsCompute: false,
      shaders: hzbShaders,
    }).unwrap();

    addKernelPreOpaqueScreenSsaoPass(preBuilder, {
      mainDepth: preDepth,
      hzb,
      destination: aoDest,
      width: 32,
      height: 32,
      shaders: aoShaders,
      targets: preTargets,
    }).unwrap();

    expect(preTargets.currentColor).toBe(preColor);
    expect(preTargets.extras[FORWARD_SCREEN_AO_EXTRA_KEY]).toBe(aoDest);
    const preCompiled = preBuilder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
    expect(preCompiled.inspect().passes.map((p) => p.name)).toEqual([
      'seed-inputs',
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-1-publish',
      'hzb-reduce-2',
      'hzb-reduce-3',
      'hzb-reduce-3-publish',
      'ssao-setup-half',
      'ssao-half',
      'ssao-calc',
      'ssao-smooth',
    ]);
    aoShaders.dispose();
  });

  it('runs Deferred raster GTAO & SSAO pre-lighting on non-compute WebGL2 with motion-vector reprojection and compact GBuffer support', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const historyPool = new TemporalHistoryPool(assets);
    try {
      const hzbShaders = createKernelDepthPyramidShaders(assets, false).unwrap();
      const aoShaders = createKernelScreenAoShaders(assets, 'rg11b10ufloat', false).unwrap();

      // Raster Deferred SSAO & GTAO shaders are ALL registered even when `!supportsCompute`!
      expect(aoShaders.screenSsaoFullNormal).toBeGreaterThan(0);
      expect(aoShaders.screenSsaoFullNormalCompact).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoNormalRaster).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoNormalRasterCompact).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoDepthRaster).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoSpatial).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoTemporal).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoTemporalSceneData).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoTemporalVelocity).toBeGreaterThan(0);
      expect(aoShaders.screenGtaoResolve).toBeGreaterThan(0);
      // Zero compute or MSAA depth or `textureNumLevels` shaders on WebGL2!
      expect(aoShaders.screenGtaoNormalCompute).toBe(0);
      expect(aoShaders.screenGtaoDepthCompute).toBe(0);
      expect(registered.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);
      expect(registered.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
      expect(registered.some((s) => s.desc.code.includes('textureNumLevels'))).toBe(false);

      // Compact Deferred GTAO shader uses `standardSceneNormalLayout = 2u`
      const compactGtaoShader = registered.find(
        (s) => s.id === aoShaders.screenGtaoNormalRasterCompact,
      );
      expect(compactGtaoShader?.desc.code).toContain('const standardSceneNormalLayout : u32 = 2u;');

      // Build WebGL2 Deferred raster GTAO graph with packed `r32uint` velocity motion vectors
      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const depth = builder
        .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
        .unwrap();
      const normal = builder
        .createTexture('gbuffer-a', { format: 'r32uint', width: 32, height: 32 })
        .unwrap();
      const velocity = builder
        .createTexture('scene-velocity', { format: 'r32uint', width: 32, height: 32 })
        .unwrap();
      const screenAo = builder
        .createTexture('deferred-ao', { format: 'r8unorm', width: 32, height: 32 })
        .unwrap();
      seedTestTargets(builder, [normal, velocity], depth);

      const hzb = addKernelDepthPyramidPasses(builder, {
        depth,
        width: 32,
        height: 32,
        mipLevelLimit: 3,
        supportsCompute: false,
        shaders: hzbShaders,
      }).unwrap();

      addKernelDeferredGtaoPasses(builder, {
        mainDepth: depth,
        normalPacked: normal,
        sceneTemporal: velocity,
        destination: screenAo,
        hzb,
        width: 32,
        height: 32,
        compactGbuffer: true,
        useCompute: true, // requested compute, cleanly falls back to raster when `!supportsCompute`
        historyPool,
        shaders: aoShaders,
      }).unwrap();

      const compiled = builder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
      const passes = compiled.inspect().passes;
      const gtaoPasses = passes.filter((p) => p.name.startsWith('gtao-'));
      expect(gtaoPasses.map((p) => [p.name, p.kind])).toEqual([
        ['gtao-calc', 'raster'],
        ['gtao-spatial', 'raster'],
        ['gtao-temporal', 'raster'],
        ['gtao-resolve', 'copy-texture'],
      ]);

      // Downsampled GTAO uses depth-aware bilateral raster upsample (`gtao-resolve`).
      const dsBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const dsD = dsBuilder
        .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
        .unwrap();
      const dsAo = dsBuilder
        .createTexture('forward-gtao', { format: 'r8unorm', width: 32, height: 32 })
        .unwrap();
      seedTestTargets(dsBuilder, [], dsD);
      const dsHzb = addKernelDepthPyramidPasses(dsBuilder, {
        depth: dsD,
        width: 32,
        height: 32,
        mipLevelLimit: 4,
        supportsCompute: false,
        shaders: hzbShaders,
      }).unwrap();
      addKernelDeferredGtaoPasses(dsBuilder, {
        mainDepth: dsD,
        destination: dsAo,
        hzb: dsHzb,
        width: 32,
        height: 32,
        downsample: true,
        useNormals: false,
        useCompute: false,
        historyPool,
        shaders: aoShaders,
      }).unwrap();
      const dsPasses = dsBuilder
        .compile({ surfaceSize: { width: 32, height: 32 } })
        .unwrap()
        .inspect()
        .passes.filter((p) => p.name.startsWith('gtao-'));
      expect(dsPasses.map((p) => [p.name, p.kind])).toEqual([
        ['gtao-calc', 'raster'],
        ['gtao-spatial', 'raster'],
        ['gtao-temporal', 'raster'],
        ['gtao-resolve', 'raster'],
      ]);

      // Deferred raster SSAO also runs on non-compute WebGL2 and honors `levels` (1/2/3)!
      const buildDeferredSsaoPasses = (levels?: 1 | 2 | 3) => {
        const ssaoBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
        const d2 = ssaoBuilder
          .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
          .unwrap();
        const n2 = ssaoBuilder
          .createTexture('gbuffer-a', { format: 'r32uint', width: 32, height: 32 })
          .unwrap();
        const ao2 = ssaoBuilder
          .createTexture('deferred-ao', { format: 'r8unorm', width: 32, height: 32 })
          .unwrap();
        seedTestTargets(ssaoBuilder, [n2], d2);
        const hzb2 = addKernelDepthPyramidPasses(ssaoBuilder, {
          depth: d2,
          width: 32,
          height: 32,
          mipLevelLimit: 1,
          supportsCompute: false,
          shaders: hzbShaders,
        }).unwrap();
        addKernelDeferredSsaoPasses(ssaoBuilder, {
          mainDepth: d2,
          normalPacked: n2,
          destination: ao2,
          hzb: hzb2,
          width: 32,
          height: 32,
          levels,
          compactGbuffer: true,
          shaders: aoShaders,
        }).unwrap();
        return ssaoBuilder
          .compile({ surfaceSize: { width: 32, height: 32 } })
          .unwrap()
          .inspect()
          .passes.map((p) => p.name);
      };
      expect(buildDeferredSsaoPasses(undefined)).toEqual([
        'seed-inputs',
        'hzb-seed',
        'ssao-setup-half',
        'ssao-setup-quarter',
        'ssao-quarter',
        'ssao-half',
        'ssao-calc',
        'ssao-smooth',
      ]);
      expect(buildDeferredSsaoPasses(2)).toEqual([
        'seed-inputs',
        'hzb-seed',
        'ssao-setup-half',
        'ssao-half',
        'ssao-calc',
        'ssao-smooth',
      ]);
      expect(buildDeferredSsaoPasses(1)).toEqual([
        'seed-inputs',
        'hzb-seed',
        'ssao-calc',
        'ssao-smooth',
      ]);
      aoShaders.dispose();
    } finally {
      historyPool.dispose();
    }
  });

  it('retires post-transparent gtao-feature (`stage: before-post`) into a zero-pass config bridge and skips when unified AO owns AO', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const retired = createGtaoKernelFeature(assets, {
      stage: 'before-post',
      radius: 1.2,
      intensity: 0.9,
      thickness: 0.8,
      temporalBlend: 0.2,
      scale: 0.5,
    }).unwrap();

    // Retired post-transparent feature compiles ZERO hand-written shaders!
    expect(retired.isRetiredPostTransparent).toBe(true);
    expect(registered).toHaveLength(0);

    // Bridges live config cleanly into unified Deferred & Forward Screen AO
    retired.setParams({ radius: 1.8, intensity: 1.1 });
    const deferredCfg = retired.toDeferredScreenAoConfig?.();
    expect(deferredCfg).toMatchObject({
      enabled: true,
      method: 'gtao',
      radius: 1.8,
      falloffEnd: 1.8,
      intensity: 1.1,
      downsample: true,
      temporalFilter: true,
    });
    expect(retired.toForwardAoConfig?.()).toMatchObject({
      method: 'gtao',
      radius: 1.8,
      intensity: 1.1,
    });

    // Installing retired post-transparent feature emits zero passes and never mutates currentColor
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const color = builder
      .createTexture('scene-color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const depth = builder
      .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    const targets = createMutableTargets(color, depth, 32, 32);
    retired.feature.install(builder, targets).unwrap();
    expect(targets.currentColor).toBe(color);
    expect(
      builder
        .compile({ surfaceSize: { width: 32, height: 32 } })
        .unwrap()
        .inspect().passes,
    ).toHaveLength(0);

    // Even a default `after-opaque` instance is a clean no-op when unified AO already owns AO!
    const ownedTargets = createMutableTargets(color, depth, 32, 32);
    ownedTargets.setExtra(FORWARD_SCREEN_AO_EXTRA_KEY, color);
    const activeFeature = createGtaoKernelFeature(assets, { supportsMsaaDepth: false }).unwrap();
    const ownedBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    activeFeature.feature.install(ownedBuilder, ownedTargets).unwrap();
    expect(
      ownedBuilder
        .compile({ surfaceSize: { width: 32, height: 32 } })
        .unwrap()
        .inspect().passes,
    ).toHaveLength(0);

    retired.dispose();
    activeFeature.dispose();
  });

  it('R1-P0-4 / R4-P0-4 / R1-P0-6 / R4-P0-11: checks forwardScreenData/Surface, reads deferredGbufTemporal, reuses real hzbPlan, sets after-opaque ordering, and destroys cached HZB shaders', () => {
    const rec = createRecordingAssets();
    const gtao = createGtaoKernelFeature(rec.assets, {
      supportsCompute: false,
      supportsMsaaDepth: false,
    }).unwrap();
    // Fallback after-opaque ordering prevents running after SSR / opaque-fog / clouds.
    expect(gtao.feature.stage).toBe('after-opaque');
    expect(gtao.feature.after).toContain('kernel.projected-decals');
    expect(gtao.feature.before).toEqual(
      expect.arrayContaining(['kernel.ssr', 'kernel.opaque-fog', 'kernel.volumetric-cloud']),
    );

    // Unified AO ownership checks forwardScreenData & forwardScreenSurface.
    for (const key of ['forwardScreenData', 'forwardScreenSurface'] as const) {
      const b = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const c = b
        .createTexture('scene-color', { format: 'rgba16float', width: 32, height: 32 })
        .unwrap();
      const d = b
        .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
        .unwrap();
      const t = createMutableTargets(c, d, 32, 32);
      t.setExtra(key, c);
      gtao.feature.install(b, t).unwrap();
      expect(
        b
          .compile({ surfaceSize: { width: 32, height: 32 } })
          .unwrap()
          .inspect().passes,
      ).toHaveLength(0);
    }

    // Deferred bridge reads deferredGbufTemporal, reuses real published hzbPlan,
    // and caches/destroys ownedHzbShaders without leaking across rebuilds!
    const historyPool = new TemporalHistoryPool(rec.assets);
    const screenAoShaders = createKernelScreenAoShaders(rec.assets, 'rgba16float', false).unwrap();
    try {
      const gtaoDef = createGtaoKernelFeature(rec.assets, {
        supportsCompute: false,
        supportsMsaaDepth: false,
        historyPool,
        screenAoShaders,
      }).unwrap();
      const b1 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const c1 = b1
        .createTexture('scene-color', { format: 'rgba16float', width: 90, height: 54 })
        .unwrap();
      const d1 = b1
        .createTexture('scene-depth', { format: 'depth32float', width: 90, height: 54 })
        .unwrap();
      const gbA = b1
        .createTexture('gbuffer-a', { format: 'r32uint', width: 90, height: 54 })
        .unwrap();
      const gbTemp = b1
        .createTexture('gbuffer-temporal', { format: 'r32uint', width: 90, height: 54 })
        .unwrap();
      const defAo1 = b1
        .createTexture('deferred-ao', { format: 'r8unorm', width: 90, height: 54 })
        .unwrap();
      seedTestTargets(b1, [c1, gbA, gbTemp], d1);
      const t1 = createMutableTargets(c1, d1, 90, 54);
      t1.setExtra('deferredAo', defAo1);
      t1.setExtra('deferredGbufNormalPacked', gbA);
      t1.setExtra('deferredGbufTemporal', gbTemp);

      // Install once -> builds HZB lazily & publishes hzbPlan + reads deferredGbufTemporal
      const shadersBeforeHzb = rec.shaders.length;
      gtaoDef.feature.install(b1, t1).unwrap();
      const shadersAfterFirst = rec.shaders.length;
      expect(shadersAfterFirst).toBeGreaterThan(shadersBeforeHzb);
      expect(readKernelDepthPyramidPlan(t1)).toBeDefined();
      const compiled1 = b1.compile({ surfaceSize: { width: 90, height: 54 } }).unwrap();
      const temporalPass = compiled1.inspect().passes.find((p) => p.name === 'gtao-temporal');
      expect(temporalPass).toBeDefined();
      expect(compiled1.inspect().resources.some((r) => r.name === 'gbuffer-temporal')).toBe(true);

      // Install again on a fresh graph -> reuses cached ownedHzbShaders (ZERO additional shader allocations!)
      const b2 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const c2 = b2
        .createTexture('scene-color', { format: 'rgba16float', width: 90, height: 54 })
        .unwrap();
      const d2 = b2
        .createTexture('scene-depth', { format: 'depth32float', width: 90, height: 54 })
        .unwrap();
      const gbA2 = b2
        .createTexture('gbuffer-a', { format: 'r32uint', width: 90, height: 54 })
        .unwrap();
      const defAo2 = b2
        .createTexture('deferred-ao', { format: 'r8unorm', width: 90, height: 54 })
        .unwrap();
      seedTestTargets(b2, [c2, gbA2], d2);
      const t2 = createMutableTargets(c2, d2, 90, 54);
      t2.setExtra('deferredAo', defAo2);
      t2.setExtra('deferredGbufNormalPacked', gbA2);
      gtaoDef.feature.install(b2, t2).unwrap();
      expect(rec.shaders.length).toBe(shadersAfterFirst);

      // Install when targets.extras.hzb + targets.extras.hzbPlan already exist -> reuses real hzbPlan cleanly!
      const b3 = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const c3 = b3
        .createTexture('scene-color', { format: 'rgba16float', width: 90, height: 54 })
        .unwrap();
      const d3 = b3
        .createTexture('scene-depth', { format: 'depth32float', width: 90, height: 54 })
        .unwrap();
      const gbA3 = b3
        .createTexture('gbuffer-a', { format: 'r32uint', width: 90, height: 54 })
        .unwrap();
      const defAo3 = b3
        .createTexture('deferred-ao', { format: 'r8unorm', width: 90, height: 54 })
        .unwrap();
      seedTestTargets(b3, [c3, gbA3], d3);
      const t3 = createMutableTargets(c3, d3, 90, 54);
      t3.setExtra('deferredAo', defAo3);
      t3.setExtra('deferredGbufNormalPacked', gbA3);
      const preHzbShaders = createKernelDepthPyramidShaders(rec.assets, false, false).unwrap();
      const preHzb = addKernelDepthPyramidPasses(b3, {
        depth: d3,
        width: 90,
        height: 54,
        paddedView: true,
        mipLevelLimit: 4,
        supportsCompute: false,
        shaders: preHzbShaders,
        targets: t3,
      }).unwrap();
      t3.setExtra(SHARED_VIEW_HZB_EXTRA_KEY, preHzb.texture);
      gtaoDef.feature.install(b3, t3).unwrap();
      const compiled3 = b3.compile({ surfaceSize: { width: 90, height: 54 } }).unwrap();
      expect(compiled3.inspect().passes.filter((p) => p.name === 'hzb-seed')).toHaveLength(1);
      preHzbShaders.dispose();

      const newlyCreatedHzbShaderIds = rec.shaders
        .slice(shadersBeforeHzb, shadersAfterFirst)
        .map((s) => s.id);
      gtaoDef.dispose();
      for (const id of newlyCreatedHzbShaderIds) {
        expect(rec.destroyedShaders).toContain(id);
      }
    } finally {
      screenAoShaders.dispose();
      historyPool.dispose();
      gtao.dispose();
    }
  });
});

describe('Stream B2 — Deferred/Inline SSR (`hzb-ssr.ts`) Compact GBuffer, Portable Fragment Fallback & secondary-reactivity', () => {
  it('supports compact GBuffer (`standard-gbuffer/4`) with @id(64003)=2 and gbuffer-b at @binding(14) & @binding(7)', () => {
    expect(STANDARD_GBUFFER_COMPACT_PIPELINE_CONSTANTS).toEqual({ 64003: 2 });
    expect(SSR_TRACE_COMPACT_COMPUTE_WGSL).toContain('const standardSceneNormalLayout : u32 = 2u;');
    expect(SSR_TRACE_COMPACT_COMPUTE_WGSL).toContain(
      `@group(0) @binding(${SSR_COMPACT_TRACE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;`,
    );
    expect(SSR_TRACE_COMPACT_COMPUTE_WGSL).toContain('fn ssr_trace_compact(');
    expect(SSR_TRACE_FRAGMENT_COMPACT_WGSL).toContain(
      'const standardSceneNormalLayout : u32 = 2u;',
    );
    expect(SSR_TRACE_FRAGMENT_COMPACT_WGSL).toContain(
      `@group(0) @binding(${SSR_COMPACT_TRACE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;`,
    );
    expect(SSR_TRACE_FRAGMENT_COMPACT_WGSL).toContain('fn ssr_trace_fragment_compact(');
    expect(SSR_COMPOSE_COMPACT_WGSL).toContain('const standardSceneNormalLayout : u32 = 2u;');
    expect(SSR_COMPOSE_COMPACT_WGSL).toContain(
      `@group(0) @binding(${SSR_COMPACT_COMPOSE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;`,
    );
    expect(SSR_COMPOSE_COMPACT_WGSL).toContain('fn fs_ssr_compose_compact(');
    expect(SSR_COMPOSE_FRAGMENT_COMPACT_WGSL).toContain(
      `@group(0) @binding(${SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING}) var<uniform> reflectionMipCount : vec4<u32>;`,
    );
    expect(SSR_COMPOSE_FRAGMENT_COMPACT_WGSL).toContain(
      `@group(0) @binding(${SSR_COMPACT_COMPOSE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;`,
    );
    expect(SSR_COMPOSE_FRAGMENT_COMPACT_WGSL).toContain('fn fs_ssr_compose_fragment_compact(');

    // Portable fragment shaders contain ZERO `texture_storage_2d` or `textureNumLevels`!
    for (const wgsl of [
      SSR_TRACE_FRAGMENT_WGSL,
      SSR_TRACE_FRAGMENT_COMPACT_WGSL,
      SSR_TEMPORAL_FRAGMENT_WGSL,
      SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL,
      SSR_REFLECTION_MIP_FRAGMENT_WGSL,
      SSR_COMPOSE_FRAGMENT_WGSL,
      SSR_COMPOSE_FRAGMENT_COMPACT_WGSL,
    ]) {
      expect(wgsl).not.toContain('texture_storage_2d');
      expect(wgsl).not.toContain('textureNumLevels');
      expect(wgsl).not.toContain('@compute');
    }
  });

  it('CAP-P1-2 + CAP-P0-11: runs complete non-compute PORTABLE_FRAGMENT Deferred SSR with odd-mip scratch, hdrFormat history, compact bindings & secondary-reactivity', () => {
    const { assets, shaders: registered, textures: createdTextures } = createRecordingAssets();
    const historyPool = new TemporalHistoryPool(assets);
    try {
      const hdrFormat: GPUTextureFormat = 'rg11b10ufloat';
      const hzbShaders = createKernelDepthPyramidShaders(assets, false).unwrap();
      const ssrShaders = createKernelDeferredSsrShaders(assets, hdrFormat, false).unwrap();

      // Non-compute registration produces real portable fragment shaders (NEVER zeros!)
      expect(ssrShaders.hitColorDownsample).toBeGreaterThan(0);
      expect(ssrShaders.traceCompute).toBe(0);
      expect(ssrShaders.traceFragment).toBeGreaterThan(0);
      expect(ssrShaders.traceFragmentCompact).toBeGreaterThan(0);
      expect(ssrShaders.temporalFragment).toBeGreaterThan(0);
      expect(ssrShaders.temporalFragmentCompact).toBeGreaterThan(0);
      expect(ssrShaders.reflectionMipFragment).toBeGreaterThan(0);
      expect(ssrShaders.composeFragment).toBeGreaterThan(0);
      expect(ssrShaders.composeFragmentCompact).toBeGreaterThan(0);
      expect(registered.some((s) => s.desc.computeEntryPoint !== undefined)).toBe(false);

      // Verify MRT color formats and additive blend state
      const traceReg = registered.find((s) => s.id === ssrShaders.traceFragmentCompact);
      expect(traceReg?.desc.colorFormats).toEqual(['rgba16float', 'r32float']);
      const tempReg = registered.find((s) => s.id === ssrShaders.temporalFragmentCompact);
      expect(tempReg?.desc.colorFormats).toEqual(['rgba16float', 'rgba8unorm', 'rgba16float']);
      const compReg = registered.find((s) => s.id === ssrShaders.composeFragmentCompact);
      expect(compReg?.desc.colorTargets).toEqual([
        {
          format: hdrFormat,
          blendState: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          },
        },
      ]);

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const hdrColor = builder
        .createTexture('hdr-color', { format: hdrFormat, width: 16, height: 12 })
        .unwrap();
      const mainDepth = builder
        .createTexture('scene-depth', { format: 'depth32float', width: 16, height: 12 })
        .unwrap();
      const gbufA = builder
        .createTexture('gbuffer-a', { format: 'r32uint', width: 16, height: 12 })
        .unwrap();
      const gbufB = builder
        .createTexture('gbuffer-b', { format: 'r32uint', width: 16, height: 12 })
        .unwrap();
      const fallback = builder
        .createTexture('reflection-fallback', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      const response = builder
        .createTexture('specular-response', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      const sceneTemporal = builder
        .createTexture('scene-temporal', { format: 'rgba16float', width: 16, height: 12 })
        .unwrap();
      seedTestTargets(
        builder,
        [hdrColor, gbufA, gbufB, fallback, response, sceneTemporal],
        mainDepth,
      );
      const targets = createMutableTargets(hdrColor, mainDepth, 16, 12);

      // Intercept raster passes to check odd-mip feedback freedom & verify prepare bindings
      const rasterIO: {
        readonly name: string;
        readonly reads: string[];
        readonly targets: string[];
        readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
        readonly encode: (pass: unknown, frame: KernelStandardPipelineFrame, res: unknown) => void;
      }[] = [];
      const origAddRaster = builder.addRasterPass.bind(builder);
      builder.addRasterPass = ((name, desc) => {
        const refName = (r: { kind: string; name?: string; texture?: { name: string } }) =>
          r.kind === 'graph-texture-view' ? (r.texture?.name ?? '') : (r.name ?? '');
        rasterIO.push({
          name,
          reads: (desc.reads ?? []).map((r) => refName(r as never)),
          targets: desc.colorAttachments.map((a) => refName(a.target as never)),
          prepare: desc.prepare,
          encode: desc.encode,
        });
        return origAddRaster(name, desc);
      }) as typeof builder.addRasterPass;

      const hzb = addKernelDepthPyramidPasses(builder, {
        depth: mainDepth,
        width: 16,
        height: 12,
        paddedView: true,
        supportsCompute: false,
        shaders: hzbShaders,
      }).unwrap();

      let ssrOut: KernelDeferredSsrGraphOutput | undefined;
      addKernelDeferredSsrPasses(builder, {
        hdrColor,
        mainDepth,
        normalPacked: gbufA,
        compactMaterial: gbufB,
        reflectionFallback: fallback,
        specularResponse: response,
        sceneTemporal,
        hzb,
        hdrFormat,
        width: 16,
        height: 12,
        targets,
        historyPool,
        shaders: ssrShaders,
        onOutput: (out) => {
          ssrOut = out;
        },
      }).unwrap();

      expect(ssrOut?.execution).toBe('fragment');
      // Publishes BOTH canonical `'secondary-reactivity'` AND `'ssrSecondaryReactivity'`!
      expect(targets.extras[SSR_SECONDARY_REACTIVITY_EXTRA_KEY]).toBe(ssrOut?.secondaryReactivity);
      expect(targets.extras[SSR_SECONDARY_REACTIVITY_ALIAS_KEY]).toBe(ssrOut?.secondaryReactivity);
      expect(ssrOut?.secondaryReactivitySurface).toEqual({
        width: 16,
        height: 12,
        format: 'rgba8unorm',
      });

      const compiled = builder.compile({ surfaceSize: { width: 16, height: 12 } }).unwrap();
      const info = compiled.inspect();
      const ssrPasses = info.passes.filter((p) => p.name.startsWith('ssr-'));
      expect(ssrPasses.map((p) => [p.name, p.kind])).toEqual([
        ['ssr-scene-color-downsample', 'raster'],
        ['ssr-trace', 'raster'],
        ['ssr-temporal', 'raster'],
        ['ssr-reflection-mip-1', 'raster'],
        ['ssr-reflection-mip-1.publish', 'copy-texture'],
        ['ssr-reflection-mip-2', 'raster'],
        ['ssr-reflection-mip-3', 'raster'],
        ['ssr-reflection-mip-3.publish', 'copy-texture'],
        ['ssr-compose', 'raster'],
        ['ssr-scene-color-history', 'raster'],
      ]);

      // Verify `ssr-hit-color` & `ssr-scene-color-history-*` match `hdrFormat` (`rg11b10ufloat`), NOT hardcoded `rgba16float`!
      expect(info.resources.find((r) => r.name === 'ssr-hit-color')?.format).toBe(hdrFormat);
      expect(info.resources.find((r) => r.name === 'ssr-scene-color-history-read')?.format).toBe(
        hdrFormat,
      );
      expect(info.resources.find((r) => r.name === 'ssr-scene-color-history-write')?.format).toBe(
        hdrFormat,
      );

      // Verify ZERO same-texture mip feedback loops on `ssr-reflection-mip-1..3`!
      for (const io of rasterIO.filter((p) => p.name.startsWith('ssr-reflection-mip-'))) {
        for (const target of io.targets) {
          expect(io.reads).not.toContain(target);
        }
      }
      expect(rasterIO.find((p) => p.name === 'ssr-reflection-mip-1')?.targets).toEqual([
        'ssr-reflection-mip-1.scratch',
      ]);
      expect(rasterIO.find((p) => p.name === 'ssr-reflection-mip-2')?.reads).toEqual([
        'ssr-reflection-mip-1.scratch',
      ]);

      // Execute prepare/encode on `ssr-scene-color-downsample`, `ssr-trace`, `ssr-temporal`, and `ssr-compose`
      // to verify deferred hit-color combines hdr-color + reflection-fallback, compact bindings, and mipCount!
      const env = createFakeExecutionEnv();
      const frame = makeFrame(16, 12, { supportsScene4Bgl: false });
      for (const name of [
        'ssr-scene-color-downsample',
        'ssr-trace',
        'ssr-temporal',
        'ssr-compose',
      ]) {
        const io = rasterIO.find((p) => p.name === name);
        expect(io).toBeDefined();
        env.setActivePass(name);
        io?.prepare?.(frame, env.resources);
        io?.encode(env.rasterPass, frame, env.resources);
      }

      expect(env.boundTextureSlots).toContainEqual({
        pass: 'ssr-scene-color-downsample',
        slot: 0,
        refName: 'hdr-color',
      });
      expect(env.boundTextureSlots).toContainEqual({
        pass: 'ssr-scene-color-downsample',
        slot: 1,
        refName: 'reflection-fallback',
      });
      expect(env.drawnShaders).toContainEqual({
        pass: 'ssr-scene-color-downsample',
        shader: ssrShaders.deferredHitColorDownsample,
      });
      expect(rasterIO.find((p) => p.name === 'ssr-scene-color-history')?.reads).toEqual([
        'hdr-color',
      ]);

      expect(env.boundTextureSlots).toContainEqual({
        pass: 'ssr-trace',
        slot: SSR_COMPACT_TRACE_MATERIAL_BINDING,
        refName: 'gbuffer-b',
      });
      expect(env.boundTextureSlots).toContainEqual({
        pass: 'ssr-compose',
        slot: SSR_COMPACT_COMPOSE_MATERIAL_BINDING,
        refName: 'gbuffer-b',
      });
      const mipCountBinding = env.boundUniformSlots.find(
        (u) => u.pass === 'ssr-compose' && u.slot === SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING,
      );
      expect(mipCountBinding).toBeDefined();
      const mipCountWord = new Uint32Array(
        (mipCountBinding?.bytes as Uint8Array).buffer,
        (mipCountBinding?.bytes as Uint8Array).byteOffset,
        4,
      )[0];
      expect(mipCountWord).toBe(4);
      expect(env.drawnShaders).toContainEqual({
        pass: 'ssr-trace',
        shader: ssrShaders.traceFragmentCompact,
      });
      expect(env.drawnShaders).toContainEqual({
        pass: 'ssr-compose',
        shader: ssrShaders.composeFragmentCompact,
      });

      // Verify history pool allocated `ssr-scene-color-history` with `hdrFormat` and ZERO `STORAGE_BINDING` (0x08) on WebGL2!
      const colorHistTex = createdTextures.find((t) =>
        t.desc.label?.startsWith('ssr-scene-color-history-'),
      );
      // Acquire history slots via resolving the imported texture resolvers
      for (const tex of ['ssr-scene-color-history-read', 'ssr-history-read', 'ssr-surface-read']) {
        expect(info.resources.some((r) => r.name === tex)).toBe(true);
      }
      // Exercise pool directly via `importKernelForwardInlineSsrHistory` at `rg11b10ufloat`
      const fwdHist = importKernelForwardInlineSsrHistory(
        new KernelRenderGraphBuilder<KernelStandardPipelineFrame>(),
        historyPool,
        hdrFormat,
      ).unwrap();
      expect(fwdHist.read.format).toBe(hdrFormat);
      expect(fwdHist.write.format).toBe(hdrFormat);
      if (colorHistTex !== undefined) {
        expect(colorHistTex.desc.format).toBe(TEXTURE_FORMAT_RG11B10_UFLOAT);
        expect((colorHistTex.desc.usage ?? 0) & 0x08).toBe(0);
      }
    } finally {
      historyPool.dispose();
    }
  });

  it('supports external post-scene-color-half, deferred history capture, and lazy MSAA in createSsrKernelFeature', () => {
    const { assets, shaders: registered } = createRecordingAssets();
    const historyPool = new TemporalHistoryPool(assets);
    try {
      const hdrFormat: GPUTextureFormat = 'rg11b10ufloat';
      const hzbShaders = createKernelDepthPyramidShaders(assets, true).unwrap();
      const ssrShaders = createKernelDeferredSsrShaders(assets, hdrFormat, true).unwrap();

      const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const hdrColor = builder
        .createTexture('hdr-color', { format: hdrFormat, width: 32, height: 32 })
        .unwrap();
      const postHalf = builder
        .createTexture('post-scene-color-half', { format: hdrFormat, width: 16, height: 16 })
        .unwrap();
      const mainDepth = builder
        .createTexture('scene-depth', { format: 'depth32float', width: 32, height: 32 })
        .unwrap();
      const gbufA = builder
        .createTexture('gbuffer-a', { format: 'rg32uint', width: 32, height: 32 })
        .unwrap();
      const fallback = builder
        .createTexture('reflection-fallback', { format: 'rgba16float', width: 32, height: 32 })
        .unwrap();
      const response = builder
        .createTexture('specular-response', { format: 'rgba16float', width: 32, height: 32 })
        .unwrap();
      const sceneTemporal = builder
        .createTexture('scene-temporal', { format: 'rgba16float', width: 32, height: 32 })
        .unwrap();
      seedTestTargets(builder, [hdrColor, gbufA, fallback, response, sceneTemporal], mainDepth);
      seedTestTargets(builder, [postHalf], undefined, 'seed-post-half');

      const hzb = addKernelDepthPyramidPasses(builder, {
        depth: mainDepth,
        width: 32,
        height: 32,
        supportsCompute: true,
        shaders: hzbShaders,
      }).unwrap();

      let ssrOut: KernelDeferredSsrGraphOutput | undefined;
      addKernelDeferredSsrPasses(builder, {
        hdrColor,
        mainDepth,
        normalPacked: gbufA,
        reflectionFallback: fallback,
        specularResponse: response,
        sceneTemporal,
        hzb,
        hdrFormat,
        width: 32,
        height: 32,
        hitColorHalf: postHalf,
        deferHistoryCapture: true,
        historyPool,
        shaders: ssrShaders,
        onOutput: (out) => {
          ssrOut = out;
        },
      }).unwrap();

      // Simulate forward-only / clouds / water before deferred history capture
      builder
        .addRasterPass('forward-only-and-clouds', {
          colorAttachments: [{ target: hdrColor, loadOp: 'load', storeOp: 'store' }],
          encode: () => undefined,
        })
        .unwrap();
      addKernelSsrSceneColorHistoryCapturePass(builder, {
        source: hdrColor,
        destination: ssrOut?.sceneColorHistoryWrite as KernelGraphTextureHandle,
        downsampleShader: ssrShaders.hitColorDownsample,
      }).unwrap();

      const names = builder
        .compile({ surfaceSize: { width: 32, height: 32 } })
        .unwrap()
        .inspect()
        .passes.map((p) => p.name);
      // Skipped duplicate `ssr-hit-color` (used `post-scene-color-half`), captured history AFTER `forward-only-and-clouds`!
      expect(names).not.toContain('ssr-hit-color');
      expect(names.indexOf('ssr-compose')).toBeLessThan(names.indexOf('forward-only-and-clouds'));
      expect(names.indexOf('forward-only-and-clouds')).toBeLessThan(
        names.indexOf('ssr-scene-color-history'),
      );

      // Verify skipTemporal / historyVersion / viewHistoryKey cleanly gate history flags in ssr-trace and ssr-temporal.
      const cutBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
      const cutHdr = cutBuilder
        .createTexture('hdr-color', { format: hdrFormat, width: 16, height: 16 })
        .unwrap();
      const cutDepth = cutBuilder
        .createTexture('scene-depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap();
      const cutGbuf = cutBuilder
        .createTexture('gbuffer-a', { format: 'rg32uint', width: 16, height: 16 })
        .unwrap();
      const cutFb = cutBuilder
        .createTexture('reflection-fallback', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap();
      const cutResp = cutBuilder
        .createTexture('specular-response', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap();
      const cutTemp = cutBuilder
        .createTexture('scene-temporal', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap();
      const cutExtHist = cutBuilder
        .createTexture('ext-hist', { format: hdrFormat, width: 8, height: 8 })
        .unwrap();
      seedTestTargets(cutBuilder, [cutHdr, cutGbuf, cutFb, cutResp, cutTemp, cutExtHist], cutDepth);
      const cutComputeIO: {
        readonly name: string;
        readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
      }[] = [];
      const origAddCompute = cutBuilder.addComputePass.bind(cutBuilder);
      cutBuilder.addComputePass = ((name, desc) => {
        cutComputeIO.push({ name, prepare: desc.prepare });
        return origAddCompute(name, desc);
      }) as typeof cutBuilder.addComputePass;
      const cutHzb = addKernelDepthPyramidPasses(cutBuilder, {
        depth: cutDepth,
        width: 16,
        height: 16,
        supportsCompute: true,
        shaders: hzbShaders,
      }).unwrap();
      addKernelDeferredSsrPasses(cutBuilder, {
        hdrColor: cutHdr,
        mainDepth: cutDepth,
        normalPacked: cutGbuf,
        reflectionFallback: cutFb,
        specularResponse: cutResp,
        sceneTemporal: cutTemp,
        hzb: cutHzb,
        hdrFormat,
        width: 16,
        height: 16,
        externalSceneColorHistory: cutExtHist,
        historyPool,
        shaders: ssrShaders,
      }).unwrap();
      const cutEnv = createFakeExecutionEnv();
      const traceIo = cutComputeIO.find((p) => p.name === 'ssr-trace');
      const tempIo = cutComputeIO.find((p) => p.name === 'ssr-temporal');
      const runPair = (
        camExtra: Partial<KernelStandardPipelineFrame['camera']>,
      ): { readonly prevCamW: number; readonly ssrMode: number; readonly tempValid: number } => {
        cutEnv.boundUniformSlots.length = 0;
        const f = makeFrame(16, 16, { supportsScene4Bgl: true });
        const f2: KernelStandardPipelineFrame = {
          ...f,
          camera: { ...f.camera, ...camExtra },
        };
        cutEnv.setActivePass('ssr-trace');
        traceIo?.prepare?.(f2, cutEnv.resources);
        cutEnv.setActivePass('ssr-temporal');
        tempIo?.prepare?.(f2, cutEnv.resources);
        const traceU = cutEnv.boundUniformSlots.find((u) => u.pass === 'ssr-trace' && u.slot === 0);
        const tempU = cutEnv.boundUniformSlots.find(
          (u) => u.pass === 'ssr-temporal' && u.slot === 5,
        );
        const tf = new Float32Array(
          (traceU?.bytes as Uint8Array).buffer,
          (traceU?.bytes as Uint8Array).byteOffset,
          88,
        );
        const tu = new Uint32Array(
          (tempU?.bytes as Uint8Array).buffer,
          (tempU?.bytes as Uint8Array).byteOffset,
          8,
        );
        return { prevCamW: tf[75] ?? -1, ssrMode: tf[79] ?? -1, tempValid: tu[0] ?? 99 };
      };
      // Cold frame 0: history disabled.
      expect(runPair({})).toEqual({ prevCamW: 0, ssrMode: 1, tempValid: 0 });
      // Frame 1 with same camera key/version: external history enabled!
      expect(runPair({})).toEqual({ prevCamW: 1, ssrMode: 4, tempValid: 0 });
      // skipTemporal cuts history cleanly back to current-frame mode 1.
      expect(runPair({ skipTemporal: true })).toEqual({ prevCamW: 0, ssrMode: 1, tempValid: 0 });
      // Next normal frame resumes valid history.
      expect(runPair({})).toEqual({ prevCamW: 1, ssrMode: 4, tempValid: 0 });
      // Changing historyVersion or viewHistoryKey resets history cleanly.
      expect(runPair({ historyVersion: 1 })).toEqual({ prevCamW: 0, ssrMode: 1, tempValid: 0 });
      expect(runPair({ historyVersion: 1, viewHistoryKey: 'cam-b' })).toEqual({
        prevCamW: 0,
        ssrMode: 1,
        tempValid: 0,
      });

      // `createSsrKernelFeature` on WebGL2 registers zero MSAA depth shaders at init and destroys all shaders in dispose()!
      const glRec = createRecordingAssets();
      const glSsr = createSsrKernelFeature(glRec.assets, {
        hdrFormat,
        supportsCompute: false,
        supportsMsaaDepth: false,
      }).unwrap();
      expect(glRec.shaders.some((s) => s.desc.code.includes('texture_depth_multisampled_2d'))).toBe(
        false,
      );
      const glSsrShaderIds = glRec.shaders.map((s) => s.id);
      expect(glSsrShaderIds.length).toBeGreaterThan(0);
      glSsr.dispose();
      for (const id of glSsrShaderIds) {
        expect(glRec.destroyedShaders).toContain(id);
      }
      expect(glRec.destroyedSamplers.length).toBeGreaterThan(0);
      expect(registered.length).toBeGreaterThan(0);
    } finally {
      historyPool.dispose();
    }
  });
});

describe('DTL-P0-6 — Infinite Reverse-Z Depth Linearizer & Projection Inversion Safety', () => {
  it('extracts finite surrogate far plane and linearizes Reverse-Z depth with zero NaN when far === Infinity', () => {
    const infProj = makeInfiniteReverseZProj((60 * Math.PI) / 180, 16 / 9, 0.25);

    const extractedFromMatrix = extractProjectionNearFar({ proj: infProj });
    expect(extractedFromMatrix.near).toBeCloseTo(0.25, 6);
    expect(extractedFromMatrix.far).toBe(KERNEL_INFINITE_REVERSE_Z_FAR);
    expect(extractedFromMatrix.far).toBeLessThan(DEPTH_PYRAMID_EMPTY_DEPTH);
    expect(extractedFromMatrix.isOrtho).toBe(0);
    expect(extractedFromMatrix.isInfiniteFar).toBe(true);

    const extractedFromInfinity = extractProjectionNearFar({
      near: 0.1,
      far: Number.POSITIVE_INFINITY,
    });
    expect(extractedFromInfinity.near).toBeCloseTo(0.1, 6);
    expect(Number.isFinite(extractedFromInfinity.far)).toBe(true);
    expect(extractedFromInfinity.far).toBeLessThan(DEPTH_PYRAMID_EMPTY_DEPTH);
    expect(extractedFromInfinity.isInfiniteFar).toBe(true);

    // Exact infinite Reverse-Z linear depth: z = near / d (never Infinity / Infinity = NaN!)
    expect(linearizeReverseZDepth(0.5, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.2, 6);
    expect(linearizeReverseZDepth(0.01, 0.25, Number.POSITIVE_INFINITY)).toBeCloseTo(25.0, 5);
    expect(linearizeReverseZDepth(0.0, 0.1, Number.POSITIVE_INFINITY)).toBe(
      DEPTH_PYRAMID_EMPTY_DEPTH,
    );
    expect(projectReverseZViewDepth(0.2, 0.1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.5, 6);
    expect(projectReverseZViewDepth(25.0, 0.25, Number.POSITIVE_INFINITY)).toBeCloseTo(0.01, 6);
  });

  it('inverts infinite Reverse-Z and TAA-jittered perspective matrices accurately and packs finite SSR/AO UBOs', () => {
    const jitteredInf = makeInfiniteReverseZProj((55 * Math.PI) / 180, 1.5, 0.2);
    jitteredInf[8] = 0.015; // TAA subpixel jitter X
    jitteredInf[9] = -0.022; // TAA subpixel jitter Y

    const inv = new Float32Array(16);
    invertProjectionMat4(jitteredInf, inv);
    const inv2 = new Float32Array(16);
    invertKernelProjectionMat4(jitteredInf, inv2);
    expect(Array.from(inv)).toEqual(Array.from(inv2));

    // Verify P * invP == I to < 1e-5
    const prod = new Float32Array(16);
    kernelMat4Multiply(jitteredInf, inv, prod);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const expected = r === c ? 1 : 0;
        expect(prod[c * 4 + r]).toBeCloseTo(expected, 5);
      }
    }

    // Verify SSR View UBO & Screen AO matrices contain zero NaN/Infinity for infinite Reverse-Z cameras
    const infFrame = makeFrame(64, 64, {
      proj: jitteredInf,
      far: Number.POSITIVE_INFINITY,
    });
    const ssrUbo = new Float32Array(88);
    packSsrViewUbo(
      ssrUbo,
      infFrame,
      new Float32Array(16),
      new Float32Array(16),
      new Float32Array(3),
      false,
      false,
      64,
      64,
      1,
      0,
    );
    expect(ssrUbo[64]).toBeCloseTo(0.1, 5); // camera.near
    expect(Number.isFinite(ssrUbo[65])).toBe(true);
    expect(ssrUbo[65]).toBeLessThan(DEPTH_PYRAMID_EMPTY_DEPTH);
    for (let i = 0; i < ssrUbo.length; i++) {
      expect(Number.isFinite(ssrUbo[i])).toBe(true);
    }

    const aoUbo = new Float32Array(68);
    writeScreenAoCameraMatrices(aoUbo, infFrame, 64, 64, new Float32Array(16), 4);
    expect(aoUbo[66]).toBe(4);
    for (let i = 0; i < aoUbo.length; i++) {
      expect(Number.isFinite(aoUbo[i])).toBe(true);
    }
  });
});

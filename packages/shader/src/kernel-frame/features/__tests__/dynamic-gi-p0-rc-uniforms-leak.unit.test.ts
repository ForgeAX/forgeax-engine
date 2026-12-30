import { describe, expect, it } from 'vitest';
import { buildVolumeScatterTemporal3dWgsl } from '../../../embedded-wgsl.js';
import {
  buildKernel4BglPbrWgsl,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
  RC_MAX_TRACE_PER_FRAME,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_RC_FILTER,
  WGSL_DYNAMIC_GI_RC_FINALIZE,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_TV_TRACE_HWRT,
  WGSL_KERNEL_4BGL_PBR_OIT,
} from '../../../kernel/index.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelBufferDesc,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
  KernelTextureDesc,
} from '../../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import type { DynamicGiGlobalLightingSnapshot } from '../dynamic-gi-lighting-state.js';
import {
  addSparseRcGraphPasses,
  computeSparseRcAtlasDimensions,
  createSparseRcResources,
  destroySparseRcResources,
  ensureSparseRcProbeResolution,
  importSparseRcHandles,
  packAndUploadSparseRcUniforms,
  RC_FINAL_RAD_BORDER,
  RC_FINAL_RAD_MAX_MIP,
  RC_FINAL_RAD_MIP_COUNT,
  type SparseRcPassContext,
  setSparseRcTraceBudget,
} from '../dynamic-gi-sparse-rc-passes.js';
import {
  DYNAMIC_GI_DEFAULT_MAX_DISTANCE,
  DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES,
  DYNAMIC_GI_REFL_FLAG_RC_REFL,
  DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT,
  DYNAMIC_GI_REFL_FLAG_SECONDARY,
  DYNAMIC_GI_REFL_FLAG_SKIP_DENOISE,
  DYNAMIC_GI_REFL_FLAG_STOCHASTIC_INTERPOLATION,
  DYNAMIC_GI_REFL_FLAG_USE_FULL_RES_HZB,
  DYNAMIC_GI_UNIFORM_BYTES,
  DYNAMIC_GI_UNIFORM_FLOATS,
  type DynamicGiUniformPackState,
  packDynamicGiUniforms,
} from '../dynamic-gi-uniforms.js';
import { DynamicGiViewStateRegistry } from '../dynamic-gi-view-state.js';

function createFakeAssetApi() {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  const createdTexDescs = new Map<number, KernelTextureDesc>();
  const writtenBufs = new Map<number, Uint8Array>();
  const api = {
    createTexture: (desc: KernelTextureDesc) => {
      const id = nextTex++;
      createdTexDescs.set(id, desc);
      return ok(id as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createBuffer: (_desc: KernelBufferDesc) => ok(nextBuf++ as BufferId),
    destroyBuffer: () => ok(undefined),
    writeBuffer: (id: BufferId, _offset: number, bytes: Uint8Array) => {
      writtenBufs.set(id as number, new Uint8Array(bytes));
      return ok(undefined);
    },
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
  } as unknown as KernelAssetApi;
  return { api, createdTexDescs, writtenBufs };
}

function makePackState(overrides?: Partial<DynamicGiUniformPackState>): DynamicGiUniformPackState {
  return {
    mode: 'screen-probe',
    lightingMode: 'surface-cache',
    reflectionsEnabled: true,
    reflectionsDownsampleFactor: 1,
    spDownsampleFactor: 16,
    spTracingOctahedronResolution: 8,
    spNumAdaptiveProbes: 8,
    shortRangeAoDownsampleFactor: 1,
    shortRangeAoSliceCount: 2,
    shortRangeAoBentNormal: true,
    reflMaxRoughnessForFoliage: 0.4,
    giIntensity: 1,
    reflectionsIntensity: 1,
    raysPerProbe: 2,
    maxDistance: DYNAMIC_GI_DEFAULT_MAX_DISTANCE,
    maxReflectionRoughness: 0.4,
    maxReflectionBounces: 2,
    temporalAlpha: 0.08,
    bounceFill: 0.1,
    aoRadius: 0.5,
    aoIntensity: 1.0,
    farFieldEnabled: true,
    farFieldOcclusionOnly: false,
    farFieldMaxTraceDistance: 1000,
    farFieldBias: 0.5,
    farFieldDitherScale: 0.5,
    nearFieldSceneRadius: 200,
    probeGridW: 80,
    probeGridH: 45,
    probeAtlasH: 60,
    maxAdaptiveProbes: 1024,
    maxSpHwrtRays: 65536,
    ...overrides,
  };
}

function makeFakeFrame(
  cloudShadow?: KernelStandardPipelineFrame['cloudShadow'],
): KernelStandardPipelineFrame {
  const eye = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return {
    width: 1280,
    height: 720,
    camera: {
      position: [1, 2, 3],
      view: eye,
      viewProj: eye,
      near: 0.1,
      far: 1000,
      preViewTranslation: [100, -50, 25],
    },
    lights: [],
    fallbackLightDir: [0, 1, 0],
    fallbackLightColorIntensity: [1, 1, 1, 1],
    preExposure: 1.0,
    ...(cloudShadow === undefined ? {} : { cloudShadow }),
  } as unknown as KernelStandardPipelineFrame;
}

function makeMatScratch(): readonly [
  Float32Array,
  Float32Array,
  Float32Array,
  Float32Array,
  Float32Array,
  Float32Array,
] {
  return [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    new Float32Array(16),
  ];
}

function makeLightingSnap(): DynamicGiGlobalLightingSnapshot {
  return {
    missSky: [0.3, 0.5, 0.9, 1.0],
    solar: { transmittance: [1, 1, 1], sunLightIndex: -1 },
    epoch: 1,
    localChangeRcFrame: 0,
    localDirtySphere: [0, 0, 0, 0],
    localFastUpdateAmount: 0,
    localJumpActive: false,
    hasEnvCube: false,
    envIntensity: 1.0,
    hasSkySh: false,
    skySh: new Float32Array(36),
    skyColor: [0.3, 0.5, 0.9],
    skyIntensity: 1.0,
  } as unknown as DynamicGiGlobalLightingSnapshot;
}

describe('P0-02 (RC): Mutable traceBudget live UBO propagation', () => {
  it('updates SparseRcState.traceBudget and uploads to uboU32[37] live without rebuild', () => {
    const { api } = createFakeAssetApi();
    const rc = createSparseRcResources(api, 'dynamic-gi.rc', 256, 64, {
      probeResolution: 16,
    }).unwrap();
    expect(rc.state.traceBudget).toBe(64);

    packAndUploadSparseRcUniforms(api, rc, [0, 0, 0], true);
    expect(rc.state.uboU32[37]).toBe(64);

    // Direct helper update + clamping.
    expect(setSparseRcTraceBudget(rc, 350)).toBe(350);
    expect(rc.state.traceBudget).toBe(350);
    packAndUploadSparseRcUniforms(api, rc, [0, 0, 0], true);
    expect(rc.state.uboU32[37]).toBe(350);

    // Dynamic per-frame option override updates both state and GPU UBO.
    packAndUploadSparseRcUniforms(api, rc, [0, 0, 0], true, 0, 0, [0, 0, 0, 0], false, undefined, {
      traceBudget: 150,
    });
    expect(rc.state.traceBudget).toBe(150);
    expect(rc.state.uboU32[37]).toBe(150);

    // Clamps out-of-range budgets cleanly to [8, RC_MAX_TRACE_PER_FRAME].
    expect(setSparseRcTraceBudget(rc, 0)).toBe(8);
    expect(setSparseRcTraceBudget(rc, RC_MAX_TRACE_PER_FRAME + 999)).toBe(RC_MAX_TRACE_PER_FRAME);

    destroySparseRcResources(api, rc);
  });
});

describe('P0-05: No Indoor Wall-Edge SkyLight Leaking in Volumetric Fog, Translucent GI & OIT', () => {
  it('un-premultiplies froxel validity and derives coverage strictly from far-Z frustum fade', () => {
    const volFogWgsl = buildVolumeScatterTemporal3dWgsl();
    const volFogNoComments = volFogWgsl.replace(/\/\/[^\n]*/g, '');
    expect(volFogWgsl).toContain('let inv_valid = select(0.0, 1.0 / max(amb_valid.a, 1e-4)');
    expect(volFogWgsl).toContain('return DynamicGiVolumetricShSample(');
    expect(volFogWgsl).toContain('fade,\n  );');
    expect(volFogNoComments).not.toContain('amb_valid.a * fade');
    expect(volFogWgsl).toContain(
      'let has_dynamic_gi_gi = textureDimensions(t_dynamic_gi_translucency_gi0).z > 1u;',
    );

    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).toContain(
      'let inv_valid = select(0.0, 1.0 / max(amb.a, 1e-4), amb.a > 1e-4);',
    );
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).toContain('return vec4<f32>(irr, fade);');
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).not.toContain('saturate(amb.a * fade)');

    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain(
      'env_rad = mix(env_rad * _sky_vis, env_irr, _dynamic_gi_tr_gi.a * roughness * roughness);',
    );
    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain(
      'solid_rad = mix(solid_rad, base_hemi_irr, _dynamic_gi_tr_gi.a);',
    );
  });
});

describe('P0-15: DynamicGiUniforms Cloud Shadow + refl_extra.w Flag Bits + 200m Default', () => {
  it('packs refl_extra.w bits 0..6 and 4 vec4 cloud_shadow fields with preViewTranslation', () => {
    expect(DYNAMIC_GI_UNIFORM_FLOATS).toBe(236);
    expect(DYNAMIC_GI_UNIFORM_BYTES).toBe(944);
    expect(DYNAMIC_GI_DEFAULT_MAX_DISTANCE).toBe(200.0);
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('cloud_shadow_origin: vec4<f32>,');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('cloud_shadow_up: vec4<f32>,');

    const registry = new DynamicGiViewStateRegistry();
    const view = registry.acquire('main', 1);
    const sc = makeMatScratch();
    const lightingSnap = makeLightingSnap();
    const ubo = new Float32Array(DYNAMIC_GI_UNIFORM_FLOATS);
    const frameWithCloud = makeFakeFrame({
      textureId: 7 as TextureId,
      origin: [10, 500, -20],
      directionToLight: [0, 1, 0],
      right: [1, 0, 0],
      up: [0, 0, -1],
      extentMeters: 40000,
      depthMeters: 600000,
      strength: 0.85,
    });
    packDynamicGiUniforms(frameWithCloud, makePackState(), view, sc, lightingSnap, undefined, ubo);

    // Defaults at Epic (spDownsampleFactor=16): SAMPLE_SCENE_COLOR_AT_HIT(16) | DISTANT_SCREEN_TRACES(32) | USE_FULL_RES_HZB(64) = 112
    // (StochasticInterpolation defaults OFF on Epic/Cine <= 16 and ON on High >= 32; bits 0..2 are OR'd by RC/secondary callers).
    expect(DYNAMIC_GI_REFL_FLAG_RC_REFL).toBe(1);
    expect(ubo[211]).toBe(
      DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT |
        DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES |
        DYNAMIC_GI_REFL_FLAG_USE_FULL_RES_HZB,
    );
    // High tier (spDownsampleFactor=32) enables StochasticInterpolation by default.
    const highUbo = new Float32Array(DYNAMIC_GI_UNIFORM_FLOATS);
    packDynamicGiUniforms(
      frameWithCloud,
      makePackState({ spDownsampleFactor: 32 }),
      view,
      sc,
      lightingSnap,
      undefined,
      highUbo,
    );
    expect(highUbo[211]).toBe(
      DYNAMIC_GI_REFL_FLAG_STOCHASTIC_INTERPOLATION |
        DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT |
        DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES |
        DYNAMIC_GI_REFL_FLAG_USE_FULL_RES_HZB,
    );
    // Cloud shadow origin is already in translated-world space (no double + preViewTranslation).
    expect(ubo[220]).toBeCloseTo(10, 5);
    expect(ubo[221]).toBeCloseTo(500, 5);
    expect(ubo[222]).toBeCloseTo(-20, 5);
    expect(ubo[223]).toBeCloseTo(40000, 5);
    expect(ubo[224]).toBeCloseTo(0, 5);
    expect(ubo[225]).toBeCloseTo(1, 5);
    expect(ubo[226]).toBeCloseTo(0, 5);
    expect(ubo[227]).toBeCloseTo(600000, 5);
    expect(ubo[228]).toBeCloseTo(1, 5);
    expect(ubo[229]).toBeCloseTo(0, 5);
    expect(ubo[230]).toBeCloseTo(0, 5);
    expect(ubo[231]).toBeCloseTo(0.85, 5);
    expect(ubo[232]).toBeCloseTo(0, 5);
    expect(ubo[233]).toBeCloseTo(0, 5);
    expect(ubo[234]).toBeCloseTo(-1, 5);
    expect(ubo[235]).toBe(0);

    // Explicit flag overrides toggle bits 3..6 cleanly; missing cloudShadow zero-fills floats 220..235.
    packDynamicGiUniforms(
      makeFakeFrame(undefined),
      makePackState({
        reflectionsEnabled: false,
        stochasticInterpolation: false,
        sampleSceneColorAtHit: false,
        distantScreenTraces: false,
        useFullResHzb: true,
      }),
      view,
      sc,
      lightingSnap,
      undefined,
      ubo,
    );
    expect(ubo[211]).toBe(DYNAMIC_GI_REFL_FLAG_USE_FULL_RES_HZB);
    for (let i = 220; i < 236; i++) {
      expect(ubo[i]).toBe(0);
    }

    // Legacy 220-float buffer guard stays safe without throwing.
    const legacy = new Float32Array(220);
    packDynamicGiUniforms(
      frameWithCloud,
      makePackState({ reflectionsEnabled: false }),
      view,
      sc,
      lightingSnap,
      undefined,
      legacy,
    );
    expect(legacy[211]).toBe(
      DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT |
        DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES |
        DYNAMIC_GI_REFL_FLAG_USE_FULL_RES_HZB,
    );
    expect(DYNAMIC_GI_REFL_FLAG_SECONDARY).toBe(2);
    expect(DYNAMIC_GI_REFL_FLAG_SKIP_DENOISE).toBe(4);
    registry.disposeAll();
  });
});

describe('P0-17 & H01: Radiance Cache FinalRadianceAtlas Per-RC 1-Mip / 3-Mip Pyramid & ConeHalfAngle Sampling', () => {
  it('allocates 1-mip (border=1) by default for opaque ScreenProbe RC and 3-mip (border=4) for TV/IF RC', () => {
    expect(RC_FINAL_RAD_MIP_COUNT).toBe(3);
    expect(RC_FINAL_RAD_MAX_MIP).toBe(2);
    expect(RC_FINAL_RAD_BORDER).toBe(4);

    for (const octRes of [8, 16, 32] as const) {
      const dims1 = computeSparseRcAtlasDimensions(32, 8, 16, 24, octRes, 1);
      expect(dims1.finalRadW).toBe(32 * (octRes + 2));
      expect(dims1.finalRadH).toBe(8 * (octRes + 2));

      const dims3 = computeSparseRcAtlasDimensions(32, 8, 16, 24, octRes, 3);
      const expectedTile = octRes + 2 * RC_FINAL_RAD_BORDER;
      expect(expectedTile % 4).toBe(0);
      expect(dims3.finalRadW).toBe(32 * expectedTile);
      expect(dims3.finalRadH).toBe(8 * expectedTile);
      expect(dims3.occW).toBe(32 * (octRes + 2));
      expect(dims3.occH).toBe(8 * (octRes + 2));
      // Mip 2 inner probe tile stays >= 2x2 texels even at octRes = 8.
      expect(octRes / 4).toBeGreaterThanOrEqual(2);
    }

    const { api, createdTexDescs } = createFakeAssetApi();
    // Default opaque ScreenProbe RC uses numMipmaps = 1 (border = 1, finalOctRes = octRes + 2).
    const rc1 = createSparseRcResources(api, 'dynamic-gi.rc1', 256, 100, {
      probeResolution: 16,
    }).unwrap();
    const finalRadDesc1 = createdTexDescs.get(rc1.textures.finalRad as number);
    expect(finalRadDesc1?.mipLevelCount).toBe(1);
    expect(finalRadDesc1?.width).toBe(rc1.state.poolW * 18);
    packAndUploadSparseRcUniforms(api, rc1, [0, 0, 0], true);
    expect(rc1.state.uboF32[45]).toBe(18); // finalOctRes = 16 + 2
    expect(rc1.state.uboF32[46]).toBe(18); // occBorderRes = 16 + 2
    expect((rc1.state.uboU32[51] >>> 16) & 0xf).toBe(0);

    // Dynamic switch 1-mip -> 3-mip reallocates finalRad cleanly to border = 4, mipLevelCount = 3.
    const oldFinalRad = rc1.textures.finalRad;
    expect(ensureSparseRcProbeResolution(api, 'dynamic-gi.rc1', rc1, 16, 3).unwrap()).toBe(true);
    expect(rc1.textures.finalRad).not.toBe(oldFinalRad);
    expect(createdTexDescs.get(rc1.textures.finalRad as number)?.mipLevelCount).toBe(3);
    expect(createdTexDescs.get(rc1.textures.finalRad as number)?.width).toBe(rc1.state.poolW * 24);
    packAndUploadSparseRcUniforms(api, rc1, [0, 0, 0], true);
    expect(rc1.state.uboF32[45]).toBe(24);
    expect((rc1.state.uboU32[51] >>> 16) & 0xf).toBe(RC_FINAL_RAD_MAX_MIP);
    destroySparseRcResources(api, rc1);

    // Explicit 3-mip RC (Irradiance-Field / TV RC).
    const rc3 = createSparseRcResources(api, 'dynamic-gi.rc3', 256, 100, {
      probeResolution: 16,
      numMipmaps: 3,
    }).unwrap();
    const finalRadDesc = createdTexDescs.get(rc3.textures.finalRad as number);
    expect(finalRadDesc?.mipLevelCount).toBe(RC_FINAL_RAD_MIP_COUNT);
    const occDesc = createdTexDescs.get(rc3.textures.occ as number);
    expect(occDesc?.mipLevelCount).toBeUndefined();

    packAndUploadSparseRcUniforms(api, rc3, [0, 0, 0], true);
    expect(rc3.state.uboF32[45]).toBe(24); // finalOctRes = 16 + 8
    expect(rc3.state.uboF32[46]).toBe(18); // occBorderRes = 16 + 2
    expect((rc3.state.uboU32[51] >>> 16) & 0xf).toBe(RC_FINAL_RAD_MAX_MIP);
    destroySparseRcResources(api, rc3);
  });

  it('binds mips 0/1/2 on 3-mip rc-finalize and dummy storage tex on slots 7/8 for 1-mip rc-finalize', () => {
    const { api } = createFakeAssetApi();
    const rc = createSparseRcResources(api, 'dynamic-gi.rc', 256, 100, {
      probeResolution: 16,
      numMipmaps: 3,
    }).unwrap();
    const createdViews: { readonly baseMipLevel?: number; readonly mipLevelCount?: number }[] = [];
    const computePasses: {
      readonly name: string;
      readonly textureWrites?: readonly unknown[];
      readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
    }[] = [];

    let nextHandle = 1;
    const fakeBuilder = {
      importBuffer: (name: string) => ok({ kind: 'graph-buffer', id: nextHandle++, name }),
      importTexture: (name: string, desc: { readonly format: string }) =>
        ok({ kind: 'graph-texture', id: nextHandle++, name, format: desc.format }),
      view: (
        tex: KernelGraphTextureHandle,
        sub: { readonly baseMipLevel?: number; readonly mipLevelCount?: number },
      ): KernelGraphTextureViewHandle => {
        createdViews.push(sub);
        return { kind: 'graph-texture-view', texture: tex, ...sub } as KernelGraphTextureViewHandle;
      },
      addComputePass: (
        name: string,
        desc: {
          readonly textureWrites?: readonly unknown[];
          readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
        },
      ) => {
        computePasses.push({ name, textureWrites: desc.textureWrites, prepare: desc.prepare });
        return ok(undefined);
      },
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

    const handles = importSparseRcHandles(fakeBuilder, 'dynamic-gi.rc', rc).unwrap();
    const fakeTexHandle = {
      kind: 'graph-texture',
      id: 999,
      name: 'fake',
      format: 'rgba16float',
    } as unknown as KernelGraphTextureHandle;
    const ctx: SparseRcPassContext = {
      name: 'dynamic-gi.rc',
      rc,
      h: handles,
      depthView: fakeTexHandle as unknown as KernelGraphTextureViewHandle,
      gbufNormal: fakeTexHandle,
      getDynamicGiUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      getWlgBufferId: () => 50 as BufferId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      bindLightMods: () => {},
    };
    expect(addSparseRcGraphPasses(fakeBuilder, ctx).ok).toBe(true);

    expect(createdViews).toEqual([
      { baseMipLevel: 0, mipLevelCount: 1 },
      { baseMipLevel: 1, mipLevelCount: 1 },
      { baseMipLevel: 2, mipLevelCount: 1 },
    ]);
    const finPass = computePasses.find((p) => p.name === 'dynamic-gi.rc.rc-finalize');
    expect(finPass).toBeDefined();
    expect(finPass?.textureWrites?.length).toBe(6);

    const boundTexSlots: {
      readonly slot: number;
      readonly mip?: number;
      readonly name?: string;
    }[] = [];
    const fakeBg = {
      bindBuffer: () => {},
      finish: () => 1 as BindingSetId,
    } as unknown as BindingSetBuilder;
    finPass?.prepare?.(makeFakeFrame(), {
      beginBindingSet: () => fakeBg,
      bindTexture: (
        _b: BindingSetBuilder,
        slot: number,
        ref: { readonly baseMipLevel?: number; readonly name?: string },
      ) => {
        boundTexSlots.push({ slot, mip: ref.baseMipLevel, name: ref.name });
      },
    });
    expect(boundTexSlots).toContainEqual({ slot: 4, mip: 0, name: undefined });
    expect(boundTexSlots).toContainEqual({ slot: 7, mip: 1, name: undefined });
    expect(boundTexSlots).toContainEqual({ slot: 8, mip: 2, name: undefined });

    // Switch to 1-mip mode -> slots 7 and 8 bind the 1x1 storage dummy texture instead of mip 1/2 views.
    expect(ensureSparseRcProbeResolution(api, 'dynamic-gi.rc', rc, 16, 1).unwrap()).toBe(true);
    boundTexSlots.length = 0;
    finPass?.prepare?.(makeFakeFrame(), {
      beginBindingSet: () => fakeBg,
      bindTexture: (
        _b: BindingSetBuilder,
        slot: number,
        ref: { readonly baseMipLevel?: number; readonly name?: string },
      ) => {
        boundTexSlots.push({ slot, mip: ref.baseMipLevel, name: ref.name });
      },
    });
    expect(boundTexSlots).toContainEqual({ slot: 4, mip: 0, name: undefined });
    expect(boundTexSlots).toContainEqual({
      slot: 7,
      mip: undefined,
      name: 'dynamic-gi.rc.rc-dummy-final-rad-mip',
    });
    expect(boundTexSlots).toContainEqual({
      slot: 8,
      mip: undefined,
      name: 'dynamic-gi.rc.rc-dummy-final-rad-mip',
    });
    destroySparseRcResources(api, rc);
  });

  it('computes ConeHalfAngle mip level and exposes cone-filtered RC samplers', () => {
    const computeConeMip = (coneHalfAngle: number, octRes: number, maxMip: number): number => {
      if (coneHalfAngle <= 0 || maxMip <= 0) return 0;
      const numTexels = Math.sqrt(Math.max(1 - Math.cos(coneHalfAngle), 0)) * octRes;
      return Math.max(0, Math.min(Math.log2(Math.max(numTexels, 1e-4)), maxMip));
    };
    // Sharp cone -> mip 0; TV 3x3 oct cone (~0.65 rad) -> mip 2 at octRes 8/16/32.
    expect(computeConeMip(0, 16, 2)).toBe(0);
    expect(computeConeMip(0.65, 8, 2)).toBeCloseTo(1.853, 2);
    expect(computeConeMip(0.65, 16, 2)).toBe(2);
    // Rough reflections: atan(roughness^2 * 3.0) increases mip smoothly with roughness.
    const mipLowRough = computeConeMip(Math.atan(0.15 * 0.15 * 3.0), 16, 2);
    const mipHighRough = computeConeMip(Math.atan(0.5 * 0.5 * 3.0), 16, 2);
    expect(mipLowRough).toBeLessThan(mipHighRough);
    expect(mipHighRough).toBeGreaterThan(1.5);

    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain(
      'fn rc_compute_cone_mip_level(cone_half_angle: f32)',
    );
    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain('fn sample_rc_probe_radiance_cone(');
    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain('fn rc_sample_radiance_for_reflection_rough(');
  });

  it('validates all modified RC, Translucency, VolFog, OIT, and DynamicGi WGSL shaders via Naga', async () => {
    const { parse, validate } = await import('../../../../../shader-compiler/src/naga/index');
    const pbrWithDynamicGiTv = buildKernel4BglPbrWgsl({
      forwardExtras: true,
      dynamicGiTranslucencyGi: true,
    });
    const shaders: readonly (readonly [string, string])[] = [
      ['volume-scatter-temporal-3d', buildVolumeScatterTemporal3dWgsl()],
      ['pbr-4bgl-dynamic-gi-tv-gi', pbrWithDynamicGiTv],
      ['pbr-4bgl-oit', WGSL_KERNEL_4BGL_PBR_OIT],
      ['dynamic-gi-rc-finalize', WGSL_DYNAMIC_GI_RC_FINALIZE],
      ['dynamic-gi-rc-filter', WGSL_DYNAMIC_GI_RC_FILTER],
      ['dynamic-gi-tv-trace-hwrt', WGSL_DYNAMIC_GI_TV_TRACE_HWRT],
      ['dynamic-gi-gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
      ['dynamic-gi-sp-gather', WGSL_DYNAMIC_GI_SP_GATHER],
      ['dynamic-gi-refl-trace-v2', WGSL_DYNAMIC_GI_REFL_TRACE_V2],
    ];
    for (const [label, src] of shaders) {
      expect(src, `${label} unresolved template`).not.toContain('__FX_TPL_');
      const parsed = await parse(src);
      expect(parsed.ok, `${label} parse failed: ${parsed.ok ? '' : parsed.error.message}`).toBe(
        true,
      );
      const mod = parsed.unwrap();
      const validated = await validate(mod);
      expect(
        validated.ok,
        `${label} validate failed: ${validated.ok ? '' : validated.error.message}`,
      ).toBe(true);
      if (validated.ok) validated.unwrap().free();
    }
  });
});

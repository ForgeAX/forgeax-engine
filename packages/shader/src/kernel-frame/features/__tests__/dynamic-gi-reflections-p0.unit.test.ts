import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DYNAMIC_GI_GGX_VNDF_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RT_CUSTOM_HIT_SHARED_WGSL,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_RC_FINALIZE,
  WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES,
  WGSL_DYNAMIC_GI_REFL_DENOISE,
  WGSL_DYNAMIC_GI_REFL_RESOLVE,
  WGSL_DYNAMIC_GI_REFL_SPATIAL,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_SP_TRACE_HWRT,
} from '../../../kernel/dynamic-gi-wgsl.js';
import { PIPELINE_WGSL_ASSETS } from '../../../kernel/pipeline-wgsl-assets.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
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
import {
  buildCustomRtHitEvalWgsl,
  buildDynamicGiCustomHitShadeWgsl,
  createCustomHitBuffers,
  DYNAMIC_GI_CUSTOM_EVAL_SURFACE_STRIDE_BYTES,
  DYNAMIC_GI_CUSTOM_HIT_CLEAR_WGSL,
  DYNAMIC_GI_CUSTOM_HIT_RESERVE_WGSL,
  DYNAMIC_GI_CUSTOM_HIT_SCATTER_WGSL,
  registerCustomHitShaders,
} from '../dynamic-gi-custom-hit.js';
import {
  addDynamicGiReflHwrtAndPbrHitPasses,
  addDynamicGiTiledReflectionPasses,
  computeReflTileCounts,
  computeReflTraceExtent,
  createDynamicGiReflPbrHitBuffers,
  createDynamicGiReflTileBuffers,
  DYNAMIC_GI_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES,
  DYNAMIC_GI_REFL_PBR_HIT_NUM_BUCKETS,
  type DynamicGiReflectionDownsampleFactor,
  destroyDynamicGiReflPbrHitBuffers,
  destroyDynamicGiReflPbrHitShaders,
  destroyDynamicGiReflTileBuffers,
  destroyDynamicGiReflTileShaders,
  ensureDynamicGiReflPbrHitBuffers,
  ensureDynamicGiReflTileBuffers,
  importDynamicGiReflPbrHitHandles,
  importDynamicGiReflTileHandles,
  registerDynamicGiReflPbrHitShaders,
  registerDynamicGiReflTileShaders,
  WGSL_DYNAMIC_GI_REFL_CLEAR_EMPTY_TILES,
  WGSL_DYNAMIC_GI_REFL_CLEAR_TRACE_TILES,
  WGSL_DYNAMIC_GI_REFL_FF_CLEAR,
  WGSL_DYNAMIC_GI_REFL_FF_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_REFL_PBR_HIT_CLEAR,
  WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT,
  WGSL_DYNAMIC_GI_REFL_PBR_HIT_SCATTER,
  WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL,
} from '../dynamic-gi-reflection-passes.js';
import {
  addDynamicGiSecondaryReflPasses,
  addDynamicGiTranslucencyRcMarkPass,
  WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC,
  WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL,
} from '../dynamic-gi-secondary-reflections.js';
import {
  DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES,
  DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT,
  DYNAMIC_GI_UNIFORM_BYTES,
} from '../dynamic-gi-uniforms.js';

function makeStubAssets(): {
  readonly assets: KernelAssetApi;
  readonly destroyedBuffers: BufferId[];
  readonly destroyedShaders: ShaderProgramId[];
  readonly createdBuffers: {
    readonly id: BufferId;
    readonly size: number;
    readonly label?: string;
  }[];
} {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  let nextSamp = 2000;
  const destroyedBuffers: BufferId[] = [];
  const destroyedShaders: ShaderProgramId[] = [];
  const createdBuffers: {
    readonly id: BufferId;
    readonly size: number;
    readonly label?: string;
  }[] = [];
  const assets = {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => {},
    createBuffer: (desc?: { readonly size?: number; readonly label?: string }) => {
      const id = nextBuf++ as BufferId;
      createdBuffers.push({
        id,
        size: desc?.size ?? 0,
        ...(desc?.label ? { label: desc.label } : {}),
      });
      return ok(id);
    },
    destroyBuffer: (id: BufferId) => {
      destroyedBuffers.push(id);
    },
    writeBuffer: () => {},
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: (id: ShaderProgramId) => {
      destroyedShaders.push(id);
    },
    createSampler: () => ok(nextSamp++ as SamplerId),
    destroySampler: () => {},
  } as unknown as KernelAssetApi;
  return { assets, destroyedBuffers, destroyedShaders, createdBuffers };
}

function makeRecordingBuilder() {
  let nextHandle = 1;
  const computePasses: {
    readonly name: string;
    readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
    readonly bufferReads?: readonly KernelGraphBufferHandle[] | undefined;
    readonly bufferWrites?: readonly KernelGraphBufferHandle[] | undefined;
    readonly prepare?: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
    readonly encode?: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
  }[] = [];
  const builder = {
    createTexture: (name: string, desc: { readonly format: string }) =>
      ok({ id: nextHandle++, name, format: desc.format } as unknown as KernelGraphTextureHandle),
    importTexture: (name: string, desc: { readonly format: string }) =>
      ok({ id: nextHandle++, name, format: desc.format } as unknown as KernelGraphTextureHandle),
    importBuffer: (name: string) =>
      ok({ id: nextHandle++, name } as unknown as KernelGraphBufferHandle),
    view: (tex: KernelGraphTextureHandle) => tex as unknown as KernelGraphTextureViewHandle,
    addComputePass: (
      name: string,
      spec: {
        readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
        readonly bufferReads?: readonly KernelGraphBufferHandle[] | undefined;
        readonly bufferWrites?: readonly KernelGraphBufferHandle[] | undefined;
        readonly prepare?: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
        readonly encode?: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
      },
    ) => {
      computePasses.push({
        name,
        when: spec.when,
        bufferReads: spec.bufferReads,
        bufferWrites: spec.bufferWrites,
        prepare: spec.prepare,
        encode: spec.encode,
      });
      return ok(undefined);
    },
    addCopyTexturePass: () => ok(undefined),
    addRasterPass: () => ok(undefined),
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  return { builder, computePasses };
}

function makeStubPrepareRes() {
  let nextBg = 1;
  const boundByBg = new Map<number, Map<number, string>>();
  const makeBuilder = (slots: Map<number, string>): BindingSetBuilder => {
    const b = {
      bindUniformSlice: (slot: number) => slots.set(slot, 'ubo'),
      bindBuffer: (slot: number, id: BufferId) => slots.set(slot, `buf:${id}`),
      bindSampler: (slot: number, id: SamplerId) => slots.set(slot, `samp:${id}`),
      bindTextureView: (slot: number, id: TextureId) => slots.set(slot, `texView:${id}`),
      bindMaterialSlot: (slot: number) => slots.set(slot, 'matSlot'),
      bindSceneScMeshCards: (slot: number) => slots.set(slot, 'scMeshCards'),
      bindSceneScCards: (slot: number) => slots.set(slot, 'scCards'),
      bindSceneScPageTable: (slot: number) => slots.set(slot, 'scPageTable'),
      bindSceneScDepthAtlas: (slot: number) => slots.set(slot, 'scDepth'),
      bindSceneScFinalAtlas: (slot: number) => slots.set(slot, 'scFinal'),
      bindSceneScIndirectAtlas: (slot: number) => slots.set(slot, 'scIndirect'),
      bindSceneScFeedbackRaw: (slot: number) => slots.set(slot, 'scFeedback'),
      bindSceneFarFieldTlas: (slot: number) => slots.set(slot, 'ffTlas'),
      bindSceneFarFieldRtInstances: (slot: number) => slots.set(slot, 'ffInst'),
      finish: () => {
        const id = nextBg++;
        boundByBg.set(id, slots);
        return id as BindingSetId;
      },
    } as unknown as BindingSetBuilder;
    return b;
  };
  const res = {
    beginBindingSet: () => makeBuilder(new Map<number, string>()),
    bindTexture: (b: BindingSetBuilder, slot: number, h: KernelGraphTextureHandle) => {
      b.bindTextureView(slot, (h as unknown as { id: number }).id as TextureId);
    },
    bindSceneTlas: (b: BindingSetBuilder, slot: number) => b.bindBuffer(slot, 9001 as BufferId, 0),
    bindSceneRtInstances: (b: BindingSetBuilder, slot: number) =>
      b.bindBuffer(slot, 9002 as BufferId, 0),
    bindSceneRtTriangles: (b: BindingSetBuilder, slot: number) =>
      b.bindBuffer(slot, 9003 as BufferId, 0),
    bindSceneRtTexTable: (b: BindingSetBuilder, slot: number) =>
      b.bindBuffer(slot, 9004 as BufferId, 0),
    bindSceneLights: (b: BindingSetBuilder, slot: number) =>
      b.bindBuffer(slot, 9005 as BufferId, 0),
    bindSceneLightTree: (b: BindingSetBuilder, slot: number) =>
      b.bindBuffer(slot, 9006 as BufferId, 0),
    writeUniform: () => ({ offset: 0, length: 16 }),
  };
  return { res, boundByBg };
}

function countWgslBindings(wgsl: string): number {
  const slots = new Set<number>();
  for (const m of wgsl.matchAll(/@group\(0\)\s*@binding\((\d+)\)/g)) {
    slots.add(Number(m[1]));
  }
  return slots.size;
}

describe('P0-4: refl-trace-hwrt want_sc LightingMode parity', () => {
  it('always evaluates Surface Cache in surface-cache mode and removes bogus path_rough >= 0.4 cutoff', () => {
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain('!may_recurse');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain('path_rough >= 0.4');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('(lighting_mode == 0u) ||');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      '(lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE))',
    );
    // Surface-cache mode must never spawn recursive reflection bounces (FRecursiveReflectionTraces = false).
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('(lighting_mode != 0u) &&');
    // Custom hit enqueue packs bounce + quantized path_rough into upper 16 bits of meta0.w.
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('((bounce & 0xffu) << 16u)');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      '((u32(saturate(path_rough) * 255.0 + 0.5) & 0xffu) << 24u)',
    );
  });
});

describe('P0-6: Custom Surface Hit Lighting Parity (Fog, ClearCoat/Anisotropy/GeomNormal, Bounce-2, Secondary Refl)', () => {
  it('extends RtEvalSurface to 80 bytes with clearcoat_aniso + geometry_normal and keeps auto-BGL <= 32', () => {
    expect(DYNAMIC_GI_CUSTOM_EVAL_SURFACE_STRIDE_BYTES).toBe(80);
    expect(RT_CUSTOM_HIT_SHARED_WGSL).toContain('clearcoat_aniso: vec4<f32>,');

    const sampleHelper = /* wgsl */ `
struct SurfaceInput {
  positionOS: vec3<f32>,
  positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>,
  normalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirWS: vec3<f32>,
  uv0: vec2<f32>, uv1: vec2<f32>, uv2: vec2<f32>, uv3: vec2<f32>,
  uv4: vec2<f32>, uv5: vec2<f32>, uv6: vec2<f32>, uv7: vec2<f32>,
  color: vec4<f32>,
  frontFacing: bool,
  uv0Footprint: vec4<f32>, uv1Footprint: vec4<f32>,
  objectToWorld: mat3x3<f32>,
  frameTime: f32,
  materialTextureMipBias: f32,
  instanceRandom: f32,
  instanceColor: vec3<f32>,
  instanceCustomDataCount: u32,
  instanceCustomDataOffset: u32,
};
struct SurfaceOutput {
  baseColor: vec3<f32>, alpha: f32, metallic: f32, roughness: f32,
  emissive: vec3<f32>, occlusion: f32, normalWS: vec3<f32>,
};
fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput {
  return SurfaceOutput(vec3<f32>(0.5), 1.0, 0.2, 0.15, vec3<f32>(0.0), 1.0, in.normalWS);
}
`;
    const evalWgsl = buildCustomRtHitEvalWgsl({
      helperWgsl: sampleHelper,
      extraVec4Count: 1,
      hasFinishSurface: false,
    });
    expect(evalWgsl).toBeDefined();
    if (evalWgsl === undefined) return;
    expect(countWgslBindings(evalWgsl)).toBeLessThanOrEqual(32);
    expect(evalWgsl).toContain('let cc_factor = saturate(u_mat.physical0.x);');
    expect(evalWgsl).toContain('let out_aniso = clamp(u_mat.physical2.x, -1.0, 1.0);');
    expect(evalWgsl).toContain('pack2x16snorm(oct_encode(face_wn))');
    expect(evalWgsl).toContain('vec4<f32>(out_cc, out_aniso, out_aniso_rot)');
  });

  it('applies fog, real ClearCoat/Anisotropy/geometry_normal, and bounce-2 continuation in custom hit refl shader', () => {
    const shadeRefl = buildDynamicGiCustomHitShadeWgsl('refl');
    expect(shadeRefl).toContain('dynamic_gi_get_fog_on_luminance(');
    expect(shadeRefl).toContain('let geom_n = oct_unpack_snorm2x16(ev.normal_flags.w);');
    expect(shadeRefl).toContain(
      'let cc_val = vec2<f32>(saturate(ev.clearcoat_aniso.x), clamp(ev.clearcoat_aniso.y, 0.04, 1.0));',
    );
    expect(shadeRefl).toContain('let aniso_val = clamp(ev.clearcoat_aniso.z, -1.0, 1.0);');
    expect(shadeRefl).toContain('rt_eval_ggx_spec_aniso(');
    expect(shadeRefl).not.toContain('vec2<f32>(0.0),\n      mc_idx,');
    // Bounce-2 continuation for glossy custom hits (: reflections pass 0.0 min SC trace dist)
    expect(shadeRefl).toContain('sample_ggx_vndf(');
    expect(shadeRefl).toContain('rt_trace_primary_masked(b2_origin, next_rd');
    expect(shadeRefl).toContain('dynamic_gi_eval_surface_cache_fast_core(b2_inst');
    expect(shadeRefl).not.toContain('dynamic_gi_eval_surface_cache_fast_dist(b2_inst');
    expect(shadeRefl).toContain('rt_trace_far_field_continuation(');
    expect(shadeRefl).toContain(
      'dynamic_gi_sample_sky(next_rd, 0.0, t_sky_env, s_lin, u_dynamic_gi)',
    );
  });

  it('wires optional customHit passes into secondary reflections (SLW & Front-Layer) with zero cost when absent', () => {
    const { assets } = makeStubAssets();
    const customBufsRes = createCustomHitBuffers(assets, 'sec');
    expect(customBufsRes.ok).toBe(true);
    if (!customBufsRes.ok) return;
    const customShRes = registerCustomHitShaders(assets, 'sec');
    expect(customShRes.ok).toBe(true);
    if (!customShRes.ok) return;

    const { builder, computePasses } = makeRecordingBuilder();
    const mkTex = (name: string) =>
      ({
        id: Math.floor(Math.random() * 1000) + 10,
        name,
        format: 'rgba16float',
      }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (name: string) =>
      ({ id: Math.floor(Math.random() * 1000) + 10, name }) as unknown as KernelGraphBufferHandle;
    const mainDepth = {
      id: 99,
      name: 'depth',
      format: 'depth32float',
    } as unknown as KernelGraphTextureHandle;

    const res = addDynamicGiSecondaryReflPasses(
      builder,
      {
        name: 'dynamic-gi',
        assets,
        isReflActive: () => true,
        getUbo: () => ({ offset: 0, length: 848 }),
        getHalfGroups: () => [8, 6],
        getFullGroups: () => [16, 12],
        shaders: {
          reflTrace: 1 as ShaderProgramId,
          spSetupIndirect: 2 as ShaderProgramId,
          reflTraceHwrt: 3 as ShaderProgramId,
          reflResolve: 4 as ShaderProgramId,
          reflDenoise: 5 as ShaderProgramId,
          reflSpatial: 6 as ShaderProgramId,
          clearReflCtrl: 7 as ShaderProgramId,
          linearSampler: 8 as SamplerId,
          repeatSampler: 9 as SamplerId,
        },
        handles: {
          hzb: mkTex('hzb'),
          srcColor: mkTex('src'),
          gbufDiffuse: mkTex('diff'),
          giRead: mkTex('gi'),
          giGeomRead: mkTex('geom'),
          sceneVelocity: mkTex('vel'),
          dummyReflRead: mkTex('dummy'),
          rcFinalIrr: mkTex('rcIrr'),
          rcOcc: mkTex('rcOcc'),
          rcUbo: mkBuf('rcUbo'),
          rcIndir: mkBuf('rcIndir'),
          rcMeta: mkBuf('rcMeta'),
          scUpdateCtx: mkBuf('scCtx'),
          wlgBuf: mkBuf('wlg'),
          reflCtrl: mkBuf('reflCtrl'),
          reflHwrtRays: mkBuf('reflRays'),
          reflIndirectArgs: mkBuf('reflInd'),
        },
        acquireHistory: () => undefined,
        getDummyReflTextures: () => ({ read: 1 as TextureId, write: 2 as TextureId }),
        getBuffers: () => ({
          rcUbo: 1 as BufferId,
          rcIndir: 2 as BufferId,
          rcMeta: 3 as BufferId,
          wlg: 4 as BufferId,
          reflCtrl: 5 as BufferId,
          reflHwrtRays: 6 as BufferId,
          reflIndirectArgs: 7 as BufferId,
          dummyCustomCtrl: customBufsRes.value.dummyCtrl,
          dummyCustomHits: customBufsRes.value.dummyHits,
        }),
        bindLightMods: () => {},
        getPrepassShader: () => 10 as ShaderProgramId,
        customHit: {
          isEnabled: () => true,
          getShaders: () => customShRes.value,
          bufs: customBufsRes.value,
          graphBufs: {
            ctrl: mkBuf('chCtrl'),
            hits: mkBuf('chHits'),
            evalSurfaces: mkBuf('chEval'),
            shadeIndirect: mkBuf('chShade'),
          },
        },
      },
      'slw',
      mainDepth,
      [2800, 2900],
    );
    expect(res.ok).toBe(true);
    const names = computePasses.map((p) => p.name);
    const clearIdx = names.indexOf('dynamic-gi.slw.refl.custom-hit-clear');
    const hwrtIdx = names.indexOf('dynamic-gi.slw.refl-trace-hwrt');
    const shadeIdx = names.indexOf('dynamic-gi.slw.refl.custom-hit-shade');
    const resolveIdx = names.indexOf('dynamic-gi.slw.refl-resolve');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(hwrtIdx).toBeGreaterThan(clearIdx);
    expect(shadeIdx).toBeGreaterThan(hwrtIdx);
    expect(resolveIdx).toBeGreaterThan(shadeIdx);

    // Zero overhead gating when no customHitEvalMaterials exist on frame.
    const clearPass = computePasses[clearIdx];
    expect(clearPass?.when?.({} as KernelStandardPipelineFrame)).toBe(false);
    expect(
      clearPass?.when?.({
        customHitEvalMaterials: [
          { materialId: 1, evalShaderId: 42 as ShaderProgramId, extraBindings: [] },
        ],
      } as unknown as KernelStandardPipelineFrame),
    ).toBe(true);
  });
});

describe('P0-8: 1x1 / 2x2 Reflections, 8x8 Tile Classification Indirect Dispatch, and Upgraded SS Trace', () => {
  it('computes exact trace extents and tile counts for 1x1 full-res and 2x2 half-res', () => {
    expect(computeReflTraceExtent(1920, 1080, 1)).toEqual({
      traceW: 1920,
      traceH: 1080,
      maxReflRays: 1920 * 1080,
    });
    expect(computeReflTraceExtent(1920, 1080, 2)).toEqual({
      traceW: 960,
      traceH: 540,
      maxReflRays: 960 * 540,
    });
    expect(computeReflTileCounts(1920, 1080)).toEqual({
      resolveTilesX: 240,
      resolveTilesY: 135,
      traceTiles2x2X: 120,
      traceTiles2x2Y: 68,
    });
  });

  it('prevents 1x1 ray truncation in setup-indirect and supports 1x1 mirror skip + PrevSceneColor + vignette', () => {
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain(
      'let explicit_cap = atomicLoad(&sp_ctrl[2]);',
    );
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain('fn cs_main_refl()');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('atomicStore(&refl_ctrl[2], max_rays);');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'dynamic_gi_compute_hit_vignette_from_screen_pos(',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('let ss_dist = min(max_dist, 64.0);');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'trace_screen_space_hzb_ex(origin, rd, ss_dist, u_rnd.z, 40, 0.0',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('var t_prev_scene_color: texture_2d<f32>;');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('fn cs_main_tiled(');
    expect(WGSL_DYNAMIC_GI_REFL_RESOLVE).toContain('if (is_full_res)');
    expect(WGSL_DYNAMIC_GI_REFL_RESOLVE).toContain('if (roughness <= 0.05)');
    expect(WGSL_DYNAMIC_GI_REFL_RESOLVE).toContain('fn cs_main_tiled(');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('fn cs_main_tiled(');
    expect(WGSL_DYNAMIC_GI_REFL_SPATIAL).toContain(
      'let is_full_res_mirror = (downsample_factor == 1u) && (roughness <= 0.05);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_SPATIAL).toContain('fn cs_main_tiled(');
    expect(WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES).toContain('fn cs_init_indirect()');
    expect(WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES).toContain('fn cs_classify_tiles(');
    expect(WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES).toContain('fn cs_classify_trace_tiles_2x2(');
  });

  it('wires full tile-classified indirect reflection graph and toggles 2x2 trace-tile pass dynamically', () => {
    const { assets, destroyedBuffers, destroyedShaders } = makeStubAssets();
    const shRes = registerDynamicGiReflTileShaders(assets, 'dynamic-gi');
    expect(shRes.ok).toBe(true);
    if (!shRes.ok) return;

    const tileBufs = createDynamicGiReflTileBuffers();
    expect(ensureDynamicGiReflTileBuffers(assets, 'dynamic-gi', tileBufs, 1280, 720)).toBe(true);
    // Re-calling at same dims is a no-op.
    const prevActiveBuf = tileBufs.activeTiles;
    expect(ensureDynamicGiReflTileBuffers(assets, 'dynamic-gi', tileBufs, 1280, 720)).toBe(true);
    expect(tileBufs.activeTiles).toBe(prevActiveBuf);

    const { builder, computePasses } = makeRecordingBuilder();
    const tghRes = importDynamicGiReflTileHandles(
      builder,
      'dynamic-gi',
      () => {},
      tileBufs,
      1 as BufferId,
    );
    expect(tghRes.ok).toBe(true);
    if (!tghRes.ok) return;

    const chBufsRes = createCustomHitBuffers(assets, 'dynamic-gi');
    expect(chBufsRes.ok).toBe(true);
    if (!chBufsRes.ok) return;

    let ds: DynamicGiReflectionDownsampleFactor = 1;
    const mkTex = (name: string) =>
      ({
        id: Math.floor(Math.random() * 1000) + 10,
        name,
        format: 'rgba16float',
      }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (name: string) =>
      ({ id: Math.floor(Math.random() * 1000) + 10, name }) as unknown as KernelGraphBufferHandle;

    const addRes = addDynamicGiTiledReflectionPasses(builder, {
      name: 'dynamic-gi',
      isReflActive: () => true,
      getDownsampleFactor: () => ds,
      isCustomHitActive: () => false,
      getRenderDims: () => ({ rw: 1280, rh: 720 }),
      getUbo: () => ({ offset: 0, length: 848 }),
      tileShaders: shRes.value,
      reflTraceHwrtShader: 500 as ShaderProgramId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      tileBufs,
      tileGraphBufs: tghRes.value,
      handles: {
        depthView: mkTex('depth') as unknown as KernelGraphTextureViewHandle,
        hzb: mkTex('hzb'),
        gbufNormal: mkTex('normal'),
        gbufMetalRough: mkTex('mr'),
        gbufDiffuse: mkTex('diff'),
        shadingAux: mkTex('aux'),
        srcColor: mkTex('src'),
        prevSceneColor: mkTex('prevSc'),
        giRead: mkTex('gi'),
        giGeomRead: mkTex('geom'),
        sceneVelocity: mkTex('vel'),
        dummyReflRead: mkTex('dummy'),
        rcFinalIrr: mkTex('rcIrr'),
        rcOcc: mkTex('rcOcc'),
        reflRaw: mkTex('reflRaw'),
        reflRay: mkTex('reflRay'),
        reflResolved: mkTex('reflResolved'),
        reflHistRead: mkTex('reflHistR'),
        reflHistWrite: mkTex('reflHistW'),
        reflMetaRead: mkTex('reflMetaR'),
        reflMetaWrite: mkTex('reflMetaW'),
        reflFilt: mkTex('reflFilt'),
        rcUbo: mkBuf('rcUbo'),
        rcIndir: mkBuf('rcIndir'),
        rcMeta: mkBuf('rcMeta'),
        scUpdateCtx: mkBuf('scCtx'),
        wlgBuf: mkBuf('wlg'),
        reflCtrl: mkBuf('reflCtrl'),
        reflHwrtRays: mkBuf('reflRays'),
        reflIndirectArgs: mkBuf('reflInd'),
        customHit: {
          ctrl: mkBuf('chCtrl'),
          hits: mkBuf('chHits'),
          evalSurfaces: mkBuf('chEval'),
          shadeIndirect: mkBuf('chShade'),
        },
      },
      getBuffers: () => ({
        rcUbo: 1 as BufferId,
        rcIndir: 2 as BufferId,
        rcMeta: 3 as BufferId,
        wlg: 4 as BufferId,
        reflCtrl: 5 as BufferId,
        reflHwrtRays: 6 as BufferId,
        reflIndirectArgs: 7 as BufferId,
        customHitBufs: chBufsRes.value,
      }),
      bindLightMods: () => {},
    });
    expect(addRes.ok).toBe(true);

    const names = computePasses.map((p) => p.name);
    expect(names).toEqual([
      'dynamic-gi.refl-tile-init',
      'dynamic-gi.refl-classify-tiles',
      'dynamic-gi.refl-classify-trace-tiles-2x2',
      'dynamic-gi.refl-clear-unused-trace-tiles',
      'dynamic-gi.refl-trace',
      'dynamic-gi.refl-setup-indirect',
      'dynamic-gi.refl-ff-clear',
      'dynamic-gi.refl-trace-hwrt',
      'dynamic-gi.refl-ff-setup-indirect',
      'dynamic-gi.refl-trace-far-field',
      'dynamic-gi.refl-clear-empty-tiles',
      'dynamic-gi.refl-resolve',
      'dynamic-gi.refl-denoise',
      'dynamic-gi.refl-spatial',
    ]);

    const cls2Pass = computePasses.find(
      (p) => p.name === 'dynamic-gi.refl-classify-trace-tiles-2x2',
    );
    expect(cls2Pass?.when?.({} as KernelStandardPipelineFrame)).toBe(false);
    ds = 2;
    expect(cls2Pass?.when?.({} as KernelStandardPipelineFrame)).toBe(true);

    // Verify refl-trace binds prevSceneColor (slot 21), traceTiles (slot 22), and sceneVelocity (slot 23) at 2x2.
    const { res, boundByBg } = makeStubPrepareRes();
    const tracePass = computePasses.find((p) => p.name === 'dynamic-gi.refl-trace');
    tracePass?.prepare?.({} as KernelStandardPipelineFrame, res);
    const traceSlots = boundByBg.get(1);
    expect(traceSlots?.has(21)).toBe(true);
    expect(traceSlots?.get(22)).toBe(`buf:${tileBufs.traceTiles}`);
    expect(traceSlots?.has(23)).toBe(true);

    destroyDynamicGiReflTileBuffers(assets, tileBufs);
    destroyDynamicGiReflTileShaders(assets, shRes.value);
    expect(destroyedBuffers.length).toBe(12);
    expect(destroyedShaders.length).toBe(15);
  });

  it('validates all modified and new reflection WGSL shaders through Naga (including Screen Probe gather)', async () => {
    const compilerPath = resolve(
      import.meta.dirname,
      '../../../../../shader-compiler/dist/index.mjs',
    );
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    const customEvalWgsl = buildCustomRtHitEvalWgsl({
      helperWgsl: /* wgsl */ `
struct SurfaceInput {
  positionOS: vec3<f32>, positionWS: vec3<f32>, geometricNormalWS: vec3<f32>,
  normalWS: vec3<f32>, tangentWS: vec4<f32>, viewDirWS: vec3<f32>,
  uv0: vec2<f32>, uv1: vec2<f32>, uv2: vec2<f32>, uv3: vec2<f32>,
  uv4: vec2<f32>, uv5: vec2<f32>, uv6: vec2<f32>, uv7: vec2<f32>,
  color: vec4<f32>, frontFacing: bool, uv0Footprint: vec4<f32>, uv1Footprint: vec4<f32>,
  objectToWorld: mat3x3<f32>, frameTime: f32, materialTextureMipBias: f32,
  instanceRandom: f32, instanceColor: vec3<f32>,
  instanceCustomDataCount: u32, instanceCustomDataOffset: u32,
};
struct SurfaceOutput {
  baseColor: vec3<f32>, alpha: f32, metallic: f32, roughness: f32,
  emissive: vec3<f32>, occlusion: f32, normalWS: vec3<f32>,
};
fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput {
  return SurfaceOutput(vec3<f32>(0.5), 1.0, 0.2, 0.15, vec3<f32>(0.0), 1.0, in.normalWS);
}
`,
      extraVec4Count: 1,
      hasFinishSurface: false,
    });
    expect(customEvalWgsl).toBeDefined();

    const shaders: readonly (readonly [string, string])[] = [
      ['refl-classify-tiles', WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES],
      ['refl-clear-trace-tiles', WGSL_DYNAMIC_GI_REFL_CLEAR_TRACE_TILES],
      ['refl-clear-empty-tiles', WGSL_DYNAMIC_GI_REFL_CLEAR_EMPTY_TILES],
      ['refl-trace-v2', WGSL_DYNAMIC_GI_REFL_TRACE_V2],
      ['refl-resolve', WGSL_DYNAMIC_GI_REFL_RESOLVE],
      ['refl-denoise', WGSL_DYNAMIC_GI_REFL_DENOISE],
      ['refl-spatial', WGSL_DYNAMIC_GI_REFL_SPATIAL],
      ['setup-indirect', WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT],
      ['sp-gather-compat', WGSL_DYNAMIC_GI_SP_GATHER],
      ['refl-ff-clear', WGSL_DYNAMIC_GI_REFL_FF_CLEAR],
      ['refl-ff-setup-indirect', WGSL_DYNAMIC_GI_REFL_FF_SETUP_INDIRECT],
      ['refl-pbr-hit-clear', WGSL_DYNAMIC_GI_REFL_PBR_HIT_CLEAR],
      ['refl-pbr-hit-count', WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT],
      ['refl-pbr-hit-scatter', WGSL_DYNAMIC_GI_REFL_PBR_HIT_SCATTER],
      ['translucency-rc-refl', WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL],
      ['translucency-mark-rc', WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC],
      ['custom-hit-clear', DYNAMIC_GI_CUSTOM_HIT_CLEAR_WGSL],
      ['custom-hit-reserve', DYNAMIC_GI_CUSTOM_HIT_RESERVE_WGSL],
      ['custom-hit-scatter', DYNAMIC_GI_CUSTOM_HIT_SCATTER_WGSL],
      ['custom-hit-eval', customEvalWgsl ?? ''],
    ];
    for (const [label, source] of shaders) {
      const res = await compileShader(source, { id: `test::dynamic-gi-refl-p0::${label}` });
      expect(res.ok, `${label} failed Naga: ${JSON.stringify(res.error)}`).toBe(true);
    }

    // Validate `refl-trace-hwrt` (`enable wgpu_ray_query` + `enable wgpu_binding_array`) directly
    // through Naga's WGSL frontend parser + validator (naga_oil's WGSL writer does not emit ray_query).
    const { parse, validate } = await import('../../../../../shader-compiler/src/naga/index');
    for (const [label, source] of [
      ['rc-finalize', WGSL_DYNAMIC_GI_RC_FINALIZE],
      ['gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
      ['refl-trace-v2', WGSL_DYNAMIC_GI_REFL_TRACE_V2],
      ['refl-trace-hwrt', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT],
      ['sp-gather', WGSL_DYNAMIC_GI_SP_GATHER],
      ['sp-trace-hwrt', WGSL_DYNAMIC_GI_SP_TRACE_HWRT],
    ] as const) {
      const parsed = await parse(source);
      expect(parsed.ok, `${label} parse: ${parsed.ok ? '' : parsed.error.message}`).toBe(true);
      if (parsed.ok) {
        const validated = await validate(parsed.value);
        expect(
          validated.ok,
          `${label} validate: ${validated.ok ? '' : validated.error.message}`,
        ).toBe(true);
        if (validated.ok) validated.value.free();
      }
    }
  }, 30_000);

  it('imports prevSceneColor and internal-res history textures with fullSizeDesc under TemporalUpscaler renderScale < 1', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(resolve(import.meta.dirname, '../dynamic-gi-feature.ts'), 'utf8');
    const fnStart = src.indexOf('function importDynamicGiScratchAndHistory(');
    const fnEnd = src.indexOf('function importDynamicGiVelocity(');
    const body = src.slice(fnStart, fnEnd);
    expect(body).toContain('fullSizeDesc: DynamicGiTextureSizeDesc');
    expect(body).toContain("const fmt = k === 'prevSceneColor' ? hdrFormat : 'rgba16float';");
    expect(body).toContain('fullSizeDesc,');
  });

  it('enables Screen-Space HZB Traces for Single-Layer Water via cs_main_secondary and prevSceneColor', () => {
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('fn cs_main_secondary(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('let do_ss = has_mr || allow_prev_sc;');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'refl_trace_core(vec2<i32>(wid.xy) * 8, lid.xy, t_prev_scene_color, true);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'let normal_ok = select(dot(hist_n, -rd) > -0.10, dot(ss_hit_n, hist_n) >= 0.5, has_mr);',
    );

    const { assets } = makeStubAssets();
    const { builder, computePasses } = makeRecordingBuilder();
    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    const prevSceneColor = mkTex(777);

    const addRes = addDynamicGiSecondaryReflPasses(
      builder,
      {
        name: 'kernel.dynamic-gi',
        assets,
        isReflActive: () => true,
        getUbo: () => ({ offset: 0, length: 672 }),
        getHalfGroups: () => [30, 17],
        getFullGroups: () => [60, 33],
        shaders: {
          reflTrace: 104 as ShaderProgramId,
          reflTraceSecondary: 199 as ShaderProgramId,
          spSetupIndirect: 105 as ShaderProgramId,
          reflTraceHwrt: 106 as ShaderProgramId,
          reflResolve: 107 as ShaderProgramId,
          reflDenoise: 108 as ShaderProgramId,
          reflSpatial: 109 as ShaderProgramId,
          clearReflCtrl: 103 as ShaderProgramId,
          linearSampler: 1 as SamplerId,
          repeatSampler: 2 as SamplerId,
        },
        handles: {
          hzb: mkTex(2),
          srcColor: mkTex(3),
          prevSceneColor,
          gbufDiffuse: mkTex(4),
          giRead: mkTex(5),
          giGeomRead: mkTex(6),
          sceneVelocity: mkTex(7),
          dummyReflRead: mkTex(8),
          rcFinalIrr: mkTex(9),
          rcOcc: mkTex(10),
          rcUbo: mkBuf(1),
          rcIndir: mkBuf(2),
          rcMeta: mkBuf(3),
          scUpdateCtx: mkBuf(4),
          wlgBuf: mkBuf(5),
          reflCtrl: mkBuf(6),
          reflHwrtRays: mkBuf(7),
          reflIndirectArgs: mkBuf(8),
        },
        acquireHistory: () => ({
          read: 10 as TextureId,
          write: 11 as TextureId,
          historyValid: true,
        }),
        getDummyReflTextures: () => ({
          read: 12 as TextureId,
          write: 13 as TextureId,
        }),
        getBuffers: () => ({
          rcUbo: 1 as BufferId,
          rcIndir: 2 as BufferId,
          rcMeta: 3 as BufferId,
          wlg: 4 as BufferId,
          reflCtrl: 5 as BufferId,
          reflHwrtRays: 6 as BufferId,
          reflIndirectArgs: 7 as BufferId,
          dummyCustomCtrl: 8 as BufferId,
          dummyCustomHits: 9 as BufferId,
        }),
        bindLightMods: () => {},
        getPrepassShader: () => 101 as ShaderProgramId,
        getWaterGbufferUnpackShader: () => 201 as ShaderProgramId,
      },
      'slw',
      mkTex(1),
      [2500, 2600],
      1,
      {
        normalPacked: mkTex(88),
        specular: mkTex(89),
        isCompact: false,
      },
    );
    expect(addRes.ok).toBe(true);

    const tracePass = computePasses.find((p) => p.name === 'kernel.dynamic-gi.slw.refl-trace');
    expect(tracePass).toBeDefined();
    const { res, boundByBg } = makeStubPrepareRes();
    tracePass?.prepare?.({} as KernelStandardPipelineFrame, res);
    expect(boundByBg.get(1)?.get(21)).toBe('texView:777');

    let dispatchedShader = 0;
    tracePass?.encode?.(
      {
        dispatch: (s: number) => {
          dispatchedShader = s;
        },
      },
      {} as KernelStandardPipelineFrame,
    );
    expect(dispatchedShader).toBe(199);
  });
});

describe('R4 P0: Reflections, Hit Lighting, SLW, Front-Layer, Cloud Shadows & Translucency RC', () => {
  it('P0-04: removes double fog/aerial perspective on Screen-Space reflection hits', () => {
    const ssBlockStart = WGSL_DYNAMIC_GI_REFL_TRACE_V2.indexOf('if (used_ss) {');
    const ssBlockEnd = WGSL_DYNAMIC_GI_REFL_TRACE_V2.indexOf('} else {', ssBlockStart);
    expect(ssBlockStart).toBeGreaterThan(-1);
    expect(ssBlockEnd).toBeGreaterThan(ssBlockStart);
    const ssBlock = WGSL_DYNAMIC_GI_REFL_TRACE_V2.slice(ssBlockStart, ssBlockEnd);
    expect(ssBlock).not.toContain('dynamic_gi_get_fog_on_luminance(');
    expect(ssBlock).toContain('dynamic_gi_clamp_ray_intensity(traced_rad, 40.0)');
  });

  it('P0-07: undoes CachedLightingPreExposure with far_field1.w in sample_dynamic_gi_card_indirect_ex', () => {
    const fnStart = DYNAMIC_GI_RT_HELPERS_WGSL.indexOf('fn sample_dynamic_gi_card_indirect_ex(');
    const fnEnd = DYNAMIC_GI_RT_HELPERS_WGSL.indexOf(
      'fn sample_dynamic_gi_mesh_cards_indirect(',
      fnStart,
    );
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = DYNAMIC_GI_RT_HELPERS_WGSL.slice(fnStart, fnEnd);
    expect(body).toContain(
      'let inv_pre_exp = select(1.0, u_dynamic_gi.far_field1.w, u_dynamic_gi.far_field1.w > 0.0);',
    );
    expect(body).toContain('(irr_acc / w_acc) * inv_pre_exp');
  });

  it('P0-08: fixes SLW skip_denoise resolve, Front-Layer ULP depth match, normal/MR/aniso/ClearCoat/mode-2 HL bugs', () => {
    // 1. SLW skip_denoise resolve passthrough & Step 2 skip
    expect(WGSL_DYNAMIC_GI_REFL_RESOLVE).toContain('if (skip_denoise) {');
    expect(WGSL_DYNAMIC_GI_REFL_RESOLVE).toContain('!skip_denoise && roughness > 0.05');

    // 2. Front-Layer Reverse-Z DeviceZ ULP match in standard & core/subsurface shaders
    for (const key of [
      'material/standard/ssao-ssr-block',
      'core/screen-ao-stmt-subsurface',
    ] as const) {
      const src = PIPELINE_WGSL_ASSETS[key];
      expect(src).toContain('abs(bitcast<i32>(in.pos.z) - bitcast<i32>(_fl_depth)) <= 1024');
      expect(src).not.toContain('abs(in.pos.z - _fl_depth) <= max(_fl_depth * 0.02, 1e-4)');
    }

    // 3. Normal map & MR evaluation restored on bounce 2 and rough rays
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).not.toContain('need_spec_surface || metallic > 1e-4');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).not.toContain('if (need_spec_surface && has_tri');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain('cone_spread < 0.08');

    // 4. Anisotropic tangent frame decoded from tri.w2.z + tangent sign + aniso_rot
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('fn rt_decode_world_tangent(');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('world_tangent: vec4<f32>,');
    const anisoStart = DYNAMIC_GI_RT_HELPERS_WGSL.indexOf('fn rt_eval_ggx_spec_aniso(');
    const anisoEnd = DYNAMIC_GI_RT_HELPERS_WGSL.indexOf(
      'fn rt_eval_foliage_transmission(',
      anisoStart,
    );
    const anisoBody = DYNAMIC_GI_RT_HELPERS_WGSL.slice(anisoStart, anisoEnd);
    expect(anisoBody).toContain('world_tangent.xyz');
    expect(anisoBody).toContain('cross(n, t) * b_sign');

    // 5. Rect area light ClearCoat layer evaluation
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('fn rt_eval_rect_clearcoat(');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('rt_eval_rect_clearcoat(hit_n, view_dir, tw_pos');

    // 6. ClearCoat top-layer Fresnel on Standard PBR bounce-2 throughput
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'let hit_fresnel = base_fresnel * (1.0 - cc_val.x * cc_f) + vec3<f32>(cc_val.x * cc_f);',
    );

    // 7. Mode 2 bounce-2 consistency between refl-trace-hwrt and dynamic-gi-custom-hit
    const shadeRefl = buildDynamicGiCustomHitShadeWgsl('refl');
    expect(shadeRefl).toContain(
      'if (lighting_mode == 0u || (lighting_mode == 2u && b2_is_custom))',
    );
    expect(shadeRefl).toContain('rt_decode_world_tangent(');
  });

  it('P0-13: adds Beer-Lambert cloud shadows to Hit Lighting via u_dynamic_gi and skips HWRT shadow rays when occluded', () => {
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('fn dynamic_gi_cloud_shadow(');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('u.cloud_shadow_right.w');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('u.cloud_shadow_origin.xyz');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain(
      'let cloud_t = dynamic_gi_cloud_shadow(l, tw_pos, t_cloud_shadow, u_dynamic_gi);',
    );
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('if (cloud_t <= 0.001) {');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      '@group(0) @binding(51) var t_cloud_shadow: texture_2d<f32>;',
    );
    expect(buildDynamicGiCustomHitShadeWgsl('refl')).toContain(
      '@group(0) @binding(35) var t_cloud_shadow: texture_2d<f32>;',
    );
  });

  it('P0-15: supports full-res HZB mip -1, velocity SS reprojection, SampleSceneColorAtHit, and DistantScreenTraces', () => {
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('fn trace_screen_space_hzb_fullres(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('fn trace_distant_screen_linear(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'let base_mip = select(0, -1, include_full_res);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'trace_screen_space_hzb_fullres(origin, rd, ss_dist, u_rnd.z, 40, 0.0, u_dynamic_gi, t_depth, t_hzb)',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      '@group(0) @binding(23) var t_scene_velocity: texture_2d<u32>;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'dynamic_gi_reproject_world_hit(ss.hit_pos, ss.uv, ss.hit_device_z, t_scene_velocity, u_dynamic_gi)',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn refl_sample_scene_color_at_hit(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'let rel_tol = select(0.01, 0.1, is_far_field);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'const REFL_SAMPLE_SC_NORMAL_COS: f32 = 0.08715574;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn refl_distant_screen_trace(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'const REFL_DISTANT_SCREEN_MAX_DIST: f32 = 2000.0;',
    );
    expect(DYNAMIC_GI_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT).toBe(1 << 4);
    expect(DYNAMIC_GI_REFL_FLAG_DISTANT_SCREEN_TRACES).toBe(1 << 5);
  });

  it('P0-16: wires pure-SC cs_main_sc_only, compacted Far-Field passes, and 128-bin local PBR Hit Lighting material sorting', () => {
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn cs_main_sc_only(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn cs_trace_far_field_sc(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn cs_trace_far_field(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'let material_key = inst.ids.w & (REFL_PBR_NUM_BUCKETS - 1u);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('s_pbr_sorted_indices[dispatch_idx]');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT).toContain('fn cs_pbr_hit_count()');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SCATTER).toContain('fn cs_pbr_hit_sort_local(');

    const { assets, destroyedBuffers, destroyedShaders } = makeStubAssets();
    const tileSh = registerDynamicGiReflTileShaders(assets, 'p16');
    const pbrSh = registerDynamicGiReflPbrHitShaders(assets, 'p16');
    expect(tileSh.ok && pbrSh.ok).toBe(true);
    if (!tileSh.ok || !pbrSh.ok) return;

    const tileBufs = createDynamicGiReflTileBuffers();
    const pbrBufs = createDynamicGiReflPbrHitBuffers();
    expect(ensureDynamicGiReflTileBuffers(assets, 'p16', tileBufs, 640, 360)).toBe(true);
    expect(ensureDynamicGiReflPbrHitBuffers(assets, 'p16', pbrBufs, 1024)).toBe(true);

    const { builder, computePasses } = makeRecordingBuilder();
    const tgh = importDynamicGiReflTileHandles(builder, 'p16', () => {}, tileBufs, 1 as BufferId);
    const pgh = importDynamicGiReflPbrHitHandles(builder, 'p16', () => {}, pbrBufs, 1 as BufferId);
    const chBufs = createCustomHitBuffers(assets, 'p16');
    expect(tgh.ok && pgh.ok && chBufs.ok).toBe(true);
    if (!tgh.ok || !pgh.ok || !chBufs.ok) return;

    let hlActive = false;
    let ffEnabled = true;
    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    const addRes = addDynamicGiTiledReflectionPasses(builder, {
      name: 'p16',
      isReflActive: () => true,
      isFarFieldEnabled: () => ffEnabled,
      getDownsampleFactor: () => 2,
      isCustomHitActive: () => false,
      getRenderDims: () => ({ rw: 640, rh: 360 }),
      getUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      tileShaders: tileSh.value,
      reflTraceHwrtShader: 500 as ShaderProgramId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      tileBufs,
      tileGraphBufs: tgh.value,
      pbrHit: {
        isHitLightingActive: () => hlActive,
        shaders: pbrSh.value,
        bufs: pbrBufs,
        graphBufs: pgh.value,
      },
      handles: {
        depthView: mkTex(1) as unknown as KernelGraphTextureViewHandle,
        hzb: mkTex(2),
        gbufNormal: mkTex(3),
        gbufMetalRough: mkTex(4),
        gbufDiffuse: mkTex(5),
        shadingAux: mkTex(6),
        srcColor: mkTex(7),
        prevSceneColor: mkTex(8),
        giRead: mkTex(9),
        giGeomRead: mkTex(10),
        sceneVelocity: mkTex(11),
        dummyReflRead: mkTex(12),
        rcFinalIrr: mkTex(13),
        rcOcc: mkTex(14),
        reflRaw: mkTex(15),
        reflRay: mkTex(16),
        reflResolved: mkTex(17),
        reflHistRead: mkTex(18),
        reflHistWrite: mkTex(19),
        reflMetaRead: mkTex(20),
        reflMetaWrite: mkTex(21),
        reflFilt: mkTex(22),
        rcUbo: mkBuf(1),
        rcIndir: mkBuf(2),
        rcMeta: mkBuf(3),
        scUpdateCtx: mkBuf(4),
        wlgBuf: mkBuf(5),
        reflCtrl: mkBuf(6),
        reflHwrtRays: mkBuf(7),
        reflIndirectArgs: mkBuf(8),
        customHit: {
          ctrl: mkBuf(9),
          hits: mkBuf(10),
          evalSurfaces: mkBuf(11),
          shadeIndirect: mkBuf(12),
        },
      },
      getBuffers: () => ({
        rcUbo: 1 as BufferId,
        rcIndir: 2 as BufferId,
        rcMeta: 3 as BufferId,
        wlg: 4 as BufferId,
        reflCtrl: 5 as BufferId,
        reflHwrtRays: 6 as BufferId,
        reflIndirectArgs: 7 as BufferId,
        customHitBufs: chBufs.value,
      }),
      bindLightMods: () => {},
    });
    expect(addRes.ok).toBe(true);

    const names = computePasses.map((p) => p.name);
    expect(names).toContain('p16.refl-pbr-hit-clear');
    expect(names).toContain('p16.refl-ff-clear');
    expect(names).toContain('p16.refl-ff-setup-indirect');
    expect(names).toContain('p16.refl-trace-far-field');
    expect(names).toContain('p16.refl-pbr-hit-count');
    expect(names).toContain('p16.refl-pbr-hit-sort');
    expect(names).toContain('p16.refl-pbr-hit-shade');

    // In pure Surface-Cache mode, refl-trace-hwrt dispatches cs_main_sc_only with Contract C RC/alpha-cutout
    // bindings (6..10, 13, 23) while keeping all Hit-Lighting light/tree/WLG/custom-hit/PBR/cloud slots pruned.
    const hwrtPass = computePasses.find((p) => p.name === 'p16.refl-trace-hwrt');
    const stubFrame = {
      defaultEnvCubeTexture: 90 as TextureId,
      defaultWhiteTexture: 91 as TextureId,
    } as unknown as KernelStandardPipelineFrame;
    const { res: resSc, boundByBg: bgSc } = makeStubPrepareRes();
    hwrtPass?.prepare?.(stubFrame, resSc);
    const scSlots = bgSc.get(1);
    expect(scSlots?.has(6)).toBe(true); // u_rc bound for SC miss fallback
    expect(scSlots?.has(7)).toBe(true); // rc_indir
    expect(scSlots?.has(8)).toBe(true); // rc_meta
    expect(scSlots?.has(9)).toBe(true); // t_rc_final_irr
    expect(scSlots?.has(10)).toBe(true); // t_rc_occ
    expect(scSlots?.has(13)).toBe(true); // t_rt_textures bound for alpha-cutout masking
    expect(scSlots?.has(23)).toBe(true); // s_rt_rep
    expect(scSlots?.has(14)).toBe(false); // s_lights pruned
    expect(scSlots?.has(15)).toBe(false); // s_light_tree pruned
    expect(scSlots?.has(25)).toBe(false); // s_wlg pruned
    expect(scSlots?.has(28)).toBe(false); // s_custom_ctrl pruned
    expect(scSlots?.has(37)).toBe(false); // s_pbr_hit_ctrl pruned
    expect(scSlots?.has(51)).toBe(false); // t_cloud_shadow pruned
    expect(scSlots?.has(41)).toBe(true); // s_ff_ctrl bound
    expect(scSlots?.has(48)).toBe(true); // t_prev_scene_color bound

    // Far-Field passes are gated cleanly on isFarFieldEnabled().
    expect(computePasses.find((p) => p.name === 'p16.refl-ff-clear')?.when?.(stubFrame)).toBe(true);
    expect(
      computePasses.find((p) => p.name === 'p16.refl-ff-setup-indirect')?.when?.(stubFrame),
    ).toBe(true);
    expect(
      computePasses.find((p) => p.name === 'p16.refl-trace-far-field')?.when?.(stubFrame),
    ).toBe(true);
    ffEnabled = false;
    expect(computePasses.find((p) => p.name === 'p16.refl-ff-clear')?.when?.(stubFrame)).toBe(
      false,
    );
    expect(
      computePasses.find((p) => p.name === 'p16.refl-ff-setup-indirect')?.when?.(stubFrame),
    ).toBe(false);
    expect(
      computePasses.find((p) => p.name === 'p16.refl-trace-far-field')?.when?.(stubFrame),
    ).toBe(false);

    let dispatchedSc = 0;
    hwrtPass?.encode?.({ dispatchIndirect: (s: number) => (dispatchedSc = s) }, stubFrame);
    expect(dispatchedSc).toBe(tileSh.value.traceScOnly);

    // In Hit-Lighting mode, refl-trace-hwrt dispatches Stage 1 and count/scatter/shade activate.
    hlActive = true;
    const { res: resHl } = makeStubPrepareRes();
    hwrtPass?.prepare?.(stubFrame, resHl);
    let dispatchedHl = 0;
    hwrtPass?.encode?.({ dispatchIndirect: (s: number) => (dispatchedHl = s) }, stubFrame);
    expect(dispatchedHl).toBe(pbrSh.value.traceStage1);
    expect(computePasses.find((p) => p.name === 'p16.refl-pbr-hit-sort')?.when?.(stubFrame)).toBe(
      true,
    );

    destroyDynamicGiReflPbrHitBuffers(assets, pbrBufs);
    destroyDynamicGiReflPbrHitShaders(assets, pbrSh.value);
    destroyDynamicGiReflTileBuffers(assets, tileBufs);
    destroyDynamicGiReflTileShaders(assets, tileSh.value);
    expect(destroyedBuffers.length).toBe(4 + 12);
    expect(destroyedShaders.length).toBe(5 + 15);
  });

  it('R5-P0-06: 8x8 Morton Z-order compaction, 20B ReflPbrHitBookmark (68->24 B/px), and 1-pass local 128-bin sort', () => {
    // 1. Verify 8x8 Morton Z-order bijection across all 64 tile coordinates [0..7]x[0..7]
    const seen = new Set<string>();
    const coords: readonly (readonly [number, number])[] = Array.from({ length: 64 }, (_, flat) => {
      const x = (flat & 1) | ((flat & 4) >> 1) | ((flat & 16) >> 2);
      const y = ((flat & 2) >> 1) | ((flat & 8) >> 2) | ((flat & 32) >> 3);
      return [x, y] as const;
    });
    for (const [x, y] of coords) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(8);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(8);
      seen.add(`${x},${y}`);
    }
    expect(seen.size).toBe(64);
    // First 4 threads visit 2x2 quad (0,0),(1,0),(0,1),(1,1)
    expect(coords.slice(0, 4)).toEqual([
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]);
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'fn refl_morton_2d_8x8(flat: u32) -> vec2<u32>',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('let morton_xy = refl_morton_2d_8x8(flat);');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('let tp = tile_origin + vec2<i32>(morton_xy);');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'refl_trace_core(vec2<i32>(wid.xy) * 8, lid.xy, t_scene_color, false);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'refl_trace_core(tile_xy * 8, lid.xy, t_prev_scene_color, true);',
    );

    // 2. Verify compact 20-byte ReflPbrHitBookmark + 128-bin local sort (zero global atomics)
    expect(DYNAMIC_GI_REFL_PBR_HIT_BOOKMARK_STRIDE_BYTES).toBe(20);
    expect(DYNAMIC_GI_REFL_PBR_HIT_NUM_BUCKETS).toBe(128);
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SCATTER).toBe(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL);
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('const REFL_PBR_NUM_BUCKETS: u32 = 128u;');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'const REFL_PBR_FLAG_FAR_FIELD: u32 = 1u << 31u;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('ray_idx: u32,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('hit_t_bits: u32,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('inst_flags: u32,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('prim_id: u32,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('bary_packed: u32,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain('wg_pbr_bucket_cnt');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain('s_pbr_hit_ctrl[4u +');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL).toContain('@workgroup_size(256, 1, 1)');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL).toContain(
      'wg_bin_counts: array<atomic<u32>, 128>',
    );
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL).toContain('wg_bin_offsets: array<u32, 128>');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL).toContain(
      'let bin = (s_pbr_hit_queue[idx].inst_flags >> 24u) & 127u;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_SORT_LOCAL).not.toContain('s_pbr_bucket_meta');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT).toContain('let shade_wgs = (hit_cnt + 63u) >> 6u;');
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT).toContain(
      'let sort_wgs = (hit_cnt + 4095u) >> 12u;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_PBR_HIT_COUNT).toContain('s_pbr_hit_indirect[4] = sort_wgs;');

    // 3. Verify buffer sizing (16B ctrl, 32B indirectArgs, 20B*cap queue, 4B*cap sortedIndices, no bucketMeta)
    const { assets, createdBuffers } = makeStubAssets();
    const pbrBufs = createDynamicGiReflPbrHitBuffers();
    expect(ensureDynamicGiReflPbrHitBuffers(assets, 'r5p06', pbrBufs, 1000)).toBe(true);
    expect(createdBuffers.map((b) => [b.label, b.size])).toEqual([
      ['r5p06.refl.pbrHitCtrl', 16],
      ['r5p06.refl.pbrHitIndirect', 32],
      ['r5p06.refl.pbrHitQueue', 20_000],
      ['r5p06.refl.pbrSortedIndices', 4_000],
    ]);

    // 4. Verify indirect offsets (sort @ 16, shade @ 0) and reflHwrtRays bound at slot 5 + bufferReads in shade
    const tileSh = registerDynamicGiReflTileShaders(assets, 'r5p06');
    const pbrSh = registerDynamicGiReflPbrHitShaders(assets, 'r5p06');
    const tileBufs = createDynamicGiReflTileBuffers();
    expect(
      tileSh.ok && pbrSh.ok && ensureDynamicGiReflTileBuffers(assets, 'r5p06', tileBufs, 640, 360),
    ).toBe(true);
    if (!tileSh.ok || !pbrSh.ok) return;
    const { builder, computePasses } = makeRecordingBuilder();
    const tgh = importDynamicGiReflTileHandles(builder, 'r5p06', () => {}, tileBufs, 1 as BufferId);
    const pgh = importDynamicGiReflPbrHitHandles(
      builder,
      'r5p06',
      () => {},
      pbrBufs,
      1 as BufferId,
    );
    const chBufs = createCustomHitBuffers(assets, 'r5p06');
    expect(tgh.ok && pgh.ok && chBufs.ok).toBe(true);
    if (!tgh.ok || !pgh.ok || !chBufs.ok) return;
    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    const reflHwrtRaysHandle = mkBuf(77);
    const addRes = addDynamicGiTiledReflectionPasses(builder, {
      name: 'r5p06',
      isReflActive: () => true,
      getDownsampleFactor: () => 1,
      isCustomHitActive: () => false,
      getRenderDims: () => ({ rw: 640, rh: 360 }),
      getUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      tileShaders: tileSh.value,
      reflTraceHwrtShader: 500 as ShaderProgramId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      tileBufs,
      tileGraphBufs: tgh.value,
      pbrHit: {
        isHitLightingActive: () => true,
        shaders: pbrSh.value,
        bufs: pbrBufs,
        graphBufs: pgh.value,
      },
      handles: {
        depthView: mkTex(1) as unknown as KernelGraphTextureViewHandle,
        hzb: mkTex(2),
        gbufNormal: mkTex(3),
        gbufMetalRough: mkTex(4),
        gbufDiffuse: mkTex(5),
        shadingAux: mkTex(6),
        srcColor: mkTex(7),
        prevSceneColor: mkTex(8),
        giRead: mkTex(9),
        giGeomRead: mkTex(10),
        sceneVelocity: mkTex(11),
        dummyReflRead: mkTex(12),
        rcFinalIrr: mkTex(13),
        rcOcc: mkTex(14),
        reflRaw: mkTex(15),
        reflRay: mkTex(16),
        reflResolved: mkTex(17),
        reflHistRead: mkTex(18),
        reflHistWrite: mkTex(19),
        reflMetaRead: mkTex(20),
        reflMetaWrite: mkTex(21),
        reflFilt: mkTex(22),
        rcUbo: mkBuf(1),
        rcIndir: mkBuf(2),
        rcMeta: mkBuf(3),
        scUpdateCtx: mkBuf(4),
        wlgBuf: mkBuf(5),
        reflCtrl: mkBuf(6),
        reflHwrtRays: reflHwrtRaysHandle,
        reflIndirectArgs: mkBuf(8),
        customHit: {
          ctrl: mkBuf(9),
          hits: mkBuf(10),
          evalSurfaces: mkBuf(11),
          shadeIndirect: mkBuf(12),
        },
      },
      getBuffers: () => ({
        rcUbo: 1 as BufferId,
        rcIndir: 2 as BufferId,
        rcMeta: 3 as BufferId,
        wlg: 4 as BufferId,
        reflCtrl: 5 as BufferId,
        reflHwrtRays: 606 as BufferId,
        reflIndirectArgs: 7 as BufferId,
        customHitBufs: chBufs.value,
      }),
      bindLightMods: () => {},
    });
    expect(addRes.ok).toBe(true);

    const stubFrame = {
      defaultEnvCubeTexture: 90 as TextureId,
      defaultWhiteTexture: 91 as TextureId,
    } as unknown as KernelStandardPipelineFrame;

    const sortPass = computePasses.find((p) => p.name === 'r5p06.refl-pbr-hit-sort');
    expect(sortPass).toBeDefined();
    const { res: sortRes, boundByBg: sortBg } = makeStubPrepareRes();
    sortPass?.prepare?.(stubFrame, sortRes);
    expect(sortBg.get(1)?.get(0)).toBe(`buf:${pbrBufs.indirectArgs}`);
    expect(sortBg.get(1)?.get(1)).toBe(`buf:${pbrBufs.queue}`);
    expect(sortBg.get(1)?.get(2)).toBe(`buf:${pbrBufs.sortedIndices}`);
    let sortOffset = -1;
    sortPass?.encode?.(
      {
        dispatchIndirect: (_s: number, _bg: number, _buf: number, off: number) =>
          (sortOffset = off),
      },
      stubFrame,
    );
    expect(sortOffset).toBe(16);

    const shadePass = computePasses.find((p) => p.name === 'r5p06.refl-pbr-hit-shade');
    expect(shadePass).toBeDefined();
    expect(shadePass?.bufferReads).toContain(reflHwrtRaysHandle);
    const { res: shadeRes, boundByBg: shadeBg } = makeStubPrepareRes();
    shadePass?.prepare?.(stubFrame, shadeRes);
    expect(shadeBg.get(1)?.get(5)).toBe('buf:606');
    let shadeOffset = -1;
    shadePass?.encode?.(
      {
        dispatchIndirect: (_s: number, _bg: number, _buf: number, off: number) =>
          (shadeOffset = off),
      },
      stubFrame,
    );
    expect(shadeOffset).toBe(0);
  });

  it('P0-18: eliminates double parallax on Translucency RC reflections, adds CorrectionFactor & opaque RC mark pass', () => {
    const trStart = WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL.indexOf(
      'fn tr_rc_sample_clipmap_radiance(',
    );
    const trEnd = WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL.indexOf(
      'fn tr_rc_eval_world_radiance(',
      trStart,
    );
    const trBody = WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL.slice(trStart, trEnd);
    expect(trBody).toContain('sample_rc_probe_radiance(p_idx, rd)');
    expect(trBody).not.toContain('SampleRadianceCacheProbeWithParallaxCorrection(');
    expect(WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL).toContain(
      'let spacing = select(3.0, 12.0, is_outer);',
    );

    const fwdRcRefl = PIPELINE_WGSL_ASSETS['lighting/ltc-planar/dynamic-gi-translucency-rc-refl'];
    expect(fwdRcRefl).toContain('let reproj_radius = 10.0 * 1.73205081 * spacing;');
    expect(fwdRcRefl).toContain('correction_factor = clamp((t_exit * t_exit) / denom, 0.25, 2.5);');
    expect(fwdRcRefl).toContain('let rough_blur = saturate((roughness - 0.12) / 0.88) * 1.25;');
    expect(fwdRcRefl).toContain('3.0, rc_y0, inv_dims');
    expect(fwdRcRefl).toContain('12.0, rc_y0 + 128.0, inv_dims');

    expect(WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC).toContain('fn cs_mark_from_depth(');
    expect(WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC).toContain('fn cs_mark_clipmap_frustum(');

    const { builder, computePasses } = makeRecordingBuilder();
    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    const markRes = addDynamicGiTranslucencyRcMarkPass(builder, {
      name: 'dynamic-gi',
      isActive: () => true,
      getUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      getMarkShader: () => 301 as ShaderProgramId,
      handles: {
        hzb: mkTex(1),
        rcUbo: mkBuf(1),
        rcIndirCurr: mkBuf(2),
      },
      getBuffers: () => ({ rcUbo: 1 as BufferId, rcIndirCurr: 2 as BufferId }),
    });
    expect(markRes.ok).toBe(true);
    const markPass = computePasses.find((p) => p.name === 'dynamic-gi.translucency-rc-mark');
    expect(markPass).toBeDefined();
    const { res } = makeStubPrepareRes();
    markPass?.prepare?.({} as KernelStandardPipelineFrame, res);
    let groupsX = 0;
    markPass?.encode?.(
      { dispatch: (_s: number, _b: number, _x: number, _y: number, gx: number) => (groupsX = gx) },
      {} as KernelStandardPipelineFrame,
    );
    expect(groupsX).toBe(16);
  });

  it('R5-P0-07: Dupuy-Benyoub / Eto-Tokuyoshi Bounded VNDF, accurate SkyVisibility, rough RC ray shortening, and smooth 1..64 multi-bounce flux loop', () => {
    // 1. Bounded GGX VNDF spherical cap sampling & exact bounded ray PDF
    expect(DYNAMIC_GI_GGX_VNDF_WGSL).toContain('let k = (s2 - a2 * s2) / (s2 + a2 * v.z * v.z);');
    expect(DYNAMIC_GI_GGX_VNDF_WGSL).toContain(
      'let z = mix(1.0, -k * vh.z, clamp(u.x, 0.0, 0.999999));',
    );
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain(
      'let k = (s2 - a2 * s2) / (s2 + a2 * v.z * v.z);',
    );
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain(
      'let ray_pdf = max(d_h / max(2.0 * (k * v.z + len_v), 1e-6), 1e-4);',
    );
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain(
      'fn dynamic_gi_combine_reflections_alpha(roughness: f32, max_roughness_to_trace: f32) -> f32',
    );

    const sampleBoundedVndf = (
      vx: number,
      vy: number,
      vz: number,
      alpha: number,
      ux: number,
      uy: number,
      bounded: boolean,
    ) => {
      const a = Math.min(1, Math.max(0.001, alpha));
      const vLen = Math.hypot(vx, vy, Math.max(vz, 1e-4));
      const nx = vx / vLen;
      const ny = vy / vLen;
      const nz = Math.max(vz, 1e-4) / vLen;
      const lenV = Math.max(Math.hypot(a * nx, a * ny, nz), 1e-4);
      const vhx = (a * nx) / lenV;
      const vhy = (a * ny) / lenV;
      const vhz = nz / lenV;
      const s = 1 + Math.hypot(nx, ny);
      const a2 = a * a;
      const s2 = s * s;
      const k = bounded ? (s2 - a2 * s2) / (s2 + a2 * nz * nz) : 1.0;
      const phi = 2 * Math.PI * uy;
      const z = 1 + (-k * vhz - 1) * Math.min(0.999999, Math.max(0, ux));
      const sinTheta = Math.sqrt(Math.max(0, Math.min(1, 1 - z * z)));
      const nhx = sinTheta * Math.cos(phi) + vhx;
      const nhy = sinTheta * Math.sin(phi) + vhy;
      const nhz = z + vhz;
      const hx0 = a * nhx;
      const hy0 = a * nhy;
      const hz0 = Math.max(nhz, 1e-6);
      const hLen = Math.hypot(hx0, hy0, hz0);
      const hx = hx0 / hLen;
      const hy = hy0 / hLen;
      const hz = hz0 / hLen;
      const vdh = nx * hx + ny * hy + nz * hz;
      const lz = 2 * vdh * hz - nz;
      const dDenom = (hz * a2 - hz) * hz + 1;
      const dGgx = a2 / Math.max(Math.PI * dDenom * dDenom, 1e-6);
      const pdf = Math.max(dGgx / Math.max(2 * (k * nz + lenV), 1e-6), 1e-4);
      return { hx, hy, hz, vdh, lz, pdf, k };
    };

    let boundedBelowHorizon = 0;
    let unboundedBelowHorizon = 0;
    for (const vz of [0.005, 0.05, 0.25, 0.7, 1.0]) {
      const vx = Math.sqrt(Math.max(0, 1 - vz * vz));
      for (const alpha of [0.04, 0.25, 0.64, 1.0]) {
        for (let ix = 0; ix < 8; ix++) {
          for (let iy = 0; iy < 8; iy++) {
            const ux = ((ix + 0.5) / 8) * 0.9;
            const uy = (iy + 0.5) / 8;
            const b = sampleBoundedVndf(vx, 0, vz, alpha, ux, uy, true);
            const u = sampleBoundedVndf(vx, 0, vz, alpha, ux, uy, false);
            expect(b.hz).toBeGreaterThan(0);
            expect(b.vdh).toBeGreaterThanOrEqual(-1e-6);
            expect(b.pdf).toBeGreaterThan(0);
            expect(Number.isFinite(b.pdf)).toBe(true);
            expect(b.k).toBeGreaterThanOrEqual(0);
            expect(b.k).toBeLessThanOrEqual(1);
            if (b.lz < 0) boundedBelowHorizon++;
            if (u.lz < 0) unboundedBelowHorizon++;
          }
        }
      }
    }
    expect(boundedBelowHorizon).toBeLessThan(unboundedBelowHorizon);

    // 2. Accurate SkyVisibility in finalize.wgsl (threshold 50000.0 + 3x3 binomial filter, zero FF leak)
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).toContain('const RC_SKY_DIST_THRESHOLD: f32 = 50000.0;');
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).toContain(
      'sum_sky += select(0.0, 1.0, ns_d >= RC_SKY_DIST_THRESHOLD) * w;',
    );
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).toContain(
      'let sky_vis = select(0.0, saturate(sum_sky * 0.0625), enable_sky_vis);',
    );
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).not.toContain('(center_d - 15000.0) / 45000.0');

    const evalFinalizeSkyVis = (dists3x3: readonly number[]) => {
      const weights = [1, 2, 1, 2, 4, 2, 1, 2, 1];
      let sumSky = 0;
      for (let i = 0; i < 9; i++) {
        const d = dists3x3[i] ?? 0;
        if (d > 0.0005 && d >= 50000.0) sumSky += weights[i] ?? 0;
      }
      return sumSky * 0.0625;
    };
    expect(evalFinalizeSkyVis(Array.from({ length: 9 }, () => 49000.0))).toBe(0);
    expect(evalFinalizeSkyVis(Array.from({ length: 9 }, () => 60000.0))).toBe(1);
    expect(evalFinalizeSkyVis([60000, 60000, 60000, 10, 10, 10, 10, 10, 10])).toBeCloseTo(0.25, 6);

    // 3. Reflections.RadianceCache rough ray shortening curve & sign-bit flag packing
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('if (!skip_denoise && roughness >= 0.2)');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'rc_cutoff = rc_compute_reflection_cutoff(wp, wn, roughness, u_dynamic_gi);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'let packed_rough = bitcast<u32>(select(roughness, -roughness, use_rc_cutoff));',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('fn refl_sample_rc_miss_radiance(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('let use_rc_fallback = signed_rough < 0.0;');

    const evalRoughShortening = (
      roughness: number,
      rcCovered: boolean,
      probeCutoff = 3.6,
      maxDist = 200.0,
    ) => {
      if (!rcCovered || roughness < 0.2) return { dist: maxDist, useRc: false };
      const roughT = Math.min(1, Math.max(0, (roughness - 0.2) / 0.15));
      const targetDist = 50.0 + (10.0 - 50.0) * roughT;
      return { dist: Math.min(maxDist, Math.max(probeCutoff, targetDist)), useRc: true };
    };
    expect(evalRoughShortening(0.1, true)).toEqual({ dist: 200.0, useRc: false });
    expect(evalRoughShortening(0.2, true)).toEqual({ dist: 50.0, useRc: true });
    const midRough = evalRoughShortening(0.275, true);
    expect(midRough.useRc).toBe(true);
    expect(midRough.dist).toBeCloseTo(30.0, 5);
    const highRough = evalRoughShortening(0.35, true);
    expect(highRough.useRc).toBe(true);
    expect(highRough.dist).toBeCloseTo(10.0, 5);
    expect(evalRoughShortening(0.35, false)).toEqual({ dist: 200.0, useRc: false });
    expect(evalRoughShortening(0.35, true, 28.82)).toEqual({ dist: 28.82, useRc: true });

    // 4. Smooth 1..64 multi-bounce reflection flux loop & DynamicGiCombineReflectionsAlpha
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('const REFL_MAX_BOUNCES_LIMIT: u32 = 64u;');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('const REFL_MIN_THROUGHPUT: f32 = 0.01;');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'let max_bounces = clamp(u32(u_dynamic_gi.rc_origin1.w + 0.5), 1u, REFL_MAX_BOUNCES_LIMIT);',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'for (var bounce: u32 = 1u; bounce < max_bounces; bounce = bounce + 1u)',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      'dynamic_gi_combine_reflections_alpha(next_path_rough, max_rough)',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('if (tp_max < REFL_MIN_THROUGHPUT)');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('if (bounce >= 3u)');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).not.toContain(
      'clamp(u32(u_dynamic_gi.rc_origin1.w + 0.5), 1u, 2u)',
    );
  });

  it('R5-P0-07: verifies exact Naga live-binding parity for all 6 refl-trace-hwrt.wgsl entry points vs dynamic-gi-reflection-passes.ts', async () => {
    const { parse, validate, emit_reflection } = await import(
      '../../../../../shader-compiler/src/naga/index'
    );
    const parsed = await parse(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT);
    expect(parsed.ok, parsed.ok ? '' : parsed.error.message).toBe(true);
    if (!parsed.ok) return;
    const validated = await validate(parsed.value);
    expect(validated.ok, validated.ok ? '' : validated.error.message).toBe(true);
    if (!validated.ok) return;
    const reflRes = await emit_reflection(validated.value, '{}');
    validated.value.free();
    expect(reflRes.ok, reflRes.ok ? '' : reflRes.error.message).toBe(true);
    if (!reflRes.ok) return;

    const refl = JSON.parse(reflRes.value) as {
      readonly entryPoints: readonly {
        readonly name: string;
        readonly bindings: readonly { readonly group: number; readonly binding: number }[];
      }[];
    };
    const nagaSlots = (entry: string): readonly number[] => {
      const ep = refl.entryPoints.find((e) => e.name === entry);
      expect(ep, `missing entry point ${entry}`).toBeDefined();
      return [...new Set((ep?.bindings ?? []).map((b) => b.binding))].sort((a, b) => a - b);
    };

    const { assets } = makeStubAssets();
    const tileSh = registerDynamicGiReflTileShaders(assets, 'bgl');
    const pbrSh = registerDynamicGiReflPbrHitShaders(assets, 'bgl');
    const tileBufs = createDynamicGiReflTileBuffers();
    const pbrBufs = createDynamicGiReflPbrHitBuffers();
    const chBufs = createCustomHitBuffers(assets, 'bgl');
    expect(
      tileSh.ok &&
        pbrSh.ok &&
        chBufs.ok &&
        ensureDynamicGiReflTileBuffers(assets, 'bgl', tileBufs, 640, 360) &&
        ensureDynamicGiReflPbrHitBuffers(assets, 'bgl', pbrBufs, 512),
    ).toBe(true);
    if (!tileSh.ok || !pbrSh.ok || !chBufs.ok) return;

    const { builder, computePasses } = makeRecordingBuilder();
    const tgh = importDynamicGiReflTileHandles(builder, 'bgl', () => {}, tileBufs, 1 as BufferId);
    const pgh = importDynamicGiReflPbrHitHandles(builder, 'bgl', () => {}, pbrBufs, 1 as BufferId);
    expect(tgh.ok && pgh.ok).toBe(true);
    if (!tgh.ok || !pgh.ok) return;

    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    let hlActive = false;
    const stubFrame = {
      defaultEnvCubeTexture: 90 as TextureId,
      defaultWhiteTexture: 91 as TextureId,
    } as unknown as KernelStandardPipelineFrame;

    const bindLightMods = (_f: KernelStandardPipelineFrame, b: BindingSetBuilder, s: number) => {
      b.bindTextureView(s, 101 as TextureId);
      b.bindBuffer(s + 1, 102 as BufferId, 0);
      b.bindTextureView(s + 2, 103 as TextureId);
      b.bindTextureView(s + 3, 104 as TextureId);
      b.bindBuffer(s + 4, 105 as BufferId, 0);
      b.bindSampler(s + 5, 106 as SamplerId);
    };

    const addRes = addDynamicGiTiledReflectionPasses(builder, {
      name: 'bgl',
      isReflActive: () => true,
      isFarFieldEnabled: () => true,
      getDownsampleFactor: () => 2,
      isCustomHitActive: () => false,
      getRenderDims: () => ({ rw: 640, rh: 360 }),
      getUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      tileShaders: tileSh.value,
      reflTraceHwrtShader: 500 as ShaderProgramId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      tileBufs,
      tileGraphBufs: tgh.value,
      pbrHit: {
        isHitLightingActive: () => hlActive,
        shaders: pbrSh.value,
        bufs: pbrBufs,
        graphBufs: pgh.value,
      },
      handles: {
        depthView: mkTex(1) as unknown as KernelGraphTextureViewHandle,
        hzb: mkTex(2),
        gbufNormal: mkTex(3),
        gbufMetalRough: mkTex(4),
        gbufDiffuse: mkTex(5),
        shadingAux: mkTex(6),
        srcColor: mkTex(7),
        prevSceneColor: mkTex(8),
        giRead: mkTex(9),
        giGeomRead: mkTex(10),
        sceneVelocity: mkTex(11),
        dummyReflRead: mkTex(12),
        rcFinalIrr: mkTex(13),
        rcFinalRad: mkTex(113),
        rcOcc: mkTex(14),
        reflRaw: mkTex(15),
        reflRay: mkTex(16),
        reflResolved: mkTex(17),
        reflHistRead: mkTex(18),
        reflHistWrite: mkTex(19),
        reflMetaRead: mkTex(20),
        reflMetaWrite: mkTex(21),
        reflFilt: mkTex(22),
        rcUbo: mkBuf(1),
        rcIndir: mkBuf(2),
        rcMeta: mkBuf(3),
        scUpdateCtx: mkBuf(4),
        wlgBuf: mkBuf(5),
        reflCtrl: mkBuf(6),
        reflHwrtRays: mkBuf(7),
        reflIndirectArgs: mkBuf(8),
        customHit: {
          ctrl: mkBuf(9),
          hits: mkBuf(10),
          evalSurfaces: mkBuf(11),
          shadeIndirect: mkBuf(12),
        },
      },
      getBuffers: () => ({
        rcUbo: 1 as BufferId,
        rcIndir: 2 as BufferId,
        rcMeta: 3 as BufferId,
        wlg: 4 as BufferId,
        reflCtrl: 5 as BufferId,
        reflHwrtRays: 6 as BufferId,
        reflIndirectArgs: 7 as BufferId,
        customHitBufs: chBufs.value,
      }),
      bindLightMods,
    });
    expect(addRes.ok).toBe(true);

    // Fallback single-pass `cs_main` (when neither farField nor stage1 is active)
    const { builder: fbBuilder, computePasses: fbPasses } = makeRecordingBuilder();
    const fbRes = addDynamicGiReflHwrtAndPbrHitPasses(fbBuilder, {
      prefix: 'fb',
      isActive: () => true,
      getUbo: () => ({ offset: 0, length: DYNAMIC_GI_UNIFORM_BYTES }),
      reflTraceHwrtShader: 500 as ShaderProgramId,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      reflRaw: mkTex(15),
      rcFinalIrr: mkTex(13),
      rcFinalRad: mkTex(113),
      rcOcc: mkTex(14),
      reflCtrl: mkBuf(6),
      reflHwrtRays: mkBuf(7),
      reflIndirectArgs: mkBuf(8),
      rcUbo: mkBuf(1),
      rcIndir: mkBuf(2),
      rcMeta: mkBuf(3),
      scUpdateCtx: mkBuf(4),
      wlgBuf: mkBuf(5),
      getBuffers: () => ({
        rcUbo: 1 as BufferId,
        rcIndir: 2 as BufferId,
        rcMeta: 3 as BufferId,
        wlg: 4 as BufferId,
        reflCtrl: 5 as BufferId,
        reflHwrtRays: 6 as BufferId,
        reflIndirectArgs: 7 as BufferId,
        customCtrl: chBufs.value.dummyCtrl,
        customHits: chBufs.value.dummyHits,
      }),
      bindLightMods,
    });
    expect(fbRes.ok).toBe(true);

    const captureSlots = (pass: (typeof computePasses)[number] | undefined): readonly number[] => {
      expect(pass).toBeDefined();
      const { res, boundByBg } = makeStubPrepareRes();
      pass?.prepare?.(stubFrame, res);
      return [...(boundByBg.get(1)?.keys() ?? [])].sort((a, b) => a - b);
    };

    const hwrtPass = computePasses.find((p) => p.name === 'bgl.refl-trace-hwrt');
    const ffPass = computePasses.find((p) => p.name === 'bgl.refl-trace-far-field');
    const shadePass = computePasses.find((p) => p.name === 'bgl.refl-pbr-hit-shade');
    const fbHwrtPass = fbPasses.find((p) => p.name === 'fb.refl-trace-hwrt');

    // Pure-SC mode (`cs_main_sc_only` + `cs_trace_far_field_sc`)
    hlActive = false;
    expect(captureSlots(hwrtPass)).toEqual(nagaSlots('cs_main_sc_only'));
    expect(captureSlots(ffPass)).toEqual(nagaSlots('cs_trace_far_field_sc'));

    // Hit-Lighting mode (`cs_trace_stage1` + `cs_trace_far_field` + `cs_shade_pbr_hits`)
    hlActive = true;
    expect(captureSlots(hwrtPass)).toEqual(nagaSlots('cs_trace_stage1'));
    expect(captureSlots(ffPass)).toEqual(nagaSlots('cs_trace_far_field'));
    expect(captureSlots(shadePass)).toEqual(nagaSlots('cs_shade_pbr_hits'));

    // Fallback single-pass mode (`cs_main`)
    expect(captureSlots(fbHwrtPass)).toEqual(nagaSlots('cs_main'));

    destroyDynamicGiReflPbrHitBuffers(assets, pbrBufs);
    destroyDynamicGiReflPbrHitShaders(assets, pbrSh.value);
    destroyDynamicGiReflTileBuffers(assets, tileBufs);
    destroyDynamicGiReflTileShaders(assets, tileSh.value);
  }, 30_000);
});

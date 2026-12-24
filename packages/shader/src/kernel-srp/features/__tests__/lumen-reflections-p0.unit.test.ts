import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RT_CUSTOM_HIT_SHARED_WGSL,
  WGSL_LUMEN_REFL_CLASSIFY_TILES,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SP_GATHER,
  WGSL_LUMEN_SP_SETUP_INDIRECT,
} from '../../../kernel/lumen-wgsl.js';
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
  buildLumenCustomHitShadeWgsl,
  createCustomHitBuffers,
  LUMEN_CUSTOM_EVAL_SURFACE_STRIDE_BYTES,
  LUMEN_CUSTOM_HIT_CLEAR_WGSL,
  LUMEN_CUSTOM_HIT_RESERVE_WGSL,
  LUMEN_CUSTOM_HIT_SCATTER_WGSL,
  registerCustomHitShaders,
} from '../lumen-custom-hit.js';
import {
  addLumenTiledReflectionPasses,
  computeReflTileCounts,
  computeReflTraceExtent,
  createLumenReflTileBuffers,
  destroyLumenReflTileBuffers,
  destroyLumenReflTileShaders,
  ensureLumenReflTileBuffers,
  importLumenReflTileHandles,
  type LumenReflectionDownsampleFactor,
  registerLumenReflTileShaders,
  WGSL_LUMEN_REFL_CLEAR_EMPTY_TILES,
  WGSL_LUMEN_REFL_CLEAR_TRACE_TILES,
} from '../lumen-reflection-passes.js';
import { addLumenSecondaryReflPasses } from '../lumen-secondary-reflections.js';

function makeStubAssets(): {
  readonly assets: KernelAssetApi;
  readonly destroyedBuffers: BufferId[];
  readonly destroyedShaders: ShaderProgramId[];
} {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  let nextSamp = 2000;
  const destroyedBuffers: BufferId[] = [];
  const destroyedShaders: ShaderProgramId[] = [];
  const assets = {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => {},
    createBuffer: () => ok(nextBuf++ as BufferId),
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
  return { assets, destroyedBuffers, destroyedShaders };
}

function makeRecordingBuilder() {
  let nextHandle = 1;
  const computePasses: {
    readonly name: string;
    readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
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
        readonly prepare?: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
        readonly encode?: ((pass: unknown, frame: KernelStandardPipelineFrame) => void) | undefined;
      },
    ) => {
      computePasses.push({ name, when: spec.when, prepare: spec.prepare, encode: spec.encode });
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

describe('P0-4: refl-trace-hwrt want_sc LightingMode parity (UE 5.9.0)', () => {
  it('always evaluates Surface Cache in surface-cache mode and removes bogus path_rough >= 0.4 cutoff', () => {
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).not.toContain('!may_recurse');
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).not.toContain('path_rough >= 0.4');
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain('(lighting_mode == 0u) ||');
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain(
      '(lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE))',
    );
    // Surface-cache mode must never spawn recursive reflection bounces (UE FRecursiveReflectionTraces = false).
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain('(lighting_mode != 0u) &&');
    // Custom hit enqueue packs bounce + quantized path_rough into upper 16 bits of meta0.w.
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain('((bounce & 0xffu) << 16u)');
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain(
      '((u32(saturate(path_rough) * 255.0 + 0.5) & 0xffu) << 24u)',
    );
  });
});

describe('P0-6: Custom Surface Hit Lighting Parity (Fog, ClearCoat/Anisotropy/GeomNormal, Bounce-2, Secondary Refl)', () => {
  it('extends RtEvalSurface to 80 bytes with clearcoat_aniso + geometry_normal and keeps auto-BGL <= 32', () => {
    expect(LUMEN_CUSTOM_EVAL_SURFACE_STRIDE_BYTES).toBe(80);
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
    const shadeRefl = buildLumenCustomHitShadeWgsl('refl');
    expect(shadeRefl).toContain('lumen_get_fog_on_luminance(');
    expect(shadeRefl).toContain('let geom_n = oct_unpack_snorm2x16(ev.normal_flags.w);');
    expect(shadeRefl).toContain(
      'let cc_val = vec2<f32>(saturate(ev.clearcoat_aniso.x), clamp(ev.clearcoat_aniso.y, 0.04, 1.0));',
    );
    expect(shadeRefl).toContain('let aniso_val = clamp(ev.clearcoat_aniso.z, -1.0, 1.0);');
    expect(shadeRefl).toContain('rt_eval_ggx_spec_aniso(');
    expect(shadeRefl).not.toContain('vec2<f32>(0.0),\n      mc_idx,');
    // Bounce-2 continuation for glossy custom hits
    expect(shadeRefl).toContain('sample_ggx_vndf(');
    expect(shadeRefl).toContain('rt_trace_primary_masked(b2_origin, next_rd');
    expect(shadeRefl).toContain('lumen_eval_surface_cache_fast_dist(b2_inst');
    expect(shadeRefl).toContain('rt_trace_far_field_continuation(');
    expect(shadeRefl).toContain('lumen_sample_sky(next_rd, 0.0, t_sky_env, s_lin, u_lumen)');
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

    const res = addLumenSecondaryReflPasses(
      builder,
      {
        name: 'lumen',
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
    const clearIdx = names.indexOf('lumen.slw.refl.custom-hit-clear');
    const hwrtIdx = names.indexOf('lumen.slw.refl-trace-hwrt');
    const shadeIdx = names.indexOf('lumen.slw.refl.custom-hit-shade');
    const resolveIdx = names.indexOf('lumen.slw.refl-resolve');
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

  it('prevents 1x1 ray truncation in setup-indirect and supports 1x1 mirror skip + PrevSceneColor + UE vignette', () => {
    expect(WGSL_LUMEN_SP_SETUP_INDIRECT).toContain('let explicit_cap = atomicLoad(&sp_ctrl[2]);');
    expect(WGSL_LUMEN_SP_SETUP_INDIRECT).toContain('fn cs_main_refl()');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('atomicStore(&refl_ctrl[2], max_rays);');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('lumen_compute_hit_vignette_from_screen_pos(');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('let ss_dist = min(max_dist, 64.0);');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain(
      'trace_screen_space_hzb_ex(origin, rd, ss_dist, u_rnd.z, 40, 0.0',
    );
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('var t_prev_scene_color: texture_2d<f32>;');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('fn cs_main_tiled(');
    expect(WGSL_LUMEN_REFL_RESOLVE).toContain('if (is_full_res)');
    expect(WGSL_LUMEN_REFL_RESOLVE).toContain('if (roughness <= 0.05)');
    expect(WGSL_LUMEN_REFL_RESOLVE).toContain('fn cs_main_tiled(');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('fn cs_main_tiled(');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain(
      'let is_full_res_mirror = (downsample_factor == 1u) && (roughness <= 0.05);',
    );
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('fn cs_main_tiled(');
    expect(WGSL_LUMEN_REFL_CLASSIFY_TILES).toContain('fn cs_init_indirect()');
    expect(WGSL_LUMEN_REFL_CLASSIFY_TILES).toContain('fn cs_classify_tiles(');
    expect(WGSL_LUMEN_REFL_CLASSIFY_TILES).toContain('fn cs_classify_trace_tiles_2x2(');
  });

  it('wires full tile-classified indirect reflection graph and toggles 2x2 trace-tile pass dynamically', () => {
    const { assets, destroyedBuffers, destroyedShaders } = makeStubAssets();
    const shRes = registerLumenReflTileShaders(assets, 'lumen');
    expect(shRes.ok).toBe(true);
    if (!shRes.ok) return;

    const tileBufs = createLumenReflTileBuffers();
    expect(ensureLumenReflTileBuffers(assets, 'lumen', tileBufs, 1280, 720)).toBe(true);
    // Re-calling at same dims is a no-op.
    const prevActiveBuf = tileBufs.activeTiles;
    expect(ensureLumenReflTileBuffers(assets, 'lumen', tileBufs, 1280, 720)).toBe(true);
    expect(tileBufs.activeTiles).toBe(prevActiveBuf);

    const { builder, computePasses } = makeRecordingBuilder();
    const tghRes = importLumenReflTileHandles(builder, 'lumen', () => {}, tileBufs, 1 as BufferId);
    expect(tghRes.ok).toBe(true);
    if (!tghRes.ok) return;

    const chBufsRes = createCustomHitBuffers(assets, 'lumen');
    expect(chBufsRes.ok).toBe(true);
    if (!chBufsRes.ok) return;

    let ds: LumenReflectionDownsampleFactor = 1;
    const mkTex = (name: string) =>
      ({
        id: Math.floor(Math.random() * 1000) + 10,
        name,
        format: 'rgba16float',
      }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (name: string) =>
      ({ id: Math.floor(Math.random() * 1000) + 10, name }) as unknown as KernelGraphBufferHandle;

    const addRes = addLumenTiledReflectionPasses(builder, {
      name: 'lumen',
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
      'lumen.refl-tile-init',
      'lumen.refl-classify-tiles',
      'lumen.refl-classify-trace-tiles-2x2',
      'lumen.refl-clear-unused-trace-tiles',
      'lumen.refl-trace',
      'lumen.refl-setup-indirect',
      'lumen.refl-trace-hwrt',
      'lumen.refl-clear-empty-tiles',
      'lumen.refl-resolve',
      'lumen.refl-denoise',
      'lumen.refl-spatial',
    ]);

    const cls2Pass = computePasses.find((p) => p.name === 'lumen.refl-classify-trace-tiles-2x2');
    expect(cls2Pass?.when?.({} as KernelStandardPipelineFrame)).toBe(false);
    ds = 2;
    expect(cls2Pass?.when?.({} as KernelStandardPipelineFrame)).toBe(true);

    // Verify refl-trace binds prevSceneColor (slot 21) and traceTiles (slot 22) at 2x2.
    const { res, boundByBg } = makeStubPrepareRes();
    const tracePass = computePasses.find((p) => p.name === 'lumen.refl-trace');
    tracePass?.prepare?.({} as KernelStandardPipelineFrame, res);
    const traceSlots = boundByBg.get(1);
    expect(traceSlots?.has(21)).toBe(true);
    expect(traceSlots?.get(22)).toBe(`buf:${tileBufs.traceTiles}`);

    destroyLumenReflTileBuffers(assets, tileBufs);
    destroyLumenReflTileShaders(assets, shRes.value);
    expect(destroyedBuffers.length).toBe(9);
    expect(destroyedShaders.length).toBe(10);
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
      ['refl-classify-tiles', WGSL_LUMEN_REFL_CLASSIFY_TILES],
      ['refl-clear-trace-tiles', WGSL_LUMEN_REFL_CLEAR_TRACE_TILES],
      ['refl-clear-empty-tiles', WGSL_LUMEN_REFL_CLEAR_EMPTY_TILES],
      ['refl-trace-v2', WGSL_LUMEN_REFL_TRACE_V2],
      ['refl-resolve', WGSL_LUMEN_REFL_RESOLVE],
      ['refl-denoise', WGSL_LUMEN_REFL_DENOISE],
      ['refl-spatial', WGSL_LUMEN_REFL_SPATIAL],
      ['setup-indirect', WGSL_LUMEN_SP_SETUP_INDIRECT],
      ['sp-gather-compat', WGSL_LUMEN_SP_GATHER],
      ['custom-hit-clear', LUMEN_CUSTOM_HIT_CLEAR_WGSL],
      ['custom-hit-reserve', LUMEN_CUSTOM_HIT_RESERVE_WGSL],
      ['custom-hit-scatter', LUMEN_CUSTOM_HIT_SCATTER_WGSL],
      ['custom-hit-eval', customEvalWgsl ?? ''],
    ];
    for (const [label, source] of shaders) {
      const res = await compileShader(source, { id: `test::lumen-refl-p0::${label}` });
      expect(res.ok, `${label} failed Naga: ${JSON.stringify(res.error)}`).toBe(true);
    }
  }, 30_000);

  it('imports prevSceneColor and internal-res history textures with fullSizeDesc under TSR renderScale < 1', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(resolve(import.meta.dirname, '../lumen-hwrt-feature.ts'), 'utf8');
    const fnStart = src.indexOf('function importLumenScratchAndHistory(');
    const fnEnd = src.indexOf('function importLumenVelocity(');
    const body = src.slice(fnStart, fnEnd);
    expect(body).toContain('fullSizeDesc: LumenTextureSizeDesc');
    expect(body).toContain("const fmt = k === 'prevSceneColor' ? hdrFormat : 'rgba16float';");
    expect(body).toContain('fullSizeDesc,');
  });

  it('enables UE 5.9.0 Screen-Space HZB Traces for Single-Layer Water via cs_main_secondary and prevSceneColor', () => {
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('fn cs_main_secondary(');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('let do_ss = has_mr || allow_prev_sc;');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain(
      'refl_trace_core(vec2<i32>(gid.xy), lid.xy, t_prev_scene_color, true);',
    );
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain(
      'let normal_ok = select(dot(hist_n, -rd) > -0.10, dot(ss_hit_n, hist_n) >= 0.5, has_mr);',
    );

    const { assets } = makeStubAssets();
    const { builder, computePasses } = makeRecordingBuilder();
    const mkTex = (id: number) => ({ id }) as unknown as KernelGraphTextureHandle;
    const mkBuf = (id: number) => ({ id }) as unknown as KernelGraphBufferHandle;
    const prevSceneColor = mkTex(777);

    const addRes = addLumenSecondaryReflPasses(
      builder,
      {
        name: 'kernel.lumen-hwrt',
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

    const tracePass = computePasses.find((p) => p.name === 'kernel.lumen-hwrt.slw.refl-trace');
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

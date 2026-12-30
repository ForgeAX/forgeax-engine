import { describe, expect, it } from 'vitest';
import { parse, validate } from '../../../../../shader-compiler/src/naga/index';
import { SC_CARDS_3D_VIS_WGSL } from '../../../feature-dynamic-gi.js';
import {
  PIPELINE_WGSL_ASSETS,
  WGSL_DYNAMIC_GI_SC_BATCH_DIRECT,
  WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES,
  WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST,
  WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST,
  WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX,
  WGSL_DYNAMIC_GI_SC_COMBINE,
  WGSL_DYNAMIC_GI_SC_DIRECT_HWRT,
  WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT,
  WGSL_DYNAMIC_GI_SC_RAD_FILTER,
  WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE,
  WGSL_DYNAMIC_GI_SC_RAD_TO_SH,
  WGSL_DYNAMIC_GI_SC_RAD_TRACE,
  WGSL_DYNAMIC_GI_SC_SELECT_BUCKET,
  WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN,
  WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
  WGSL_DYNAMIC_GI_SC_TILE_DEPTH_RANGES,
} from '../../../kernel/index.js';
import { composeWgslModules } from '../../../wgsl-slice-helpers.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelBufferDesc,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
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
import type { KernelStandardCloudShadow, KernelStandardPipelineFrame } from '../../types.js';
import {
  addScDirectLightingGraphPasses,
  computeScCardShadowBias,
  computeScDirectBudgets,
  computeScRadDispatchGroups,
  createScDirectResources,
  destroyScDirectResources,
  ensureScDirectBuffers,
  importScDirectHandles,
  isScVisibleToLight,
  packScDirectUniforms,
  packScRadProbeCoords,
  packScRadProbeMeta,
  packScShadowMask16,
  packScShadowTrace,
  resolveScCloudShadow,
  SC_RAD_HWRT_NORMAL_BIAS_M,
  SC_RAD_HWRT_RAY_BIAS_M,
  SC_SHADOW_END_BIAS_M,
  SC_SHADOW_MASK_TILE_DWORDS,
  SC_SHADOW_RAY_BIAS_M,
  SC_UBO_BYTES,
  unpackScRadProbeCoords,
  unpackScRadProbeMeta,
  unpackScShadowMask16Complete,
  unpackScShadowMask16Rgb,
  unpackScShadowTrace,
} from '../dynamic-gi-surface-cache-passes.js';

function createFakeAssetApi() {
  let nextShader = 1;
  let nextBuf = 100;
  const createdBufs = new Map<number, KernelBufferDesc>();
  const destroyedBufs = new Set<number>();
  const destroyedShaders = new Set<number>();
  const api = {
    registerShaderProgram: () => ok(nextShader++ as ShaderProgramId),
    destroyShaderProgram: (id: ShaderProgramId) => {
      destroyedShaders.add(id as number);
      return ok(undefined);
    },
    createBuffer: (desc: KernelBufferDesc) => {
      const id = nextBuf++;
      createdBufs.set(id, desc);
      return ok(id as BufferId);
    },
    destroyBuffer: (id: BufferId) => {
      destroyedBufs.add(id as number);
      return ok(undefined);
    },
  } as unknown as KernelAssetApi;
  return { api, createdBufs, destroyedBufs, destroyedShaders };
}

function makeFakeFrame(): KernelStandardPipelineFrame {
  return {
    camera: {
      position: [1, 2, 3],
      viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    },
    lights: [],
    preExposure: 1.0,
  } as unknown as KernelStandardPipelineFrame;
}

describe('P0-5: Surface Cache Direct Shadow 4B Packed Traces, CULL_FRONT_FACING & Bias', () => {
  it('packs and unpacks 4-byte ShadowTrace matching bit layout', () => {
    const cases: readonly [number, number, number, number][] = [
      [0, 0, 0, 0],
      [1, 7, 0, 1],
      [65535, 3, 5, 1],
      [0xffffff, 7, 7, 3],
      [123456, 4, 2, 0],
    ];
    for (const [lt, x, y, ds] of cases) {
      const packed = packScShadowTrace(lt, x, y, ds);
      expect(packed).toBe(((lt & 0xffffff) | (x << 24) | (y << 27) | (ds << 30)) >>> 0);
      const unpacked = unpackScShadowTrace(packed);
      expect(unpacked).toEqual({
        lightTileIndex: lt,
        coordX: x,
        coordY: y,
        downsampleLevel: ds,
      });
    }
  });

  it('caps radiosity work at the shared card tile buffer under asymmetric budgets', () => {
    const { api, createdBufs } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 4096, 8, {
      directUpdateFactor: 256,
      radiosityUpdateFactor: 1,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    try {
      packScDirectUniforms(makeFakeFrame(), sc, 1);
      const capacity = sc.budgets.maxCardTiles;
      expect(createdBufs.get(sc.bufs.cardTiles as number)?.size).toBe(16 * capacity);
      expect(sc.budgets.maxRadUpdateTiles).toBeGreaterThan(capacity);
      expect(sc.radUboU32[2]).toBe(capacity);
      expect(sc.uboU32[2]).toBe(capacity);
    } finally {
      destroyScDirectResources(api, sc);
    }
  });

  it('lifts maxShadowTraces to uncapped 64 * maxLightTiles at 4B/trace (<= 16 MiB at 4096)', () => {
    for (const atlasSize of [128, 1024, 2048, 3584, 4096]) {
      const b = computeScDirectBudgets(atlasSize, 8);
      expect(b.maxShadowTraces).toBe(Math.max(b.maxLightTiles * 64, 1024));
      expect(b.maxShadowTraces * 4).toBeLessThanOrEqual(16 * 1024 * 1024);
    }
    const b4096 = computeScDirectBudgets(4096, 8);
    expect(b4096.maxLightTiles).toBe(65536);
    expect(b4096.maxShadowTraces).toBe(4_194_304);
    expect(b4096.maxShadowTraces * 4).toBe(16 * 1024 * 1024);
  });

  it('uses light-direction shadow bias (1cm base + 2x slope) and CULL_FRONT_FACING (0x20u)', () => {
    expect(SC_SHADOW_RAY_BIAS_M).toBe(0.01);
    expect(SC_SHADOW_END_BIAS_M).toBe(0.01);
    expect(computeScCardShadowBias(1.0)).toBeCloseTo(0.01, 6);
    expect(computeScCardShadowBias(0.5)).toBeCloseTo(0.02, 6);
    expect(computeScCardShadowBias(0.0)).toBeCloseTo(0.03, 6);

    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain('s_shadow_traces: array<u32>;');
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'sc_pack_shadow_trace(lt_idx, trace_lx, trace_ly, ds_level)',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain('s_shadow_traces: array<u32>;');
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      '@group(0) @binding(17) var<storage, read> s_light_tiles: array<ScLightTile>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      'const SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT: u32 = 0x04u;',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      'const SC_RAY_FLAG_CULL_FRONT_FACING: u32 = 0x20u;',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      'SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT | SC_RAY_FLAG_CULL_FRONT_FACING',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      'sc_card_world_pos_for_shadowing(wp, ev.ray_dir, wn, shadow_ray_bias)',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).not.toContain('texel_m * 0.35');
  });
});

describe('P0-7: Persistent Full-Atlas Radiosity Buffers & Cross-Page Probe Resolution', () => {
  it('allocates persistent physical-atlas Radiosity buffers <= 64 MiB and recreates/disposes cleanly', () => {
    const { api, createdBufs, destroyedBufs } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 4096, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    expect(sc.budgets.probeAtlasSize).toBe(1024);
    expect(sc.budgets.directUpdateFactor).toBe(32);
    expect(sc.budgets.radiosityUpdateFactor).toBe(64);

    const byLabel = new Map<string, number>();
    for (const [, desc] of createdBufs) {
      byLabel.set(desc.label ?? '', desc.size);
      expect(desc.size).toBeLessThanOrEqual(64 * 1024 * 1024);
    }
    expect(byLabel.get('dynamic-gi.sc.shadowTraces')).toBe(16 * 1024 * 1024);
    expect(byLabel.get('dynamic-gi.sc.radProbeMeta')).toBe(4 * 1024 * 1024);
    expect(byLabel.get('dynamic-gi.sc.radTraceRad')).toBe(64 * 1024 * 1024);
    expect(byLabel.get('dynamic-gi.sc.radProbeSh')).toBe(24 * 1024 * 1024);
    expect(byLabel.get('dynamic-gi.sc.radTraceFilt')).toBe(1 * 1024 * 1024);

    const oldMetaId = sc.bufs.radProbeMeta as number;
    const oldTraceId = sc.bufs.radTraceRad as number;
    const oldShId = sc.bufs.radProbeSh as number;

    // Resize to 2048 with custom scalability update factors: old persistent buffers destroyed, new sized cleanly.
    ensureScDirectBuffers(api, 'dynamic-gi', sc, 2048, 8, {
      directUpdateFactor: 16,
      radiosityUpdateFactor: 32,
    });
    expect(destroyedBufs.has(oldMetaId)).toBe(true);
    expect(destroyedBufs.has(oldTraceId)).toBe(true);
    expect(destroyedBufs.has(oldShId)).toBe(true);
    expect(sc.budgets.probeAtlasSize).toBe(512);
    expect(sc.budgets.directUpdateFactor).toBe(16);
    expect(sc.budgets.radiosityUpdateFactor).toBe(32);
    expect(createdBufs.get(sc.bufs.radTraceRad as number)?.size).toBe(16 * 1024 * 1024);
    expect(createdBufs.get(sc.bufs.radProbeSh as number)?.size).toBe(6 * 1024 * 1024);

    // Pack UBOs and verify defaults & custom update factors + 1cm shadow bias.
    packScDirectUniforms(
      makeFakeFrame(),
      sc,
      12,
      [1, 1, 1],
      -1,
      0,
      0,
      0,
      [0, 0, 0, 0],
      1.0,
      [0, 10000, 5, 200],
      32,
      16,
    );
    expect(sc.uboU32[7]).toBe(16);
    expect(sc.radUboU32[7]).toBe(32);
    expect(sc.uboF32[13]).toBeCloseTo(0.01, 6);

    const finalShId = sc.bufs.radProbeSh as number;
    destroyScDirectResources(api, sc);
    expect(destroyedBufs.has(finalShId)).toBe(true);
    expect(sc.bufs.radProbeSh).toBe(0);
    expect(sc.bufs.radTraceRad).toBe(0);
    expect(sc.bufs.radProbeMeta).toBe(0);
  });

  it('packs probe metadata and resolves cross-page probe coordinates across 128x128 boundaries', () => {
    expect(packScRadProbeMeta(false, 2, 3, 42)).toBe(0);
    const meta = packScRadProbeMeta(true, 3, 2, 12345);
    expect(unpackScRadProbeMeta(meta)).toEqual({
      valid: true,
      chosenDx: 3,
      chosenDy: 2,
      frameTag: 12345,
    });

    // Simulate a 2x2 multi-page card with 0.5-texel border expansion (128x128 = 32x32 probes/page).
    const pagesX = 2;
    const borderU = (0.5 * 1.0) / (128 * pagesX);
    const page0Uv = [0, 0.5 + borderU] as const;
    const page1Uv = [0.5 - borderU, 1.0] as const;
    const centerPage0 = Math.floor((page0Uv[0] + page0Uv[1]) * 0.5 * pagesX);
    const centerPage1 = Math.floor((page1Uv[0] + page1Uv[1]) * 0.5 * pagesX);
    expect(centerPage0).toBe(0);
    expect(centerPage1).toBe(1);

    // Probe 31 on page 0 + offset (+1, 0) crosses cleanly to probe 0 on page 1!
    const nbProbeInCardX = centerPage0 * 32 + 31 + 1;
    const nbPageX = Math.floor(nbProbeInCardX / 32);
    const nbProbeInPageX = nbProbeInCardX - nbPageX * 32;
    expect(nbPageX).toBe(1);
    expect(nbProbeInPageX).toBe(0);

    // Confirm shaders use s_page_table + s_page_state (stride 2) + compacted s_rad_probes + persistent buffers.
    expect(WGSL_DYNAMIC_GI_SC_SPLICE_TILES).toContain('s_rad_probe_meta: array<u32>;');
    expect(WGSL_DYNAMIC_GI_SC_SPLICE_TILES).toContain('s_rad_probes: array<ScRadProbeItem>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain('s_rad_probes: array<ScRadProbeItem>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain('s_rad_trace_rad: array<u32>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_FILTER).toContain('s_page_table: array<vec2<u32>>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_FILTER).toContain(
      'sc_rad_probe_meta_valid(nb_meta, nb_last_rad_frame)',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TO_SH).toContain('s_rad_probe_sh: array<u32>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).toContain('s_page_table: array<vec2<u32>>;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).toContain(
      'sc_rad_page_coord_in_card(page, res_pages)',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).toContain(
      'coord_in_card = cur_page_coord * page_size_tex',
    );
  });

  it('P0-07: applies CachedLightingPreExposure before RGB9E5/FP16 SH and guards sc-cards-3d-vis single un-exposure', () => {
    // radiosity-trace multiplies by CachedLightingPreExposure BEFORE clamping to pre-exposed radiance (<= 65000 FP16 cap) and RGB9E5 packing.
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'let cached_pre_exp = select(1.0, u_sc_dir.cam_pos_pre_exp.w, u_sc_dir.cam_pos_pre_exp.w > 0.0);',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'let max_rad_pre_exp = min(40.0 * one_over_pre_exp * cached_pre_exp, 65000.0);',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'let pre_exposed_rad = max(rad, vec3<f32>(0.0)) * cached_pre_exp;',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'let clamped_rad = dynamic_gi_clamp_ray_intensity(pre_exposed_rad, max_rad_pre_exp);',
    );

    // Pre-exposed prev indirect is stashed directly without un-exposing into FP16; integrate removes redundant late pre_exp.
    expect(WGSL_DYNAMIC_GI_SC_SPLICE_TILES).not.toContain('u_sc_dir.tuning.x');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TO_SH).not.toContain('u_sc_dir.tuning.x');
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).not.toContain('blended_e * pre_exp');
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).toContain(
      'let scaled_e = clamp(sc_make_finite3(blended_e), vec3<f32>(0.0), vec3<f32>(64000.0));',
    );

    // Bright sunlight scenario: linear radiance 100,000 cd/m^2 at cachedPreExposure = 0.001 stays at 40.0 (no RGB9E5/FP16 overflow).
    const sunLinearRad = 100_000.0;
    const cachedPreExp = 0.001;
    const oneOverPreExp = 1.0 / cachedPreExp;
    const preExposed = sunLinearRad * cachedPreExp;
    const clamped = Math.min(preExposed, Math.min(40.0 * oneOverPreExp * cachedPreExp, 65000.0));
    expect(clamped).toBe(40.0);
    const maxShL0 = 2 * Math.PI * 0.28209479 * clamped;
    expect(maxShL0).toBeLessThan(65504);

    // common.wgsl safely guards u_sc.atlas_pre_exp.w and un-exposes emissive/direct/indirect/final exactly once.
    const scCommon = PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/common'];
    expect(scCommon).toContain(
      'let inv_pre_exp = select(1.0, u_sc.atlas_pre_exp.w, u_sc.atlas_pre_exp.w > 0.0);',
    );
    expect(scCommon).toContain('emi_acc += max(raw_emi, vec3<f32>(0.0)) * inv_pre_exposure * w;');
    expect(scCommon).toContain('dir_acc += max(raw_dir, vec3<f32>(0.0)) * inv_pre_exposure * w;');
    expect(scCommon).toContain('ind_acc += max(raw_ind, vec3<f32>(0.0)) * inv_pre_exposure * w;');
    expect(scCommon).toContain('fin_acc += max(raw_fin, vec3<f32>(0.0)) * inv_pre_exposure * w;');
    const sc3dVisCodeNoComments = SC_CARDS_3D_VIS_WGSL.replace(/\/\/.*$/gm, '');
    expect(sc3dVisCodeNoComments).not.toContain('u_sc.atlas_pre_exp.w');
  });

  it('P0-10: enforces stride-2 s_page_state temporal indices, 2x2 ALL shadow test + WG compaction, blue noise & 0.1cm bias', () => {
    // Stride-2 vec4<u32> (stride-8 u32) s_page_state across every reader/writer.
    for (const [label, src] of [
      ['build-priority-hist', WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST],
      ['build-update-list', WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST],
      ['shadow-mask-atten', WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN],
      ['splice-tiles', WGSL_DYNAMIC_GI_SC_SPLICE_TILES],
      ['radiosity-filter', WGSL_DYNAMIC_GI_SC_RAD_FILTER],
      ['radiosity-integrate', WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE],
    ] as const) {
      expect(src, `${label} stride-2 bounds`).toContain('arrayLength(&s_page_state) >> 1u');
      expect(src, `${label} no stride-1 state_slot`).not.toContain('s_page_state[state_slot]');
      expect(src, `${label} no stride-1 nb_state_slot`).not.toContain(
        's_page_state[nb_state_slot]',
      );
    }
    // BUG-10: feedback-compact binds s_page_state as array<atomic<u32>> (stride 8 u32 = stride 2 vec4).
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain('s_page_state: array<atomic<u32>>;');
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain('arrayLength(&s_page_state) >> 3u');
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain(
      'atomicCompareExchangeWeak(&s_page_state[z_word_idx]',
    );

    // build-update-list increments .x (Direct) and .y (Radiosity), resetting to 0 on just_captured.
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain(
      's_page_state[temp_idx].x = select(prev_dir_temporal + 1u, 0u, just_captured);',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain(
      's_page_state[temp_idx].y = select(prev_ind_temporal + 1u, 0u, just_captured);',
    );

    // shadow-mask-atten: per-page direct_temporal_index, ALL-4 quad test, workgroup compaction.
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'direct_temporal_idx = s_page_state[state_slot * 2u + 1u].x;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'var<workgroup> wg_quad_all_trace: array<atomic<u32>, 16>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'atomicStore(&wg_quad_all_trace[q_idx], 0u);',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'emit_trace = (sub_quad_idx == (direct_temporal_idx & 3u));',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'var<workgroup> wg_traces: array<u32, 64>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'let global_off = atomicAdd(&ctx.shadow_trace_count, wg_count);',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).not.toContain('wg_quad_need');
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).not.toContain('u_sc_dir.tuning.z');

    // radiosity-trace: per-probe blue noise + 0.1cm (0.001m) bias + AvoidSelfIntersections retained.
    expect(SC_RAD_HWRT_RAY_BIAS_M).toBe(0.001);
    expect(SC_RAD_HWRT_NORMAL_BIAS_M).toBe(0.001);
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain('const RAD_HWRT_RAY_BIAS_M: f32 = 0.001;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain('const RAD_HWRT_NORMAL_BIAS_M: f32 = 0.001;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'let ray_origin = wp + wn * RAD_HWRT_NORMAL_BIAS_M;',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'rad_trace_near_field(ray_origin, ray_dir, RAD_HWRT_RAY_BIAS_M, max_dist, tri_len)',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'const RAD_SKIP_BACK_FACE_HIT_DIST: f32 = 0.05;',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'const RAD_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain(
      'fn rad_probe_blue_noise(probe_coord: vec2<u32>',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_TO_SH).toContain(
      'fn sc_rad_probe_blue_noise(probe_coord: vec2<u32>',
    );
  });

  it('P0-11: culls invalid radiosity probes and packs dense indirect dispatch args for near-100% occupancy', () => {
    // Pack/unpack ScRadProbeItem.packed_coords across full 11-bit probe atlas coordinates.
    const packed = packScRadProbeCoords(1, 1, 7, 5, 1023, 512);
    expect(unpackScRadProbeCoords(packed)).toEqual({
      px: 1,
      py: 1,
      chosenDx: 7,
      chosenDy: 5,
      probeAx: 1023,
      probeAy: 512,
    });

    // Dense dispatch group sizing at HemiRes=3 (9 rays/probe) and HemiRes=4 (16 rays/probe).
    expect(computeScRadDispatchGroups(0, 3)).toEqual({ traceAndFilterGroups: 0, toShGroups: 0 });
    expect(computeScRadDispatchGroups(100, 3)).toEqual({
      traceAndFilterGroups: Math.ceil((100 * 9) / 64), // 15 WGs vs 100 WGs previously (6.67x denser!)
      toShGroups: Math.ceil(100 / 64), // 2 WGs vs 100 WGs previously (50x denser!)
    });
    expect(computeScRadDispatchGroups(64, 4)).toEqual({
      traceAndFilterGroups: 16,
      toShGroups: 1,
    });

    // Verify radProbes buffer allocation & lifecycle.
    const { api, createdBufs, destroyedBufs } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 4096, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    expect(sc.budgets.maxRadProbes).toBe(sc.budgets.maxRadTiles * 4);
    expect(createdBufs.get(sc.bufs.radProbes as number)?.size).toBe(
      (sc.budgets.maxRadProbes + 1) * 16,
    );
    const probesBufId = sc.bufs.radProbes as number;
    destroyScDirectResources(api, sc);
    expect(destroyedBufs.has(probesBufId)).toBe(true);
    expect(sc.bufs.radProbes).toBe(0);

    // Verify WGSL dense compaction entrypoints and consumers.
    expect(WGSL_DYNAMIC_GI_SC_SPLICE_TILES).toContain('fn cs_build_radiosity_tiles(');
    expect(WGSL_DYNAMIC_GI_SC_SPLICE_TILES).toContain('fn cs_rad_indirect_args()');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TRACE).toContain('let global_ray_idx = wid.x * 64u + lidx;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_FILTER).toContain('let global_ray_idx = wid.x * 64u + lidx;');
    expect(WGSL_DYNAMIC_GI_SC_RAD_TO_SH).toContain('let probe_list_idx = gid.x;');
  });

  it('P0-13: packs cloud shadow uniforms (zero when inactive) and samples Beer-Lambert transmittance in Direct Lighting', () => {
    expect(SC_UBO_BYTES).toBe(624);
    const { api } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 1024, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    const frame = makeFakeFrame();

    // Inactive cloud shadow zeros lanes 140..155 (strength <= 0 early-out in WGSL).
    expect(resolveScCloudShadow(frame)).toBeUndefined();
    packScDirectUniforms(frame, sc, 1);
    for (let i = 140; i < 156; i++) {
      expect(sc.uboF32[i]).toBe(0);
    }

    // Active cloud shadow packs origin/extent, right/depth, up/strength, directionToLight cleanly.
    const cloudShadow: KernelStandardCloudShadow = {
      texture: 77 as TextureId,
      origin: [10, 500, -20],
      right: [1, 0, 0],
      up: [0, 0, -1],
      directionToLight: [0, 1, 0],
      extentMeters: 40000,
      depthMeters: 600000,
      strength: 0.85,
    };
    const frameWithCloud = Object.assign({}, frame, { cloudShadow });
    expect(resolveScCloudShadow(frameWithCloud)).toBe(cloudShadow);
    packScDirectUniforms(frameWithCloud, sc, 2);
    expect(sc.uboF32[140]).toBeCloseTo(10, 5);
    expect(sc.uboF32[141]).toBeCloseTo(500, 5);
    expect(sc.uboF32[142]).toBeCloseTo(-20, 5);
    expect(sc.uboF32[143]).toBeCloseTo(40000, 5);
    expect(sc.uboF32[147]).toBeCloseTo(600000, 5);
    expect(sc.uboF32[151]).toBeCloseTo(0.85, 5);
    expect(sc.uboF32[153]).toBeCloseTo(1, 5);

    // Zero strength disables cloud shadow cleanly.
    const zeroStrengthFrame = Object.assign({}, frame, {
      cloudShadow: { ...cloudShadow, strength: 0 },
    });
    expect(resolveScCloudShadow(zeroStrengthFrame)).toBeUndefined();

    // Verify WGSL bindings, Beer-Lambert formula, pre-shadow HWRT ray skip, and packed RGB555 consumption.
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      '@group(0) @binding(14) var t_cloud_shadow: texture_2d<f32>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'combined *= sc_eval_cloud_shadow(t_cloud_shadow, u_sc_dir, ev.ray_dir, wp);',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'if (!sc_is_visible_to_light(combined))',
    );
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).not.toContain('var t_cloud_shadow');
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).not.toContain('sc_eval_cloud_shadow(t_cloud_shadow');
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).toContain('direct_e += ev.irradiance * shadow_rgb;');
    destroyScDirectResources(api, sc);
  });

  it('R5-P0-01: packs 16-bit RGB555+1b shadow masks, updates via CAS, culls pre-shadow LF/IES/Cookie/Cloud, and shrinks batch-direct bindings', () => {
    expect(SC_SHADOW_MASK_TILE_DWORDS).toBe(32);

    // Pack/unpack RGB555+1b round-trip, HDR clamping, and visibility predicate.
    const zeroComplete = packScShadowMask16(0, 0, 0, true);
    expect(zeroComplete).toBe(0x8000);
    expect(unpackScShadowMask16Complete(zeroComplete)).toBe(true);
    expect(unpackScShadowMask16Rgb(zeroComplete)).toEqual([0, 0, 0]);
    expect(isScVisibleToLight(unpackScShadowMask16Rgb(zeroComplete))).toBe(false);

    const whiteIncomplete = packScShadowMask16(1.5, 1.0, 2.0, false);
    expect(whiteIncomplete).toBe(0x7fff);
    expect(unpackScShadowMask16Complete(whiteIncomplete)).toBe(false);
    expect(unpackScShadowMask16Rgb(whiteIncomplete)).toEqual([1, 1, 1]);
    expect(isScVisibleToLight(unpackScShadowMask16Rgb(whiteIncomplete))).toBe(true);

    const colored = packScShadowMask16(0.25, 0.5, 0.75, false);
    const [r, g, b] = unpackScShadowMask16Rgb(colored);
    expect(r).toBeCloseTo(8 / 31, 5);
    expect(g).toBeCloseTo(16 / 31, 5);
    expect(b).toBeCloseTo(23 / 31, 5);

    // Simulate two concurrent texels (even/odd half-words) updating the same u32 via CAS without clobbering each other.
    let word =
      (packScShadowMask16(1.0, 0.5, 0.0, false) |
        (packScShadowMask16(0.0, 0.5, 1.0, false) << 16)) >>>
      0;
    const applyCasHalf = (w: number, lane: 0 | 1, vis: number): number => {
      const shift = lane * 16;
      const m16 = (w >>> shift) & 0xffff;
      if (unpackScShadowMask16Complete(m16)) return w;
      const [cr, cg, cb] = unpackScShadowMask16Rgb(m16);
      const next16 = packScShadowMask16(cr * vis, cg * vis, cb * vis, true);
      const clearMask = ~(0xffff << shift) >>> 0;
      return ((w & clearMask) | (next16 << shift)) >>> 0;
    };
    word = applyCasHalf(word, 0, 1.0); // lane 0 lit
    word = applyCasHalf(word, 1, 0.0); // lane 1 shadowed
    expect(unpackScShadowMask16Complete(word & 0xffff)).toBe(true);
    expect(unpackScShadowMask16Rgb(word & 0xffff)[0]).toBeCloseTo(1.0, 5);
    expect(unpackScShadowMask16Rgb(word & 0xffff)[1]).toBeCloseTo(16 / 31, 5);
    expect(unpackScShadowMask16Complete(word >>> 16)).toBe(true);
    expect(unpackScShadowMask16Rgb(word >>> 16)).toEqual([0, 0, 0]);

    // shadowMaskTiles allocation halved to maxLightTiles * 32 * 4 = 8 MiB at 4096 atlas.
    const { api, createdBufs } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 4096, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    expect(createdBufs.get(sc.bufs.shadowMaskTiles as number)?.size).toBe(
      sc.budgets.maxLightTiles * 32 * 4,
    );
    expect(createdBufs.get(sc.bufs.shadowMaskTiles as number)?.size).toBe(8 * 1024 * 1024);

    // Shader contract checks: pre-shadow LF/IES/Cookie/Cloud in shadow-mask-atten, CAS in direct-hwrt, lean batch-direct.
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'var<workgroup> wg_mask: array<atomic<u32>, 32>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      '@group(0) @binding(15) var t_light_function_atlas: texture_2d<f32>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      '@group(0) @binding(20) var s_light_modifier: sampler;',
    );
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain('sc_eval_light_modulation(');
    expect(WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN).toContain(
      'sc_pack_shadow_mask16(factor, complete)',
    );

    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      '@group(0) @binding(14) var<storage, read_write> s_shadow_mask_tiles: array<atomic<u32>>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain('fn sc_update_shadow_mask16_vis(');
    expect(WGSL_DYNAMIC_GI_SC_DIRECT_HWRT).toContain(
      'atomicCompareExchangeWeak(&s_shadow_mask_tiles[slot]',
    );

    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).not.toContain('@binding(12)');
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).not.toContain('sc_eval_light_modulation');
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).toContain('sc_unpack_shadow_mask16_rgb(m16)');
    expect(WGSL_DYNAMIC_GI_SC_BATCH_DIRECT).toContain('sc_is_visible_to_light(shadow_rgb)');
    destroyScDirectResources(api, sc);
  });

  it('R5-P0-02 + BUG-01: computes exact Card-Local OBB extents, inline tile depth range, parallel GetGroupMax, and drops sc-tile-depth-ranges pass', () => {
    // Regression test for BUG-01 (old 2x under-sized extents on X, Y, Z):
    // Card has local extent (10, 10, 5), page is 16x16 texels covering full card UV [0, 1],
    // tile (0, 0) covers texels [0..7] -> UV [0, 0.5] -> local X in [-10, 0], Y in [0, +10].
    // With depth [0.0, 0.5] -> local Z in [0, +5].
    const ext = [10, 10, 5] as const;
    const uvMin = [0.0, 0.0] as const;
    const uvMax = [0.5, 0.5] as const;
    const dMin = 0.0;
    const dMax = 0.5;
    const localCenter = [
      (uvMin[0] + uvMax[0] - 1.0) * ext[0],
      (1.0 - (uvMin[1] + uvMax[1])) * ext[1],
      (1.0 - (dMin + dMax)) * ext[2],
    ] as const;
    const localExt = [
      Math.abs(uvMax[0] - uvMin[0]) * ext[0],
      Math.abs(uvMax[1] - uvMin[1]) * ext[1],
      (dMax - dMin) * ext[2],
    ] as const;
    expect(localCenter).toEqual([-5, 5, 2.5]);
    expect(localExt).toEqual([5, 5, 2.5]);

    const pointToBoxDistSq = (
      c: readonly [number, number, number],
      e: readonly [number, number, number],
      p: readonly [number, number, number],
    ): number => {
      const dx = Math.max(Math.abs(p[0] - c[0]) - e[0], 0);
      const dy = Math.max(Math.abs(p[1] - c[1]) - e[1], 0);
      const dz = Math.max(Math.abs(p[2] - c[2]) - e[2], 0);
      return dx * dx + dy * dy + dz * dz;
    };
    // A light placed at tile corner (-9.5, 9.5, 4.5) with range 1.0m:
    // Exact OBB distance = 0 (< 1.0^2 -> kept), whereas BUG-01 (half-sized ext [2.5, 2.5, 1.25]) gave dist^2 = 2^2+2^2+0.75^2 = 8.56 (> 1.0^2 -> falsely culled!).
    const cornerLight = [-9.5, 9.5, 4.5] as const;
    expect(pointToBoxDistSq(localCenter, localExt, cornerLight)).toBe(0);
    const buggyExt = [localExt[0] * 0.5, localExt[1] * 0.5, localExt[2] * 0.5] as const;
    expect(pointToBoxDistSq(localCenter, buggyExt, cornerLight)).toBeGreaterThan(1.0);

    // Shader contract checks for build-light-tiles: inline depth range, Card-Local OBB, parallel GetGroupMax.
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain(
      '@group(0) @binding(3) var<storage, read_write> s_card_tiles: array<ScCardTile>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain(
      '@group(0) @binding(10) var t_sc_depth: texture_2d<f32>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain('fn sc_point_to_box_dist_sq(');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain('dot(tile_world_ext, abs(light_n))');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain('fn sc_group_max_u32(');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain(
      'var<workgroup> wg_reduce: array<u32, 64>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).not.toContain('wg_cand_idx');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES).toContain(
      's_card_tiles[tid].depth_min_max = SC_TILE_EMPTY_DEPTH;',
    );

    // Verify RenderGraph pass wiring: no sc-tile-depth-ranges pass, depth bound on sc-build-light-tiles,
    // light mods + cloud shadow moved from sc-batch-direct to sc-shadow-mask-atten.
    const { api } = createFakeAssetApi();
    const res = createScDirectResources(api, 'dynamic-gi', 1024, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    const passes: Array<{
      name: string;
      textureReads?: readonly KernelGraphTextureHandle[];
      bufferReads?: readonly KernelGraphBufferHandle[];
      bufferWrites?: readonly KernelGraphBufferHandle[];
      prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
    }> = [];
    let nextHandle = 1;
    const fakeBuilder = {
      importBuffer: () => ok(nextHandle++ as KernelGraphBufferHandle),
      addComputePass: (passName: string, spec: (typeof passes)[number]) => {
        passes.push({ ...spec, name: passName });
        return ok(undefined);
      },
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    const handlesRes = importScDirectHandles(fakeBuilder, 'dynamic-gi', sc, () => {});
    expect(handlesRes.ok).toBe(true);
    if (!handlesRes.ok) return;
    const lightFuncTex = 901 as KernelGraphTextureHandle;
    const cloudTex = 902 as KernelGraphTextureHandle;
    const lightModCalls: Array<{ pass: string; slot: number }> = [];
    let currentPass = '';
    const addRes = addScDirectLightingGraphPasses(fakeBuilder, {
      name: 'dynamic-gi',
      sc,
      h: handlesRes.value,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      lightFunctionAtlas: lightFuncTex,
      cloudShadowMap: cloudTex,
      bindLightMods: (_f, _b, slot) => {
        lightModCalls.push({ pass: currentPass, slot });
      },
      getDynamicGiUbo: () => ({ offset: 0, length: 64 }),
      isActive: () => true,
      isRadiosityActive: () => false,
      getFrameIndex: () => 1,
      ensureAtlas: () => {},
    });
    expect(addRes.ok).toBe(true);
    const passNames = passes.map((p) => p.name);
    expect(passNames).not.toContain('dynamic-gi.sc-tile-depth-ranges');

    const buildLt = passes.find((p) => p.name === 'dynamic-gi.sc-build-light-tiles');
    expect(buildLt?.bufferWrites).toContain(handlesRes.value.cardTiles);
    expect(buildLt?.bufferReads).not.toContain(handlesRes.value.cardTiles);

    const shadowAtten = passes.find((p) => p.name === 'dynamic-gi.sc-shadow-mask-atten');
    expect(shadowAtten?.textureReads).toContain(lightFuncTex);
    expect(shadowAtten?.textureReads).toContain(cloudTex);

    const batchDirect = passes.find((p) => p.name === 'dynamic-gi.sc-batch-direct');
    expect(batchDirect?.textureReads).toBeUndefined();

    // Run prepare on build-light-tiles, shadow-mask-atten, and batch-direct to verify binding slots.
    const depthSlots: Array<{ pass: string; slot: number }> = [];
    const noop = () => {};
    const makeFakeBg = (): BindingSetBuilder =>
      ({
        bindUniformSlice: noop,
        bindBuffer: noop,
        bindTexture: noop,
        bindTextureView: noop,
        bindSampler: noop,
        bindSceneScParams: noop,
        bindSceneScCards: noop,
        bindSceneScCardPages: noop,
        bindSceneScPageState: noop,
        bindSceneScTileShadowDs: noop,
        bindSceneScDepthAtlas: (slot: number) => depthSlots.push({ pass: currentPass, slot }),
        bindSceneScNormalAtlas: noop,
        bindSceneScDirectStorage: noop,
        bindSceneScAlbedoAtlas: noop,
        bindSceneScEmissiveAtlas: noop,
        bindSceneScDirectAtlas: noop,
        bindSceneScIndirectAtlas: noop,
        bindSceneScFinalStorage: noop,
        finish: () => 1 as BindingSetId,
      }) as unknown as BindingSetBuilder;
    const fakeRes = {
      writeUniform: () => ({ offset: 0, length: SC_UBO_BYTES }),
      beginBindingSet: makeFakeBg,
      bindSceneLights: noop,
    };
    const fakeFrame = Object.assign(makeFakeFrame(), { defaultWhiteTexture: 1 as TextureId });
    for (const p of [buildLt, shadowAtten, batchDirect]) {
      if (!p?.prepare) continue;
      currentPass = p.name;
      p.prepare(fakeFrame, fakeRes);
    }
    expect(depthSlots).toContainEqual({ pass: 'dynamic-gi.sc-build-light-tiles', slot: 10 });
    expect(lightModCalls).toEqual([{ pass: 'dynamic-gi.sc-shadow-mask-atten', slot: 15 }]);
    destroyScDirectResources(api, sc);
  });

  it('BUG-02 + BUG-10: preserves rad_epoch on resampled direct updates and uses atomic CAS for feedback page-state stamping', () => {
    // BUG-02: build-update-list preserves high 16 bits of .w (rad_epoch) when is_resampled is set on Direct pass.
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain('just_captured && !is_resampled');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).not.toContain(
      'select(s_page_state[meta_idx].w & 0xffff0000u, 0u, just_captured);',
    );

    // BUG-10: feedback-compact updates upper 16 bits of .z via atomicCompareExchangeWeak without clobbering lower 16 bits.
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain(
      '@group(0) @binding(3) var<storage, read_write> s_page_state: array<atomic<u32>>;',
    );
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain(
      'let z_word_idx = (state_slot * 2u) * 4u + 2u;',
    );
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain(
      'let next_z = (old_z & 0xffffu) | (frame_u16 << 16u);',
    );
    expect(WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT).toContain(
      'let res = atomicCompareExchangeWeak(&s_page_state[z_word_idx], old_z, next_z);',
    );
  });

  it('validates all Surface Cache Direct, Radiosity & Visualizer WGSL shaders through Naga', async () => {
    const sc3dVisCode = composeWgslModules([
      SC_CARDS_3D_VIS_WGSL,
      PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/common'],
    ]);
    const allShaders: readonly (readonly [string, string])[] = [
      ['clear-update-ctx', WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX],
      ['build-priority-hist', WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST],
      ['select-bucket', WGSL_DYNAMIC_GI_SC_SELECT_BUCKET],
      ['build-update-list', WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST],
      ['splice-tiles+rad-cull', WGSL_DYNAMIC_GI_SC_SPLICE_TILES],
      ['tile-depth-ranges', WGSL_DYNAMIC_GI_SC_TILE_DEPTH_RANGES],
      ['build-light-tiles', WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES],
      ['shadow-mask-atten', WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN],
      ['direct-hwrt', WGSL_DYNAMIC_GI_SC_DIRECT_HWRT],
      ['batch-direct', WGSL_DYNAMIC_GI_SC_BATCH_DIRECT],
      ['combine', WGSL_DYNAMIC_GI_SC_COMBINE],
      ['feedback-compact', WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT],
      ['radiosity-trace', WGSL_DYNAMIC_GI_SC_RAD_TRACE],
      ['radiosity-filter', WGSL_DYNAMIC_GI_SC_RAD_FILTER],
      ['radiosity-to-sh', WGSL_DYNAMIC_GI_SC_RAD_TO_SH],
      ['radiosity-integrate', WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE],
      ['sc-cards-3d-vis', sc3dVisCode],
    ];
    for (const [label, src] of allShaders) {
      expect(src, `${label} unresolved template`).not.toContain('__FX_TPL_');
      expect(src, `${label} unresolved render template`).not.toContain('__FX_RTPL_');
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

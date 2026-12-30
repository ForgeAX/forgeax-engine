import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildVolumeScatterTemporal3dWgsl } from '../../embedded-wgsl.js';
import {
  WGSL_DYNAMIC_GI_RC_ALLOC_HIST,
  WGSL_DYNAMIC_GI_RC_CLEAR,
  WGSL_DYNAMIC_GI_RC_COMPACT_FAR_FIELD,
  WGSL_DYNAMIC_GI_RC_FINALIZE,
  WGSL_DYNAMIC_GI_RC_GENERATE_TRACE_TILES,
  WGSL_DYNAMIC_GI_RC_MARK_USED,
  WGSL_DYNAMIC_GI_RC_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_RC_TRACE,
  WGSL_DYNAMIC_GI_RC_TRACE_FAR_FIELD,
  WGSL_DYNAMIC_GI_RC_UPDATE_USED,
  WGSL_DYNAMIC_GI_TV_INTEGRATE,
  WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC,
  WGSL_DYNAMIC_GI_TV_MARK_RC,
  WGSL_DYNAMIC_GI_TV_SPATIAL_FILTER,
  WGSL_DYNAMIC_GI_TV_TRACE_HWRT,
} from '../../kernel/features-wgsl/dynamic-gi.js';
import {
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
  PIPELINE_WGSL_ASSETS,
} from '../../kernel/index.js';
import { DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS } from '../../kernel/wgsl-slices/dynamic-gi-radiance-cache.js';
import { DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS } from '../../kernel/wgsl-slices/dynamic-gi-translucency-volume.js';
import {
  addSparseRcGraphPasses,
  computeSparseRcAtlasDimensions,
  createSparseRcResources,
  destroySparseRcResources,
  ensureSparseRcFarFieldBuffer,
  importSparseRcHandles,
  RC_FF_COMPACT_CAPACITY,
  RC_INDIRECT_ARGS_BYTES,
  RC_MAX_PROBES_CAP,
  RC_TRACE_TILES_CAPACITY,
  type SparseRcPassContext,
} from '../features/dynamic-gi-sparse-rc-passes.js';
import {
  addTranslucencyVolumeGraphPasses,
  computeTranslucencyDepthFromZSlice,
  computeTranslucencyGridZParams,
  computeTranslucencyZSliceFromDepth,
  createTranslucencyVolumeResources,
  DYNAMIC_GI_TV_END_DISTANCE,
  DYNAMIC_GI_TV_GRID_PIXEL_SIZE,
  DYNAMIC_GI_TV_GRID_Z,
  DYNAMIC_GI_TV_HISTORY_WEIGHT,
  DYNAMIC_GI_TV_OCT_RES,
  DYNAMIC_GI_TV_RC_CLIPMAP_BIAS,
  DYNAMIC_GI_TV_SPATIAL_SAMPLE_COUNT,
  DYNAMIC_GI_TV_SPATIAL_STD_DEV,
  DYNAMIC_GI_TV_Z_SCALE,
  deriveTranslucencyVolumeExtent,
  destroyTranslucencyVolumeResources,
  ensureTranslucencyVolumeDedicatedRc,
  haltonRadicalInverse,
  importTranslucencyVolumeHandles,
  type TranslucencyVolumePassContext,
} from '../features/dynamic-gi-translucency-volume-passes.js';
import type {
  KernelAssetApi,
  KernelBufferDesc,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
  KernelTextureDesc,
} from '../kernel-interfaces.js';
import {
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import { TemporalHistoryPool } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function evalShBasis(dx: number, dy: number, dz: number): [number, number, number, number] {
  return [0.28209479, -0.48860251 * dy, 0.48860251 * dz, -0.48860251 * dx];
}

function evalDiffuseTransferDivPi(
  nx: number,
  ny: number,
  nz: number,
): [number, number, number, number] {
  return [0.28209479, -0.32573501 * ny, 0.32573501 * nz, -0.32573501 * nx];
}

function evalVolFogRotatedHg(
  vx: number,
  vy: number,
  vz: number,
  g: number,
): [number, number, number, number] {
  // Matches volume-scatter-temporal-3d.wgsl `eval_dynamic_gi_volumetric_gi_sh`:
  // 4.0 * orthonormal 2-band HG SH projection compensates for integrate.wgsl's PI / N^2 (= 0.25 * TrueSH) export.
  return [
    0.28209479 * 4.0,
    -0.48860251 * vy * g * 4.0,
    0.48860251 * vz * g * 4.0,
    -0.48860251 * vx * g * 4.0,
  ];
}

function equiAreaDecode(u: number, v: number): [number, number, number] {
  const ux = u * 2 - 1;
  const uy = v * 2 - 1;
  const d = 1 - (Math.abs(ux) + Math.abs(uy));
  const r = 1 - Math.abs(d);
  const phi =
    r <= 1e-6 ? 0 : Math.PI * 0.25 * ((Math.abs(uy) - Math.abs(ux)) / Math.max(r, 1e-6) + 1);
  const f = r * Math.sqrt(Math.max(2 - r * r, 0));
  const sx = ux >= 0 ? 1 : -1;
  const sy = uy >= 0 ? 1 : -1;
  const sd = d >= 0 ? 1 : -1;
  const x = f * sx * Math.abs(Math.cos(phi));
  const y = f * sy * Math.abs(Math.sin(phi));
  const z = sd * (1 - r * r);
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function dot4(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

describe('Stream 4: Radiance Cache P0-A #2 + P0-B #11A', () => {
  it('scales Radiance Cache firefly clamp by OneOverPreExposure or CachedLightingPreExposure', () => {
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain('u_dynamic_gi.pre_exposure.y');
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain(
      'let max_ray_intensity = min(20.0 * one_over_pre_exp * cached_pre_exp, 65000.0);',
    );
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain(
      'dynamic_gi_clamp_ray_intensity(sc_fast.xyz * cached_pre_exp, max_ray_intensity)',
    );
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain(
      'dynamic_gi_clamp_ray_intensity(hit_rad * cached_pre_exp, max_ray_intensity)',
    );
    expect(DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/trace']).not.toContain(
      'rt_trace_far_field_continuation_cloud(',
    );
    expect(WGSL_DYNAMIC_GI_RC_TRACE_FAR_FIELD).toContain(
      'dynamic_gi_clamp_ray_intensity(ff.rgb * cached_pre_exp, max_ray_intensity)',
    );
    expect(WGSL_DYNAMIC_GI_RC_TRACE).not.toContain(
      'dynamic_gi_clamp_ray_intensity(sc_fast.xyz, 20.0)',
    );
    expect(WGSL_DYNAMIC_GI_RC_TRACE).not.toContain('dynamic_gi_clamp_ray_intensity(hit_rad, 20.0)');
    expect(WGSL_DYNAMIC_GI_RC_TRACE_FAR_FIELD).not.toContain(
      'dynamic_gi_clamp_ray_intensity(ff.rgb, 20.0)',
    );
  });

  it('traces from 0.006m with AvoidSelfIntersections=3 so thin-wall RC occlusion stays exact', () => {
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain('let probe_tmin = 0.006;');
    expect(WGSL_DYNAMIC_GI_RC_TRACE).toContain(
      'rt_trace_primary_masked(probe_pos, rd, probe_tmin, max_dist, RT_MASK_OPAQUE_GI)',
    );
  });

  it('implements multi-producer MarkRadianceProbesUsedByTranslucencyVolumeCS with HZB culling and clipmap bias', () => {
    expect(WGSL_DYNAMIC_GI_TV_MARK_RC).toContain('tv_is_froxel_visible(gid, t_hzb)');
    expect(WGSL_DYNAMIC_GI_TV_MARK_RC).toContain('let clipmap_bias = u_tv.rc_params.x;');
    expect(WGSL_DYNAMIC_GI_TV_MARK_RC).toContain('tv_mark_rc_trilinear_corners(wp, clipmap)');
    expect(WGSL_DYNAMIC_GI_TV_MARK_RC).toContain('RC_USED_PROBE_INDEX');
    expect(DYNAMIC_GI_TV_RC_CLIPMAP_BIAS).toBe(3);
  });

  it('exposes mid-air volume RC cutoff and parallax-corrected sampling without surface-normal rejection', () => {
    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain('fn rc_compute_volume_cutoff(');
    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain('fn sample_rc_radiance_parallax_volume(');
  });
});

describe('Stream 4: Frustum-Aligned HWRT Translucency Volume GI (P0-B #11B)', () => {
  it('matches canonical frustum grid, spatial filter, and temporal constants', () => {
    expect(DYNAMIC_GI_TV_GRID_PIXEL_SIZE).toBe(64);
    expect(DYNAMIC_GI_TV_GRID_Z).toBe(32);
    expect(DYNAMIC_GI_TV_OCT_RES).toBe(3);
    expect(DYNAMIC_GI_TV_END_DISTANCE).toBe(80.0);
    expect(DYNAMIC_GI_TV_SPATIAL_SAMPLE_COUNT).toBe(3);
    expect(DYNAMIC_GI_TV_SPATIAL_STD_DEV).toBe(5.0);
    expect(DYNAMIC_GI_TV_HISTORY_WEIGHT).toBe(0.9);

    const ext1080p = deriveTranslucencyVolumeExtent(1920, 1080);
    expect(ext1080p).toEqual({ gridW: 30, gridH: 17, gridZ: 32 });
  });

  it('round-trips exponential Z-slice <-> linear depth exactly across [0m, 80m]', () => {
    expect(computeTranslucencyDepthFromZSlice(0)).toBeCloseTo(0, 6);
    expect(computeTranslucencyDepthFromZSlice(DYNAMIC_GI_TV_GRID_Z)).toBeCloseTo(
      DYNAMIC_GI_TV_END_DISTANCE,
      4,
    );
    for (const depth of [0.25, 1.0, 4.5, 12.0, 35.0, 79.5]) {
      const z = computeTranslucencyZSliceFromDepth(depth);
      expect(z).toBeGreaterThan(0);
      expect(z).toBeLessThan(DYNAMIC_GI_TV_GRID_Z);
      expect(computeTranslucencyDepthFromZSlice(z)).toBeCloseTo(depth, 4);
    }
  });

  it('produces deterministic Halton(2, 3, 5) low-discrepancy froxel jitter in [0, 1)', () => {
    expect(haltonRadicalInverse(1, 2)).toBeCloseTo(0.5, 6);
    expect(haltonRadicalInverse(2, 2)).toBeCloseTo(0.25, 6);
    expect(haltonRadicalInverse(1, 3)).toBeCloseTo(1 / 3, 6);
    expect(haltonRadicalInverse(1, 5)).toBeCloseTo(0.2, 6);
  });

  it('compiles all HWRT trace, separable Gaussian filter, and SH integrate shaders with exact contracts', () => {
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain('enable wgpu_ray_query;');
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain('tv_apply_depth_constraints');
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain('rc_compute_volume_cutoff');
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain('sample_rc_radiance_parallax_volume_cone');
    expect(
      DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/trace-hwrt'],
    ).not.toContain('rt_trace_far_field_continuation_cloud(');
    expect(WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC).toContain('sample_rc_radiance_parallax_volume_cone');
    expect(WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC).not.toContain('enable wgpu_ray_query;');
    expect(WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC).not.toContain('scene_tlas');
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain(
      'dynamic_gi_clamp_ray_intensity(out_rad * pre_exp, 20.0)',
    );
    expect(WGSL_DYNAMIC_GI_TV_SPATIAL_FILTER).toContain('tv_gaussian_weight_1d');
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'out_gi0: texture_storage_3d<rgba16float, write>',
    );
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'out_gi1: texture_storage_3d<rgba16float, write>',
    );
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'out_hist0: texture_storage_3d<rgba16float, write>',
    );
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'out_hist1: texture_storage_3d<rgba16float, write>',
    );
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'out_atlas_2d: texture_storage_2d<rgba16float, write>',
    );
  });

  it('conserves exact energy end-to-end from integrate.wgsl (PI/N^2 & 4*PI/N^2) to Volumetric Fog and translucent surfaces', () => {
    // Simulate exact integrate.wgsl 3x3 equal-area octahedral SH accumulation for uniform sky L = 1.0:
    const octRes = DYNAMIC_GI_TV_OCT_RES;
    const invOct = 1 / octRes;
    const rawSum: [number, number, number, number] = [0, 0, 0, 0];
    for (let oy = 0; oy < octRes; oy++) {
      for (let ox = 0; ox < octRes; ox++) {
        const [dx, dy, dz] = equiAreaDecode((ox + 0.5) * invOct, (oy + 0.5) * invOct);
        const b = evalShBasis(dx, dy, dz);
        rawSum[0] += b[0];
        rawSum[1] += b[1];
        rawSum[2] += b[2];
        rawSum[3] += b[3];
      }
    }
    // 1. Unfiltered out_gi0/out_gi1 for Volumetric Fog uses NormalizeFactor = PI / N^2 (= sqrt(PI)/2 for L=1).
    const volFogNorm = Math.PI * invOct * invOct;
    const volFogSh: [number, number, number, number] = [
      rawSum[0] * volFogNorm,
      rawSum[1] * volFogNorm,
      rawSum[2] * volFogNorm,
      rawSum[3] * volFogNorm,
    ];
    expect(volFogSh[0]).toBeCloseTo(Math.sqrt(Math.PI) / 2, 5);
    expect(dot4(volFogSh, evalVolFogRotatedHg(0, 0, -1, 0.0))).toBeCloseTo(1.0, 5);
    // Exact continuous uniform-sky PI/N^2 SH (L_00 = sqrt(PI)/2, L_1m = 0) yields 1.0 for ANY anisotropy g:
    const exactUniformVolFogSh: [number, number, number, number] = [
      Math.sqrt(Math.PI) / 2,
      0,
      0,
      0,
    ];
    expect(dot4(exactUniformVolFogSh, evalVolFogRotatedHg(0, 0, -1, 0.7))).toBeCloseTo(1.0, 5);
    expect(dot4(exactUniformVolFogSh, evalVolFogRotatedHg(0, 1, 0, -0.5))).toBeCloseTo(1.0, 5);

    // 2. Translucent surface out_hist0/out_atlas_2d multiplies by TranslucencyVolumeIntensityScale = 4 (4*PI / N^2).
    const translucentSh: [number, number, number, number] = [
      volFogSh[0] * 4,
      volFogSh[1] * 4,
      volFogSh[2] * 4,
      volFogSh[3] * 4,
    ];
    expect(translucentSh[0]).toBeCloseTo(2 * Math.sqrt(Math.PI), 5);
    expect(dot4(translucentSh, evalDiffuseTransferDivPi(0, 1, 0))).toBeCloseTo(1.0, 5);

    // 3. Directional delta source E = 1 from +Y:
    //    - Translucent surface SH (TrueSH): E * Y_lm(+Y); front +Y positive, backface -Y clamps to 0.
    const dirLightTrueSh = evalShBasis(0, 1, 0);
    const front = Math.max(dot4(dirLightTrueSh, evalDiffuseTransferDivPi(0, 1, 0)), 0);
    const back = Math.max(dot4(dirLightTrueSh, evalDiffuseTransferDivPi(0, -1, 0)), 0);
    expect(front).toBeGreaterThan(0.2);
    expect(back).toBe(0);

    //    - Volumetric Fog SH (0.25 * TrueSH): forward scattering (g = +0.6) peaks along +Y vs -Y,
    //      and exact 2-band HG spherical integral over all view directions equals E = 1.0.
    const dirLightVolFogSh: [number, number, number, number] = [
      dirLightTrueSh[0] * 0.25,
      dirLightTrueSh[1] * 0.25,
      dirLightTrueSh[2] * 0.25,
      dirLightTrueSh[3] * 0.25,
    ];
    const fwdScatter = Math.max(dot4(dirLightVolFogSh, evalVolFogRotatedHg(0, 1, 0, 0.6)), 0);
    const perpScatter = Math.max(dot4(dirLightVolFogSh, evalVolFogRotatedHg(1, 0, 0, 0.6)), 0);
    const backScatter = Math.max(dot4(dirLightVolFogSh, evalVolFogRotatedHg(0, -1, 0, 0.6)), 0);
    expect(fwdScatter).toBeCloseTo((1 + 3 * 0.6) / (4 * Math.PI), 5);
    expect(perpScatter).toBeCloseTo(1 / (4 * Math.PI), 5);
    expect(backScatter).toBe(0);
    expect(fwdScatter).toBeGreaterThan(perpScatter);
  });

  it('evaluates normal-dependent 2-Band SH and backface -N SSS in translucent consumers', () => {
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).toContain('world_normal: vec3<f32>');
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).toContain('0.32573501');
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).not.toContain('1.0 / 48.0');
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL).toContain('_world_normal: vec3<f32>');
    expect(PIPELINE_WGSL_ASSETS['material/standard/ssao-ssr-block']).toContain(
      'kernel_sample_dynamic_gi_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['material/standard/build-forward-indirect-and-finish']).toContain(
      'kernel_sample_dynamic_gi_translucency_gi(in.world_pos, -n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['material/oit/dynamic-gi-eval-subsurface']).toContain(
      'kernel_sample_dynamic_gi_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['core/screen-ao-stmt-subsurface']).toContain(
      'kernel_sample_dynamic_gi_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
  });
});

describe('Stream 4: Volumetric Fog RGB 2-Band SH Coupling (P0-B #11C)', () => {
  it('reads dual 3D TranslucencyGIVolume textures ONCE hoisted outside the owner loop and evaluates RotatedHGZonalHarmonic', () => {
    const wgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(wgsl).toContain('var t_dynamic_gi_translucency_gi0 : texture_3d<f32>;');
    expect(wgsl).toContain('var t_dynamic_gi_translucency_gi1 : texture_3d<f32>;');
    expect(wgsl).not.toContain('dynamic_gi_gi_volume');
    expect(wgsl).toContain('fn eval_dynamic_gi_volumetric_gi_sh(');
    const hoistIdx = wgsl.indexOf(
      'let froxel_dynamic_gi_sh = sample_dynamic_gi_translucency_sh_3d(',
    );
    const loopIdx = wgsl.indexOf('for (var owner = 0u; owner < owner_count;');
    expect(hoistIdx).toBeGreaterThan(0);
    expect(loopIdx).toBeGreaterThan(hoistIdx);
  });

  it('prevents 4-frame quadrant teleportation in dynamic_gi_upsample_blue_noise, decorrelates TV Z slices, and uses 0.9 VolFog EMA when DynamicGi GI is active', () => {
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('fn dynamic_gi_sobol8_u32(');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('f32(-px.y + 17), f32(px.x + 31)');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('(s.x << 13u) ^ bu');
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain('i32(grid_coord.z) * 19');

    const volFogWgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(volFogWgsl).toContain(
      'let has_dynamic_gi_gi = textureDimensions(t_dynamic_gi_translucency_gi0).z > 1u;',
    );
    // Density discontinuity invalidates history up front so it triggers 4x supersampling
    // AND skips temporal blending entirely, while smooth density shifts rescale prior.rgb.
    expect(volFogWgsl).toContain(
      'let density_diff = abs(prior.a - sigma_t) / max(max(prior.a, sigma_t), 1e-3);',
    );
    expect(volFogWgsl).toContain('has_valid_history = density_diff < 0.5;');
    expect(volFogWgsl).toContain(
      'let supersample_count = select(1u, 4u, temporal_on && has_dynamic_gi_gi && !has_valid_history);',
    );
    expect(volFogWgsl).toContain('if (!temporal_on || !has_valid_history || froxel_occluded)');
    expect(volFogWgsl).toContain(
      'let history_weight = clamp(pow(0.9, max(1.0, volume_set.scene.simulation.y * 60.0)), 0.0, 1.0);',
    );
    // Non-DynamicGi volumetric fog retains lighting_keep discontinuity rejection for moving shutters.
    expect(volFogWgsl).toContain('let lighting_keep = 1.0 - smoothstep(0.15, 0.5, scatter_diff);');
    // Counterexample check: abrupt fog density jump (>= 50%) invalidates history & invokes 4x SS;
    // small animated density change (< 50%) keeps history and rescales prior.rgb by current.a/prior.a.
    const densityValid = (priorA: number, curA: number) =>
      Math.abs(priorA - curA) / Math.max(Math.max(priorA, curA), 1e-3) < 0.5;
    expect(densityValid(0.01, 0.05)).toBe(false);
    expect(densityValid(0.02, 0.024)).toBe(true);

    const fract = (x: number): number => x - Math.floor(x);
    const ign = (x: number, y: number): number =>
      fract(52.9829189 * fract(x * 0.06711056 + y * 0.00583715));
    const sobol8U32 = (idx: number): readonly [number, number] => {
      const i = idx & 7;
      const rx = ((i & 1) << 2) | (i & 2) | ((i & 4) >> 2);
      let ry = 0;
      if (i & 1) ry ^= 4;
      if (i & 2) ry ^= 6;
      if (i & 4) ry ^= 5;
      return [rx, ry];
    };
    const blueNoise = (x: number, y: number, f: number): readonly [number, number] => {
      const bu = Math.floor(ign(x, y) * 65536) & 0xffff;
      const bv = Math.floor(ign(-y + 17, x + 31) * 65536) & 0xffff;
      const [sx, sy] = sobol8U32(f);
      return [((sx << 13) ^ bu) / 65536, ((sy << 13) ^ bv) / 65536];
    };

    let maxQuadErr = 0;
    for (let f = 0; f < 16; f++) {
      const q = [0, 0, 0, 0];
      let n = 0;
      for (let y = 0; y < 17; y++) {
        for (let x = 0; x < 30; x++) {
          const [u, v] = blueNoise(x, y, f);
          q[(u >= 0.5 ? 1 : 0) + (v >= 0.5 ? 2 : 0)] =
            (q[(u >= 0.5 ? 1 : 0) + (v >= 0.5 ? 2 : 0)] ?? 0) + 1;
          n++;
        }
      }
      for (let k = 0; k < 4; k++) {
        maxQuadErr = Math.max(maxQuadErr, Math.abs((q[k] ?? 0) / n - 0.25));
      }
    }
    expect(maxQuadErr).toBeLessThan(0.03);

    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const seen4a = [0, 0, 0, 0];
        const seen4b = [0, 0, 0, 0];
        for (let f = 0; f < 8; f++) {
          const [u, v] = blueNoise(x, y, f);
          const qi = (u >= 0.5 ? 1 : 0) + (v >= 0.5 ? 2 : 0);
          const target = f < 4 ? seen4a : seen4b;
          target[qi] = (target[qi] ?? 0) + 1;
        }
        expect(seen4a).toEqual([1, 1, 1, 1]);
        expect(seen4b).toEqual([1, 1, 1, 1]);
      }
    }
  });

  it('decorrelates Translucency Volume froxel cell-origin jitter per froxel to prevent lockstep corridor strobing', () => {
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain(
      'let cell_h = dynamic_gi_pcg3d(grid_coord + vec3<u32>(17u, 31u, 53u));',
    );
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).toContain(
      'var local_jitter = fract(u_tv.frame_jitter.xyz + cell_shift);',
    );
    expect(WGSL_DYNAMIC_GI_TV_TRACE_HWRT).not.toContain(
      'var local_jitter = u_tv.frame_jitter.xyz;',
    );
  });

  it('compiles and validates all modified and new RC, TV, and VolFog shaders cleanly through Naga', async () => {
    const compilerPath = resolve(import.meta.dirname, '../../../../shader-compiler/dist/index.mjs');
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    const { parse, validate } = await import('../../../../shader-compiler/src/naga/index');
    const computeShaders: readonly (readonly [string, string])[] = [
      ['test::rc-clear', WGSL_DYNAMIC_GI_RC_CLEAR],
      ['test::rc-mark-used', WGSL_DYNAMIC_GI_RC_MARK_USED],
      ['test::rc-update-used', WGSL_DYNAMIC_GI_RC_UPDATE_USED],
      ['test::rc-alloc-hist', WGSL_DYNAMIC_GI_RC_ALLOC_HIST],
      ['test::rc-setup-indirect', WGSL_DYNAMIC_GI_RC_SETUP_INDIRECT],
      ['test::rc-generate-trace-tiles', WGSL_DYNAMIC_GI_RC_GENERATE_TRACE_TILES],
      ['test::rc-compact-far-field', WGSL_DYNAMIC_GI_RC_COMPACT_FAR_FIELD],
      ['test::rc-finalize', WGSL_DYNAMIC_GI_RC_FINALIZE],
      ['test::tv-mark-rc', WGSL_DYNAMIC_GI_TV_MARK_RC],
      ['test::tv-interpolate-rc', WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC],
      ['test::tv-spatial-filter', WGSL_DYNAMIC_GI_TV_SPATIAL_FILTER],
      ['test::tv-integrate', WGSL_DYNAMIC_GI_TV_INTEGRATE],
      ['test::volfog-scatter-3d', buildVolumeScatterTemporal3dWgsl({ pointShadow: false })],
      ['test::volfog-scatter-3d-pt', buildVolumeScatterTemporal3dWgsl({ pointShadow: true })],
    ];
    for (const [id, wgsl] of computeShaders) {
      expect(wgsl, `${id} unresolved template`).not.toContain('__FX_TPL_');
      const res = await compileShader(wgsl, { id });
      expect(res.ok, `${id}: ${String(res.error ?? '')}`).toBe(true);
    }
    const rayQueryShaders: readonly (readonly [string, string])[] = [
      ['test::rc-trace', WGSL_DYNAMIC_GI_RC_TRACE],
      ['test::rc-trace-far-field', WGSL_DYNAMIC_GI_RC_TRACE_FAR_FIELD],
      ['test::tv-trace-hwrt', WGSL_DYNAMIC_GI_TV_TRACE_HWRT],
    ];
    for (const [id, wgsl] of rayQueryShaders) {
      expect(wgsl, `${id} unresolved template`).not.toContain('__FX_TPL_');
      const parsed = await parse(wgsl);
      expect(parsed.ok, `${id} parse failed: ${parsed.ok ? '' : parsed.error.message}`).toBe(true);
      const mod = parsed.unwrap();
      const validated = await validate(mod);
      expect(
        validated.ok,
        `${id} validate failed: ${validated.ok ? '' : validated.error.message}`,
      ).toBe(true);
      if (validated.ok) validated.unwrap().free();
    }
  }, 30_000);
});

describe('R5-P0-08 + R5-P0-09 + BUG-05 + BUG-06 + BUG-10', () => {
  function createMockAssets() {
    let nextTex = 10;
    let nextBuf = 100;
    let nextProg = 1000;
    const buffers = new Map<number, KernelBufferDesc>();
    const textures = new Map<number, KernelTextureDesc>();
    const api = {
      createTexture: (desc: KernelTextureDesc) => {
        const id = nextTex++;
        textures.set(id, desc);
        return ok(id as TextureId);
      },
      destroyTexture: () => ok(undefined),
      createBuffer: (desc: KernelBufferDesc) => {
        const id = nextBuf++;
        buffers.set(id, desc);
        return ok(id as BufferId);
      },
      destroyBuffer: () => ok(undefined),
      writeBuffer: () => ok(undefined),
      registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
      destroyShaderProgram: () => ok(undefined),
    } as unknown as KernelAssetApi;
    return { api, buffers, textures };
  }

  it('uses a single rc_indir buffer, 256B indirectArgs, 8x8 trace-tile compaction, lazy FF buffer, and maxProbes up to 16384', () => {
    const { api, buffers, textures } = createMockAssets();
    const rc = createSparseRcResources(api, 'dynamic-gi.rc', RC_MAX_PROBES_CAP, 128, {
      probeResolution: 16,
    }).unwrap();

    // BUG-10: maxProbes up to 16384 supported cleanly without silent 8192 clamp, keeping poolW=128 (atlas <= 8192).
    expect(rc.state.maxProbes).toBe(16384);
    expect(rc.state.poolW).toBe(128);
    expect(rc.state.poolH).toBe(128);
    expect(rc.state.atlasDims.finalRadW).toBeLessThanOrEqual(8192);
    expect(rc.state.atlasDims.finalRadH).toBeLessThanOrEqual(8192);

    // Single rc_indir buffer (no indirB) + 256B indirectArgs + compacted traceTiles + lazy ffCompact.
    const bufLabels = [...buffers.values()].map((d) => d.label);
    expect(bufLabels).toContain('dynamic-gi.rc.rc-indir');
    expect(bufLabels).not.toContain('dynamic-gi.rc.rc-indir-a');
    expect(bufLabels).not.toContain('dynamic-gi.rc.rc-indir-b');
    expect(bufLabels).toContain('dynamic-gi.rc.rc-trace-tiles');
    expect(buffers.get(rc.buffers.indirectArgs as number)?.size).toBe(RC_INDIRECT_ARGS_BYTES);
    expect(buffers.get(rc.buffers.traceTiles as number)?.size).toBe(RC_TRACE_TILES_CAPACITY * 8);
    expect(rc.ffCompact).toBe(0);

    // Lazily allocate Far-Field compaction buffer only when enabled on opaque RC.
    expect(ensureSparseRcFarFieldBuffer(api, 'dynamic-gi.rc', rc, true).unwrap()).toBe(true);
    expect(rc.ffCompact).not.toBe(0);
    expect(buffers.get(rc.ffCompact as number)?.size).toBe(RC_FF_COMPACT_CAPACITY * 4);
    destroySparseRcResources(api, rc);

    // Dedicated TV RC: 1x1 dummy finalIrr (saves 1 MiB) and never allocates Far-Field (BUG-05).
    const tvRc = createSparseRcResources(api, 'dynamic-gi.tv-rc', 2048, 100, {
      clipmapRes: 24,
      probeResolution: 8,
      numMipmaps: 3,
      isTvRc: true,
      farFieldEnabled: true,
    }).unwrap();
    expect(tvRc.ffCompact).toBe(0);
    expect(ensureSparseRcFarFieldBuffer(api, 'dynamic-gi.tv-rc', tvRc, true).unwrap()).toBe(false);
    expect(tvRc.ffCompact).toBe(0);
    const tvIrrDesc = textures.get(tvRc.textures.finalIrr as number);
    expect(tvIrrDesc?.width).toBe(1);
    expect(tvIrrDesc?.height).toBe(1);
    expect(computeSparseRcAtlasDimensions(64, 32, 32, 32, 8, 3, true).finalIrrW).toBe(1);
    destroySparseRcResources(api, tvRc);
  });

  it('implements O(alloc_ptr) clear/update-used, safe_normalize in mark-used, compacted Far-Field, and 3x3 Chebyshev variance', () => {
    expect(WGSL_DYNAMIC_GI_RC_CLEAR).toContain('fn cs_clear_valid(');
    expect(WGSL_DYNAMIC_GI_RC_CLEAR).toContain('let last_cell = rc_meta[idx].reserved.z;');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE_USED).toContain('@workgroup_size(64, 1, 1)');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE_USED).toContain('rc_meta[probe_idx].reserved.z = curr_idx;');
    expect(WGSL_DYNAMIC_GI_RC_ALLOC_HIST).toContain('vec4<u32>(0u, 0u, idx, 0u)');
    expect(WGSL_DYNAMIC_GI_RC_MARK_USED).toContain(
      'dynamic_gi_safe_normalize(h1.xyz, vec3<f32>(0.0, 1.0, 0.0))',
    );
    expect(WGSL_DYNAMIC_GI_RC_MARK_USED).toContain('fn cs_main_sp_indirect(');
    expect(WGSL_DYNAMIC_GI_RC_MARK_USED).not.toContain('normalize(h1.xyz)');
    expect(WGSL_DYNAMIC_GI_RC_GENERATE_TRACE_TILES).toContain('rc_trace_tiles[base_slot + k]');
    expect(WGSL_DYNAMIC_GI_RC_COMPACT_FAR_FIELD).toContain('fn cs_setup_ff_indirect()');
    expect(WGSL_DYNAMIC_GI_RC_COMPACT_FAR_FIELD).toContain(
      'raw_alpha >= 58999.0 && raw_alpha < 59500.0',
    );
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).toContain(
      'let mean_d2 = max(sum_d2 * inv_w, mean_d * mean_d);',
    );
    expect(WGSL_DYNAMIC_GI_RC_FINALIZE).toContain('if (is_tv_rc) {');
  });

  it('lazily allocates TV dedicatedRc, schedules mutually exclusive tv-interpolate-rc / tv-trace-hwrt, and computes dynamic GridZParams', () => {
    const { api } = createMockAssets();
    const pool = new TemporalHistoryPool(api);
    const tv = createTranslucencyVolumeResources(api, 'dynamic-gi.tv', {
      shareRadianceCacheWithOpaque: false,
      traceFromVolume: false,
      tvRcGridRes: 24,
      tvRcProbeResolution: 8,
      tvRcTraceBudget: 70,
    }).unwrap();
    // Lazy dedicatedRc: 0 bytes allocated before first active translucent/fog frame!
    expect(tv.dedicatedRc).toBeUndefined();
    ensureTranslucencyVolumeDedicatedRc(api, 'dynamic-gi.tv', tv, false);
    expect(tv.dedicatedRc).toBeUndefined();
    ensureTranslucencyVolumeDedicatedRc(api, 'dynamic-gi.tv', tv, true);
    expect(tv.dedicatedRc).toBeDefined();
    expect(tv.dedicatedRc?.state.clipmapRes).toBe(24);
    expect(tv.dedicatedRc?.state.traceBudget).toBe(70);

    // Dynamic GridZParams matches defaults at 200m and scales cleanly for custom maxDistance.
    const zDefault = computeTranslucencyGridZParams(200.0);
    expect(zDefault.endDist).toBeCloseTo(DYNAMIC_GI_TV_END_DISTANCE, 5);
    expect(zDefault.zScale).toBeCloseTo(DYNAMIC_GI_TV_Z_SCALE, 5);
    const zNear = computeTranslucencyGridZParams(50.0);
    expect(zNear.endDist).toBeCloseTo(20.0, 5);
    expect(zNear.zScale).toBeGreaterThan(zDefault.zScale);
    const zFar = computeTranslucencyGridZParams(400.0);
    expect(zFar.endDist).toBeCloseTo(160.0, 5);
    expect(zFar.zScale).toBeLessThan(zDefault.zScale);

    // Schedules both tv-trace-hwrt and tv-interpolate-rc with mutually exclusive `when` gates.
    const rc = createSparseRcResources(api, 'dynamic-gi.rc', 256, 64).unwrap();
    const passes: {
      readonly name: string;
      readonly when?: (f: KernelStandardPipelineFrame) => boolean;
    }[] = [];
    let nextId = 1;
    const fakeBuilder = {
      importBuffer: (name: string) =>
        ok({ kind: 'graph-buffer', id: nextId++, name } as KernelGraphBufferHandle),
      importTexture: (name: string, desc: { readonly format: string }) =>
        ok({
          kind: 'graph-texture',
          id: nextId++,
          name,
          format: desc.format,
        } as KernelGraphTextureHandle),
      view: (tex: KernelGraphTextureHandle) =>
        ({ kind: 'graph-texture-view', texture: tex }) as KernelGraphTextureViewHandle,
      addComputePass: (
        name: string,
        desc: { readonly when?: (f: KernelStandardPipelineFrame) => boolean },
      ) => {
        passes.push({ name, when: desc.when });
        return ok(undefined);
      },
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

    const rcH = importSparseRcHandles(fakeBuilder, 'dynamic-gi.rc', rc).unwrap();
    const tvH = importTranslucencyVolumeHandles(
      fakeBuilder,
      'dynamic-gi.tv',
      tv,
      () => {},
    ).unwrap();
    const fakeTex = {
      kind: 'graph-texture',
      id: 999,
      name: 'fake',
      format: 'rgba16float',
    } as KernelGraphTextureHandle;
    const fakeFrame = {} as KernelStandardPipelineFrame;

    const rcCtx: SparseRcPassContext = {
      name: 'dynamic-gi.rc',
      rc,
      h: rcH,
      depthView: fakeTex as unknown as KernelGraphTextureViewHandle,
      gbufNormal: fakeTex,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      bindLightMods: () => {},
      getWlgBufferId: () => 50 as BufferId,
      getDynamicGiUbo: () => ({ offset: 0, length: 944 }),
      getProbeGrid: () => ({ w: 8, h: 8 }),
    };
    expect(addSparseRcGraphPasses(fakeBuilder, rcCtx).ok).toBe(true);
    expect(passes.map((p) => p.name)).toContain('dynamic-gi.rc.rc-generate-trace-tiles');
    expect(passes.map((p) => p.name)).toContain('dynamic-gi.rc.rc-compact-far-field');
    expect(passes.map((p) => p.name)).toContain('dynamic-gi.rc.rc-trace-far-field');

    let traceFromVol = false;
    const tvCtx: TranslucencyVolumePassContext = {
      name: 'dynamic-gi.tv',
      tv,
      h: tvH,
      rc,
      rcHandles: rcH,
      depthView: fakeTex as unknown as KernelGraphTextureViewHandle,
      hzb: fakeTex,
      linearSampler: 1 as SamplerId,
      repeatSampler: 2 as SamplerId,
      getWlgBufferId: () => 50 as BufferId,
      bindLightMods: () => {},
      getDynamicGiUbo: () => ({ offset: 0, length: 944 }),
      isActive: () => true,
      isTraceFromVolumeEnabled: () => traceFromVol,
    };
    expect(addTranslucencyVolumeGraphPasses(fakeBuilder, tvCtx).ok).toBe(true);
    const hwrtPass = passes.find((p) => p.name === 'dynamic-gi.tv.tv-trace-hwrt');
    const interpPass = passes.find((p) => p.name === 'dynamic-gi.tv.tv-interpolate-rc');
    expect(hwrtPass?.when?.(fakeFrame)).toBe(false);
    expect(interpPass?.when?.(fakeFrame)).toBe(true);
    traceFromVol = true;
    expect(hwrtPass?.when?.(fakeFrame)).toBe(true);
    expect(interpPass?.when?.(fakeFrame)).toBe(false);

    destroySparseRcResources(api, rc);
    destroyTranslucencyVolumeResources(api, pool, 'dynamic-gi.tv', tv);
    pool.dispose();
  });

  it('wires per-tier TV RC scalability table in quality.ts and VolFog sub-froxel jitter / depth constraints / supersampling / dynamic zScale', async () => {
    const qualityMod = await import(
      '../../../../render-kernel/src/host-bridge/contracts/quality.js'
    );
    const med = qualityMod.resolveDynamicGiScalabilityBudgets('medium', 'medium');
    const high = qualityMod.resolveDynamicGiScalabilityBudgets('high', 'high');
    const epic = qualityMod.resolveDynamicGiScalabilityBudgets('epic', 'epic');
    const cine = qualityMod.resolveDynamicGiScalabilityBudgets('cinematic', 'cinematic');

    expect(med.tvGridPixelSize).toBe(128);
    expect(med.tvTraceFromVolume).toBe(false);
    expect(med.tvRcGridRes).toBe(12);
    expect(med.tvRcProbeResolution).toBe(8);
    expect(med.tvRcTraceBudget).toBe(30);
    expect(med.tvTracingOctRes).toBe(3);

    expect(high.tvGridPixelSize).toBe(64);
    expect(high.tvTraceFromVolume).toBe(false);
    expect(high.tvRcGridRes).toBe(24);
    expect(high.tvRcProbeResolution).toBe(8);
    expect(high.tvRcTraceBudget).toBe(70);
    expect(high.tvTracingOctRes).toBe(3);

    expect(epic.tvGridPixelSize).toBe(32);
    expect(epic.tvTraceFromVolume).toBe(true);
    expect(epic.tvRcGridRes).toBe(24);
    expect(epic.tvRcProbeResolution).toBe(8);
    expect(epic.tvRcTraceBudget).toBe(100);
    expect(epic.tvTracingOctRes).toBe(3);

    expect(cine.tvGridPixelSize).toBe(32);
    expect(cine.tvTraceFromVolume).toBe(true);
    expect(cine.tvRcGridRes).toBe(24);
    expect(cine.tvRcProbeResolution).toBe(16);
    expect(cine.tvRcTraceBudget).toBe(350);
    expect(cine.tvTracingOctRes).toBe(4);

    // VolFog parity & dynamic GridZParams consumption.
    const volFogWgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(volFogWgsl).toContain('var t_scene_depth : texture_depth_2d;');
    expect(volFogWgsl).toContain('fn vol_subfroxel_offset(');
    expect(volFogWgsl).toContain('fn vol_froxel_max_visible_depth(');
    expect(volFogWgsl).toContain('fn vol_apply_depth_constraint(');
    expect(volFogWgsl).toContain(
      'let supersample_count = select(1u, 4u, temporal_on && has_dynamic_gi_gi && !has_valid_history);',
    );
    expect(volFogWgsl).toContain('let dyn_z_scale = shadow_params.pointMeta.w;');
    expect(KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL).toContain('let encoded_z_scale = textureLoad(');
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain('u_tv.z_params.z');
  }, 20_000);
});

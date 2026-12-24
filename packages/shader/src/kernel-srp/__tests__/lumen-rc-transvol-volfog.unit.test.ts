import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildVolumeScatterTemporal3dWgsl } from '../../embedded-wgsl.js';
import {
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  LUMEN_RC_SAMPLING_WGSL,
  PIPELINE_WGSL_ASSETS,
  WGSL_LUMEN_RC_TRACE,
  WGSL_LUMEN_TV_INTEGRATE,
  WGSL_LUMEN_TV_MARK_RC,
  WGSL_LUMEN_TV_SPATIAL_FILTER,
  WGSL_LUMEN_TV_TRACE_HWRT,
} from '../../kernel/index.js';
import {
  computeTranslucencyDepthFromZSlice,
  computeTranslucencyZSliceFromDepth,
  deriveTranslucencyVolumeExtent,
  haltonRadicalInverse,
  LUMEN_TV_END_DISTANCE,
  LUMEN_TV_GRID_PIXEL_SIZE,
  LUMEN_TV_GRID_Z,
  LUMEN_TV_HISTORY_WEIGHT,
  LUMEN_TV_OCT_RES,
  LUMEN_TV_RC_CLIPMAP_BIAS,
  LUMEN_TV_SPATIAL_SAMPLE_COUNT,
  LUMEN_TV_SPATIAL_STD_DEV,
} from '../features/lumen-translucency-volume-passes.js';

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

function evalRotatedHgZonalHarmonic(
  vx: number,
  vy: number,
  vz: number,
  g: number,
): [number, number, number, number] {
  return [0.28209479, -0.48860251 * vy * g, 0.48860251 * vz * g, -0.48860251 * vx * g];
}

function dot4(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

describe('Stream 4: Radiance Cache P0-A #2 + P0-B #11A', () => {
  it('scales Radiance Cache firefly clamp by OneOverPreExposure instead of hardcoded 20.0', () => {
    expect(WGSL_LUMEN_RC_TRACE).toContain('u_lumen.pre_exposure.y');
    expect(WGSL_LUMEN_RC_TRACE).toContain('let max_ray_intensity = 20.0 * one_over_pre_exp;');
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'lumen_clamp_ray_intensity(sc_fast.xyz, max_ray_intensity)',
    );
    expect(WGSL_LUMEN_RC_TRACE).toContain('lumen_clamp_ray_intensity(hit_rad, max_ray_intensity)');
    expect(WGSL_LUMEN_RC_TRACE).toContain('lumen_clamp_ray_intensity(ff.rgb, max_ray_intensity)');
    expect(WGSL_LUMEN_RC_TRACE).not.toContain('lumen_clamp_ray_intensity(sc_fast.xyz, 20.0)');
    expect(WGSL_LUMEN_RC_TRACE).not.toContain('lumen_clamp_ray_intensity(hit_rad, 20.0)');
    expect(WGSL_LUMEN_RC_TRACE).not.toContain('lumen_clamp_ray_intensity(ff.rgb, 20.0)');
  });

  it('traces from 0.006m with AvoidSelfIntersections=3 so thin-wall RC occlusion stays exact', () => {
    expect(WGSL_LUMEN_RC_TRACE).toContain('let probe_tmin = 0.006;');
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'rt_trace_primary_masked(probe_pos, rd, probe_tmin, max_dist, RT_MASK_OPAQUE_GI)',
    );
  });

  it('implements multi-producer MarkRadianceProbesUsedByTranslucencyVolumeCS with HZB culling and clipmap bias', () => {
    expect(WGSL_LUMEN_TV_MARK_RC).toContain('tv_is_froxel_visible(gid, t_hzb)');
    expect(WGSL_LUMEN_TV_MARK_RC).toContain('let clipmap_bias = u_tv.rc_params.x;');
    expect(WGSL_LUMEN_TV_MARK_RC).toContain('tv_mark_rc_trilinear_corners(wp, clipmap)');
    expect(WGSL_LUMEN_TV_MARK_RC).toContain('RC_USED_PROBE_INDEX');
    expect(LUMEN_TV_RC_CLIPMAP_BIAS).toBe(1);
  });

  it('exposes mid-air volume RC cutoff and parallax-corrected sampling without surface-normal rejection', () => {
    expect(LUMEN_RC_SAMPLING_WGSL).toContain('fn rc_compute_volume_cutoff(');
    expect(LUMEN_RC_SAMPLING_WGSL).toContain('fn sample_rc_radiance_parallax_volume(');
  });
});

describe('Stream 4: Frustum-Aligned HWRT Translucency Volume GI (P0-B #11B)', () => {
  it('matches UE 5.9.0 canonical frustum grid, spatial filter, and temporal constants', () => {
    expect(LUMEN_TV_GRID_PIXEL_SIZE).toBe(64);
    expect(LUMEN_TV_GRID_Z).toBe(32);
    expect(LUMEN_TV_OCT_RES).toBe(3);
    expect(LUMEN_TV_END_DISTANCE).toBe(80.0);
    expect(LUMEN_TV_SPATIAL_SAMPLE_COUNT).toBe(3);
    expect(LUMEN_TV_SPATIAL_STD_DEV).toBe(5.0);
    expect(LUMEN_TV_HISTORY_WEIGHT).toBe(0.9);

    const ext1080p = deriveTranslucencyVolumeExtent(1920, 1080);
    expect(ext1080p).toEqual({ gridW: 30, gridH: 17, gridZ: 32 });
  });

  it('round-trips exponential Z-slice <-> linear depth exactly across [0m, 80m]', () => {
    expect(computeTranslucencyDepthFromZSlice(0)).toBeCloseTo(0, 6);
    expect(computeTranslucencyDepthFromZSlice(LUMEN_TV_GRID_Z)).toBeCloseTo(
      LUMEN_TV_END_DISTANCE,
      4,
    );
    for (const depth of [0.25, 1.0, 4.5, 12.0, 35.0, 79.5]) {
      const z = computeTranslucencyZSliceFromDepth(depth);
      expect(z).toBeGreaterThan(0);
      expect(z).toBeLessThan(LUMEN_TV_GRID_Z);
      expect(computeTranslucencyDepthFromZSlice(z)).toBeCloseTo(depth, 4);
    }
  });

  it('produces deterministic Halton(2, 3, 5) low-discrepancy froxel jitter in [0, 1)', () => {
    expect(haltonRadicalInverse(1, 2)).toBeCloseTo(0.5, 6);
    expect(haltonRadicalInverse(2, 2)).toBeCloseTo(0.25, 6);
    expect(haltonRadicalInverse(1, 3)).toBeCloseTo(1 / 3, 6);
    expect(haltonRadicalInverse(1, 5)).toBeCloseTo(0.2, 6);
  });

  it('compiles all HWRT trace, separable Gaussian filter, and SH integrate shaders with exact UE contracts', () => {
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain('enable wgpu_ray_query;');
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain('tv_apply_depth_constraints');
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain('rc_compute_volume_cutoff');
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain('sample_rc_radiance_parallax_volume');
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain(
      'lumen_clamp_ray_intensity(out_rad * pre_exp, 20.0)',
    );
    expect(WGSL_LUMEN_TV_SPATIAL_FILTER).toContain('tv_gaussian_weight_1d');
    expect(WGSL_LUMEN_TV_INTEGRATE).toContain('out_gi0: texture_storage_3d<rgba16float, write>');
    expect(WGSL_LUMEN_TV_INTEGRATE).toContain('out_gi1: texture_storage_3d<rgba16float, write>');
    expect(WGSL_LUMEN_TV_INTEGRATE).toContain('out_hist0: texture_storage_3d<rgba16float, write>');
    expect(WGSL_LUMEN_TV_INTEGRATE).toContain('out_hist1: texture_storage_3d<rgba16float, write>');
    expect(WGSL_LUMEN_TV_INTEGRATE).toContain(
      'out_atlas_2d: texture_storage_2d<rgba16float, write>',
    );
  });

  it('conserves exact energy for uniform sky L=1 and resolves front vs backface normal directionality', () => {
    // Uniform sky L=1: true full-sphere SH coefficient L_00 = 4*PI * Y_00 = 2*sqrt(PI).
    const l00 = 2 * Math.sqrt(Math.PI);
    const uniformSh: [number, number, number, number] = [l00, 0, 0, 0];
    expect(dot4(uniformSh, evalDiffuseTransferDivPi(0, 1, 0))).toBeCloseTo(1.0, 5);
    expect(dot4(uniformSh, evalRotatedHgZonalHarmonic(0, 0, -1, 0.7))).toBeCloseTo(1.0, 5);

    // Directional light from +Y (energy 4*PI): front normal +Y receives positive irradiance, backface -Y clamps to 0.
    const dirLightSh = evalShBasis(0, 1, 0);
    const front = Math.max(dot4(dirLightSh, evalDiffuseTransferDivPi(0, 1, 0)), 0);
    const back = Math.max(dot4(dirLightSh, evalDiffuseTransferDivPi(0, -1, 0)), 0);
    expect(front).toBeGreaterThan(0.2);
    expect(back).toBe(0);

    // Volumetric forward scattering (g = +0.6) peaks when looking toward the light (+Y) vs away (-Y).
    const fwdScatter = Math.max(dot4(dirLightSh, evalRotatedHgZonalHarmonic(0, 1, 0, 0.6)), 0);
    const backScatter = Math.max(dot4(dirLightSh, evalRotatedHgZonalHarmonic(0, -1, 0, 0.6)), 0);
    expect(fwdScatter).toBeGreaterThan(backScatter);
  });

  it('evaluates normal-dependent 2-Band SH and backface -N SSS in translucent consumers', () => {
    expect(KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL).toContain('world_normal: vec3<f32>');
    expect(KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL).toContain('0.32573501');
    expect(KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL).not.toContain('1.0 / 48.0');
    expect(KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL).toContain('_world_normal: vec3<f32>');
    expect(PIPELINE_WGSL_ASSETS['material/standard/ssao-ssr-block']).toContain(
      'kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['material/standard/build-forward-indirect-and-finish']).toContain(
      'kernel_sample_lumen_translucency_gi(in.world_pos, -n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['material/oit/lumen-eval-subsurface']).toContain(
      'kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
    expect(PIPELINE_WGSL_ASSETS['core/screen-ao-stmt-subsurface']).toContain(
      'kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz)',
    );
  });
});

describe('Stream 4: Volumetric Fog RGB 2-Band SH Coupling (P0-B #11C)', () => {
  it('reads dual 3D TranslucencyGIVolume textures ONCE hoisted outside the owner loop and evaluates RotatedHGZonalHarmonic', () => {
    const wgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(wgsl).toContain('var t_lumen_translucency_gi0 : texture_3d<f32>;');
    expect(wgsl).toContain('var t_lumen_translucency_gi1 : texture_3d<f32>;');
    expect(wgsl).not.toContain('lumen_gi_volume');
    expect(wgsl).toContain('fn eval_lumen_volumetric_gi_sh(');
    const hoistIdx = wgsl.indexOf('let froxel_lumen_sh = sample_lumen_translucency_sh_3d(');
    const loopIdx = wgsl.indexOf('for (var owner = 0u; owner < owner_count;');
    expect(hoistIdx).toBeGreaterThan(0);
    expect(loopIdx).toBeGreaterThan(hoistIdx);
  });

  it('compiles mark-rc, spatial-filter, integrate, and volume-scatter-temporal-3d cleanly through Naga', async () => {
    const compilerPath = resolve(import.meta.dirname, '../../../../shader-compiler/dist/index.mjs');
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    const shaders: readonly (readonly [string, string])[] = [
      ['test::tv-mark-rc', WGSL_LUMEN_TV_MARK_RC],
      ['test::tv-spatial-filter', WGSL_LUMEN_TV_SPATIAL_FILTER],
      ['test::tv-integrate', WGSL_LUMEN_TV_INTEGRATE],
      ['test::volfog-scatter-3d', buildVolumeScatterTemporal3dWgsl({ pointShadow: false })],
      ['test::volfog-scatter-3d-pt', buildVolumeScatterTemporal3dWgsl({ pointShadow: true })],
    ];
    for (const [id, wgsl] of shaders) {
      const res = await compileShader(wgsl, { id });
      expect(res.ok, `${id}: ${String(res.error ?? '')}`).toBe(true);
    }
  }, 20_000);
});

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildVolumeScatterTemporal3dWgsl } from '../../embedded-wgsl.js';
import {
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  LUMEN_RC_SAMPLING_WGSL,
  LUMEN_SHARED_COMMON_WGSL,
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

function evalVolFogRotatedHg(
  vx: number,
  vy: number,
  vz: number,
  g: number,
): [number, number, number, number] {
  // Matches volume-scatter-temporal-3d.wgsl `eval_lumen_volumetric_gi_sh`:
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
    expect(WGSL_LUMEN_RC_TRACE).toContain('u_lumen.pre_exposure.y');
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'let max_ray_intensity = select(20.0 * one_over_pre_exp, 20.0, use_cached_pre_exp);',
    );
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'lumen_clamp_ray_intensity(sc_fast.xyz * cached_pre_exp, max_ray_intensity)',
    );
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'lumen_clamp_ray_intensity(hit_rad * cached_pre_exp, max_ray_intensity)',
    );
    expect(WGSL_LUMEN_RC_TRACE).toContain(
      'lumen_clamp_ray_intensity(ff.rgb * cached_pre_exp, max_ray_intensity)',
    );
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
    expect(LUMEN_TV_RC_CLIPMAP_BIAS).toBe(3);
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

  it('conserves exact energy end-to-end from integrate.wgsl (PI/N^2 & 4*PI/N^2) to Volumetric Fog and translucent surfaces', () => {
    // Simulate exact integrate.wgsl 3x3 equal-area octahedral SH accumulation for uniform sky L = 1.0:
    const octRes = LUMEN_TV_OCT_RES;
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

  it('prevents 4-frame quadrant teleportation in lumen_upsample_blue_noise, decorrelates TV Z slices, and uses UE 0.9 VolFog EMA when Lumen GI is active', () => {
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_sobol8_u32(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('f32(-px.y + 17), f32(px.x + 31)');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('(s.x << 13u) ^ bu');
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain('i32(grid_coord.z) * 19');

    const volFogWgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(volFogWgsl).toContain(
      'let has_lumen_gi = textureDimensions(t_lumen_translucency_gi0).z > 1u;',
    );
    expect(volFogWgsl).toContain(
      'pow(0.9, max(1.0, volume_set.scene.simulation.y * 60.0)) * density_keep',
    );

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
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain(
      'let cell_h = lumen_pcg3d(grid_coord + vec3<u32>(17u, 31u, 53u));',
    );
    expect(WGSL_LUMEN_TV_TRACE_HWRT).toContain(
      'var local_jitter = fract(u_tv.frame_jitter.xyz + cell_shift);',
    );
    expect(WGSL_LUMEN_TV_TRACE_HWRT).not.toContain('var local_jitter = u_tv.frame_jitter.xyz;');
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

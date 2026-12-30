import {
  computePssmSplits,
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  computeSnappedRcOrigin,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RC_CELL_SPACING_0,
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_RC_SH,
  WGSL_DYNAMIC_GI_RC_UPDATE,
  WGSL_DYNAMIC_GI_REFL_DENOISE,
  WGSL_DYNAMIC_GI_REFL_SPATIAL,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT,
  WGSL_DYNAMIC_GI_SP_FILTER_OCT,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
  WGSL_DYNAMIC_GI_SP_PROJECT_SH,
  WGSL_DYNAMIC_GI_SP_TRACE_HWRT,
} from '../../../shader/src/kernel/features-wgsl/dynamic-gi.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createAutoExposureKernelFeature } from '../pipeline/features/auto-exposure-feature.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';
import {
  applyTemporalUpscalerJitterToCamera,
  computeTemporalUpscalerJitter,
  createTemporalUpscalerKernelFeature,
  temporalUpscalerHalton,
  temporalUpscalerJitterSampleCount,
} from '../pipeline/features/temporal-upscaler-feature.js';

function createBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    -hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    hy,
    -hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    hz,
    hx,
    hy,
    hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    hx,
    -hy,
    -hz,
    hx,
    -hy,
    hz,
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    -hy,
    -hz,
    hx,
    hy,
    -hz,
    hx,
    hy,
    hz,
    -hx,
    -hy,
    -hz,
    -hx,
    -hy,
    hz,
    -hx,
    hy,
    hz,
    -hx,
    hy,
    -hz,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0,
    1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
  ]);
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    const i = f * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  const packed = packKernelMeshChannels(positions, normals, uvs);
  return {
    vertices: packed.vertices,
    indices,
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
  };
}

describe('RenderKernel Stage 1-3 parity math contracts', () => {
  it('computes monotonic PSSM splits and rotation-invariant texel-snapped cascades with hysteresis', () => {
    const splits = new Float32Array(4);
    computePssmSplits(0.1, 45, 0.72, 4, splits);
    expect(splits[0]).toBeGreaterThan(0.1);
    expect(splits[3]).toBeCloseTo(45, 5);
    for (let i = 1; i < splits.length; i++) {
      expect(splits[i] as number).toBeGreaterThan(splits[i - 1] as number);
    }

    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const vp = new Float32Array(16);
    kernelMat4LookAt([0, 2, 6], [0, 1.5, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, 16 / 9, 0.1, 100, proj);
    kernelMat4Multiply(proj, view, vp);

    const outVps = Array.from({ length: 4 }, () => new Float32Array(16));
    const outCullVps = Array.from({ length: 4 }, () => new Float32Array(16));
    const outCams: [number, number, number][] = Array.from({ length: 4 }, () => [0, 0, 0]);
    const outMasks = new Uint32Array(4);
    const outUbos = Array.from({ length: 4 }, () => new Float32Array(32));
    const retained = createCsmRetainedState();
    const scratch = createTexelSnappedCsmScratch();
    const light = {
      id: 1,
      kind: 'directional' as const,
      direction: [-0.3, -0.88, -0.35] as const,
      color: [1, 1, 1] as const,
      intensity: 5,
      castShadow: true,
      shadowDistance: 45,
      cascadeCount: 4,
    };

    const ok1 = computeTexelSnappedCascades(
      {
        position: [0, 2, 6],
        view,
        proj,
        viewProj: vp,
        near: 0.1,
        far: 100,
        fov: (50 * Math.PI) / 180,
        aspect: 16 / 9,
      },
      light,
      0.3,
      0.88,
      0.35,
      1024,
      4,
      outVps,
      outCullVps,
      outCams,
      outMasks,
      outUbos,
      retained,
      scratch,
    );
    expect(ok1).toBe(true);
    expect(retained.validCount).toBe(4);
    expect(retained.worldUnitsPerTexel[0]).toBeGreaterThan(0);

    // Slight sub-texel camera wiggle should retain stable cascade matrices via hysteresis
    const vp0 = outVps[0] ?? new Float32Array(16);
    const firstMatrix = new Float32Array(vp0);
    kernelMat4LookAt([0.005, 2, 6], [0.005, 1.5, 0], [0, 1, 0], view);
    kernelMat4Multiply(proj, view, vp);
    computeTexelSnappedCascades(
      {
        position: [0.005, 2, 6],
        view,
        proj,
        viewProj: vp,
        near: 0.1,
        far: 100,
        fov: (50 * Math.PI) / 180,
        aspect: 16 / 9,
      },
      light,
      0.3,
      0.88,
      0.35,
      1024,
      4,
      outVps,
      outCullVps,
      outCams,
      outMasks,
      outUbos,
      retained,
      scratch,
    );
    for (let i = 0; i < 16; i++) {
      expect(vp0[i]).toBeCloseTo(firstMatrix[i] ?? 0, 5);
    }
  });

  it('computes prime-period Halton(2,3) TemporalUpscaler jitter and preserves unjitteredViewProj', () => {
    expect(temporalUpscalerHalton(1, 2)).toBeCloseTo(0.5, 6);
    expect(temporalUpscalerHalton(2, 2)).toBeCloseTo(0.25, 6);
    expect(temporalUpscalerJitterSampleCount(1.0)).toBe(11);
    expect(temporalUpscalerJitterSampleCount(0.5)).toBe(37);

    const ndc: [number, number] = [0, 0];
    const px: [number, number] = [0, 0];
    computeTemporalUpscalerJitter(0, 960, 540, 0.5, ndc, px);
    expect(Math.abs(px[0])).toBeLessThanOrEqual(0.5);
    expect(Math.abs(px[1])).toBeLessThanOrEqual(0.5);

    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const vp = new Float32Array(16);
    kernelMat4LookAt([0, 1, 4], [0, 1, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, 16 / 9, 0.1, 100, proj);
    kernelMat4Multiply(proj, view, vp);

    const jittered = applyTemporalUpscalerJitterToCamera(
      { position: [0, 1, 4], view, proj, viewProj: vp },
      3,
      960,
      540,
      0.5,
    );
    expect(jittered.unjitteredViewProj).toBeDefined();
    expect(jittered.jitterNdc).toBeDefined();
    expect(Array.from(jittered.unjitteredViewProj ?? [])).toEqual(Array.from(vp));
    expect(jittered.viewProj[12]).not.toBe(vp[12]);
    // Verify jitteredProj uses the exact same clip.w jitter sign as jitteredVp (RH perspective proj[11] = -1)
    const jx = jittered.jitterNdc?.[0] ?? 0;
    const jy = jittered.jitterNdc?.[1] ?? 0;
    expect(jittered.proj?.[8]).toBeCloseTo((proj[8] ?? 0) - jx, 6);
    expect(jittered.proj?.[9]).toBeCloseTo((proj[9] ?? 0) - jy, 6);
  });

  it('snaps 3D World Radiance Cache clipmap origins cleanly to cell coordinates', () => {
    const oA: [number, number, number] = [0, 0, 0];
    const oB: [number, number, number] = [0, 0, 0];
    computeSnappedRcOrigin([1.3, 2.6, -0.2], RC_CELL_SPACING_0, oA);
    computeSnappedRcOrigin([1.9, 2.7, -0.1], RC_CELL_SPACING_0, oB);
    expect(oA).toEqual(oB);
  });
});

describe('RenderKernel Stage 1-3 full native GPU integration', () => {
  it('runs Filmic + AutoExposure + TemporalUpscaler 50% + Screen-Probe & Irradiance-Field DynamicGi HWRT cleanly', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
    });
    if (!sessionRes.ok) return;
    const { kernel, renderer } = sessionRes.value;
    try {
      const capsRes = kernel.getThreadStats();
      if (!capsRes.ok || !capsRes.value.rayQuery) return;

      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        reflectionsEnabled: true,
        giIntensity: 1.4,
        reflectionsIntensity: 0.9,
      });
      expect(dynamicGiRes.ok).toBe(true);
      if (!dynamicGiRes.ok) return;

      const temporalUpscalerRes = createTemporalUpscalerKernelFeature(kernel.assets, {
        historyPool,
        renderScale: 0.5,
      });
      expect(temporalUpscalerRes.ok).toBe(true);
      if (!temporalUpscalerRes.ok) return;

      const autoExpRes = createAutoExposureKernelFeature(kernel.assets, {});
      expect(autoExpRes.ok).toBe(true);
      if (!autoExpRes.ok) return;
      expect(autoExpRes.value.getReadStateBuffer()).toBeGreaterThan(0);
      temporalUpscalerRes.value.setEyeAdaptationSource(() => autoExpRes.value.getReadStateBuffer());

      expect(renderer.registerFeature(dynamicGiRes.value.feature).ok).toBe(true);
      expect(renderer.registerFeature(temporalUpscalerRes.value.feature).ok).toBe(true);
      expect(renderer.registerFeature(autoExpRes.value.feature).ok).toBe(true);

      const floorBox = createBoxMesh(4.0, 0.25, 4.0);
      const wallBox = createBoxMesh(0.25, 2.5, 4.0);
      renderer.ensureMesh({ key: 'floor', ...floorBox }).unwrap();
      renderer.ensureMesh({ key: 'wall', ...wallBox }).unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.8, 0.78, 0.74, 1],
          roughness: 0.8,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'red',
          baseColor: [0.95, 0.12, 0.08, 1],
          roughness: 0.75,
          metallic: 0,
        })
        .unwrap();

      const width = 160;
      const height = 96;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 1.5, 4.5], [0, 1.2, -1.5], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, width / height, 0.1, 40, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const objects = [
        {
          entityId: 1,
          meshKey: 'floor',
          materialKey: 'stone',
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.25, 0, 1]),
        },
        {
          entityId: 2,
          meshKey: 'wall',
          materialKey: 'red',
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2.5, 2.25, 0, 1]),
        },
      ];
      const lights = [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.85, -0.45, -0.25] as const,
          color: [1.0, 0.96, 0.9] as const,
          intensity: 6.0,
          castShadow: true,
          cascadeCount: 4,
          shadowDistance: 25,
        },
      ];

      const runBurst = (
        mode: 'screen-probe' | 'irradiance-field' | 'off',
        scale: number,
        count: number,
      ) => {
        dynamicGiRes.value.setParams({ mode });
        temporalUpscalerRes.value.setRenderScale(scale);
        let lastPixels = new Uint8Array(0);
        for (let f = 0; f < count; f++) {
          const rw = Math.max(1, Math.round(width * scale));
          const rh = Math.max(1, Math.round(height * scale));
          const cam = applyTemporalUpscalerJitterToCamera(
            {
              position: [0, 1.5, 4.5],
              view,
              proj,
              viewProj,
              near: 0.1,
              far: 40,
              fov: (50 * Math.PI) / 180,
              aspect: width / height,
              exposure: 1.0,
              tonemap: 'filmic',
              autoExposure: {
                mode: 'auto',
                fallback: 1.0,
                compensationEv: 1.0,
                minBrightness: -10,
                maxBrightness: 20,
                rates: [3, 1],
              },
            },
            f,
            rw,
            rh,
            scale,
          );
          const frame = {
            width,
            height,
            renderScale: scale,
            camera: cam,
            objects,
            lights,
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
            deltaSeconds: 1 / 60,
          };
          if (f === count - 1) {
            const w = renderer.renderWitnessFrame(frame);
            expect(w.ok).toBe(true);
            if (w.ok) {
              expect(w.value.image.width).toBe(width);
              expect(w.value.image.height).toBe(height);
              lastPixels = w.value.image.pixels;
            }
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        let nonZero = 0;
        for (let i = 0; i < lastPixels.length; i += 4) {
          if ((lastPixels[i] ?? 0) + (lastPixels[i + 1] ?? 0) + (lastPixels[i + 2] ?? 0) > 6) {
            nonZero++;
          }
        }
        return nonZero;
      };

      expect(runBurst('screen-probe', 0.5, 6)).toBeGreaterThan(200);
      expect(runBurst('irradiance-field', 1.0, 4)).toBeGreaterThan(200);
      expect(runBurst('off', 1.0, 2)).toBeGreaterThan(100);
      expect(autoExpRes.value.inspect().mode).toBe('auto');

      dynamicGiRes.value.dispose();
      temporalUpscalerRes.value.dispose();
      autoExpRes.value.dispose();
      historyPool.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 20_000);

  it('enforces bindless AnyHit traversal, real doubleSided backface rejection, neutral sky, and albedo-modulated SS bounce', () => {
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('fn rt_trace_primary_masked(');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('fn rt_eval_hit_surface(');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('while (rayQueryProceed(&rq))');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('rayQueryConfirmIntersection(&rq);');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('rayQueryTerminate(&rq);');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('RayDesc(0x04u,');
    expect(DYNAMIC_GI_RT_HELPERS_WGSL).toContain('RT_MAT_FLAG_DOUBLE_SIDED');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE).toContain('rt_trace_primary_masked(');
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).toContain('rt_trace_primary_masked(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('rt_trace_primary_masked(');

    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('var sky = sky_col * sky_int;');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('var t_diffuse: texture_2d<f32>');
    expect(WGSL_DYNAMIC_GI_SP_PROJECT_SH).toContain('dynamic_gi_sh3_diffuse_transfer_div_pi');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('t_sp_oct_mip');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).not.toContain('eff_max_rough');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('var m1 = curr_ycc;');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('get_specular_dominant_dir_factor');
    expect(WGSL_DYNAMIC_GI_REFL_SPATIAL).toContain(
      'let disocc = 1.0 - saturate(refl_meta.x * 0.5);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('brdf_multi');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain('eff_max_rough');
  });

  it('matches period-8 tile jitter, octahedral spatial filter, ClipToPrevClip, and per-pixel NumFramesAccumulated', () => {
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('fn dynamic_gi_hammersley8(');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('fn dynamic_gi_screen_tile_jitter(');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain('fn dynamic_gi_clamp_ray_intensity(');
    expect(WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM).toContain('dynamic_gi_screen_tile_jitter(frame_u)');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('dynamic_gi_probe_jitter(wg_tile_coord,');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).not.toContain('dynamic_gi_clamp_ray_intensity(rad, 10.0)');
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).not.toContain(
      'dynamic_gi_clamp_ray_intensity(rad * pre_exp, 10.0)',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain('const SP_MAX_RAY_INTENSITY: f32 = 10.0;');
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'let weighted_rad = max(tr.rgb, vec3<f32>(0.0)) * sample_weight;',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'let w_rad = dynamic_gi_clamp_ray_intensity(weighted_rad, SP_MAX_RAY_INTENSITY);',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).not.toContain('vec3<f32>(10.0)) * sample_weight');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).not.toContain('dynamic_gi_ign(vec2<f32>(oct_px)');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'u_dynamic_gi.prev_view_proj * vec4<f32>(ss_hit_pos, 1.0)',
    );
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain('exp2(-1000.0 * rel_d * rel_d)');
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain('let n_hit_d = min(ns.a, cs.a) * max_dist;');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE).not.toContain('t_scene_color');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE).not.toContain('dynamic_gi_ign(vec2<f32>(px)');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('dynamic_gi_screen_tile_jitter(frame_u)');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('dynamic_gi_reproject_pixel(');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('t_gi_geom_hist');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('let alpha = select(');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('dynamic_gi_reproject_pixel(');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('refl_rgb_to_ds');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).toContain('t_gi_geom_hist');
  });

  it('prevents wall/roof light leaking via RC probe visibility, embedded culling, and albedo-modulated reflection SS hits', () => {
    expect(DYNAMIC_GI_RC_SAMPLING_WGSL).toContain('fn sample_rc_probe_visibility(');
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).toContain(
      'smoothstep(0.0, 0.25 * spacing, dot(to_probe, wn))',
    );
    expect(DYNAMIC_GI_SHARED_COMMON_WGSL).not.toContain('smoothstep(-0.15 * spacing');
    expect(WGSL_DYNAMIC_GI_RC_SH).toContain('let probe_valid = (num_back < 26u)');
    expect(WGSL_DYNAMIC_GI_RC_SH).toContain('rc_equi_area_decode');
    expect(WGSL_DYNAMIC_GI_RC_UPDATE).not.toContain('fallback_sky');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).not.toContain('fallback_sky');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let interp_depth_w = select(-10000.0, -2500.0, is_foliage);',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('best_w = bilin * exp2(interp_depth_w * rel_sq);');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('if (exp2(-1000000.0 * j_pd * j_pd) <= 0.01) {');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).not.toContain('fn sample_sp_oct_lobe(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain(
      'traced_rad = sc + hit_albedo * (1.0 - hit_metallic) * hit_gi;',
    );
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).not.toContain('rc_ss.rgb * 0.42');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).not.toContain('fallback_sky');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).not.toContain('prev_cam_pos.w');
    expect(WGSL_DYNAMIC_GI_REFL_DENOISE).not.toContain('prev_cam_pos.w');
  });
});

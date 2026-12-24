import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WATER_REFLECTION_COMPOSITE_WGSL } from '../index.js';
import {
  buildKernel4BglCustomSurfaceWgsl,
  buildKernel4BglPbrWgsl,
  LUMEN_SHARED_COMMON_WGSL,
  stripUnsupportedForwardExtrasWgsl,
  WGSL_KERNEL_4BGL_PBR_OIT,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
} from '../kernel/index.js';
import {
  installOptionalLumenTranslucencyRcRefl,
  LUMEN_TRANSLUCENCY_RC_ATLAS_HEIGHT,
  LUMEN_TRANSLUCENCY_RC_ATLAS_WIDTH,
  WGSL_LUMEN_TRANSLUCENCY_RC_REFL,
} from '../kernel-srp/features/lumen-secondary-reflections.js';

describe('Lumen P0-A #5: Sky Miss Mip 0, Virtual Hit Parallax Reprojection, and Mirror Convergence', () => {
  it('samples sky cubemap at mip 0.0 on reflection sky misses (never path_rough)', () => {
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain(
      'lumen_sample_sky(cur_rd, 0.0, t_sky_env, s_lin, u_lumen)',
    );
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).not.toContain(
      'lumen_sample_sky(cur_rd, path_rough, t_sky_env, s_lin, u_lumen)',
    );
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain(
      'hit_dist = min(max(max_dist, u_lumen.far_field0.z), 60000.0);',
    );
  });

  it('removes the 48m hit_dist clamp and reprojects virtual hits via unjittered ClipToPrevClip + velocity delta', () => {
    expect(WGSL_LUMEN_REFL_DENOISE).not.toContain('clamp(center_raw.a, 0.0, 48.0)');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('let hit_dist = clamp(center_raw.a, 0.0, 65000.0);');
    expect(WGSL_LUMEN_REFL_DENOISE).not.toContain(
      'u_lumen.prev_view_proj * vec4<f32>(virtual_wp, 1.0)',
    );
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('fn lumen_reproject_reflection_hit(');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain(
      'let prev_hclip = u_lumen.clip_to_prev_clip * vec4<f32>(ndc_xy, hit_depth, 1.0);',
    );
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('prev_huv += surf_reproj.prev_uv - ref_prev_uv;');
  });

  it('disables surface-normal and depth rejection on virtual hit-reprojected history (REFLECT_HIT_DEPTH_TEST 0)', () => {
    const start = WGSL_LUMEN_REFL_DENOISE.indexOf('fn fetch_hit_refl_history(');
    expect(start).toBeGreaterThan(-1);
    const end = WGSL_LUMEN_REFL_DENOISE.indexOf('fn refl_compute_neighborhood_moments(', start);
    expect(end).toBeGreaterThan(start);
    const fnBody = WGSL_LUMEN_REFL_DENOISE.slice(start, end);
    expect(fnBody).not.toContain('t_gi_geom_hist');
    expect(fnBody).not.toContain('dot(wn');
    expect(fnBody).toContain('if (h_tap.r < 0.0)');
  });

  it('gates fast mirror max_frames convergence strictly on 1x1 full-res tracing', () => {
    expect(WGSL_LUMEN_REFL_DENOISE).toContain(
      'let downsample_factor = select(u32(u_lumen.refl_extra.x + 0.5), 2u, u_lumen.refl_extra.x < 0.5);',
    );
    expect(WGSL_LUMEN_REFL_DENOISE).toContain(
      'let max_frames = select(12.0, mix(2.0, 12.0, saturate(roughness / 0.05)), downsample_factor == 1u);',
    );
  });
});

describe('Lumen P0-B #13: Exponential Height Fog & Aerial Perspective on Reflection Rays', () => {
  it('declares reusable height-fog and aerial-perspective ray helpers in shared-common.wgsl', () => {
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fog_params0: vec4<f32>,');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('atmo_aerial: array<vec4<f32>, 7>,');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_ray_height_fog(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_ray_aerial_perspective(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_get_fog_on_luminance(');
    // Exact analytical sky-miss integral avoids saturating zenith rays at infinity.
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('optical_depth = clamp(rho / kr, 0.0, 80.0);');
  });

  it('applies lumen_get_fog_on_luminance in both HWRT and screen-space reflection traces', () => {
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain('lumen_get_fog_on_luminance(');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('lumen_get_fog_on_luminance(');
  });
});

describe('Lumen P0-B #12: Non-Front-Layer & OIT Translucent Radiance Cache Reflection Fallback', () => {
  it('evaluates parallax-corrected RC reflections and live maxRoughness across PBR, custom surface, and OIT', () => {
    const pbr = buildKernel4BglPbrWgsl(false);
    const custom = buildKernel4BglCustomSurfaceWgsl({
      fsSurfaceWgsl: 'var out: SurfaceOutput; out.baseColor = vec3<f32>(1.0); return out;',
    });

    for (const shader of [pbr, custom]) {
      expect(shader).toContain('let _fl_max_rough = kernel_lumen_refl_max_roughness();');
      expect(shader).toContain('saturate((_fl_max_rough - _ssr_rough) / 0.12)');
      expect(shader).not.toContain('saturate((0.55 - _ssr_rough) / 0.12)');
      expect(shader).toContain('kernel_sample_lumen_translucency_rc_refl(');
    }

    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain('kernel_sample_lumen_translucency_rc_refl(');
    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain('(u_view.subsurface_profile_meta.w & 8u) != 0u');
  });

  it('strips forward_extras cleanly without leaving dangling t_ssao_mask or ssr_hit references', () => {
    const pbrStripped = stripUnsupportedForwardExtrasWgsl(buildKernel4BglPbrWgsl(false));
    const oitStripped = stripUnsupportedForwardExtrasWgsl(WGSL_KERNEL_4BGL_PBR_OIT);
    for (const stripped of [pbrStripped, oitStripped]) {
      expect(stripped).not.toContain('t_ssao_mask');
      expect(stripped).not.toContain('t_ssr_history');
      expect(stripped).not.toContain('t_hzb');
      expect(stripped).toContain('fn kernel_sample_lumen_translucency_rc_refl(');
      expect(stripped).toContain('fn kernel_lumen_refl_max_roughness() -> f32');
      expect(stripped).toContain('let ssr_hit = vec4<f32>(0.0);');
    }
  });

  it('bakes 2-clipmap parallax-corrected RC atlas (256x388) and is zero-cost when disabled', () => {
    expect(LUMEN_TRANSLUCENCY_RC_ATLAS_WIDTH).toBe(256);
    expect(LUMEN_TRANSLUCENCY_RC_ATLAS_HEIGHT).toBe(388);
    expect(WGSL_LUMEN_TRANSLUCENCY_RC_REFL).toContain(
      'SampleRadianceCacheProbeWithParallaxCorrection(',
    );
    expect(WGSL_LUMEN_TRANSLUCENCY_RC_REFL).toContain(
      'let max_r = max(u_lumen.refl_params.y, 0.08);',
    );

    const disabled = installOptionalLumenTranslucencyRcRefl({} as never, {}, false);
    expect(disabled.ok).toBe(true);
    if (disabled.ok) expect(disabled.value).toBeUndefined();

    const noLumen = installOptionalLumenTranslucencyRcRefl({} as never, {}, true);
    expect(noLumen.ok).toBe(true);
    if (noLumen.ok) expect(noLumen.value).toBeUndefined();
  });

  it('validates all modified reflection, translucency RC atlas, PBR, OIT, and water WGSL shaders through Naga', async () => {
    const compilerPath = resolve(import.meta.dirname, '../../../shader-compiler/dist/index.mjs');
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    const shaders: readonly (readonly [string, string])[] = [
      ['refl-trace-v2', WGSL_LUMEN_REFL_TRACE_V2],
      ['refl-resolve', WGSL_LUMEN_REFL_RESOLVE],
      ['refl-denoise', WGSL_LUMEN_REFL_DENOISE],
      ['refl-spatial', WGSL_LUMEN_REFL_SPATIAL],
      ['translucency-rc-refl', WGSL_LUMEN_TRANSLUCENCY_RC_REFL],
      ['water-reflection-composite', WATER_REFLECTION_COMPOSITE_WGSL],
      ['4bgl-pbr', buildKernel4BglPbrWgsl(false)],
      ['4bgl-pbr-stripped', stripUnsupportedForwardExtrasWgsl(buildKernel4BglPbrWgsl(false))],
      ['4bgl-pbr-oit', WGSL_KERNEL_4BGL_PBR_OIT],
      ['4bgl-pbr-oit-stripped', stripUnsupportedForwardExtrasWgsl(WGSL_KERNEL_4BGL_PBR_OIT)],
      [
        '4bgl-custom-opaque-specialized',
        buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 1,
          standardPbrOnly: true,
          opaqueSurface: true,
          lumenTranslucencyMode: 'gi-only',
          inlineSsr: false,
          reflectionProbes: false,
          hdrOnlyOutput: true,
          unfoggedOpaque: true,
          skipAlphaClip: true,
          noTransparentAerial: true,
          fsSurfaceWgsl: '  base = vec3<f32>(0.2, 0.4, 0.5);',
          fsFinishLightingWgsl: '  outgoing_lit = outgoing_lit + vec3<f32>(0.01);',
        }),
      ],
      [
        '4bgl-custom-opaque-specialized-stripped',
        stripUnsupportedForwardExtrasWgsl(
          buildKernel4BglCustomSurfaceWgsl({
            skinned: false,
            extraVec4Count: 1,
            standardPbrOnly: true,
            opaqueSurface: true,
            lumenTranslucencyMode: 'gi-only',
            inlineSsr: false,
            reflectionProbes: false,
            hdrOnlyOutput: true,
            unfoggedOpaque: true,
            skipAlphaClip: true,
            noTransparentAerial: true,
            fsSurfaceWgsl: '  base = vec3<f32>(0.2, 0.4, 0.5);',
            fsFinishLightingWgsl: '  outgoing_lit = outgoing_lit + vec3<f32>(0.01);',
          }),
        ),
      ],
    ];
    for (const [label, source] of shaders) {
      const res = await compileShader(source, { id: `test::lumen-s3::${label}` });
      expect(res.ok, `${label} failed Naga: ${JSON.stringify(res.error)}`).toBe(true);
    }
  }, 30_000);

  it('prunes unused PBR lobes, RC reflections, inline SSR, probes, and tonemap in specialized opaque custom surfaces and decodes VSM shadow mask', () => {
    const specialized = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      standardPbrOnly: true,
      opaqueSurface: true,
      lumenTranslucencyMode: 'gi-only',
      inlineSsr: false,
      reflectionProbes: false,
      hdrOnlyOutput: true,
      unfoggedOpaque: true,
      skipAlphaClip: true,
      noTransparentAerial: true,
      fsSurfaceWgsl: '  base = vec3<f32>(0.2, 0.4, 0.5);',
      fsFinishLightingWgsl: '  outgoing_lit = outgoing_lit + vec3<f32>(0.01);',
    });
    expect(specialized).toContain('const is_transparent = false;');
    expect(specialized).toContain('fn kernel_sample_lumen_translucency_gi(');
    expect(specialized).toContain('outgoing_lit = outgoing_lit + vec3<f32>(0.01);');
    expect(specialized).toContain('(u_view.subsurface_profile_meta.w & 64u) != 0u');
    expect(specialized).not.toContain('kernel_sample_lumen_translucency_rc_refl');
    expect(specialized).not.toContain('kernel_lumen_sample_tr_rc_clipmap');
    expect(specialized).not.toContain('kernel_trace_inline_ssr');
    expect(specialized).not.toContain('ueFilmToneMap');
    expect(specialized).not.toContain('fn apply_view_fog(');
    expect(specialized).not.toContain('clearcoat');
    expect(specialized).not.toContain('sheen_direct');
    expect(specialized).not.toContain('aniso_geom_b');
    expect(specialized).not.toContain('eval_physical_brdf');

    const noLumen = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      standardPbrOnly: true,
      opaqueSurface: true,
      lumenTranslucencyMode: 'none',
      inlineSsr: false,
      fsSurfaceWgsl: '  base = vec3<f32>(0.2, 0.4, 0.5);',
    });
    expect(noLumen).not.toContain('kernel_lumen_translucency_gi_extent');
    expect(noLumen).not.toContain('kernel_lumen_sample_tr_rc_clipmap');
  });
});

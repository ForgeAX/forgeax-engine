import { packMaterialParams } from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  buildKernel4BglCustomShadowWgsl,
  WGSL_KERNEL_4BGL_GBUFFER,
  WGSL_KERNEL_4BGL_GBUFFER_SKINNED,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_UNIFORM_PBR,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED,
} from '../pipeline/shaders.js';
import {
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
} from '../pipeline/shared-shaders.js';

const PI = Math.PI;
const F16_SAFE_MAX = 65000.0;

/** Reference TS mirror of WGSL `d_ggx` in `shared-shaders.ts`. */
function evalDGgx(ndoth: number, alphaR: number): number {
  const a2 = Math.max(alphaR * alphaR, 1e-6);
  const denom = (ndoth * a2 - ndoth) * ndoth + 1.0;
  return Math.min(a2 / Math.max(PI * denom * denom, 1e-12), F16_SAFE_MAX);
}

/** Reference TS mirror of WGSL `d_ggx_aniso` in `shared-shaders.ts`. */
function evalDGgxAniso(
  ndoth: number,
  tdoth: number,
  bdoth: number,
  at: number,
  ab: number,
): number {
  const atS = Math.max(at, 0.002);
  const abS = Math.max(ab, 0.002);
  const a2 = atS * abS;
  const x = tdoth / atS;
  const y = bdoth / abS;
  const denom = x * x + y * y + ndoth * ndoth;
  return Math.min(1.0 / Math.max(PI * a2 * denom * denom, 1e-12), F16_SAFE_MAX);
}

/** Reference TS mirror of WGSL `kernel_sanitize_hdr` in `shared-shaders.ts`. */
function sanitizeHdrChannel(v: number): number {
  return v >= 0.0 ? Math.min(v, F16_SAFE_MAX) : 0.0;
}

/** Reference TS mirror of WGSL `decodeTangentSpaceNormalRg` Z reconstruction (UE UnpackNormalMap). */
function decodeTangentNormalZ(r: number, g: number): number {
  const nx = r * 2.0 - 1.0;
  const ny = g * 2.0 - 1.0;
  return Math.sqrt(Math.min(1.0, Math.max(0.0, 1.0 - (nx * nx + ny * ny))));
}

describe('PBR anisotropic GGX, f16 HDR guard, and 2-channel normal Z decode', () => {
  it('aligns anisotropic GGX roughness to Three.js alphaT = mix(a, 1, aniso^2), alphaB = a with clamped anisotropy', () => {
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let alpha_r = max(roughness * roughness, 0.002);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let aniso_c = saturate(anisotropy);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let at = mix(alpha_r, 1.0, aniso_c * aniso_c);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let ab = alpha_r;');
  });

  it('uses scale-invariant d_ggx_aniso and f16-safe upper bounds on d_ggx and d_ggx_aniso', () => {
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let at_s = max(at, 0.002);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let ab_s = max(ab, 0.002);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let x = tdoth / at_s;');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let y = bdoth / ab_s;');
    expect(KERNEL_WGSL_PBR_BRDF).toContain(
      'min(1.0 / max(PI * a2 * denom * denom, 1e-12), 65000.0)',
    );
    expect(KERNEL_WGSL_PBR_BRDF).toContain('min(a2 / max(PI * denom * denom, 1e-12), 65000.0)');
  });

  it('matches isotropic d_ggx exactly when at == ab across smooth and rough regimes without v2 underflow', () => {
    const roughnessSamples = [0.045, 0.08, 0.15, 0.35, 0.56, 0.9];
    const thetaSamples = [0.0, 0.02, 0.1, 0.4, 1.0];
    for (const r of roughnessSamples) {
      const a = Math.max(r * r, 0.002);
      for (const theta of thetaSamples) {
        const ndoth = Math.cos(theta);
        const sinTheta = Math.sin(theta);
        const tdoth = sinTheta * 0.6;
        const bdoth = sinTheta * 0.8;
        const iso = evalDGgx(ndoth, a);
        const aniso = evalDGgxAniso(ndoth, tdoth, bdoth, a, a);
        expect(Number.isFinite(aniso)).toBe(true);
        expect(aniso).toBeLessThanOrEqual(F16_SAFE_MAX);
        // Smooth peak at r=0.045 previously underflowed v2 < 1e-7 and collapsed to ~0.002;
        // scale-invariant form stays identical to isotropic GGX up to f16 cap.
        expect(aniso).toBeCloseTo(iso, 4);
      }
    }
    // Verify smooth grazing peak is bounded below IEEE-754 f16 max (65504)
    expect(evalDGgx(1.0, 0.002025)).toBe(F16_SAFE_MAX);
    expect(evalDGgxAniso(1.0, 0.0, 0.0, 0.002025, 0.002025)).toBe(F16_SAFE_MAX);
    // Degenerate zero projections must stay finite and bounded below the f16 cap
    const degen = evalDGgxAniso(0.0, 0.0, 0.0, 0.5, 0.25);
    expect(Number.isFinite(degen)).toBe(true);
    expect(degen).toBeGreaterThan(0);
    expect(degen).toBeLessThanOrEqual(F16_SAFE_MAX);
  });

  it('sanitizes HDR outputs against negative, NaN, and f16-overflow values in all PBR/unlit shaders', () => {
    expect(KERNEL_WGSL_HDR_GUARD).toContain('fn kernel_sanitize_hdr');
    expect(KERNEL_WGSL_HDR_GUARD).toContain('65000.0');
    for (const shader of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED,
    ]) {
      expect(shader).toContain('kernel_sanitize_hdr(');
    }
    expect(sanitizeHdrChannel(Number.NaN)).toBe(0.0);
    expect(sanitizeHdrChannel(-3.5)).toBe(0.0);
    expect(sanitizeHdrChannel(Number.POSITIVE_INFINITY)).toBe(F16_SAFE_MAX);
    expect(sanitizeHdrChannel(90000.0)).toBe(F16_SAFE_MAX);
    expect(sanitizeHdrChannel(12.25)).toBe(12.25);
  });

  it('eliminates WGSL select(normalize(in.world_n), ...) UB across PBR, GBuffer, Shadow, and Fallback shaders', () => {
    const customShadow = buildKernel4BglCustomShadowWgsl({
      skinned: true,
      alphaTest: true,
      fsSurfaceWgsl: '  alpha = 0.5;',
    });
    for (const shader of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_4BGL_GBUFFER,
      WGSL_KERNEL_4BGL_GBUFFER_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED,
      customShadow,
    ]) {
      expect(shader).not.toContain('select(normalize(in.world_n)');
      expect(shader).toContain('inverseSqrt(max(in_n_len2, 1e-12))');
    }
  });

  it('reconstructs tangent-space Z via UE UnpackNormalMap (decodeTangentSpaceNormalRg) safely for 2-channel and RGB maps', () => {
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('decodeTangentSpaceNormalRg(n_sample_raw.xy)');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('sqrt(saturate(1.0 - dot(xy, xy)))');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).not.toContain('n_sample_raw.z < 0.001');

    // Flat normal (0.5, 0.5) decodes to Z = 1.0 regardless of B channel
    expect(decodeTangentNormalZ(0.5, 0.5)).toBeCloseTo(1.0, 5);
    // Tilted normal (0.8, 0.5) -> nx=0.6, ny=0.0 -> nz=0.8
    expect(decodeTangentNormalZ(0.8, 0.5)).toBeCloseTo(0.8, 5);
    // Extreme compression overshoot where nx^2 + ny^2 > 1 clamps safely to 0 without NaN
    expect(decodeTangentNormalZ(1.0, 1.0)).toBe(0.0);
  });

  it('applies Turquin / UE direct-light GGX multiple-scattering energy compensation across all 5 PBR BRDF paths', () => {
    expect(KERNEL_WGSL_PBR_BRDF).toContain('fn pbr_multiscatter_comp(');
    expect(KERNEL_WGSL_PBR_BRDF).toContain(
      'return pbr_comp_from_energy(f0, directDfgTerms(roughness, ndotv).energy);',
    );
    expect(KERNEL_WGSL_PBR_BRDF).not.toContain('let dfg = env_approximate_dfg(roughness, ndotv);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('return vec3<f32>(1.0) + f0 * (1.0 / ess - 1.0);');
    const compCalls = KERNEL_WGSL_PBR_BRDF.match(/pbr_multiscatter_comp\(f0, roughness, ndotv\)/g);
    expect(compCalls?.length).toBe(2);
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);',
    );
    const kdLines = KERNEL_WGSL_PBR_BRDF.match(
      /let kd = pbr_dielectric_kd\(f0, spec_f90, base, metallic, hdotv\);/g,
    );
    expect(kdLines?.length).toBe(2);
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let kd_f0_d = select(');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('fn pbr_dielectric_kd(');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('eval_dielectric_diffuse_kd(');
    // Ensure env_approximate_dfg is lexically declared before pbr_multiscatter_comp in both 4-BGL and fallback shaders
    for (const shader of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED,
    ]) {
      const dfgIdx = shader.indexOf('fn env_approximate_dfg(');
      const msIdx = shader.indexOf('fn pbr_multiscatter_comp(');
      expect(dfgIdx).toBeGreaterThan(-1);
      expect(msIdx).toBeGreaterThan(dfgIdx);
    }
    // ClearCoatBxDF direct-light Kelemen visibility & F(VoH) base attenuation + IBL DFG attenuation
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let cc_r = max(cc_rough, 0.045);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let cc_v = 1.0 / (4.0 * hdotv * hdotv + 1e-5);');
    expect(KERNEL_WGSL_PBR_BRDF).toContain(
      'out = out * (1.0 - clearcoat * cc_f) + vec3<f32>(clearcoat * cc_spec);',
    );
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let cc_dfg = env_approximate_dfg(cc_r, ndotv);');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;',
    );
  });

  it('fades additive-blended materials toward black in fog while preserving UE radial distance and non-additive fog', () => {
    const addOut = new Float32Array(40);
    packMaterialParams({ baseColor: [1, 1, 1, 1], additive: true }, addOut);
    expect((Math.round(addOut[7] ?? 0) & 8192) !== 0).toBe(true);

    const alphaOut = new Float32Array(40);
    packMaterialParams({ baseColor: [1, 1, 1, 1], transparent: true, additive: false }, alphaOut);
    expect((Math.round(alphaOut[7] ?? 0) & 8192) !== 0).toBe(false);

    for (const shader of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED,
    ]) {
      expect(shader).toContain('let is_additive = (mat_flags & 8192u) != 0u;');
      expect(shader).toContain('vec3<f32>(0.0),');
      expect(shader).toContain('is_additive,');
    }
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let radial_dist = length(delta);');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('apply_view_fog(lit_air, in.world_pos, is_additive)');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('fb_apply_fog(lit_air, in.world_pos, is_additive)');
  });

  it('omits crude horizon_occ darkening, uses UE 5.8.1 mip curve and orthonormal aniso TBN, and preserves alpha <= cutoff parity', () => {
    // 1. No crude horizon_occ darkening (which broke negative-det mirrored instances and steep
    //    grazing metallic normal maps); UE 5.8.1 ComputeReflectionCaptureMipFromRoughness curve.
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('horizon_occ');
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('cc_horizon');
    expect(WGSL_KERNEL_UNIFORM_PBR).not.toContain('fb_horizon');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('cc_r_c * (1.7 - 0.7 * cc_r_c) * spec_max_mip');

    // 2. UE 5.8.1 unit-orthonormal (T, B, n) Gram-Schmidt paired with unclamped d_ggx_aniso
    //    and geometric aniso_geom_b for IBL bent_n.
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let denom = x * x + y * y + ndoth * ndoth;');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let proj_b = geom_b - n * dot(geom_b, n);');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let aniso_tangent = cross(aniso_geom_b, v);');
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('q1perp_n');
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('max(x * x + y * y + ndoth * ndoth, 1.0)');

    // 3. Inclusive alpha <= alpha_cutoff matching alphaTest discard semantics
    expect(WGSL_KERNEL_4BGL_PBR).toContain('} else if (alpha <= alpha_cutoff) {');
  });

  it('eliminates fragment discard in pure-opaque PBR variants to preserve TBDR early-Z HSR and guards hot lighting branches', () => {
    for (const opaqueShader of [WGSL_KERNEL_4BGL_PBR_OPAQUE, WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED]) {
      expect(opaqueShader).not.toContain('discard;');
      expect(opaqueShader).toContain('kernel_light_in_range(i, light, in.world_pos)');
      expect(opaqueShader).toContain('if (anisotropy > 0.001)');
      expect(opaqueShader).not.toContain('select(eval_pbr_brdf_ext(');
    }
    for (const alphaShader of [WGSL_KERNEL_4BGL_PBR, WGSL_KERNEL_4BGL_PBR_SKINNED]) {
      expect(alphaShader).toContain('discard;');
      expect(alphaShader).toContain('kernel_light_in_range(i, light, in.world_pos)');
      expect(alphaShader).toContain('if (dot(n, l) <= 0.0)');
      // Both directional and local accumulation must guard the BRDF.
      expect(
        alphaShader.match(/if \(atten > 0\.0 && any\(light_mod > vec3<f32>\(0\.0\)\)\)/g),
      ).toHaveLength(2);
      expect(alphaShader).not.toContain('select(eval_pbr_brdf_ext(');
    }
  });
});

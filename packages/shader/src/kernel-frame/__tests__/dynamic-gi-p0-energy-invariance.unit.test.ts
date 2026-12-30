import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildVolumeScatterTemporal3dWgsl } from '../../embedded-wgsl.js';
import {
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_SP_PROJECT_SH,
  WGSL_DYNAMIC_GI_TV_INTEGRATE,
} from '../../kernel/index.js';
import { DYNAMIC_GI_TV_OCT_RES } from '../features/dynamic-gi-translucency-volume-passes.js';

function equiAreaDecode(u: number, v: number): readonly [number, number, number] {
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

function sh2Basis(d: readonly [number, number, number]): readonly [number, number, number, number] {
  return [0.28209479, -0.48860251 * d[1], 0.48860251 * d[2], -0.48860251 * d[0]];
}

function sh3Basis(d: readonly [number, number, number], idx: number): number {
  switch (idx) {
    case 0:
      return 0.28209479;
    case 1:
      return -0.48860251 * d[1];
    case 2:
      return 0.48860251 * d[2];
    case 3:
      return -0.48860251 * d[0];
    case 4:
      return 1.09254843 * d[0] * d[1];
    case 5:
      return -1.09254843 * d[1] * d[2];
    case 6:
      return 0.31539157 * (3 * d[2] * d[2] - 1);
    case 7:
      return -1.09254843 * d[0] * d[2];
    default:
      return 0.54627422 * (d[0] * d[0] - d[1] * d[1]);
  }
}

function sh3DiffuseTransferDivPi(n: readonly [number, number, number], idx: number): number {
  const y = sh3Basis(n, idx);
  if (idx === 0) return y;
  if (idx < 4) return y * (2 / 3);
  return y * 0.25;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function dynamicGiCalcSpecularOcclusion(
  n: readonly [number, number, number],
  roughness: number,
  ao: number,
  v: readonly [number, number, number],
  bentNormalOcc: readonly [number, number, number],
): number {
  const reflConeAngle = Math.max(roughness, 0.1) * Math.PI;
  const unoccludedAngle = ao * Math.PI;
  const ndv = n[0] * v[0] + n[1] * v[1] + n[2] * v[2];
  const rx = 2 * ndv * n[0] - v[0];
  const ry = 2 * ndv * n[1] - v[1];
  const rz = 2 * ndv * n[2] - v[2];
  const dotBnR = bentNormalOcc[0] * rx + bentNormalOcc[1] * ry + bentNormalOcc[2] * rz;
  const cosAng = Math.max(-1, Math.min(1, dotBnR / Math.max(ao, 0.001)));
  const angleBetween = Math.acos(cosAng);
  const angleDiff = Math.abs(reflConeAngle - unoccludedAngle);
  const denom = Math.max(reflConeAngle + unoccludedAngle - angleDiff, 1e-4);
  const sat = Math.max(0, Math.min(1, (angleBetween - angleDiff) / denom));
  const specOcc = smoothstep(0, 1, 1 - sat);
  const blend = Math.max(0, Math.min(1, (unoccludedAngle - 0.1) / 0.2));
  return specOcc * blend;
}

describe('DynamicGi HWRT Round-2 P0 Energy Invariance (P0-1, P0-2, P0-3)', () => {
  it('P0-1: Volumetric Fog DynamicGi GI SH recovers exact 1.0 white-furnace energy and preserves HG spherical integral', () => {
    // WGSL structure verification: integrate.wgsl exports PI / N^2 to out_gi0/gi1, and
    // volume-scatter-temporal-3d.wgsl scales orthonormal RotatedHG by 4.0 to compensate.
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain(
      'let norm_factor = PI * inv_oct * inv_oct * gi_scale;',
    );
    expect(WGSL_DYNAMIC_GI_TV_INTEGRATE).toContain('lighting = tv_sh_scale(lighting, 4.0);');
    const volFogWgsl = buildVolumeScatterTemporal3dWgsl({ pointShadow: false });
    expect(volFogWgsl).toContain('fn eval_dynamic_gi_volumetric_gi_sh(');
    expect(volFogWgsl).toMatch(
      /let rotated_hg = vec4<f32>\(\s*0\.28209479,\s*-0\.48860251 \* ray_direction\.y \* g,\s*0\.48860251 \* ray_direction\.z \* g,\s*-0\.48860251 \* ray_direction\.x \* g,\s*\) \* 4\.0;/,
    );

    // End-to-end white-furnace verification: L(w) = 1.0 through integrate.wgsl -> volume-scatter-temporal-3d.wgsl.
    // 1) Actual 3x3 octahedral grid (DYNAMIC_GI_TV_OCT_RES = 3) preserves exact L0 = sqrt(PI)/2 -> isotropic eval = 1.0.
    const octRes = DYNAMIC_GI_TV_OCT_RES;
    const invOct = 1 / octRes;
    const shSum3 = [0, 0, 0, 0];
    for (let oy = 0; oy < octRes; oy++) {
      for (let ox = 0; ox < octRes; ox++) {
        const dir = equiAreaDecode((ox + 0.5) * invOct, (oy + 0.5) * invOct);
        const b = sh2Basis(dir);
        for (let k = 0; k < 4; k++) shSum3[k] += b[k];
      }
    }
    const outGi3 = shSum3.map((c) => c * (Math.PI * invOct * invOct));
    expect(outGi3[0]).toBeCloseTo(Math.sqrt(Math.PI) / 2, 5);
    expect(Math.abs(outGi3[1])).toBeLessThan(1e-6);
    expect(Math.abs(outGi3[3])).toBeLessThan(1e-6);

    // 2) Even octahedral grid (N = 8, symmetric across +Z/-Z) yields exact L0 = sqrt(PI)/2 and L1 = 0.
    const evenRes = 8;
    const invEven = 1 / evenRes;
    const shSumEven = [0, 0, 0, 0];
    for (let oy = 0; oy < evenRes; oy++) {
      for (let ox = 0; ox < evenRes; ox++) {
        const dir = equiAreaDecode((ox + 0.5) * invEven, (oy + 0.5) * invEven);
        const b = sh2Basis(dir);
        for (let k = 0; k < 4; k++) shSumEven[k] += b[k];
      }
    }
    const outGi = shSumEven.map((c) => c * (Math.PI * invEven * invEven));
    expect(outGi[0]).toBeCloseTo(Math.sqrt(Math.PI) / 2, 5);
    expect(Math.abs(outGi[1])).toBeLessThan(1e-6);
    expect(Math.abs(outGi[2])).toBeLessThan(1e-6);
    expect(Math.abs(outGi[3])).toBeLessThan(1e-6);

    const evalVolFog = (
      sh: readonly number[],
      rayDir: readonly [number, number, number],
      g: number,
    ) => {
      const hg = [
        0.28209479 * 4.0,
        -0.48860251 * rayDir[1] * g * 4.0,
        0.48860251 * rayDir[2] * g * 4.0,
        -0.48860251 * rayDir[0] * g * 4.0,
      ];
      return Math.max(0, sh[0] * hg[0] + sh[1] * hg[1] + sh[2] * hg[2] + sh[3] * hg[3]);
    };

    // Isotropic 3x3 white furnace = 1.0; symmetric white furnace = 1.0 for ALL g and directions
    expect(evalVolFog(outGi3, [0, 0, -1], 0.0)).toBeCloseTo(1.0, 5);
    const testDirs: readonly (readonly [number, number, number])[] = [
      [0, 1, 0],
      [0, 0, -1],
      [Math.SQRT1_2, Math.SQRT1_2, 0],
      [-0.3, -0.5, 0.81240384],
    ];
    for (const g of [-0.6, 0.0, 0.3, 0.8]) {
      for (const d of testDirs) {
        expect(evalVolFog(outGi, d, g)).toBeCloseTo(1.0, 5);
      }
    }

    // Directional impulse E = 1 from w_L = (0, 1, 0): integrate over sphere of view directions = E = 1.0
    // (for |g| <= 1/3 the 2-band SH HG is strictly non-negative everywhere and integrates to exactly 1.0)
    const dirLightOutGi = sh2Basis([0, 1, 0]).map((c) => c * 0.25);
    const nGrid = 32;
    const dOmega = (4 * Math.PI) / (nGrid * nGrid);
    for (const g of [-0.3, 0.0, 0.3]) {
      let sphericalIntegral = 0;
      for (let y = 0; y < nGrid; y++) {
        for (let x = 0; x < nGrid; x++) {
          const d = equiAreaDecode((x + 0.5) / nGrid, (y + 0.5) / nGrid);
          sphericalIntegral += evalVolFog(dirLightOutGi, d, g) * dOmega;
        }
      }
      expect(sphericalIntegral).toBeCloseTo(1.0, 3);
    }
  });

  it('P0-2: matches ApplyDuringIntegration=0 (no pre-temporal bent-normal streaking or double rough-spec occlusion)', () => {
    // gi-resolve.wgsl must NOT apply bent_normal_sg_visibility or pre-temporal bent-normal bending
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).not.toContain('bent_normal_sg_visibility');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).not.toContain('normalize(mix(bent_n, wn, short_ao))');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'sample_rc_irradiance_field(wp, wn, wn, u_dynamic_gi)',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'sample_sp_irradiance_6x6(cand_pc[c], wn, irr_dims)',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'sample_sp_irradiance_6x6(nearest_pc, wn, irr_dims)',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'spec_tm += dynamic_gi_tonemap_lighting(tap_rad);',
    );

    // Short-Range AO + Bent Normal must still be temporally accumulated cleanly in parallel
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('let curr_bn_occ = bent_n * short_ao;');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('clamp_short_ao_history(');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('textureStore(out_short_ao, px,');

    // composite-v2.wgsl must apply AOMultiBounce ONCE to diffuse and cone-cone SpecularOcclusion ONCE to rough spec
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let spec_ao = dynamic_gi_calc_specular_occlusion(wn, roughness, raw_short_ao, view_dir, bent_normal_occ) * mat_ao;',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let rough_spec_occ = rough_spec_rad * spec_ao;',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let spec_rad = mix(rough_spec_occ, traced_refl_rgb, eff_alpha);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain('traced_refl_rgb * spec_ao');

    // Analytic check: unoccluded ao = 1 preserves full specular energy; partially occluded cavity
    // applies cone-cone occlusion strictly once (no squaring / double attenuation).
    const n: readonly [number, number, number] = [0, 1, 0];
    const v: readonly [number, number, number] = [0, Math.SQRT1_2, Math.SQRT1_2];
    expect(dynamicGiCalcSpecularOcclusion(n, 0.5, 1.0, v, n)).toBeCloseTo(1.0, 5);
    const singleOcc = dynamicGiCalcSpecularOcclusion(n, 0.5, 0.5, v, [0, 0.5, 0]);
    expect(singleOcc).toBeGreaterThan(0.2);
    expect(singleOcc).toBeLessThan(1.0);
  });

  it('P0-3: removes duplicate 1/PI division on Two-Sided Foliage BackfaceDiffuseIndirect so front and back match white-furnace energy', () => {
    // WGSL contract verification: project-sh.wgsl outputs E(n)/PI, composite-v2.wgsl multiplies directly by sss_color * sss_opacity
    expect(WGSL_DYNAMIC_GI_SP_PROJECT_SH).toContain(
      'dynamic_gi_sh3_diffuse_transfer_div_pi(eval_dir, m)',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'out_rgb += gi_irr * eff_albedo + bf_irr * (sss_color * sss_opacity);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain(
      'bf_irr * (sss_color * (sss_opacity * (1.0 / PI)))',
    );

    // End-to-end 64-texel SH3 projection (project-sh.wgsl) -> frontface +N and backface -N evaluation:
    // For uniform white sky L = 1.0, sh[0] = 2*sqrt(PI) (exact L0 E/PI = 1.0) and sh[1..3] = 0;
    // the 8x8 discrete midpoint grid has a ~1% L20 quadrature residual that is identical for +N and -N.
    const sh = new Float64Array(9);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const dir = equiAreaDecode((x + 0.5) * 0.125, (y + 0.5) * 0.125);
        for (let m = 0; m < 9; m++) {
          sh[m] += sh3Basis(dir, m);
        }
      }
    }
    for (let m = 0; m < 9; m++) sh[m] *= (4 * Math.PI) / 64;
    expect(sh[0]).toBeCloseTo(2 * Math.sqrt(Math.PI), 5);
    expect(Math.abs(sh[1])).toBeLessThan(1e-6);
    expect(Math.abs(sh[2])).toBeLessThan(1e-6);
    expect(Math.abs(sh[3])).toBeLessThan(1e-6);

    const evalIrrDivPi = (coeffs: ArrayLike<number>, normal: readonly [number, number, number]) => {
      let acc = 0;
      for (let m = 0; m < 9; m++) acc += coeffs[m] * sh3DiffuseTransferDivPi(normal, m);
      return Math.max(0, acc);
    };

    const frontIrr = evalIrrDivPi(sh, [0, 1, 0]);
    const backIrr = evalIrrDivPi(sh, [0, -1, 0]);
    expect(frontIrr).toBeCloseTo(1.0, 1);
    expect(backIrr).toBeCloseTo(frontIrr, 6);
    // Exact continuous uniform-sky SH3 ([2*sqrt(PI), 0..0]) produces exact 1.0 on both front & back
    const exactUniformSh3 = [2 * Math.sqrt(Math.PI), 0, 0, 0, 0, 0, 0, 0, 0];
    expect(evalIrrDivPi(exactUniformSh3, [0, 1, 0])).toBeCloseTo(1.0, 5);
    expect(evalIrrDivPi(exactUniformSh3, [0, -1, 0])).toBeCloseTo(1.0, 5);
    // Two-Sided Foliage composite with albedo = 1, sss_color = 1, sss_opacity = 1 -> equal front & back transmission
    const frontContrib = frontIrr * 1.0;
    const backContrib = backIrr * (1.0 * 1.0);
    expect(backContrib / frontContrib).toBeCloseTo(1.0, 5);
  });

  it('compiles all modified P0-1/P0-2/P0-3 WGSL shaders cleanly through Naga', async () => {
    const compilerPath = resolve(import.meta.dirname, '../../../../shader-compiler/dist/index.mjs');
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    const shaders: readonly (readonly [string, string])[] = [
      ['p0-1::tv-integrate', WGSL_DYNAMIC_GI_TV_INTEGRATE],
      ['p0-1::volfog-scatter-3d', buildVolumeScatterTemporal3dWgsl({ pointShadow: false })],
      ['p0-1::volfog-scatter-3d-pt', buildVolumeScatterTemporal3dWgsl({ pointShadow: true })],
      ['p0-2::gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
      ['p0-2-3::composite-v2', WGSL_DYNAMIC_GI_COMPOSITE_V2],
    ];
    for (const [id, wgsl] of shaders) {
      const res = await compileShader(wgsl, { id });
      expect(res.ok, `${id}: ${String(res.error ?? '')}`).toBe(true);
    }
  }, 20_000);
});

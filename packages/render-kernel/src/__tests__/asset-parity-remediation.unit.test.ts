import { MATERIAL_UBO_FLOATS, packMaterialParams } from '@forgeax/engine-shader/kernel-srp';
import { prefilterEnvironmentCubemapRgba16f } from '@forgeax/engine-shader/srp-ibl-pmrem';
import { describe, expect, it } from 'vitest';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import {
  buildKernel4BglCustomSurfaceWgsl,
  buildKernel4BglPbrWgsl,
  WGSL_KERNEL_4BGL_GBUFFER,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_UNIFORM_PBR,
} from '../pipeline/shaders.js';
import {
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
} from '../pipeline/shared-shaders.js';
import { physicalMaterialExtensionsPlugin } from '../plugins/physical-material-extensions.js';

describe('PBR & pipeline asset-parity remediation invariants', () => {
  it('negates T and B on backfaces and uses V2P-P1-1 Gram-Schmidt re-orthogonalized TBN in decode_tangent_normal', () => {
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let q1perp = cross(n, q1);');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let q0perp = cross(q0, n);');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('if (det <= 1e-30)');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain(
      'let face_sign = select(-1.0, 1.0, eff_front);',
    );
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).not.toContain('frame_sign');

    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('_world_b: vec3<f32>,');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain(
      'let t_proj = world_t.xyz - dot(world_t.xyz, geom_n) * geom_n;',
    );
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let t0 = t_proj * inverseSqrt(t_len2);');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let t_vec = select(-t0, t0, eff_front);');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let b_vec = cross(geom_n, t0) * b_sign;');
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain(
      'return normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);',
    );

    for (const shader of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_4BGL_GBUFFER,
      WGSL_KERNEL_UNIFORM_PBR,
    ]) {
      expect(shader).toContain('world_b: vec3<f32>');
      expect(shader).toContain('in.world_t, in.world_b,');
    }
  });

  it('packs HDR specularColor into MATERIAL_UBO_FLOATS=80 and threads spec_f90 across PBR BRDFs', () => {
    expect(MATERIAL_UBO_FLOATS).toBe(80);

    const defOut = new Float32Array(MATERIAL_UBO_FLOATS);
    packMaterialParams({ baseColor: [1, 1, 1, 1] }, defOut);
    expect(Array.from(defOut.subarray(36, 39))).toEqual([1, 1, 1]);

    const hdrOut = new Float32Array(MATERIAL_UBO_FLOATS);
    packMaterialParams(
      {
        baseColor: [1, 1, 0.2, 1],
        ior: 1.45,
        specularIntensity: 0.8,
        specularColor: [2, -0.5, 2],
      },
      hdrOut,
    );
    expect(hdrOut[27]).toBeCloseTo(1.45, 5);
    expect(hdrOut[34]).toBeCloseTo(0.8, 5);
    expect(Array.from(hdrOut.subarray(36, 39))).toEqual([2, 0, 2]);

    expect(WGSL_KERNEL_4BGL_PBR).toContain('physical3: vec4<f32>,');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let spec_col = u_mat.physical3.rgb;');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);',
    );
    expect(KERNEL_WGSL_PBR_BRDF).toContain(
      'fn f_schlick(cos_theta: f32, f0: vec3<f32>, f90: f32) -> vec3<f32>',
    );
  });

  it('preserves UE 5.8.1 GeometricSpecularAA, specular AO, and @forgeax/engine-shader single-authority DFG', () => {
    expect(WGSL_KERNEL_4BGL_PBR).toContain('select(unitNormalSpread(geom_n), 0.0, use_flat)');
    expect(WGSL_KERNEL_4BGL_GBUFFER).toContain(
      'select(geometricNormalSpread(geom_n), 0.0, use_flat)',
    );
    expect(KERNEL_WGSL_IBL_ENERGY_COMP).toContain('fn approximateDirectDfg(');
    expect(KERNEL_WGSL_IBL_ENERGY_COMP).toContain('return approximateDirectDfg(roughness, ndotv);');
    expect(KERNEL_WGSL_IBL_ENERGY_COMP).toContain(
      'let spec_ao = saturate(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao);',
    );
  });

  it('preserves UE 5.8.1 ClearCoatBxDF and UE reflection mip/off-specular equations', () => {
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let cc_v = 1.0 / (4.0 * hdotv * hdotv + 1e-5);');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;',
    );
  });

  it('supports mipmapped transmission backdrop (mipLevelCount: 0) and @forgeax/engine-shader refractive transmission', () => {
    const graph = new KernelRenderGraphBuilder();
    const res = graph.createTexture('backdrop', {
      width: 512,
      height: 512,
      format: 'rgba16float',
      usage: 0x10 | 0x04,
      mipLevelCount: 0,
    });
    expect(res.ok).toBe(true);
    mountRenderPluginsSync(new RenderPluginSlotRegistry(), [physicalMaterialExtensionsPlugin]);
    const pbrWgsl = buildKernel4BglPbrWgsl();
    expect(pbrWgsl).toContain('standardRefraction(');
    expect(pbrWgsl).toContain('standardTransmissionThickness(');
    expect(pbrWgsl).toContain('standardBeerAttenuation(');
    expect(pbrWgsl).toContain('sampleStandardTransmissionBackdrop(');
  });

  it('allows custom vsExtraVaryingsWgsl without adding extraVaryings entries and retains UE 4x4 PMREM irradiance mip', () => {
    const customWgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      passVertexIndex: true,
      extraGroup1BindingsWgsl:
        '@group(1) @binding(7) var<storage, read> s_extra_tan: array<vec4<f32>>;',
      vsExtraVaryingsWgsl: '  out.world_t = s_extra_tan[0u];',
      fsSurfaceWgsl: '',
    });
    expect(customWgsl).toContain('out.world_t = s_extra_tan[0u];');
    expect(customWgsl).toContain('@builtin(vertex_index) vertex_idx: u32');

    const base64 = new Uint16Array(6 * 64 * 64 * 4);
    base64.fill(0x3c00);
    const pm = prefilterEnvironmentCubemapRgba16f(base64, 64);
    expect(pm.mipCount).toBe(5); // 64, 32, 16, 8 (GGX) + 4x4 (diffuse irradiance)
  });
});

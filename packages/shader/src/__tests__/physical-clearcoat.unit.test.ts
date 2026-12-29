import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HORIZON_SPECULAR_OCCLUSION_WGSL } from '../embedded-wgsl.js';
import { buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import {
  KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
  KERNEL_WGSL_IBL_ENERGY_COMP,
} from '../kernel/shared-pbr-wgsl.js';
import { StandardMaterialLayer } from '../kernel/standard-material-slots.js';
import { packStandardViewTailUniforms } from '../kernel-srp/standard-renderer-helpers.js';

const source = (name: string) =>
  readFileSync(new URL(`../material/physical/${name}`, import.meta.url), 'utf8');

describe('clearcoat physical shader layer', () => {
  it('owns UE 5.8.1 Kelemen direct visibility and DFG IBL attenuation', () => {
    const clearcoat = source('clearcoat.wgsl');
    expect(clearcoat).toContain('struct ClearcoatLayer');
    expect(clearcoat).toContain('fn visKelemen(');
    expect(clearcoat).toContain('1.0 / (4.0 * vDotH * vDotH + 1e-5)');
    expect(clearcoat).toContain('fn clearcoatIblFresnel(');
    expect(clearcoat).toMatch(/base.*attenuat|attenuat.*base/i);
  });

  it('keeps standard and skinned roots on one physical module contract', () => {
    const standard = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');
    expect(standard).toContain('#ifdef SKINNING_ENABLED');
    expect(standard).toContain('clearcoat');
    expect(standard).toContain('#import forgeax_pbr::clearcoat');
    expect(standard).not.toMatch(/clearcoat[A-Za-z]*Shadow/);
  });

  it('routes clearcoat direct through all lights and IBL through complete lighting facts', () => {
    const root = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');

    expect(root).toContain('let clearcoatLayer = ClearcoatLayer(');
    expect(root).toContain('clearcoatRoughnessValue * clearcoatRoughnessValue');
    expect(root).toContain('evaluateStandardClearcoatReflection(');
    expect(root).toContain(
      'standardSpecularOcclusion(clearcoatNoV, combinedAo, clearcoatRoughnessValue)',
    );
    expect(root).not.toContain('clearcoatIbl * skylight.colorR');
  });

  it('uses roughness-integrated DFG coat coverage and normal for all environment outputs', () => {
    const root = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');
    // Sampling and layer composition own the factor. A raw scalar read in
    // the root darkens even a texel whose sampled coverage is zero.
    expect(root).not.toMatch(/material\.clearcoat\b/);
    expect(root).toContain('clearcoatIblFresnel(clearcoatDfg, clearcoatFactor)');
    expect(root).toContain('reflectionFallback * baseAttenuation');
    expect(root).toContain('reflectionResponse * baseAttenuation');
  });

  it('keeps rigid and skinned physical lighting on the same spot/transmission contract', () => {
    const root = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');

    expect(root).toContain(
      'let directLighting = evaluateStandardDirect(standardPositionWS, standardFragmentNdc(in), standardViewZ(in), in.clip.xy,',
    );
    expect(root).toContain(
      'n, v, diffuseAlbedo, transmissionAlbedo, metallic, a, f0, directionalShadow',
    );
    expect(root).not.toMatch(/directRadiance\s*\*=.*screenAo/);
    expect(root).toContain('color += directRadiance;');
    expect(root).toContain('let safeIor = max(finiteScalar(material.ior, 1.5), 1.0);');
    expect(root).toContain('transmissionBackdropTexture');
    expect(root).toContain(
      'safeIor, dielectricSpecular.rgb, dielectricSpecular.a, iblRoughness, transmission.factor, metallic',
    );
    expect(root).toContain('diffuseAlbedo = albedo * (vec3<f32>(1.0) - ray.energy)');
    const lighting = readFileSync(new URL('../standard-lighting.wgsl', import.meta.url), 'utf8');
    expect(lighting).toContain(
      'select(vec3<f32>(0.0), factor * (1.0 - metallic) * (vec3<f32>(1.0) - fresnel), lengthSquared > 1e-6)',
    );
    const physicalInputs = readFileSync(
      new URL('../material/standard-physical-inputs.wgsl', import.meta.url),
      'utf8',
    );
    expect(physicalInputs).toContain(
      'var anisotropyStrength = finiteScalar(material.anisotropyStrength, 0.0);',
    );
    expect(physicalInputs).toContain('var anisotropyDirection = vec2<f32>(1.0, 0.0);');
  });

  it('evaluates per-lobe area-light specular normalization for clearcoat across all direct lighting paths', () => {
    const stdClearcoatLobe = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/lobes/clearcoat.wgsl', import.meta.url),
      'utf8',
    );
    expect(stdClearcoatLobe).toContain(
      'punctual_specular_source(l, to_l, light.source_ext, clearcoat_n, v, _cc_a)',
    );
    expect(stdClearcoatLobe).toContain('sunDiscSpecularTerms(');
    expect(stdClearcoatLobe).not.toContain(
      'evaluateClearcoatDirect(ClearcoatLayer(clearcoat_factor, clearcoat_rough, clearcoat_rough * clearcoat_rough, clearcoat_n), v, spec_l, _d_energy)',
    );

    // Check the programs that consume the assembled lobe, including the shared fallback.
    const coatSource = 'punctual_specular_source(l, cc_to_light, cc_source_ext, n, v, cc_a)';
    for (const program of [
      buildKernelUniformPbrWgsl({ layerBits: StandardMaterialLayer.clearcoat }),
      buildKernelUniformPbrWgsl(),
    ]) {
      expect(program).toContain(coatSource);
      expect(program).toContain('let alpha = max(alpha_r, 0.001);');
    }
    expect(buildKernelUniformPbrWgsl({ standardPbrOnly: true })).not.toContain(coatSource);

    const perLight = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/per-light.wgsl', import.meta.url),
      'utf8',
    );
    expect(perLight).toContain('var to_l = vec3<f32>(0.0);');
    expect(perLight).not.toContain('let to_l =');

    const punctual = readFileSync(new URL('../lighting-punctual.wgsl', import.meta.url), 'utf8');
    expect(punctual).toContain(
      'l, toLight, lightSource, surface.ms.clearcoat.normal, surface.viewDir, surface.ms.clearcoat.alpha',
    );
  });

  it('applies single-authority horizon specular occlusion, clearcoat-normal specular AO, and 0.045 Specular AA floor across Forward and Deferred paths', () => {
    expect(HORIZON_SPECULAR_OCCLUSION_WGSL).toContain('fn standardHorizonSpecularOcclusion(');
    expect(KERNEL_WGSL_IBL_ENERGY_COMP).toContain('fn standardHorizonSpecularOcclusion(');

    const stdClearcoat = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/clearcoat.wgsl', import.meta.url),
      'utf8',
    );
    expect(stdClearcoat).toContain('let _cc_ndotv = max(dot(clearcoat_n, v), 0.001);');
    expect(stdClearcoat).toContain('pow(max(_cc_ndotv + ao, 0.0), cc_r2)');
    expect(stdClearcoat).toContain('standardHorizonSpecularOcclusion(cc_r_dir, geom_n)');

    const stdLitHdr = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/lit-hdr.wgsl', import.meta.url),
      'utf8',
    );
    expect(stdLitHdr).toContain('standardHorizonSpecularOcclusion(r_dir, geom_n)');

    const physClearcoatSetup = readFileSync(
      new URL(
        '../kernel/pipeline-assets/pbr/shared/physical-setup-clearcoat.wgsl',
        import.meta.url,
      ),
      'utf8',
    );
    expect(physClearcoatSetup).toContain(
      'specularAntiAliasedRoughness(max(u_mat.physical0.y, 0.045), normal_spread)',
    );

    const gbufFullPack = readFileSync(
      new URL('../kernel/pipeline-assets/core/lit-pack-transmission.wgsl', import.meta.url),
      'utf8',
    );
    const gbufCompactPack = readFileSync(
      new URL('../kernel/pipeline-assets/core/lit-pack-subsurface.wgsl', import.meta.url),
      'utf8',
    );
    for (const pack of [gbufFullPack, gbufCompactPack]) {
      expect(pack).toContain(
        'specularAntiAliasedRoughness(max(u_mat.physical0.y, 0.045), normal_spread)',
      );
    }

    const deferredResolve = readFileSync(
      new URL(
        '../kernel/pipeline-assets/lighting/deferred/point-shadow-binding.wgsl',
        import.meta.url,
      ),
      'utf8',
    );
    expect(deferredResolve).toContain('clearcoat_rough = clamp(cc_u.y, 0.045, 1.0);');
    expect(deferredResolve).toContain('standardHorizonSpecularOcclusion(r_dir, geom_n)');
    expect(deferredResolve).toContain('standardHorizonSpecularOcclusion(_cc_r_dir_shared, geom_n)');

    const defaultPbr = readFileSync(
      new URL('../default-standard-pbr.wgsl', import.meta.url),
      'utf8',
    );
    expect(defaultPbr).toContain('standardHorizonSpecularOcclusion(');
    const stdDeferred = readFileSync(
      new URL('../standard-deferred-lighting.wgsl', import.meta.url),
      'utf8',
    );
    expect(stdDeferred).toContain('standardHorizonSpecularOcclusion(');
  });

  it('guards transmission backdrop sampling behind ViewUniform bit 7 and clears it when skipTransparent is set', () => {
    expect(KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT).toBe(128);
    const transmissionWgsl = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/transmission.wgsl', import.meta.url),
      'utf8',
    );
    expect(transmissionWgsl).toContain('(u_view.subsurface_profile_meta.w & 128u) != 0u');

    const pbrHelpers = readFileSync(
      new URL('../kernel/standard-pbr-helpers.ts', import.meta.url),
      'utf8',
    );
    expect(pbrHelpers).toContain('(u_view.subsurface_profile_meta.w & 128u) != 0u');

    const id = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const packMetaW = (camera: { hasTransmission?: boolean; skipTransparent?: boolean }) => {
      const f = new Float32Array(512);
      packStandardViewTailUniforms(
        f,
        {
          width: 64,
          height: 64,
          camera: { viewProj: id, view: id, proj: id, position: [0, 0, 3], ...camera },
          lights: [],
        },
        undefined,
        0,
        undefined,
        false,
      );
      return new Uint32Array(f.buffer)[511] ?? 0;
    };

    expect(packMetaW({ hasTransmission: true }) & KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT).toBe(128);
    expect(packMetaW({ hasTransmission: false }) & KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT).toBe(0);
    expect(
      packMetaW({ hasTransmission: true, skipTransparent: true }) &
        KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
    ).toBe(0);
  });
});

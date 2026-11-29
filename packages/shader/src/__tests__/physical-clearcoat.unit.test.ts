import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (name: string) =>
  readFileSync(new URL(`../material/physical/${name}`, import.meta.url), 'utf8');

describe('clearcoat physical shader layer', () => {
  it('owns the top-layer Fresnel attenuation and coat normal inputs', () => {
    const clearcoat = source('clearcoat.wgsl');
    expect(clearcoat).toContain('clearcoatRoughness');
    expect(clearcoat).toContain('clearcoatNormalScale');
    expect(clearcoat).toContain('fresnel');
    expect(clearcoat).toMatch(/base.*attenuat|attenuat.*base/i);
  });

  it('keeps standard and skinned roots on one physical module contract', () => {
    const standard = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');
    const skin = readFileSync(
      new URL('../default-standard-pbr-skin.wgsl', import.meta.url),
      'utf8',
    );
    expect(standard).toContain('clearcoat');
    expect(skin).toContain('clearcoat');
    expect(standard).toContain('#import forgeax_pbr::clearcoat');
    expect(skin).toContain('#import forgeax_pbr::clearcoat');
    expect(standard).not.toMatch(/clearcoat[A-Za-z]*Shadow/);
    expect(skin).not.toMatch(/clearcoat[A-Za-z]*Shadow/);
  });

  it('routes clearcoat direct and IBL through complete lighting facts', () => {
    const roots = [
      readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8'),
      readFileSync(new URL('../default-standard-pbr-skin.wgsl', import.meta.url), 'utf8'),
    ];

    for (const root of roots) {
      expect(root).toMatch(/let clearcoatDirect = directionalShadow \* evalDirectionalNoShadow\(/);
      expect(root).toContain('clearcoatRoughnessValue * clearcoatRoughnessValue');
      expect(root).toContain('evaluateStandardClearcoatReflection(');
      expect(root).toContain(
        'standardSpecularOcclusion(clearcoatNoV, ao * screenAo, clearcoatRoughnessValue)',
      );
      expect(root).not.toContain('clearcoatIbl * skylight.colorR');
    }
  });

  it('uses the sampled coat coverage and normal for all environment outputs', () => {
    for (const filename of ['default-standard-pbr.wgsl', 'default-standard-pbr-skin.wgsl']) {
      const root = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
      // Sampling and layer composition own the factor. A raw scalar read in
      // the root darkens even a texel whose sampled coverage is zero.
      expect(root).not.toMatch(/material\.clearcoat\b/);
      expect(root).toContain('evaluateClearcoatFresnel(clearcoatNoV, clearcoatFactor)');
      expect(root).toContain('reflectionFallback * baseAttenuation');
      expect(root).toContain('reflectionResponse * baseAttenuation');
    }
  });

  it('keeps rigid and skinned physical lighting on the same spot/transmission contract', () => {
    const standard = readFileSync(new URL('../default-standard-pbr.wgsl', import.meta.url), 'utf8');
    const skin = readFileSync(
      new URL('../default-standard-pbr-skin.wgsl', import.meta.url),
      'utf8',
    );

    for (const root of [standard, skin]) {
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
      expect(root).toContain('let transmittedEnergy = select(');
    }
    const physicalInputs = readFileSync(
      new URL('../material/standard-physical-inputs.wgsl', import.meta.url),
      'utf8',
    );
    expect(physicalInputs).toContain(
      'var anisotropyStrength = finiteScalar(material.anisotropyStrength, 0.0);',
    );
    expect(physicalInputs).toContain('var anisotropyDirection = vec2<f32>(1.0, 0.0);');
  });
});

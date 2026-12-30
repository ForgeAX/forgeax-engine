import { WATER_REFLECTION_COMPOSITE_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';

describe('Single-Layer Water rough/choppy dynamic GI HWRT reflection fallback', () => {
  it('unpacks dynamic GI HWRT enable bit 0 and unorm16 max reflection roughness with 0.4 default', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let useDynamicGi = (u_params.flags.z & 1u) != 0u;',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let rawMaxRoughQ = u_params.flags.z >> 16u;',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let dynamicGiMaxRough = max(select(f32(rawMaxRoughQ) * (1.0 / 65535.0), 0.4, rawMaxRoughQ == 0u), 0.08);',
    );
  });

  it('gates Gerstner crest neighbor fallback on roughness below max reflection roughness', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'if (useDynamicGi && !dynamicGiValidCenter && decoded.roughness < dynamicGiMaxRough) {',
    );
  });

  it('falls back cleanly to envSample for rough water or invalid sentinel pixels and blends smoothly at cutoff', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'if (decoded.roughness >= dynamicGiMaxRough || !hasValidDynamicGi) {',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain('reflection = envSample;');
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let dynamicGiFade = clamp((dynamicGiMaxRough - decoded.roughness) / 0.12, 0.0, 1.0);',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'reflection = mix(envSample, dynamicGiRgb, dynamicGiFade);',
    );
  });
});

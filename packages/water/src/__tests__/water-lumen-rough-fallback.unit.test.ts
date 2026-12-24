import { WATER_REFLECTION_COMPOSITE_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';

describe('P0-A #6: Single-Layer Water rough/choppy Lumen HWRT reflection fallback', () => {
  it('unpacks lumenHwrtEnabled bit 0 and unorm16 maxReflectionRoughness with 0.4 default', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let useLumenHwrt = (u_params.flags.z & 1u) != 0u;',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let rawMaxRoughQ = u_params.flags.z >> 16u;',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let lumenMaxRough = max(select(f32(rawMaxRoughQ) * (1.0 / 65535.0), 0.4, rawMaxRoughQ == 0u), 0.08);',
    );
  });

  it('gates Gerstner crest neighbor fallback on roughness < lumenMaxRough', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'if (useLumenHwrt && !lumenValidCenter && decoded.roughness < lumenMaxRough) {',
    );
  });

  it('falls back cleanly to envSample for rough water or invalid sentinel pixels and blends smoothly at cutoff', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'if (decoded.roughness >= lumenMaxRough || !hasValidLumen) {',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain('reflection = envSample;');
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let lumenFade = clamp((lumenMaxRough - decoded.roughness) / 0.12, 0.0, 1.0);',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'reflection = mix(envSample, lumenRgb, lumenFade);',
    );
  });
});

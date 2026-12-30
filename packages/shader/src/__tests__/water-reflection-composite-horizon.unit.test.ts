import { describe, expect, it } from 'vitest';
import { WATER_REFLECTION_COMPOSITE_WGSL } from '../index.js';

describe('water-reflection-composite above-water horizon clamp', () => {
  it('clamps above-water grazing back-slope env lookup direction to horizon sky (y >= 0.015)', () => {
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain('let envReflDir = select(');
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'normalize(vec3<f32>(r.x, max(r.y, 0.015), r.z))',
    );
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain('n.y > 0.0 && r.y < 0.015');
    expect(WATER_REFLECTION_COMPOSITE_WGSL).toContain(
      'let envSample = sampleWaterEnvironmentReflection(envReflDir, decoded.roughness);',
    );
  });
});

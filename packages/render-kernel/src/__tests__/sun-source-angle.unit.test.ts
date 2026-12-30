import { describe, expect, it } from 'vitest';
import { buildDirectionalLightKernelInput } from '../host-bridge/scene-helpers.js';

describe('sun angular diameter single authority', () => {
  it('derives shadow angular radius exclusively from sourceAngle and preserves zero', () => {
    const def = buildDirectionalLightKernelInput(0, { direction: [0, -1, 0] });
    expect(def.sourceAngle).toBeCloseTo(0.5357, 6);
    expect(def.shadowAngularRadius).toBeCloseTo(0.5 * 0.5357 * (Math.PI / 180), 8);

    const zero = buildDirectionalLightKernelInput(0, {
      direction: [0, -1, 0],
      sourceAngle: 0,
      shadowAngularRadius: 0.02,
    });
    expect(zero.sourceAngle).toBe(0);
    expect(zero.shadowAngularRadius).toBe(0);

    const wide = buildDirectionalLightKernelInput(0, {
      direction: [0, -1, 0],
      sourceAngle: 2,
      shadowAngularRadius: 0.00465,
    });
    expect(wide.sourceAngle).toBe(2);
    expect(wide.shadowAngularRadius).toBeCloseTo(Math.PI / 180, 8);
  });
});

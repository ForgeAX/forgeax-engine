import { describe, expect, it } from 'vitest';
import { STANDARD_TRANSMISSION_WGSL } from '../embedded-wgsl.js';

function smoothTransmissionUv(screenUv: number, exitUv: number): number {
  const s = Math.min(Math.max(screenUv, 0), 1);
  const d = exitUv - s;
  const room = d > 0 ? 1 - s : s;
  const smoothDelta = (d * room) / Math.sqrt(Math.max(room * room + d * d, 1e-12));
  return Math.min(Math.max(s + smoothDelta, 0), 1);
}

describe('sampleStandardTransmissionBackdrop screen-edge continuity', () => {
  it('replaces the discontinuous binary guardBand snap with smooth monotonic compression', () => {
    expect(STANDARD_TRANSMISSION_WGSL).toContain('fn sampleStandardTransmissionBackdrop(');
    expect(STANDARD_TRANSMISSION_WGSL).not.toContain('guardBand');
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'rawDelta * room * inverseSqrt(max(room * room + rawDelta * rawDelta, vec2<f32>(1e-12)))',
    );
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'let exitClip = mix(startClip, rawExitClip, wFrac);',
    );
  });

  it('stays strictly monotonic and bounded across viewport edges without seams or NaNs', () => {
    const refractionDelta = 0.11; // reproduces close-up pool refraction crossing y = 0.98..1.10
    let prev = -1;
    let maxStep = 0;
    for (let i = 0; i <= 1000; i++) {
      const s = i / 1000;
      const uv = smoothTransmissionUv(s, s + refractionDelta);
      expect(Number.isFinite(uv)).toBe(true);
      expect(uv).toBeGreaterThanOrEqual(0);
      expect(uv).toBeLessThanOrEqual(1);
      if (i > 0) {
        expect(uv).toBeGreaterThan(prev);
        maxStep = Math.max(maxStep, uv - prev);
      }
      prev = uv;
    }
    // Smooth derivative: no single 0.001 screen step can jump discontinuously
    expect(maxStep).toBeLessThan(0.002);

    // Interior refraction stays accurate when well away from the screen border
    const interior = smoothTransmissionUv(0.5, 0.54);
    expect(interior).toBeCloseTo(0.54, 2);

    // Exact screen edges stay finite with zero offset
    expect(smoothTransmissionUv(0, -0.2)).toBe(0);
    expect(smoothTransmissionUv(1, 1.2)).toBe(1);
  });
});

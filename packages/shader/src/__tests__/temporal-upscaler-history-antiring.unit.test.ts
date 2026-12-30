import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEMPORAL_UPSCALER_RECONSTRUCT_COMMON_PATH = resolve(
  fileURLToPath(new URL('../temporal-upscaler-reconstruct-common.wgsl', import.meta.url)),
);

function addPerception(c: number): number {
  return c / (c + 1);
}

function removePerception(t: number): number {
  return t * Math.min(1 / Math.max(1 - t, 1e-6), 65504);
}

function evalBoundedPerceptualCatmull(c2: number, cs: number, wSide: number): number {
  const cLin = c2 + 4 * (cs - c2) * wSide;
  const upperBound = Math.max(cLin, c2);
  const t2 = addPerception(c2);
  const ts = addPerception(cs);
  const tRes = t2 + 4 * (ts - t2) * wSide;
  if (!(tRes >= 0)) return c2;
  if (tRes >= 1) return upperBound;
  return Math.min(removePerception(tRes), upperBound);
}

describe('TemporalUpscaler history Catmull-Rom linear-envelope perceptual pole guard', () => {
  it('caps upward perceptual overshoot at the linear Catmull-Rom envelope max(cLin, safeC2)', () => {
    const wgsl = readFileSync(TEMPORAL_UPSCALER_RECONSTRUCT_COMMON_PATH, 'utf8');
    const fnStart = wgsl.indexOf('fn temporalUpscalerHistory(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = wgsl.slice(fnStart, fnStart + 2400);
    expect(fnBody).toContain('let upperBound = max(cLin, safeC2);');
    expect(fnBody).toContain(
      'let cUp = select(min(cPerc, upperBound), upperBound, tRes >= vec3<f32>(1.0));',
    );
  });

  it('prevents single-channel HDR pole blowup while preserving LDR sharpening and dark-edge safety', () => {
    // Sunlit pillar edge (c2 = [120.5, 89.6, 68.4], dark neighbors = [0.5, 0.4, 0.3])
    // with Stubbe Catmull-Rom negative side-lobe weights (w = -0.05 at subpixel offset f = 0.25).
    const center = [120.5, 89.6, 68.4] as const;
    const side = [0.5, 0.4, 0.3] as const;
    const wSide = -0.05;
    const hdrOut: number[] = [];
    for (let ch = 0; ch < 3; ch++) {
      const c2 = center[ch] ?? 0;
      const cs = side[ch] ?? 0;
      const cLin = c2 + 4 * (cs - c2) * wSide;
      const out = evalBoundedPerceptualCatmull(c2, cs, wSide);
      hdrOut.push(out);
      // Matches exact linear Catmull-Rom (+20%) instead of >10x Reinhard pole explosion.
      expect(out).toBeCloseTo(cLin, 4);
      expect(out).toBeLessThan(c2 * 1.3);
    }
    // Preserves warm sandstone chromaticity (R/B ratio unchanged within 1%).
    const [rOut = 0, , bOut = 1] = hdrOut;
    expect(rOut / bOut).toBeCloseTo(center[0] / center[2], 2);

    // LDR thin line: preserves full linear Catmull-Rom sharpening (0.8 -> 0.96, not collapsed to 0.8).
    expect(evalBoundedPerceptualCatmull(0.8, 0.0, -0.05)).toBeCloseTo(0.96, 4);

    // Dark shadow side next to bright HDR edge: perceptual space eliminates black ringing (0.5 -> ~0.39, not < 0).
    const darkEdge = evalBoundedPerceptualCatmull(0.5, 120.5, -0.025);
    expect(darkEdge).toBeGreaterThan(0.3);
    expect(darkEdge).toBeLessThan(0.5);
  });
});

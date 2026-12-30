import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { evaluateF32 } from './evaluate-f32.js';

it('clamps EV100 minBrightness/maxBrightness, equal bounds, rate direction, and bright history on GPU', async () => {
  const common = readFileSync(new URL('../auto-exposure-common.wgsl', import.meta.url), 'utf8');
  const code = `${common}
@group(0) @binding(0) var<storage, read_write> out: array<f32>;

fn makeParams(compEv: f32, minB: f32, maxB: f32, upRate: f32, downRate: f32, dt: f32, fallback: f32) -> AutoExposureParameters {
  return AutoExposureParameters(compEv, minB, maxB, upRate, downRate, dt, fallback, 1.0, vec4<f32>(1.0, 1.0, 0.0, 0.0));
}

@compute @workgroup_size(1)
fn check(@builtin(workgroup_id) id: vec3<u32>) {
  var counts: array<f32, 64>;
  for (var i = 0u; i < 64u; i++) { counts[i] = 0.0; }
  let prevNone = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  switch id.x {
    case 0u: {
      // Empty histogram with asymmetric [-2, 6] clamps to minBrightness = -2 => gain 4.0.
      out[id.x] = adaptExposureHistogram(counts, 0.0, prevNone, makeParams(0.0, -2.0, 6.0, 3.0, 1.0, 0.1, 1.0)).x;
    }
    case 1u: {
      // Very bright bin 63 with asymmetric [-2, 6] clamps to maxBrightness = 6 => gain 1/64.
      counts[63] = 100.0;
      out[id.x] = adaptExposureHistogram(counts, 100.0, prevNone, makeParams(0.0, -2.0, 6.0, 3.0, 1.0, 0.1, 1.0)).x;
    }
    case 2u: {
      // Equal bounds [2, 2] lock immediately to 2^-2 = 0.25 ignoring previous history.
      counts[1] = 100.0;
      let prev = vec4<f32>(4.0, 1.0, 1.0, 4.0);
      out[id.x] = adaptExposureHistogram(counts, 100.0, prev, makeParams(0.0, 2.0, 2.0, 0.1, 0.1, 0.016, 1.0)).x;
    }
    case 3u: {
      // Extended outdoor range [-10, 20] preserves previous gain below 1e-4 without 10000x cap distortion.
      counts[63] = 100.0;
      let prevGain = exp2(-16.0);
      let prev = vec4<f32>(prevGain, 1.0, 1.0, prevGain);
      out[id.x] = adaptExposureHistogram(counts, 100.0, prev, makeParams(0.0, -10.0, 20.0, 0.0, 0.0, 0.016, 1.0)).x;
    }
    case 4u: {
      // Inverted bounds [4, -4] fall back cleanly without NaN.
      counts[32] = 100.0;
      out[id.x] = adaptExposureHistogram(counts, 100.0, prevNone, makeParams(0.0, 4.0, -4.0, 3.0, 1.0, 0.016, 1.5)).x;
    }
    case 5u: {
      // Compensation +1 EV doubles compensated output (.x = 8.0) on [-2, 6] dark clamp.
      out[id.x] = adaptExposureHistogram(counts, 0.0, prevNone, makeParams(1.0, -2.0, 6.0, 3.0, 1.0, 0.016, 1.0)).x;
    }
    case 6u: {
      // Scene getting brighter uses upRate (4 EV/s * 0.5 s = 2 EV => gain 0.25).
      counts[63] = 100.0;
      let prev = vec4<f32>(1.0, 1.0, 1.0, 1.0);
      out[id.x] = adaptExposureHistogram(counts, 100.0, prev, makeParams(0.0, -4.0, 4.0, 4.0, 1.0, 0.5, 1.0)).x;
    }
    case 7u: {
      // Scene getting darker uses downRate (1 EV/s * 0.5 s = 0.5 EV => gain 2^-3.5).
      counts[1] = 100.0;
      let prev = vec4<f32>(exp2(-4.0), 1.0, 1.0, exp2(-4.0));
      out[id.x] = adaptExposureHistogram(counts, 100.0, prev, makeParams(0.0, -4.0, 4.0, 4.0, 1.0, 0.5, 1.0)).x;
    }
    default: {
      out[id.x] = -1.0;
    }
  }
}
`;

  const values = await evaluateF32(8, code);
  expect(values[0]).toBeCloseTo(4.0, 4);
  expect(values[1]).toBeCloseTo(1 / 64, 5);
  expect(values[2]).toBeCloseTo(0.25, 4);
  expect(values[3]).toBeCloseTo(2 ** -16, 6);
  expect(values[4]).toBeCloseTo(1.5, 4);
  expect(values[5]).toBeCloseTo(8.0, 4);
  expect(values[6]).toBeCloseTo(0.25, 4);
  expect(values[7]).toBeCloseTo(2 ** -3.5, 4);
});

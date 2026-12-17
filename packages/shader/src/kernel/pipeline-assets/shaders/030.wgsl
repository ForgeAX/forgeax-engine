
fn ssao_cos_sin_turns(turns_in: f32) -> vec2<f32> {
  // Pure f32 quadrant-reduced polynomial sin/cos from fractional turns in [0, 1).
  // Avoids cross-backend trig drift (e.g. Lavapipe vs SwiftShader sin/cos) when
  // snapping sample offsets onto integer depth texels.
  let t = fract(turns_in);
  let q4 = t * 4.0;
  let qf = floor(q4 + 0.5);
  let qi = i32(qf) & 3;
  let u = (q4 - qf) * 1.57079633;
  let u2 = u * u;
  let s = u * (1.0 + u2 * (-0.16666667 + u2 * (0.008333333 + u2 * (-0.0001984127))));
  let c = 1.0 + u2 * (-0.5 + u2 * (0.041666668 + u2 * (-0.0013888889 + u2 * 2.4801587e-5)));
  if (qi == 0) {
    return vec2<f32>(c, s);
  }
  if (qi == 1) {
    return vec2<f32>(-s, c);
  }
  if (qi == 2) {
    return vec2<f32>(-c, -s);
  }
  return vec2<f32>(s, -c);
}

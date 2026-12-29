export const GTAO_SLICE_INTEGRAL_WGSL = /* wgsl */ `fn gtaoSliceIntegral(n: f32, hNegative: f32, hPositive: f32) -> f32 {
  let pi = 3.14159265359;
  let bounds = vec2<f32>(min(hNegative, hPositive), max(hNegative, hPositive));
  let sinN = sin(n);
  let cosN = cos(n);
  // The primitive of cos(theta-n)*sin(theta). Across -pi, 0 and pi,
  // |sin(theta)| only changes its sign; carry those boundary constants
  // analytically instead of integrating four separately indexed segments.
  let primitive = 0.5 * bounds * sinN - 0.25 * cos(2.0 * bounds - vec2<f32>(n));
  let signed = sign(bounds) * (primitive + vec2<f32>(0.25 * cosN));
  let cumulative = select(signed, vec2<f32>(pi * sinN) - signed, abs(bounds) > vec2<f32>(pi));
  return cumulative.y - cumulative.x;
}`;


fn sample_ltc_lut_2d(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(tex, 0));
  let max_c = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = clamp(uv * vec2<f32>(dims) - vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(max_c));
  let lo = vec2<i32>(floor(coord));
  let hi = min(lo + vec2<i32>(1), max_c);
  let frac = fract(coord);
  let s00 = textureLoad(tex, lo, 0);
  let s10 = textureLoad(tex, vec2<i32>(hi.x, lo.y), 0);
  let s01 = textureLoad(tex, vec2<i32>(lo.x, hi.y), 0);
  let s11 = textureLoad(tex, hi, 0);
  return mix(mix(s00, s10, frac.x), mix(s01, s11, frac.x), frac.y);
}

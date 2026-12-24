
fn fluid_bed_depth(world: vec2<f32>, bed: vec4<f32>, valid: f32, flat: f32, offset: f32) -> f32 {
  if (valid < 0.5) {
    return flat;
  }
  let uv = (world - bed.xy) * bed.zw;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return flat;
  }
  let dims = max(vec2<i32>(textureDimensions(t_bed, 0)), vec2<i32>(1));
  let last = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s00 = textureLoad(t_bed, clamp(p0, vec2<i32>(0), last), 0);
  let s10 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let s01 = textureLoad(t_bed, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let s11 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let s = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  if (s.b < 0.5) {
    return flat;
  }
  let macro_d = s.r * 64.0 - 4.0;
  let shore_d = s.g * 6.0 - 1.0;
  return mix(macro_d, shore_d, smoothstep(4.5, 3.0, macro_d)) + offset;
}

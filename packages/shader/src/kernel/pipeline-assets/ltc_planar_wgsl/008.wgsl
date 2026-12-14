
fn shadow_sample_compare_2d_array_manual(
  shadow_map: texture_depth_2d_array,
  uv: vec2<f32>,
  layer: i32,
  depth_ref: f32,
) -> f32 {
  let dims = vec2<i32>(textureDimensions(shadow_map, 0));
  let max_c = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(coord));
  let lo = clamp(base, vec2<i32>(0), max_c);
  let hi = clamp(base + vec2<i32>(1), vec2<i32>(0), max_c);
  let stored = vec4<f32>(
    textureLoad(shadow_map, lo, layer, 0),
    textureLoad(shadow_map, vec2<i32>(hi.x, lo.y), layer, 0),
    textureLoad(shadow_map, vec2<i32>(lo.x, hi.y), layer, 0),
    textureLoad(shadow_map, hi, layer, 0),
  );
  let lit = select(vec4<f32>(0.0), vec4<f32>(1.0), (vec4<f32>(depth_ref) > stored) | (stored <= vec4<f32>(0.0)));
  let phase = fract(coord);
  return mix(mix(lit.x, lit.y, phase.x), mix(lit.z, lit.w, phase.x), phase.y);
}

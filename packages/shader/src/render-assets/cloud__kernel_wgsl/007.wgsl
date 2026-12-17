
@group(0) @binding(__FX_RTPL_0__) var t_depth: __FX_RTPL_1__;

fn cloud_depth_size() -> vec2i {
  return vec2i(textureDimensions(t_depth__FX_RTPL_2__));
}

// Linear sight-line distance in meters of the opaque scene at uv; sky is untraced.
fn cloud_scene_meters(uv: vec2f) -> f32 {
  let size = cloud_depth_size();
  let pixel = clamp(vec2i(uv * vec2f(size)), vec2i(0), size - vec2i(1));
  let depth = textureLoad(t_depth, pixel, 0);
  if depth <= 0.0 { return CLOUD_UNTRACED_DEPTH_METERS; }
  let h = cloud.inv_view_proj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  return distance(h.xyz / h.w, cloud.camera.xyz);
}

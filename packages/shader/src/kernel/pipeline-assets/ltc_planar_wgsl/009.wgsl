
fn sample_shadow_cube_vogel(
  light_local: vec3<f32>,
  layer: i32,
  depth_ref: f32,
  radius_texels: f32,
  pixel_xy: vec2<f32>,
) -> f32 {
  if (radius_texels <= 0.0) {
    return __FX_TPL_0__(t_shadow_point, s_shadow, light_local, layer, depth_ref);
  }
  let dir = normalize(light_local);
  let ref_axis = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(dir.x) > abs(dir.z));
  let tangent = normalize(cross(dir, ref_axis));
  let bitangent = cross(dir, tangent);
  let texel = radius_texels / max(f32(textureDimensions(t_shadow_point).x), 1.0);
  let rot = shadow_vogel_rotation(pixel_xy);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i = i + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    let sample_dir = dir + (tangent * off.x + bitangent * off.y) * texel;
    lit = lit + __FX_TPL_1__(t_shadow_point, s_shadow, sample_dir, layer, depth_ref);
  }
  return lit * 0.2;
}

fn sample_point_shadow_pcf(
  cube_layer: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
  pixel_xy: vec2<f32>,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  let to_light = light_pos - world_pos;
  let raw_dist = max(length(to_light), 1e-4);
  let l_dir = to_light / raw_dist;
  let facing = select(-n, n, dot(n, to_light) >= 0.0);
  let face_res = max(f32(textureDimensions(t_shadow_point).x), 1.0);
  let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
  var d = (world_pos + facing * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let normal_off = facing * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  let largest = max(ad.x, max(ad.y, ad.z));
  if (!(largest >= near_z && largest <= far_z)) {
    return 1.0;
  }
  let safe_z = max(largest, near_z);
  // Reverse-Z perspective cube depth (near -> 1.0, far -> 0.0), matching kernelMat4Perspective.
  let ndc_z = clamp((near_z * (far_z - safe_z)) / max(safe_z * (far_z - near_z), 1e-5), 0.0, 1.0);
  let depth_ref = clamp(select(ndc_z + max(depth_bias, 0.0), ndc_z + 0.0005, ecs_bias_mode), 0.0, 1.0);
  return sample_shadow_cube_vogel(d, i32(cube_layer), depth_ref, 1.0, pixel_xy);
}

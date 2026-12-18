
  if (filter_profile == 1u) {
    let lit = shadow_sample_compare_2d_array(t_shadow_csm, layer_uv, layer, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum_v = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(layer_uv + off, tile_min_uv, tile_max_uv);
    let plane_dz = dot(grad, tap_uv - layer_uv);
    let tap_d = clamp(base_depth + max(0.0, plane_dz), 0.0, 1.0);
    sum_v = sum_v + shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, tap_d);
  }
  return vec2<f32>(sum_v * 0.2, select(0.0, 1.0, in_bounds));

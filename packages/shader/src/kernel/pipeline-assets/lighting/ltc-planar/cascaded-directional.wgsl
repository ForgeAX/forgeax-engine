__FX_TPL_3__
__FX_MOBILE_PCF3__
__FX_RECEIVER_GRADIENT__
// __FX_CSM_SPLIT__
fn sample_cascade_pcf(
  cascade_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  pixel_xy: vec2<f32>,
  is_directional: bool,
  depth_bias: f32,
  normal_bias: f32,
) -> vec2<f32> {
  let render_flags = u_view.view_flags.x;
  let raw_profile = render_flags & 0xfu;
  let filter_profile = __FX_CSM_FILTER__;
  let projected_receiver = is_directional && (render_flags & 2048u) != 0u && filter_profile == 6u;
  let effective_normal_bias = select(normal_bias, 0.0, projected_receiver);
  let m_sh = u_view.cascade_vp[cascade_idx];
  let shadow_clip = m_sh * vec4<f32>(world_pos + n * effective_normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  // The caller may try the next cascade. The rejected layer contributes no visibility.
  if (!in_bounds) {
    return vec2<f32>(1.0, 0.0);
  }
  let layer = i32(cascade_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let tile_min_uv = texel * 0.5;
  let tile_max_uv = vec2<f32>(1.0) - texel * 0.5;
  let layer_uv = clamp(tile_uv, tile_min_uv, tile_max_uv);
  if (!is_directional) {
    let base_d = saturate(shadow_ndc.z + max(depth_bias, 0.0));
    let c_off_x = vec2<f32>(texel.x, 0.0);
    let c_off_y = vec2<f32>(0.0, texel.y);
    var s_sum = shadow_sample_compare_2d_array(t_shadow_csm, layer_uv, layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv + c_off_x, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv - c_off_x, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv + c_off_y, tile_min_uv, tile_max_uv), layer, base_d);
    s_sum = s_sum + shadow_sample_compare_2d_array(t_shadow_csm, clamp(layer_uv - c_off_y, tile_min_uv, tile_max_uv), layer, base_d);
    return vec2<f32>(s_sum * 0.2, 1.0);
  }
  let use_plane_grad = (render_flags & 16u) == 0u && !projected_receiver;
  let origin_px = layer_uv * dims_px;
  let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let r1_sh = vec3<f32>(m_sh[0].y, m_sh[1].y, m_sh[2].y);
  // A negative W identifies depth-array metrics. Legacy view producers still provide rectangles.
  var metrics = u_view.cascade_atlas_rect[cascade_idx];
  if (metrics.w >= 0.0) {
    let z = max(length(r2_sh), 1e-6);
    metrics = vec4<f32>(max(length(r0_sh), 1e-6), length(r1_sh), z, -1.0 / z);
  }
  let sx_sh = metrics.x;
  let sz_sh = metrics.z;
  let depth_span = -metrics.w;
  let world_texel = (2.0 / sx_sh) / dims_px.x;
  let nz_sh = dot(r2_sh, n) * depth_span;
  let abs_nz_sh = abs(nz_sh);
  var grad = vec2<f32>(0.0);
  var bias_overlap = 0.0;
  if (use_plane_grad) {
    grad = directionalReceiverGradient(r0_sh, r1_sh, n, nz_sh, metrics.xyz);
    if (effective_normal_bias > 0.0 && abs_nz_sh > 1e-4) {
      let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
      bias_overlap = min(caster_bias, effective_normal_bias * sz_sh / abs_nz_sh);
    }
  }
  let grad_px = grad / dims_px;
  // Reverse-Z positive receiver bias: adding bias moves receiver closer to light (depth -> 1.0).
  let depth_ref = shadow_biased_receiver_depth(shadow_ndc.z, 0.0, max(depth_bias, 0.0), abs_nz_sh);
  let base_depth = saturate(depth_ref - bias_overlap);
  if (filter_profile == 8u) {
    return vec2<f32>(mobile_csm_pcf3(origin_px, dims_px, layer, base_depth, u_view.shadow_pcss_params.x, grad_px), 1.0);
  }
__FX_TPL_4__
}
// __FX_CSM_SPLIT__
__FX_CASCADE_RECEIVER__

// UE 5.9 ShadowFilteringCommon.ush (CalcTransmissionThickness) / shadow-pcf.wgsl:30:
// Decodes real world-space blocker thickness in cm from reverse-Z CSM depth
// and evaluates Beer-Lambert subsurface transmission exp(-density * thickness).
fn eval_dir_subsurface_transmission(
  world_pos: vec3<f32>,
  cam_dist: f32,
  opacity: f32,
  is_primary: bool,
  fixed_slot: u32,
) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let view_depth = shadow_view_depth(world_pos, cam_dist);
  let count = select(1u, max(1u, min(u_view.light_meta.w, 4u)), is_primary);
  let layer_u = select(fixed_slot, pick_cascade_layer(view_depth, count), is_primary);
  let m_sh = u_view.cascade_vp[layer_u];
  let shadow_clip = m_sh * vec4<f32>(world_pos, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  if (
    tile_uv.x < 0.002 || tile_uv.x > 0.998 ||
    tile_uv.y < 0.002 || tile_uv.y > 0.998 ||
    shadow_ndc.z < 0.0 || shadow_ndc.z > 1.0
  ) {
    return 1.0;
  }
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let distance_cm = 100.0 / max(length(r2_sh), 1e-6);
  let dims = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = tile_uv * dims - vec2<f32>(0.5);
  let density = -0.05 * log(1.0 - min(opacity, 0.99));
  let layer = i32(layer_u);
  let max_xy = vec2<i32>(dims) - vec2<i32>(1);
  let base_xy = vec2<i32>(floor(texel));
  let t = fract(texel);
  let s0 = textureLoad(t_shadow_csm, clamp(base_xy, vec2<i32>(0), max_xy), layer, 0);
  let s1 = textureLoad(t_shadow_csm, clamp(base_xy + vec2<i32>(1, 0), vec2<i32>(0), max_xy), layer, 0);
  let s2 = textureLoad(t_shadow_csm, clamp(base_xy + vec2<i32>(0, 1), vec2<i32>(0), max_xy), layer, 0);
  let s3 = textureLoad(t_shadow_csm, clamp(base_xy + vec2<i32>(1, 1), vec2<i32>(0), max_xy), layer, 0);
  let t0 = exp(-density * distance_cm * max(s0 - shadow_ndc.z, 0.0));
  let t1 = exp(-density * distance_cm * max(s1 - shadow_ndc.z, 0.0));
  let t2 = exp(-density * distance_cm * max(s2 - shadow_ndc.z, 0.0));
  let t3 = exp(-density * distance_cm * max(s3 - shadow_ndc.z, 0.0));
  return mix(mix(t0, t1, t.x), mix(t2, t3, t.x), t.y);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32, pixel_xy: vec2<f32>) -> f32 {
  return eval_dir_shadow_unified(
    world_pos, n, cam_dist, pixel_xy, true, 0u, u_view.ground_color_bias.w, u_view.clip_meta.y,
  );
}

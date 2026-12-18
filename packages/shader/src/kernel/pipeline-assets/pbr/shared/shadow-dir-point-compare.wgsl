fn shadow_dir_point_compare(
  texel_coord: vec2<i32>,
  origin_px: vec2<f32>,
  depth: f32,
  grad_px: vec2<f32>,
) -> f32 {
  let center_px = vec2<f32>(texel_coord) + vec2<f32>(0.5);
  let plane_dz = dot(grad_px, center_px - origin_px);
  let ref_d = clamp(depth + max(0.0, plane_dz), 0.0, 1.0);
  let stored = textureLoad(t_shadow, texel_coord, 0);
  return select(0.0, 1.0, ref_d > stored || stored <= 0.0);
}

fn shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  tile_lo_px: vec2<f32>,
  tile_hi_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
  pixel_xy: vec2<f32>,
) -> f32 {
  // UE 5.9.0 VirtualShadowMapProjectionPCSS.ush:120,153 & ShadowFilteringCommon.ush:
  // seed per-screen-pixel rotation and sample continuous sub-texel coordinates with bilinear PCF.
  let rot = shadow_vogel_rotation(pixel_xy);
  let cs = rot.x;
  let sn = rot.y;
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let lo_i = vec2<i32>(tile_lo_px) + vec2<i32>(1);
  let hi_i = max(lo_i, vec2<i32>(tile_hi_px) - vec2<i32>(1));
  let lo_f = vec2<f32>(lo_i);
  let hi_f = vec2<f32>(hi_i);
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) { return 1.0; }
      let avg_blocker = blocker_depth / f32(blocker_count);
      let world_dist = max(0.0, avg_blocker - biased_depth) * depth_span;
      let tan_radius = select(0.00872665, u_view.shadow_pcss_params.x, u_view.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_view.shadow_pcss_params.y, u_view.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = SHADOW_PCSS_DISK_OFFSETS[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    if (is_raw) {
      let tap_i = clamp(vec2<i32>(floor(origin_px + off)), lo_i, hi_i);
      let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
      let plane_dz = dot(grad_px, tap_center - origin_px);
      let raw_d = textureLoad(t_shadow, tap_i, 0);
      let corr_d = raw_d - max(0.0, plane_dz);
      if (raw_d > 0.0 && raw_d <= 1.0 && corr_d > biased_depth) {
        blocker_depth = blocker_depth + corr_d;
        blocker_count = blocker_count + 1u;
      }
    } else {
      let tap_pos = clamp(origin_px + off, lo_f + vec2<f32>(0.5), hi_f + vec2<f32>(0.5)) - vec2<f32>(0.5);
      let base_p = floor(tap_pos);
      let phase_p = fract(tap_pos);
      let lo_p = clamp(base_p, lo_f, hi_f);
      let hi_p = clamp(base_p + vec2<f32>(1.0), lo_f, hi_f);
      let stored = vec4<f32>(
        textureLoad(t_shadow, vec2<i32>(lo_p), 0),
        textureLoad(t_shadow, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), 0),
        textureLoad(t_shadow, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), 0),
        textureLoad(t_shadow, vec2<i32>(hi_p), 0),
      );
      let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
      let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
      let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
      let reference = clamp(vec4<f32>(biased_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
      let lit_v = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
      let weights = vec4<f32>(
        (1.0 - phase_p.x) * (1.0 - phase_p.y),
        phase_p.x * (1.0 - phase_p.y),
        (1.0 - phase_p.x) * phase_p.y,
        phase_p.x * phase_p.y,
      );
      lit_sum = lit_sum + dot(lit_v, weights);
    }
  }
  return lit_sum / f32(compare_taps);
}
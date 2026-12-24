const FB_SHADOW_PCSS_DISK = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

fn fb_shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  dims_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
  pixel_xy: vec2<f32>,
) -> f32 {
  let layer = i32(cascade_idx);
  let noise = fract(52.9829189 * fract(dot(pixel_xy, vec2<f32>(0.06711056, 0.00583715))));
  let angle = noise * 6.283185307;
  let cs = cos(angle);
  let sn = sin(angle);
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let lo_i = vec2<i32>(1);
  let hi_i = max(lo_i, vec2<i32>(dims_px) - vec2<i32>(2));
  let lo_f = vec2<f32>(lo_i);
  let hi_f = vec2<f32>(hi_i);
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) {
        return 1.0;
      }
      let avg_blocker = blocker_depth / f32(blocker_count);
      let world_dist = max(0.0, avg_blocker - biased_depth) * depth_span;
      let tan_radius = select(0.00872665, u_scene.shadow_pcss_params.x, u_scene.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_scene.shadow_pcss_params.y, u_scene.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = FB_SHADOW_PCSS_DISK[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    if (is_raw) {
      let tap_i = clamp(vec2<i32>(floor(origin_px + off)), lo_i, hi_i);
      let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
      let plane_dz = dot(grad_px, tap_center - origin_px);
      let stored_d = textureLoad(t_shadow_csm, tap_i, layer, 0);
      let corr_d = stored_d - max(0.0, plane_dz);
      if (stored_d > 0.0 && stored_d <= 1.0 && corr_d > biased_depth) {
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
        textureLoad(t_shadow_csm, vec2<i32>(lo_p), layer, 0),
        textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), layer, 0),
        textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), layer, 0),
        textureLoad(t_shadow_csm, vec2<i32>(hi_p), layer, 0),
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

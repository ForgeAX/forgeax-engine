
__FX_TPL_0__

fn fb_calc_receiver_plane_gradient(m: mat4x4<f32>, n: vec3<f32>) -> vec2<f32> {
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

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

fn fb_shadow_view_depth(world_pos: vec3<f32>) -> f32 {
  let vz_row = vec3<f32>(u_scene.view_mat[0].z, u_scene.view_mat[1].z, u_scene.view_mat[2].z);
  if (dot(vz_row, vz_row) < 1e-6) {
    return length(world_pos - u_scene.camera_pos_exposure.xyz);
  }
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  return max(-view_z, 0.0);
}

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

fn fb_sample_dir_cascade(cascade_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>, pixel_xy: vec2<f32>) -> vec2<f32> {
  let m_sh = u_scene.cascade_vp[cascade_idx];
  let normal_bias = u_scene.shadow_meta.w;
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return vec2<f32>(1.0, 0.0);
  }
  let layer = i32(cascade_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let filter_profile = filter_flags & 0xfu;
  let use_plane_grad = (filter_flags & 16u) == 0u;
  let grad = select(vec2<f32>(0.0), fb_calc_receiver_plane_gradient(m_sh, geom_n), use_plane_grad);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = length(r2_sh);
  let abs_nz_sh = abs(dot(r2_sh, geom_n)) / max(sz_sh, 1e-6);
  let slope_sep = 2.0 * max(abs(grad.x) * texel.x, abs(grad.y) * texel.y);
  let normal_sep = select(
    0.0,
    normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && normal_bias > 0.0,
  );
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let ref_d = clamp(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0) + receiver_slope_bias, 0.0, 1.0);
  if (filter_profile == 4u || filter_profile == 5u) {
    let grad_px = grad / dims_px;
    let origin_px = suv * dims_px;
    let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
    let sx_sh = max(length(r0_sh), 1e-6);
    let world_texel = (2.0 / sx_sh) / dims_px.x;
    let depth_span = 1.0 / max(sz_sh, 1e-6);
    let lit_pcss = fb_shadow_dir_pcss(
      origin_px, cascade_idx, ref_d, grad_px, dims_px, world_texel, depth_span, filter_profile, pixel_xy,
    );
    return vec2<f32>(lit_pcss, 1.0);
  }
  let tap_count = select(5u, 1u, filter_profile == 1u);
  var lit = 0.0;
  for (var tap = 0u; tap < tap_count; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    let tap_ref = select(
      ref_d,
      clamp(ref_d + max(0.0, dot(grad, tap_uv - suv)), 0.0, 1.0),
      tap > 0u,
    );
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_csm, tap_uv, layer, tap_ref);
  }
  return vec2<f32>(lit * select(0.2, 1.0, filter_profile == 1u), 1.0);
}

fn fb_sample_spot_shadow(slot_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let m_sh = u_scene.cascade_vp[slot_idx];
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * max(u_scene.shadow_meta.w, 0.02), 1.0);
  if (sh_clip.w <= 1e-5) {
    return 1.0;
  }
  let sh_ndc = sh_clip.xyz / sh_clip.w;
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  if (tile_uv.x < 0.002 || tile_uv.x > 0.998 || tile_uv.y < 0.002 || tile_uv.y > 0.998 || sh_ndc.z < 0.0 || sh_ndc.z > 1.0) {
    return 1.0;
  }
  let encoded_layer = u32(max(u_scene.cascade_atlas_rect[slot_idx].w, 0.0) + 0.5);
  let dir_count = u32(max(u_scene.shadow_params.x, 0.0) + 0.5);
  let fallback_layer = select(0u, slot_idx - dir_count, slot_idx >= dir_count);
  let layer = i32(select(fallback_layer, encoded_layer - 1u, encoded_layer > 0u));
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_spot, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let ref_d = clamp(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0005), 0.0, 1.0);
  var lit = 0.0;
  for (var tap = 0u; tap < 5u; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_spot, tap_uv, layer, ref_d);
  }
  return lit * 0.2;
}

fn fb_sample_dir_shadow(world_pos: vec3<f32>, geom_n: vec3<f32>, pixel_xy: vec2<f32>) -> f32 {
  let cascade_count = max(1u, min(u32(u_scene.shadow_params.x + 0.5), 4u));
  let view_depth = fb_shadow_view_depth(world_pos);
  var chosen: u32 = cascade_count - 1u;
  if (cascade_count > 1u) {
    if (view_depth < u_scene.cascade_splits.x) {
      chosen = 0u;
    } else if (cascade_count > 2u && view_depth < u_scene.cascade_splits.y) {
      chosen = 1u;
    } else if (cascade_count > 3u && view_depth < u_scene.cascade_splits.z) {
      chosen = 2u;
    }
  }
  let max_attempts = min(2u, cascade_count - chosen);
  for (var attempt = 0u; attempt < max_attempts; attempt = attempt + 1u) {
    let s = fb_sample_dir_cascade(chosen + attempt, world_pos, geom_n, pixel_xy);
    if (s.y > 0.5) {
      return s.x;
    }
  }
  return 1.0;
}

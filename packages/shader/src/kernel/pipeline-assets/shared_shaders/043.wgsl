__FX_TPL_0__

fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}

const SHADOW_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0000000000),
  vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982),
  vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);

const SHADOW_PCSS_DISK_OFFSETS = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

__FX_TPL_1__

fn shadow_vogel_rotation(pixel: vec2<f32>) -> vec2<f32> {
  let noise = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715))));
  let angle = noise * 6.283185307;
  return vec2<f32>(cos(angle), sin(angle));
}

// Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_tile_uv) in Standard-Z [0, 1].
fn calc_receiver_plane_gradient(cascade_idx: u32, n: vec3<f32>) -> vec2<f32> {
  let m = u_view.cascade_vp[cascade_idx];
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

__FX_TPL_2__
fn decode_light_shadow_params(extra: vec4<f32>) -> vec3<f32> {
  if (extra.z < -0.5) {
    let packed = u32(round(-extra.z) - 1.0);
    let sh_int = f32(packed & 511u) * (1.0 / 511.0);
    let nbias = f32(packed >> 9u) * 0.0001;
    return vec3<f32>(sh_int, extra.w, nbias);
  }
  return vec3<f32>(clamp(extra.z, 0.0, 1.0), u_view.ground_color_bias.w, u_view.clip_meta.y);
}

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
  let filter_profile = select(raw_profile, 6u, raw_profile == 0u);
  let projected_receiver = is_directional && (render_flags & 2048u) != 0u && filter_profile == 6u;
  let effective_normal_bias = select(normal_bias, 0.0, projected_receiver);
  let shadow_clip = u_view.cascade_vp[cascade_idx] * vec4<f32>(world_pos + n * effective_normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.cascade_atlas_rect[cascade_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let cmp_depth = shadow_ndc.z + depth_bias;
  if (!is_directional) {
    let base_d = clamp(cmp_depth, 0.0, 1.0);
    let c_off_x = vec2<f32>(texel.x, 0.0);
    let c_off_y = vec2<f32>(0.0, texel.y);
    var s_sum = __FX_TPL_3__(t_shadow, s_shadow, atlas_uv, base_d);
    s_sum = s_sum + __FX_TPL_4__(t_shadow, s_shadow, clamp(atlas_uv + c_off_x, min_uv, max_uv), base_d);
    s_sum = s_sum + __FX_TPL_5__(t_shadow, s_shadow, clamp(atlas_uv - c_off_x, min_uv, max_uv), base_d);
    s_sum = s_sum + __FX_TPL_6__(t_shadow, s_shadow, clamp(atlas_uv + c_off_y, min_uv, max_uv), base_d);
    s_sum = s_sum + __FX_TPL_7__(t_shadow, s_shadow, clamp(atlas_uv - c_off_y, min_uv, max_uv), base_d);
    return vec2<f32>(s_sum * 0.2, select(0.0, 1.0, in_bounds));
  }
  let use_plane_grad = (render_flags & 16u) == 0u && !projected_receiver;
  let grad = select(vec2<f32>(0.0), calc_receiver_plane_gradient(cascade_idx, n), use_plane_grad);
  let inv_rect = vec2<f32>(1.0) / max(rect.zw, vec2<f32>(1e-5));
  let tile_texel = texel * inv_rect;
  let atlas_dims = vec2<f32>(textureDimensions(t_shadow, 0));
  let tile_origin_px = floor(rect.xy * atlas_dims + vec2<f32>(0.5));
  let tile_size_px = max(floor(rect.zw * atlas_dims + vec2<f32>(0.5)), vec2<f32>(1.0));
  let tile_lo_px = tile_origin_px;
  let tile_hi_px = tile_origin_px + tile_size_px - vec2<f32>(1.0);
  let grad_px = grad / tile_size_px;
  let origin_px = atlas_uv * atlas_dims;
  // Directional shadow raster applies directionalShadowCasterBias on casters (gated by
  // !constantBias so Three.js constant-bias mode stays unbiased). In receiverPlane mode,
  // share that automatic caster budget with any authored normalBias so they never double-stack.
  let m_sh = u_view.cascade_vp[cascade_idx];
  let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sx_sh = max(length(r0_sh), 1e-6);
  let sz_sh = max(length(r2_sh), 1e-6);
  let world_texel = (2.0 / sx_sh) / tile_size_px.x;
  let depth_span = 1.0 / sz_sh;
  let abs_nz_sh = abs(dot(r2_sh, n)) / sz_sh;
  let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
  let normal_sep = select(
    0.0,
    effective_normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && effective_normal_bias > 0.0,
  );
  let bias_overlap = select(0.0, min(caster_bias, normal_sep), use_plane_grad);
  let base_depth = clamp(cmp_depth - bias_overlap, 0.0, 1.0);
  let tile_min_uv = (tile_lo_px + vec2<f32>(0.5)) / atlas_dims;
  let tile_max_uv = (tile_hi_px + vec2<f32>(0.5)) / atlas_dims;
__FX_TPL_8__
}

// Perspective Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_tile_uv) in Forward-Z [0, 1].
// Returns (dz/du, dz/dv, |d(ndc_z)/d(world_normal)|) for arbitrary perspective/ortho VP matrices.
fn calc_spot_receiver_plane_gradient(
  m: mat4x4<f32>,
  shadow_clip: vec4<f32>,
  shadow_ndc: vec3<f32>,
  n: vec3<f32>,
) -> vec3<f32> {
  let inv_w = 1.0 / max(abs(shadow_clip.w), 1e-5);
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let r3 = vec3<f32>(m[0].w, m[1].w, m[2].w);
  let grad_u = (r0 - shadow_ndc.x * r3) * (0.5 * inv_w);
  let grad_v = -(r1 - shadow_ndc.y * r3) * (0.5 * inv_w);
  let grad_z = (r2 - shadow_ndc.z * r3) * inv_w;
  let nz_scale = abs(dot(grad_z, n));
  let uv_cross = cross(grad_u, grad_v);
  let det_n = dot(uv_cross, n);
  let uv_cross_len = length(uv_cross);
  if (!(uv_cross_len > 1e-12)) {
    return vec3<f32>(0.0, 0.0, nz_scale);
  }
  let num = vec2<f32>(
    dot(cross(grad_v, n), grad_z),
    dot(cross(n, grad_u), grad_z),
  );
  // Clamp grazing denominator symmetrically to sin(5 deg) = 0.0872665 to prevent infinite slope bias.
  let denom = max(abs(det_n), uv_cross_len * 0.0872665);
  let grad_uv = num * select(-1.0, 1.0, det_n >= 0.0) / denom;
  return vec3<f32>(grad_uv, nz_scale);
}

fn sample_spot_shadow_pcf(
  spot_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  l_dir: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> vec2<f32> {
  let m_spot = u_view.spot_shadow_vp[spot_idx];
  let shadow_clip = m_spot * vec4<f32>(world_pos + n * normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = shadow_clip.w > 1e-5 &&
    tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.spot_shadow_atlas_rect[spot_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let inv_rect = vec2<f32>(1.0) / max(rect.zw, vec2<f32>(1e-5));
  let tile_texel = texel * inv_rect;
  let use_plane_grad = (u_view.view_flags.x & 16u) == 0u;
  // Replicate UE5 ComputeDepthBiasDirectionalSpot slope scaling + Isidoro perspective receiver-plane gradient.
  // Shadow raster pass runs with zero hardware depthBiasSlopeScale to preserve constant-bias compatibility.
  let grad_info = select(
    vec3<f32>(0.0),
    calc_spot_receiver_plane_gradient(m_spot, shadow_clip, shadow_ndc, n),
    use_plane_grad,
  );
  let grad = grad_info.xy;
  let nz_scale = grad_info.z;
  let texel_dz = max(abs(grad.x) * tile_texel.x, abs(grad.y) * tile_texel.y);
  let nol = abs(dot(l_dir, n));
  let ue_slope = clamp(sqrt(max(1.0 - nol * nol, 0.0)) / max(nol, 1e-4), 0.0, 2.0);
  let slope_sep = max(2.0 * texel_dz, (0.75 + 0.75 * ue_slope) * texel_dz + 0.00015 * (1.0 + ue_slope));
  let normal_sep = select(0.0, normal_bias * nz_scale, normal_bias > 0.0);
  let cmp_depth = shadow_ndc.z + depth_bias;
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let base_depth = clamp(cmp_depth + receiver_slope_bias, 0.0, 1.0);
  let c_off_x = vec2<f32>(texel.x, 0.0);
  let c_off_y = vec2<f32>(0.0, texel.y);
  let u0 = atlas_uv;
  let u1 = clamp(atlas_uv + c_off_x, min_uv, max_uv);
  let u2 = clamp(atlas_uv - c_off_x, min_uv, max_uv);
  let u3 = clamp(atlas_uv + c_off_y, min_uv, max_uv);
  let u4 = clamp(atlas_uv - c_off_y, min_uv, max_uv);
  var sum = __FX_TPL_9__(t_shadow, s_shadow, u0, base_depth);
  sum = sum + __FX_TPL_10__(t_shadow, s_shadow, u1, clamp(base_depth + max(0.0, dot(grad, (u1 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + __FX_TPL_11__(t_shadow, s_shadow, u2, clamp(base_depth + max(0.0, dot(grad, (u2 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + __FX_TPL_12__(t_shadow, s_shadow, u3, clamp(base_depth + max(0.0, dot(grad, (u3 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + __FX_TPL_13__(t_shadow, s_shadow, u4, clamp(base_depth + max(0.0, dot(grad, (u4 - atlas_uv) * inv_rect)), 0.0, 1.0));
  return vec2<f32>(sum * 0.2, select(0.0, 1.0, in_bounds));
}

fn sample_point_shadow_pcf(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  var d = (world_pos + n * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let raw_to_light = light_pos - world_pos;
    let raw_dist = max(length(raw_to_light), 1e-4);
    let l_dir = raw_to_light / raw_dist;
    let cols_f = max(f32(max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u)), 1.0);
    let face_res = max((1.0 / cols_f) / max(u_view.shadow_atlas_meta.x, 1e-6), 1.0);
    let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
    let normal_off = n * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) {
      face = 0u;
      z_eye = d.x;
      ndc_xy = vec2<f32>(d.z, d.y) / z_eye;
    } else {
      face = 1u;
      z_eye = -d.x;
      ndc_xy = vec2<f32>(-d.z, d.y) / z_eye;
    }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) {
      face = 2u;
      z_eye = d.y;
      ndc_xy = vec2<f32>(d.x, d.z) / z_eye;
    } else {
      face = 3u;
      z_eye = -d.y;
      ndc_xy = vec2<f32>(d.x, -d.z) / z_eye;
    }
  } else {
    if (d.z >= 0.0) {
      face = 4u;
      z_eye = d.z;
      ndc_xy = vec2<f32>(-d.x, d.y) / z_eye;
    } else {
      face = 5u;
      z_eye = -d.z;
      ndc_xy = vec2<f32>(d.x, d.y) / z_eye;
    }
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (near_z * (far_z - safe_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = select(clamp(ndc_z + depth_bias, 0.0, 1.0), clamp(ndc_z + 0.0005, 0.0, 1.0), ecs_bias_mode);
  var sum = __FX_TPL_14__(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + __FX_TPL_15__(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + __FX_TPL_16__(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + __FX_TPL_17__(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + __FX_TPL_18__(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return select(1.0, sum * 0.2, in_range);
}

fn eval_dir_shadow_unified(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  cam_dist: f32,
  pixel_xy: vec2<f32>,
  is_primary: bool,
  fixed_slot: u32,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let vz_row = vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z);
  let view_depth = select(
    cam_dist,
    max(-(u_view.view_mat * vec4<f32>(world_pos, 1.0)).z, 0.0),
    dot(vz_row, vz_row) >= 1e-6,
  );
  var chosen: u32 = fixed_slot;
  var cascade_count: u32 = 1u;
  var want_blend = false;
  var blend_start = 0.0;
  var split_dist = 1.0;
  if (is_primary) {
    cascade_count = max(1u, min(u_view.light_meta.w, 4u));
    chosen = cascade_count - 1u;
    if (cascade_count > 1u) {
      if (view_depth < u_view.cascade_splits.x) {
        chosen = 0u;
      } else if (cascade_count > 2u && view_depth < u_view.cascade_splits.y) {
        chosen = 1u;
      } else if (cascade_count > 3u && view_depth < u_view.cascade_splits.z) {
        chosen = 2u;
      }
    }
    let blend_frac = clamp(u_view.cascade_splits.w, 0.0, 0.5);
    var prev_dist = 0.0;
    split_dist = u_view.cascade_splits.x;
    if (chosen == 1u) {
      prev_dist = u_view.cascade_splits.x;
      split_dist = u_view.cascade_splits.y;
    } else if (chosen == 2u) {
      prev_dist = u_view.cascade_splits.y;
      split_dist = u_view.cascade_splits.z;
    }
    let span = max(split_dist - prev_dist, 1e-4);
    blend_start = split_dist - span * blend_frac;
    want_blend = blend_frac > 0.001 && chosen + 1u < cascade_count && view_depth > blend_start && view_depth <= split_dist;
  }
  var s0 = vec2<f32>(1.0, 0.0);
  var s1 = vec2<f32>(1.0, 0.0);
  var need_second = false;
  for (var pass_i: u32 = 0u; pass_i < 2u; pass_i = pass_i + 1u) {
    if (pass_i == 1u && !need_second) {
      break;
    }
    let sp = sample_cascade_pcf(
      chosen + pass_i,
      world_pos,
      n,
      pixel_xy,
      true,
      depth_bias,
      normal_bias,
    );
    if (pass_i == 0u) {
      s0 = sp;
      need_second = is_primary && chosen + 1u < cascade_count && (want_blend || s0.y <= 0.5);
    } else {
      s1 = sp;
    }
  }
  if (s0.y > 0.5) {
    if (want_blend && s1.y > 0.5) {
      let t = smoothstep(blend_start, split_dist, view_depth);
      return mix(s0.x, s1.x, t);
    }
    return s0.x;
  }
  return select(1.0, s1.x, is_primary && s1.y > 0.5);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32, pixel_xy: vec2<f32>) -> f32 {
  return eval_dir_shadow_unified(
    world_pos,
    n,
    cam_dist,
    pixel_xy,
    true,
    0u,
    u_view.ground_color_bias.w,
    u_view.clip_meta.y,
  );
}

// Cube shadow of one light: [light index, first atlas slot, near, far], or x < 0 when it casts none.
fn point_shadow_for(light_idx: u32) -> vec4<f32> {
  for (var s: u32 = 0u; s < 4u; s = s + 1u) {
    let entry = u_view.point_shadows[s];
    if (entry.x == f32(light_idx)) {
      return entry;
    }
  }
  return vec4<f32>(-1.0, 0.0, 0.0, 0.0);
}

// Dedicated spot shadow slot [0..7] for one light, or -1 when it casts none.
fn spot_shadow_for(light_idx: u32) -> i32 {
  let want_idx = i32(light_idx);
  let a = u_view.spot_shadow_lights[0];
  if (a.x == want_idx) { return 0; }
  if (a.y == want_idx) { return 1; }
  if (a.z == want_idx) { return 2; }
  if (a.w == want_idx) { return 3; }
  let b = u_view.spot_shadow_lights[1];
  if (b.x == want_idx) { return 4; }
  if (b.y == want_idx) { return 5; }
  if (b.z == want_idx) { return 6; }
  if (b.w == want_idx) { return 7; }
  return -1;
}

__FX_TPL_19__
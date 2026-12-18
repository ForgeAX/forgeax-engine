  if (filter_profile == 4u || filter_profile == 5u) {
    let lit = shadow_dir_pcss(
      origin_px,
      cascade_idx,
      base_depth,
      grad_px,
      tile_lo_px,
      tile_hi_px,
      world_texel,
      depth_span,
      filter_profile,
      pixel_xy,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 1u && !use_plane_grad) {
    let lit = __FX_TPL_0__(t_shadow, s_shadow, (floor(origin_px) + vec2<f32>(0.5)) / atlas_dims, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 7u) {
    let phase = fract(origin_px + vec2<f32>(0.5));
    let base_i = vec2<i32>(floor(origin_px + vec2<f32>(0.5)));
    let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
    let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
    let lo_i = vec2<i32>(tile_lo_px);
    let hi_i = vec2<i32>(tile_hi_px);
    var sum_s = 0.0;
    for (var s = 0u; s < 16u; s = s + 1u) {
      let sx = i32(s & 3u);
      let sy = i32(s >> 2u);
      let tc = clamp(base_i + vec2<i32>(sx - 2, sy - 2), lo_i, hi_i);
      sum_s = sum_s + shadow_dir_point_compare(tc, origin_px, base_depth, grad_px) * wx[sx] * wy[sy];
    }
    return vec2<f32>(sum_s / 9.0, select(0.0, 1.0, in_bounds));
  }
  // Unify profile 1 (1-tap plane), profile 2 (3x3), profile 3 (5x5), projected 5-tap Vogel,
  // and default 5-tap Vogel into one dynamic-bound tap loop so compilers do not unroll 45 copies
  // of the 4-texel bilinear plane-compare body into every caller.
  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = shadow_vogel_rotation(pixel_xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }
  var sum_t = 0.0;
  for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
    var off = vec2<f32>(0.0);
    if (grid_side > 0u) {
      let gx = i32(ti % grid_side) - grid_half;
      let gy = i32(ti / grid_side) - grid_half;
      off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
    } else if (tap_count > 1u) {
      let pt = SHADOW_VOGEL_OFFSETS[ti];
      off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    }
    let tap_uv = clamp(atlas_uv + off, tile_min_uv, tile_max_uv);
    let pos = tap_uv * atlas_dims - vec2<f32>(0.5);
    let base_p = floor(pos);
    let phase_p = fract(pos);
    let lo_p = clamp(base_p, tile_lo_px, tile_hi_px);
    let hi_p = clamp(base_p + vec2<f32>(1.0), tile_lo_px, tile_hi_px);
    let stored = vec4<f32>(
      textureLoad(t_shadow, vec2<i32>(lo_p), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(hi_p), 0),
    );
    let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
    let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
    let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
    let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
    let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
    let lit_proj = select(
      clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
      vec4<f32>(1.0),
      stored <= vec4<f32>(0.0),
    );
    let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
    let weights = vec4<f32>(
      (1.0 - phase_p.x) * (1.0 - phase_p.y),
      phase_p.x * (1.0 - phase_p.y),
      (1.0 - phase_p.x) * phase_p.y,
      phase_p.x * phase_p.y,
    );
    sum_t = sum_t + dot(lit_v, weights);
  }
  return vec2<f32>(sum_t / f32(tap_count), select(0.0, 1.0, in_bounds));
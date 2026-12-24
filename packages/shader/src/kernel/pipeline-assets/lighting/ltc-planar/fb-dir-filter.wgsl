  let abs_nz_sh = abs(nz_sh);
  let slope_sep = 2.0 * max(abs(grad.x) * texel.x, abs(grad.y) * texel.y);
  let normal_sep = select(
    0.0,
    normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && normal_bias > 0.0,
  );
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let ref_d = saturate(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0) + receiver_slope_bias);
  if (filter_profile == 4u || filter_profile == 5u) {
    let grad_px = grad / dims_px;
    let origin_px = suv * dims_px;
    let world_texel = (2.0 / scales.x) / dims_px.x;
    let depth_span = 1.0 / sz_sh;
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
      saturate(ref_d + max(0.0, dot(grad, tap_uv - suv))),
      tap > 0u,
    );
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_csm, tap_uv, layer, tap_ref);
  }
  return vec2<f32>(lit * select(0.2, 1.0, filter_profile == 1u), 1.0);

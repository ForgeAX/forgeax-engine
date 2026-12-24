  __FX_TPL_0__
  let sss_active = diffuse_to_subsurface;
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area + direct_trans + indirect_specular) * u_view.camera_pos_exposure.w;
  let full_lit_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans + indirect_specular) * u_view.camera_pos_exposure.w;
  let lit_raw = select(full_lit_raw, split_spec_raw, sss_active);
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_inline_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  let scatter_row = select(0u, sss_profile & 255u, is_compact && sss_active && packed_normal.x != 0u);
  return DeferredLightingSssOut(
    vec4<f32>(lit_out, 0.0),
    vec4<f32>(sss_diff_out, f32(scatter_row)),
  );
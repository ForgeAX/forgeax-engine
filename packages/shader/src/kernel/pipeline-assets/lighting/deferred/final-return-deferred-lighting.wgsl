  __FX_TPL_0__
  let lit_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + indirect_specular + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_inline_fog));
  return vec4<f32>(lit_out, 0.0);
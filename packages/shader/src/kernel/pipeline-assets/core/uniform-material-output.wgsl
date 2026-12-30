  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }
  var hdr = lit_air;
  if (!skip_fog && !external_opaque_fog) {
    hdr = fb_apply_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
#ifdef SCENE_COLOR_ONLY
  const direct_premul = false;
  let enc_rgba = vec4<f32>(lit_safe, alpha);
#else
  let direct_premul = (fb_direct_flags & 4u) != 0u && u_scene.direct_output_params.x > 0.5;
  let fb_eff_direct_params = select(u_scene.direct_output_params, vec4<f32>(1.0, u_scene.direct_output_params.yzw), fb_skip_tm);
  let enc_rgba = kernel_encode_direct_output_rgba(lit_safe, alpha, fb_eff_direct_params, in.pos.xy);
#endif
  let lit_out = select(enc_rgba.rgb, enc_rgba.rgb * alpha, is_premul && !direct_premul);
  return vec4<f32>(lit_out, enc_rgba.a);

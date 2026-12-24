  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }
  var hdr = lit_air;
  if (!skip_fog && !external_opaque_fog) {
    hdr = fb_apply_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
__FX_MATERIAL_ENCODING__
  let lit_out = select(enc_rgba.rgb, enc_rgba.rgb * alpha, is_premul && !direct_premul);
  return vec4<f32>(lit_out, enc_rgba.a);

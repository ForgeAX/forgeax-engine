#ifndef KERNEL_NO_VIEW_FOG
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    hdr = apply_view_fog(lit_air, in.world_pos, is_additive);
  }
#ifndef KERNEL_OPAQUE_SURFACE
  if (!skip_fog && is_transparent) {
    hdr = apply_volumetric_fog_3d(hdr, in.pos.xy, in.world_pos, is_additive);
  }
#endif
#endif
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
#ifdef KERNEL_HDR_ONLY_OUTPUT
  let direct_out = vec4<f32>(lit_safe, alpha);
  let lit_out = select(direct_out.rgb, direct_out.rgb * alpha, is_premul);
#else
  let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);
  let eff_direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, skip_direct_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(direct_premul_mask),
  );
  let direct_out = kernel_encode_direct_output_rgba(lit_safe, alpha, eff_direct_params, in.pos.xy);
  let direct_premul = u_view.direct_output_params.x >= 0.5 && (direct_premul_mask & 4u) != 0u;
  let lit_out = select(direct_out.rgb, direct_out.rgb * alpha, is_premul && !direct_premul);
#endif

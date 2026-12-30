
  let unlit_direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let unlit_skip_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (unlit_direct_flags & 8u) != 0u;
  let unlit_raw = base * select(u_view.camera_pos_exposure.w, 1.0, unlit_skip_tm);
#ifdef SKIP_TRANSPARENT_AERIAL
  let unlit_air = unlit_raw;
#elif FORCE_INLINE_FOG_AND_AERIAL
  var unlit_air = unlit_raw;
  if (!skip_fog) {
    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);
  }
#else
  var unlit_air = unlit_raw;
  if (is_transparent) {
    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);
  }
#endif
#ifdef UNFOGGED_OPAQUE
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || true;
#elif FORCE_INLINE_FOG_AND_AERIAL
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || false;
#else
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || ((u_view.view_flags.x & EXTERNAL_OPAQUE_FOG_FLAG) != 0u);
#endif
  var unlit_hdr = unlit_air;
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    unlit_hdr = apply_view_fog(unlit_air, in.world_pos, is_additive);
  }
  let unlit_direct_premul_mask = select(unlit_direct_flags, unlit_direct_flags & ~4u, is_transparent && !is_premul);
  let unlit_direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, unlit_skip_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(unlit_direct_premul_mask),
  );
  let unlit_direct = kernel_encode_direct_output_rgba(kernel_sanitize_signed_hdr(unlit_hdr), alpha, unlit_direct_params, in.pos.xy);
  let unlit_direct_premul = u_view.direct_output_params.x >= 0.5 && (unlit_direct_premul_mask & 4u) != 0u;
  let unlit_out = select(unlit_direct.rgb, unlit_direct.rgb * alpha, is_premul && !unlit_direct_premul);
  return vec4<f32>(unlit_out, unlit_direct.a);
}

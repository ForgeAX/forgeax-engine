
fn finalize_forward_output(
  hdr_raw: vec3<f32>,
  alpha_in: f32,
  world_pos: vec3<f32>,
  pixel_pos: vec2<f32>,
  mat_flags: u32,
  signed_hdr: bool,
) -> vec4<f32> {
#ifdef STD_OPAQUE_FORWARD_OUTPUT
  let is_transparent = false;
#else
  let is_transparent = (mat_flags & 1u) != 0u;
#endif
  let is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let eff_alpha = select(1.0, alpha_in, is_transparent || is_a2c || is_no_blending);
  let direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let skip_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (direct_flags & 8u) != 0u;
  let unscaled_hdr = select(hdr_raw, hdr_raw / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), skip_tm);
  var air = unscaled_hdr;
  if (is_transparent) {
    air = apply_transparent_aerial(unscaled_hdr, world_pos, is_additive);
  }
#ifdef STD_UNFOGGED_OPAQUE
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || true;
#else
  let external_opaque_fog = __FX_SIMPLE_VIEW__ || ((u_view.view_flags.x & STD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG) != 0u);
#endif
  var fogged = air;
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    fogged = apply_view_fog(air, world_pos, is_additive);
  }
  if (!skip_fog && is_transparent) {
    fogged = apply_volumetric_fog_3d(fogged, pixel_pos, world_pos, is_additive);
  }
  let safe_hdr = select(kernel_sanitize_hdr(fogged), kernel_sanitize_signed_hdr(fogged), signed_hdr);
  let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);
  let direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, skip_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(direct_premul_mask),
  );
  let encoded = kernel_encode_direct_output_rgba(safe_hdr, eff_alpha, direct_params, pixel_pos);
  let direct_premul = u_view.direct_output_params.x >= 0.5 && (direct_premul_mask & 4u) != 0u;
  let rgb_out = select(encoded.rgb, encoded.rgb * eff_alpha, is_premul && !direct_premul);
  return vec4<f32>(rgb_out, encoded.a);
}

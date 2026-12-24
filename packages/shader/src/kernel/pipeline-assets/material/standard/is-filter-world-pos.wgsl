
  let _tt_rad = thinSheetRadiance(direct_specular + indirect_specular, direct_diffuse + indirect_diffuse + emissive_out, thin_coating);
  let _tt_cov = saturate(alpha * thin_coverage);
  let _tt_out = thinSheetRadianceBlend(_tt_rad * u_view.camera_pos_exposure.w, _tt_cov, vec3<f32>(1.0), vec3<f32>(0.0));
  // `_tt_out` is already scaled by `_tt_cov`; pass alpha = 1.0 so hardware
  // `RENDER_STATE_ADDITIVE_BLEND` (src-alpha, one) adds `_tt_out` once instead of squaring coverage.
  return finalize_forward_output(_tt_out, 1.0, in.world_pos, in.pos.xy, mat_flags, false);
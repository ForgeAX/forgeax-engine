
  let _tt_rad = thinSheetRadiance(direct_specular + indirect_specular, direct_diffuse + indirect_diffuse + emissive_out, thin_coating);
  let _tt_cov = clamp(alpha * thin_coverage, 0.0, 1.0);
  let _tt_out = thinSheetRadianceBlend(_tt_rad * u_view.camera_pos_exposure.w, _tt_cov, vec3<f32>(1.0), vec3<f32>(0.0));
  return finalize_forward_output(_tt_out, _tt_cov, in.world_pos, in.pos.xy, mat_flags, false);
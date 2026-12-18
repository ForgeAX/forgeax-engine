
  let _tt_trans = thinSheetTransmission(thin_tint, thin_coating, ndotv, ior);
  let _tt_filter = thinSheetFilterBlend(_tt_trans, clamp(alpha * thin_coverage, 0.0, 1.0), vec3<f32>(1.0));
  return vec4<f32>(_tt_filter, clamp(alpha * thin_coverage, 0.0, 1.0));
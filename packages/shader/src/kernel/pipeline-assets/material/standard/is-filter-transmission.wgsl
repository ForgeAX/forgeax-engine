
  let _tt_trans = thinSheetTransmission(thin_tint, thin_coating, ndotv, ior);
  let _tt_filter = thinSheetFilterBlend(_tt_trans, saturate(alpha * thin_coverage), vec3<f32>(1.0));
  return vec4<f32>(_tt_filter, saturate(alpha * thin_coverage));
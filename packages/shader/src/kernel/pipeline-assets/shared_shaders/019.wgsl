fn kernel_sanitize_hdr(c: vec3<f32>) -> vec3<f32> {
  // Clamp to IEEE-754 f16 finite range (< 65504) and reject negative / NaN values
  // (WGSL NaN >= 0.0 is false, preventing rgba16float Inf/NaN fireflies).
  return select(vec3<f32>(0.0), min(c, vec3<f32>(65000.0)), c >= vec3<f32>(0.0));
}
fn kernel_sanitize_signed_hdr(c: vec3<f32>) -> vec3<f32> {
  // Preserve signed negative linear Rec.709 components for wide-gamut outputs (Display P3)
  // while rejecting NaN and clamping to IEEE-754 f16 finite range (< 65504).
  let is_num = (c >= vec3<f32>(0.0)) | (c < vec3<f32>(0.0));
  return select(vec3<f32>(0.0), clamp(c, vec3<f32>(-65000.0), vec3<f32>(65000.0)), is_num);
}
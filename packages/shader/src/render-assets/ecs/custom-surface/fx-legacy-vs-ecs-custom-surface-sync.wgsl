struct _FxLegacyVsOut {
  clip: vec4<f32>,
  uv: vec2<f32>,
};
fn _fx_legacy_vs(_fx_vs_pos: vec3<f32>, _fx_vs_normal: vec3<f32>, _fx_vs_uv: vec2<f32>) -> _FxLegacyVsOut {
LEGACY_VS_BODY
}

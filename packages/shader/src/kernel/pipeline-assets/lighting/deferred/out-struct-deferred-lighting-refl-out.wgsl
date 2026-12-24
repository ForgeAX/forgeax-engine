struct DeferredLightingReflOut {
  @location(0) color: vec4<f32>,
  @location(1) reflection_fallback: vec4<f32>,
  @location(2) specular_response: vec4<f32>,
};
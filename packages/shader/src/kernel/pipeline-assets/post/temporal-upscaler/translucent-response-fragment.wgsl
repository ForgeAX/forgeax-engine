
@vertex
fn temporal_upscaler_fullscreen(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let x = f32(i32(idx & 1u) * 4 - 1);
  let y = f32(i32(idx >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}
@fragment
fn temporal_upscaler_translucent_response_fragment(@builtin(position) pos: vec4<f32>) -> TemporalUpscalerTranslucentResponseOut {
  return evalTemporalUpscalerTranslucentResponse(vec2<i32>(pos.xy));
}

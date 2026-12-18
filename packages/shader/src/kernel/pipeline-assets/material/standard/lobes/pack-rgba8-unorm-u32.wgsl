fn pack_rgba8_unorm_u32(v: vec4<f32>) -> u32 {
  let b = vec4<u32>(round(clamp(v, vec4<f32>(0.0), vec4<f32>(1.0)) * 255.0));
  return (b.x & 255u) | ((b.y & 255u) << 8u) | ((b.z & 255u) << 16u) | ((b.w & 255u) << 24u);
}
struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,
  @location(4) context_packed: vec2<u32>,
  @location(5) receiver_packed: vec2<u32>,__FX_TPL_0__
};
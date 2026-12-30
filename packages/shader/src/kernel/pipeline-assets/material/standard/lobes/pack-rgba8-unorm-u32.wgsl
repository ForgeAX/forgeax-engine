#ifdef STD_GBUFFER_COMPACT
struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) gbuffer_a: u32,
  @location(2) gbuffer_b: u32,
  @location(3) gbuffer_c: u32,
  @location(4) gbuffer_d: u32,
#ifdef STD_GBUFFER_COMPACT_CHANNELS
  @location(5) receiver_channels: u32,
#endif
#ifdef STD_GBUFFER_WITH_TEMPORAL
#ifdef STD_GBUFFER_COMPACT_CHANNELS
  @location(6) temporal: vec4<f32>,
#else
  @location(5) temporal: vec4<f32>,
#endif
#endif
};
#else
fn pack_rgba8_unorm_u32(v: vec4<f32>) -> u32 {
  let b = vec4<u32>(round(saturate(v) * 255.0));
  return (b.x & 255u) | ((b.y & 255u) << 8u) | ((b.z & 255u) << 16u) | ((b.w & 255u) << 24u);
}
struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,
  @location(4) context_packed: vec2<u32>,
  @location(5) receiver_packed: vec2<u32>,
#ifdef STD_GBUFFER_WITH_TEMPORAL
  @location(6) temporal: vec4<f32>,
#endif
};
#endif

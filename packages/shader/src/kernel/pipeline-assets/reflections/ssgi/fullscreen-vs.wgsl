
struct SsgiVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SsgiVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return SsgiVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

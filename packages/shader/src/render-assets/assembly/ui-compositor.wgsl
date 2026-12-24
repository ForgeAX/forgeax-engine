
__FX_RTPL_0__
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) i: u32) -> Vertex {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return Vertex(vec4f(p * 2.0 - 1.0, 0.0, 1.0), vec2f(p.x, 1.0 - p.y));
}
@group(0) @binding(0) var picture: texture_2d<f32>;
fn pixel(input: Vertex) -> vec4f {
  return textureLoad(picture, vec2i(input.uv * vec2f(textureDimensions(picture))), 0);
}
@fragment fn srgb(input: Vertex) -> @location(0) vec4f { return pixel(input); }
@fragment fn display_p3(input: Vertex) -> @location(0) vec4f {
  let premultiplied = pixel(input);
  let color = premultiplied.rgb / max(premultiplied.a, 0.000001);
  let linear = select(pow((color + 0.055) / 1.055, vec3f(2.4)), color / 12.92, color <= vec3f(0.04045));
  let p3 = max(LINEAR_SRGB_TO_LINEAR_DISPLAY_P3 * linear, vec3f(0.0));
  let encoded = select(1.055 * pow(p3, vec3f(1.0 / 2.4)) - 0.055, 12.92 * p3, p3 <= vec3f(0.0031308));
  return vec4f(encoded * premultiplied.a, premultiplied.a);
}
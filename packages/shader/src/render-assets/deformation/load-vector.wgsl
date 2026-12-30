struct ControlNode { position: vec3f, normal: vec3f }
#ifdef DEFORM_PALETTE_TEXTURE
@group(0) @binding(DEFORM_PALETTE_BINDING) var palette: texture_2d<u32>;
fn loadVector(i: u32) -> vec3f {
  let width = textureDimensions(palette).x;
  return bitcast<vec4f>(textureLoad(palette, vec2i(i32(i % width), i32(i / width)), 0)).xyz;
}
fn loadNode(i: u32) -> ControlNode {
#ifdef DEFORM_VOLUME
  return ControlNode(loadVector(i), vec3f(0));
#else
  return ControlNode(loadVector(i * 2u), loadVector(i * 2u + 1u));
#endif
}
#else
@group(0) @binding(DEFORM_PALETTE_BINDING) var<storage, read> palette: array<f32>;
fn loadVector(i: u32) -> vec3f {
  return vec3f(palette[i], palette[i + 1u], palette[i + 2u]);
}
fn loadNode(i: u32) -> ControlNode {
#ifdef DEFORM_VOLUME
  return ControlNode(loadVector(i * 3u), vec3f(0));
#else
  return ControlNode(loadVector(i * 6u), loadVector(i * 6u + 3u));
#endif
}
#endif
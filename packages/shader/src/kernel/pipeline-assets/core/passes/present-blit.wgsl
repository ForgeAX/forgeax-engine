
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;

@fragment
fn fragment(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(picture, s_src, in.uv);
}

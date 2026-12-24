__FX_RTPL_0__
@group(0) @binding(0) var t_source: texture_2d<f32>;

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let last = vec2i(textureDimensions(t_source)) - vec2i(1);
  let base = vec2i(input.position.xy) * 2;
  return vec4f(cloud_shadow_filter(
    textureLoad(t_source, min(base, last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(1, 0), last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(0, 1), last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(1, 1), last), 0).xyz), 1.0);
}

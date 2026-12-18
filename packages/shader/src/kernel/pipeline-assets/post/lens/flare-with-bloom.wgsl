__FX_TPL_0__
@group(1) @binding(3) var bloom: texture_2d<f32>;
@fragment fn fs_bloom(input: Output) -> @location(0) vec4<f32> {
  let accumulated = textureLoad(bloom, vec2<i32>(input.position.xy), 0).rgb;
  let radiance = accumulated * params.control.z + ghost_radiance(input.uv);
  return vec4<f32>(min(radiance, vec3<f32>(65504.0)), 0.0);
}

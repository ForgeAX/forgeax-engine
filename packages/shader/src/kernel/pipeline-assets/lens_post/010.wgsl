__FX_TPL_0__
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  return vec4<f32>(min(ghost_radiance(input.uv), vec3<f32>(65504.0)), 0.0);
}

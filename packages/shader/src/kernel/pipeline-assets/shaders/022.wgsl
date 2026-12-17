
@group(0) @binding(0) var t_ui: texture_2d<f32>;
@group(0) @binding(1) var s_ui: sampler;
__FX_TPL_0__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(t_ui, s_ui, in.uv);
  let rgb = select(vec3<f32>(0.0), clamp(c.rgb / max(c.a, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)), c.a > 0.0001);
  return vec4<f32>(rgb, c.a);
}

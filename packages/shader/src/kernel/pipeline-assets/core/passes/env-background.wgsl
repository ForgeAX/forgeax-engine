
struct BgUniform {
  params: vec4<f32>,
  direct_params: vec4<f32>,
};
@group(0) @binding(0) var t_bg: texture_2d<f32>;
@group(0) @binding(1) var s_bg: sampler;
@group(0) @binding(2) var<uniform> u_bg: BgUniform;
__FX_TPL_0__
__FX_TPL_1__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let exp_scale = select(1.0, u_bg.direct_params.z, u_bg.direct_params.z > 0.0);
  let hdr = textureSample(t_bg, s_bg, in.uv).rgb * u_bg.params.x * exp_scale;
  return vec4<f32>(kernel_encode_direct_output_rgba(hdr, 1.0, u_bg.direct_params, in.pos.xy).rgb, 1.0);
}

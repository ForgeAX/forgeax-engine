
struct BloomHorizontalParams {
  level: f32,
  pad0: f32,
  pad1: f32,
  packed: f32,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_params: BloomHorizontalParams;
__FX_TPL_0__
__FX_TPL_1__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(1.0 / f32(textureDimensions(t_src).x), 0.0);
  let color = bloomGaussian(t_src, s_src, in.uv, step, u32(u_params.level + 0.5));
  return vec4<f32>(bloomAttachmentColor(color, u_params.packed > 0.5), 1.0);
}

@group(0) @binding(4) var<uniform> kernel: GaussianBloomKernel;
@fragment
fn fs_gaussian(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(1.0 / f32(textureDimensions(t_src).x), 0.0);
  return vec4<f32>(bloomWeightedSum(t_src, s_src, in.uv, step, kernel), 1.0);
}

// PostProcessDownsample.usf::DownsampleCommon, high quality four bilinear taps.
@fragment
fn fs_downsample_high(in: VsOut) -> @location(0) vec4<f32> {
  let step = 1.0 / vec2<f32>(textureDimensions(t_src));
  let flip = vec2<f32>(step.x, -step.y);
  let sum = textureSampleLevel(t_src, s_src, in.uv - step, 0.0).rgb
    + textureSampleLevel(t_src, s_src, in.uv + step, 0.0).rgb
    + textureSampleLevel(t_src, s_src, in.uv - flip, 0.0).rgb
    + textureSampleLevel(t_src, s_src, in.uv + flip, 0.0).rgb;
  return vec4<f32>(max(sum * 0.25, vec3<f32>(0.0)), 1.0);
}

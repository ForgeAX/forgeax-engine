
struct BloomVerticalParams {
  level: f32,
  weight: f32,
  coarserWeight: f32,
  packed: f32,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var t_coarser: texture_2d<f32>;
@group(0) @binding(2) var s_src: sampler;
@group(0) @binding(3) var<uniform> u_params: BloomVerticalParams;
__FX_TPL_0__
__FX_TPL_1__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(0.0, 1.0 / f32(textureDimensions(t_src).y));
  var color = bloomGaussian(t_src, s_src, in.uv, step, u32(u_params.level + 0.5)) * u_params.weight;
  if (u_params.coarserWeight > 0.0) {
    color += textureSampleLevel(t_coarser, s_src, in.uv, 0.0).rgb * u_params.coarserWeight;
  }
  return vec4<f32>(bloomAttachmentColor(color, u_params.packed > 0.5), 1.0);
}

@group(0) @binding(4) var<uniform> kernel: GaussianBloomKernel;
@fragment
fn fs_gaussian(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(0.0, 1.0 / f32(textureDimensions(t_src).y));
  var sum = bloomWeightedSum(t_src, s_src, in.uv, step, kernel) * kernel.tint;
  if (kernel.additive > 0.0) {
    sum += bloomBorder(t_coarser, s_src, in.uv);
  }
  return vec4<f32>(sum, 1.0);
}

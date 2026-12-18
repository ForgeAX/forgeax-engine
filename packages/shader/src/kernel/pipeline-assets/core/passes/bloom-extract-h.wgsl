
struct BloomUniform {
  // x = threshold, y = intensity, z = radius, w = packed (1.0 when target is rg11b10ufloat)
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
__FX_TPL_0__
__FX_TPL_1__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let texel = max(textureSampleLevel(t_src, s_src, in.uv, 0.0).rgb, vec3<f32>(0.0));
  let thresh = u_bloom.params.x;
  let packed = u_bloom.params.w > 0.5;
  if (thresh < 0.0) { return vec4<f32>(bloomAttachmentColor(texel, packed), 1.0); }
  let lum = min(dot(texel, vec3<f32>(0.2126, 0.7152, 0.0722)), 65504.0);
  let alpha = smoothstep(thresh, thresh + 0.01, lum);
  return vec4<f32>(bloomAttachmentColor(texel * alpha, packed), 1.0);
}

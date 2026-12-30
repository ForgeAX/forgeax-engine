struct FxaaUniform {
  inv_size: vec4<f32>, // x=1/w, y=1/h
};
@group(0) @binding(0) var t_ldr: texture_2d<f32>;
@group(0) @binding(1) var s_ldr: sampler;
@group(0) @binding(2) var<uniform> u_fxaa: FxaaUniform;

fn luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
}
@fragment
fn fs_final_fxaa(in: VsOut) -> @location(0) vec4<f32> {
  let px = u_fxaa.inv_size.xy;
  let center = textureSample(t_ldr, s_ldr, in.uv);
  let rgb_nw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, -px.y)).rgb;
  let rgb_ne = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, -px.y)).rgb;
  let rgb_sw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, px.y)).rgb;
  let rgb_se = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, px.y)).rgb;
  let l_m = luma(center.rgb);
  let l_nw = luma(rgb_nw);
  let l_ne = luma(rgb_ne);
  let l_sw = luma(rgb_sw);
  let l_se = luma(rgb_se);
  let l_min = min(l_m, min(min(l_nw, l_ne), min(l_sw, l_se)));
  let l_max = max(l_m, max(max(l_nw, l_ne), max(l_sw, l_se)));
  if (l_max - l_min < max(0.0312, l_max * 0.125)) {
    return center;
  }
  var dir = vec2<f32>(-((l_nw + l_ne) - (l_sw + l_se)), (l_nw + l_sw) - (l_ne + l_se));
  let dir_reduce = max((l_nw + l_ne + l_sw + l_se) * 0.03125, 0.0078125);
  let rcp_dir_min = 1.0 / (min(abs(dir.x), abs(dir.y)) + dir_reduce);
  dir = clamp(dir * rcp_dir_min, vec2<f32>(-8.0), vec2<f32>(8.0)) * px;
#ifdef KERNEL_FXAA_FIXED_MIP
  let rgba_a = 0.5 * (
    textureSampleLevel(t_ldr, s_ldr, in.uv + dir * (1.0 / 3.0 - 0.5), 0.0) +
    textureSampleLevel(t_ldr, s_ldr, in.uv + dir * (2.0 / 3.0 - 0.5), 0.0)
  );
  let rgba_b = rgba_a * 0.5 + 0.25 * (
    textureSampleLevel(t_ldr, s_ldr, in.uv + dir * -0.5, 0.0) +
    textureSampleLevel(t_ldr, s_ldr, in.uv + dir * 0.5, 0.0)
  );
#else
  let rgba_a = 0.5 * (
    textureSample(t_ldr, s_ldr, in.uv + dir * (1.0 / 3.0 - 0.5)) +
    textureSample(t_ldr, s_ldr, in.uv + dir * (2.0 / 3.0 - 0.5))
  );
  let rgba_b = rgba_a * 0.5 + 0.25 * (
    textureSample(t_ldr, s_ldr, in.uv + dir * -0.5) +
    textureSample(t_ldr, s_ldr, in.uv + dir * 0.5)
  );
#endif
  let l_b = luma(rgba_b.rgb);
  let blended = select(rgba_b.rgb, rgba_a.rgb, l_b < l_min || l_b > l_max);
  return vec4<f32>(blended, center.a);
}
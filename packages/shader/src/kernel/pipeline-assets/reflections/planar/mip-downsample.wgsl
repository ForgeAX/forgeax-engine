
struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  var out: VsOut;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_linear: sampler;

fn sample_planar_tap(uv: vec2<f32>) -> vec4<f32> {
  let s = textureSampleLevel(t_src, s_linear, saturate(uv), 0.0);
  let a = select(0.0, saturate(s.a), s.a == s.a);
  let finite_rgb = select(
    vec3<f32>(0.0),
    clamp(s.rgb, vec3<f32>(0.0), vec3<f32>(65504.0)),
    all(s.rgb == s.rgb),
  );
  // Premultiplied validity gate: invalid (alpha == 0) below-horizon pixels carry zero RGB weight
  // so they cannot bleed black into valid sky/geometry across prefilter mip levels.
  return vec4<f32>(select(vec3<f32>(0.0), finite_rgb, a > 1e-4), a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  // Alpha-weighted 13-tap Jimenez (2014) anti-aliasing Gaussian/tent downsample kernel for
  // glossy planar reflection prefilter mip chains (pure raster, WebGPU + WebGL2).
  // Inputs are premultiplied `(radiance * validMask, validMask)`: averaging premultiplied
  // radiance with invalid taps gated out preserves exact alpha-weighted valid radiance
  // (`sum(w_i * a_i * L_i) / sum(w_i * a_i) * a_out == sum(w_i * premul_i)`) and smooth
  // `a_out` coverage for `env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a)`.
  let dims = max(vec2<f32>(textureDimensions(t_src, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims;
  let uv = in.uv;
  let c  = sample_planar_tap(uv);
  let d0 = sample_planar_tap(uv + texel * vec2<f32>(-1.0, -1.0));
  let d1 = sample_planar_tap(uv + texel * vec2<f32>( 1.0, -1.0));
  let d2 = sample_planar_tap(uv + texel * vec2<f32>(-1.0,  1.0));
  let d3 = sample_planar_tap(uv + texel * vec2<f32>( 1.0,  1.0));
  let o0 = sample_planar_tap(uv + texel * vec2<f32>(-2.0, -2.0));
  let o1 = sample_planar_tap(uv + texel * vec2<f32>( 0.0, -2.0));
  let o2 = sample_planar_tap(uv + texel * vec2<f32>( 2.0, -2.0));
  let o3 = sample_planar_tap(uv + texel * vec2<f32>(-2.0,  0.0));
  let o4 = sample_planar_tap(uv + texel * vec2<f32>( 2.0,  0.0));
  let o5 = sample_planar_tap(uv + texel * vec2<f32>(-2.0,  2.0));
  let o6 = sample_planar_tap(uv + texel * vec2<f32>( 0.0,  2.0));
  let o7 = sample_planar_tap(uv + texel * vec2<f32>( 2.0,  2.0));
  let sum =
    c * 0.125 +
    (d0 + d1 + d2 + d3) * 0.125 +
    (o1 + o3 + o4 + o6) * 0.0625 +
    (o0 + o2 + o5 + o7) * 0.03125;
  let out_a = saturate(sum.a);
  if (out_a <= 1e-4) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  return vec4<f32>(max(sum.rgb, vec3<f32>(0.0)), out_a);
}

// Pure-raster 13-tap overlapping bilinear Gaussian/tent downsample kernel for
// linear HDR transmission backdrop mip pyramids (WebGPU + WebGL2 compatible,
// zero compute or storage dependencies, finite-safe across bright specular highlights).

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

fn sample_backdrop_tap(uv: vec2<f32>) -> vec4<f32> {
  let s = textureSampleLevel(t_src, s_linear, saturate(uv), 0.0);
  let finite_rgb = select(
    vec3<f32>(0.0),
    clamp(s.rgb, vec3<f32>(0.0), vec3<f32>(65504.0)),
    all(s.rgb == s.rgb),
  );
  let finite_a = select(1.0, saturate(s.a), s.a == s.a);
  return vec4<f32>(finite_rgb, finite_a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = max(vec2<f32>(textureDimensions(t_src, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims;
  let uv = in.uv;
  let c  = sample_backdrop_tap(uv);
  let d0 = sample_backdrop_tap(uv + texel * vec2<f32>(-1.0, -1.0));
  let d1 = sample_backdrop_tap(uv + texel * vec2<f32>( 1.0, -1.0));
  let d2 = sample_backdrop_tap(uv + texel * vec2<f32>(-1.0,  1.0));
  let d3 = sample_backdrop_tap(uv + texel * vec2<f32>( 1.0,  1.0));
  let o0 = sample_backdrop_tap(uv + texel * vec2<f32>(-2.0, -2.0));
  let o1 = sample_backdrop_tap(uv + texel * vec2<f32>( 0.0, -2.0));
  let o2 = sample_backdrop_tap(uv + texel * vec2<f32>( 2.0, -2.0));
  let o3 = sample_backdrop_tap(uv + texel * vec2<f32>(-2.0,  0.0));
  let o4 = sample_backdrop_tap(uv + texel * vec2<f32>( 2.0,  0.0));
  let o5 = sample_backdrop_tap(uv + texel * vec2<f32>(-2.0,  2.0));
  let o6 = sample_backdrop_tap(uv + texel * vec2<f32>( 0.0,  2.0));
  let o7 = sample_backdrop_tap(uv + texel * vec2<f32>( 2.0,  2.0));
  return c * 0.125 +
    (d0 + d1 + d2 + d3) * 0.125 +
    (o1 + o3 + o4 + o6) * 0.0625 +
    (o0 + o2 + o5 + o7) * 0.03125;
}

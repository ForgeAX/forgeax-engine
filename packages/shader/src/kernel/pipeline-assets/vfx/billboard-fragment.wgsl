
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let d = length(in.uv * 2.0 - vec2<f32>(1.0));
  if (d > 1.0) {
    discard;
  }
  let soft = 1.0 - smoothstep(0.6, 1.0, d);
  let alpha = clamp(in.color.a * soft, 0.0, 1.0);
  if (alpha < 0.004) {
    discard;
  }
  return vec4<f32>(in.color.rgb * alpha, alpha);
}

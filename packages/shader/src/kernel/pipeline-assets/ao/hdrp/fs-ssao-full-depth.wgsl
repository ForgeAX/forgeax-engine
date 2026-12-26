__FX_TPL_0__
fn screenSsaoResolvedDepth(in: SsaoVsOut, surface: vec4f, valid: bool) -> f32 {
  return screenSsaoFinish(in, surface, screenSsaoVisibility(in, surface, false), valid);
}

@fragment
fn fs_ssao_full_depth(in: SsaoVsOut) -> @location(0) f32 {
  let pixel = vec2i(in.position.xy);
  let depth = textureLoad(hdr_depth, pixel, 0);
  let surface = screenSsaoDepthData(pixel, depth);
  let ray = SsaoVsOut(in.position, (vec2f(pixel) + 0.5) / vec2f(textureDimensions(hdr_depth)));
  return screenSsaoResolvedDepth(ray, surface, depth > 0.0);
}

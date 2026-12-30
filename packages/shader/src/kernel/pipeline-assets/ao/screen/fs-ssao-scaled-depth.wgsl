// R stores visibility. GBA keep the upper 24 bits of positive view distance,
// so a single fetch per corner also supplies the depth for bilateral weights.
@fragment
fn fs_ssao_scaled_depth(in: SsaoVsOut) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(hdr_depth));
  let px = clamp(vec2i(in.uv * vec2f(size)), vec2i(0), size - 1);
  let depth = textureLoad(hdr_depth, px, 0);
  let surface = screenSsaoDepthData(px, depth);
  // Visibility must reconstruct the same ray as the selected full-resolution depth.
  // Keep the noise and quad filter on the evaluation grid.
  let ray = SsaoVsOut(in.position, (vec2f(px) + 0.5) / vec2f(size));
  let ao = screenSsaoResolvedDepth(ray, surface, depth > 0.0);
  let distance = select(0.0, max(surface.w, 0.0), depth > 0.0);
  let bytes = (vec3u(bitcast<u32>(distance)) >> vec3u(8u, 16u, 24u)) & vec3u(255u);
  return vec4f(ao, vec3f(bytes) / 255.0);
}

// DownsampleDepthPixelShader.usf:50-103. Reverse Z, clamped 2x2 footprints even
// at odd extents. Both reduction levels share the same min and max operation.
fn cloud_depth_range(pos: vec2i) -> vec2f {
  let last = vec2i(textureDimensions(cloud_depth_input)) - 1;
  let base = pos * 2;
  let a = cloud_read_depth(min(base, last));
  let b = cloud_read_depth(min(base + vec2i(0, 1), last));
  let c = cloud_read_depth(min(base + vec2i(1, 1), last));
  let d = cloud_read_depth(min(base + vec2i(1, 0), last));
  return vec2f(min(min(a.x, b.x), min(c.x, d.x)), max(max(a.y, b.y), max(c.y, d.y)));
}

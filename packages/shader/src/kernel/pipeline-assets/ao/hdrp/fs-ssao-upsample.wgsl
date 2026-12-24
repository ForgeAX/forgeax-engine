@group(0) @binding(0) var<uniform> screenSsao: ScreenSsaoUniform;
@group(0) @binding(1) var hdr_depth: texture_depth_2d;
@group(0) @binding(2) var scaledAo: texture_2d<f32>;

fn ssaoCorner(pixel: vec2i, last: vec2i) -> vec2f {
  let tap = textureLoad(scaledAo, clamp(pixel, vec2i(0), last), 0);
  let bytes = vec3u(round(tap.gba * 255.0));
  let bits = (bytes.x << 8u) | (bytes.y << 16u) | (bytes.z << 24u);
  return vec2f(tap.r, bitcast<f32>(bits));
}

@fragment
fn fs_ssao_upsample(in: SsaoVsOut) -> @location(0) f32 {
  let size = vec2i(textureDimensions(scaledAo));
  let origin = in.uv * vec2f(size) - 0.5;
  let base = vec2i(floor(origin));
  let f = fract(origin);
  let a = ssaoCorner(base, size - 1);
  let b = ssaoCorner(base + vec2i(1, 0), size - 1);
  let c = ssaoCorner(base + vec2i(0, 1), size - 1);
  let d = ssaoCorner(base + vec2i(1, 1), size - 1);
  var weights = vec4f(1.0 - f.x, f.x, 1.0 - f.x, f.x) * vec4f(1.0 - f.y, 1.0 - f.y, f.y, f.y);
  let near = min(min(a.y, b.y), min(c.y, d.y));
  let far = max(max(a.y, b.y), max(c.y, d.y));
  // UE mobile four-tap mode keeps bilinear weights on a smooth depth footprint.
  if (far > near * 1.02) {
    let depth = textureLoad(hdr_depth, vec2i(in.position.xy), 0);
    if (depth <= 0.0) { return 1.0; }
    let center = -screenSsaoPosition(in.uv, depth).z;
    let depths = vec4f(a.y, b.y, c.y, d.y);
    weights /= abs(depths - vec4f(center)) + 0.0001;
  }
  return dot(weights, vec4f(a.x, b.x, c.x, d.x)) / dot(weights, vec4f(1.0));
}

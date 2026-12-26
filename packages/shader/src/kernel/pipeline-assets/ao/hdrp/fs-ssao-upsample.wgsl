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
  let last = size - vec2i(1);
  let depth = textureLoad(hdr_depth, vec2i(in.position.xy), 0);
  if (depth <= 0.0) { return 1.0; }
  let centerZ = -screenSsaoPosition(in.uv, depth).z;
  let depthTol = max(centerZ * 0.04, 0.02);
  let pos = in.uv * vec2f(size);
  let base = vec2i(floor(pos));
  let f = fract(pos);
  // 5-tap weights [1-f, 1, 1, 1, f] have constant sum 4, exact centroid (base + f),
  // and exact DFT zeros at both period 4 (4x4 Bayer rotation) and period 2.
  var wx = array<f32, 5>(1.0 - f.x, 1.0, 1.0, 1.0, f.x);
  var wy = array<f32, 5>(1.0 - f.y, 1.0, 1.0, 1.0, f.y);
  var sum = 0.0;
  var weightSum = 0.0;
  for (var dy = -2; dy <= 2; dy = dy + 1) {
    let sy = wy[dy + 2];
    for (var dx = -2; dx <= 2; dx = dx + 1) {
      let tap = ssaoCorner(base + vec2i(dx, dy), last);
      let dz = abs(tap.y - centerZ);
      let wDepth = exp(-dz / depthTol);
      let w = wx[dx + 2] * sy * wDepth;
      sum += tap.x * w;
      weightSum += w;
    }
  }
  if (weightSum <= 1e-6) {
    return ssaoCorner(base, last).x;
  }
  return sum / weightSum;
}

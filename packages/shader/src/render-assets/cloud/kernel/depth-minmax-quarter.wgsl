
@group(0) @binding(1) var halfRange: texture_2d<f32>;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn source_pixel(base: vec2i, tap: i32, last: vec2i) -> vec2i {
  return min(base + vec2i(tap % 2, tap / 2), last);
}

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = vec2i(textureDimensions(halfRange, 0)) - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
    let z = textureLoad(halfRange, source_pixel(base, tap, last), 0).rg;
    farZ = min(farZ, z.r);
    nearZ = max(nearZ, z.g);
  }
  return vec2f(farZ, nearZ);
}

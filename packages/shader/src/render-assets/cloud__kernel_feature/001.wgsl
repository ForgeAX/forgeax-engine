
@group(0) @binding(0) var opaqueDepth: __FX_RTPL_0__;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn source_pixel(base: vec2i, tap: i32, last: vec2i) -> vec2i {
  return min(base + vec2i(tap % 2, tap / 2), last);
}

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = __FX_RTPL_1__ - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
__FX_RTPL_2__
  }
  return vec2f(farZ, nearZ);
}


@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
fn covered(target_px: vec2<i32>, target_size: vec2<i32>, source_size: vec2<i32>) -> vec4<i32> {
  let lo = (target_px * source_size) / target_size;
  let hi = min(((target_px + vec2<i32>(1)) * source_size + target_size - vec2<i32>(1)) / target_size,
    source_size) - vec2<i32>(1);
  return vec4<i32>(lo, max(lo, hi));
}
struct Target { size: vec4<f32> };
@group(0) @binding(0) var<uniform> u_target: Target;

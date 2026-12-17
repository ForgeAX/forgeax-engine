// Weighted Blended OIT fullscreen composite pass.
// Composed directly with `OIT_WEIGHT_BIAS` and `OIT_STORAGE_SCALE` from
// `packages/shader/src/oit.wgsl`. Blends in-place over scene color via
// hardware straight-alpha over blending (`src-alpha`, `one-minus-src-alpha`).

@group(0) @binding(0) var oitAccum : texture_2d<f32>;
@group(0) @binding(1) var oitWeight : texture_2d<f32>;

@vertex
fn vs_oit_composite(@builtin(vertex_index) index : u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_oit_composite(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let dim = vec2<i32>(textureDimensions(oitAccum));
  let pixel = clamp(vec2<i32>(position.xy), vec2<i32>(0), dim - vec2<i32>(1));
  let accum = textureLoad(oitAccum, pixel, 0);
  let revealage = clamp(accum.a, 0.0, 1.0);
  if (revealage >= 1.0) {
    discard;
  }
  let weight = textureLoad(oitWeight, pixel, 0).r;
  return vec4<f32>(accum.rgb / max(weight, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE), 1.0 - revealage);
}

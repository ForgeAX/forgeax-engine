
@group(0) @binding(0) var<storage, read> generatorVolume: array<u32>;
@group(0) @binding(1) var<uniform> sliceInfo: vec4<u32>;

@vertex
fn vs_unpack(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_unpack(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let x = u32(pos.x);
  let y = u32(pos.y);
  let width = sliceInfo.x;
  let height = sliceInfo.y;
  let z = sliceInfo.z;
  let wordsPerRow = sliceInfo.w;
  if (x >= width || y >= height) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let word = generatorVolume[(z * height + y) * wordsPerRow + x];
  let r = f32(word & 0xffu) / 255.0;
  let g = f32((word >> 8u) & 0xffu) / 255.0;
  let b = f32((word >> 16u) & 0xffu) / 255.0;
  let a = f32((word >> 24u) & 0xffu) / 255.0;
  return vec4<f32>(r, g, b, a);
}

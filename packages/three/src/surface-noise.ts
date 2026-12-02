/** Scalar MaterialX Perlin noise used by Three r187, shared by cooked and direct Surface paths. */
export const materialXPerlinWgsl = /* wgsl */ `
fn threeSurfaceRotate(value: u32, count: u32) -> u32 {
  return (value << count) | (value >> (32u - count));
}
fn threeSurfaceHash(initial: vec3<u32>) -> u32 {
  var a = initial.x;
  var b = initial.y;
  var c = initial.z;
  c = (c ^ b) - threeSurfaceRotate(b, 14u);
  a = (a ^ c) - threeSurfaceRotate(c, 11u);
  b = (b ^ a) - threeSurfaceRotate(a, 25u);
  c = (c ^ b) - threeSurfaceRotate(b, 16u);
  a = (a ^ c) - threeSurfaceRotate(c, 4u);
  b = (b ^ a) - threeSurfaceRotate(a, 14u);
  return (c ^ b) - threeSurfaceRotate(b, 24u);
}
fn threeSurfaceGradient2(cell: vec2<i32>, delta: vec2<f32>) -> f32 {
  let h = threeSurfaceHash(vec3<u32>(vec2<u32>(cell), 0u) + vec3<u32>(0xdeadbeefu + 8u + 13u)) & 7u;
  let u = select(delta.y, delta.x, h < 4u);
  let v = 2.0 * select(delta.x, delta.y, h < 4u);
  return select(u, -u, (h & 1u) != 0u) + select(v, -v, (h & 2u) != 0u);
}
fn threeSurfaceGradient3(cell: vec3<i32>, delta: vec3<f32>) -> f32 {
  let h = threeSurfaceHash(vec3<u32>(cell) + vec3<u32>(0xdeadbeefu + 12u + 13u)) & 15u;
  let u = select(delta.y, delta.x, h < 8u);
  let v = select(select(delta.z, delta.x, h == 12u || h == 14u), delta.y, h < 4u);
  return select(u, -u, (h & 1u) != 0u) + select(v, -v, (h & 2u) != 0u);
}
fn threeSurfaceFade(t: f32) -> f32 {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}
fn threeSurfacePerlin2(p: vec2<f32>) -> f32 {
  let cell = vec2<i32>(floor(p));
  let f = fract(p);
  let u = threeSurfaceFade(f.x);
  let v = threeSurfaceFade(f.y);
  let x = vec2<i32>(1, 0);
  let y = vec2<i32>(0, 1);
  let a = mix(threeSurfaceGradient2(cell, f), threeSurfaceGradient2(cell + x, f - vec2<f32>(x)), u);
  let b = mix(threeSurfaceGradient2(cell + y, f - vec2<f32>(y)), threeSurfaceGradient2(cell + x + y, f - vec2<f32>(x + y)), u);
  return 0.6616 * mix(a, b, v);
}
fn threeSurfacePerlin3Layer(cell: vec3<i32>, f: vec3<f32>, u: f32, v: f32) -> f32 {
  let x = vec3<i32>(1, 0, 0);
  let y = vec3<i32>(0, 1, 0);
  let a = mix(threeSurfaceGradient3(cell, f), threeSurfaceGradient3(cell + x, f - vec3<f32>(x)), u);
  let b = mix(threeSurfaceGradient3(cell + y, f - vec3<f32>(y)), threeSurfaceGradient3(cell + x + y, f - vec3<f32>(x + y)), u);
  return mix(a, b, v);
}
fn threeSurfacePerlin3(p: vec3<f32>) -> f32 {
  let cell = vec3<i32>(floor(p));
  let f = fract(p);
  let u = threeSurfaceFade(f.x);
  let v = threeSurfaceFade(f.y);
  let w = threeSurfaceFade(f.z);
  let z = vec3<i32>(0, 0, 1);
  return 0.9820 * mix(threeSurfacePerlin3Layer(cell, f, u, v), threeSurfacePerlin3Layer(cell + z, f - vec3<f32>(z), u, v), w);
}
`;

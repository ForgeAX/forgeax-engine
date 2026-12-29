// Seamless periodic `textureLoad` helpers for GPU texture-generator raster passes.

fn procWrapTexel(p : vec2<i32>, size : vec2<i32>) -> vec2<i32> {
  return ((p % size) + size) % size;
}

fn procLoadWrap(tex : texture_2d<f32>, p : vec2<i32>, size : vec2<i32>) -> vec4<f32> {
  return textureLoad(tex, procWrapTexel(p, size), 0);
}

fn procSampleWrap(tex : texture_2d<f32>, uv : vec2<f32>) -> vec4<f32> {
  let size = vec2<i32>(textureDimensions(tex, 0));
  let fsize = vec2<f32>(size);
  let p = fract(uv) * fsize - vec2<f32>(0.5);
  let i0 = vec2<i32>(floor(p));
  let f = fract(p);
  let c00 = procLoadWrap(tex, i0 + vec2<i32>(0, 0), size);
  let c10 = procLoadWrap(tex, i0 + vec2<i32>(1, 0), size);
  let c01 = procLoadWrap(tex, i0 + vec2<i32>(0, 1), size);
  let c11 = procLoadWrap(tex, i0 + vec2<i32>(1, 1), size);
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}

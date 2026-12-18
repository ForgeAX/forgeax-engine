#define_import_path volumetric_clouds::cloud_noise_common

fn hash3u(p: vec3<u32>, seed: u32) -> vec3<u32> {
  var v = p * vec3<u32>(1664525u, 1013904223u, 2246822519u)
    + vec3<u32>(seed, seed * 747796405u + 2891336453u, seed * 277803737u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> vec3<u32>(16u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

fn hash3f(p: vec3<u32>, seed: u32) -> vec3<f32> {
  return vec3<f32>(hash3u(p, seed) & vec3<u32>(0x00ffffffu)) / f32(0x01000000u);
}

fn hash2f(p: vec2<u32>, seed: u32) -> vec2<f32> {
  return hash3f(vec3<u32>(p, 0u), seed).xy;
}

fn fade2(t: vec2<f32>) -> vec2<f32> {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn fade3(t: vec3<f32>) -> vec3<f32> {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn wrap_i32(x: i32, period: i32) -> u32 {
  let m = x % period;
  return u32(select(m, m + period, m < 0));
}

fn grad2(cell: vec2<u32>, seed: u32) -> vec2<f32> {
  let a = hash2f(cell, seed).x * 6.28318530718;
  return vec2<f32>(cos(a), sin(a));
}

fn perlin2_periodic_xy(uv: vec2<f32>, px: i32, py: i32, seed: u32) -> f32 {
  let p = uv * vec2<f32>(f32(px), f32(py));
  let i0 = vec2<i32>(floor(p));
  let f = fract(p);
  let u = fade2(f);

  let x0 = wrap_i32(i0.x, px);
  let x1 = wrap_i32(i0.x + 1, px);
  let y0 = wrap_i32(i0.y, py);
  let y1 = wrap_i32(i0.y + 1, py);

  let d00 = dot(grad2(vec2<u32>(x0, y0), seed), f - vec2<f32>(0.0, 0.0));
  let d10 = dot(grad2(vec2<u32>(x1, y0), seed), f - vec2<f32>(1.0, 0.0));
  let d01 = dot(grad2(vec2<u32>(x0, y1), seed), f - vec2<f32>(0.0, 1.0));
  let d11 = dot(grad2(vec2<u32>(x1, y1), seed), f - vec2<f32>(1.0, 1.0));

  return mix(mix(d00, d10, u.x), mix(d01, d11, u.x), u.y);
}

fn perlin2_periodic(uv: vec2<f32>, period: i32, seed: u32) -> f32 {
  return perlin2_periodic_xy(uv, period, period, seed);
}

fn worley2_periodic(uv: vec2<f32>, period: i32, seed: u32) -> f32 {
  let p = uv * f32(period);
  let base = vec2<i32>(floor(p));
  let f = fract(p);
  var min_d2 = 8.0;
  for (var dy = -1; dy <= 1; dy += 1) {
    for (var dx = -1; dx <= 1; dx += 1) {
      let c = vec2<u32>(wrap_i32(base.x + dx, period), wrap_i32(base.y + dy, period));
      let jitter = hash2f(c, seed);
      let diff = vec2<f32>(f32(dx), f32(dy)) + jitter - f;
      min_d2 = min(min_d2, dot(diff, diff));
    }
  }
  return clamp(1.0 - sqrt(min_d2), 0.0, 1.0);
}

fn grad3(cell: vec3<u32>, seed: u32) -> vec3<f32> {
  let h = hash3f(cell, seed);
  let z = h.x * 2.0 - 1.0;
  let a = h.y * 6.28318530718;
  let r = sqrt(max(0.0, 1.0 - z * z));
  return vec3<f32>(r * cos(a), r * sin(a), z);
}

fn perlin3_periodic(uvw: vec3<f32>, period: i32, seed: u32) -> f32 {
  let p = uvw * f32(period);
  let i0 = vec3<i32>(floor(p));
  let f = fract(p);
  let u = fade3(f);

  let x0 = wrap_i32(i0.x, period);
  let x1 = wrap_i32(i0.x + 1, period);
  let y0 = wrap_i32(i0.y, period);
  let y1 = wrap_i32(i0.y + 1, period);
  let z0 = wrap_i32(i0.z, period);
  let z1 = wrap_i32(i0.z + 1, period);

  let c000 = dot(grad3(vec3<u32>(x0, y0, z0), seed), f - vec3<f32>(0.0, 0.0, 0.0));
  let c100 = dot(grad3(vec3<u32>(x1, y0, z0), seed), f - vec3<f32>(1.0, 0.0, 0.0));
  let c010 = dot(grad3(vec3<u32>(x0, y1, z0), seed), f - vec3<f32>(0.0, 1.0, 0.0));
  let c110 = dot(grad3(vec3<u32>(x1, y1, z0), seed), f - vec3<f32>(1.0, 1.0, 0.0));
  let c001 = dot(grad3(vec3<u32>(x0, y0, z1), seed), f - vec3<f32>(0.0, 0.0, 1.0));
  let c101 = dot(grad3(vec3<u32>(x1, y0, z1), seed), f - vec3<f32>(1.0, 0.0, 1.0));
  let c011 = dot(grad3(vec3<u32>(x0, y1, z1), seed), f - vec3<f32>(0.0, 1.0, 1.0));
  let c111 = dot(grad3(vec3<u32>(x1, y1, z1), seed), f - vec3<f32>(1.0, 1.0, 1.0));

  let x00 = mix(c000, c100, u.x);
  let x10 = mix(c010, c110, u.x);
  let x01 = mix(c001, c101, u.x);
  let x11 = mix(c011, c111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn worley3_periodic(uvw: vec3<f32>, period: i32, seed: u32) -> f32 {
  let p = uvw * f32(period);
  let base = vec3<i32>(floor(p));
  let f = fract(p);
  var min_d2 = 8.0;
  for (var dz = -1; dz <= 1; dz += 1) {
    let cz = wrap_i32(base.z + dz, period);
    for (var dy = -1; dy <= 1; dy += 1) {
      let cy = wrap_i32(base.y + dy, period);
      for (var dx = -1; dx <= 1; dx += 1) {
        let cx = wrap_i32(base.x + dx, period);
        let jitter = hash3f(vec3<u32>(cx, cy, cz), seed);
        let diff = vec3<f32>(f32(dx), f32(dy), f32(dz)) + jitter - f;
        min_d2 = min(min_d2, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - sqrt(min_d2), 0.0, 1.0);
}

fn smooth_ridge(v: f32, sharpness: f32) -> f32 {
  return clamp(1.0 - sqrt(v * v * sharpness * sharpness + 0.018), 0.0, 1.0);
}

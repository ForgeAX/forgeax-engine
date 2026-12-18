struct Spectrum {
  a: vec4<f32>, // x = N, y = domain length m, z = gravity, w = Phillips amplitude
  b: vec4<f32>, // xy = wind direction (x, z), z = wind speed, w = wind alignment
  c: vec4<f32>, // x = noise texture bound, y = seed
};
@group(0) @binding(0) var<uniform> u: Spectrum;
@group(0) @binding(1) var t_noise: texture_2d<f32>;
@group(0) @binding(2) var out_spectrum: texture_storage_2d<rgba32float, write>;

fn ocean_hash(v: vec3<u32>) -> u32 {
  var h = v.x * 747796405u + v.y * 2891336453u + v.z * 277803737u + 1u;
  h = (h ^ (h >> 16u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return h ^ (h >> 16u);
}

// Two uniform numbers in (0, 1] for a texel.
fn ocean_uniform(p: vec2<i32>) -> vec2<f32> {
  if (u.c.x > 0.5) {
    let dims = vec2<i32>(textureDimensions(t_noise, 0));
    let s = textureLoad(t_noise, ((p % dims) + dims) % dims, 0);
    return clamp(s.rg, vec2<f32>(1e-6), vec2<f32>(1.0));
  }
  let seed = u32(u.c.y);
  let a = ocean_hash(vec3<u32>(u32(p.x), u32(p.y), seed));
  let b = ocean_hash(vec3<u32>(u32(p.x), u32(p.y), seed + 7919u));
  return (vec2<f32>(f32(a >> 8u), f32(b >> 8u)) + vec2<f32>(1.0)) / 16777216.0;
}

fn ocean_gaussian(p: vec2<i32>) -> vec2<f32> {
  let v = ocean_uniform(p);
  let radius = sqrt(-2.0 * log(v.x));
  let angle = 6.283185307 * v.y;
  return radius * vec2<f32>(cos(angle), sin(angle));
}

fn ocean_h0(index: vec2<i32>, texel: vec2<i32>) -> vec2<f32> {
  let k = 6.283185307 * vec2<f32>(index) / u.a.y;
  let len = length(k);
  if (len < 1e-6) {
    return vec2<f32>(0.0);
  }
  let facing = max(dot(k / len, u.b.xy), 0.0);
  if (facing <= 0.0) {
    return vec2<f32>(0.0);
  }
  let reach = u.b.z * u.b.z / max(u.a.z, 1e-6);
  let directional = select(1.0, pow(facing, 2.0 * u.b.w), u.b.w > 0.0);
  let phillips =
    u.a.w * exp(-1.0 / (len * reach * len * reach)) / (len * len * len * len) * directional;
  return sqrt(max(phillips, 0.0) * 0.5) * ocean_gaussian(texel);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let index = p - vec2<i32>(n / 2);
  let mirror = (vec2<i32>(n) - p) % vec2<i32>(n);
  textureStore(out_spectrum, p, vec4<f32>(ocean_h0(index, p), ocean_h0(-index, mirror)));
}

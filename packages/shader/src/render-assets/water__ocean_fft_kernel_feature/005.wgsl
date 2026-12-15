
struct Stage {
  a: vec4<f32>, // x = N, y = log2 N, z = stage within its direction, w = 0 horizontal, 1 vertical
  b: vec4<f32>, // x = how the first stage loads (see ocean_load), y = domain length m, z = gravity, w = time s
  c: vec4<f32>, // x = displacement scale, y = absorbing band width in cells, z = its damping times dt
};
@group(0) @binding(0) var<uniform> u: Stage;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var t_spectrum: texture_2d<f32>;
@group(0) @binding(3) var out_stage: texture_storage_2d<rgba32float, write>;

fn ocean_mul(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

// Height in xy and Dx + i Dz in zw at a spectrum texel, at the frame's time.
fn ocean_evolved(p: vec2<i32>) -> vec4<f32> {
  let n = i32(u.a.x);
  let k = 6.283185307 * vec2<f32>(p - vec2<i32>(n / 2)) / u.b.y;
  let len = length(k);
  if (len < 1e-6) {
    return vec4<f32>(0.0);
  }
  let s = textureLoad(t_spectrum, p, 0);
  var h = s.xy;
  if (u.b.x < 1.5) {
    let phase = sqrt(u.b.z * len) * u.b.w;
    let turn = vec2<f32>(cos(phase), sin(phase));
    h = ocean_mul(s.xy, turn) + ocean_mul(vec2<f32>(s.z, -s.w), vec2<f32>(turn.x, -turn.y));
  }
  // D = -i k^ h per axis; the two real fields are packed as Dx + i Dz.
  let dir = k / len * u.c.x;
  let dx = dir.x * vec2<f32>(h.y, -h.x);
  let dz = dir.y * vec2<f32>(h.y, -h.x);
  return vec4<f32>(h, dx.x - dz.y, dx.y + dz.x);
}

// What a step keeps of a cell: 1 inside, falling to exp(-damping dt) at the domain edge.
fn ocean_absorb(p: vec2<i32>) -> f32 {
  let at = vec2<f32>(p) + vec2<f32>(0.5);
  let edge = min(min(at.x, u.a.x - at.x), min(at.y, u.a.x - at.y));
  let depth = clamp(1.0 - edge / max(u.c.y, 1e-6), 0.0, 1.0);
  return exp(-u.c.z * depth * depth);
}

// b.x: 0 a stage's own input; 1 the wind spectrum at the frame's time; 2 a gravity-wave state
// as height and displacement; 3 two gravity-wave states, each as height + i rate; 4 the
// conjugate of such a pair in physical space, damped in the absorbing band.
fn ocean_load(p: vec2<i32>) -> vec4<f32> {
  if (u.b.x > 3.5) {
    let v = textureLoad(t_in, p, 0);
    return ocean_absorb(p) * vec4<f32>(v.x, -v.y, v.z, -v.w);
  }
  if (u.b.x > 2.5) {
    let s = textureLoad(t_spectrum, p, 0);
    let o = textureLoad(t_in, p, 0);
    return vec4<f32>(s.x - s.w, s.y + s.z, o.x - o.w, o.y + o.z);
  }
  if (u.b.x > 0.5) {
    return ocean_evolved(p);
  }
  return textureLoad(t_in, p, 0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = u32(u.a.x);
  if (gid.x >= n || gid.y >= n) {
    return;
  }
  let bits = u32(u.a.y);
  let stage = u32(u.a.z);
  let vertical = u.a.w > 0.5;
  let along = select(gid.x, gid.y, vertical);
  let span = 1u << stage;
  var low = along & ~span;
  var high = low | span;
  let twiddle = 6.283185307 * f32((along & (span - 1u)) * (n / (2u * span))) / f32(n);
  // The first stage of a direction reads its input in bit-reversed order.
  if (stage == 0u) {
    low = reverseBits(low) >> (32u - bits);
    high = reverseBits(high) >> (32u - bits);
  }
  let p_low = select(vec2<u32>(low, gid.y), vec2<u32>(gid.x, low), vertical);
  let p_high = select(vec2<u32>(high, gid.y), vec2<u32>(gid.x, high), vertical);
  let a = ocean_load(vec2<i32>(p_low));
  let b = ocean_load(vec2<i32>(p_high));
  let w = vec2<f32>(cos(twiddle), sin(twiddle));
  let wb = vec4<f32>(ocean_mul(b.xy, w), ocean_mul(b.zw, w));
  textureStore(out_stage, vec2<i32>(gid.xy), select(a + wb, a - wb, (along & span) != 0u));
}

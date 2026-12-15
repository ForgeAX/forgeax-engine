
struct Evolve {
  a: vec4<f32>, // x = N, y = domain length m, z = gravity, w = reference depth m
  b: vec4<f32>, // x = dt s, y = damping per second, z = 1 starts from still water, w = impulse count
  impulses: array<vec4<f32>, 64>, // xy = centre from the first cell's centre m, z = radius m (negative: w is a height in m), w = velocity m/s
  ages: array<vec4<f32>, 16>, // seconds since each impulse, four per vector
};
@group(0) @binding(0) var<uniform> u: Evolve;
@group(0) @binding(1) var t_prev: texture_2d<f32>;
@group(0) @binding(2) var out_state: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let index = p - vec2<i32>(n / 2);
  let k = 6.283185307 * vec2<f32>(index) / u.a.y;
  let len = length(k);
  // The mean stays zero, and the unpaired Nyquist row and column carry nothing.
  if (len < 1e-6 || p.x == 0 || p.y == 0) {
    textureStore(out_state, p, vec4<f32>(0.0));
    return;
  }
  let omega = sqrt(u.a.z * len * tanh(min(len * u.a.w, 20.0)));
  var s = vec4<f32>(0.0);
  if (u.b.z < 0.5) {
    s = textureLoad(t_prev, p, 0);
  }
  let turn = omega * u.b.x;
  let keep = exp(-u.b.y * u.b.x);
  var height = (s.xy * cos(turn) + s.zw * (sin(turn) / omega)) * keep;
  var rate = (s.zw * cos(turn) - s.xy * (omega * sin(turn))) * keep;
  let count = i32(u.b.w);
  for (var i = 0; i < count; i++) {
    let impulse = u.impulses[i];
    let age = u.ages[i / 4][i % 4];
    let r2 = impulse.z * impulse.z;
    let amplitude =
      impulse.w * 3.141592654 * r2 * r2 * len * len / (u.a.y * u.a.y) *
      exp(-0.5 * len * len * r2) * exp(-u.b.y * age);
    let phase = -dot(k, impulse.xy);
    let c = amplitude * vec2<f32>(cos(phase), sin(phase));
    if (impulse.z < 0.0) {
      height += c * cos(omega * age);
      rate -= c * (omega * sin(omega * age));
    } else {
      height += c * (sin(omega * age) / omega);
      rate += c * cos(omega * age);
    }
  }
  textureStore(out_state, p, vec4<f32>(height, rate));
}

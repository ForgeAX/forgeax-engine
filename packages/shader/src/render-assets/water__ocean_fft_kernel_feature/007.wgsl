
struct Store {
  a: vec4<f32>, // x = N, y = 0 takes xy of the input, 1 takes zw
};
@group(0) @binding(0) var<uniform> u: Store;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_state: texture_storage_2d<rgba32float, write>;

fn absorb_pick(p: vec2<i32>) -> vec2<f32> {
  let v = textureLoad(t_in, p, 0);
  return select(v.xy, v.zw, u.a.y > 0.5);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  // As in the step: no mean, and nothing in the unpaired Nyquist row and column.
  if (p.x == 0 || p.y == 0 || (p.x == n / 2 && p.y == n / 2)) {
    textureStore(out_state, p, vec4<f32>(0.0));
    return;
  }
  let g = absorb_pick(p);
  let m = absorb_pick(vec2<i32>(n) - p);
  let scale = 0.5 / (u.a.x * u.a.x);
  textureStore(
    out_state,
    p,
    vec4<f32>(g.x + m.x, m.y - g.y, -g.y - m.y, m.x - g.x) * scale,
  );
}

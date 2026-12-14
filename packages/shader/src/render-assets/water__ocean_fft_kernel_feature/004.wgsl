
struct Query {
  a: vec4<f32>, // x = N, y = planes
  b: vec4<f32>, // xy = first cell, zw = cells per axis
  slots: array<vec4<f32>, 8>, // per plane after the first: the receiver field left out, or -1
};
@group(0) @binding(0) var<uniform> u: Query;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_query: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var t_own: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let size = vec2<i32>(u.b.zw);
  let p = vec2<i32>(gid.xy);
  if (p.x >= size.x || p.y >= size.y * i32(u.a.y)) {
    return;
  }
  let q = (vec2<i32>(u.b.xy) + vec2<i32>(p.x, p.y % size.y)) % vec2<i32>(n);
  let sign = select(1.0, -1.0, ((q.x + q.y) & 1) == 1);
  var height = textureLoad(t_in, q, 0).x;
  let plane = p.y / size.y;
  if (plane > 0) {
    let slot = u.slots[(plane - 1) / 4][(plane - 1) % 4];
    if (slot > -0.5) {
      let own = textureLoad(t_own, q, 0);
      height -= select(own.x, own.z, slot > 0.5);
    }
  }
  textureStore(out_query, p, vec4<f32>(height * sign, 0.0, 0.0, 1.0));
}

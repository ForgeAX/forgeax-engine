
struct Assemble {
  a: vec4<f32>, // x = N, y = texel spacing of the normal, m
};
@group(0) @binding(0) var<uniform> u: Assemble;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_normal_height: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var out_displacement: texture_storage_2d<rgba16float, write>;

fn ocean_field(p: vec2<i32>, n: i32) -> vec4<f32> {
  let q = ((p % vec2<i32>(n)) + vec2<i32>(n)) % vec2<i32>(n);
  let sign = select(1.0, -1.0, ((q.x + q.y) & 1) == 1);
  return textureLoad(t_in, q, 0) * sign;
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let here = ocean_field(p, n);
  let slope = vec2<f32>(
    ocean_field(p + vec2<i32>(1, 0), n).x - ocean_field(p + vec2<i32>(-1, 0), n).x,
    ocean_field(p + vec2<i32>(0, 1), n).x - ocean_field(p + vec2<i32>(0, -1), n).x,
  ) / (2.0 * u.a.y);
  textureStore(out_normal_height, p, vec4<f32>(normalize(vec3<f32>(-slope.x, 1.0, -slope.y)), here.x));
  textureStore(out_displacement, p, vec4<f32>(here.z, here.w, 0.0, 1.0));
}

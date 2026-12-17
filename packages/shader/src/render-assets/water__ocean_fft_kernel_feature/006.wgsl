
struct Foam {
  a: vec4<f32>, // x = slope threshold, y = emission this step, z = fraction kept, w = 1 starts empty
};
@group(0) @binding(0) var<uniform> u: Foam;
@group(0) @binding(1) var t_normal: texture_2d<f32>;
@group(0) @binding(2) var t_before: texture_2d<f32>;
@group(0) @binding(3) var out_foam: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = vec2<i32>(gid.xy);
  let n = vec2<i32>(textureDimensions(out_foam));
  if (p.x >= n.x || p.y >= n.y) {
    return;
  }
  let normal = textureLoad(t_normal, p, 0).xyz;
  let slope = length(normal.xz) / max(normal.y, 1e-4);
  var foam = 0.0;
  if (u.a.w < 0.5) {
    foam = textureLoad(t_before, p, 0).x * u.a.z;
  }
  foam += select(0.0, u.a.y, slope > u.a.x);
  textureStore(out_foam, p, vec4<f32>(clamp(foam, 0.0, 1.0), 0.0, 0.0, 1.0));
}

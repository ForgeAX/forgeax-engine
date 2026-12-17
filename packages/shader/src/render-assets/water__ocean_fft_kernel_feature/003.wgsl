
@group(0) @binding(0) var t_a: texture_2d<f32>;
@group(0) @binding(1) var t_b: texture_2d<f32>;
@group(0) @binding(2) var out_pair: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = vec2<i32>(gid.xy);
  let n = vec2<i32>(textureDimensions(out_pair));
  if (p.x >= n.x || p.y >= n.y) {
    return;
  }
  textureStore(out_pair, p, vec4<f32>(textureLoad(t_a, p, 0).xy, textureLoad(t_b, p, 0).xy));
}

// Reverse-Z HZB occlusion pyramid mip-0 seed compute shader.
// Copies or conservatively reduces depth attachment samples into mip 0 (`r32float`).
// Reverse-Z convention: 1.0 = near, 0.0 = far/sky. Any cleared or non-finite depth
// maps to 0.0 so empty sky pixels never falsely occlude geometry.

@group(0) @binding(0) var t_depth: texture_depth_2d;
@group(0) @binding(1) var t_hzb_out: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_hzb_mip0(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dst_dims = textureDimensions(t_hzb_out);
  if (gid.x >= dst_dims.x || gid.y >= dst_dims.y) {
    return;
  }
  let src_dims = textureDimensions(t_depth, 0);
  let start = gid.xy * src_dims / dst_dims;
  let end = min((gid.xy * src_dims + src_dims + dst_dims - vec2<u32>(1u)) / dst_dims, src_dims);
  var min_depth = 1.0;
  for (var y = start.y; y < end.y; y = y + 1u) {
    for (var x = start.x; x < end.x; x = x + 1u) {
      let d = textureLoad(t_depth, vec2<i32>(i32(x), i32(y)), 0);
      let valid = d == d && d > 0.0 && d <= 1.0;
      min_depth = min(min_depth, select(0.0, d, valid));
    }
  }
  textureStore(t_hzb_out, vec2<i32>(gid.xy), vec4<f32>(min_depth, 0.0, 0.0, 0.0));
}

// Reverse-Z HZB occlusion pyramid conservative min-depth downsample compute shader.
// Uses integer-normalized overlapping NPOT footprints `[start, end)` so coarse
// texels cover every finer source texel even across odd mip dimensions.
// Reverse-Z convention: minimum depth in a tile is the farthest occluder bound.

@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var t_dst: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_hzb_downsample(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dst_dims = textureDimensions(t_dst);
  if (gid.x >= dst_dims.x || gid.y >= dst_dims.y) {
    return;
  }
  let src_dims = textureDimensions(t_src, 0);
  let start = gid.xy * src_dims / dst_dims;
  let end = min((gid.xy * src_dims + src_dims + dst_dims - vec2<u32>(1u)) / dst_dims, src_dims);
  var min_depth = 1.0;
  for (var y = start.y; y < end.y; y = y + 1u) {
    for (var x = start.x; x < end.x; x = x + 1u) {
      let d = textureLoad(t_src, vec2<i32>(i32(x), i32(y)), 0).r;
      let valid = d == d && d > 0.0 && d <= 1.0;
      min_depth = min(min_depth, select(0.0, d, valid));
    }
  }
  textureStore(t_dst, vec2<i32>(gid.xy), vec4<f32>(min_depth, 0.0, 0.0, 0.0));
}

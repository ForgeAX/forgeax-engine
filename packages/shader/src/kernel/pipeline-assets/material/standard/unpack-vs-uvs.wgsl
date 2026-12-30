
struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) STD_CENTROID_ATTR world_pos: vec3<f32>,
  @location(1) STD_CENTROID_ATTR world_n: vec3<f32>,
  @location(2) STD_CENTROID_ATTR uv_pair0: vec4<f32>,
  @location(3) @interpolate(flat) tint: vec4<f32>,
  @location(4) STD_CENTROID_ATTR world_t: vec4<f32>,
  @location(5) STD_CENTROID_ATTR v_color_rgba: vec4<f32>,
  @location(6) STD_CENTROID_ATTR local_pos: vec3<f32>,
  @location(7) @interpolate(flat) obj_meta: vec4<u32>,
#ifdef STD_UV_PAIRS_GE_2
  @location(8) STD_CENTROID_ATTR uv_pair1: vec4<f32>,
#endif
#ifdef STD_UV_PAIRS_GE_3
  @location(9) STD_CENTROID_ATTR uv_pair2: vec4<f32>,
#endif
#ifdef STD_UV_PAIRS_GE_4
  @location(10) STD_CENTROID_ATTR uv_pair3: vec4<f32>,
#endif
};

fn unpack_vs_uvs(in: VsOut) -> array<vec2<f32>, 8> {
  return array<vec2<f32>, 8>(
    in.uv_pair0.xy,
    in.uv_pair0.zw,
#ifdef STD_UV_PAIRS_GE_2
    in.uv_pair1.xy,
    in.uv_pair1.zw,
#else
    in.uv_pair0.xy,
    in.uv_pair0.xy,
#endif
#ifdef STD_UV_PAIRS_GE_3
    in.uv_pair2.xy,
    in.uv_pair2.zw,
#else
    in.uv_pair0.xy,
    in.uv_pair0.xy,
#endif
#ifdef STD_UV_PAIRS_GE_4
    in.uv_pair3.xy,
    in.uv_pair3.zw,
#else
    in.uv_pair0.xy,
    in.uv_pair0.xy,
#endif
  );
}

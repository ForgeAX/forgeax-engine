
struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0)__FX_TPL_0__ world_pos: vec3<f32>,
  @location(1)__FX_TPL_1__ world_n: vec3<f32>,
  @location(2)__FX_TPL_2__ uv_pair0: vec4<f32>,
  @location(3) @interpolate(flat) tint: vec4<f32>,
  @location(4)__FX_TPL_3__ world_t: vec4<f32>,
  @location(5)__FX_TPL_4__ v_color_rgba: vec4<f32>,
  @location(6)__FX_TPL_5__ local_pos: vec3<f32>,
  @location(7) @interpolate(flat) obj_meta: vec4<u32>,__FX_TPL_6__
};

fn unpack_vs_uvs(in: VsOut) -> array<vec2<f32>, 8> {
  return array<vec2<f32>, 8>(
    in.uv_pair0.xy,
    in.uv_pair0.zw,
    __FX_TPL_7__,
    __FX_TPL_8__,
    __FX_TPL_9__,
    __FX_TPL_10__,
    __FX_TPL_11__,
    __FX_TPL_12__,
  );
}

__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;__FX_TPL_3__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_4__
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct DepthMaskVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) world_pos: vec3<f32>,
  @location(2) @interpolate(flat) tint_a: f32,
  @location(3) v_alpha: f32,__FX_DEPTH_VARYINGS__
};

__FX_TPL_5____FX_TPL_6__
__FX_TPL_7__

@vertex
fn vs_depth_masked(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,__FX_TPL_8__
  @builtin(instance_index) inst: u32,
) -> DepthMaskVsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];__FX_TPL_9__
  var local_pos = pos;
  var local_n = normal;__FX_TPL_10__
  let wp = __FX_TPL_11__ * vec4<f32>(local_pos, 1.0);
  var out: DepthMaskVsOut;
  out.pos = u_view.view_proj * wp;
  out.uv = uv;
  out.world_pos = wp.xyz;
  let has_tint = obj.params0.w > 0.0;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  let has_vcolor = tangent.w > 1.5;
  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);__FX_DEPTH_OUTPUTS__
  return out;
}

@fragment
fn fs_depth_masked(in: DepthMaskVsOut__FX_DEPTH_FACING__) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_DEPTH_ALPHA__
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
__FX_TPL_12__
}

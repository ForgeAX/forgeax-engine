
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
  translated_world_origin: vec4<f32>,
};
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
__FX_TPL_1__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_2__
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__
__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__

@fragment
fn __FX_TPL_10__(in: VsOut, @builtin(front_facing) is_front: bool) {
__FX_TPL_11__
__FX_TPL_12__
__FX_TPL_13__
}

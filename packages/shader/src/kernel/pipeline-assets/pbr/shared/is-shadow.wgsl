
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_1__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
__FX_TPL_2__
@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,__FX_TPL_3____FX_TPL_4__
  @builtin(instance_index) inst: u32,
) -> @invariant @builtin(position) vec4<f32> {
  let obj = s_objects[s_instance_rows[inst]];__FX_TPL_5__
  let model_mat = __FX_TPL_6__;
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  __FX_TPL_7__
}

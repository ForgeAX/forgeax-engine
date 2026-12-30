struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
#ifdef KERNEL_SHADOW_CASTER
  @location(1) normal: vec3<f32>,
#endif
#ifdef KERNEL_SKINNED
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,
#endif
  @builtin(instance_index) inst: u32,
) -> @invariant @builtin(position) vec4<f32> {
  let obj = s_objects[s_instance_rows[inst]];
#ifdef KERNEL_SKINNED
KERNEL_SKIN_MATRIX_STMT
  let model_mat = skin_mat;
#else
  let model_mat = obj.world;
#endif
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
#ifdef KERNEL_SHADOW_CASTER
  let world_n = shadow_transform_normal(model_mat, normal);
  return project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);
#else
  return u_view.view_proj * world_pos;
#endif
}
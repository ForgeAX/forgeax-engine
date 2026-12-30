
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
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
#ifdef STD_SKINNED
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
#endif
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@fragment
fn STD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) {
STD_FS_GEOM_HEADER_STMT
STD_FS_MATERIAL_SAMPLE_STMT
STD_SHADOW_CLIP_ALPHA_STMT
}

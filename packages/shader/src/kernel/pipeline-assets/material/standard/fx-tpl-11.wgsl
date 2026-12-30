
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
#ifdef STD_SKINNED
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
#endif
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@fragment
#ifdef STD_WITH_VELOCITY_OUTPUT
fn STD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
#else
fn STD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) {
#endif
STD_FS_GEOM_HEADER_STMT
STD_FS_MATERIAL_SAMPLE_STMT
STD_FS_CLIP_ALPHA_STMT
#ifdef STD_WITH_VELOCITY_OUTPUT
STD_FS_VELOCITY_RETURN_STMT
#endif
}

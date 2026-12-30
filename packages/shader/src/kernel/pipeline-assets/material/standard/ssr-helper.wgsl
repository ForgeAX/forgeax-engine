
const PI: f32 = 3.1415927;

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};
struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;
#ifdef STD_SKINNED
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
#endif
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;
#ifdef STD_POINT_SHADOW
@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;
#endif
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@fragment
fn STD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
STD_FS_GEOM_HEADER_STMT
STD_FS_MATERIAL_SAMPLE_STMT
STD_FS_CLIP_ALPHA_STMT
STD_FS_NON_PBR_RETURN_STMT
STD_FS_SHADE_BODY_STMT
}

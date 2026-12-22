__FX_TPL_0__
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
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
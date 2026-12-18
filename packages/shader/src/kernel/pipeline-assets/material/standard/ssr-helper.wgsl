
const PI: f32 = 3.1415927;

__FX_TPL_0__
__FX_TPL_1__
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
__FX_TPL_2__

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
__FX_TPL_3__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;__FX_TPL_4__
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;__FX_TPL_5__
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;__FX_TPL_6__
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__
__FX_TPL_10__
__FX_TPL_11__
__FX_TPL_12__
__FX_TPL_13__
__FX_TPL_14__
__FX_TPL_15__
__FX_TPL_16__
__FX_TPL_17__
__FX_TPL_18__
__FX_TPL_19__
__FX_TPL_20__
__FX_TPL_21__
__FX_TPL_22__
__FX_TPL_23__
__FX_TPL_24__
__FX_TPL_25__
__FX_TPL_26__

@fragment
fn __FX_TPL_27__(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
__FX_TPL_28__
__FX_TPL_29__
__FX_TPL_30__
  if ((mat_flags & 8u) != 0u) {
    return finalize_forward_output((base + emissive) * u_view.camera_pos_exposure.w, alpha, in.world_pos, in.pos.xy, mat_flags, true);
  }
__FX_TPL_31__
__FX_TPL_32__
}

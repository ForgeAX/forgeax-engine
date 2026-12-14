struct ViewUniform {
__FX_TPL_0__
  clip_plane: vec4<f32>,
  env_meta: vec4<f32>,
  point_shadows: array<vec4<f32>, 4>,
  view_mat: mat4x4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
  view_flags: vec4<u32>,
  point_shadow_bias: vec4<f32>,
  spot_shadow_lights: array<vec4<i32>, 2>,
  spot_shadow_vp: array<mat4x4<f32>, 8>,
  spot_shadow_atlas_rect: array<vec4<f32>, 8>,
  cloud_shadow_origin: vec4<f32>,  // xyz light-plane origin, w lateral extent m
  cloud_shadow_right: vec4<f32>,   // xyz axis, w far depth m
  cloud_shadow_up: vec4<f32>,      // xyz axis, w strength; 0 = no cloud shadow
  cloud_shadow_dir: vec4<f32>,     // xyz direction to the light the layer shadows
  env_rotation: vec4<f32>,
  env_sky_sh: array<vec4<f32>, 7>,
  inv_view_proj: mat4x4<f32>,
  atmo_aerial: array<vec4<f32>, 7>,
  direct_output_params: vec4<f32>,
  ssr_prev_view_proj: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
  shadow_pcss_params: vec4<f32>,
  clip_planes_ext: array<vec4<f32>, 4>,
  surface_mip_bias: vec4<f32>,
  frame_time_viewport: vec4<f32>,
  translated_world_origin: vec4<f32>,
  subsurface_profile_meta: vec4<u32>,
};
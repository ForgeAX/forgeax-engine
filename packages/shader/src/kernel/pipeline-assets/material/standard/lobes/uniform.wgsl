struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
#ifdef STD_MATERIAL_HAS_EXTRA_UBO
  extra: array<vec4<f32>, STD_MATERIAL_EXTRA_VEC4_COUNT>,
#endif
};

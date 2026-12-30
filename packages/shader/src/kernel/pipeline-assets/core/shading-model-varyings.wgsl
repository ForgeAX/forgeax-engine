#ifdef KERNEL_SM_V0
  @location(10) sm_v0: vec4<f32>,
#endif
#ifdef KERNEL_SM_V1
  @location(11) sm_v1: vec4<f32>,
#endif
#ifdef KERNEL_SM_V2
  @location(12) sm_v2: vec4<f32>,
#endif
#ifdef KERNEL_SM_U0
  @location(13) @interpolate(flat) sm_u0: vec4<u32>,
#endif
#ifdef KERNEL_SM_V3
  @location(14) sm_v3: vec4<f32>,
#endif
#ifdef KERNEL_SM_V4
  @location(15) sm_v4: vec4<f32>,
#endif

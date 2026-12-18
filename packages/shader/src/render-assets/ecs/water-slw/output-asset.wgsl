#ifdef WATER_SLW_OUT_STRUCT_VEL
struct WaterForwardVelocityOut {
  @location(0) color: vec4<f32>,
  @location(1) velocity: u32,
};
#endif
#ifdef WATER_SLW_OUT_STRUCT_TEMP
struct WaterForwardTemporalOut {
  @location(0) color: vec4<f32>,
  @location(1) temporal: vec4<f32>,
};
#endif
#ifdef WATER_SLW_OUT_STRUCT_DEF_COMPACT
struct WaterDeferredSlwOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: u32,
  @location(2) gbufferB: u32,
#ifdef WATER_SLW_DEF_VEL
  @location(3) velocity: u32,
#endif
#ifdef WATER_SLW_DEF_TEMP
  @location(3) temporal: vec4<f32>,
#endif
};
#endif
#ifdef WATER_SLW_OUT_STRUCT_DEF_FULL
struct WaterDeferredSlwOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: vec2<u32>,
  @location(2) gbufferB: u32,
#ifdef WATER_SLW_DEF_VEL
  @location(3) velocity: u32,
#endif
#ifdef WATER_SLW_DEF_TEMP
  @location(3) temporal: vec4<f32>,
#endif
};
#endif
#ifdef WATER_SLW_OUT_RET_FWD
  return vec4<f32>(lit_out, direct_out.a);
#endif
#ifdef WATER_SLW_OUT_RET_VEL
  let _slw_vel = select(0u, encodeSceneVelocity(sceneTemporalUv(in.water_curr_clip) - sceneTemporalUv(in.water_prev_clip)), direct_out.a > 1e-4);
  return WaterForwardVelocityOut(vec4<f32>(lit_out, direct_out.a), _slw_vel);
#endif
#ifdef WATER_SLW_OUT_RET_TEMP
  let _slw_reactive = clamp(1.0 - direct_out.a, 0.05, 0.85);
  let _slw_temp = select(vec4<f32>(0.0), packSceneTemporalV1(in.water_curr_clip, in.water_prev_clip, u_view.ssr_proj_meta, _slw_reactive), direct_out.a > 1e-4);
  return WaterForwardTemporalOut(vec4<f32>(lit_out, direct_out.a), _slw_temp);
#endif
#ifdef WATER_SLW_OUT_RET_DEF_COMPACT
#ifdef WATER_SLW_SSR_ADMITTED
  let _slw_gb = encodeCompactWaterGBuffer(n, alpha, _slw_f0, roughness, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
#else
  let _slw_gb = encodeCompactWaterGBuffer(n, alpha, _slw_f0, roughness, COMPACT_WATER_FLAG_REFLECTIONS);
#endif
#ifdef WATER_SLW_DEF_VEL
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb.x, _slw_gb.y, encodeSceneVelocity(sceneTemporalUv(in.water_curr_clip) - sceneTemporalUv(in.water_prev_clip)));
#else
#ifdef WATER_SLW_DEF_TEMP
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb.x, _slw_gb.y, packSceneTemporalV1(in.water_curr_clip, in.water_prev_clip, u_view.ssr_proj_meta, clamp(length(_slw_n_delta) * 4.0, 0.0, 1.0)));
#else
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb.x, _slw_gb.y);
#endif
#endif
#endif
#ifdef WATER_SLW_OUT_RET_DEF_FULL
#ifdef WATER_SLW_SSR_ADMITTED
  let _slw_gb_a = encodeFullWaterGBufferNormal(n, roughness, alpha, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
#else
  let _slw_gb_a = encodeFullWaterGBufferNormal(n, roughness, alpha, COMPACT_WATER_FLAG_REFLECTIONS);
#endif
  let _slw_gb_b = encodeFullWaterGBufferSpecular(_slw_f0, alpha);
#ifdef WATER_SLW_DEF_VEL
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb_a, _slw_gb_b, encodeSceneVelocity(sceneTemporalUv(in.water_curr_clip) - sceneTemporalUv(in.water_prev_clip)));
#else
#ifdef WATER_SLW_DEF_TEMP
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb_a, _slw_gb_b, packSceneTemporalV1(in.water_curr_clip, in.water_prev_clip, u_view.ssr_proj_meta, clamp(length(_slw_n_delta) * 4.0, 0.0, 1.0)));
#else
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb_a, _slw_gb_b);
#endif
#endif
#endif

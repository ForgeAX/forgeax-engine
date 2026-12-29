#ifdef ATMOSPHERE_COMPUTE_SHADOW
@group(0) @binding(8) var t_atmo_cloud_shadow: texture_2d<f32>;
#else
#ifdef ATMOSPHERE_BACKGROUND_SHADOW
@group(0) @binding(6) var t_atmo_cloud_shadow: texture_2d<f32>;
#else
@group(0) @binding(5) var t_atmo_cloud_shadow: texture_2d<f32>;
#endif
#endif

fn atmosphere_receiver_position(m: AtmosphereMedium, p:vec3f) -> vec3f {
  return (p - vec3f(0,m.originRadius.w,0)+m.originRadius.xyz)*1000.0;
}

fn atmosphere_scene_visibility(m: AtmosphereMedium,p:vec3f) -> f32 {
  let source = parameters.view;
  return cloud_shadow_visibility(t_atmo_cloud_shadow,atmosphere_receiver_position(m,p),
    source.cloudShadowOrigin,source.cloudShadowRight.xyz,source.cloudShadowUp.xyz,
    source.cloudShadowProjection.x,source.cloudShadowRight.w);
}
#ifdef ATMOSPHERE_TABLE_SHADOW
@group(0) @binding(12) var secondaryShadow: texture_2d<f32>;
@group(0) @binding(13) var skyOcclusion: texture_2d<f32>;

fn atmosphere_map_visibility(m: AtmosphereMedium,p:vec3f,texture:texture_2d<f32>,slot:u32) -> f32 {
  let ortho = parameters.maps[slot];
  return cloud_shadow_visibility(texture,atmosphere_receiver_position(m,p),ortho[0],
    ortho[1].xyz,ortho[2].xyz,ortho[2].w,ortho[1].w);
}
#endif

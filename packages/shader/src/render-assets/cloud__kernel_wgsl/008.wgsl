
@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;

fn cloud_trace_ray(uv: vec2f, range: vec2f, step_phase: f32) -> CloudSampledTraceResult {
  let ray = cloud_view_ray(uv);
  let settings = CloudSampledTraceSettings(cloud.layer, CLOUD_PLANET_RADIUS_METERS, range.y,
    15000.0, 2u, u32(cloud.sampling.x), u32(cloud.sampling.y), true, cloud.optical.w > 0.5,
    cloud.probe.w > 0.5, cloud.sampling.z, step_phase);
  let atmosphere = AtmosphereMedium(cloud.atmosphere_origin_radius, cloud.atmosphere_geometry);
  let lighting = CloudTraceLighting(cloud.sun_direction.xyz, cloud.sun_illuminance.rgb,
    cloud.phase, cloud.multiple_scattering, cloud.shadow, true, cloud.map_origin,
    cloud.map_right, cloud.map_up, cloud.map_direction, cloud.map_settings, atmosphere,
    cloud.sky_ambient, cloud.environment, cloud.ground_solar);
  return trace_sampled_cloud_lit(ray.origin, cloud_planet_position(ray.origin),
    ray.direction, cloud.wind_erosion.xyz, cloud_controls(), t_pattern, t_mask, t_profile,
    t_body, s_wrap, vec3f(0.0), settings, range.x, lighting, t_shadow_map, t_pattern, t_pattern);
}

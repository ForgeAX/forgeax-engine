__FX_RTPL_0__
__FX_RTPL_1__
__FX_RTPL_2__
__FX_RTPL_3__
__FX_RTPL_4__

struct CloudIblCubeVertex {
  @builtin(position) position: vec4f,
  @location(0) direction: vec3f,
};

@vertex
fn vs_ibl_cube(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) face_index: u32,
) -> CloudIblCubeVertex {
  let x = select(-1.0, 3.0, vertex_index == 1u);
  let y = select(-1.0, 3.0, vertex_index == 2u);
  var dir = vec3f(0.0, 1.0, 0.0);
  switch face_index {
    case 0u: { dir = vec3f(1.0, y, -x); }
    case 1u: { dir = vec3f(-1.0, y, x); }
    case 2u: { dir = vec3f(x, 1.0, -y); }
    case 3u: { dir = vec3f(x, -1.0, y); }
    case 4u: { dir = vec3f(x, y, 1.0); }
    default: { dir = vec3f(-x, y, -1.0); }
  }
  return CloudIblCubeVertex(vec4f(x, y, 0.5, 1.0), dir);
}

@fragment
fn fs_main(input: CloudIblCubeVertex) -> @location(0) vec4f {
  let dir = normalize(input.direction);
  // Lower hemisphere carries horizon-derived ground/ocean bounce from atmosphere-cubemap; skip cloud marching.
  if dir.y <= 0.004 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let ray = CloudRay(cloud.camera.xyz, dir);
  let settings = CloudSampledTraceSettings(
    cloud.layer,
    CLOUD_PLANET_RADIUS_METERS,
    CLOUD_UNTRACED_DEPTH_METERS,
    15000.0,
    4u,
    u32(cloud.sampling.x),
    u32(cloud.sampling.y),
    false,
    cloud.optical.w > 0.5,
    cloud.probe.w > 0.5,
    cloud.sampling.z,
    0.5,
  );
  let atmosphere = AtmosphereMedium(cloud.atmosphere_origin_radius, cloud.atmosphere_geometry);
  let lighting = CloudTraceLighting(
    cloud.sun_direction.xyz,
    cloud.sun_illuminance.rgb,
    cloud.phase,
    cloud.multiple_scattering,
    cloud.shadow,
    true,
    cloud.map_origin,
    cloud.map_right,
    cloud.map_up,
    cloud.map_direction,
    cloud.map_settings,
    atmosphere,
    cloud.sky_ambient,
    cloud.environment,
    cloud.ground_solar,
  );
  let result = trace_sampled_cloud_lit(
    ray.origin,
    cloud_planet_position(ray.origin),
    ray.direction,
    cloud.wind_erosion.xyz,
    cloud_controls(),
    t_pattern,
    t_mask,
    t_profile,
    t_body,
    s_wrap,
    vec3f(0.0),
    settings,
    CLOUD_UNTRACED_DEPTH_METERS,
    lighting,
    t_shadow_map,
    t_atmo_transmittance,
    t_atmo_distant_sky,
  );
  let transport = cloud_apply_fog_and_aerial(
    ray,
    result.trace.representativeDepthMeters,
    CLOUD_UNTRACED_DEPTH_METERS,
    vec4f(result.trace.radiance, result.trace.transmittance),
    t_atmo_transmittance,
    t_atmo_distant_sky,
  );
  let tint = select(vec3f(1.0), cloud.fog_color_density.rgb, cloud.fog_color_density.w > 0.5);
  return vec4f(max(transport.rgb * tint, vec3f(0.0)), saturate(transport.a));
}

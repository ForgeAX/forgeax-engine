
@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;

fn cloud_height_fog_opacity(origin: vec3f, dir: vec3f, dist: f32) -> f32 {
  if dist < 0.00001 || cloud.fog_height_opacity.w < 0.5 { return 0.0; }
  let max_op = abs(cloud.fog_height_opacity.y);
  if max_op <= 0.0 { return 0.0; }
  if cloud.fog_height_opacity.y < 0.0 {
    let near_m = cloud.fog_height_opacity.x;
    let far_m = cloud.fog_color_density.w;
    return max_op * saturate((dist - near_m) / max(far_m - near_m, 0.0001));
  }
  if cloud.fog_color_density.w < 0.0 {
    let k = -cloud.fog_color_density.w * dist;
    return max_op * (1.0 - exp(-k * k));
  }
  let density = cloud.fog_color_density.w;
  if density <= 0.0 { return 0.0; }
  let falloff = cloud.fog_height_opacity.x;
  let origin_factor = exp(-clamp(falloff * origin.y, -60.0, 60.0));
  let t = clamp(falloff * dir.y * dist, -60.0, 60.0);
  let integral = select((1.0 - exp(-t)) / t, 1.0 - 0.5 * t, abs(t) < 0.0001);
  let optical_depth = clamp(density * origin_factor * dist * integral, 0.0, 80.0);
  return max_op * (1.0 - exp(-optical_depth));
}

fn cloud_apply_fog_and_aerial(
  ray: CloudRay,
  rep_depth_meters: f32,
  bg_depth_meters: f32,
  sample: vec4f,
  atmo_trans: texture_2d<f32>,
  atmo_distant: texture_2d<f32>,
) -> vec4f {
  if all(sample == vec4f(0.0, 0.0, 0.0, 1.0)) || rep_depth_meters <= 0.0 {
    return sample;
  }
  var out = sample;
  let sun_rgb = cloud.sun_illuminance.rgb;
  let sun_lum = select(
    vec3f(dot(sun_rgb, vec3f(0.2126, 0.7152, 0.0722))),
    sun_rgb,
    sun_rgb.r == sun_rgb.g && sun_rgb.g == sun_rgb.b,
  );
  let has_atmo = cloud.fog_height_opacity.z > 0.5;
  let atmo = AtmosphereMedium(cloud.atmosphere_origin_radius, cloud.atmosphere_geometry);
  var distant_sky = vec3f(0.0);
  if has_atmo && cloud.sky_ambient.w > 0.5 {
    distant_sky = textureLoad(atmo_distant, vec2i(0), 0).rgb * sun_lum;
  }
  if has_atmo {
    // Match `atmosphere_observer` (UE 5.9 `PLANET_RADIUS_OFFSET = 0.001 km`): a mirrored
    // planar-reflection camera below y = 0 sits slightly inside the planet sphere, where raw
    // `atmosphere_position` would trip `cloud_atmo_planet_visibility` and zero `slab_t`.
    let safe_r = atmo.originRadius.w + 0.001;
    let raw_cam = atmosphere_position(atmo, ray.origin);
    let cam_r = length(raw_cam);
    let p_cam = select(
      vec3f(0.0, safe_r, 0.0),
      raw_cam / max(cam_r, 0.0001) * max(cam_r, safe_r),
      cam_r > 0.0001,
    );
    let clamped_origin = vec3f(ray.origin.x, max(ray.origin.y, 0.0), ray.origin.z);
    let raw_cloud = atmosphere_position(atmo, clamped_origin + ray.direction * rep_depth_meters);
    let cloud_r = length(raw_cloud);
    let p_cloud = select(
      vec3f(0.0, safe_r, 0.0),
      raw_cloud / max(cloud_r, 0.0001) * max(cloud_r, safe_r),
      cloud_r > 0.0001,
    );
    let looking_up = ray.direction.y >= 0.0;
    let up_dir = select(-ray.direction, ray.direction, looking_up);
    let p_lo = select(p_cloud, p_cam, looking_up);
    let p_hi = select(p_cam, p_cloud, looking_up);
    let t_lo = atmosphere_solar_transmittance(atmo, p_lo, up_dir, atmo_trans, s_wrap);
    let t_hi = atmosphere_solar_transmittance(atmo, p_hi, up_dir, atmo_trans, s_wrap);
    let slab_t = saturate(t_lo / max(t_hi, vec3f(0.0001)));
    let trace_limit = max(cloud.layer.w, 1000.0);
    let horizon_fade = 1.0 - smoothstep(trace_limit * 0.45, trace_limit * 0.98, rep_depth_meters);
    if bg_depth_meters >= CLOUD_UNTRACED_DEPTH_METERS * 0.5 {
      // UE 5.9.0 VolumetricCloud.usf:1537-1538: apply mean scalar aerial transmittance consistently
      // to both cloud radiance and scalar-alpha sky blending so chromatic Rayleigh extinction on
      // horizon clouds never strips blue without compensating RGB inscatter.
      let slab_mean = saturate(dot(slab_t, vec3f(1.0 / 3.0)));
      out = vec4f(out.rgb * (slab_mean * horizon_fade), mix(1.0, out.a, slab_mean * horizon_fade));
    } else {
      let aerial_rgb = slab_t * out.rgb + (1.0 - out.a) * (vec3f(1.0) - slab_t) * distant_sky;
      out = vec4f(aerial_rgb * horizon_fade, mix(1.0, out.a, horizon_fade));
    }
  }
  if cloud.fog_height_opacity.w > 0.5 {
    let fog_op = cloud_height_fog_opacity(ray.origin, ray.direction, rep_depth_meters);
    if fog_op > 0.0 {
      var fog_source = cloud.fog_color_density.xyz;
      if has_atmo {
        // Match UE 5.9.0 HeightFogCommon.ush:191-196 (`GetViewDistanceSkyLightColor()`).
        fog_source += distant_sky;
      }
      let fog_t = 1.0 - fog_op;
      out = vec4f(fog_t * out.rgb + (1.0 - out.a) * (fog_source * fog_op), out.a);
    }
  }
  return out;
}

fn cloud_trace_ray(uv: vec2f, range: vec2f, step_phase: f32) -> CloudSampledTraceResult {
  let ray = cloud_view_ray(uv);
  let settings = CloudSampledTraceSettings(cloud.layer, cloud_radius_meters(), range.y,
    cloud.view_sampling.x, u32(cloud.view_sampling.y), u32(cloud.sampling.x), u32(cloud.sampling.y), true, cloud.optical.w > 0.5,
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

fn cloud_trace_transport(
  uv: vec2f,
  rep_depth_meters: f32,
  bg_depth_meters: f32,
  sample: vec4f,
) -> vec4f {
  return cloud_apply_fog_and_aerial(
    cloud_view_ray(uv), rep_depth_meters, bg_depth_meters, sample, t_pattern, t_pattern);
}

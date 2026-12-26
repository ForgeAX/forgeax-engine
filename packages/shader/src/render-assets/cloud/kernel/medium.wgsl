__FX_RTPL_0__
__FX_RTPL_1__
__FX_RTPL_2__

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let uv = input.uv - vec2f(0.5);
  let origin = cloud.map_origin.xyz + cloud.map_origin.w *
    (uv.x * cloud.map_right.xyz + uv.y * cloud.map_up.xyz);
  let direction = -cloud.map_direction.xyz;
  let planet_position = origin - cloud.atmosphere_origin_radius.xyz * 1000.0 +
    vec3f(0.0, cloud_radius_meters(), 0.0);
  let interval = cloud_bsm_trace_interval(planet_position, direction, cloud_radius_meters(),
    cloud.layer.x, cloud.layer.y);
  if interval.x < 0.0 { return vec4f(cloud_shadow_pack_column(cloud.map_right.w, 0.0, 0.0), 1.0); }
  if interval.y <= interval.x { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let controls = cloud_controls();
  let count = clamp(cloud.map_settings.z, 1.0, 256.0);
  let step_meters = (interval.y - interval.x) / count;
  let eye_radial = length(planet_position);
  var acc = vec4f(interval.y, 0.0, 0.0, 0.0);
  for (var midpoint = 0.5; midpoint < count; midpoint += 1.0) {
    let t = interval.x + midpoint * step_meters;
    let position = origin + direction * t;
    let radial = length(planet_position + direction * t);
    let height = eye_radial - cloud_radius_meters() +
      t * (t + 2.0 * dot(planet_position, direction)) / (radial + eye_radial);
    let point = CloudDensityPoint(position, position - cloud.camera.xyz,
      cloud_height_fraction(height, cloud.layer.x, cloud.layer.y), cloud.wind_erosion.xyz);
    let conservative = evaluate_reference_conservative(point, controls, t_pattern, t_mask,
      t_profile, t_body, s_wrap, cloud.probe.w > 0.5);
    let medium = evaluate_reference_medium(point, controls, conservative);
    acc = cloud_shadow_accumulate(acc, t, vec3f(medium.extinctionPerMeter));
  }
  return vec4f(cloud_shadow_finish(acc, interval.y, step_meters, cloud.map_direction.w,
    cloud.map_up.w), 1.0);
}

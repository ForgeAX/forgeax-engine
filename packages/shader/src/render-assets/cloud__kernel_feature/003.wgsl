
@group(0) @binding(20) var t_depth_minmax: texture_2d<f32>;
@group(0) @binding(21) var t_atmo_transmittance: texture_2d<f32>;
@group(0) @binding(22) var t_atmo_distant_sky: texture_2d<f32>;

fn cloud_minmax_z_to_meters(deviceZ: f32, uv: vec2f) -> f32 {
  if deviceZ <= 0.0 { return CLOUD_UNTRACED_DEPTH_METERS; }
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let world = cloud.inv_view_proj * vec4f(ndc, deviceZ, 1.0);
  return distance(world.xyz / world.w, cloud.camera.xyz);
}

fn cloud_minmax_range_meters(deviceZ: vec2f, uv: vec2f) -> vec2f {
  let nearMeters = cloud_minmax_z_to_meters(deviceZ.g, uv);
  let farMeters = cloud_minmax_z_to_meters(deviceZ.r, uv);
  return min(vec2f(nearMeters, farMeters) * 0.001, vec2f(65504.0)) * 1000.0;
}

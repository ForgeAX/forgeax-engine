__FX_RTPL_0__
__FX_RTPL_1__
__FX_RTPL_2__
__FX_RTPL_3__
__FX_RTPL_4__

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let uv = (cloud.probe.yz + 0.5) / vec2f(cloud_depth_size());
  let scene_meters = cloud_scene_meters(uv);
  let result = cloud_trace_ray(uv, vec2f(scene_meters), 0.5);
  let density = cloud.probe.x == 1.0;
  if input.position.x < 1.0 {
    if density { return result.conservative; }
    return vec4f(result.counts);
  }
  return vec4f(select(result.witnessDistanceMeters, result.extinctionPerMeter, density),
    result.trace.transmittance, result.trace.representativeDepthMeters, scene_meters);
}

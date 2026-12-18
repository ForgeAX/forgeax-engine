__FX_RTPL_0__
__FX_RTPL_1__
__FX_RTPL_2__
__FX_RTPL_3__
__FX_RTPL_4__

struct TraceOutput {
  @location(0) far: vec4f,
  @location(1) near: vec4f,
  @location(2) depth_km: vec4f,
};

fn cloud_interleaved_noise(position: vec2f, frame: f32) -> f32 {
  let p = position + 5.588238 * (frame % 64.0);
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

@fragment
fn fs_main(input: CloudVertex) -> TraceOutput {
  let cell = floor(input.position.xy);
  let trace_size = cloud.mode0.zw;
  let uv = (cell * 2.0 + cloud.mode0.xy + 0.5) / (trace_size * 2.0);
  var range = vec2f(CLOUD_UNTRACED_DEPTH_METERS, 0.0);
  for (var y = 0u; y < 4u; y += 1u) {
    for (var x = 0u; x < 4u; x += 1u) {
      let meters = cloud_scene_meters((cell + (vec2f(f32(x), f32(y)) + 0.5) * 0.25) / trace_size);
      range = vec2f(min(range.x, meters), max(range.y, meters));
    }
  }
  let scene_meters = cloud_scene_meters(uv);
  var step_phase = 0.5;
  if cloud.sampling.w > 0.5 {
    step_phase = cloud_mode0_view_sample_phase(
      cloud_interleaved_noise(cell, cloud.camera.w), cloud.sampling.x);
  }
  let result = cloud_trace_ray(uv, range, step_phase);
  let far_transport = cloud_trace_transport(
    uv,
    result.trace.representativeDepthMeters,
    range.y,
    vec4f(result.trace.radiance, result.trace.transmittance),
  );
  let near_transport = cloud_trace_transport(
    uv,
    result.nearRepresentativeDepthMeters,
    range.x,
    vec4f(result.near.radiance, result.near.transmittance),
  );
  return TraceOutput(
    far_transport,
    near_transport,
    min(vec4f(result.trace.representativeDepthMeters, scene_meters, range) * __FX_RTPL_5__, __FX_RTPL_6__),
  );
}

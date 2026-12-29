@group(0) @binding(2) var cloud_noise: texture_2d<f32>;

// BlueNoise.cpp:FillUpBlueNoiseParametersFromTexture and BlueNoiseCommon.ush.
// The sample position is SV_Position, including the pixel center; there is no phase bias.
fn cloud_trace_jitter(sv: vec2f) -> f32 {
  if cloud.view.w > 0.0 { return 0.5; }
  if cloud.jitter.w == 0.0 { return 0.0; }
  return cloud_scalar_noise(cloud_noise,vec2u(sv * cloud.phase.w),u32(cloud.jitter.z));
}

fn cloud_trace_view(sv: vec2f) -> CloudTrace {
  let uv = sv * cloud.trace.zw;
  let view_uv = uv + cloud.jitter.xy;
  let ray = cloud_ray(cloud.inv_view_proj, view_uv);
  let offset_x = cloud_ray(cloud.inv_view_proj, view_uv + vec2f(cloud.trace.z, 0.0));
  let offset_y = cloud_ray(cloud.inv_view_proj, view_uv + vec2f(0.0, cloud.trace.w));
  // VolumetricCloudRendering.cpp:2320-2329 bounds the source coordinate
  // by the view rect divided by the tracing factor. MinMax is a further
  // 2x reduction of that grid (VolumetricCloud.usf:589-595).
  let last = (vec2u(cloud.scene.xy) - 1u) / u32(cloud.phase.z);
  let half_depth = cloud.view.x == 0.0 || cloud.view.x == 1.0;
  let scale = u32(cloud.phase.w) / select(1u, 2u, half_depth);
  let source = min(vec2u(sv - 0.5) * scale + vec2u(cloud.phase.xy), last);
  let coord = select(source, source / 2u, CLOUD_MIN_MAX);
  let z = cloud_read_depth(vec2i(coord));
  let far = cloud_distance_km(cloud.inv_view_proj, view_uv, z.x);
  var near = far;
  if CLOUD_MIN_MAX { near = cloud_distance_km(cloud.inv_view_proj, view_uv, z.y); }
  return cloud_march(ray, offset_x, offset_y, vec2f(near, far), cloud_trace_jitter(sv), cloud_skip_m(uv));
}

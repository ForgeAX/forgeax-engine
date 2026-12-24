__FX_RTPL_0__
@group(0) @binding(1) var t_trace_far: texture_2d<f32>;
@group(0) @binding(2) var t_trace_near: texture_2d<f32>;
@group(0) @binding(3) var t_trace_depth: texture_2d<f32>;
@group(0) @binding(4) var t_history_far: texture_2d<f32>;
@group(0) @binding(5) var t_history_near: texture_2d<f32>;
@group(0) @binding(6) var t_history_depth: texture_2d<f32>;
@group(0) @binding(7) var s_linear: sampler;

struct ReconstructOutput {
  @location(0) far: vec4f,
  @location(1) near: vec4f,
  @location(2) depth_km: vec4f,
};

@fragment
fn fs_main(input: CloudVertex) -> ReconstructOutput {
  let pixel = vec2u(input.position.xy);
  let trace_size = vec2i(textureDimensions(t_trace_far));
  let coord = min(vec2i(pixel / 2u), trace_size - vec2i(1));
  let depth = textureLoad(t_trace_depth, coord, 0) * 1000.0;
  let uv = (vec2f(pixel) + 0.5) / vec2f(trace_size * 2);
  let ray = cloud_view_ray(uv);
  let previous_uv = cloud_history_uv(ray.origin + ray.direction * depth.x, cloud.prev_view_proj);
  let history_valid = cloud.environment.z > 0.5;
  let transparent = vec4f(0.0, 0.0, 0.0, 1.0);
  var previous = CloudReconstructionSample(transparent, transparent, depth);
  if history_valid {
    let history_size = vec2i(textureDimensions(t_history_depth));
    let history_coord = clamp(vec2i(previous_uv * vec2f(history_size)), vec2i(0),
      history_size - vec2i(1));
    previous = CloudReconstructionSample(
      textureSampleLevel(t_history_far, s_linear, previous_uv, 0.0),
      textureSampleLevel(t_history_near, s_linear, previous_uv, 0.0),
      textureLoad(t_history_depth, history_coord, 0) * 1000.0);
  }
  let phase = vec2u(cloud.mode0.xy);
  let trace_uv = cloud_reconstruct_phase_uv(pixel, phase, trace_size);
  let current = CloudReconstructionSample(
    textureSampleLevel(t_trace_far, s_linear, trace_uv, 0.0),
    textureSampleLevel(t_trace_near, s_linear, trace_uv, 0.0),
    depth,
  );
  if history_valid {
    // UE 5.9 VolumetricCloud.usf neighborhood AABB clamping prevents stale reprojected history
    // from sticking outside the current 3x3 quarter-res trace neighborhood.
    let last_trace = trace_size - vec2i(1);
    var far_min = vec4f(65504.0);
    var far_max = vec4f(0.0);
    var near_min = vec4f(65504.0);
    var near_max = vec4f(0.0);
    for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
      for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
        let nb = clamp(coord + vec2i(ox, oy), vec2i(0), last_trace);
        let sf = textureLoad(t_trace_far, nb, 0);
        let sn = textureLoad(t_trace_near, nb, 0);
        far_min = min(far_min, sf);
        far_max = max(far_max, sf);
        near_min = min(near_min, sn);
        near_max = max(near_max, sn);
      }
    }
    previous = CloudReconstructionSample(
      clamp(previous.far, far_min, far_max),
      clamp(previous.near, near_min, near_max),
      previous.depthMeters,
    );
  }
  let result = cloud_reconstruct_coherent_sample(current, previous, pixel, phase, previous_uv,
    history_valid, 1.0, 1.0, 0.0, cloud.environment.w);
  return ReconstructOutput(result.far, result.near, min(result.depthMeters * __FX_RTPL_1__, __FX_RTPL_2__));
}

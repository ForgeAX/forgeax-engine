// VolumetricRenderTarget.usf:ReconstructVolumetricRenderTargetPS. History RGB
// changes exposure, but transmittance and distances are exposure independent.
@group(0) @binding(2) var current_color: texture_2d<f32>;
@group(0) @binding(3) var current_depth: texture_2d<f32>;
@group(0) @binding(4) var previous_color: texture_2d<f32>;
@group(0) @binding(5) var previous_depth: texture_2d<f32>;
@group(0) @binding(6) var vrt_linear: sampler;

struct CloudReconstruction {
  color: vec4f,
  depth: vec4f,
  closest: vec4f,
};

fn cloud_load_current(p: vec2i) -> CloudReconstruction {
  return CloudReconstruction(textureLoad(current_color, p, 0), textureLoad(current_depth, p, 0),
    cloud_load_closest(p));
}

fn cloud_bilinear_current(uv: vec2f) -> CloudReconstruction {
  let coord = cloud_safe_uv(uv, cloud.trace.xy);
  return CloudReconstruction(textureSampleLevel(current_color, vrt_linear, coord, 0.0),
    textureSampleLevel(current_depth, vrt_linear, coord, 0.0), cloud_sample_closest(coord));
}

fn cloud_previous_uv(uv: vec2f, depth_km: f32) -> vec2f {
  // SceneView.cpp:2900-2904 constructs ClipToPrevClip without either TAA jitter.
  // UE treats this representative ray depth as axial depth in ConvertToDeviceZ.
  let p = cloud_unproject(cloud.inv_view_proj, uv, 0.5);
  let center = cloud_unproject(cloud.inv_view_proj, vec2f(0.5), 0.5);
  let relative = p * ((depth_km * 1000.0) / length(center));
  let prev = cloud.prev_view_proj * vec4f(relative, 1.0);
  return prev.xy / prev.w * vec2f(0.5, -0.5) + vec2f(0.5);
}

fn cloud_reprojected(coordinate: vec2f, depth: vec4f) -> CloudReconstruction {
  let correction = vec4f(vec3f(cloud.history.y), 1.0);
  return CloudReconstruction(textureSampleLevel(previous_color, vrt_linear, coordinate, 0.0) * correction,
    depth, cloud_sample_prior_closest(coordinate) * correction);
}

fn cloud_checked(value: CloudReconstruction) -> CloudReconstruction {
  let max_float = vec4f(3.402823e38);
  if all(abs(value.color) <= max_float) && all(abs(value.closest) <= max_float) &&
      all(abs(value.depth.xy) <= max_float.xy) { return value; }
  return CloudReconstruction(CLOUD_CLEAR, vec4f(1000.0), CLOUD_CLEAR);
}

const CLOUD_NEIGHBORS = array<vec2i, 8>(
  vec2i(1,0), vec2i(1,1), vec2i(0,1), vec2i(-1,1),
  vec2i(-1,0), vec2i(-1,-1), vec2i(0,-1), vec2i(1,-1));

fn cloud_neighbor(center: vec2i, n: u32) -> vec2i {
  // SafeLoadTracingVolumetric* receives an unsigned texel coordinate.
  let coord = vec2u(center + CLOUD_NEIGHBORS[n]);
  return vec2i(min(coord, vec2u(cloud.trace.xy) - 1u));
}

// The non-MinMax branch reads raw history depths again after fixing the new sample.
// Depth discontinuities select the neighbor with the closest *scene* distance.
fn cloud_checker_reconstruct(pixel: vec2i, center: vec2i, current: CloudReconstruction,
    old: CloudReconstruction, max_depth_km: f32) -> CloudReconstruction {
  let uv = vec2f(center) * cloud.trace.zw + cloud.jitter.xy;
  // ReconstructVolumetricRenderTargetPS uses the raw checker Z, unlike the
  // clamped trace output. Infinite projection maps a sky pixel to homogeneous
  // w=0. No finite depth comparison exists there. Avoid dividing by zero.
  // For finite projections, clamp to the same FixupDepthDataSafe ceiling as
  // current/history depth so off-axis sky rays (far * sec(theta)) do not false-
  // trigger depth discontinuity against center-clamped old.depth.y.
  let checker_z = cloud_checker_depth(pixel);
  let h = cloud.inv_view_proj * vec4f(cloud_ndc(uv), checker_z, 1.0);
  let has_distance = checker_z > 0.0 && h.w != 0.0;
  let pixel_km = select(max_depth_km, min(length(h.xyz / select(1.0, h.w, has_distance)) * 0.001, max_depth_km), has_distance);
  if has_distance && abs(pixel_km - old.depth.y) > pixel_km * 0.1 {
    var best = old;
    var distance = 99999999.0;
    for (var i = 0u; i < 8u; i += 1u) {
      let coord = cloud_neighbor(center, i);
      let neighbor = textureLoad(current_depth, coord, 0);
      let delta = abs(min(neighbor.y, max_depth_km) - pixel_km);
      if delta < distance {
        distance = delta;
        best.color = textureLoad(current_color, coord, 0);
        best.depth = neighbor;
      }
    }
    return best;
  }
  if cloud.limits.z == 0.0 { return old; }
  var lo = current.color;
  var hi = current.color;
  var min_depth = current.depth;
  var max_depth = current.depth;
  for (var i = 0u; i < 8u; i += 1u) {
    let neighbor = cloud_load_current(cloud_neighbor(center, i));
    lo = min(lo, neighbor.color);
    hi = max(hi, neighbor.color);
    min_depth = min(min_depth, neighbor.depth);
    max_depth = max(max_depth, neighbor.depth);
  }
  return CloudReconstruction(clamp(old.color, lo, hi), clamp(old.depth, min_depth, max_depth), CLOUD_CLEAR);
}

fn cloud_reconstruct(sv: vec2f) -> CloudReconstruction {
  let uv = sv * cloud.output.zw;
  if cloud.history.x == 0.0 { return cloud_bilinear_current(uv); }

  let pixel = vec2i(sv);
  let divisor = i32(cloud.phase.z);
  let center = pixel / divisor;
  let traced = all(pixel - center * divisor == vec2i(cloud.phase.xy));
  var current = cloud_load_current(center);
  let previous_uv = cloud_previous_uv(uv, current.depth.x);
  let valid = all(previous_uv > vec2f(0.0)) && all(previous_uv < vec2f(1.0))
    && current.depth.x >= cloud.limits.x;
  let previous_coord = cloud_safe_uv(previous_uv, cloud.history.zw);

  if cloud.view.x == 2.0 {
    if traced { return current; }
    if !valid {
      let shift = (vec2f((cloud.phase.z - 1.0) * 0.5) - cloud.phase.xy) * cloud.output.zw;
      return cloud_bilinear_current(uv + shift);
    }
    return cloud_reprojected(previous_coord, textureSampleLevel(previous_depth, vrt_linear, previous_coord, 0.0));
  }

  // FixupDepthDataSafe caps a new trace at the world distance of the smallest
  // positive binary16 device Z for infinite reverse-Z projections. Finite
  // projections map sky (z == 0) directly to CLOUD_MAX_KM and must not clamp
  // cloud or sky distances down to the camera far plane.
  let infinite_far = abs((cloud.inv_view_proj * vec4f(0.0, 0.0, 0.0, 1.0)).w) <= 1.0e-12;
  let sky_depth = select(
    CLOUD_MAX_KM,
    length(cloud_unproject(cloud.inv_view_proj, vec2f(0.5), 5.9604645e-8)) * 0.001,
    infinite_far,
  );
  let max_depth = vec4f(min(CLOUD_MAX_KM, sky_depth));
  current.depth = min(current.depth, max_depth);
  if traced { return current; }
  if CLOUD_MIN_MAX {
    let depth = min(textureSampleLevel(previous_depth, vrt_linear, previous_coord, 0.0), max_depth);
    let edge = any(current.depth.yzw < vec3f(cloud.limits.y)) || any(depth.yzw < vec3f(cloud.limits.y));
    let nearest = abs(current.depth.z - current.depth.y) < abs(current.depth.w - current.depth.y);
    if edge && ((abs(current.depth.z - current.depth.w) > 2.0 && nearest)
        || abs(depth.y - current.depth.y) > 2.0) { return current; }
    if !valid { return cloud_bilinear_current(uv); }
    if abs(current.depth.z - depth.z) > 1.0 { return current; }
    return cloud_checked(cloud_reprojected(previous_coord, depth));
  }
  if !valid { return cloud_bilinear_current(uv); }
  let old = cloud_reprojected(previous_coord, textureSampleLevel(previous_depth, vrt_linear, previous_coord, 0.0));
  return cloud_checked(cloud_checker_reconstruct(pixel, center, current, old, max_depth.x));
}

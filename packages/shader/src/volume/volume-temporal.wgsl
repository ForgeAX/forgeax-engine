#define_import_path forgeax_view::volume_temporal

struct VolumeTemporalView {
  _prefix : array<vec4<f32>, 6>, cameraPos : vec4<f32>, _lightViewProjA : mat4x4<f32>, inverseViewProj : mat4x4<f32>,
  _middle : array<vec4<f32>, 34>, temporalCurrentViewProj : mat4x4<f32>, temporalPreviousViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>, temporalPreviousCameraPos : vec4<f32>,
};
struct VolumeParams {
  bounds_min : vec4<f32>, bounds_max : vec4<f32>, extinction : vec4<f32>, albedo : vec4<f32>,
  emission : vec4<f32>, light_direction : vec3<f32>, global_view_depth : f32, light_color : vec4<f32>, optics : vec4<f32>,
  simulation : vec4<f32>,
};

@group(0) @binding(0) var current : texture_2d<f32>;
@group(0) @binding(1) var accepted : texture_2d<f32>;
@group(0) @binding(2) var pending : texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> volume_params : VolumeParams;
@group(0) @binding(4) var<uniform> volume_view : VolumeTemporalView;

@group(0) @binding(5) var current_endpoint : texture_2d<f32>;
@group(0) @binding(6) var previous_endpoint : texture_2d<f32>;

fn unproject(ndc : vec2<f32>, z : f32) -> vec3<f32> {
  let p = volume_view.inverseViewProj * vec4<f32>(ndc, z, 1.0);
  return p.xyz / p.w;
}

fn bilinear(prior_uv : vec2<f32>, size : vec2<u32>, expected : f32, support : f32, center : vec4<f32>) -> vec4<f32> {
  let position = prior_uv * vec2<f32>(size) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(position));
  let fraction = fract(position);
  var total = 0.0;
  var sum = vec4<f32>(0.0);
  for (var tap = 0; tap < 4; tap++) {
    let corner = vec2<i32>(tap % 2, tap / 2);
    let coord = clamp(base + corner, vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
    let stored = textureLoad(previous_endpoint, coord, 0).x;
    if (stored > 0.0 && abs(stored - expected) <= support) {
      let weights = select(vec2<f32>(1.0) - fraction, fraction, corner == vec2<i32>(1));
      let weight = weights.x * weights.y;
      sum += textureLoad(accepted, coord, 0) * weight;
      total += weight;
    }
  }
  // Do not normalize UV roundoff into a full history sample after rejecting
  // the other taps. Convert one f32 epsilon to texels on the longer axis.
  let uv_roundoff = f32(max(size.x, size.y)) * 1.1920929e-7;
  if (total > uv_roundoff) { return sum / total; }
  return center;
}

// UE's FixupHistoryUV rejects occluded taps before filtering the scattering
// field. Here each tap already includes the entire integral to a receiver.
// Reject shorter AND longer paths or a disocclusion will import distant fog.
fn reproject_history(uv : vec2<f32>, size : vec2<u32>, radius : f32, center : vec4<f32>) -> vec4<f32> {
  let ndc = uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let near_point = unproject(ndc, 1.0);
  let direction = normalize(unproject(ndc, 0.5) - near_point);
  let eye = volume_view.cameraPos.xyz;
  // Closest point on the ray to the eye also covers orthographic views.
  let offset = near_point - eye;
  let lateral = offset - direction * dot(offset, direction);
  let axial = sqrt(max(0.0, radius * radius - dot(lateral, lateral)));
  let endpoint = eye + lateral + direction * axial;
  let previous = volume_view.temporalPreviousViewProj * vec4<f32>(endpoint, 1.0);
  if (previous.w <= 0.0 || previous.z < 0.0 || previous.z > previous.w) {
    return center;
  }
  let prior_uv = previous.xy / previous.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  if (any(prior_uv < vec2<f32>(0.0)) || any(prior_uv >= vec2<f32>(1.0))) {
    return center;
  }
  // Use the projected half-cell diagonal as spatial support in world units.
  let clip = volume_view.temporalCurrentViewProj * vec4<f32>(endpoint, 1.0);
  let half_cell = volume_view.inverseViewProj * vec4<f32>(clip.w / vec2<f32>(size), 0.0, 0.0);
  let support = length(half_cell.xyz);
  let expected = distance(endpoint, volume_view.temporalPreviousCameraPos.xyz);
  return bilinear(prior_uv, size, expected, support, center);
}

@compute @workgroup_size(8, 8, 1)
fn volume_temporal(@builtin(global_invocation_id) id : vec3<u32>) {
  let size = textureDimensions(current);
  if (any(id.xy >= size)) { return; }
  let uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(size);
  let center = textureLoad(current, vec2<i32>(id.xy), 0);
  let radius = textureLoad(current_endpoint, vec2<i32>(id.xy), 0).x;
  if (volume_params.optics.w < 0.5 || volume_view.temporalPreviousCameraPos.w < 0.5 || radius <= 0.0) {
    textureStore(pending, id.xy, center);
    return;
  }
  var lower = center;
  var upper = center;
  for (var oy = -1i; oy <= 1i; oy = oy + 1i) {
    for (var ox = -1i; ox <= 1i; ox = ox + 1i) {
      let coord = clamp(vec2<i32>(id.xy) + vec2<i32>(ox, oy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
      let neighbor = textureLoad(current, coord, 0);
      lower = min(lower, neighbor);
      upper = max(upper, neighbor);
    }
  }
  let prior = reproject_history(uv, size, radius, center);
  let history_weight = pow(0.875, max(1.0, volume_params.simulation.y * 60.0));
  let output = mix(center, clamp(prior, lower, upper), history_weight);
  textureStore(pending, id.xy, output);
}

// VolumetricRenderTarget.usf:ComposeVolumetricRTOverScenePS. Blended into scene
// color with source One, destination SourceAlpha. The alpha channel is transmittance.
@group(0) @binding(2) var volume_color: texture_2d<f32>;
@group(0) @binding(3) var volume_depth: texture_2d<f32>;
@group(0) @binding(4) var volume_linear: sampler;

fn cloud_bilinear_depth(uv: vec2f) -> vec4f {
  return textureSampleLevel(volume_depth, volume_linear, cloud_safe_uv(uv, cloud.output.xy), 0.0);
}

fn cloud_bilinear_color(uv: vec2f) -> vec4f {
  return textureSampleLevel(volume_color, volume_linear, cloud_safe_uv(uv, cloud.output.xy), 0.0);
}

// Integrate late fog once in the main view, after any depth-aware accumulation.
fn cloud_late_fog(uv: vec2f, depth_km: f32, value: vec4f) -> vec4f {
  if cloud.transport.y == 0.0 || value.a >= 1.0 { return value; }
  let scene_uv = uv * cloud.output.xy * cloud.scene.zw / cloud.compose.x;
  let relative = cloud_ray(cloud.inv_scene, scene_uv).direction * (depth_km * 1000.0);
  let fogged = cloud_fog_transport(relative, vec4f(value.rgb * cloud.exposure.y, value.a));
  return vec4f(fogged.rgb * cloud.exposure.x, value.a);
}

fn cloud_filtered(uv: vec2f) -> vec4f {
  return cloud_late_fog(uv, cloud_bilinear_depth(uv).x, cloud_bilinear_color(uv));
}

// RandomPCG.ush:Rand3DPCG16. Perturbations are used by upsampling modes 1 and 3
// and the underwater refraction background. STBN for the trace is independent.
fn cloud_offset(pixel: vec2u, i: u32) -> vec2f {
  let offsets = array<u32, 4>(0u, 8u, 16u, 32u);
  var v = vec3u(pixel, u32(cloud.jitter.z) + offsets[i]) * 1664525u + vec3u(1013904223u);
  for (var round_id = 0u; round_id < 2u; round_id += 1u) {
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
  }
  let offset = vec2f(v.xy >> vec2u(16u)) * (2.0 / 65536.0) - 1.0;
  let scale = vec2f(1.0, cloud.scene.x * cloud.scene.w) * cloud.scene.zw * cloud.compose.y;
  return normalize(offset) * scale;
}

fn cloud_noisy(uv: vec2f, pixel: vec2u, distance_km: f32, depth_test: bool) -> vec4f {
  var sum = vec4f(0.0);
  var count = 0.0;
  for (var i = 0u; i < 4u; i += 1u) {
    let coord = uv + cloud_offset(pixel, i);
    let depth = cloud_bilinear_depth(coord).x;
    if !depth_test || distance_km > depth {
      sum += cloud_late_fog(coord, depth, cloud_bilinear_color(coord));
      count += 1.0;
    }
  }
  if count == 0.0 { return CLOUD_CLEAR; }
  return sum / count;
}

fn cloud_refraction(uv: vec2f, pixel: vec2u, distance_km: f32) -> vec4f {
  let last = vec2i(cloud.output.xy) - 1;
  // The second footprint is only tried when no sample in the first is visible.
  for (var attempt = 0; attempt < 2; attempt += 1) {
    var sum = vec4f(0.0);
    var count = 0.0;
    var depth_sum = 0.0;
    for (var i = 0u; i < 4u; i += 1u) {
      let offset = cloud_offset(pixel, i);
      let sample_uv = uv + select(offset, offset.yx * 3.0, attempt == 1);
      let coord = clamp(vec2i(sample_uv * cloud.output.xy), vec2i(0), last);
      let depth = textureLoad(volume_depth, coord, 0);
      if distance_km > depth.x - 0.001 && depth.x < depth.y {
        depth_sum += depth.x;
        sum += textureLoad(volume_color, coord, 0);
        count += 1.0;
      }
    }
    if count > 0.0 { return cloud_late_fog(uv, depth_sum / count, sum / count); }
  }
  return CLOUD_CLEAR;
}

struct CloudFootprint {
  coord: array<vec2i, 4>,
  front: vec4f,
  scene: vec4f,
  nearest: vec4f,
  farthest: vec4f,
  uv: vec2f,
};

fn cloud_footprint(pixel: vec2i) -> CloudFootprint {
  let divisor = i32(cloud.compose.y);
  let center = pixel / divisor;
  let offset = select(vec2i(1), vec2i(-1), center * divisor == pixel);
  let last = vec2i(cloud.output.xy) - 1;
  var taps: CloudFootprint;
  taps.coord[0] = center;
  taps.coord[1] = clamp(center + vec2i(offset.x, 0), vec2i(0), last);
  taps.coord[2] = clamp(center + offset, vec2i(0), last);
  taps.coord[3] = clamp(center + vec2i(0, offset.y), vec2i(0), last);
  taps.uv = (vec2f(center) + 0.5 + vec2f(offset) * 0.25) * cloud.output.zw;
  for (var i = 0u; i < 4u; i += 1u) {
    let depth = textureLoad(volume_depth, taps.coord[i], 0);
    taps.front[i] = depth.x;
    taps.scene[i] = depth.y;
    taps.nearest[i] = depth.z;
    taps.farthest[i] = depth.w;
  }
  return taps;
}

fn cloud_max4(v: vec4f) -> f32 { return max(max(v.x, v.y), max(v.z, v.w)); }
fn cloud_min4(v: vec4f) -> f32 { return min(min(v.x, v.y), min(v.z, v.w)); }

fn cloud_bilateral(taps: CloudFootprint, uv: vec2f, pixel_km: f32, water: bool) -> vec4f {
  let distance = min(pixel_km, cloud_max4(taps.scene));
  let diff = abs(distance - taps.scene);
  if cloud_max4(diff) <= distance * 0.1 { return cloud_filtered(taps.uv); }

  var weights = vec4f(0.0);
  // A far water edge can straddle unrendered neighboring texels.
  let sky = taps.scene > vec4f(500.0);
  if water && any(sky) && !all(sky) && distance > 1.0 {
    weights = select(vec4f(0.0), vec4f(1.0), taps.scene > vec4f(distance - 0.001));
  }
  if !water || (!any(weights > vec4f(0.0)) && any(taps.front < vec4f(pixel_km))) {
    weights = 1.0 / (1.0 + 1000.0 * diff);
  }
  let sum = dot(weights, vec4f(1.0));
  if sum <= 0.0 { return CLOUD_CLEAR; }
  weights /= sum;
  var value = vec4f(0.0);
  for (var i = 0u; i < 4u; i += 1u) {
    value += weights[i] * textureLoad(volume_color, taps.coord[i], 0);
  }
  return cloud_late_fog(uv, dot(weights, taps.front), value);
}

fn cloud_minmax_upsample(taps: CloudFootprint, distance: f32, water: bool) -> vec4f {
  if water && !any(taps.front < vec4f(distance)) { return CLOUD_CLEAR; }
  if all(taps.front > vec4f(distance + 0.001)) { return CLOUD_CLEAR; }
  let front = all(taps.front <= taps.nearest);
  let far = cloud_max4(max(taps.farthest, taps.nearest));
  let near = cloud_min4(min(taps.farthest, taps.nearest));
  let distant = min(near, cloud_min4(taps.scene)) >= cloud.limits.y;
  if water || (front && (far - near < 1.0 || distant)) { return cloud_filtered(taps.uv); }

  var best = abs(distance - taps.farthest[0]);
  var coord = taps.coord[0];
  var closest = false;
  var depth = taps.farthest[0];
  for (var i = 0u; i < 4u; i += 1u) {
    let a = abs(distance - taps.farthest[i]);
    let b = abs(distance - taps.nearest[i]);
    if min(a, b) < best {
      best = min(a, b);
      coord = taps.coord[i];
      closest = b < a;
      depth = select(taps.farthest[i], taps.nearest[i], closest);
    }
  }
  var value = vec4f(0.0);
  if closest { value = cloud_near_color(coord); }
  else { value = textureLoad(volume_color, coord, 0); }
  return cloud_late_fog(vec2f(coord) * cloud.output.zw, depth, value);
}

fn cloud_compose(sv: vec2f, sample_index: u32) -> vec4f {
  let pixel = vec2i(sv);
  let uv = sv * cloud.output.zw * cloud.compose.x;
  let mode = u32(cloud.view.y);
  if mode == 0u {
    let coord = min(vec2i(uv * cloud.output.xy), vec2i(cloud.output.xy) - 1);
    return cloud_late_fog(uv, cloud_bilinear_depth(uv).x, cloud_near_color(coord));
  }
  if mode == 1u { return cloud_noisy(uv, vec2u(pixel), 0.0, false); }

  let scene_uv = sv * cloud.scene.zw;
  var depth_pixel = pixel;
  var water_uv = uv;
  if CLOUD_REFRACTION {
    // The SLW copy has its own paired color/depth extent. The scene extent
    // is internal resolution, independent of the display or TSR output size.
    let extent = vec2f(textureDimensions(scene_depth));
    water_uv *= cloud.scene.xy / extent;
    depth_pixel = clamp(vec2i(water_uv * extent), vec2i(0), vec2i(extent) - 1);
  }
  let z = cloud_scene_z(depth_pixel, sample_index);
  var pixel_km = cloud_distance_km(cloud.inv_scene, scene_uv, z);
  if CLOUD_REFRACTION && z > 0.0 {
    // VolumetricRenderTarget.usf:868-887 places the point along a normalized
    // ray at linear view depth. In a perspective view clip W is linear depth.
    let h = cloud.inv_scene * vec4f(cloud_ndc(scene_uv), max(z, 1.0e-12), 1.0);
    pixel_km = min(abs(0.001 / h.w), CLOUD_MAX_KM);
  }
  if pixel_km < cloud.clip.x * 0.001 { return CLOUD_CLEAR; }
  if mode == 2u {
    let depth = cloud_bilinear_depth(uv).x;
    if pixel_km <= depth { return CLOUD_CLEAR; }
    return cloud_late_fog(uv, depth, cloud_bilinear_color(uv));
  }
  if mode == 3u { return cloud_noisy(uv, vec2u(pixel), pixel_km, true); }
  if CLOUD_REFRACTION { return cloud_refraction(water_uv, vec2u(pixel), pixel_km); }

  let water = cloud.limits.w > 0.0 || cloud_water_pixel(pixel, z);
  let taps = cloud_footprint(pixel);
  if CLOUD_MIN_MAX { return cloud_minmax_upsample(taps, pixel_km, water); }
  return cloud_bilateral(taps, scene_uv, pixel_km, water);
}

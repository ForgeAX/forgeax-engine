#define_import_path sea_finishing::weather_rain
#import forgeax_material::parameters::{material, surfaceMap, boatSurfaceMap, depthTexture, depthTexture_sampler}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex, surfaceEmissionOnly}

fn rainHash(p: vec3<f32>) -> f32 {
  return fract(sin(dot(p, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453);
}

fn rainHeightFromMap(heightMap: texture_2d<f32>, xz: vec2<f32>, bounds: vec4<f32>, heightMax: f32) -> f32 {
  let uv = (xz - bounds.xz) / (bounds.yw - bounds.xz);
  if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { return 0.0; }
  let dims = textureDimensions(heightMap);
  let pixel = min(vec2<u32>(uv * vec2<f32>(dims)), dims - vec2<u32>(1u));
  let encoded = textureLoad(heightMap, vec2<i32>(pixel), 0).rg;
  return dot(round(encoded * 255.0), vec2<f32>(256.0, 1.0)) / 65535.0 * heightMax;
}

fn rainBoatHeight(xz: vec2<f32>) -> f32 {
  if (material.boatScale <= 0.0) { return 0.0; }
  let xAxis = material.boatAxisX;
  let yAxis = material.boatAxisY;
  let zAxis = material.boatAxisZ;
  let d = (xz - material.boatOrigin.xz) / material.boatScale;
  let det = xAxis.x * zAxis.z - xAxis.z * zAxis.x;
  if (abs(det) < 0.1) { return 0.0; }
  let inverseX = vec2<f32>(zAxis.z, -zAxis.x) / det;
  let inverseZ = vec2<f32>(-xAxis.z, xAxis.x) / det;
  var local = vec2<f32>(dot(d, inverseX), dot(d, inverseZ));
  var y = rainHeightFromMap(boatSurfaceMap, local, material.boatBounds, material.boatHeightMax);
  // A second sample accounts for the projected height of sloped decks and roofs as the boat pitches.
  let shifted = d - yAxis.xz * y;
  local = vec2<f32>(dot(shifted, inverseX), dot(shifted, inverseZ));
  y = rainHeightFromMap(boatSurfaceMap, local, material.boatBounds, material.boatHeightMax);
  if (y <= 0.0) { return 0.0; }
  return material.boatOrigin.y + (xAxis.y * local.x + yAxis.y * y + zAxis.y * local.y) * material.boatScale;
}

fn rainContactHeight(xz: vec2<f32>, frameTime: f32) -> f32 {
  let solid = max(rainHeightFromMap(surfaceMap, xz, material.surfaceBounds, material.surfaceHeightMax), rainBoatHeight(xz));
  if (solid > 0.0) { return solid; }
  let uv = (xz - material.depthBounds.xz) / (material.depthBounds.yw - material.depthBounds.xz);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  let coastBlend = smoothstep(0.0, material.depthEdgeFeatherFraction, edge);
  let sampled = textureSampleLevel(depthTexture, depthTexture_sampler, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).r * material.depthEncodingMeters;
  let depth = mix(material.fixedWaterDepth, sampled, coastBlend);
  let attenuation = 1.0 - exp(-max(depth, 0.0) / max(material.waveMaskDepth * 0.5, 0.001));
  let waves = array<vec4<f32>, 16>(material.waterWave0, material.waterWave1, material.waterWave2, material.waterWave3, material.waterWave4, material.waterWave5, material.waterWave6, material.waterWave7, material.waterWave8, material.waterWave9, material.waterWave10, material.waterWave11, material.waterWave12, material.waterWave13, material.waterWave14, material.waterWave15);
  var height = 0.0;
  for (var i = 0; i < 16; i++) {
    let wave = waves[i];
    height += wave.z * cos(dot(wave.xy, xz) - wave.w * frameTime);
  }
  return material.waterBaseHeight + height * attenuation;
}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  let corner = input.uv0 - vec2<f32>(0.5);
  let seed = round((input.positionOS - vec3<f32>(corner.x * material.rainWidth, corner.y * material.streakLength, 0.0)) * 128.0) / 128.0;
  var out = surfaceVertex(input);
  // Hidden drops collapse to a point. uv1 carries opacity/splash mode; uv2 carries splash age/seed.
  out.positionOS = vec3<f32>(0.0);
  out.uv1 = vec2<f32>(0.0);
  out.uv2 = vec2<f32>(0.0);
  if (material.rainIntensity <= 0.0 || rainHash(seed) >= material.rainIntensity) {
    return out;
  }
  let velocity = vec3<f32>(material.wind.x, -material.fallSpeed, material.wind.y);
  let moved = seed + velocity * input.frameTime;
  let cameraOrigin = material.cameraOrigin;
  // A world-aligned, repeating volume follows the camera without making drops stick to it.
  let offset = (fract((moved - cameraOrigin) / material.volume + 0.5) - 0.5) * material.volume;
  let center = cameraOrigin + offset;
  let distance = length(offset);
  if (distance <= material.nearFade.x || distance >= material.farFade.y) {
    return out;
  }
  let distanceFade = smoothstep(material.nearFade.x, material.nearFade.y, distance)
    * (1.0 - smoothstep(material.farFade.x, material.farFade.y, distance));
  let contactY = rainContactHeight(center.xz, input.frameTime);
  if (center.y <= contactY) {
    let approximateAge = (contactY - center.y) / material.fallSpeed;
    if (approximateAge > material.splashAge) { return out; }
    let hitXZ = center.xz - material.wind * approximateAge;
    let hitY = rainContactHeight(hitXZ, input.frameTime);
    let age = (hitY - center.y) / material.fallSpeed / material.splashAge;
    if (age < 0.0 || age >= 1.0) { return out; }
    let radius = material.splashRadius * mix(0.25, 1.0, age);
    let height = material.splashHeight * (0.25 + 0.75 * 4.0 * age * (1.0 - age));
    let horizontal = cameraOrigin.xz - hitXZ;
    let side = vec2<f32>(horizontal.y, -horizontal.x) / max(length(horizontal), 1e-4);
    let p = vec3<f32>(hitXZ.x, hitY + material.splashSurfaceOffset + input.uv0.y * height, hitXZ.y)
      + vec3<f32>(side.x, 0.0, side.y) * corner.x * radius * 2.0;
    out.positionOS = p - cameraOrigin;
    out.uv1 = vec2<f32>(material.splashOpacity * (1.0 - age) * distanceFade, 1.0);
    out.uv2 = vec2<f32>(age, rainHash(seed + vec3<f32>(3.0, 5.0, 11.0)));
    return out;
  }
  let up = normalize(-velocity);
  let side = normalize(cross(up, -offset) + vec3<f32>(0.0001, 0.0, 0.0));
  let variation = mix(0.6, 1.4, rainHash(seed + vec3<f32>(7.0, 13.0, 1.0)));
  var p = center + side * corner.x * material.rainWidth * variation
    + up * corner.y * material.streakLength * variation;
  p.y = max(p.y, contactY);
  out.positionOS = p - cameraOrigin;
  out.uv1.x = material.opacity * distanceFade;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let alpha = input.uv1.x;
  if (input.uv1.y > 0.5) {
    let p = input.uv0 - vec2<f32>(0.5, 0.0);
    let age = input.uv2.x;
    let seed = input.uv2.y;
    var drops = 0.0;
    for (var i = 0; i < 5; i++) {
      let random = rainHash(vec3<f32>(f32(i), seed * 177.0, 7.0));
      let side = (f32(i) - 2.0) * 0.19;
      let center = vec2<f32>(side * mix(0.65, 1.0, age), mix(0.18, 0.84, random));
      let d = length((p - center) * vec2<f32>(1.0, 0.70));
      let radius = mix(0.035, 0.075, random);
      drops = max(drops, 1.0 - smoothstep(radius * 0.3, radius, d));
    }
    let contact = (1.0 - smoothstep(0.05, 0.25, length(p * vec2<f32>(1.0, 2.0))))
      * (1.0 - smoothstep(0.0, 0.35, age));
    return surfaceEmissionOnly(input, material.rainColor, max(drops, contact) * alpha);
  }
  let edge = 1.0 - smoothstep(0.12, 0.5, abs(input.uv0.x - 0.5));
  let ends = smoothstep(0.0, 0.18, input.uv0.y) * (1.0 - smoothstep(0.55, 1.0, input.uv0.y));
  return surfaceEmissionOnly(input, material.rainColor, alpha * edge * ends);
}


struct CloudFrame {
  inv_view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  camera: vec4f,              // xyz camera meters, w frame index
  layer: vec4f,               // bottom, thickness, entry limit, trace limit (meters)
  optical: vec4f,             // layout scale m, signed coverage, extinction 1/m, skip empty
  albedo: vec4f,              // rgb albedo, a material AO
  weights: vec4f,             // layout, mask, profile, body
  wind_erosion: vec4f,        // xyz wind offset meters, w erosion weight
  probe: vec4f,               // diagnostic mode, pixel x, pixel y, use detail
  sampling: vec4f,            // view sample budget, loop cap, stop transmittance, blue noise
  phase: vec4f,               // g, g2, blend
  multiple_scattering: vec4f, // contribution, occlusion, eccentricity, extra octaves
  shadow: vec4f,              // self shadow, secondary samples, secondary distance m
  mode0: vec4f,               // checker phase xy, trace size xy
  map_origin: vec4f,          // xyz light-plane origin, w extent m
  map_right: vec4f,           // xyz axis, w far depth m
  map_up: vec4f,              // xyz axis, w bias m
  map_direction: vec4f,       // xyz direction to light, w strength
  map_settings: vec4f,        // Beer map lighting, cast, map samples, surface strength
  sky_ambient: vec4f,         // rgb sky radiance
  environment: vec4f,         // unused, sky enabled, history valid, disocclusion limit m
  sun_direction: vec4f,       // xyz direction to light
  sun_illuminance: vec4f,     // rgb
  emissive: vec4f,            // rgb analytic emission per meter
  material: array<vec4f, 8>,  // program medium parameters, packed by the cook's slot table
  ground_solar: vec4f,        // rgb ground-level solar transmittance, w unused
  atmosphere_origin_radius: vec4f, // xyz planet origin km, w planet radius km
  atmosphere_geometry: vec4f,      // x atmosphere height km, yzw unused
  fog_color_density: vec4f,        // xyz fog color, w density (negative for exp2, linear far when maxOpacity < 0)
  fog_height_opacity: vec4f,       // x heightFalloff (or linear near), y maxOpacity (negative for linear), z aerialFadeEnabled, w fogEnabled
  view_sampling: vec4f,       // x distance to full view budget (m), y minimum view steps
};
@group(0) @binding(0) var<uniform> cloud: CloudFrame;

struct CloudVertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> CloudVertex {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return CloudVertex(vec4f(p * 2.0 - 1.0, 0.0, 1.0), vec2f(p.x, 1.0 - p.y));
}

fn cloud_radius_meters() -> f32 {
  return cloud.atmosphere_origin_radius.w * 1000.0;
}

struct CloudRay { origin: vec3f, direction: vec3f }

fn cloud_view_ray(uv: vec2f) -> CloudRay {
  let h = cloud.inv_view_proj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
  return CloudRay(cloud.camera.xyz, normalize(h.xyz / h.w - cloud.camera.xyz));
}

// Use the same local ground origin and sphere as the atmosphere. Mirrored cameras
// below the ground still observe clouds from the surface.
fn cloud_planet_position(positionMeters: vec3f) -> vec3f {
  let relative = positionMeters - cloud.atmosphere_origin_radius.xyz * 1000.0;
  let center_to_eye = relative + vec3f(0.0, cloud_radius_meters(), 0.0);
  let radius = length(center_to_eye);
  if radius < cloud_radius_meters() {
    return select(vec3f(0.0, cloud_radius_meters(), 0.0),
      center_to_eye * ((cloud_radius_meters() + 1.0) / max(radius, 0.001)), radius > 0.001);
  }
  return center_to_eye;
}

fn cloud_controls() -> CloudDensityControls {
  return CloudDensityControls(cloud.optical.x, cloud.optical.y, cloud.optical.z, cloud.albedo,
    cloud.weights.x, cloud.weights.y, cloud.weights.z, cloud.weights.w, cloud.wind_erosion.w);
}

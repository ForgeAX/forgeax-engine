import {
  CLOUD_KERNEL_PRELUDE_WGSL,
  CLOUD_KERNEL_REFERENCE_MEDIUM_WGSL,
  CLOUD_KERNEL_TRACE_WGSL,
} from '@forgeax/engine-shader';

/**
 * Where a layer's density comes from.
 * - `procedural`: renderer noise for a layer without a cooked material.
 * - `analytic`: one cooked uniform sample filling the shell.
 * - `sampled`: the cooked layout, mask, height profile and body noise textures.
 */
export type CloudKernelMedium = 'procedural' | 'analytic' | 'sampled' | 'program';

export interface CloudKernelProgramTextureBinding {
  readonly name: string;
  readonly dimension: '2d' | '3d';
}

/** `vec4f` slots of `CloudFrame.material`; the cooked medium module unpacks the same count. */
export const CLOUD_FRAME_MATERIAL_VEC4S = 8;

/** Float offsets of `CloudFrame`; every member is one `vec4f` unless noted. */
export const CLOUD_FRAME = {
  invViewProj: 0,
  prevViewProj: 16,
  camera: 32,
  layer: 36,
  optical: 40,
  albedo: 44,
  weights: 48,
  windErosion: 52,
  probe: 56,
  sampling: 60,
  phase: 64,
  multipleScattering: 68,
  shadow: 72,
  mode0: 76,
  mapOrigin: 80,
  mapRight: 84,
  mapUp: 88,
  mapDirection: 92,
  mapSettings: 96,
  skyAmbient: 100,
  environment: 104,
  sunDirection: 108,
  sunIlluminance: 112,
  emissive: 116,
  /** `CLOUD_FRAME_MATERIAL_VEC4S` vec4f: parameters of a `program` medium. */
  material: 120,
  /** `vec4f`: rgb ground-level solar transmittance fallback, w reserved. */
  groundSolar: 152,
  /** `vec4f`: xyz planet origin (km), w planet radius (km) for `AtmosphereMedium`. */
  atmosphereOriginRadius: 156,
  /** `vec4f`: x atmosphere thickness (km), yzw reserved for `AtmosphereMedium`. */
  atmosphereGeometry: 160,
  floats: 164,
} as const;

const CLOUD_FRAME_WGSL = /* wgsl */ `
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

const CLOUD_PLANET_RADIUS_METERS: f32 = 6360000.0;

struct CloudRay { origin: vec3f, direction: vec3f }

fn cloud_view_ray(uv: vec2f) -> CloudRay {
  let h = cloud.inv_view_proj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
  return CloudRay(cloud.camera.xyz, normalize(h.xyz / h.w - cloud.camera.xyz));
}

// The planet surface is the plane y = 0 below the camera; a camera below it sees the layer
// from the surface.
fn cloud_planet_position(positionMeters: vec3f) -> vec3f {
  return vec3f(0.0, CLOUD_PLANET_RADIUS_METERS + max(positionMeters.y, 0.0), 0.0);
}

fn cloud_controls() -> CloudDensityControls {
  return CloudDensityControls(cloud.optical.x, cloud.optical.y, cloud.optical.z, cloud.albedo,
    cloud.weights.x, cloud.weights.y, cloud.weights.z, cloud.weights.w, cloud.wind_erosion.w);
}
`;

const PROCEDURAL_MEDIUM_WGSL = /* wgsl */ `
fn cloud_hash31(p: vec3f) -> f32 {
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let r = q + dot(q, q.yzx + 33.33);
  return fract((r.x + r.y) * r.z);
}

fn cloud_value_noise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let x00 = mix(cloud_hash31(i), cloud_hash31(i + vec3f(1.0, 0.0, 0.0)), u.x);
  let x10 = mix(cloud_hash31(i + vec3f(0.0, 1.0, 0.0)), cloud_hash31(i + vec3f(1.0, 1.0, 0.0)), u.x);
  let x01 = mix(cloud_hash31(i + vec3f(0.0, 0.0, 1.0)), cloud_hash31(i + vec3f(1.0, 0.0, 1.0)), u.x);
  let x11 = mix(cloud_hash31(i + vec3f(0.0, 1.0, 1.0)), cloud_hash31(i + vec3f(1.0, 1.0, 1.0)), u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  let h = point.heightFraction;
  if !(h > 0.0 && h < 1.0) { return vec4f(0.0); }
  let thickness = max(cloud.layer.y, 1.0);
  let gradient = smoothstep(0.0, 0.2, h) * (1.0 - smoothstep(0.65, 1.0, h));
  var p = (point.positionMeters + point.windOffsetMeters) / max(thickness * 0.45, 50.0);
  var sum = 0.0;
  var amplitude = 0.52;
  for (var octave = 0u; octave < 4u; octave += 1u) {
    sum += cloud_value_noise3(p) * amplitude;
    p *= 2.04;
    amplitude *= 0.48;
  }
  let threshold = clamp(0.46 - controls.coverageBias * 0.35, 0.05, 0.85);
  let density = smoothstep(threshold, min(threshold + 0.32, 0.99), sum) * gradient;
  return vec4f(density, density, 0.0, 0.0);
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  return MediumSample(conservative.x * controls.extinctionPerMeter, controls.albedo.rgb,
    vec3f(0.0), controls.albedo.a);
}
`;

const ANALYTIC_MEDIUM_WGSL = /* wgsl */ `
fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  return evaluate_uniform_conservative(
    MediumSample(controls.extinctionPerMeter, controls.albedo.rgb, cloud.emissive.rgb,
      controls.albedo.a),
    point.heightFraction,
  );
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  return evaluate_uniform_medium(
    MediumSample(controls.extinctionPerMeter, controls.albedo.rgb, cloud.emissive.rgb,
      controls.albedo.a),
    point.heightFraction,
  );
}
`;

// A cooked program material: the author's function is the medium. Occupancy is the layer alone,
// so each in-layer sample evaluates the function once.
const PROGRAM_MEDIUM_ADAPTER_WGSL = /* wgsl */ `
fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  return evaluate_uniform_conservative(
    MediumSample(1.0, vec3f(1.0), vec3f(0.0), 1.0), point.heightFraction);
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  if conservative.x <= 0.0 { return MediumSample(0.0, vec3f(0.0), vec3f(0.0), 1.0); }
  let authored = evaluateCloudMedium(
    CloudMediumContext(point.positionMeters, point.heightFraction, vec3f(0.0), vec3f(0.0),
      point.cameraRelativeMeters, point.windOffsetMeters),
    cloud_program_parameters(cloud.material));
  var extinction = max(authored.extinctionPerMeter, 0.0);
  // A layer extinction replaces a positive authored one.
  if controls.extinctionPerMeter >= 0.0 && extinction > 0.0 {
    extinction = controls.extinctionPerMeter;
  }
  return MediumSample(extinction, clamp(authored.albedo, vec3f(0.0), vec3f(1.0)),
    max(authored.emissivePerMeter, vec3f(0.0)), clamp(authored.materialAO, 0.0, 1.0));
}
`;

function mediumBindingsWgsl(medium: CloudKernelMedium, first: number): string {
  const body = medium === 'sampled' ? 'texture_3d<f32>' : 'texture_2d<f32>';
  return /* wgsl */ `
@group(0) @binding(${first}) var t_pattern: texture_2d<f32>;
@group(0) @binding(${first + 1}) var t_mask: texture_2d<f32>;
@group(0) @binding(${first + 2}) var t_profile: texture_2d<f32>;
@group(0) @binding(${first + 3}) var t_body: ${body};
@group(0) @binding(${first + 4}) var s_wrap: sampler;
`;
}

function programBindingsWgsl(
  first: number,
  textures?: readonly CloudKernelProgramTextureBinding[],
  samplerName?: string,
): string {
  if (textures === undefined || textures.length === 0) return '';
  const decls = textures.map(
    (tex, index) =>
      `@group(0) @binding(${first + index}) var ${tex.name}: ${tex.dimension === '3d' ? 'texture_3d<f32>' : 'texture_2d<f32>'};`,
  );
  decls.push(
    `@group(0) @binding(${first + textures.length}) var ${samplerName ?? 'cloudSampler'}: sampler;`,
  );
  return `${decls.join('\n')}\n`;
}

const CLOUD_KERNEL_ATMOSPHERE_STUB_PATTERN =
  /struct AtmosphereMedium \{ planet: vec4f \}\s*fn atmosphere_position\([\s\S]*?fn atmosphere_solar_transmittance\([\s\S]*?\}/;

const CLOUD_KERNEL_REAL_ATMOSPHERE_WGSL = /* wgsl */ `
struct AtmosphereMedium {
  originRadius: vec4f,
  geometry: vec4f,
};

fn atmosphere_position(medium: AtmosphereMedium, worldPosition: vec3f) -> vec3f {
  return worldPosition * 0.001 - medium.originRadius.xyz + vec3f(0.0, medium.originRadius.w, 0.0);
}

fn cloud_atmo_sphere(p: vec3f, direction: vec3f, radius: f32) -> vec2f {
  let b = dot(p, direction);
  let lengthP = length(p);
  let c = (lengthP - radius) * (lengthP + radius);
  let discriminant = b * b - c;
  if discriminant < 0.0 { return vec2f(-1.0); }
  let root = sqrt(discriminant);
  return vec2f(-b - root, -b + root);
}

fn cloud_atmo_planet_visibility(medium: AtmosphereMedium, p: vec3f, sun: vec3f) -> f32 {
  let radius = length(p);
  if radius <= medium.originRadius.w {
    return select(0.0, 1.0, radius == medium.originRadius.w && dot(p, sun) >= 0.0);
  }
  let ground = cloud_atmo_sphere(p, sun, medium.originRadius.w);
  return select(1.0, 0.0, ground.x > 0.0 || ground.y > 0.0);
}

fn atmosphere_solar_transmittance(
  medium: AtmosphereMedium,
  p: vec3f,
  directionToLight: vec3f,
  transmittance: texture_2d<f32>,
  filtering: sampler,
) -> vec3f {
  let bottom = medium.originRadius.w;
  if bottom <= 0.0 || medium.geometry.x <= 0.0 { return vec3f(1.0); }
  if cloud_atmo_planet_visibility(medium, p, directionToLight) < 0.5 { return vec3f(0.0); }
  var position = p;
  let top = bottom + medium.geometry.x;
  if length(position) > top {
    let interval = cloud_atmo_sphere(position, directionToLight, top);
    if interval.x < 0.0 { return vec3f(1.0); }
    position += directionToLight * interval.x;
  }
  let radius = clamp(length(position), bottom, top);
  let mu = dot(position, directionToLight) / max(length(position), 0.0001);
  let H = sqrt((top - bottom) * (top + bottom));
  let rho = sqrt(max((radius - bottom) * (radius + bottom), 0.0));
  let dist = max(-radius * mu + sqrt(max(radius * radius * mu * mu + (top - radius) * (top + radius), 0.0)), 0.0);
  let minimum = top - radius;
  let maximum = rho + H;
  let uv = vec2f((dist - minimum) / max(maximum - minimum, 0.00001), rho / max(H, 0.00001));
  let dims = vec2f(textureDimensions(transmittance, 0));
  let subUv = (vec2f(0.5) + clamp(uv, vec2f(0.0), vec2f(1.0)) * (dims - vec2f(1.0))) / dims;
  return textureSampleLevel(transmittance, filtering, subUv, 0.0).rgb;
}
`;

/** Shared program text: frame uniform, the selected medium and the production kernels. */
function cloudProgramWgsl(medium: CloudKernelMedium, programWgsl: string | undefined): string {
  const prelude = CLOUD_KERNEL_PRELUDE_WGSL.replace(
    CLOUD_KERNEL_ATMOSPHERE_STUB_PATTERN,
    CLOUD_KERNEL_REAL_ATMOSPHERE_WGSL,
  );
  const mediumWgsl =
    medium === 'program'
      ? `${programWgsl ?? ''}\n${PROGRAM_MEDIUM_ADAPTER_WGSL}`
      : medium === 'sampled'
        ? CLOUD_KERNEL_REFERENCE_MEDIUM_WGSL
        : medium === 'analytic'
          ? ANALYTIC_MEDIUM_WGSL
          : PROCEDURAL_MEDIUM_WGSL;
  // Media without cooked textures keep one binding shape by naming the body lane as 2D.
  const kernels =
    medium === 'sampled'
      ? CLOUD_KERNEL_TRACE_WGSL
      : CLOUD_KERNEL_TRACE_WGSL.replaceAll('texture_3d<f32>', 'texture_2d<f32>');
  return [prelude, CLOUD_FRAME_WGSL, mediumWgsl, kernels].join('\n');
}

function depthWgsl(binding: number, msaa: boolean): string {
  return /* wgsl */ `
@group(0) @binding(${binding}) var t_depth: ${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};

fn cloud_depth_size() -> vec2i {
  return vec2i(textureDimensions(t_depth${msaa ? '' : ', 0'}));
}

// Linear sight-line distance in meters of the opaque scene at uv; sky is untraced.
fn cloud_scene_meters(uv: vec2f) -> f32 {
  let size = cloud_depth_size();
  let pixel = clamp(vec2i(uv * vec2f(size)), vec2i(0), size - vec2i(1));
  let depth = textureLoad(t_depth, pixel, 0);
  if depth <= 0.0 { return CLOUD_UNTRACED_DEPTH_METERS; }
  let h = cloud.inv_view_proj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  return distance(h.xyz / h.w, cloud.camera.xyz);
}
`;
}

// The lit trace of the view ray through uv with the frame's settings; `range` is the nearest
// and farthest scene distance in meters the ray may meet.
const TRACE_RAY_WGSL = /* wgsl */ `
@group(0) @binding(7) var t_shadow_map: texture_2d<f32>;

fn cloud_trace_ray(uv: vec2f, range: vec2f, step_phase: f32) -> CloudSampledTraceResult {
  let ray = cloud_view_ray(uv);
  let settings = CloudSampledTraceSettings(cloud.layer, CLOUD_PLANET_RADIUS_METERS, range.y,
    15000.0, 2u, u32(cloud.sampling.x), u32(cloud.sampling.y), true, cloud.optical.w > 0.5,
    cloud.probe.w > 0.5, cloud.sampling.z, step_phase);
  let atmosphere = AtmosphereMedium(cloud.atmosphere_origin_radius, cloud.atmosphere_geometry);
  let lighting = CloudTraceLighting(cloud.sun_direction.xyz, cloud.sun_illuminance.rgb,
    cloud.phase, cloud.multiple_scattering, cloud.shadow, true, cloud.map_origin,
    cloud.map_right, cloud.map_up, cloud.map_direction, cloud.map_settings, atmosphere,
    cloud.sky_ambient, cloud.environment, cloud.ground_solar);
  return trace_sampled_cloud_lit(ray.origin, cloud_planet_position(ray.origin),
    ray.direction, cloud.wind_erosion.xyz, cloud_controls(), t_pattern, t_mask, t_profile,
    t_body, s_wrap, vec3f(0.0), settings, range.x, lighting, t_shadow_map, t_pattern, t_pattern);
}
`;

const KM = 'vec4f(0.001)';
const MAX_KM = 'vec4f(65504.0)';

/**
 * Quarter-resolution trace of one checkerboard phase. Lanes: far transport, near transport, and
 * kilometers of (representative, scene, nearest scene, farthest scene) distance.
 */
export function cloudTraceWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  /** The cooked medium module; required by the `program` medium. */
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
): string {
  return /* wgsl */ `${cloudProgramWgsl(medium, programWgsl)}
${depthWgsl(1, msaaDepth)}
${mediumBindingsWgsl(medium, 2)}
${TRACE_RAY_WGSL}
${programBindingsWgsl(8, programTextures, programSamplerName)}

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
  return TraceOutput(
    vec4f(result.trace.radiance, result.trace.transmittance),
    vec4f(result.near.radiance, result.near.transmittance),
    min(vec4f(result.trace.representativeDepthMeters, scene_meters, range) * ${KM}, ${MAX_KM}),
  );
}
`;
}

/**
 * One-pixel inspection for diagnostic modes 1 and 2, drawn into a 2x1 RGBA32F target. The ray
 * goes through the centre of output pixel `probe.yz` with a half-step phase. Texel 0: mode 1 the
 * conservative sample at the witness, mode 2 the counts (budget, traversed, full calls,
 * occupied). Texel 1: mode 1 extinction per meter at the witness, mode 2 the witness distance in
 * meters; then transmittance, representative depth and scene depth in meters.
 */
export function cloudProbeWgsl(
  medium: CloudKernelMedium,
  msaaDepth: boolean,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
): string {
  return /* wgsl */ `${cloudProgramWgsl(medium, programWgsl)}
${depthWgsl(1, msaaDepth)}
${mediumBindingsWgsl(medium, 2)}
${TRACE_RAY_WGSL}
${programBindingsWgsl(8, programTextures, programSamplerName)}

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
`;
}

/** Half-resolution reconstruction: this frame's phase is traced, the rest is reprojected. */
export function cloudReconstructWgsl(): string {
  return /* wgsl */ `${cloudProgramWgsl('procedural', undefined)}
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
  var current = CloudReconstructionSample(textureSampleLevel(t_trace_far, s_linear, uv, 0.0),
    textureSampleLevel(t_trace_near, s_linear, uv, 0.0), depth);
  if all(pixel % vec2u(2u) == phase) {
    current = CloudReconstructionSample(textureLoad(t_trace_far, coord, 0),
      textureLoad(t_trace_near, coord, 0), depth);
  }
  let result = cloud_reconstruct_sample(current, previous, pixel, phase, previous_uv,
    history_valid, 1.0, 1.0, 0.0, cloud.environment.w);
  return ReconstructOutput(result.far, result.near, min(result.depthMeters * ${KM}, ${MAX_KM}));
}
`;
}

/** Full-resolution depth-aware upsample over the scene color, or a diagnostic display. */
export function cloudComposeWgsl(msaaDepth: boolean): string {
  return /* wgsl */ `${cloudProgramWgsl('procedural', undefined)}
${depthWgsl(1, msaaDepth)}
@group(0) @binding(2) var t_color: texture_2d<f32>;
@group(0) @binding(3) var t_far: texture_2d<f32>;
@group(0) @binding(4) var t_near: texture_2d<f32>;
@group(0) @binding(5) var t_cloud_depth: texture_2d<f32>;

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let color_size = vec2i(textureDimensions(t_color));
  let pixel = clamp(vec2i(input.position.xy), vec2i(0), color_size - vec2i(1));
  let background = textureLoad(t_color, pixel, 0);
  let scene_meters = cloud_scene_meters(input.uv);
  var transport = vec4f(0.0, 0.0, 0.0, 1.0);
  var visible = true;
  if scene_meters < CLOUD_UNTRACED_DEPTH_METERS {
    // Reconstructed near transport can hold neighboring sky radiance; test this pixel's own
    // opaque surface against the shell before sampling it.
    let ray = cloud_view_ray(input.uv);
    visible = cloud_shell_interval(cloud_planet_position(ray.origin), ray.direction,
      CLOUD_PLANET_RADIUS_METERS, cloud.layer.x, cloud.layer.y, cloud.layer.z, cloud.layer.w,
      true, 0.0, scene_meters).x >= 0.0;
  }
  if visible {
    let size = vec2i(textureDimensions(t_far));
    let position = input.uv * vec2f(size);
    let center = vec2i(floor(position));
    let offset = position - floor(position) - 0.5;
    let side = vec2i(select(vec2f(-1.0), vec2f(1.0), offset >= vec2f(0.0)));
    let amount = abs(offset);
    let last = size - vec2i(1);
    let coords = array<vec2i, 4>(
      clamp(center, vec2i(0), last),
      clamp(center + vec2i(side.x, 0), vec2i(0), last),
      clamp(center + side, vec2i(0), last),
      clamp(center + vec2i(0, side.y), vec2i(0), last));
    var samples: array<CloudReconstructionSample, 4>;
    for (var i = 0u; i < 4u; i += 1u) {
      samples[i] = CloudReconstructionSample(textureLoad(t_far, coords[i], 0),
        textureLoad(t_near, coords[i], 0), textureLoad(t_cloud_depth, coords[i], 0) * 1000.0);
    }
    transport = cloud_bilateral_upsample(samples, scene_meters,
      vec4f((1.0 - amount.x) * (1.0 - amount.y), amount.x * (1.0 - amount.y),
        amount.x * amount.y, (1.0 - amount.x) * amount.y),
      cloud.environment.w);
  }
  if cloud.probe.x == 3.0 { return vec4f(vec3f(transport.a), 1.0); }
  if cloud.probe.x == 4.0 {
    return vec4f(vec3f(select(0.0, 1.0, 1.0 - transport.a > 0.05)), 1.0);
  }
  return vec4f(max(cloud_compose_transport(background.rgb, transport), vec3f(0.0)), background.a);
}
`;
}

/** Beer shadow map column: front depth in km, mean extinction, total optical depth. */
export function cloudShadowWgsl(
  medium: CloudKernelMedium,
  programWgsl?: string,
  programTextures?: readonly CloudKernelProgramTextureBinding[],
  programSamplerName?: string,
): string {
  return /* wgsl */ `${cloudProgramWgsl(medium, programWgsl)}
${mediumBindingsWgsl(medium, 1)}
${programBindingsWgsl(6, programTextures, programSamplerName)}

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let uv = input.uv - vec2f(0.5);
  let origin = cloud.map_origin.xyz + cloud.map_origin.w *
    (uv.x * cloud.map_right.xyz + uv.y * cloud.map_up.xyz);
  let direction = -cloud.map_direction.xyz;
  let planet_position = vec3f(0.0, CLOUD_PLANET_RADIUS_METERS, 0.0) + origin;
  let interval = cloud_bsm_trace_interval(planet_position, direction, CLOUD_PLANET_RADIUS_METERS,
    cloud.layer.x, cloud.layer.y);
  if interval.x < 0.0 { return vec4f(cloud_shadow_pack_column(cloud.map_right.w, 0.0, 0.0), 1.0); }
  if interval.y <= interval.x { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let controls = cloud_controls();
  let count = clamp(cloud.map_settings.z, 1.0, 256.0);
  let step_meters = (interval.y - interval.x) / count;
  let eye_radial = length(planet_position);
  var acc = vec4f(interval.y, 0.0, 0.0, 0.0);
  for (var midpoint = 0.5; midpoint < count; midpoint += 1.0) {
    let t = interval.x + midpoint * step_meters;
    let position = origin + direction * t;
    let radial = length(planet_position + direction * t);
    let height = eye_radial - CLOUD_PLANET_RADIUS_METERS +
      t * (t + 2.0 * dot(planet_position, direction)) / (radial + eye_radial);
    let point = CloudDensityPoint(position, position - cloud.camera.xyz,
      cloud_height_fraction(height, cloud.layer.x, cloud.layer.y), cloud.wind_erosion.xyz);
    let conservative = evaluate_reference_conservative(point, controls, t_pattern, t_mask,
      t_profile, t_body, s_wrap, cloud.probe.w > 0.5);
    let medium = evaluate_reference_medium(point, controls, conservative);
    acc = cloud_shadow_accumulate(acc, t, vec3f(medium.extinctionPerMeter));
  }
  return vec4f(cloud_shadow_finish(acc, interval.y, step_meters, cloud.map_direction.w,
    cloud.map_up.w), 1.0);
}
`;
}

/** One 2x2 reduction of the encoded Beer shadow map. */
export function cloudShadowFilterWgsl(): string {
  return /* wgsl */ `${cloudProgramWgsl('procedural', undefined)}
@group(0) @binding(0) var t_source: texture_2d<f32>;

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let last = vec2i(textureDimensions(t_source)) - vec2i(1);
  let base = vec2i(input.position.xy) * 2;
  return vec4f(cloud_shadow_filter(
    textureLoad(t_source, min(base, last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(1, 0), last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(0, 1), last), 0).xyz,
    textureLoad(t_source, min(base + vec2i(1, 1), last), 0).xyz), 1.0);
}
`;
}

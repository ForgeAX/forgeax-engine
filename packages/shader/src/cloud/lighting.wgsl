// VolumetricCloud.usf:SamplePhaseFunction and ParticipatingMediaCommon.ush:92.
// The incident direction is opposite to the vector pointing at the light.
const CLOUD_PI = 3.141592653589793;
const CLOUD_ISOTROPIC = 1.0 / (4.0 * CLOUD_PI);
fn cloud_hg(g: f32, cosine: f32) -> f32 {
  // Algebraic HG factorization. At |g| = 0.999 the expanded denominator
  // subtracts two values near 2 to recover 1e-6, losing precision in f32.
  let a = abs(g);
  let mu = select(cosine,-cosine,g < 0.0);
  let d = 1.0-a;
  let denom = d*d + 2.0*a*(1.0-mu);
  return (d*(1.0+a)) / (4.0 * CLOUD_PI * denom * sqrt(denom));
}

fn cloud_phase(phase: vec3f, cosine: f32) -> f32 {
  let g = clamp(phase.xy, vec2f(-0.999), vec2f(0.999));
  let a = cloud_hg(g.x, cosine);
  let weight = saturate(phase.z);
  return (1.0-weight)*a + weight*cloud_hg(g.y,cosine);
}

fn cloud_material_channels(value: vec3f) -> vec3f {
  return select(value, value.rrr, VOLUME_GRAYSCALE);
}

// SetupParticipatingMediaContext uses a cumulative product of squared factors:
// the second extra octave uses factor^3 for the medium and factor^2 for phase.
// Map optical depth follows its own pow(factor, octave) rule.
fn cloud_octave(factors: vec3f, order: u32) -> vec4f {
  if order == 0u { return vec4f(1.0); }
  if order == 1u { return vec4f(factors, factors.y); }
  let square = factors * factors;
  return vec4f(factors.xy * square.xy, square.z, square.y);
}

// Secondary rays integrate extinction at the midpoint of each quadratic bin.
// Ground contribution uses the same bins, and has no cloud-layer early break.
fn cloud_optical_depth(point: VolumeContext, direction: vec3f, distance_m: f32,
    count: f32, ground_ray: bool) -> vec3f {
  var result = vec3f(0.0);
  var previous = 0.0;
  let inv_count = 1.0 / count;
  for (var step = inv_count; step <= 1.00001; step += inv_count) {
    let current = step * step;
    let width = current - previous;
    let distance = distance_m * (previous + 0.5 * width);
    previous = current;
    var ctx = cloud_volume_context(point.positionMeters + direction * distance, direction, distance);
    ctx.sampleDxMeters = point.sampleDxMeters;
    ctx.sampleDyMeters = point.sampleDyMeters;
    let density = volumeConservativeDensity(ctx);
    if VOLUME_CONSERVATIVE && density.x <= 0.0 { continue; }
    if !ground_ray && (ctx.heightFraction <= 0.0 || ctx.heightFraction >= 1.0) { break; }
    let shadow = volumeSample(ctx, density);
    result += cloud_material_channels(shadow.extinctionPerMeter) * width;
  }
  return result * distance_m;
}

struct CloudSun {
  incoming: vec3f,
  tau: vec3f,
  phase: f32,
};

fn cloud_sun(index: u32, ctx: VolumeContext, direction: vec3f, phase: vec3f) -> CloudSun {
  let wi = cloud_light_direction(index);
  var incoming = cloud_light_illuminance(index, ctx.positionMeters);
  if index == 0u && cloud.light.w > 0.0 {
    incoming *= cloud_opaque_shadow(ctx.positionMeters);
  }
  var tau = vec3f(0.0);
  if VOLUME_RAYMARCH_SHADOW {
    tau = cloud_optical_depth(ctx, wi, cloud.clip.z, cloud.shadow.x, false);
  } else {
    tau = vec3f(cloud_shadow_tau(index, ctx.positionMeters));
  }
  return CloudSun(incoming, tau, cloud_phase(phase, dot(wi, direction)));
}

fn cloud_direct(sun: CloudSun, scale: vec4f) -> vec3f {
  let tau_scale = select(scale.w, scale.y, VOLUME_RAYMARCH_SHADOW);
  return exp(-sun.tau * tau_scale) * sun.incoming * mix(CLOUD_ISOTROPIC, sun.phase, scale.z);
}

fn cloud_ground(ctx: VolumeContext, light_count: u32) -> vec3f {
  let normal = normalize(ctx.positionMeters - cloud.planet.xyz);
  let tau = cloud_optical_depth(ctx, -normal, min(5000.0, ctx.heightMeters), 5.0, true);
  let cosine = saturate(dot(cloud_light_direction(0u), normal));
  var sun = cloud_light_ground_illuminance(0u, ctx.positionMeters);
  if light_count > 1u { sun += cloud_light_ground_illuminance(1u, ctx.positionMeters); }
  return sun * (cloud.ground.rgb / CLOUD_PI) * cosine * (2.0 * CLOUD_PI * CLOUD_ISOTROPIC) * exp(-tau);
}

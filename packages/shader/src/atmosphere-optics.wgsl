#define_import_path forgeax_atmosphere::optics

// SI authoring is converted once to km / inverse km in the host projection.
// RGB linear radiance throughout; exposure belongs to the output transform.
#import forgeax_view::common::{AtmosphereMedium}
#import forgeax_atmosphere::visibility::{atmosphere_scene_visibility}
#import forgeax_atmosphere::table_access::{atmosphere_table_dimensions, atmosphere_table_sample}

struct AtmosphereOpticalSample {
  extinction: vec3<f32>,
  rayleigh: vec3<f32>,
  mie: vec3<f32>,
  ozone: vec3f,
};
struct AtmosphereTransport {
  luminance: vec3<f32>,
  transmittance: vec3<f32>,
};
const ATMOSPHERE_PI: f32 = 3.141592653589793;

fn atmosphere_position(m: AtmosphereMedium, worldPosition: vec3<f32>) -> vec3<f32> {
  return worldPosition * 0.001 - m.originRadius.xyz + vec3<f32>(0.0, m.originRadius.w, 0.0);
}
fn atmosphere_height(m: AtmosphereMedium, p: vec3<f32>) -> f32 {
  return max(length(p) - m.originRadius.w, 0.0);
}
fn atmosphere_medium(m: AtmosphereMedium, p: vec3<f32>) -> AtmosphereOpticalSample {
  let h = atmosphere_height(m, p);
  let r = m.rayleigh.rgb * exp(-h / m.rayleigh.w);
  let densityM = exp(-h / m.mie.z);
  let s = vec3<f32>(m.mie.x * densityM);
  let a = m.absorption.rgb * max(0.0, 1.0 - abs(h - m.absorption.w) / m.ground.w);
  return AtmosphereOpticalSample(r + s + vec3<f32>(m.mie.y * densityM) + a, r, s, a);
}
fn atmosphere_sphere(p: vec3<f32>, direction: vec3<f32>, radius: f32) -> vec2<f32> {
  let b = dot(p, direction);
  let lengthP = length(p);
  let c = (lengthP - radius) * (lengthP + radius);
  let discriminant = b * b - c;
  if discriminant < 0.0 { return vec2<f32>(-1.0); }
  let root = sqrt(discriminant);
  return vec2<f32>(-b - root, -b + root);
}
// Clip to the spherical atmosphere, the virtual ground and the finite endpoint.
fn atmosphere_interval(m: AtmosphereMedium, p: vec3<f32>, d: vec3<f32>, distance: f32) -> vec2<f32> {
  let top = atmosphere_sphere(p, d, m.originRadius.w + m.geometry.x);
  if top.y <= 0.0 { return vec2<f32>(0.0); }
  let start = max(top.x, 0.0);
  var end = min(top.y, distance);
  let ground = atmosphere_sphere(p, d, m.originRadius.w);
  if ground.x >= 0.0 { end = min(end, ground.x); }
  return vec2<f32>(start, max(start, end));
}
fn atmosphere_planet_visibility(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>) -> f32 {
  let radius = length(p);
  if radius <= m.originRadius.w {
    // A surface inward ray starts at the zero root; a point inside is occluded.
    return select(0.0, 1.0, radius == m.originRadius.w && dot(p, sun) >= 0.0);
  }
  let ground = atmosphere_sphere(p, sun, m.originRadius.w);
  return select(1.0, 0.0, ground.x > 0.0 || ground.y > 0.0);
}
fn atmosphere_rayleigh_phase(mu: f32) -> f32 {
  return 3.0 * (1.0 + mu * mu) / (16.0 * ATMOSPHERE_PI);
}
fn atmosphere_mie_phase(mu: f32, g: f32) -> f32 {
  return (1.0 - g * g) / (4.0 * ATMOSPHERE_PI * pow(max(1.0 + g*g - 2.0*g*mu, 0.0001), 1.5));
}
// Stable integral of exp(-sigma*s), including the zero-extinction limit.
fn atmosphere_segment(extinction: vec3<f32>, distance: f32) -> vec3<f32> {
  let x = extinction * distance;
  let regular = (vec3<f32>(1.0) - exp(-x)) / max(extinction, vec3<f32>(1e-20));
  return select(regular, distance * (vec3<f32>(1.0) - x * 0.5 + x*x / 6.0), x < vec3<f32>(0.001));
}
fn atmosphere_sub_uv(uv: vec2<f32>, size: vec2<u32>) -> vec2<f32> {
  return (vec2<f32>(0.5) + saturate(uv) * (vec2<f32>(size) - 1.0)) / vec2<f32>(size);
}
// Distance-to-top mapping concentrates transmittance samples around the horizon.
fn atmosphere_transmittance_uv(m: AtmosphereMedium, p: vec3<f32>, direction: vec3<f32>) -> vec2<f32> {
  let bottom = m.originRadius.w;
  let top = bottom + m.geometry.x;
  let radius = clamp(length(p), bottom, top);
  let mu = dot(p, direction) / max(length(p), 0.0001);
  let H = sqrt((top-bottom)*(top+bottom));
  let rho = sqrt(max((radius-bottom)*(radius+bottom), 0.0));
  let distance = max(-radius*mu + sqrt(max(radius*radius*mu*mu + (top-radius)*(top+radius), 0.0)), 0.0);
  let minimum = top-radius;
  let maximum = rho+H;
  return vec2<f32>((distance-minimum)/max(maximum-minimum, 0.00001), rho/H);
}
fn atmosphere_transmittance_ray(m: AtmosphereMedium, uv: vec2<f32>) -> vec2<f32> {
  let bottom=m.originRadius.w;
  let top=bottom+m.geometry.x;
  let H=sqrt((top-bottom)*(top+bottom));
  let rho=H*uv.y;
  let radius=sqrt(rho*rho+bottom*bottom);
  let distance=mix(top-radius,rho+H,uv.x);
  let mu=select(1.0, ((top-radius)*(top+radius)-distance*distance)/max(2.0*radius*distance,1e-8), distance>0.00001);
  return vec2<f32>(radius,clamp(mu,-1.0,1.0));
}
fn atmosphere_solar_transmittance(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>, lut:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, filtering: sampler) -> vec3<f32> {
  if atmosphere_planet_visibility(m,p,sun)<0.5 { return vec3<f32>(0.0); }
  var position=p;
  let top=m.originRadius.w+m.geometry.x;
  if length(position)>top {
    let interval=atmosphere_sphere(position,sun,top);
    if interval.x<0.0 { return vec3<f32>(1.0); }
    position += sun*interval.x;
  }
  let uv=atmosphere_transmittance_uv(m,position,sun);
  let encoded=atmosphere_table_sample(lut,filtering,saturate(uv),0u);
  return encoded*encoded;
}
// Directional-light ground reference in planet-local Y-up coordinates, independent of the observer.
fn atmosphere_ground_solar_transmittance(m: AtmosphereMedium, sun: vec3<f32>, lut: texture_2d<f32>, filtering: sampler) -> vec3<f32> {
  return atmosphere_solar_transmittance(m, vec3<f32>(0.0, m.originRadius.w + 0.5, 0.0), sun, lut, filtering);
}
fn atmosphere_multi_source(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>, lut:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, filtering: sampler) -> vec3<f32> {
  let mu=dot(normalize(p),sun);
  let uv=vec2<f32>(mu*0.5+0.5,atmosphere_height(m,p)/m.geometry.x);
  return atmosphere_table_sample(lut,filtering,saturate(uv),1u);
}

//IntegrateSingleScatteredLuminance. The separate species
// share the full-spectrum throughput, but keep independent transmittances.
struct AtmosphereIncident {
  direction: vec3f,
  illuminance: vec3f,
}
struct AtmosphereScattering {
  combined: AtmosphereTransport,
  ray: AtmosphereTransport,
  mie: AtmosphereTransport,
}
fn atmosphere_isotropic_or_phased(mu: f32, g: f32, phase: bool) -> vec2f {
  if !phase { return vec2f(1.0 / (4.0 * ATMOSPHERE_PI)); }
  return vec2f(atmosphere_rayleigh_phase(mu), atmosphere_mie_phase(mu, g));
}

fn atmosphere_integrate_lights(m: AtmosphereMedium, origin: vec3f, direction: vec3f, distance: f32,
  light: AtmosphereIncident, second: AtmosphereIncident,
  transmittance:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, multiple:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, filtering: sampler, sampleCount: f32, opticalScale: f32, phase: bool, variable: bool
#ifdef ATMOSPHERE_CLOUD_PASS
, sampleOffset:f32
#endif
) -> AtmosphereScattering {
#ifndef ATMOSPHERE_CLOUD_PASS
  let sampleOffset = 0.3;
#endif
  let interval = atmosphere_interval(m, origin, direction, distance);
  let span = interval.y - interval.x;
  let count = max(sampleCount, 1.0);
  let whole = floor(count);
  let fullLength = span * whole / count;
  let phase0 = atmosphere_isotropic_or_phased(dot(direction,light.direction), m.mie.w, phase);
  let phase1 = atmosphere_isotropic_or_phased(dot(direction,second.direction), m.mie.w, phase);
  let empty = AtmosphereTransport(vec3f(0.0), vec3f(1.0));
  var combined = empty;
  var ray = empty;
  var mie = empty;
  for (var i = 0.0; i < count; i += 1.0) {
    var ds = span / count;
    var t = span * (i + sampleOffset) / count;
    if variable {
      let t0 = i / whole;
      let t1 = (i + 1.0) / whole;
      let start = fullLength * t0 * t0;
      ds = select(fullLength * t1 * t1, span, t1 > 1.0) - start;
      t = start + ds * sampleOffset;
    }
    let p = origin + direction * (interval.x + t);
    let medium = atmosphere_medium(m, p);
    let solar = atmosphere_solar_transmittance(m,p,light.direction,transmittance,filtering)
      * atmosphere_scene_visibility(m,p);
    var multi = atmosphere_multi_source(m,p,light.direction,multiple,filtering);
#ifdef ATMOSPHERE_TABLE_SHADOW
    multi *= atmosphere_map_visibility(m,p,skyOcclusion,1u);
#endif
    var sourceR = light.illuminance * (solar * phase0.x + multi);
    var sourceM = light.illuminance * (solar * phase0.y + multi);
    if any(second.illuminance > vec3f(0.0)) {
      var solar1 = atmosphere_solar_transmittance(m,p,second.direction,transmittance,filtering);
#ifdef ATMOSPHERE_TABLE_SHADOW
      solar1 *= atmosphere_map_visibility(m,p,secondaryShadow,0u);
#endif
      let multi1 = atmosphere_multi_source(m,p,second.direction,multiple,filtering);
      sourceR += second.illuminance * (solar1 * phase1.x + multi1);
      sourceM += second.illuminance * (solar1 * phase1.y + multi1);
    }
    sourceR *= medium.rayleigh;
    sourceM *= medium.mie;
    let opticalLength = ds * opticalScale;
    let tr = exp(-medium.extinction * opticalLength);
    let extinction = max(medium.extinction, vec3f(1e-9));
    let source = sourceR + sourceM;
    combined.luminance += combined.transmittance * ((source - source * tr) / extinction);
    ray.luminance += combined.transmittance * ((sourceR - sourceR * tr) / extinction);
    mie.luminance += combined.transmittance * ((sourceM - sourceM * tr) / extinction);
    combined.transmittance *= tr;
    ray.transmittance *= exp(-(medium.rayleigh + medium.ozone) * opticalLength);
    mie.transmittance *= exp(-(medium.extinction - medium.rayleigh) * opticalLength);
  }
  return AtmosphereScattering(combined, ray, mie);
}

fn atmosphere_integrate(m: AtmosphereMedium, origin: vec3f, direction: vec3f, distance: f32,
  sun: vec3f, irradiance: vec3f, transmittance:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, multiple:
#ifdef STORAGE_BUFFER_AVAILABLE
texture_2d<f32>
#else
#ifdef CLUSTER_FORWARD_AVAILABLE
texture_2d<u32>
#else
texture_2d<f32>
#endif
#endif
, filtering: sampler, sampleCount: u32, opticalScale: f32) -> AtmosphereTransport {
  return atmosphere_integrate_lights(m,origin,direction,distance,
    AtmosphereIncident(sun,irradiance),AtmosphereIncident(sun,vec3f(0.0)),
    transmittance,multiple,filtering,f32(sampleCount),opticalScale,true,true
#ifdef ATMOSPHERE_CLOUD_PASS
    , 0.3
#endif
    ).combined;
}

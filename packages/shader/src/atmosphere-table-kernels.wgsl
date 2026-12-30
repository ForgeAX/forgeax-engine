#define_import_path forgeax_atmosphere::table_kernels
#import forgeax_view::common::{View, AtmosphereMedium}
#import forgeax_atmosphere::optics::{ATMOSPHERE_PI, AtmosphereIncident, AtmosphereScattering, AtmosphereTransport, atmosphere_medium, atmosphere_interval, atmosphere_sphere, atmosphere_segment, atmosphere_transmittance_ray, atmosphere_solar_transmittance, atmosphere_integrate_lights}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_sky_forward, atmosphere_sky_direction, atmosphere_view_ray}

// Table-only suffix. The shared View prefix is also used by fog and background composition.
struct AtmosphereTableView {
  view: View,
  secondaryDirection: vec4f,
  secondaryIlluminance: vec4f,
  skyLuminanceFactor: vec4f,
  sampling: vec4f, // min and max sky-view taps, 360 degree capture, fixed sky axis
  maps: array<mat3x4f,2>, // secondary sunlight and hemispherical occlusion projections
}
fn atmosphere_light0(scene: AtmosphereTableView) -> AtmosphereIncident {
  return AtmosphereIncident(normalize(-scene.view.lightDir), scene.view.lightColor);
}
fn atmosphere_light1(scene: AtmosphereTableView) -> AtmosphereIncident {
  return AtmosphereIncident(scene.secondaryDirection.xyz, scene.secondaryIlluminance.xyz);
}
fn atmosphere_pack_scalar(ray: AtmosphereTransport) -> vec4f {
  return vec4f(ray.luminance, dot(ray.transmittance, vec3f(1.0/3.0)));
}

fn atmosphere_transmittance_texel(m: AtmosphereMedium, uv: vec2f) -> vec4f {
  let ray = atmosphere_transmittance_ray(m, uv);
  let origin = vec3f(0.0, ray.x, 0.0);
  let direction = vec3f(sqrt(max(1.0 - ray.y*ray.y, 0.0)), ray.y, 0.0);
  let top = atmosphere_sphere(origin,direction,m.originRadius.w+m.geometry.x);
  let step = max(top.y,0.0) * 0.1;
  var opticalDepth = vec3f(0);
  for (var i = 0u; i < 10u; i++) {
    opticalDepth += atmosphere_medium(m,origin + direction * ((f32(i)+0.3)*step)).extinction * step;
  }
  return vec4f(sqrt(max(exp(-opticalDepth), vec3f(0.0))), 0.0);
}

fn atmosphere_multiple_scattering_texel(m: AtmosphereMedium, uv: vec2f,
  transmittance: texture_2d<f32>, filtering: sampler) -> vec4f {
  let origin = vec3f(0.0, m.originRadius.w + uv.y * m.geometry.x, 0.0);
  let mu = uv.x * 2.0 - 1.0;
  let sun = vec3f(sqrt(max(0.0, 1.0 - mu * mu)), mu, 0.0);
  var luminance = vec3f(0.0);
  var feedback = vec3f(0.0);
  for (var ray = 0u; ray < 2u; ray += 1u) {
    let direction = vec3f(0.0, select(1.0, -1.0, ray == 1u), 0.0);
    let interval = atmosphere_interval(m, origin, direction, 1e7);
    let step = max(0.0, interval.y - interval.x) / 15.0;
    var throughput = vec3f(1.0);
    for (var i = 0u; i < 15u; i += 1u) {
      let p = origin + direction * (interval.x + (f32(i) + 0.3) * step);
      let medium = atmosphere_medium(m, p);
      let scattering = medium.rayleigh + medium.mie;
      let weighted = throughput * atmosphere_segment(medium.extinction, step) * scattering;
      luminance += 0.5 * weighted * atmosphere_solar_transmittance(m, p, sun, transmittance, filtering) / (4.0 * ATMOSPHERE_PI);
      feedback += 0.5 * throughput * scattering * step;
      throughput *= exp(-medium.extinction * step);
    }
    let hit = origin + direction * interval.y;
    if length(hit) <= m.originRadius.w + 0.005 {
      let normal = normalize(hit);
      luminance += 0.5 * throughput * m.ground.rgb * max(dot(normal, sun), 0.0)
        * atmosphere_solar_transmittance(m, hit, sun, transmittance, filtering) / ATMOSPHERE_PI;
    }
  }
  let r2 = feedback * feedback;
  return vec4f(luminance * (vec3f(1.0) + feedback + r2 + feedback * r2 + r2 * r2) * m.geometry.y, 0.0);
}


fn atmosphere_sky_view_texel(scene: AtmosphereTableView, uv: vec2f, size: vec2f,
  transmittance: texture_2d<f32>, multiple: texture_2d<f32>, filtering: sampler) -> vec4f {
  let v = scene.view;
  let origin = atmosphere_observer(v.atmosphere, v.cameraPos);
  let forward = atmosphere_sky_forward(v.worldViewProj, v.inverseViewProj, v.temporalProjection.z > 0.5, scene.sampling.z > 0.5 || scene.sampling.w > 0.5);
  let direction = atmosphere_sky_direction(v.atmosphere, origin, forward, uv, size);
  let interval = atmosphere_interval(v.atmosphere, origin, direction, 1e7);
  let count = mix(scene.sampling.x, scene.sampling.y, saturate((interval.y-interval.x) / 150.0));
  let ray = atmosphere_integrate_lights(v.atmosphere,origin,direction,1e7,
    atmosphere_light0(scene),atmosphere_light1(scene),transmittance,multiple,filtering,
    count,1.0,true,true).combined;
  return atmosphere_pack_scalar(AtmosphereTransport(ray.luminance * scene.skyLuminanceFactor.rgb, ray.transmittance));
}

// 64 directions are stratified in uniform sphere samples order. This table
// is scene referenced at 6 km, with isotropic phase and no camera exposure.
fn atmosphere_distant_sky_sample(scene: AtmosphereTableView, direction: vec3f,
  transmittance: texture_2d<f32>, multiple: texture_2d<f32>, filtering: sampler) -> vec3f {
  let m = scene.view.atmosphere;
  let origin = vec3f(0, m.originRadius.w + 6.0, 0);
  let ray = atmosphere_integrate_lights(m,origin,direction,1e7,
    atmosphere_light0(scene),atmosphere_light1(scene),transmittance,multiple,filtering,
    10.0,1.0,false,false);
  return ray.combined.luminance * scene.skyLuminanceFactor.rgb;
}

fn atmosphere_aerial_texel(scene: AtmosphereTableView, id: vec3u, size: vec3u, samples: f32,
  transmittance: texture_2d<f32>, multiple: texture_2d<f32>, filtering: sampler) -> AtmosphereScattering {
  let v = scene.view;
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size.xy);
  var ray = atmosphere_view_ray(v, uv);
  if scene.sampling.z > 0.0 {
    let unit = vec2f(id.xy) / vec2f(size.xy - 1u);
    let azimuth = unit.x * 2.0 * ATMOSPHERE_PI;
    let y = unit.y * 2.0 - 1.0;
    let r = sqrt(max(1.0 - y*y, 0.0));
    ray.direction = vec3f(cos(azimuth) * r, y, sin(azimuth) * r);
  }
  let medium = v.atmosphere;
  var camera = atmosphere_observer(medium, ray.origin);
  let bottom = medium.originRadius.w;
  let start = medium.geometry.z;
  let w = (f32(id.z) + 0.5) / f32(size.z);
  var lengthKm = v.atmosphereControl.z * w * w;
  var direction = ray.direction;
  var origin = camera + direction * start;
  var endpoint = origin + direction * lengthKm;
  let ground = atmosphere_sphere(camera, direction, bottom).x;
  let belowHorizon = ground > 0.0 && lengthKm + start > ground;
  let underground = length(endpoint) < bottom;
  if belowHorizon || underground {
    camera += normalize(camera) * 0.02;
    let surface = normalize(endpoint) * bottom;
    if belowHorizon && dot(normalize(camera - surface), normalize(surface)) < 0.0001 {
      let midpoint = (normalize(camera) * bottom + surface) * 0.5;
      endpoint = camera + 2.0 * (normalize(midpoint) * bottom - camera);
    } else if underground {
      endpoint = surface;
    }
    direction = normalize(endpoint - camera);
    origin = camera + direction * start;
    lengthKm = max(0.0, dot(endpoint - origin, direction));
  }
  return atmosphere_integrate_lights(medium,origin,direction,lengthKm,
    atmosphere_light0(scene),atmosphere_light1(scene),transmittance,multiple,filtering,
    samples,medium.geometry.w,true,false);
}

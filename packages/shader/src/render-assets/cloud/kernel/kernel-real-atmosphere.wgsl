struct CloudDirectional {
  direction: vec4f,
  outer: vec4f,
  ground: vec4f,
  scattered: vec4f,
};
struct CloudMap {
  origin: vec4f,    // light plane origin, far limit (m)
  right: vec4f,     // xyz basis, full projection width (m)
  up: vec4f,        // xyz basis, atmosphere shadow strength in the AP pass
  direction: vec4f,
};
struct CloudLightingFrame {
  suns: array<CloudDirectional,2>,
  maps: array<CloudMap,2>,
  medium: AtmosphereMedium,
  ambient: vec4f,  // solid/image sky fallback, valid atmospheric LUT
  options: vec4f,  // sun count, per-sample transmittance, opaque cascade count, high quality AP
  separate: vec4f, // Rayleigh and Mie start and reciprocal fade (km)
  ap: vec4f,       // min/max taps, ramp distance (km), opaque light slot + 1
  csm: array<mat4x4f,4>,
  local: vec4f,    // admitted light count, shadow steps, CSM bias, volume word offset
  localGrid: vec4f, // cells xyz, grid word offset
  localDepth: vec4f, // near, log(far/near), index word offset, table width
  localViewZ: vec4f,
  localCamera: vec4f,
#ifdef CLOUD_AP_ONLY
  skyAO: CloudMap,
  skyFactor: vec4f,
#endif
};
@group(0) @binding(10) var<uniform> cloud_light: CloudLightingFrame;
@group(0) @binding(11) var cloud_transmittance: texture_2d<f32>;
#ifdef CLOUD_SHADOW_0
@group(0) @binding(14) var cloud_map0: texture_2d<f32>;
#endif
#ifdef CLOUD_SHADOW_1
@group(0) @binding(15) var cloud_map1: texture_2d<f32>;
#endif
#ifdef CLOUD_OPAQUE
@group(0) @binding(21) var cloud_cascades: texture_depth_2d_array;
#endif

fn cloud_light_count() -> u32 { return u32(cloud_light.options.x); }
fn cloud_light_direction(index: u32) -> vec3f { return cloud_light.suns[index].direction.xyz; }
fn cloud_light_ground_illuminance(index: u32, position: vec3f) -> vec3f {
  let light = cloud_light.suns[index];
  if cloud_light.options.y > 0.0 {
    let m = cloud_light.medium;
    return light.outer.rgb * atmosphere_solar_transmittance(m,atmosphere_position(m,position),
      light.direction.xyz,cloud_transmittance,cloud_linear);
  }
  return light.ground.rgb;
}
fn cloud_light_illuminance(index: u32, position: vec3f) -> vec3f {
  return cloud_light_ground_illuminance(index,position) * cloud_light.suns[index].scattered.rgb;
}
fn cloud_distant_sky() -> vec3f {
  if cloud_light.ambient.w > 0.0 { return textureLoad(cloud_distant,vec2i(0),0).rgb; }
  return cloud_light.ambient.rgb;
}
fn cloud_map_tau(index: u32, position: vec3f, map: texture_2d<f32>) -> f32 {
  let projection = cloud_light.maps[index];
  let offset = position - projection.origin.xyz;
  let uv = cloud_shadow_uv(offset,projection.right.xyz,projection.up.xyz,projection.right.w);
  return cloud_shadow_query_tau(map,uv,dot(offset,-projection.direction.xyz),projection.origin.w);
}
fn cloud_shadow_tau(index: u32, position: vec3f) -> f32 {
#ifdef CLOUD_SHADOW_0
  if index == 0u { return cloud_map_tau(index,position,cloud_map0); }
#endif
#ifdef CLOUD_SHADOW_1
  if index == 1u { return cloud_map_tau(index,position,cloud_map1); }
#endif
  return 0.0;
}
fn cloud_opaque_shadow(position: vec3f) -> f32 {
#ifdef CLOUD_OPAQUE
  for (var i = 0u; i < u32(cloud_light.options.z); i++) {
    let clip = cloud_light.csm[i] * vec4f(position,1.0);
    let uv = cloud_screen_uv(clip);
    if any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0)) || clip.z < 0.0 || clip.z > clip.w { continue; }
    let texel = vec2i(uv * vec2f(textureDimensions(cloud_cascades)));
    let blocker = textureLoad(cloud_cascades,texel,i,0);
    return select(0.0,1.0,clip.z/clip.w + cloud_light.local.z >= blocker);
  }
#endif
  return 1.0;
}

#ifndef CLOUD_AP_ONLY
// The same admitted light rows, grid spans and indices as forward lighting.
// A shared or unprojected view uses the flat span of admitted local indices.
#ifdef CLOUD_LOCALS
@group(0) @binding(23) var cloud_grid: texture_2d<u32>;

fn cloud_grid_texel(address: u32) -> vec4u {
  let width = u32(cloud_light.localDepth.w);
  return textureLoad(cloud_grid, vec2i(i32(address % width), i32(address / width)), 0);
}
fn cloud_grid_word(address: u32) -> u32 {
  return cloud_grid_texel(address >> 2u)[address & 3u];
}
fn cloud_light_span(relative: vec3f, world: vec3f) -> vec2u {
  let cells = vec3u(cloud_light.localGrid.xyz);
  if cells.x == 0u { return vec2u(0u, u32(cloud_light.local.x)); }
  let clip = cloud_fog.relativeToClip * vec4f(relative, 1.0);
  let projected = saturate(clip.xy / max(abs(clip.w), 1e-6) * 0.5 + 0.5);
  let xy = min(vec2u(projected * vec2f(cells.xy)), cells.xy - vec2u(1u));
  let depth = -dot(cloud_light.localViewZ, vec4f(world, 1.0));
  let params = cloud_light.localDepth;
  var z = 0u;
  if depth > params.x && params.y > 0.0 {
    z = min(u32(log(depth / params.x) / params.y * f32(cells.z)), cells.z - 1u);
  }
  let addr = u32(cloud_light.localGrid.w) + 2u * (xy.x + cells.x * (xy.y + cells.y * z));
  return vec2u(cloud_grid_word(addr), cloud_grid_word(addr + 1u));
}

// RectLightIntegrate.ush:46-57 uses the vector irradiance magnitude from
// RectLight.ush:63-157. No surface normal or LTC horizon clipping in a volume.
fn cloud_rect_irradiance(delta: vec3f, horizontal: vec3f, vertical: vec3f) -> f32 {
  let halfExtent = vec2f(length(horizontal), length(vertical));
  if any(halfExtent <= vec2f(0.0)) { return 0.0; }
  let right = horizontal / halfExtent.x;
  let up = vertical / halfExtent.y;
  let front = cross(right, up);
  if dot(front, front) == 0.0 { return 0.0; }
  let z = -dot(delta, normalize(front));
  if z < 0.0 { return 0.0; }
  let xy = vec2f(dot(delta, right), dot(delta, up));
  // At an exact corner one incident direction is undefined.
  if z == 0.0 && all(abs(xy) == halfExtent) { return 0.0; }
  let lo = xy - halfExtent;
  let hi = xy + halfExtent;
  let a = normalize(vec3f(lo, z));
  let b = normalize(vec3f(hi.x, lo.y, z));
  let c = normalize(vec3f(hi, z));
  let d = normalize(vec3f(lo.x, hi.y, z));
  let cosines = vec4f(dot(a,b), dot(b,c), dot(c,d), dot(d,a));
  let weights = (1.5708 - 0.175 * cosines) * inverseSqrt(max(cosines + 1.0, vec4f(1e-4)));
  let irradiance = cross(b, weights.y * c - weights.x * a) + cross(d, weights.w * a - weights.z * c);
  // Length is invariant under the rotation from the emitter frame to world space.
  return 0.5 * length(irradiance);
}
#endif

// VolumetricCloud.usf:1244-1348. Each light has a single finite shadow ray.
// Share the material samples across scattering orders, including order zero.
alias CloudLocalRadiance = array<vec3f, VOLUME_OCTAVES + 1u>;
fn cloud_local_lighting(point: VolumeContext, direction: vec3f, factors: vec3f) -> CloudLocalRadiance {
  var sum: CloudLocalRadiance;
#ifdef CLOUD_LOCALS
  let relative = point.positionMeters - cloud.camera.xyz;
  let world = relative + cloud_light.localCamera.xyz;
  let span = cloud_light_span(relative, world);
  for (var i=0u; i < span.y; i++) {
    let row = cloud_grid_word(u32(cloud_light.localDepth.z) + span.x + i);
    let volume = u32(cloud_light.local.w) + 2u * row;
    let strength = bitcast<f32>(cloud_grid_word(volume));
    if strength <= 0.0 { continue; }
    let base = row * 5u;
    let pos = bitcast<vec4f>(cloud_grid_texel(base));
    let shape = bitcast<vec4f>(cloud_grid_texel(base + 3u));
    let delta = pos.xyz - world;
    let d = length(delta);
    var reach = pos.w;
    if shape.x == 3.0 { reach = bitcast<f32>(cloud_grid_word(volume + 1u)); }
    var mask = 1.0;
    if d <= 0.0 { continue; }
    if reach > 0.0 && reach < 1e8 {
      if d >= reach { continue; }
      let normalized2 = dot(delta,delta) / (reach * reach);
      mask = saturate(1.0 - normalized2 * normalized2);
    }
    let axis = bitcast<vec4f>(cloud_grid_texel(base + 1u));
    let color = bitcast<vec4f>(cloud_grid_texel(base + 2u));
    var power = mask * mask / (d*d + 0.0001);
    if shape.x == 2.0 {
      let falloff = saturate((-dot(delta/d,axis.xyz) - color.w) / max(shape.y - color.w, 1e-5));
      power *= falloff * falloff;
    } else if shape.x == 3.0 {
      power = mask * mask * cloud_rect_irradiance(delta, axis.xyz, shape.yzw);
    }
    if power <= 0.0 { continue; }
    let count = cloud_light.local.y;
    var extinction: CloudLocalRadiance;
    for (var t = 0.5; t < count; t+=1.0) {
      var ctx = cloud_volume_context(point.positionMeters + delta * (t/count), direction, 0.0);
      ctx.sampleDxMeters = point.sampleDxMeters;
      ctx.sampleDyMeters = point.sampleDyMeters;
      if ctx.heightFraction <= 0.0 || ctx.heightFraction >= 1.0 { continue; }
      let material = volumeSample(ctx,volumeConservativeDensity(ctx));
      let sigma = cloud_material_channels(material.extinctionPerMeter);
      for (var order = 0u; order <= VOLUME_OCTAVES; order++) {
        extinction[order] += sigma * cloud_octave(factors,order).y;
      }
    }
    let dt = d / select(1.0, count, count > 0.0);
    let incident = color.rgb * (strength * axis.w * power / (4.0*ATMOSPHERE_PI));
    for (var order = 0u; order <= VOLUME_OCTAVES; order++) {
      sum[order] += incident * exp(-extinction[order] * dt);
    }
  }
#endif
  return sum;
}
#endif

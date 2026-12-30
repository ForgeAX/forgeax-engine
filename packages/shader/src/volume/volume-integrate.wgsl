#define_import_path forgeax_view::volume_integrate
// forgeax_pbr::lighting_punctual remains the surface contract; the isolated
// attenuation module below provides its resource-free volume equivalents.
#import forgeax_pbr::lighting_attenuation::{projectSpotUv, evalDistanceAttenuation, evalSpotCone, decodeSpotDecay}
#import forgeax_view::common::{DirectLightSlot, View, view_atmosphere_aerial_enabled}
#import forgeax_atmosphere::optics::{atmosphere_solar_transmittance, atmosphere_position}
#import forgeax_cloud::layer::{cloud_apply_direct_solar}

// Volume reads the same full light_data payload as Standard surface Cluster;
// it has no secondary light mirror.
struct ClusterUniform {
  grid : vec4<u32>,
  near_far_log : vec4<f32>,
};
struct VolumeParams {
  bounds_min : vec4<f32>, bounds_max : vec4<f32>, extinction : vec4<f32>, albedo : vec4<f32>,
  emission : vec4<f32>, light_direction : vec3<f32>, global_view_depth : f32, light_color : vec4<f32>, optics : vec4<f32>,
  simulation : vec4<f32>,
};
const EPSILON : f32 = 1e-5;
const FOUR_PI : f32 = 12.566370614359172;
// Matches volume-inject.wgsl near-weighted Z distribution (pow(u, 1.5)) so
// shadow froxel lookups stay exact while giving finer near-field depth sampling.
const VOLUME_SLICE_INV_EXPONENT : f32 = 0.666666667;
@group(0) @binding(0) var froxel : texture_2d_array<f32>;
#ifdef VOLUME_MSAA_DEPTH
@group(0) @binding(1) var scene_depth : texture_depth_multisampled_2d;
#else
@group(0) @binding(1) var scene_depth : texture_depth_2d;
#endif
@group(0) @binding(2) var resolved : texture_storage_2d<rgba16float, write>;
struct VolumeSet { scene : VolumeParams, members : array<VolumeParams, 11>, };
@group(0) @binding(3) var<uniform> volume_set : VolumeSet;
var<private> volume_params : VolumeParams;
var<private> volume_owner : u32;
@group(0) @binding(4) var<uniform> volume_view : View;
@group(0) @binding(5) var froxel_sampler : sampler;
@group(0) @binding(6) var density : texture_3d<f32>;
@group(0) @binding(7) var density_sampler : sampler;
#ifdef VOLUME_KERNEL_PIPELINE
@group(0) @binding(8) var<storage, read> light_data : array<DirectLightSlot>;
@group(0) @binding(9) var<uniform> cluster_uniform : ClusterUniform;
@group(0) @binding(10) var projectorTexture : texture_2d<f32>;
@group(0) @binding(11) var projectorSampler : sampler;
@group(0) @binding(12) var atmosphere_transmittance : texture_2d<f32>;
@group(0) @binding(13) var atmosphere_sampler : sampler;
@group(0) @binding(14) var lightFunctionAtlasTexture : texture_2d<f32>;
@group(0) @binding(15) var<storage, read> lightFunctionInfoBuffer : array<LightFunctionAtlasLightInfo>;
@group(0) @binding(16) var density1 : texture_3d<f32>;
@group(0) @binding(17) var density2 : texture_3d<f32>;
@group(0) @binding(18) var density3 : texture_3d<f32>;
@group(0) @binding(19) var density4 : texture_3d<f32>;
@group(0) @binding(20) var density5 : texture_3d<f32>;
@group(0) @binding(21) var density6 : texture_3d<f32>;
@group(0) @binding(22) var density7 : texture_3d<f32>;
@group(0) @binding(23) var density8 : texture_3d<f32>;
@group(0) @binding(24) var density9 : texture_3d<f32>;
@group(0) @binding(25) var density10 : texture_3d<f32>;
@group(0) @binding(26) var endpoint_distance : texture_storage_2d<r32float, write>;
// VolumetricFog DynamicGi GI injection (storage buffer avoids exceeding WebGPU's 16 sampled-texture cap).
@group(0) @binding(27) var<storage, read> dynamic_gi_gi_volume : array<vec4<u32>>;

fn unpack_dynamic_gi_gi_voxel(idx : u32) -> array<vec4<f32>, 2> {
  let raw = dynamic_gi_gi_volume[idx];
  let rg = unpack2x16float(raw.x);
  let ba = unpack2x16float(raw.y);
  let dxy = unpack2x16float(raw.z);
  let dz0 = unpack2x16float(raw.w);
  return array<vec4<f32>, 2>(vec4<f32>(rg, ba), vec4<f32>(dxy, dz0));
}

fn sample_dynamic_gi_volumetric_gi(
  world_position : vec3<f32>,
  ray_direction : vec3<f32>,
  anisotropy : f32,
) -> vec4<f32> {
  let hdr = dynamic_gi_gi_volume[32768u];
  let inv_ext = bitcast<f32>(hdr.w);
  if (inv_ext <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let origin = vec3<f32>(bitcast<f32>(hdr.x), bitcast<f32>(hdr.y), bitcast<f32>(hdr.z));
  let uvw = (world_position - origin) * inv_ext;
  let edge = min(min(uvw.x, 1.0 - uvw.x), min(min(uvw.y, 1.0 - uvw.y), min(uvw.z, 1.0 - uvw.z)));
  if (edge <= 0.0) {
    return vec4<f32>(0.0);
  }
  let gp = clamp(uvw * 32.0 - vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(31.0));
  let p0 = vec3<u32>(floor(gp));
  let p1 = min(p0 + vec3<u32>(1u), vec3<u32>(31u));
  let f = fract(gp);

  let i000 = (p0.z << 10u) | (p0.y << 5u) | p0.x;
  let i100 = (p0.z << 10u) | (p0.y << 5u) | p1.x;
  let i010 = (p0.z << 10u) | (p1.y << 5u) | p0.x;
  let i110 = (p0.z << 10u) | (p1.y << 5u) | p1.x;
  let i001 = (p1.z << 10u) | (p0.y << 5u) | p0.x;
  let i101 = (p1.z << 10u) | (p0.y << 5u) | p1.x;
  let i011 = (p1.z << 10u) | (p1.y << 5u) | p0.x;
  let i111 = (p1.z << 10u) | (p1.y << 5u) | p1.x;

  let v000 = unpack_dynamic_gi_gi_voxel(i000);
  let v100 = unpack_dynamic_gi_gi_voxel(i100);
  let v010 = unpack_dynamic_gi_gi_voxel(i010);
  let v110 = unpack_dynamic_gi_gi_voxel(i110);
  let v001 = unpack_dynamic_gi_gi_voxel(i001);
  let v101 = unpack_dynamic_gi_gi_voxel(i101);
  let v011 = unpack_dynamic_gi_gi_voxel(i011);
  let v111 = unpack_dynamic_gi_gi_voxel(i111);

  let irr00 = mix(v000[0], v100[0], f.x);
  let irr10 = mix(v010[0], v110[0], f.x);
  let irr01 = mix(v001[0], v101[0], f.x);
  let irr11 = mix(v011[0], v111[0], f.x);
  let irr = mix(mix(irr00, irr10, f.y), mix(irr01, irr11, f.y), f.z);

  let dir00 = mix(v000[1].xyz, v100[1].xyz, f.x);
  let dir10 = mix(v010[1].xyz, v110[1].xyz, f.x);
  let dir01 = mix(v001[1].xyz, v101[1].xyz, f.x);
  let dir11 = mix(v011[1].xyz, v111[1].xyz, f.x);
  let l1_dir = mix(mix(dir00, dir10, f.y), mix(dir01, dir11, f.y), f.z);

  let fade = smoothstep(0.0, 0.08, edge);
  let cov = saturate(irr.a * fade);
  if (cov <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let dir_len = length(l1_dir);
  let iso_phase = 1.0 / FOUR_PI;
  let dir_phase = select(
    iso_phase,
    hg(dot(l1_dir / max(dir_len, 1e-4), ray_direction), anisotropy),
    dir_len > 1e-3,
  );
  let eff_phase = mix(iso_phase, dir_phase, saturate(dir_len));
  return vec4<f32>(max(irr.rgb, vec3<f32>(0.0)) * eff_phase, cov);
}

fn evaluate_volume_light_function(world_position : vec3<f32>, lf_index : u32) -> vec3<f32> {
  if (lf_index == 0u || lf_index >= arrayLength(&lightFunctionInfoBuffer)) {
    return vec3<f32>(1.0);
  }
  return evaluateLightFunctionInfo(
    lightFunctionInfoBuffer[lf_index],
    world_position,
    volume_view.cameraPos,
    lightFunctionAtlasTexture,
    projectorSampler,
    volume_view.lightFunctionAtlas.y,
    bitcast<u32>(volume_view.lightFunctionAtlas.z),
  );
}
#else
@group(0) @binding(8) var history_seed : texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var temporal_seed : texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var<storage, read> light_data : array<DirectLightSlot, 1024>;
@group(0) @binding(11) var<uniform> cluster_uniform : ClusterUniform;
@group(0) @binding(12) var projectorTexture : texture_2d<f32>;
@group(0) @binding(13) var projectorSampler : sampler;
@group(0) @binding(18) var density1 : texture_3d<f32>;
@group(0) @binding(19) var density2 : texture_3d<f32>;
@group(0) @binding(20) var density3 : texture_3d<f32>;
@group(0) @binding(21) var density4 : texture_3d<f32>;
@group(0) @binding(22) var density5 : texture_3d<f32>;
@group(0) @binding(23) var density6 : texture_3d<f32>;
@group(0) @binding(25) var atmosphere_transmittance : texture_2d<f32>;
@group(0) @binding(26) var atmosphere_sampler : sampler;
@group(0) @binding(24) var density7 : texture_3d<f32>;
@group(0) @binding(27) var density8 : texture_3d<f32>;
@group(0) @binding(28) var density9 : texture_3d<f32>;
@group(0) @binding(29) var density10 : texture_3d<f32>;
#endif

fn sample_volume_texture(source : texture_3d<f32>, coordinate : vec3<f32>) -> vec4<f32> {
  var uvw = coordinate;
  if (volume_params.bounds_max.w > 1.5) {
    // The new local optical field is finite, not periodic. Clamp at texel
    // centers using this owner's actual extent while retaining the shared
    // repeat sampler and the existing noise/scalar sampling behavior.
    let half_texel = vec3<f32>(0.5) / vec3<f32>(textureDimensions(source));
    uvw = clamp(uvw, half_texel, vec3<f32>(1.0) - half_texel);
  }
  return textureSampleLevel(source, density_sampler, uvw, 0.0);
}

fn sample_volume_source(coordinate : vec3<f32>) -> vec4<f32> {
  switch volume_owner {
    case 1u: { return sample_volume_texture(density1, coordinate); }
    case 2u: { return sample_volume_texture(density2, coordinate); }
    case 3u: { return sample_volume_texture(density3, coordinate); }
    case 4u: { return sample_volume_texture(density4, coordinate); }
    case 5u: { return sample_volume_texture(density5, coordinate); }
    case 6u: { return sample_volume_texture(density6, coordinate); }
    case 7u: { return sample_volume_texture(density7, coordinate); }
    case 8u: { return sample_volume_texture(density8, coordinate); }
    case 9u: { return sample_volume_texture(density9, coordinate); }
    case 10u: { return sample_volume_texture(density10, coordinate); }
    default: { return sample_volume_texture(density, coordinate); }
  }
}
fn hg(cos_theta : f32, anisotropy : f32) -> f32 {
  let g = clamp(anisotropy, -0.999, 0.999);
  let denominator = max(1.0 + g * g - 2.0 * g * clamp(cos_theta, -1.0, 1.0), EPSILON);
  return (1.0 - g * g) / (FOUR_PI * pow(denominator, 1.5));
}
fn reconstruct_world(uv : vec2<f32>, depth : f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let world = volume_view.inverseViewProj * clip;
  return world.xyz / max(abs(world.w), 1e-30);
}
// A global froxel slice is a view-Z plane. Local media retain their AABB and radial limit.
fn height_fog_ray_end(direction: vec3<f32>, depth: f32) -> f32 {
  let span = max(depth - volume_view.temporalProjection.x, 0.0);
  if volume_view.temporalProjection.z > 0.5 { return span; }
  return span / (volume_view.worldViewProj * vec4<f32>(direction, 0.0)).w;
}

fn ray_box_interval(origin : vec3<f32>, direction : vec3<f32>) -> vec2<f32> {
  let safe_direction = select(direction, vec3<f32>(EPSILON), abs(direction) < vec3<f32>(EPSILON));
  let reciprocal = 1.0 / safe_direction;
  let a = (volume_params.bounds_min.xyz - origin) * reciprocal;
  let b = (volume_params.bounds_max.xyz - origin) * reciprocal;
  let near_distance = max(max(min(a.x, b.x), min(a.y, b.y)), min(a.z, b.z));
  let far_distance = min(min(max(a.x, b.x), max(a.y, b.y)), max(a.z, b.z));
  return vec2<f32>(max(near_distance, 0.0), min(max(far_distance, near_distance), volume_params.optics.x));
}

fn owner_interval(origin: vec3<f32>, direction: vec3<f32>) -> vec2<f32> {
  if volume_params.global_view_depth > 0.0 {
    return vec2<f32>(0.0, height_fog_ray_end(direction, volume_params.global_view_depth));
  }
  return ray_box_interval(origin, direction);
}

fn evalSpotAttenuation(
lightPos : vec3<f32>, lightDir : vec3<f32>, worldPos : vec3<f32>,
cosInner : f32, cosOuter : f32, invRangeSquared : f32, decay : f32,
) -> f32 {
  let toLight = lightPos - worldPos;
  let dSquared = dot(toLight, toLight);
  let distance = evalDistanceAttenuation(dSquared, invRangeSquared, decay, EPSILON);
  let direction = normalize(select(vec3<f32>(0.0, 0.0, -1.0), toLight, dSquared > EPSILON));
  return distance * evalSpotCone(cosInner, cosOuter, dot(direction, -normalize(lightDir)));
}

fn shadowAtlasTile(light : DirectLightSlot) -> i32 {
  let encoded = light.metadata.y;
  if (encoded == 0xffffffffu) { return -1; }
  let tile = encoded & 0x3fffffffu;
  if (tile >= 4u) { return -1; }
  return i32(tile);
}

fn spotProjectorMatrix(light : DirectLightSlot) -> mat4x4<f32> {
  let tile = shadowAtlasTile(light);
  if (tile >= 0) {
    return volume_view.spotLightViewProj[tile];
  }
  return volume_view.spotLightViewProj[0];
}

fn selected_cluster_light_slot(value : f32) -> i32 {
  let slot = i32(round(value));
  if (slot < 0) { return -1; }
  let index = u32(slot);
  if (index >= cluster_uniform.grid.w || index >= 1024u) { return -1; }
  return slot;
}

fn spot_attenuation_at(world_position : vec3<f32>) -> f32 {
  let slot = selected_cluster_light_slot(volume_params.light_color.w);
  if (slot < 0) { return 0.0; }
  let light = light_data[u32(slot)];
  let projectorUv = projectSpotUv(spotProjectorMatrix(light), world_position);
  if (any(projectorUv < vec2<f32>(0.0)) || any(projectorUv > vec2<f32>(1.0))) { return 0.0; }
  return evalSpotAttenuation(
  light.position.xyz,
  light.direction.xyz,
  world_position,
  light.colorTimesIntensity.w,
  light.direction.w,
  light.position.w,
  decodeSpotDecay(light.channels.y),
  );
}

fn evalVolumePoint(
lightPos : vec3<f32>, colorTimesIntensity : vec3<f32>,
invRangeSquared : f32, decay : f32, worldPos : vec3<f32>,
) -> vec3<f32> {
  let toLight = lightPos - worldPos;
  return colorTimesIntensity * evalDistanceAttenuation(
    dot(toLight, toLight), invRangeSquared, decay, EPSILON,
  );
}

fn evalVolumeSpot(
lightPos : vec3<f32>, lightDir : vec3<f32>, colorTimesIntensity : vec3<f32>,
cosInner : f32, cosOuter : f32, invRangeSquared : f32, decay : f32, worldPos : vec3<f32>,
) -> vec3<f32> {
  return colorTimesIntensity * evalSpotAttenuation(
  lightPos, lightDir, worldPos, cosInner, cosOuter, invRangeSquared, decay,
  );
}

fn volume_point_radiance(world_position : vec3<f32>) -> vec3<f32> {
  let pointSlot = selected_cluster_light_slot(volume_params.emission.w);
  if (pointSlot < 0) { return vec3<f32>(0.0); }
  let point = light_data[u32(pointSlot)];
  var radiance = evalVolumePoint(
  point.position.xyz, point.colorTimesIntensity.xyz, point.position.w, point.colorTimesIntensity.w, world_position,
  );
#ifdef VOLUME_KERNEL_PIPELINE
  radiance = radiance * evaluate_volume_light_function(world_position, (point.metadata.x >> 16u) & 0xffffu);
#endif
  return radiance;
}

fn volume_spot_radiance(world_position : vec3<f32>) -> vec3<f32> {
  let spotSlot = selected_cluster_light_slot(volume_params.light_color.w);
  if (spotSlot < 0) { return vec3<f32>(0.0); }
  let spot = light_data[u32(spotSlot)];
  var radiance = evalVolumeSpot(
  spot.position.xyz, spot.direction.xyz, spot.colorTimesIntensity.xyz,
  spot.colorTimesIntensity.w, spot.direction.w, spot.position.w, decodeSpotDecay(spot.channels.y), world_position,
  );
#ifdef VOLUME_KERNEL_PIPELINE
  radiance = radiance * evaluate_volume_light_function(world_position, (spot.metadata.x >> 16u) & 0xffffu);
#endif
  // Only the renderer-selected projector owner may consume the shared map.
  if (spot.metadata.y == 0xffffffffu || (spot.metadata.y & 0x40000000u) == 0u) {
    return radiance;
  }
  let projectorUv = projectSpotUv(spotProjectorMatrix(spot), world_position);
  if (!(projectorUv.x >= 0.0 && projectorUv.x <= 1.0 && projectorUv.y >= 0.0 && projectorUv.y <= 1.0)) {
    // A SpotLight map modulates the light only inside its projected tile.
    // Three keeps the cone/attenuation result outside that tile; the map is
    // not a second frustum mask.
    return radiance;
  }
  return radiance * textureSampleLevel(projectorTexture, projectorSampler, projectorUv, 0.0).rgb;
}

fn volume_spot_shadow_intensity() -> f32 {
  let spotSlot = selected_cluster_light_slot(volume_params.light_color.w);
  if (spotSlot < 0) { return 1.0; }
  return saturate(light_data[u32(spotSlot)].auxiliary.z);
}

fn volume_light_radiance(world_position : vec3<f32>) -> vec3<f32> {
  let mode = u32(round(volume_params.optics.z));
  if (mode == 0u) {
    var solar=vec3<f32>(1.0);
    if view_atmosphere_aerial_enabled(volume_view) {
      solar=atmosphere_solar_transmittance(volume_view.atmosphere,atmosphere_position(volume_view.atmosphere,world_position),normalize(-volume_view.lightDir),atmosphere_transmittance,atmosphere_sampler);
#ifndef VOLUME_KERNEL_PIPELINE
      solar = solar / FOUR_PI;
#endif
    }
#ifdef VOLUME_KERNEL_PIPELINE
    let dir_lf = evaluate_volume_light_function(world_position, bitcast<u32>(volume_view.lightFunctionAtlas.x));
    return volume_params.light_color.xyz * solar * dir_lf;
#else
    return cloud_apply_direct_solar(
    volume_params.light_color.xyz*solar,
    world_position,
    volume_view.cloudShadowOrigin,
    volume_view.cloudShadowRight.xyz,
    volume_view.cloudShadowUp.xyz,
    volume_view.cloudShadowProjection,
    );
#endif
  }
  var radiance = vec3<f32>(0.0);
  if (mode == 1u || mode == 3u) {
    radiance = radiance + volume_point_radiance(world_position);
  }
  if (mode == 2u || mode == 3u) {
    radiance = radiance + volume_spot_radiance(world_position);
  }
  return radiance;
}

fn volume_light_radiance_pair(world_position : vec3<f32>, spot_visibility : f32) -> vec3<f32> {
  // Keep the pair's PointLight term independent from the SpotLight shadow.
  return volume_point_radiance(world_position) +
  volume_spot_radiance(world_position) *
  mix(1.0, spot_visibility, volume_spot_shadow_intensity());
}

#ifdef VOLUME_KERNEL_PIPELINE
// LightScatteringCS local-light loop: scatter all packed scene
// PointLight & SpotLight slots in [extinction.w, extinction.w + albedo.w) with per-light
// Henyey-Greenstein phase and a smooth near-light distance floor (0.16 m^2) to prevent
// froxel-center singularities.
fn volume_local_lights_inscatter(
  world_position : vec3<f32>,
  ray_direction : vec3<f32>,
  anisotropy : f32,
) -> vec3<f32> {
  let local_count = u32(max(volume_params.albedo.w, 0.0));
  if (local_count == 0u) { return vec3<f32>(0.0); }
  let local_start = u32(max(volume_params.extinction.w, 0.0));
  let max_slots = min(cluster_uniform.grid.w, 1024u);
  let local_end = min(local_start + local_count, max_slots);
  var accum = vec3<f32>(0.0);
  for (var li = local_start; li < local_end; li = li + 1u) {
    let slot = light_data[li];
    let to_light = slot.position.xyz - world_position;
    let dist_sq = dot(to_light, to_light);
    if (slot.position.w > 0.0 && dist_sq * slot.position.w >= 1.0) { continue; }
    let safe_dist_sq = dist_sq + 0.16;
    let ldir = to_light * inverseSqrt(max(dist_sq, 1e-6));
    let kind = slot.metadata.x & 0xffu;
    var atten = 0.0;
    if (kind == 1u) {
      let decay = decodeSpotDecay(slot.channels.y);
      let dist_atten = evalDistanceAttenuation(safe_dist_sq, slot.position.w, decay, 0.16);
      let cone = evalSpotCone(slot.colorTimesIntensity.w, slot.direction.w, dot(ldir, -normalize(slot.direction.xyz)));
      atten = dist_atten * cone;
    } else {
      atten = evalDistanceAttenuation(safe_dist_sq, slot.position.w, slot.colorTimesIntensity.w, 0.16);
    }
    if (atten <= 0.0) { continue; }
    let lf = evaluate_volume_light_function(world_position, (slot.metadata.x >> 16u) & 0xffffu);
    let local_phase = hg(dot(ldir, ray_direction), anisotropy);
    accum += slot.colorTimesIntensity.xyz * (atten * local_phase) * lf;
  }
  return accum;
}
#endif

fn isFinite(value : f32) -> bool {
  return value == value && abs(value) < 3.402823e+38;
}

fn finiteVec3(value : vec3<f32>) -> bool {
  return isFinite(value.x) && isFinite(value.y) && isFinite(value.z);
}

// Match the pinned Three.js VolumeNodeMaterial density expression while
// keeping the authored TextureAsset and its renderer-owned sampler intact.
fn volume_sample_grain(
position : vec3<f32>,
scale : f32,
time_scaled : vec3<f32>,
time_scale : f32,
) -> f32 {
  let coordinate = fract((position + time_scaled * time_scale) * scale);
  return sample_volume_source(coordinate).r + 0.5;
}

// RGB carries albedo * density and A carries density. Filtering these optical
// coefficients preserves color at field/vacuum boundaries without a second
// density multiplication. Legacy scalar sources have unit field albedo.
fn volume_optical_sample(position : vec3<f32>, world_time_seconds : f32) -> vec4<f32> {
  // Uniform media have unit density and unit field albedo everywhere inside
  // the owner bounds; extinction alone scales them, so no texture is read.
  if (volume_params.bounds_max.w > 2.5) { return vec4<f32>(1.0); }
  if (volume_params.bounds_max.w > 0.5) {
    let coordinate = (position - volume_params.bounds_min.xyz) /
    max(volume_params.bounds_max.xyz - volume_params.bounds_min.xyz, vec3<f32>(EPSILON));
    let field = sample_volume_source(saturate(coordinate));
    if (volume_params.bounds_max.w > 1.5) {
      let density_value = max(field.a, 0.0);
      return vec4<f32>(clamp(field.rgb, vec3<f32>(0.0), vec3<f32>(density_value)), density_value);
    }
    return vec4<f32>(max(field.r, 0.0));
  }
  let time = world_time_seconds;
  let time_scaled = vec3<f32>(time, 0.0, time * 0.3);
  var grain = volume_sample_grain(position, 0.1, time_scaled, 1.0);
  grain = grain * volume_sample_grain(position, 0.05, time_scaled, 1.0);
  grain = grain * volume_sample_grain(position, 0.02, time_scaled, 2.0);
  // TSL's smokeAmount.mix(1, grain) expands to mix(1, grain, 2).
  return vec4<f32>(max(2.0 * grain - 1.0, 0.0));
}

// Each owner enters and exits once along a ray. Toggling its bit at both
// sorted boundaries also handles touching boxes without marching the gap.
struct MediumBoundary {
  distance : f32,
  bit : u32,
};

@compute @workgroup_size(8, 8, 1)
fn volume_integrate(@builtin(global_invocation_id) id : vec3<u32>) {
  volume_params = volume_set.scene;
  let owner_count = clamp(u32(volume_params.bounds_min.w), 1u, 11u);
  let output_size = textureDimensions(resolved);
  if (any(id.xy >= output_size)) { return; }
  let uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(output_size);
  let origin = reconstruct_world(uv, 1.0);
  let far_point = reconstruct_world(uv, 0.5);
  let ray_direction = normalize(far_point - origin);
  let depth_size = textureDimensions(scene_depth);
  let pixel = min(vec2<u32>(uv * vec2<f32>(depth_size)), max(depth_size, vec2<u32>(1u)) - vec2<u32>(1u));
  let scene_depth_value = textureLoad(scene_depth, vec2<i32>(pixel), 0);
  let scene_world = reconstruct_world(uv, scene_depth_value);
  let scene_distance = select(1e30, max(dot(scene_world - origin, ray_direction), 0.0), scene_depth_value > 0.0);
#ifdef VOLUME_KERNEL_PIPELINE
  let owner_layers = u32(volume_set.scene.bounds_max.w);
#else
  let owner_layers = textureNumLayers(froxel) / owner_count;
#endif
  let visibility_depth = max(owner_layers * 4u, 1u);
  // Frame-independent spatial Interleaved Gradient Noise (IGN) breaks coherent
  // depth/height-slice horizontal banding into sub-pixel micro-dither resolved
  // by volume-composite's edge-aware bilateral filter (spirit).
  let ray_ign = fract(52.9829189 * fract(dot(vec2<f32>(id.xy), vec2<f32>(0.06711056, 0.00583715))));
  let ray_step_count = 96u;
  // Keep the original interval for both visibility coordinates and the
  // integration lattice. Clip the final step, not the lattice, at scene depth.
  var boundaries : array<MediumBoundary, 22>;
  var boundary_count = 0u;
  var clipped_far = 0.0;
  for (var owner = 0u; owner < owner_count; owner += 1u) {
    volume_params = volume_set.members[owner];
    let member = owner_interval(origin, ray_direction);
    let end = min(member.y, scene_distance);
    if (end <= member.x) { continue; }
    clipped_far = max(clipped_far, end);
    boundaries[boundary_count] = MediumBoundary(member.x, 1u << owner);
    boundaries[boundary_count + 1u] = MediumBoundary(member.y, 1u << owner);
    boundary_count += 2u;
  }
  if (boundary_count > 2u) {
    for (var i = 1u; i < boundary_count; i += 1u) {
      let value = boundaries[i];
      var j = i;
      while (j > 0u) {
        if (boundaries[j - 1u].distance <= value.distance) { break; }
        boundaries[j] = boundaries[j - 1u];
        j -= 1u;
      }
      boundaries[j] = value;
    }
  }
  var transmittance = 1.0;
  var scattering = vec3<f32>(0.0);
#ifdef VOLUME_KERNEL_PIPELINE
  let has_dynamic_gi_gi = arrayLength(&dynamic_gi_gi_volume) >= 32769u;
#endif
  var mask = 0u;
  for (var interval_index = 1u; interval_index < boundary_count; interval_index += 1u) {
    let boundary = boundaries[interval_index - 1u];
    let interval_start = boundary.distance;
    let interval_end = boundaries[interval_index].distance;
    if (interval_start >= clipped_far) { break; }
    mask ^= boundary.bit;
    if (mask == 0u || interval_end <= interval_start) { continue; }

    // Most rays cross only one owner at a time, even in multi-volume scenes.
    let single_owner = (mask & (mask - 1u)) == 0u;
    var single_interval = vec2<f32>(0.0);
    var single_span = EPSILON;
    var single_phase = 0.0;
    var single_sigma_scale = 0.0;
    if (single_owner) {
      volume_params = volume_set.members[firstTrailingBit(mask)];
      single_interval = owner_interval(origin, ray_direction);
      single_span = max(single_interval.y - single_interval.x, EPSILON);
      single_phase = hg(dot(-normalize(volume_params.light_direction.xyz), ray_direction), volume_params.optics.y);
      single_sigma_scale = max(dot(volume_params.extinction.xyz, vec3<f32>(0.3333333)), 0.0);
    }
    let ray_step = (interval_end - interval_start) / f32(ray_step_count);
    for (var step = 0u; step < ray_step_count; step = step + 1u) {
      let segment_start = interval_start + f32(step) * ray_step;
      let segment_length = clamp(clipped_far - segment_start, 0.0, ray_step);
      // Later segments are farther away. A zero-length depth-clipped segment
      // and every following segment contribute nothing, so finish this interval.
      if (segment_length <= 0.0) { break; }
      if (segment_length > 0.0) {
        // Near a punctual source, inverse-square falloff and the spot cone
        // vary faster than the base interval. Refine only these short segments;
        // increasing the whole-ray budget would waste work away from the source.
        let midpoint = origin + ray_direction * (segment_start + segment_length * 0.5);
        var nearest_light_squared = 1e20;
        for (var bits = mask; bits != 0u; bits &= bits - 1u) {
          let owner = firstTrailingBit(bits);
          volume_params = volume_set.members[owner];
          let light_mode = u32(round(volume_params.optics.z));
          let point_slot = selected_cluster_light_slot(volume_params.emission.w);
          let spot_slot = selected_cluster_light_slot(volume_params.light_color.w);
          if ((light_mode == 1u || light_mode == 3u) && point_slot >= 0) {
            let offset = midpoint - light_data[u32(point_slot)].position.xyz;
            nearest_light_squared = min(nearest_light_squared, dot(offset, offset));
          }
          if ((light_mode == 2u || light_mode == 3u) && spot_slot >= 0) {
            let offset = midpoint - light_data[u32(spot_slot)].position.xyz;
            nearest_light_squared = min(nearest_light_squared, dot(offset, offset));
          }
        }
        let subdivisions = select(1u, 4u, nearest_light_squared < 16.0 * ray_step * ray_step);
        let sample_length = segment_length / f32(subdivisions);
        for (var substep = 0u; substep < subdivisions; substep = substep + 1u) {
          let sample_t = segment_start + (f32(substep) + ray_ign) * sample_length;
          let world_position = origin + ray_direction * sample_t;
          var extinction = 0.0;
          var source = vec3<f32>(0.0);
          var emission = vec3<f32>(0.0);
          for (var bits = mask; bits != 0u; bits &= bits - 1u) {
            let owner = firstTrailingBit(bits);
            volume_owner = owner;
            volume_params = volume_set.members[owner];
            var member_interval = single_interval;
            var member_span = single_span;
            var phase = single_phase;
            var sigma_scale = single_sigma_scale;
            if (!single_owner) {
              member_interval = owner_interval(origin, ray_direction);
              member_span = max(member_interval.y - member_interval.x, EPSILON);
              phase = hg(dot(-normalize(volume_params.light_direction.xyz), ray_direction), volume_params.optics.y);
              sigma_scale = max(dot(volume_params.extinction.xyz, vec3<f32>(0.3333333)), 0.0);
            }
            // The exact Three.js smokeAmount transform can produce negative values
            // from its signed noise domain. Beer-Lambert optical depth is physical
            // extinction, so the renderer clamps only this consumed density while
            // retaining the authored source expression and its signed diagnostics.
            var optical_sample = volume_optical_sample(world_position, volume_params.simulation.x);
#ifdef VOLUME_KERNEL_PIPELINE
            if (volume_params.simulation.z > 0.0) {
              // Match the signed altitude of global height fog. The engine
              // stores the natural exponential coefficient per meter.
              let altitude = world_position.y - volume_params.simulation.w;
              optical_sample = optical_sample * exp(-altitude * volume_params.simulation.z);
            }
#endif
            let density_value = optical_sample.a;
            let norm_t = saturate((sample_t - member_interval.x) / member_span);
            let sample_position = clamp(
            pow(norm_t, VOLUME_SLICE_INV_EXPONENT) * f32(visibility_depth) - 0.5,
            0.0,
            f32(visibility_depth - 1u),
            );
            let lower_position = u32(floor(sample_position));
            let upper_position = min(lower_position + 1u, visibility_depth - 1u);
            let interpolation = sample_position - f32(lower_position);
            let slice_group = owner * owner_layers + lower_position / 4u;
            let upper_group = owner * owner_layers + upper_position / 4u;
            let lower_packed = textureSampleLevel(froxel, froxel_sampler, uv, i32(slice_group), 0.0);
            // Four visibility slices share one RGBA texel. Crossing a channel
            // within that group reuses the identical filtered texture result.
            var upper_packed = lower_packed;
            if (upper_group != slice_group) {
              upper_packed = textureSampleLevel(froxel, froxel_sampler, uv, i32(upper_group), 0.0);
            }
            let lower_visibility = lower_packed[i32(lower_position % 4u)];
            let upper_visibility = upper_packed[i32(upper_position % 4u)];
            let shadow_visibility = saturate(mix(lower_visibility, upper_visibility, interpolation));
            // Apply the packed SpotLight shadow only to the spot contribution.
            // PointLight distance attenuation remains independent of the spot cone.
            let mode = u32(round(volume_params.optics.z));
            let visibility = select(
            shadow_visibility,
            mix(1.0, shadow_visibility, volume_spot_shadow_intensity()),
            mode == 2u || mode == 3u,
            );
            // select evaluates both radiance producers, including unused light
            // and projector work. The owner's light mode is uniform here.
            var radiance = vec3<f32>(0.0);
            if (mode == 3u) {
              radiance = volume_light_radiance_pair(world_position, visibility);
            } else {
              radiance = volume_light_radiance(world_position) * visibility;
            }
            let sigma = sigma_scale * density_value;
            extinction += sigma;
            let sigma_scatter = volume_params.albedo.xyz * (optical_sample.rgb * sigma_scale);
#ifdef VOLUME_KERNEL_PIPELINE
            // HG is normalized. The host converts legacy primary light inputs at packing.
            let medium_scatter = sigma_scatter;
#else
            let medium_scatter = sigma_scatter * FOUR_PI;
#endif
            source += radiance * phase * medium_scatter;
#ifdef VOLUME_KERNEL_PIPELINE
            // LightScatteringCS: local-light in-scattering uses
            // physical normalized HG phase * sigma_s directly (no legacy 4*PI boost),
            // plus live DynamicGi Translucency Volume GI (replacing flat SkyLight ambient where covered).
            var ambient_inscatter = volume_view.lightColor;
            if (has_dynamic_gi_gi) {
              let dynamic_gi_gi = sample_dynamic_gi_volumetric_gi(world_position, ray_direction, volume_params.optics.y);
              ambient_inscatter = mix(ambient_inscatter, dynamic_gi_gi.rgb, dynamic_gi_gi.a);
            }
            source += (volume_local_lights_inscatter(world_position, ray_direction, volume_params.optics.y) +
              ambient_inscatter) * sigma_scatter;
#endif
            emission += volume_params.emission.xyz * density_value;
          }
          // Add local optical coefficients before integration: overlap must not
          // depend on entity order or composite two separately integrated images.
          let local_transmittance = exp(-extinction * sample_length);
          let local_scatter = source * (1.0 - local_transmittance) / max(extinction, EPSILON) +
          emission * sample_length;
          scattering = scattering + transmittance * local_scatter;
          transmittance = transmittance * local_transmittance;
        }
      }
    }
  }
  let finite = isFinite(transmittance) && finiteVec3(scattering);
  let result = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), vec4<f32>(scattering, transmittance), finite);
  textureStore(resolved, id.xy, result);
#ifdef VOLUME_KERNEL_PIPELINE
  // The resolved value represents a complete ray segment, including the
  // actual surface, medium bounds or maximum distance that ended the integral.
  let endpoint = origin + ray_direction * clipped_far;
  let radius = distance(endpoint, volume_view.cameraPos);
  let valid = finite && isFinite(radius) && clipped_far > 0.0;
  textureStore(endpoint_distance, id.xy, vec4<f32>(select(0.0, radius, valid)));
#endif
#ifndef VOLUME_KERNEL_PIPELINE
  if (volume_set.scene.optics.w < 0.5) {
    textureStore(history_seed, id.xy, result);
    textureStore(temporal_seed, id.xy, result);
  }
#endif
}

#define_import_path forgeax_view::volume_scatter_temporal_3d
// UE 5.9 VolumetricFog LightScatteringCS equivalent:
// Evaluates directional (CSM/VSM + Cloud Shadow Beer map + Atmosphere transmittance + LF Atlas),
// shadowed primary & local Point/Spot lights (Spot 2D-array + Point cube-array + Projector + LF Atlas),
// SkyLight ambient + live Lumen 2-Band RGB SH 3D Translucency Volume GI, and 3D temporal reprojection.
// Sampled textures = 12/16 (with Point cube-array) / 11/16 (without), SSBOs = 2 (+3 VSM = 5 <= 8).

struct VolumeShadowArrayParams {
  // x: hasDirShadow (0|1), y: dirCascadeCount, z: hasSpotShadow (0|1), w: spotLayerCount
  counts : vec4<f32>,
  // Spot shadow tile index [0..3] -> spotShadowMap array layer index (< 0 means unshadowed)
  spotLayers : vec4<f32>,
  // x: hasPointShadow (0|1), y: pointCubeCount (0..4), z: frameIndex, w: reserved
  pointMeta : vec4<f32>,
  // Per point shadow cube [0..3]: (near, far, depthBias, shadowIntensity)
  pointNearFarBias : array<vec4<f32>, 4>,
};

struct ClusterUniform {
  grid : vec4<u32>,
  near_far_log : vec4<f32>,
};

struct VolumeParams {
  bounds_min : vec4<f32>,
  bounds_max : vec4<f32>,
  extinction : vec4<f32>,
  albedo : vec4<f32>,
  emission : vec4<f32>,
  light_direction : vec3<f32>,
  global_view_depth : f32,
  light_color : vec4<f32>,
  optics : vec4<f32>,
  simulation : vec4<f32>,
};

struct VolumeSet {
  scene : VolumeParams,
  members : array<VolumeParams, 11>,
};

const EPSILON : f32 = 1e-5;
const FOUR_PI : f32 = 12.566370614359172;
const VOLUME_SLICE_EXPONENT : f32 = 1.5;
const VOLUME_SLICE_INV_EXPONENT : f32 = 0.666666667;
const DIRECT_LIGHT_METADATA_SENTINEL : u32 = 0xffffffffu;
const DIRECT_LIGHT_TILE_MASK : u32 = 0x3fffffffu;

@group(0) @binding(0) var<uniform> volume_view : View;
@group(0) @binding(1) var<uniform> volume_set : VolumeSet;
@group(0) @binding(2) var vbuffer_a : texture_3d<f32>;
@group(0) @binding(3) var vbuffer_b : texture_3d<f32>;
@group(0) @binding(4) var shadowMap : texture_depth_2d_array;
@group(0) @binding(5) var spotShadowMap : texture_depth_2d_array;
@group(0) @binding(6) var shadowSampler : sampler_comparison;
@group(0) @binding(7) var cloudShadowMap : texture_2d<f32>;
@group(0) @binding(8) var atmosphere_transmittance : texture_2d<f32>;
@group(0) @binding(9) var lightFunctionAtlasTexture : texture_2d<f32>;
@group(0) @binding(10) var projectorTexture : texture_2d<f32>;
@group(0) @binding(11) var linearSampler : sampler;
@group(0) @binding(12) var scatter_history_read : texture_3d<f32>;
@group(0) @binding(13) var scatter_history_write : texture_storage_3d<rgba16float, write>;
@group(0) @binding(14) var<storage, read> light_data : array<DirectLightSlot>;
@group(0) @binding(15) var<uniform> cluster_uniform : ClusterUniform;
@group(0) @binding(16) var<uniform> shadow_params : VolumeShadowArrayParams;
@group(0) @binding(17) var<storage, read> lightFunctionInfoBuffer : array<LightFunctionAtlasLightInfo>;
@group(0) @binding(18) var t_lumen_translucency_gi0 : texture_3d<f32>;
@group(0) @binding(24) var t_lumen_translucency_gi1 : texture_3d<f32>;
#ifdef VOLUME_POINT_SHADOW
@group(0) @binding(19) var pointShadowMap : texture_depth_cube_array;
#endif

var<private> volume_params : VolumeParams;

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

fn froxel_slice_distance(slice_norm : f32, near_z : f32, max_dist : f32) -> f32 {
  let span = max(max_dist - near_z, 1e-3);
  return near_z + span * pow(saturate(slice_norm), VOLUME_SLICE_EXPONENT);
}

fn camera_view_depth(world_position : vec3<f32>) -> f32 {
  let clip = volume_view.temporalCurrentViewProj * vec4<f32>(world_position, 1.0);
  let ndc_depth = clip.z / max(abs(clip.w), 1e-5);
  let orthographic_depth = volume_view.temporalProjection.y -
    ndc_depth * (volume_view.temporalProjection.y - volume_view.temporalProjection.x);
  return select(max(clip.w, 0.0), max(orthographic_depth, 0.0), volume_view.temporalProjection.z >= 0.5);
}

fn sample_shadow_2d_array_pcf(
  tex : texture_depth_2d_array,
  samp : sampler_comparison,
  tile_uv : vec2<f32>,
  layer : i32,
  ref_depth : f32,
  half_width : i32,
) -> f32 {
  let dims = max(vec2<f32>(textureDimensions(tex, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims;
  let uv_lo = texel * 0.5;
  let uv_hi = vec2<f32>(1.0) - texel * 0.5;
  let center_uv = clamp(tile_uv, uv_lo, uv_hi);
  let hw = clamp(half_width, 0i, 1i);
  var lit = 0.0;
  var samples = 0.0;
  for (var dy : i32 = -hw; dy <= hw; dy = dy + 1i) {
    for (var dx : i32 = -hw; dx <= hw; dx = dx + 1i) {
      let sample_uv = clamp(center_uv + vec2<f32>(f32(dx), f32(dy)) * texel, uv_lo, uv_hi);
      lit = lit + textureSampleCompareLevel(tex, samp, sample_uv, layer, ref_depth);
      samples = samples + 1.0;
    }
  }
  return lit / max(samples, 1.0);
}

fn volume_sample_cascade_layer(world_position : vec3<f32>, layer : u32) -> vec2<f32> {
  var light_matrix = volume_view.lightViewProj_D;
  switch (layer) {
    case 0u: { light_matrix = volume_view.lightViewProj_A; }
    case 1u: { light_matrix = volume_view.lightViewProj_B; }
    case 2u: { light_matrix = volume_view.lightViewProj_C; }
    default: { }
  }
  let clip = light_matrix * vec4<f32>(world_position, 1.0);
  let projected = clip.xyz / max(abs(clip.w), 1e-5);
  let tile_uv = vec2<f32>(projected.x * 0.5 + 0.5, -projected.y * 0.5 + 0.5);
  if (!(tile_uv.x >= 0.0 && tile_uv.x <= 1.0 && tile_uv.y >= 0.0 && tile_uv.y <= 1.0 && projected.z >= 0.0 && projected.z <= 1.0)) {
    return vec2<f32>(1.0, 0.0);
  }
  if (shadow_params.counts.x < 0.5 || layer >= textureNumLayers(shadowMap)) { return vec2<f32>(1.0, 1.0); }
  let filter_profile = clamp(u32(round(volume_view.directionalShadowFilter.x)), 1u, 6u);
  let half_width = select(1i, 0i, filter_profile == 1u);
  let ref_depth = projected.z + volume_view.depthBias;
  let lit = sample_shadow_2d_array_pcf(shadowMap, shadowSampler, tile_uv, i32(layer), ref_depth, half_width);
  return vec2<f32>(lit, 1.0);
}

fn volume_cascade(world_position : vec3<f32>, view_depth : f32) -> f32 {
  if (volume_view.cascadeCount < 1.0) { return 1.0; }
  let count = u32(max(volume_view.cascadeCount, 1.0));
  if (view_depth > volume_view.splitPlanes[count - 1u].x) { return 1.0; }
  var layer = count - 1u;
  for (var index = 0u; index < count - 1u; index = index + 1u) {
    if (view_depth < volume_view.splitPlanes[index].x) { layer = index; break; }
  }
  let primary = volume_sample_cascade_layer(world_position, layer);
  if (primary.y < 0.5) {
    if (layer + 1u < count) {
      let fallback = volume_sample_cascade_layer(world_position, layer + 1u);
      return select(1.0, fallback.x, fallback.y > 0.5);
    }
    return 1.0;
  }
  if (volume_view.cascadeBlend > 0.0 && layer + 1u < count) {
    let split = volume_view.splitPlanes[layer].x;
    let width = split * volume_view.cascadeBlend;
    if (width > 0.0 && view_depth > split - width) {
      let next = volume_sample_cascade_layer(world_position, layer + 1u);
      if (next.y > 0.5) {
        let blend = smoothstep(0.0, 1.0, 1.0 - (split - view_depth) / width);
        return mix(primary.x, next.x, blend);
      }
    }
  }
  return primary.x;
}

fn dir_shadow_visibility_at(world_position : vec3<f32>) -> f32 {
  let cloud_vis = cloud_direct_solar_factor(
    world_position,
    volume_view.cloudShadowOrigin,
    volume_view.cloudShadowRight.xyz,
    volume_view.cloudShadowUp.xyz,
    volume_view.cloudShadowProjection,
  );
  if (volume_params.bounds_min.w < 0.5) { return cloud_vis; }
#ifdef VOLUME_VIRTUAL_SHADOW
  return vsmVolumeVisibility(world_position) * cloud_vis;
#else
  let view_depth = camera_view_depth(world_position);
  return volume_cascade(world_position, view_depth) * cloud_vis;
#endif
}

fn shadowAtlasTile(light : DirectLightSlot) -> i32 {
  let encoded = light.metadata.y;
  if (encoded == DIRECT_LIGHT_METADATA_SENTINEL) { return -1; }
  let tile = encoded & DIRECT_LIGHT_TILE_MASK;
  if (tile >= 4u) { return -1; }
  return i32(tile);
}

fn selected_cluster_light_slot(value : f32) -> i32 {
  let slot = i32(round(value));
  if (slot < 0) { return -1; }
  let index = u32(slot);
  if (index >= cluster_uniform.grid.w || index >= 1024u) { return -1; }
  return slot;
}

fn eval_spot_shadow_for_slot(slot : DirectLightSlot, world_position : vec3<f32>) -> f32 {
  let encodedTile = shadowAtlasTile(slot);
  if (encodedTile < 0 || shadow_params.counts.z < 0.5) { return 1.0; }
  let tile = u32(encodedTile);
  let raw_layer = shadow_params.spotLayers[tile];
  if (raw_layer < 0.0) { return 1.0; }
  let spot_layer = u32(round(raw_layer));
  if (spot_layer >= textureNumLayers(spotShadowMap)) { return 1.0; }
  let clip = volume_view.spotLightViewProj[tile] * vec4<f32>(world_position, 1.0);
  if (clip.w <= 1e-5) { return 1.0; }
  let projected = clip.xyz / clip.w;
  let local_uv = vec2<f32>(projected.x * 0.5 + 0.5, -projected.y * 0.5 + 0.5);
  if (any(local_uv < vec2<f32>(0.0)) || any(local_uv > vec2<f32>(1.0)) || projected.z < 0.0 || projected.z > 1.0) {
    return 1.0;
  }
  let vis = textureSampleCompareLevel(
    spotShadowMap,
    shadowSampler,
    local_uv,
    i32(spot_layer),
    projected.z + slot.auxiliary.x,
  );
  return mix(1.0, vis, saturate(slot.auxiliary.z));
}

fn eval_point_shadow_for_slot(slot : DirectLightSlot, world_position : vec3<f32>) -> f32 {
#ifdef VOLUME_POINT_SHADOW
  if (shadow_params.pointMeta.x < 0.5) { return 1.0; }
  let encoded = slot.metadata.y;
  if (encoded == DIRECT_LIGHT_METADATA_SENTINEL) { return 1.0; }
  let cube_layer = encoded & DIRECT_LIGHT_TILE_MASK;
  if (cube_layer >= 4u || f32(cube_layer) >= shadow_params.pointMeta.y) { return 1.0; }
  let params = shadow_params.pointNearFarBias[cube_layer];
  let near_z = max(params.x, 1e-4);
  let far_z = max(params.y, near_z + 1e-3);
  let bias = params.z;
  let intensity = saturate(params.w);
  let d = world_position - slot.position.xyz;
  let largest = max(abs(d.x), max(abs(d.y), abs(d.z)));
  if (largest < near_z || largest > far_z) { return 1.0; }
  let ndc_z = saturate((near_z * (far_z - largest)) / max(largest * (far_z - near_z), 1e-5));
  let vis = textureSampleCompareLevel(pointShadowMap, shadowSampler, d, i32(cube_layer), saturate(ndc_z + bias));
  return mix(1.0, vis, intensity);
#else
  return 1.0;
#endif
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
    linearSampler,
    volume_view.lightFunctionAtlas.y,
    bitcast<u32>(volume_view.lightFunctionAtlas.z),
  );
}

struct LumenVolumetricShSample {
  sh_r : vec4<f32>,
  sh_g : vec4<f32>,
  sh_b : vec4<f32>,
  coverage : f32,
};

// UE 5.9.0 VolumetricFog.usf:1032-1039 & LumenTranslucencyVolumeShared.ush:40-58:
// Hardware-trilinear dual 3D texture lookup hoisted ONCE per froxel outside the owner loop.
fn sample_lumen_translucency_sh_3d(
  screen_uv : vec2<f32>,
  world_position : vec3<f32>,
) -> LumenVolumetricShSample {
  let gi_dims = textureDimensions(t_lumen_translucency_gi0);
  if (gi_dims.z <= 1u) {
    return LumenVolumetricShSample(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), 0.0);
  }
  let view_z = camera_view_depth(world_position);
  // Matches UE GetTranslucencyGridZParams (SI meters: logZScale=1.0, logZOffset=1.0, endDist=80m, gridZ=32).
  let z_slice = log2(max(view_z, 0.0) + 1.0) * 5.04743757;
  let norm_z = z_slice / f32(gi_dims.z);
  if (norm_z >= 1.0) {
    return LumenVolumetricShSample(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), 0.0);
  }
  let half_tex = vec3<f32>(0.5) / vec3<f32>(gi_dims);
  let vol_uvw = clamp(vec3<f32>(screen_uv, norm_z), half_tex, vec3<f32>(1.0) - half_tex);
  let amb_valid = textureSampleLevel(t_lumen_translucency_gi0, linearSampler, vol_uvw, 0.0);
  let dir_l1 = textureSampleLevel(t_lumen_translucency_gi1, linearSampler, vol_uvw, 0.0).xyz;
  let fade = saturate((1.0 - norm_z) * 16.0);
  let cov = saturate(amb_valid.a * fade);
  if (cov <= 1e-4) {
    return LumenVolumetricShSample(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), 0.0);
  }
  let amb_rgb = max(amb_valid.rgb, vec3<f32>(0.0));
  let amb_lum = dot(amb_rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let norm_amb = amb_rgb / (amb_lum + 1e-5);
  return LumenVolumetricShSample(
    vec4<f32>(amb_rgb.r, dir_l1 * norm_amb.r),
    vec4<f32>(amb_rgb.g, dir_l1 * norm_amb.g),
    vec4<f32>(amb_rgb.b, dir_l1 * norm_amb.b),
    cov,
  );
}

// UE 5.9.0 VolumetricFog.usf:1020-1039 & LumenTranslucencyVolumeLighting.usf:275-296:
// Evaluates max(DotSH(TranslucencyGISH, RotatedHGZonalHarmonic(ray_direction, anisotropy)), 0.0)
// preserving per-channel RGB directional anisotropy and exact uniform-sky energy conservation.
// `t_lumen_translucency_gi0/gi1` store unfiltered SH scaled by `PI / N^2 = 0.25 * TrueSH`
// (matching UE `LumenTranslucencyVolumeLighting.usf:276` before `TranslucencyVolumeIntensityScale = 4`).
// Scaling the orthonormal 2-band HG SH projection (`g^l * Y_lm(ray_direction)`) by `4.0` recovers
// the exact full-sphere integral `integral(L(w) * p_HG(w . ray_direction, g) dw)`:
//   - Uniform white sky L = 1.0 -> (sqrt(PI)/2) * (4 / (2*sqrt(PI))) = 1.0 (matches `volume_view.lightColor`).
//   - Directional source E * delta(w - w_L) -> E/(4*PI) * (1 + 3*g*(w_L . ray_direction)), spherical integral = E.
fn eval_lumen_volumetric_gi_sh(
  lumen_sh : LumenVolumetricShSample,
  ray_direction : vec3<f32>,
  anisotropy : f32,
) -> vec3<f32> {
  let g = clamp(anisotropy, -0.999, 0.999);
  let rotated_hg = vec4<f32>(
    0.28209479,
    -0.48860251 * ray_direction.y * g,
    0.48860251 * ray_direction.z * g,
    -0.48860251 * ray_direction.x * g,
  ) * 4.0;
  return max(
    vec3<f32>(
      dot(lumen_sh.sh_r, rotated_hg),
      dot(lumen_sh.sh_g, rotated_hg),
      dot(lumen_sh.sh_b, rotated_hg),
    ),
    vec3<f32>(0.0),
  );
}

fn eval_spot_primary(slot : DirectLightSlot, world_position : vec3<f32>) -> vec3<f32> {
  let to_light = slot.position.xyz - world_position;
  let dist_sq = dot(to_light, to_light);
  let dist_atten = evalDistanceAttenuation(dist_sq, slot.position.w, decodeSpotDecay(slot.channels.y), EPSILON);
  let ldir = normalize(select(vec3<f32>(0.0, 0.0, -1.0), to_light, dist_sq > EPSILON));
  let cone = evalSpotCone(slot.colorTimesIntensity.w, slot.direction.w, dot(ldir, -normalize(slot.direction.xyz)));
  var rad = slot.colorTimesIntensity.xyz * (dist_atten * cone);
  rad = rad * evaluate_volume_light_function(world_position, (slot.metadata.x >> 16u) & 0xffffu);
  rad = rad * eval_spot_shadow_for_slot(slot, world_position);
  if (slot.metadata.y != DIRECT_LIGHT_METADATA_SENTINEL && (slot.metadata.y & 0x40000000u) != 0u) {
    let tile = shadowAtlasTile(slot);
    let mat = volume_view.spotLightViewProj[u32(clamp(tile, 0, 3))];
    let puv = projectSpotUv(mat, world_position);
    if (puv.x >= 0.0 && puv.x <= 1.0 && puv.y >= 0.0 && puv.y <= 1.0) {
      rad = rad * textureSampleLevel(projectorTexture, linearSampler, puv, 0.0).rgb;
    }
  }
  return rad;
}

fn eval_point_primary(slot : DirectLightSlot, world_position : vec3<f32>) -> vec3<f32> {
  let to_light = slot.position.xyz - world_position;
  let dist_atten = evalDistanceAttenuation(dot(to_light, to_light), slot.position.w, slot.colorTimesIntensity.w, EPSILON);
  var rad = slot.colorTimesIntensity.xyz * dist_atten;
  rad = rad * evaluate_volume_light_function(world_position, (slot.metadata.x >> 16u) & 0xffffu);
  rad = rad * eval_point_shadow_for_slot(slot, world_position);
  return rad;
}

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
      atten = dist_atten * cone * eval_spot_shadow_for_slot(slot, world_position);
    } else {
      atten = evalDistanceAttenuation(safe_dist_sq, slot.position.w, slot.colorTimesIntensity.w, 0.16) *
        eval_point_shadow_for_slot(slot, world_position);
    }
    if (atten <= 0.0) { continue; }
    let lf = evaluate_volume_light_function(world_position, (slot.metadata.x >> 16u) & 0xffffu);
    let local_phase = hg(dot(ldir, ray_direction), anisotropy);
    accum += slot.colorTimesIntensity.xyz * (atten * local_phase) * lf;
  }
  return accum;
}

fn eval_owner_inscatter(
  world_position : vec3<f32>,
  ray_direction : vec3<f32>,
  lumen_sh : LumenVolumetricShSample,
) -> vec3<f32> {
  let mode = u32(round(volume_params.optics.z));
  let anisotropy = volume_params.optics.y;
  let phase = hg(dot(-normalize(volume_params.light_direction.xyz), ray_direction), anisotropy);
  var primary_rad = vec3<f32>(0.0);
  if (mode == 0u) {
    var solar = vec3<f32>(1.0);
    if (view_atmosphere_aerial_enabled(volume_view)) {
      solar = atmosphere_solar_transmittance(
        volume_view.atmosphere,
        atmosphere_position(volume_view.atmosphere, world_position),
        normalize(-volume_view.lightDir),
        atmosphere_transmittance,
        linearSampler,
      );
    }
    let dir_lf = evaluate_volume_light_function(world_position, bitcast<u32>(volume_view.lightFunctionAtlas.x));
    let dir_vis = dir_shadow_visibility_at(world_position);
    primary_rad = volume_params.light_color.xyz * solar * dir_lf * dir_vis;
  } else {
    if (mode == 1u || mode == 3u) {
      let pt_slot = selected_cluster_light_slot(volume_params.emission.w);
      if (pt_slot >= 0) {
        primary_rad += eval_point_primary(light_data[u32(pt_slot)], world_position);
      }
    }
    if (mode == 2u || mode == 3u) {
      let sp_slot = selected_cluster_light_slot(volume_params.light_color.w);
      if (sp_slot >= 0) {
        primary_rad += eval_spot_primary(light_data[u32(sp_slot)], world_position);
      }
    }
  }
  var ambient_inscatter = volume_view.lightColor;
  if (lumen_sh.coverage > 0.0) {
    let lumen_gi_rgb = eval_lumen_volumetric_gi_sh(lumen_sh, ray_direction, anisotropy);
    ambient_inscatter = mix(ambient_inscatter, lumen_gi_rgb, lumen_sh.coverage);
  }
  return primary_rad * phase + volume_local_lights_inscatter(world_position, ray_direction, anisotropy) + ambient_inscatter;
}

var<workgroup> wg_scatter : array<vec4<f32>, 64>;
var<workgroup> wg_valid : array<u32, 64>;

@compute @workgroup_size(4, 4, 4)
fn volume_temporal(
  @builtin(global_invocation_id) id : vec3<u32>,
  @builtin(local_invocation_id) lid : vec3<u32>,
) {
  let dims = textureDimensions(scatter_history_write);
  let in_bounds = all(id < dims);
  let lidx = lid.x + lid.y * 4u + lid.z * 16u;

  var origin = vec3<f32>(0.0);
  var ray_dir = vec3<f32>(0.0, 0.0, -1.0);
  var near_z = 0.05;
  var scene_max_dist = 1.0;
  var cell_mid_dist = 0.5;
  var temporal_on = false;
  var current = vec4<f32>(0.0);

  if (in_bounds) {
    let vba = textureLoad(vbuffer_a, vec3<i32>(id), 0);
    let vbb = textureLoad(vbuffer_b, vec3<i32>(id), 0);
    let sigma_s = vba.rgb;
    let sigma_t = vba.a;
    let emission = vbb.rgb;

    let uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(dims.xy);
    origin = reconstruct_world(uv, 1.0);
    let far_point = reconstruct_world(uv, 0.5);
    ray_dir = normalize(far_point - origin);

    near_z = max(volume_view.temporalProjection.x, 0.05);
    scene_max_dist = max(volume_set.scene.optics.x, near_z + 0.1);
    let ray_secant = select(
      1.0 / max((volume_view.worldViewProj * vec4<f32>(ray_dir, 0.0)).w, 1e-5),
      1.0,
      volume_view.temporalProjection.z > 0.5,
    );
    let vz0 = froxel_slice_distance(f32(id.z) / f32(dims.z), near_z, scene_max_dist);
    let vz1 = froxel_slice_distance(f32(id.z + 1u) / f32(dims.z), near_z, scene_max_dist);
    let t0 = max(vz0 - near_z, 0.0) * ray_secant;
    let t1 = max(vz1 - near_z, 0.0) * ray_secant;
    cell_mid_dist = 0.5 * (t0 + t1);
    let cell_len = max(t1 - t0, 1e-4);
    temporal_on = volume_set.scene.optics.w >= 0.5 && volume_view.temporalPreviousCameraPos.w >= 0.5;

    var current_scatter = emission;
    if (sigma_t > 1e-6 || any(sigma_s > vec3<f32>(1e-6))) {
      let owner_count = clamp(u32(volume_set.scene.bounds_min.w), 1u, 11u);
      // Hoist dual 3D TranslucencyGIVolume SH lookup ONCE per froxel outside the owner loop.
      let froxel_lumen_sh = sample_lumen_translucency_sh_3d(uv, origin + ray_dir * cell_mid_dist);
      let safe_dir = select(ray_dir, vec3<f32>(EPSILON), abs(ray_dir) < vec3<f32>(EPSILON));
      let inv_dir = 1.0 / safe_dir;
      var light_sum = vec3<f32>(0.0);
      var weight_sum = 0.0;
      for (var owner = 0u; owner < owner_count; owner = owner + 1u) {
        volume_params = volume_set.members[owner];
        var sample_dist = cell_mid_dist;
        var coverage = 1.0;
        if (volume_params.global_view_depth > 0.0) {
          let span = max(volume_params.global_view_depth - near_z, 0.0);
          let max_ray = span * ray_secant;
          if (t0 >= max_ray) { continue; }
          let ov1 = min(t1, max_ray);
          coverage = saturate((ov1 - t0) / cell_len);
          sample_dist = 0.5 * (t0 + ov1);
        } else {
          let t_a = (volume_params.bounds_min.xyz - origin) * inv_dir;
          let t_b = (volume_params.bounds_max.xyz - origin) * inv_dir;
          let max_local_ray = max(volume_params.optics.x - near_z, 0.0) * ray_secant;
          let t_enter = max(max(max(min(t_a.x, t_b.x), min(t_a.y, t_b.y)), min(t_a.z, t_b.z)), 0.0);
          let t_exit = min(min(min(max(t_a.x, t_b.x), max(t_a.y, t_b.y)), max(t_a.z, t_b.z)), max_local_ray);
          if (t_exit <= t_enter) { continue; }
          let ov0 = max(t0, t_enter);
          let ov1 = min(t1, t_exit);
          if (ov1 <= ov0) { continue; }
          coverage = saturate((ov1 - ov0) / cell_len);
          sample_dist = 0.5 * (ov0 + ov1);
        }
        let sample_pos = origin + ray_dir * sample_dist;
        let w = max(dot(volume_params.extinction.xyz, vec3<f32>(0.3333333)), 1e-4) * coverage;
        light_sum += eval_owner_inscatter(sample_pos, ray_dir, froxel_lumen_sh) * w;
        weight_sum += w;
      }
      if (weight_sum > 0.0) {
        current_scatter += (light_sum / weight_sum) * sigma_s;
      }
    }
    current = vec4<f32>(max(current_scatter, vec3<f32>(0.0)), max(sigma_t, 0.0));
  }

  wg_scatter[lidx] = current;
  wg_valid[lidx] = select(0u, 1u, in_bounds);
  workgroupBarrier();

  if (!in_bounds) { return; }
  if (!temporal_on) {
    textureStore(scatter_history_write, id, current);
    return;
  }

  // Reproject unjittered froxel center into previous frame's 3D froxel grid.
  let center_pos = origin + ray_dir * cell_mid_dist;
  let prev_clip = volume_view.temporalPreviousViewProj * vec4<f32>(center_pos, 1.0);
  if (prev_clip.w <= 1e-5 || prev_clip.z < 0.0 || prev_clip.z > prev_clip.w) {
    textureStore(scatter_history_write, id, current);
    return;
  }
  let prev_uv = prev_clip.xy / prev_clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  if (any(prev_uv < vec2<f32>(0.0)) || any(prev_uv >= vec2<f32>(1.0))) {
    textureStore(scatter_history_write, id, current);
    return;
  }
  let prev_ndc_z = prev_clip.z / max(abs(prev_clip.w), 1e-5);
  let prev_ortho_z = volume_view.temporalProjection.y -
    prev_ndc_z * (volume_view.temporalProjection.y - volume_view.temporalProjection.x);
  let prev_view_z = select(max(prev_clip.w, 0.0), max(prev_ortho_z, 0.0), volume_view.temporalProjection.z >= 0.5);
  let prev_span = max(scene_max_dist - near_z, 1e-3);
  if (prev_view_z < near_z || prev_view_z > scene_max_dist) {
    textureStore(scatter_history_write, id, current);
    return;
  }
  let prev_slice_u = pow(saturate((prev_view_z - near_z) / prev_span), VOLUME_SLICE_INV_EXPONENT);
  let half_tex = vec3<f32>(0.5) / vec3<f32>(dims);
  let prev_uvw = clamp(vec3<f32>(prev_uv, prev_slice_u), half_tex, vec3<f32>(1.0) - half_tex);
  let prior = textureSampleLevel(scatter_history_read, linearSampler, prev_uvw, 0.0);

  let has_lumen_gi = textureDimensions(t_lumen_translucency_gi0).z > 1u;
  let density_diff = abs(prior.a - current.a) / max(max(prior.a, current.a), 1e-3);
  let density_keep = select(0.0, 1.0, density_diff < 0.5);
  var blended = current;
  if (has_lumen_gi) {
    // UE 5.9.0 VolumetricFog.usf:1104-1144 (LightScatteringCS):
    // Unfiltered stochastic Lumen TranslucencyGIVolume SH (3x3 rays/froxel) relies on Volumetric
    // Fog's unclamped 3D temporal EMA (r.VolumetricFog.HistoryWeight = 0.9) to converge smoothly
    // over ~10 frames without 3x3 neighborhood clamping or radiance-diff history rejection.
    let history_weight = pow(0.9, max(1.0, volume_set.scene.simulation.y * 60.0)) * density_keep;
    blended = mix(current, prior, history_weight);
  } else {
    // Clamp reprojected history to the local 3x3 XY workgroup neighborhood (never
    // across Z slices, which would leak sunlit fog into thin shadow shafts) and
    // attenuate history weight on sharp lighting/density discontinuities so moving
    // shadow casters converge without ghosting while static views stay smooth.
    var lower = current;
    var upper = current;
    let lx = i32(lid.x);
    let ly = i32(lid.y);
    for (var oy = -1i; oy <= 1i; oy = oy + 1i) {
      let ny = ly + oy;
      if (ny < 0 || ny >= 4) { continue; }
      for (var ox = -1i; ox <= 1i; ox = ox + 1i) {
        let nx = lx + ox;
        if (nx < 0 || nx >= 4) { continue; }
        let nidx = u32(nx) + u32(ny) * 4u + lid.z * 16u;
        if (wg_valid[nidx] != 0u) {
          let ns = wg_scatter[nidx];
          lower = min(lower, ns);
          upper = max(upper, ns);
        }
      }
    }
    let clamped_prior = clamp(prior, lower, upper);
    let scatter_scale = max(max(length(prior.rgb), length(current.rgb)), 1e-4);
    let scatter_diff = length(prior.rgb - current.rgb) / scatter_scale;
    let lighting_keep = 1.0 - smoothstep(0.15, 0.5, scatter_diff);
    let base_weight = pow(0.875, max(1.0, volume_set.scene.simulation.y * 60.0));
    let history_weight = base_weight * lighting_keep * density_keep;
    blended = mix(current, clamped_prior, history_weight);
  }
  textureStore(scatter_history_write, id, vec4<f32>(max(blended.rgb, vec3<f32>(0.0)), max(blended.a, 0.0)));
}

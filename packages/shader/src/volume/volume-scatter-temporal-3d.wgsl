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
  // x: hasPointShadow (0|1), y: pointCubeCount (0..4), z: frameIndex, w: dynamic TV zScale (0 => default)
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
@group(0) @binding(25) var t_scene_depth : texture_depth_2d;
#ifdef VOLUME_POINT_SHADOW
@group(0) @binding(19) var pointShadowMap : texture_depth_cube_array;
#endif

var<private> volume_params : VolumeParams;

fn vol_safe_normalize(v : vec3<f32>, fallback : vec3<f32>) -> vec3<f32> {
  let len2 = dot(v, v);
  return select(fallback, v * inverseSqrt(max(len2, 1e-12)), len2 > 1e-12);
}

fn vol_sanitize_rgba(v : vec4<f32>) -> vec4<f32> {
  let ok = (v >= vec4<f32>(-1e30)) & (v <= vec4<f32>(1e30));
  return clamp(select(vec4<f32>(0.0), v, ok), vec4<f32>(0.0), vec4<f32>(65000.0));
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

fn vol_dev_z_to_linear(dev_z : f32) -> f32 {
  let near_m = max(volume_view.temporalProjection.x, 1e-4);
  let far_m = max(volume_view.temporalProjection.y, near_m + 0.1);
  if (volume_view.temporalProjection.z >= 0.5) {
    return far_m - dev_z * (far_m - near_m);
  }
  let near_over_far = select(near_m / far_m, 0.0, far_m > 1e19);
  return near_m / max(dev_z + (1.0 - dev_z) * near_over_far, 1e-7);
}

fn vol_halton(index_in : u32, base : u32) -> f32 {
  var result = 0.0;
  let inv_base = 1.0 / f32(base);
  var fraction = inv_base;
  var i = index_in;
  for (var step = 0u; step < 10u; step = step + 1u) {
    if (i == 0u) { break; }
    result += f32(i % base) * fraction;
    i = i / base;
    fraction *= inv_base;
  }
  return result;
}

// UE 5.9.0 VolumetricFog.cpp:274 VolumetricFogTemporalRandom(FrameNumber):
// Grid-uniform Halton(2, 3, 5) sub-froxel jitter so temporal supersampling integrates
// smoothly without injecting per-froxel spatial noise into the 3x3 neighborhood.
fn vol_subfroxel_offset(frame_idx : u32, sample_idx : u32) -> vec3<f32> {
  let n = ((frame_idx + 1024u - (sample_idx & 15u)) & 1023u) + 1u;
  return vec3<f32>(vol_halton(n, 2u), vol_halton(n, 3u), vol_halton(n, 5u));
}

// Conservative 4-corner scene depth check (UE ConservativeDepthTexture culling):
// returns the furthest linear opaque depth visible inside the froxel's XY screen footprint.
fn vol_froxel_max_visible_depth(id_xy : vec2<u32>, dims_xy : vec2<u32>) -> f32 {
  let d_dims = textureDimensions(t_scene_depth, 0);
  if (d_dims.x <= 1u || d_dims.y <= 1u) {
    return 1e30;
  }
  let inv_grid = vec2<f32>(1.0) / max(vec2<f32>(dims_xy), vec2<f32>(1.0));
  let uv0 = vec2<f32>(id_xy) * inv_grid;
  let uv1 = (vec2<f32>(id_xy) + vec2<f32>(1.0)) * inv_grid;
  let max_px = vec2<i32>(d_dims) - vec2<i32>(1);
  let d_f = vec2<f32>(d_dims);
  let p00 = clamp(vec2<i32>(uv0 * d_f), vec2<i32>(0), max_px);
  let p10 = clamp(vec2<i32>(vec2<f32>(uv1.x, uv0.y) * d_f), vec2<i32>(0), max_px);
  let p01 = clamp(vec2<i32>(vec2<f32>(uv0.x, uv1.y) * d_f), vec2<i32>(0), max_px);
  let p11 = clamp(vec2<i32>(uv1 * d_f), vec2<i32>(0), max_px);
  let min_dev_z = min(
    min(textureLoad(t_scene_depth, p00, 0), textureLoad(t_scene_depth, p10, 0)),
    min(textureLoad(t_scene_depth, p01, 0), textureLoad(t_scene_depth, p11, 0)),
  );
  return select(vol_dev_z_to_linear(min_dev_z), 1e30, min_dev_z <= 1e-6);
}

// UE 5.9.0 FroxelGrid.ush:44 ApplyFroxelGridDepthConstraintsToOffset:
// pulls jittered Z forward of nearby opaque geometry so samples do not fall behind walls/floors.
fn vol_apply_depth_constraint(uv : vec2<f32>, sample_vz : f32, vz0 : f32, vz1 : f32) -> f32 {
  let d_dims = textureDimensions(t_scene_depth, 0);
  if (d_dims.x <= 1u || d_dims.y <= 1u) {
    return sample_vz;
  }
  let max_px = vec2<i32>(d_dims) - vec2<i32>(1);
  let px = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), max_px);
  let dev_z = textureLoad(t_scene_depth, px, 0);
  if (dev_z <= 1e-6) {
    return sample_vz;
  }
  let scene_z = vol_dev_z_to_linear(dev_z);
  let dz = max(vz1 - vz0, 0.05);
  let behind = sample_vz - scene_z;
  return select(sample_vz, max(scene_z - 0.25 * dz, vz0), behind > 0.0 && behind < 1.5 * dz);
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
  // Matches UE GetTranslucencyGridZParams (dynamic zScale in shadow_params.pointMeta.w, fallback 32 / log2(81)).
  let default_z_scale = f32(gi_dims.z) / log2(81.0);
  let dyn_z_scale = shadow_params.pointMeta.w;
  let z_scale = select(default_z_scale, dyn_z_scale, dyn_z_scale > 0.5 && dyn_z_scale < 64.0);
  let z_slice = log2(max(view_z, 0.0) + 1.0) * z_scale;
  let norm_z = z_slice / f32(gi_dims.z);
  if (norm_z >= 1.0) {
    return LumenVolumetricShSample(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), 0.0);
  }
  let half_tex = vec3<f32>(0.5) / vec3<f32>(gi_dims);
  let vol_uvw = clamp(vec3<f32>(screen_uv, norm_z), half_tex, vec3<f32>(1.0) - half_tex);
  let amb_valid = textureSampleLevel(t_lumen_translucency_gi0, linearSampler, vol_uvw, 0.0);
  let dir_l1 = textureSampleLevel(t_lumen_translucency_gi1, linearSampler, vol_uvw, 0.0).xyz;
  // UE 5.9.0 VolumetricFog.usf:1032-1045 & BasePassPixelShader.usf:448-489:
  // HZB-culled froxels behind walls write alpha = 0; un-premultiply valid froxel energy by
  // amb_valid.a so wall-adjacent valid froxels never dim, and derive coverage strictly from
  // the far-Z frustum fade (never amb_valid.a * fade) so indoor walls never leak outdoor SkyLight.
  let fade = saturate((1.0 - norm_z) * 16.0);
  let inv_valid = select(0.0, 1.0 / max(amb_valid.a, 1e-4), amb_valid.a > 1e-4);
  let amb_rgb = max(amb_valid.rgb, vec3<f32>(0.0)) * inv_valid;
  let dir_unpremult = dir_l1 * inv_valid;
  let amb_lum = dot(amb_rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let norm_amb = amb_rgb / (amb_lum + 1e-5);
  return LumenVolumetricShSample(
    vec4<f32>(amb_rgb.r, dir_unpremult * norm_amb.r),
    vec4<f32>(amb_rgb.g, dir_unpremult * norm_amb.g),
    vec4<f32>(amb_rgb.b, dir_unpremult * norm_amb.b),
    fade,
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
  let ldir = vol_safe_normalize(to_light, vec3<f32>(0.0, 0.0, -1.0));
  let sdir = vol_safe_normalize(slot.direction.xyz, vec3<f32>(0.0, -1.0, 0.0));
  let cone = evalSpotCone(slot.colorTimesIntensity.w, slot.direction.w, dot(ldir, -sdir));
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
      let sdir = vol_safe_normalize(slot.direction.xyz, vec3<f32>(0.0, -1.0, 0.0));
      let cone = evalSpotCone(slot.colorTimesIntensity.w, slot.direction.w, dot(ldir, -sdir));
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
  let primary_to_light = vol_safe_normalize(-volume_params.light_direction.xyz, vec3<f32>(0.0, 1.0, 0.0));
  let phase = hg(dot(primary_to_light, ray_direction), anisotropy);
  var primary_rad = vec3<f32>(0.0);
  if (mode == 0u) {
    var solar = vec3<f32>(1.0);
    if (view_atmosphere_aerial_enabled(volume_view)) {
      solar = atmosphere_solar_transmittance(
        volume_view.atmosphere,
        atmosphere_position(volume_view.atmosphere, world_position),
        vol_safe_normalize(-volume_view.lightDir, vec3<f32>(0.0, 1.0, 0.0)),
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
  // UE 5.9.0 VolumetricFog.usf:1032-1045 (IF_UBERSHADER(!bLumenGI)):
  // When Lumen Translucency GI is active, disable unoccluded outdoor SkyLight inside the frustum
  // and fade exclusively at the far-Z boundary (norm_z -> 1.0) where lumen_sh.coverage tapers to 0.
  let has_lumen_gi = textureDimensions(t_lumen_translucency_gi0).z > 1u;
  var ambient_inscatter = volume_view.lightColor;
  if (has_lumen_gi) {
    let lumen_gi_rgb = eval_lumen_volumetric_gi_sh(lumen_sh, ray_direction, anisotropy);
    ambient_inscatter = mix(volume_view.lightColor, lumen_gi_rgb, lumen_sh.coverage);
  }
  return primary_rad * phase + volume_local_lights_inscatter(world_position, ray_direction, anisotropy) + ambient_inscatter;
}

@compute @workgroup_size(4, 4, 4)
fn volume_temporal(
  @builtin(global_invocation_id) id : vec3<u32>,
) {
  let dims = textureDimensions(scatter_history_write);
  if (any(id >= dims)) { return; }

  var temporal_on = false;
  var has_valid_history = false;
  var froxel_occluded = false;
  var prior = vec4<f32>(0.0);
  var current = vec4<f32>(0.0);

  {
    let vba = textureLoad(vbuffer_a, vec3<i32>(id), 0);
    let vbb = textureLoad(vbuffer_b, vec3<i32>(id), 0);
    let sigma_s = vba.rgb;
    let sigma_t = vba.a;
    let emission = vbb.rgb;

    let center_uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(dims.xy);
    let center_origin = reconstruct_world(center_uv, 1.0);
    let center_far = reconstruct_world(center_uv, 0.5);
    let center_dir = vol_safe_normalize(center_far - center_origin, vec3<f32>(0.0, 0.0, -1.0));

    let near_z = max(volume_view.temporalProjection.x, 0.05);
    let scene_max_dist = max(volume_set.scene.optics.x, near_z + 0.1);
    let center_secant = select(
      1.0 / max((volume_view.worldViewProj * vec4<f32>(center_dir, 0.0)).w, 1e-5),
      1.0,
      volume_view.temporalProjection.z > 0.5,
    );
    let vz0 = froxel_slice_distance(f32(id.z) / f32(dims.z), near_z, scene_max_dist);
    let vz1 = froxel_slice_distance(f32(id.z + 1u) / f32(dims.z), near_z, scene_max_dist);
    let front_vz = froxel_slice_distance(max(f32(id.z) - 0.5, 0.0) / f32(dims.z), near_z, scene_max_dist);
    let max_vis_depth = vol_froxel_max_visible_depth(id.xy, dims.xy);
    froxel_occluded = front_vz > max_vis_depth;

    let vz_mid = froxel_slice_distance((f32(id.z) + 0.5) / f32(dims.z), near_z, scene_max_dist);
    let cell_mid_c = max(vz_mid - near_z, 0.0) * center_secant;
    temporal_on = volume_set.scene.optics.w >= 0.5 && volume_view.temporalPreviousCameraPos.w >= 0.5;

    // Reproject unjittered froxel center first so history misses trigger UE 4x supersampling.
    if (temporal_on && !froxel_occluded) {
      let center_pos = center_origin + center_dir * cell_mid_c;
      let prev_clip = volume_view.temporalPreviousViewProj * vec4<f32>(center_pos, 1.0);
      if (prev_clip.w > 1e-5 && prev_clip.z >= 0.0 && prev_clip.z <= prev_clip.w) {
        let prev_uv = prev_clip.xy / prev_clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
        let prev_ndc_z = prev_clip.z / max(abs(prev_clip.w), 1e-5);
        let prev_ortho_z = volume_view.temporalProjection.y -
          prev_ndc_z * (volume_view.temporalProjection.y - volume_view.temporalProjection.x);
        let prev_view_z = select(max(prev_clip.w, 0.0), max(prev_ortho_z, 0.0), volume_view.temporalProjection.z >= 0.5);
        if (
          all(prev_uv >= vec2<f32>(0.0)) &&
          all(prev_uv < vec2<f32>(1.0)) &&
          prev_view_z >= near_z &&
          prev_view_z <= scene_max_dist
        ) {
          let prev_span = max(scene_max_dist - near_z, 1e-3);
          let prev_slice_u = pow(saturate((prev_view_z - near_z) / prev_span), VOLUME_SLICE_INV_EXPONENT);
          let half_tex = vec3<f32>(0.5) / vec3<f32>(dims);
          let prev_uvw = clamp(vec3<f32>(prev_uv, prev_slice_u), half_tex, vec3<f32>(1.0) - half_tex);
          let prior_raw = textureSampleLevel(scatter_history_read, linearSampler, prev_uvw, 0.0);
          let prior_finite = all((prior_raw >= vec4<f32>(-1e30)) & (prior_raw <= vec4<f32>(1e30)));
          if (prior_finite) {
            prior = clamp(prior_raw, vec4<f32>(0.0), vec4<f32>(65000.0));
            let density_diff = abs(prior.a - sigma_t) / max(max(prior.a, sigma_t), 1e-3);
            has_valid_history = density_diff < 0.5;
          }
        }
      }
    }

    let has_lumen_gi = textureDimensions(t_lumen_translucency_gi0).z > 1u;
    var current_scatter = select(emission, vec3<f32>(0.0), froxel_occluded);
    if (!froxel_occluded && (sigma_t > 1e-6 || any(sigma_s > vec3<f32>(1e-6)))) {
      let owner_count = clamp(u32(volume_set.scene.bounds_min.w), 1u, 11u);
      // UE 5.9.0 HistoryMissSupersampleCount = 4 + grid-uniform Halton(2,3,5) jitter when
      // stochastic Lumen TranslucencyGIVolume temporal integration is active; non-Lumen fog
      // samples exact froxel centers so paused/equal-time frames stay deterministic.
      let supersample_count = select(1u, 4u, temporal_on && has_lumen_gi && !has_valid_history);
      let frame_idx = u32(max(shadow_params.pointMeta.z, 0.0));
      var ss_scatter_sum = vec3<f32>(0.0);

      for (var ss = 0u; ss < supersample_count; ss = ss + 1u) {
        let jitter = select(vec3<f32>(0.5), vol_subfroxel_offset(frame_idx, ss), temporal_on && has_lumen_gi);
        let uv = (vec2<f32>(id.xy) + jitter.xy) / vec2<f32>(dims.xy);
        let origin = select(center_origin, reconstruct_world(uv, 1.0), temporal_on);
        let ray_dir = select(
          center_dir,
          vol_safe_normalize(reconstruct_world(uv, 0.5) - origin, vec3<f32>(0.0, 0.0, -1.0)),
          temporal_on,
        );
        let ray_secant = select(
          center_secant,
          select(
            1.0 / max((volume_view.worldViewProj * vec4<f32>(ray_dir, 0.0)).w, 1e-5),
            1.0,
            volume_view.temporalProjection.z > 0.5,
          ),
          temporal_on,
        );
        let t0 = max(vz0 - near_z, 0.0) * ray_secant;
        let t1 = max(vz1 - near_z, 0.0) * ray_secant;
        let cell_len = max(t1 - t0, 1e-4);
        let raw_vz = froxel_slice_distance((f32(id.z) + jitter.z) / f32(dims.z), near_z, scene_max_dist);
        let constrained_vz = vol_apply_depth_constraint(uv, raw_vz, vz0, vz1);
        let cell_mid_dist = max(constrained_vz - near_z, 0.0) * ray_secant;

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
            sample_dist = min(cell_mid_dist, ov1);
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
            sample_dist = clamp(cell_mid_dist, ov0, ov1);
          }
          let sample_pos = origin + ray_dir * sample_dist;
          let w = max(dot(volume_params.extinction.xyz, vec3<f32>(0.3333333)), 1e-4) * coverage;
          light_sum += eval_owner_inscatter(sample_pos, ray_dir, froxel_lumen_sh) * w;
          weight_sum += w;
        }
        if (weight_sum > 0.0) {
          ss_scatter_sum += (light_sum / weight_sum) * sigma_s;
        }
      }
      current_scatter += ss_scatter_sum / f32(supersample_count);
    }
    current = select(vol_sanitize_rgba(vec4<f32>(current_scatter, sigma_t)), vec4<f32>(0.0), froxel_occluded);
  }

  if (!temporal_on || !has_valid_history || froxel_occluded) {
    textureStore(scatter_history_write, id, current);
    return;
  }

  let prior_rgb_rescaled = select(
    prior.rgb,
    min(prior.rgb * (current.a / max(prior.a, 1e-5)), vec3<f32>(65000.0)),
    prior.a > 1e-5 && current.a > 1e-5,
  );
  let has_lumen_gi = textureDimensions(t_lumen_translucency_gi0).z > 1u;
  var blended = current;
  if (has_lumen_gi) {
    // UE 5.9.0 VolumetricFog.usf:1196-1205 (LightScatteringCS):
    // Unfiltered stochastic Lumen TranslucencyGIVolume SH (3x3 rays/froxel) relies on unclamped
    // temporal EMA at HistoryWeight = 0.9 to integrate Halton(2,3,5) sub-froxel jitter cleanly,
    // while keeping exact current extinction (.a) untouched and rescaling prior scattering on
    // smooth density shifts (abrupt density jumps >= 50% already invalidated has_valid_history
    // above and triggered 4x history-miss supersampling).
    let history_weight = clamp(pow(0.9, max(1.0, volume_set.scene.simulation.y * 60.0)), 0.0, 1.0);
    blended = select(
      vec4<f32>(mix(current.rgb, prior_rgb_rescaled, history_weight), current.a),
      current,
      history_weight <= 1e-6,
    );
  } else {
    // Non-Lumen shadow-mapped volumetric fog: integrate grid-uniform Halton(2,3,5) sub-froxel
    // jitter without 3x3 XY clamping (which clips slice-wide Z-jitter shifts on static frames),
    // while attenuating history weight on sharp shadow/lighting discontinuities so moving shadow
    // casters converge cleanly within 2-3 frames without sunbeam ghosting.
    let scatter_scale = max(max(length(prior_rgb_rescaled), length(current.rgb)), 1e-4);
    let scatter_diff = length(prior_rgb_rescaled - current.rgb) / scatter_scale;
    let lighting_keep = 1.0 - smoothstep(0.15, 0.5, scatter_diff);
    let base_weight = pow(0.875, max(1.0, volume_set.scene.simulation.y * 60.0));
    let history_weight = clamp(base_weight * lighting_keep, 0.0, 1.0);
    blended = select(
      vec4<f32>(mix(current.rgb, prior_rgb_rescaled, history_weight), current.a),
      current,
      history_weight <= 1e-6,
    );
  }
  textureStore(scatter_history_write, id, vol_sanitize_rgba(blended));
}

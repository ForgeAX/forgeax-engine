// standard-cluster.wgsl — Standard clustered punctual light evaluation.
// feat-20260608-cluster-lighting M4 / w17.
//
// The cluster module owns membership and raw payload decoding only. Punctual
// BRDF, range, cone, PCF, and fail-open behavior live in lighting-punctual.

#define_import_path forgeax_standard::cluster
#ifdef SHEEN_AVAILABLE
#import forgeax_pbr::sheen::{SheenLayer}
#endif
#ifdef CLEARCOAT_AVAILABLE
#import forgeax_pbr::clearcoat::{ClearcoatLayer}
#endif
#import forgeax_view::common::{DirectLightSlot, lightingChannelsMatch, view}
#ifdef ANISOTROPY_AVAILABLE
#import forgeax_pbr::anisotropy::{AnisotropicLobe}
#endif
#import forgeax_pbr::brdf::{DirectLobes, directLobesRadiance, scaleDirectLobes, prepareDirectSpecularView, DirectSpecularView, directLightingAlpha}

#import forgeax_pbr::lighting_attenuation::{decodeSpotDecay}
#import forgeax_pbr::lighting_punctual::{DirectSurface, evalDirectionalSlotLobes, evalPointLobes, evalPointFlat, evalSpotLobes, evalSpotFlat, evalSpotShadowedLobes, punctualRangeReaches, punctualSurfaceHemisphereReaches, spotConeReaches, spotDefaultShadowParams}
#import forgeax_pbr::lighting_spot_modifiers::{spotModifierFactors}
#import forgeax_pbr::lighting_ies_profile::{iesProfileFactor}
#import forgeax_pbr::lighting_light_function::{evaluateLightFunctionAtlas}
#import forgeax_pbr::lighting_rect_area::{evalRectAreaLtcLobes, rectAreaReaches}
#ifdef PROJECTOR_AVAILABLE
#import forgeax_pbr::lighting_spot_projector::{sampleStandardSpotProjector}
#endif
#ifdef POINT_SHADOW_AVAILABLE
#import forgeax_pbr::lighting_punctual::{evalPointShadowedLobes}
#import forgeax_view::common::{shadowParams}
#endif

#ifdef CLUSTER_FORWARD_AVAILABLE
#import forgeax_standard::cluster_layout::{cluster_uniform}

const KIND_POINT: u32 = 0u;
const KIND_SPOT: u32 = 1u;
const KIND_RECT_AREA: u32 = 2u;
const KIND_DIRECTIONAL: u32 = 3u;
const KIND_MASK: u32 = 0xffu;
const PROJECTOR_FLAG: i32 = 0x40000000;
const TILE_MASK: i32 = 0x3fffffff;

#ifdef STORAGE_BUFFER_AVAILABLE
#import forgeax_standard::cluster_layout::{light_data}
@group(0) @binding(31) var<storage, read> cluster_grid     : array<u32>;
@group(0) @binding(32) var<storage, read> light_index_list : array<u32>;
#else
// The CPU membership producer packs the same bytes into one rgba32uint texture:
// 1024 light records, then grid offset/count pairs, then the complete index list.
#import forgeax_standard::cluster_texture_data::{cluster_data_texture, load_cluster_texel}

fn load_cluster_word(word: u32) -> u32 {
  return load_cluster_texel(word >> 2u)[word & 3u];
}

fn load_cluster_light(index: u32) -> DirectLightSlot {
  let first = index * cluster_uniform.texture.x;
  return DirectLightSlot(
    bitcast<vec4<f32>>(load_cluster_texel(first)),
    bitcast<vec4<f32>>(load_cluster_texel(first + 1u)),
    bitcast<vec4<f32>>(load_cluster_texel(first + 2u)),
    bitcast<vec4<f32>>(load_cluster_texel(first + 3u)),
    load_cluster_texel(first + 4u),
    load_cluster_texel(first + 5u),
    bitcast<vec4<f32>>(load_cluster_texel(first + 6u)),
  );
}
#endif

fn get_ssao_intensity() -> f32 {
  return cluster_uniform.near_far_log.w;
}

// AO, contact visibility and decals can share the Forward surface texture.
fn standardScreenCoordinate(worldPosition: vec3<f32>, worldViewProjection: mat4x4<f32>, layer: u32) -> vec2<u32> {
  let size = vec2<u32>(cluster_uniform.direct_ao.zw);
  let clip = worldViewProjection * vec4<f32>(worldPosition, 1.0);
  let uv = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  let pixel = vec2<u32>(clamp(uv * vec2<f32>(size), vec2<f32>(0.0), vec2<f32>(size - 1u)));
  return pixel + vec2<u32>(layer % 2u, layer / 2u) * size;
}
fn sampleStandardScreenData(worldPosition: vec3<f32>, worldViewProjection: mat4x4<f32>, layer: u32, data: texture_2d<f32>) -> vec4<f32> {
  if (cluster_uniform.direct_ao.y <= 0.0) { return vec4<f32>(0.0); }
  return textureLoad(data, vec2<i32>(standardScreenCoordinate(worldPosition, worldViewProjection, layer)), 0);
}
fn sampleStandardContactShadow(worldPosition: vec3<f32>, worldViewProjection: mat4x4<f32>, data: texture_2d<f32>) -> f32 {
  if (cluster_uniform.direct_ao.y <= 0.0) { return 1.0; }
  return sampleStandardScreenData(worldPosition, worldViewProjection, 0u, data).g;
}
// DBuffer channels are premultiplied by their independent coverage. Preserve
// receiver metallic, emission, opacity and occlusion before the ordinary BRDF.
struct StandardDecalSurface { baseColor: vec3<f32>, normalWS: vec3<f32>, roughness: f32 }
fn applyStandardScreenDecals(baseColor: vec3<f32>, normalWS: vec3<f32>, baseRoughness: f32, color: vec4<f32>, normal: vec4<f32>, roughness: vec4<f32>) -> StandardDecalSurface {
  var finalNormal = normalWS;
  let normalSum = normal.xyz + normalWS * (1.0 - normal.a);
  if (dot(normalSum, normalSum) > 0.000001) { finalNormal = normalize(normalSum); }
  return StandardDecalSurface(color.rgb + baseColor * (1.0 - color.a), finalNormal, roughness.r + baseRoughness * (1.0 - roughness.a));
}

// Shared by static, skinned, and custom Standard surface programs.
// The AO producer already applied the intensity exponent before filtering;
// a non-zero intensity here only marks the texture as live.
fn sampleStandardAmbientOcclusion(
  worldPosition: vec3<f32>, worldViewProjection: mat4x4<f32>,
  aoTexture: texture_2d<f32>, aoSampler: sampler,
) -> f32 {
  if (get_ssao_intensity() <= 0.0) { return 1.0; }
  let clip = worldViewProjection * vec4<f32>(worldPosition, 1.0);
  let uv = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  if (cluster_uniform.direct_ao.y > 0.0) {
    return sampleStandardScreenData(worldPosition, worldViewProjection, 0u, aoTexture).a;
  }
  return clamp(textureSampleLevel(aoTexture, aoSampler, uv, 0.0).r, 0.0, 1.0);
}
fn view_z_to_z_slice(
  view_z : f32,
  grid_z : u32,
  near   : f32,
  far    : f32,
  log_far_over_near : f32,
) -> u32 {
  if (view_z >= -near) {
    return 0u;
  }
  let slice = floor(log(-view_z / near) / log_far_over_near * f32(grid_z));
  let u_slice = u32(slice);
  if (u_slice >= grid_z) {
    return grid_z - 1u;
  }
  return u_slice;
}

fn ndc_position_to_cluster(
  ndc     : vec3<f32>,
  view_z  : f32,
  grid_x  : u32,
  grid_y  : u32,
  grid_z  : u32,
  near    : f32,
  far     : f32,
  log_far : f32,
) -> vec3<u32> {
  let cx = clamp(u32(floor((ndc.x * 0.5 + 0.5) * f32(grid_x))), 0u, grid_x - 1u);
  let cy = clamp(u32(floor((ndc.y * 0.5 + 0.5) * f32(grid_y))), 0u, grid_y - 1u);
  let cz = view_z_to_z_slice(view_z, grid_z, near, far, log_far);
  return vec3(cx, cy, cz);
}

// Decode one kind first, then delegate the complete evaluation to the shared
// punctual owner. Unknown kinds are explicitly zero contribution.
fn evaluate_cluster_light(
  light           : DirectLightSlot,
  world_pos       : vec3<f32>,
  surface         : DirectSurface,
  flat_2d         : bool,
  receive_shadows : bool,
  pixel           : vec2<f32>,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  let kind = light.metadata.x & KIND_MASK;
  // Exact-zero gates: skip lights whose range (or cone) cannot reach this
  // fragment before IES, modifiers, BRDF or shadow taps run.
  if ((kind == KIND_POINT || kind == KIND_SPOT)
      && !punctualRangeReaches(light.position.xyz, world_pos, light.position.w)) {
    return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
  }
  let lf_index = (light.metadata.x >> 16u) & 0xffffu;
  if (kind == KIND_POINT) {
    if (!flat_2d && !punctualSurfaceHemisphereReaches(light.position.xyz - world_pos, light.source, surface)) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    let lf_factor = evaluateLightFunctionAtlas(world_pos, lf_index);
    var radiance = light.colorTimesIntensity.xyz * lf_factor;
#ifndef LEAN_LIGHTING
    radiance *= iesProfileFactor(
      light.position.xyz, light.auxiliary.xyz, light.direction.xyz, world_pos, light.metadata.z,
    );
    if (flat_2d) {
      let flat = evalPointFlat(
        light.position.xyz, radiance, light.position.w, light.colorTimesIntensity.w,
        world_pos, surface.baseColor,
      );
      return DirectLobes(flat, flat, vec3<f32>(0.0));
    }
#endif
    if (all(radiance <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
#ifndef FORWARD_SCREEN_SHADOW_RECEIVER
#ifdef POINT_SHADOW_AVAILABLE
    let layer = bitcast<i32>(light.metadata.y);
    if (receive_shadows && layer >= 0) {
      let shadow = shadowParams[layer];
      return evalPointShadowedLobes(
        light.position.xyz, radiance, light.position.w, light.colorTimesIntensity.w, light.source,
        world_pos, surface, layer, shadow.x, shadow.y, shadow.z, shadow.w,
        shadowParams[4 + layer], shadowParams[12 + layer].xyz, pixel,
#ifdef DIRECT_DFG_LUT_AVAILABLE
        directDfgLut, directDfgSampler,
#endif
      );
    }
#endif
#endif
    return evalPointLobes(
      light.position.xyz, radiance, light.position.w, light.colorTimesIntensity.w, light.source,
      world_pos, surface,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    );
  }
  if (kind == KIND_SPOT) {
    if (!spotConeReaches(
      light.position.xyz, light.direction.xyz,
      light.colorTimesIntensity.w, light.direction.w, world_pos,
    )) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
#ifndef LEAN_LIGHTING
    if (flat_2d) {
      let flat = evalSpotFlat(
        light.position.xyz, light.direction.xyz,
        light.colorTimesIntensity.xyz * evaluateLightFunctionAtlas(world_pos, lf_index),
        light.colorTimesIntensity.w, light.direction.w, light.position.w, decodeSpotDecay(light.channels.y),
        world_pos, surface.baseColor,
      );
      return DirectLobes(flat, flat, vec3<f32>(0.0));
    }
#endif
    if (!punctualSurfaceHemisphereReaches(light.position.xyz - world_pos, light.source, surface)) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
#ifdef LEAN_LIGHTING
    // LEAN_LIGHTING frames carry no IES, Cookie or projector spot: every
    // modifier is the identity and the shadow lane is a plain tile or -1.
    let spot_radiance = light.colorTimesIntensity.xyz * evaluateLightFunctionAtlas(world_pos, lf_index);
    if (all(spot_radiance <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
#ifndef FORWARD_SCREEN_SHADOW_RECEIVER
    let tile = bitcast<i32>(light.metadata.y);
    if (receive_shadows && tile >= 0 && tile < 4) {
      return evalSpotShadowedLobes(
        light.position.xyz, light.direction.xyz, spot_radiance,
        light.colorTimesIntensity.w, light.direction.w, light.position.w, decodeSpotDecay(light.channels.y), light.source,
        world_pos, surface, view.spotLightViewProj[tile], tile, light.auxiliary.x, light.auxiliary.y,
#ifdef POINT_SHADOW_AVAILABLE
        shadowParams[8 + tile],
#else
        spotDefaultShadowParams(light.metadata.x),
#endif
        light.auxiliary.z, pixel,
#ifdef DIRECT_DFG_LUT_AVAILABLE
        directDfgLut, directDfgSampler,
#endif
      );
    }
#endif
    return evalSpotLobes(
      light.position.xyz, light.direction.xyz, spot_radiance,
      light.colorTimesIntensity.w, light.direction.w, light.position.w, decodeSpotDecay(light.channels.y), light.source,
      world_pos, surface,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    );
#else
    let modifierFactors = spotModifierFactors(
      light.position.xyz,
      light.direction.xyz,
      light.direction.w,
      world_pos,
      light.auxiliary.w,
      light.metadata,
    );
    let baseModifier = vec3<f32>(modifierFactors.x) * modifierFactors.yzw;
    if (all(baseModifier <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    let modifier = baseModifier * evaluateLightFunctionAtlas(world_pos, lf_index);
    if (all(modifier <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    let encoded_tile = bitcast<i32>(light.metadata.y);
    // The optional projector marker shares the non-negative shadow identity
    // lane. The direct-light packer keeps the lower tile bits intact.
    var projector_selected = false;
    var tile : i32 = encoded_tile;
    if (encoded_tile >= 0 && (encoded_tile & PROJECTOR_FLAG) != 0) {
      projector_selected = true;
      tile = encoded_tile & TILE_MASK;
    }
    var lit : DirectLobes;
    // A non-receiver keeps the projector cookie; only the shadow tile is skipped.
#ifndef FORWARD_SCREEN_SHADOW_RECEIVER
    if (receive_shadows && tile >= 0 && tile < 4) {
      // Row 3 xyz carries the live depth bias, normal bias and shadow opacity.
      lit = scaleDirectLobes(evalSpotShadowedLobes(
        light.position.xyz, light.direction.xyz, light.colorTimesIntensity.xyz,
        // DirectLightSlot packs cosInner in color.w and cosOuter in direction.w;
        // keep the evaluator's named cone order intact at the decode boundary.
        light.colorTimesIntensity.w, light.direction.w, light.position.w, decodeSpotDecay(light.channels.y), light.source,
        world_pos, surface, view.spotLightViewProj[tile], tile, light.auxiliary.x, light.auxiliary.y,
#ifdef POINT_SHADOW_AVAILABLE
        shadowParams[8 + tile],
#else
        spotDefaultShadowParams(light.metadata.x),
#endif
        light.auxiliary.z, pixel,
#ifdef DIRECT_DFG_LUT_AVAILABLE
        directDfgLut, directDfgSampler,
#endif
      ), modifier);
    } else
#endif
    {
      lit = scaleDirectLobes(evalSpotLobes(
        light.position.xyz, light.direction.xyz, light.colorTimesIntensity.xyz,
        light.colorTimesIntensity.w, light.direction.w, light.position.w, decodeSpotDecay(light.channels.y), light.source,
        world_pos, surface,
#ifdef DIRECT_DFG_LUT_AVAILABLE
        directDfgLut, directDfgSampler,
#endif
      ), modifier);
    }
#ifdef PROJECTOR_AVAILABLE
    // Only a marked spot samples the projector (a real branch, not a select
    // that evaluates the projection for every spot). The unshadowed path
    // keeps the same tile bound it always applied.
    if (projector_selected && tile >= 0 && tile < 4 && any(directLobesRadiance(lit) != vec3<f32>(0.0))) {
      lit = scaleDirectLobes(lit, sampleStandardSpotProjector(view.spotLightViewProj[tile], world_pos, light.metadata));
    }
#endif
    return lit;
#endif
  }
#ifndef LEAN_LIGHTING
  // LEAN_LIGHTING frames carry neither rect-area nor additional directional
  // slots; their decode is absent from that variant.
  if (kind == KIND_RECT_AREA) {
    if (!rectAreaReaches(
      light.position.xyz,
      light.auxiliary.xyz,
      light.direction.xyz,
      light.colorTimesIntensity.w,
      light.direction.w,
      light.position.w,
      world_pos,
    )) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    let radiance = light.colorTimesIntensity.xyz * iesProfileFactor(
      light.position.xyz, light.auxiliary.xyz, light.direction.xyz, world_pos, light.metadata.z,
    ) * evaluateLightFunctionAtlas(world_pos, lf_index);
    if (all(radiance <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    return evalRectAreaLtcLobes(
      light.position.xyz,
      radiance,
      light.auxiliary.xyz,
      light.direction.xyz,
      light.colorTimesIntensity.w,
      light.direction.w,
      light.position.w,
      world_pos,
      surface.normal,
      surface.viewDir,
      surface.baseColor,
      surface.metallic,
      surface.alphaSq,
      surface.fresnelBase,
      surface.transmission,
      light.metadata.w,
    );
  }
  if (kind == KIND_DIRECTIONAL) {
    if (!flat_2d && !punctualSurfaceHemisphereReaches(-light.direction.xyz, vec4<f32>(0.0), surface)) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    let radiance = light.colorTimesIntensity.xyz * evaluateLightFunctionAtlas(world_pos, lf_index);
    if (flat_2d) {
      let flat = surface.baseColor * radiance;
      return DirectLobes(flat, flat, vec3<f32>(0.0));
    }
    if (all(radiance <= vec3<f32>(0.0))) {
      return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
    }
    return evalDirectionalSlotLobes(
      light.direction.xyz, radiance, surface,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    );
  }
#endif
  return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
}

#ifdef FORWARD_SCREEN_SHADOW_RECEIVER
var<private> forwardShadowVisibility : vec4<f32> = vec4<f32>(1.0);
#endif

fn evaluateStandardClusterLobes(
  ndc        : vec3<f32>,
  pixel      : vec2<f32>,
  view_z     : f32,
  world_pos  : vec3<f32>,
  normal     : vec3<f32>,
  view_dir   : vec3<f32>,
  base_color : vec3<f32>,
  metallic   : f32,
  alpha_sq   : f32,
  f0         : vec3<f32>,
  transmission : vec3<f32>,
  flat_2d    : bool,
  receive_shadows : bool,
  receiver_channels : u32,
  projected_channels : bool,
  useDirectDfgLut: bool,
#ifdef ANISOTROPY_AVAILABLE
  anisotropic : AnisotropicLobe,
#endif
#ifdef SHEEN_AVAILABLE
  sheen : SheenLayer,
#endif
#ifdef CLEARCOAT_AVAILABLE
  clearcoat : ClearcoatLayer,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  // Binned point/spot/rect lights occupy slots [0, N); additional
  // DirectionalLights follow in [N, N + D) and are looped outside the grid.
  let binned_count = cluster_uniform.grid.w;
  var directional_count = 0u;
#ifndef LEAN_LIGHTING
  directional_count = cluster_uniform.cluster_layout.w;
#endif
  if (binned_count == 0u && directional_count == 0u) {
    return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
  }
  let gx = cluster_uniform.grid.x;
  let gy = cluster_uniform.grid.y;
  let gz = cluster_uniform.grid.z;
  let near = cluster_uniform.near_far_log.x;
  let far = cluster_uniform.near_far_log.y;
  let log_far = cluster_uniform.near_far_log.z;
  var total_radiance = DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));

  // Look the cell up from the fragment's own screen position. A per-vertex
  // NDC varying is interpolated perspective-correctly, which is not the
  // screen-linear NDC of the fragment, so large or near triangles would read a
  // neighbouring cell; the membership producer culls each cell to its froxel
  // and that neighbour need not hold the lights reaching this fragment.
  // `pixel` is @builtin(position).xy in the View's viewport (the View UBO
  // carries the colour target extent), so its screen-linear NDC equals the
  // fragment's projected position without a per-pixel worldViewProj product.
  let fragment_ndc = vec3<f32>(
    pixel / vec2<f32>(view.viewportWidth, view.viewportHeight) * vec2<f32>(2.0, -2.0)
      + vec2<f32>(-1.0, 1.0),
    ndc.z,
  );
  let cluster_idx = ndc_position_to_cluster(fragment_ndc, view_z, gx, gy, gz, near, far, log_far);
  let cluster_linear = cluster_idx.z * gy * gx + cluster_idx.y * gx + cluster_idx.x;
  let grid_offset = cluster_linear * cluster_uniform.cluster_layout.x;
  var list_offset = 0u;
  var list_count = 0u;
#ifdef STORAGE_BUFFER_AVAILABLE
  list_offset = cluster_grid[grid_offset];
  list_count = select(
    0u, cluster_grid[grid_offset + cluster_uniform.cluster_layout.y], binned_count != 0u,
  );
#else
  list_offset = load_cluster_word(cluster_uniform.texture.y + grid_offset);
  list_count = select(0u, load_cluster_word(
    cluster_uniform.texture.y + grid_offset + cluster_uniform.cluster_layout.y,
  ), binned_count != 0u);
  let list_word_offset = cluster_uniform.texture.z;
#endif
  if (list_count == 0u && directional_count == 0u) {
    return total_radiance;
  }
  // Per-pixel view terms of the direct multi-scatter lobe (nDotV, the view
  // DFG sample, E_avg/F_avg), hoisted out of the light loop.
  var ms = prepareDirectSpecularView(directLightingAlpha(alpha_sq), max(dot(normal, view_dir), 1e-5), f0,
    useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
#ifdef ANISOTROPY_AVAILABLE
  ms.anisotropic = anisotropic;
#endif
#ifdef SHEEN_AVAILABLE
  ms.sheen = sheen;
#endif
#ifdef CLEARCOAT_AVAILABLE
  ms.clearcoat = clearcoat;
#endif
  let surface = DirectSurface(
    normal, view_dir, base_color, metallic, alpha_sq, f0, transmission, ms, useDirectDfgLut,
  );
  for (var i = 0u; i < list_count; i = i + 1u) {
    var light: DirectLightSlot;
#ifdef STORAGE_BUFFER_AVAILABLE
    light = light_data[light_index_list[list_offset + i]];
#else
    light = load_cluster_light(load_cluster_word(list_word_offset + list_offset + i));
#endif
    if (!lightingChannelsMatch(select(light.channels.x, light.channels.z, projected_channels), receiver_channels)) { continue; }
    var contribution = evaluate_cluster_light(
      light, world_pos, surface, flat_2d, receive_shadows, pixel,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    );
#ifdef FORWARD_SCREEN_SHADOW_RECEIVER
    let channel = light.channels.w;
    if (!flat_2d && receive_shadows && channel > 0u && channel <= 4u) {
      contribution = scaleDirectLobes(contribution, vec3<f32>(forwardShadowVisibility[channel - 1u]));
    }
#endif
    total_radiance.radiance += contribution.radiance;
    total_radiance.diffuse += contribution.diffuse;
    total_radiance.specular += contribution.specular;
  }
#ifndef LEAN_LIGHTING
  for (var d = 0u; d < directional_count; d = d + 1u) {
    var light: DirectLightSlot;
#ifdef STORAGE_BUFFER_AVAILABLE
    light = light_data[binned_count + d];
#else
    light = load_cluster_light(binned_count + d);
#endif
    if (!lightingChannelsMatch(select(light.channels.x, light.channels.z, projected_channels), receiver_channels)) { continue; }
    let contribution = evaluate_cluster_light(
      light, world_pos, surface, flat_2d, receive_shadows, pixel,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    );
    total_radiance.radiance += contribution.radiance;
    total_radiance.diffuse += contribution.diffuse;
    total_radiance.specular += contribution.specular;
  }
#endif
  return total_radiance;
}

fn evaluateStandardClusterLights(
  ndc        : vec3<f32>,
  pixel      : vec2<f32>,
  view_z     : f32,
  world_pos  : vec3<f32>,
  normal     : vec3<f32>,
  view_dir   : vec3<f32>,
  base_color : vec3<f32>,
  metallic   : f32,
  alpha_sq   : f32,
  f0         : vec3<f32>,
  transmission : vec3<f32>,
  flat_2d    : bool,
  receive_shadows : bool,
  receiver_channels : u32,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evaluateStandardClusterLobes(ndc, pixel, view_z, world_pos, normal, view_dir, base_color, metallic, alpha_sq, f0, transmission, flat_2d, receive_shadows, receiver_channels, false, useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    AnisotropicLobe(),
#endif
#ifdef SHEEN_AVAILABLE
    SheenLayer(),
#endif
#ifdef CLEARCOAT_AVAILABLE
    ClearcoatLayer(),
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}

#endif // CLUSTER_FORWARD_AVAILABLE

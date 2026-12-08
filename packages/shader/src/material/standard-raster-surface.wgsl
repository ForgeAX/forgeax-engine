#define_import_path forgeax_material::standard_raster_surface
#import forgeax_material::surface_v1::{SurfaceData}
#import forgeax_material::standard_physical_inputs::{PhysicalMaterialUvs, evaluateSubsurfaceProfile, evaluateStandardSpecular, evaluateStandardDiffuseTransmission, finiteScalar}
#import forgeax_material::alpha_hash::{materialOutputAlpha}
#import forgeax_pbr::brdf::{standardDielectricF0}
#import forgeax_pbr::specular_aa::{specularAntiAliasedRoughness}
#import forgeax_pbr::gbuffer::{encodeStandardReceiverNormal, COMPACT_PREINTEGRATED_SKIN, STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT, COMPACT_SUBSURFACE, COMPACT_DEFAULT_LIT, COMPACT_SUBSURFACE_PROFILE, COMPACT_TWO_SIDED_FOLIAGE, STANDARD_GBUFFER_SUBSURFACE_BIT, encodeSubsurfaceMaterial}
#import forgeax_pbr::gbuffer_output::{StandardGBufferPassOutput, encodeStandardGBuffer, encodeCompactStandardGBuffer, encodeStandardReceiverContext, compactSubsurfaceCustomData}
#import forgeax_view::common::{view}
#import forgeax_pbr::temporal::{resolvePbrTemporalReactive, surfaceTemporalReactive}
#import forgeax_scene_temporal::{unpackSceneTemporalV1, packSceneTemporalV1WithValidity}

// The geometry pass has evaluated the selected Surface and frozen its geometric normal.
// Both mesh paths encode the same material, light receiver and compact shading model.
fn encodeStandardDeferredSurface(
  surface : SurfaceData, uvs : PhysicalMaterialUvs, receiverNormal : vec3<f32>, normalSpread : f32,
  alphaMode : f32, useDirectDfgLut : bool, reflection : u32, probeRow : u32, receiveShadows : bool,
  channels : u32, objectFlags : u32, directionalLayerBase : u32, compact : bool,
  temporalBits : u32, worldPosition : vec3<f32>, clipDelta : vec4<f32>,
#ifdef VISIBLE_SURFACE_AVAILABLE
  identity : vec4<u32>,
#endif
) -> StandardGBufferPassOutput {
  var subsurface = vec4<f32>(0.0);
#ifdef SUBSURFACE_DIFFUSION_AVAILABLE
  subsurface = evaluateSubsurfaceProfile(uvs);
#endif
  let specular = evaluateStandardSpecular(uvs, clamp(finiteScalar(surface.metallic, 0.0), 0.0, 1.0), standardDielectricF0(max(finiteScalar(material.ior, 1.5), 1.0)));
  // Tint RGB and factor A, the same evaluation Forward splits its lobes with.
  var diffuseTransmission = vec4<f32>(0.0);
#ifdef DIFFUSE_TRANSMISSION_AVAILABLE
  diffuseTransmission = evaluateStandardDiffuseTransmission(uvs);
#endif
#ifdef SUBSURFACE_SHADING_MODEL
  // Ordinary Subsurface owns the custom-data word, as one Unreal shading model per pixel.
  diffuseTransmission = vec4<f32>(0.0);
#endif
  let hasDiffuseTransmission = diffuseTransmission.a > 0.0;
  let roughness = specularAntiAliasedRoughness(clamp(surface.roughness, 0.04, 1.0), normalSpread);
  let metallic = clamp(surface.metallic, 0.0, 1.0);
  let opacity = materialOutputAlpha(surface.opacity, alphaMode);
  var output : StandardGBufferPassOutput;
  if (compact) {
    var customData = 0u;
    var model = select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, hasDiffuseTransmission);
#ifdef SUBSURFACE_SHADING_MODEL
#ifdef PREINTEGRATED_SKIN_SHADING_MODEL
    model = COMPACT_PREINTEGRATED_SKIN;
#else
    model = COMPACT_SUBSURFACE;
#endif
    customData = encodeSubsurfaceMaterial(material.subsurfaceColor * surface.subsurface.rgb, material.subsurfaceOpacity * surface.subsurface.a);
#else
#ifdef SUBSURFACE_DIFFUSION_AVAILABLE
    customData = compactSubsurfaceCustomData(subsurface, view.subsurfaceProfiles);
    if (customData != 0u) { model = COMPACT_SUBSURFACE_PROFILE; }
#endif
#endif
    output.compact = encodeCompactStandardGBuffer(surface.normalWS, roughness, surface.baseColor,
      metallic, specular.x, surface.occlusion, surface.emissive, opacity,
      vec4<u32>(channels, encodeStandardReceiverContext(
        reflection, probeRow, receiveShadows),
        encodeStandardReceiverNormal(receiverNormal) | 0x00800000u | (directionalLayerBase << 24u), 0u), customData, objectFlags, model, diffuseTransmission);
#ifdef VISIBLE_SURFACE_AVAILABLE
    output.compact.visible_surface = identity;
#endif
    return output;
  }
  output.full = encodeStandardGBuffer(surface.normalWS, receiverNormal, roughness,
      surface.baseColor, metallic, specular,
      surface.occlusion, surface.emissive, opacity, reflection, probeRow,
      receiveShadows, channels, subsurface,
      useDirectDfgLut, diffuseTransmission);
#ifdef SUBSURFACE_SHADING_MODEL
  output.full.normal_roughness.y |= STANDARD_GBUFFER_SUBSURFACE_BIT;
#ifdef PREINTEGRATED_SKIN_SHADING_MODEL
  output.full.normal_roughness.y |= STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT;
#endif
  let customData = encodeSubsurfaceMaterial(material.subsurfaceColor * surface.subsurface.rgb, material.subsurfaceOpacity * surface.subsurface.a);
  // Colored models put their payload in R, matching compact GBuffer D.
  output.full.lighting_context = vec2u(customData, output.full.lighting_context.x);
#endif
  output.full.receiver_geometry.x |= directionalLayerBase << 24u;
#ifdef VISIBLE_SURFACE_AVAILABLE
  output.full.visible_surface = identity;
#endif
  let temporal = unpackSceneTemporalV1(vec4<f32>(0.0, 0.0, 0.0, bitcast<f32>(temporalBits)));
  // Alpha hashing already commits a binary Surface mask; its sampling alpha
  // must not become source reactivity. Share the standalone producer policy.
  var reactive = resolvePbrTemporalReactive(temporal.reactive, opacity, 1.0);
#ifdef ALPHA_HASH_AVAILABLE
  if (material.alphaHash > 0.5) { reactive = temporal.reactive; }
#endif
  // Unreal Responsive AA, per pixel: an animated Surface without geometric
  // motion (rippling or scrolling normals) lowers its own color history.
  // Max-combined so instance, LOD and coverage reactivity are never reduced.
  reactive = max(reactive, surfaceTemporalReactive(surface.reactive));
  let currentClip = view.temporalCurrentViewProj * vec4<f32>(worldPosition, 1.0);
  output.full.scene_temporal = packSceneTemporalV1WithValidity(
    currentClip, currentClip - clipDelta,
    view.temporalProjection, reactive, temporal.motionValid);
  return output;
}

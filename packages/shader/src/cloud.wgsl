#define_import_path forgeax_cloud::layer
#ifndef CLOUD_SHADOW_LOW_LIMIT
#import forgeax_cloud::shadow::{cloud_shadow_visibility}
#endif
// The cloud shadow map is a renderer-owned, texel-snapped world-space resource.
// It is sampled at each receiver position, so camera motion cannot move the
// shadow pattern and no camera/fog midpoint scalar can leak into lighting.
//
// The low sampled-texture variant has no spare view texture lane. It therefore
// keeps direct solar fully lit and omits the cloud map. `CLOUD_SHADOW_LOW_LIMIT`
// is injected only for material variants that declare
// `PROJECTOR_AVAILABLE=false`; authored and standalone programs without the
// override keep the regular 16/17 bindings.
// The sampler is shared with atmosphere table consumers and costs no texture slot.
@group(0) @binding(17) var viewLinearSampler: sampler;
#ifndef CLOUD_SHADOW_LOW_LIMIT
@group(0) @binding(16) var cloudShadowMap: texture_2d<f32>;

fn cloud_direct_solar_factor(
  worldPosition: vec3<f32>,
  shadowOrigin: vec4<f32>,
  shadowRight: vec3<f32>,
  shadowUp: vec3<f32>,
  shadowProjection: vec4<f32>,
) -> f32 {
  if shadowProjection.z >= 0.5 { return 1.0; }
  return cloud_shadow_visibility(cloudShadowMap,worldPosition,shadowOrigin,shadowRight,
    shadowUp,shadowProjection.x,shadowProjection.y);
}

fn cloud_apply_direct_solar(
  radiance: vec3<f32>,
  worldPosition: vec3<f32>,
  shadowOrigin: vec4<f32>,
  shadowRight: vec3<f32>,
  shadowUp: vec3<f32>,
  shadowProjection: vec4<f32>,
) -> vec3<f32> {
  return radiance * cloud_direct_solar_factor(
    worldPosition, shadowOrigin, shadowRight, shadowUp, shadowProjection,
  );
}
#else
// The minimum 16-sampled-texture profile has no spare view texture lane.
// Keep direct solar fully lit while the producer-owned cloud shadow map is
// unavailable; richer variants execute the sampled path above.
fn cloud_direct_solar_factor(
  worldPosition: vec3<f32>,
  shadowOrigin: vec4<f32>,
  shadowRight: vec3<f32>,
  shadowUp: vec3<f32>,
  shadowProjection: vec4<f32>,
) -> f32 {
  return 1.0;
}

fn cloud_apply_direct_solar(
  radiance: vec3<f32>,
  worldPosition: vec3<f32>,
  shadowOrigin: vec4<f32>,
  shadowRight: vec3<f32>,
  shadowUp: vec3<f32>,
  shadowProjection: vec4<f32>,
) -> vec3<f32> {
  return radiance;
}
#endif

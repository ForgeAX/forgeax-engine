#define_import_path forgeax_environment::background
#import forgeax_view::common::{FullscreenOutput, fullscreen_triangle, clampLinearHdr}
#import forgeax_atmosphere::optics::{AtmosphereIncident, atmosphere_solar_transmittance, atmosphere_integrate_lights}
#import forgeax_atmosphere::table_kernels::{AtmosphereTableView, atmosphere_light0, atmosphere_light1}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_camera_ray, atmosphere_sky_forward, atmosphere_sky_uv_sized, atmosphere_sky_uv_local, atmosphere_sky_basis, atmosphere_horizon_angle, AtmosphereRay}

#ifndef SKY_PRE_OPAQUE
#ifdef ATMOSPHERE_MSAA
@group(0) @binding(5) var atmosphereDepth: texture_depth_multisampled_2d;
#else
@group(0) @binding(5) var atmosphereDepth: texture_depth_2d;
#endif
#endif
@group(0) @binding(0) var sky: texture_2d<f32>;
@group(0) @binding(1) var filtering: sampler;
@group(0) @binding(2) var<uniform> parameters: AtmosphereTableView;
@group(0) @binding(3) var transmittance: texture_2d<f32>;
#ifndef SKY_VIEW_LUT_ONLY
@group(0) @binding(4) var multiple: texture_2d<f32>;
#endif

// Solar disc limb luminance attenuated by planetary atmospheric transmittance (Hillaire EGSR 2020).
// The half-float limit applies to the pre-exposed disk, independently of the sky.
fn atmosphere_exposed_disc(
  origin: vec3f, direction: vec3f, light: AtmosphereIncident, radius: f32, preExposure: f32,
) -> vec3f {
  if radius <= 0.0 { return vec3f(0.0); }
  let cosine = cos(radius);
  let alignment = dot(direction, light.direction);
  if alignment <= cosine || cosine >= 1.0 { return vec3f(0.0); }
  let solidAngle = 2.0 * 3.14159265359 * (1.0 - cosine);
  let edge = saturate(2.0 * (alignment - cosine) / (1.0 - cosine));
  let trans = atmosphere_solar_transmittance(
    parameters.view.atmosphere, origin, direction, transmittance, filtering,
  );
  let luminance = (light.illuminance / solidAngle) * trans * edge;
  return min(luminance * preExposure, vec3f(64000.0));
}

#ifdef SKY_VIEW_LUT_ONLY
struct SkyVertex {
  @builtin(position) position: vec4f,
  @location(0) direction: vec3f,
  @location(1) local: vec3f,
  @location(2) @interpolate(flat) observer: vec4f,
}
// Perspective homogeneous rays are affine across the full-screen triangle.
// Rotate before interpolation, but normalize only after interpolation.
@vertex
fn atmosphere_background_vs(@builtin(vertex_index) vertexIndex: u32) -> SkyVertex {
  let p = fullscreen_triangle(vertexIndex).position;
  let far = parameters.view.inverseViewProj * vec4f(p.xy, 0.0, 1.0);
  let ray = far.xyz - parameters.view.cameraPos * far.w;
  let origin = atmosphere_observer(parameters.view.atmosphere, parameters.view.cameraPos);
  let forward = atmosphere_sky_forward(parameters.view.worldViewProj, parameters.view.inverseViewProj, false, parameters.sampling.w > 0.5);
  let local = transpose(atmosphere_sky_basis(origin, forward)) * ray;
  let horizon = atmosphere_horizon_angle(parameters.view.atmosphere, origin);
  return SkyVertex(vec4f(p.xy, 0.0, 1.0), ray, local, vec4f(origin, horizon));
}
@fragment
fn atmosphere_background_fs(input: SkyVertex) -> @location(0) vec4<f32> {
#else
@vertex
fn atmosphere_background_vs(@builtin(vertex_index) vertexIndex: u32) -> FullscreenOutput {
  var output=fullscreen_triangle(vertexIndex); output.position.z=0.0; return output;
}
@fragment
fn atmosphere_background_fs(input: FullscreenOutput) -> @location(0) vec4<f32> {
#endif
#ifndef SKY_PRE_OPAQUE
  let dims = vec2i(textureDimensions(atmosphereDepth));
#ifdef SKY_VIEW_LUT_ONLY
  let pixel = clamp(vec2i(input.position.xy), vec2i(0), dims - 1);
#else
  let pixel = clamp(vec2i(input.uv * vec2f(dims)), vec2i(0), dims - 1);
#endif
  if textureLoad(atmosphereDepth, pixel, 0) > 0.0 { discard; }
#endif
#ifdef SKY_VIEW_LUT_ONLY
  let scale = inverseSqrt(dot(input.direction, input.direction));
  let ray = AtmosphereRay(parameters.view.cameraPos, input.direction * scale);
  let origin = input.observer.xyz;
  let uv = atmosphere_sky_uv_local(input.local * scale, input.observer.w, vec2f(textureDimensions(sky)));
#else
  let ray=atmosphere_camera_ray(parameters.view.inverseViewProj, parameters.view.cameraPos, parameters.view.temporalProjection, input.uv);
  // Planar reflection capture: rays from the mirrored camera evaluate the sky-view LUT cleanly.
  // camera that do not cross the reflection plane into the valid half-space carry no valid
  // reflected sky/scene content (ValidContentMask alpha = 0.0) so receivers fall back to IBL.
  var belowPlanarHorizon = false;
  if parameters.view.surfaceMipBias.w > 0.5 && parameters.view.clippingControl.x > 0.5 {
    let clipPlane = parameters.view.clippingPlanes[0];
    let camSide = dot(ray.origin, clipPlane.xyz) + clipPlane.w;
    let rayAlign = dot(ray.direction, clipPlane.xyz);
    belowPlanarHorizon = (camSide < 0.0 && rayAlign <= 0.0) || (camSide > 0.0 && rayAlign >= 0.0);
  }
  let origin=atmosphere_observer(parameters.view.atmosphere,ray.origin);
  let forward = atmosphere_sky_forward(parameters.view.worldViewProj, parameters.view.inverseViewProj, parameters.view.temporalProjection.z > 0.5, parameters.sampling.w > 0.5);
  let uv = atmosphere_sky_uv_sized(parameters.view.atmosphere, origin, forward, ray.direction, vec2f(textureDimensions(sky)));
#endif
  let primary = atmosphere_light0(parameters);
  let secondary = atmosphere_light1(parameters);
  var radiance = textureSampleLevel(sky, filtering, uv, 0.0).rgb;
#ifndef SKY_VIEW_LUT_ONLY
  if parameters.view.temporalProjection.z>0.5 || length(origin)>=parameters.view.atmosphere.originRadius.w+parameters.view.atmosphere.geometry.x || parameters.view.atmosphereControl.x>0.0 {
    radiance = atmosphere_integrate_lights(parameters.view.atmosphere,origin,ray.direction,1e7,primary,secondary,
      transmittance,multiple,filtering,max(64.0,parameters.view.atmosphereControl.x),1.0,true,true).combined.luminance
      * parameters.skyLuminanceFactor.rgb;
  }
#endif
#ifndef SKY_VIEW_LUT_ONLY
  if belowPlanarHorizon {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
#endif
  let preExposure=select(1.0,parameters.view.ssrQuality.w,parameters.view.ssrQuality.w>0.0);
  let primaryDisc = atmosphere_exposed_disc(origin, ray.direction, primary, parameters.view.atmosphereControl.y, preExposure);
  let secondaryDisc = atmosphere_exposed_disc(origin, ray.direction, secondary, parameters.secondaryDirection.w, preExposure);
  return vec4<f32>(clampLinearHdr(radiance * preExposure + primaryDisc + secondaryDisc), 1.0);
}

#define_import_path forgeax_environment::background
#import forgeax_view::common::{FullscreenOutput, View, fullscreen_triangle, clampLinearHdr, view_atmosphere_ue5}
#import forgeax_atmosphere::optics::{atmosphere_sun_luminance, atmosphere_solar_transmittance, atmosphere_integrate}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_camera_ray, atmosphere_horizon_angle, atmosphere_sky_uv_sized, atmosphere_ue5_sky_uv}

@group(0) @binding(0) var sky: texture_2d<f32>;
@group(0) @binding(1) var filtering: sampler;
@group(0) @binding(2) var<uniform> view: View;
@group(0) @binding(3) var transmittance: texture_2d<f32>;
#ifndef SKY_VIEW_LUT_ONLY
@group(0) @binding(4) var multiple: texture_2d<f32>;
#endif

// FP16 finite HDR safety ceiling for the physical solid-angle solar disc
// (UE 5.8.1 SkyAtmosphereCommon.ush:270-287).
const SUN_DISC_HDR_MAX : f32 = 65000.0;

@vertex
fn atmosphere_background_vs(@builtin(vertex_index) vertexIndex: u32) -> FullscreenOutput {
  var output=fullscreen_triangle(vertexIndex); output.position.z=0.0; return output;
}
@fragment
fn atmosphere_background_fs(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let ray=atmosphere_camera_ray(view.inverseViewProj, view.cameraPos, view.temporalProjection, input.uv);
  // Planar reflection capture (UE 5.9 PlanarReflectionShaders.usf:100): rays from the mirrored
  // camera that do not cross the reflection plane into the valid half-space carry no valid
  // reflected sky/scene content (ValidContentMask alpha = 0.0) so receivers fall back to IBL.
  // Compute the mask here and apply it after `fwidth(angle)` to keep derivative calls in uniform control flow.
  var belowPlanarHorizon = false;
  if view.surfaceMipBias.w > 0.5 && view.clippingControl.x > 0.5 {
    let clipPlane = view.clippingPlanes[0];
    let camSide = dot(ray.origin, clipPlane.xyz) + clipPlane.w;
    let rayAlign = dot(ray.direction, clipPlane.xyz);
    belowPlanarHorizon = (camSide < 0.0 && rayAlign <= 0.0) || (camSide > 0.0 && rayAlign >= 0.0);
  }
  let origin=atmosphere_observer(view.atmosphere,ray.origin);
  let sun=normalize(-view.lightDir);
  let ue5 = view_atmosphere_ue5(view.atmosphereControl);
  let skySize = vec2f(textureDimensions(sky));
  var uv = atmosphere_sky_uv_sized(view.atmosphere, origin, sun, ray.direction, skySize);
  if ue5 {
    uv = atmosphere_ue5_sky_uv(view.atmosphere, origin, sun, ray.direction, skySize);
  }
  // Display air radiance only, as in Unreal's Ground=false sky integration.
  // Ground albedo feeds multiple scattering; visible terrain is scene geometry.
  // Non-UE5 LUT mode scales unit-luminance sky LUT by solar luminance; UE5 LUT mode bakes
  // full RGB outer-space illuminance (`view.lightColor`) directly into `sky`.
  let skyLight=atmosphere_sun_luminance(view.lightColor);
  let skyGain = select(skyLight, vec3f(1.0), ue5);
  var radiance = textureSampleLevel(sky, filtering, uv, 0.0).rgb * skyGain;
  // Below the geometric horizon (e.g. a narrow gap past a finite ocean/terrain far edge),
  // prevent an abrupt pure-black void by continuing smoothly from the horizon sky radiance
  // into ground-albedo-attenuated lower-hemisphere scattering.
  let up = normalize(origin);
  let viewZenith = acos(clamp(dot(up, ray.direction), -1.0, 1.0));
  let horizonAngle = atmosphere_horizon_angle(view.atmosphere, origin);
  if viewZenith >= horizonAngle {
    let halfTexelY = 0.5 / max(skySize.y, 2.0);
    let horizonRadiance = textureSampleLevel(sky, filtering, vec2f(uv.x, 0.5 - halfTexelY), 0.0).rgb * skyGain;
    let groundAlbedo = clamp(view.atmosphere.ground.rgb, vec3f(0.05), vec3f(0.9));
    let belowFloor = max(radiance, horizonRadiance * mix(vec3f(0.28), groundAlbedo, 0.65));
    let depression = smoothstep(0.0, 0.14, viewZenith - horizonAngle);
    radiance = mix(horizonRadiance, belowFloor, depression);
  }
#ifndef SKY_VIEW_LUT_ONLY
  // Orthographic rays have distinct origins; orbit views avoid a ground-view LUT.
  if view.temporalProjection.z>0.5 || length(origin)>=view.atmosphere.originRadius.w+view.atmosphere.geometry.x || view.atmosphereControl.x>0.0 {
    var medium = view.atmosphere;
    if ue5 { medium.geometry.y = 1.0; }
    radiance=atmosphere_integrate(medium,origin,ray.direction,1e7,sun,select(skyLight, view.lightColor, ue5),transmittance,multiple,filtering,u32(max(64.0,view.atmosphereControl.x)),1.0).luminance;
  }
#endif
  let radius=view.atmosphereControl.y;
  if radius>0.0 {
    // UE 5.8.1 SkyAtmosphereCommon.ush:270-287 solid-angle soft-edge solar disc:
    // L_disc = (OuterSpaceIlluminance / solidAngle) * TransmittanceToSun * antiAliasedEdge.
    let angle=acos(clamp(dot(ray.direction,sun),-1.0,1.0));
    let halfWidth=max(fwidth(angle),1e-6);
    let edge=1.0-smoothstep(radius-halfWidth,radius+halfWidth,angle);
    if edge>0.0 {
      let solidAngle=4.0*3.14159265359*pow(sin(radius*0.5),2.0);
      let discLuminance=view.lightColor/max(solidAngle,1e-12);
      radiance+=min(discLuminance*atmosphere_solar_transmittance(view.atmosphere,origin,ray.direction,transmittance,filtering)*edge,vec3<f32>(SUN_DISC_HDR_MAX));
    }
  }
  if belowPlanarHorizon {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let preExposure=select(1.0,view.ssrQuality.w,view.ssrQuality.w>0.0);
  return vec4<f32>(clampLinearHdr(radiance*preExposure),1.0);
}

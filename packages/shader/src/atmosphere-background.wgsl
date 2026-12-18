#define_import_path forgeax_environment::background
#import forgeax_view::common::{FullscreenOutput, View, fullscreen_triangle, clampLinearHdr, view_atmosphere_ue5}
#import forgeax_atmosphere::optics::{atmosphere_sun_luminance, atmosphere_solar_transmittance, atmosphere_integrate}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_view_ray, atmosphere_sky_uv, atmosphere_ue5_sky_uv}

@group(0) @binding(0) var sky: texture_2d<f32>;
@group(0) @binding(1) var filtering: sampler;
@group(0) @binding(2) var<uniform> view: View;
@group(0) @binding(3) var transmittance: texture_2d<f32>;
@group(0) @binding(4) var multiple: texture_2d<f32>;

// FP16 finite HDR safety ceiling for the physical solid-angle solar disc
// (UE 5.8.1 SkyAtmosphereCommon.ush:270-287).
const SUN_DISC_HDR_MAX : f32 = 65000.0;

@vertex
fn atmosphere_background_vs(@builtin(vertex_index) vertexIndex: u32) -> FullscreenOutput {
  var output=fullscreen_triangle(vertexIndex); output.position.z=0.0; return output;
}
@fragment
fn atmosphere_background_fs(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let ray=atmosphere_view_ray(view,input.uv);
  let origin=atmosphere_observer(view.atmosphere,ray.origin);
  let sun=normalize(-view.lightDir);
  let ue5 = view_atmosphere_ue5(view);
  var uv = atmosphere_sky_uv(view.atmosphere, origin, sun, ray.direction);
  if ue5 {
    uv = atmosphere_ue5_sky_uv(view.atmosphere, origin, sun, ray.direction, vec2f(textureDimensions(sky)));
  }
  // Display air radiance only, as in Unreal's Ground=false sky integration.
  // Ground albedo feeds multiple scattering; visible terrain is scene geometry.
  // Non-UE5 LUT mode scales unit-luminance sky LUT by solar luminance; UE5 LUT mode bakes
  // full RGB outer-space illuminance (`view.lightColor`) directly into `sky`.
  let skyLight=atmosphere_sun_luminance(view.lightColor);
  var radiance = textureSampleLevel(sky, filtering, uv, 0.0).rgb * select(skyLight, vec3f(1.0), ue5);
  // Orthographic rays have distinct origins; orbit views avoid a ground-view LUT.
  if view.temporalProjection.z>0.5 || length(origin)>=view.atmosphere.originRadius.w+view.atmosphere.geometry.x || view.atmosphereControl.x>0.0 {
    var medium = view.atmosphere;
    if ue5 { medium.geometry.y = 1.0; }
    radiance=atmosphere_integrate(medium,origin,ray.direction,1e7,sun,select(skyLight, view.lightColor, ue5),transmittance,multiple,filtering,u32(max(64.0,view.atmosphereControl.x)),1.0).luminance;
  }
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
  let preExposure=select(1.0,view.ssrQuality.w,view.ssrQuality.w>0.0);
  return vec4<f32>(clampLinearHdr(radiance*preExposure),1.0);
}

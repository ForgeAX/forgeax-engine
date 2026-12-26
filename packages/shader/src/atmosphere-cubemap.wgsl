#define_import_path forgeax_environment::cubemap
#import forgeax_view::common::{View, clampLinearHdr, view_atmosphere_ue5}
#import forgeax_atmosphere::optics::{atmosphere_sun_luminance, atmosphere_integrate}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_sky_uv_sized, atmosphere_ue5_sky_uv}

struct AtmosphereCubeVsIn {
  // xy is clip-space; z is a one-based cube-face tag supplied by the
  // producer's six fullscreen triangles.
  @location(0) faceVertex: vec3<f32>,
};

struct AtmosphereCubeVsOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) direction: vec3<f32>,
};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var sky: texture_2d<f32>;
@group(0) @binding(3) var filtering: sampler;

@vertex
fn atmosphere_cubemap_vs(input: AtmosphereCubeVsIn) -> AtmosphereCubeVsOut {
  var output: AtmosphereCubeVsOut;
  let face = u32(input.faceVertex.z) - 1u;
  let x = input.faceVertex.x;
  let y = input.faceVertex.y;
  output.clip = vec4<f32>(x, y, 0.5, 1.0);
  // Standard WebGPU cubemap face orientation (+Y up / sky, -Y down / ground).
  // In render-attachment coordinates, clip-space +y maps to texture top (v = 0),
  // matching CUBE_MIPGEN_WGSL, sky-sh.wgsl, and direct textureSampleLevel lookups.
  switch face {
    case 0u: { output.direction = vec3<f32>(1.0, y, -x); }
    case 1u: { output.direction = vec3<f32>(-1.0, y, x); }
    case 2u: { output.direction = vec3<f32>(x, 1.0, -y); }
    case 3u: { output.direction = vec3<f32>(x, -1.0, y); }
    case 4u: { output.direction = vec3<f32>(x, y, 1.0); }
    default: { output.direction = vec3<f32>(-x, y, -1.0); }
  }
  return output;
}

// UE 5.9 ReflectionEnvironmentShaders.usf:419-452 (ApplyLowerHemisphereColorPS):
// keep a narrow horizon shelf just below y = 0 so specular mipmaps do not bleed darkness upward
// onto grazing water reflections, then smoothly transition into physically attenuated ground bounce.
fn atmosphere_cubemap_sample_dir(direction: vec3<f32>) -> vec3<f32> {
  if direction.y >= 0.002 {
    return direction;
  }
  return normalize(vec3<f32>(direction.x, 0.004, direction.z));
}

fn atmosphere_cubemap_apply_lower_hemisphere(
  radiance: vec3<f32>,
  direction: vec3<f32>,
  groundAlbedo: vec3<f32>,
  groundDirectBounce: vec4<f32>,
  skyBounceScale: f32,
) -> vec3<f32> {
  if direction.y >= 0.0 {
    return radiance;
  }
  // Sky-lit diffuse ground bounce (Lambertian reflection of horizon/upper sky) plus
  // UE 5.9 SkyAtmosphere.usf:818-826 direct sunlit planet ground bounce:
  //   L_ground = Light0Illuminance * TransmittanceToLight0 * max(sun.y, 0) * GroundAlbedo / PI.
  // Respects explicit black groundAlbedo ([0,0,0] -> UE 5.9 LowerHemisphereColor = Black).
  let luma = dot(radiance, vec3<f32>(0.2126, 0.7152, 0.0722));
  let albedo = max(groundAlbedo, vec3<f32>(0.0));
  let skyGroundBounce = mix(radiance, vec3<f32>(luma), 0.55) * albedo * skyBounceScale;
  let directGroundBounce = select(
    vec3<f32>(0.0),
    max(groundDirectBounce.rgb, vec3<f32>(0.0)),
    groundDirectBounce.w > 0.5,
  );
  let groundBounce = skyGroundBounce + directGroundBounce;
  let t = smoothstep(-0.02, -0.35, direction.y);
  return mix(radiance, groundBounce, t);
}

fn atmosphere_cubemap_sky_tint() -> vec3<f32> {
  return select(
    vec3<f32>(1.0),
    max(view.ssrParams.rgb, vec3<f32>(0.0)),
    view.ssrParams.w > 0.5,
  );
}

fn atmosphere_cubemap_sky_bounce_scale() -> f32 {
  return select(0.50, view.ssrQuality.x, view.ssrQuality.x > 0.0);
}

@fragment
fn atmosphere_cubemap_fs(input: AtmosphereCubeVsOut) -> @location(0) vec4<f32> {
  let origin=atmosphere_observer(view.atmosphere,view.cameraPos);
  let sun = normalize(-view.lightDir);
  let raw_direction = normalize(input.direction);
  let direction = atmosphere_cubemap_sample_dir(raw_direction);
  let skySize = vec2f(textureDimensions(sky));
  let skyTint = atmosphere_cubemap_sky_tint();
  let skyBounceScale = atmosphere_cubemap_sky_bounce_scale();
  if view_atmosphere_ue5(view.atmosphereControl) {
    let uv = atmosphere_ue5_sky_uv(view.atmosphere, origin, sun, direction, skySize);
    let rgb = atmosphere_cubemap_apply_lower_hemisphere(
      textureSampleLevel(sky, filtering, uv, 0.0).rgb * skyTint,
      raw_direction,
      view.atmosphere.ground.rgb,
      view.groundSolar,
      skyBounceScale,
    );
    return vec4f(clampLinearHdr(rgb), 1.0);
  }
  let uv = atmosphere_sky_uv_sized(view.atmosphere, origin, sun, direction, skySize);
  // Upper-hemisphere Rayleigh sky uses scalar solar luminance (matching
  // `atmosphere-background.wgsl` and `atmosphere-optics.wgsl` so a warm sun
  // does not cancel the blue Rayleigh sky), multiplied by optional Skylight.color tint.
  let gain = atmosphere_sun_luminance(view.lightColor) * skyTint;
  let rgb = atmosphere_cubemap_apply_lower_hemisphere(
    textureSampleLevel(sky, filtering, uv, 0.0).rgb * gain,
    raw_direction,
    view.atmosphere.ground.rgb,
    view.groundSolar,
    skyBounceScale,
  );
  return vec4<f32>(clampLinearHdr(rgb), 1.0);
}

@group(0) @binding(4) var transmittance: texture_2d<f32>;
@group(0) @binding(5) var multiple: texture_2d<f32>;

@fragment
fn atmosphere_cubemap_ue5_fs(input: AtmosphereCubeVsOut) -> @location(0) vec4f {
  let origin = atmosphere_observer(view.atmosphere, view.cameraPos);
  var medium = view.atmosphere;
  medium.geometry.y = 1.0;
  let raw_direction = normalize(input.direction);
  let direction = atmosphere_cubemap_sample_dir(raw_direction);
  let ray = atmosphere_integrate(medium, origin, direction, 1e7,
    normalize(-view.lightDir), view.lightColor, transmittance, multiple, filtering, 32u, 1.0);
  let rgb = atmosphere_cubemap_apply_lower_hemisphere(
    ray.luminance * atmosphere_cubemap_sky_tint(),
    raw_direction,
    view.atmosphere.ground.rgb,
    view.groundSolar,
    atmosphere_cubemap_sky_bounce_scale(),
  );
  return vec4f(clampLinearHdr(rgb), 1.0);
}

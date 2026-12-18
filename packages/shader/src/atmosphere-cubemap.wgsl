#define_import_path forgeax_environment::cubemap
#import forgeax_view::common::{View, clampLinearHdr, view_atmosphere_ue5}
#import forgeax_atmosphere::optics::{atmosphere_sun_luminance, atmosphere_integrate}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_sky_uv, atmosphere_ue5_sky_uv}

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

// UE 5.8 ReflectionEnvironmentShaders.usf:419-452 (ApplyLowerHemisphereColorPS):
// smoothly fill the lower hemisphere with horizon-derived ground/ocean bounce instead of a [0, 0, 0] black void.
fn atmosphere_cubemap_sample_dir(direction: vec3<f32>) -> vec3<f32> {
  if direction.y >= 0.0 {
    return direction;
  }
  return normalize(vec3<f32>(direction.x, 0.02, direction.z));
}

fn atmosphere_cubemap_hemisphere_scale(direction: vec3<f32>) -> f32 {
  if direction.y >= 0.0 {
    return 1.0;
  }
  return mix(1.0, 0.22, smoothstep(0.0, -0.35, direction.y));
}

@fragment
fn atmosphere_cubemap_fs(input: AtmosphereCubeVsOut) -> @location(0) vec4<f32> {
  let origin=atmosphere_observer(view.atmosphere,view.cameraPos);
  let sun = normalize(-view.lightDir);
  let raw_direction = normalize(input.direction);
  let direction = atmosphere_cubemap_sample_dir(raw_direction);
  let hemi_scale = atmosphere_cubemap_hemisphere_scale(raw_direction);
  if view_atmosphere_ue5(view) {
    let uv = atmosphere_ue5_sky_uv(view.atmosphere, origin, sun, direction, vec2f(textureDimensions(sky)));
    return vec4f(clampLinearHdr(textureSampleLevel(sky, filtering, uv, 0.0).rgb * hemi_scale), 1.0);
  }
  let uv = atmosphere_sky_uv(view.atmosphere, origin, sun, direction);
  return vec4<f32>(clampLinearHdr(textureSampleLevel(sky,filtering,uv,0.0).rgb*atmosphere_sun_luminance(view.lightColor)*hemi_scale),1.0);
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
  let hemi_scale = atmosphere_cubemap_hemisphere_scale(raw_direction);
  let ray = atmosphere_integrate(medium, origin, direction, 1e7,
    normalize(-view.lightDir), view.lightColor, transmittance, multiple, filtering, 32u, 1.0);
  return vec4f(clampLinearHdr(ray.luminance * hemi_scale), 1.0);
}

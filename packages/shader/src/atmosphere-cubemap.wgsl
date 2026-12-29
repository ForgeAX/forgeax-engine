#define_import_path forgeax_environment::cubemap
#import forgeax_view::common::{View, clampLinearHdr}
#import forgeax_atmosphere::coordinates::{atmosphere_observer, atmosphere_sky_forward, atmosphere_sky_uv_sized}

struct AtmosphereCubeVsOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) direction: vec3<f32>,
};

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var sky: texture_2d<f32>;
@group(0) @binding(3) var filtering: sampler;

@vertex
fn atmosphere_cubemap_vs(@builtin(vertex_index) vertex: u32,
  @builtin(instance_index) face: u32) -> AtmosphereCubeVsOut {
  var output: AtmosphereCubeVsOut;
  let x = select(-1.0,3.0,vertex == 1u);
  let y = select(-1.0,3.0,vertex == 2u);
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


// Sky luminance is captured before clouds. The lower hemisphere override is
// applied to the final sky + cloud result, before mip generation.
@fragment
fn atmosphere_cubemap_fs(input: AtmosphereCubeVsOut) -> @location(0) vec4f {
  let origin = atmosphere_observer(view.atmosphere,view.cameraPos);
  let direction = normalize(input.direction);
  let forward = atmosphere_sky_forward(view.worldViewProj, view.inverseViewProj, view.temporalProjection.z > 0.5, true);
  let uv = atmosphere_sky_uv_sized(view.atmosphere,origin,forward,direction,vec2f(textureDimensions(sky)));
  let rgb = textureSampleLevel(sky,filtering,uv,0.0).rgb;
  return vec4f(clampLinearHdr(rgb * view.ssrParams.rgb * view.ssrQuality.w),1.0);
}

struct SkyComposite {
  tintCloudScale: vec4f,
  lowerExposure: vec4f,
  invSize: vec4f,
}
@group(0) @binding(4) var<uniform> composition: SkyComposite;

// ReflectionEnvironmentShaders.usf, ApplyLowerHemisphereColorPS.
// The blend state computes src.rgb + dst.rgb * src.a (transmittance).
@fragment
fn atmosphere_cubemap_compose(input: AtmosphereCubeVsOut) -> @location(0) vec4f {
  if input.direction.y < 0.0 && composition.lowerExposure.w > 0.0 {
    return vec4f(composition.lowerExposure.rgb * composition.lowerExposure.w * composition.tintCloudScale.rgb, 0.0);
  }
  if composition.tintCloudScale.w <= 0.0 { return vec4f(0.0,0.0,0.0,1.0); }
  let uv = input.clip.xy * composition.invSize.x;
  let cloud = textureSampleLevel(sky,filtering,uv,0.0);
  return vec4f(cloud.rgb * composition.tintCloudScale.rgb * composition.tintCloudScale.w, cloud.a);
}

#define_import_path forgeax_atmosphere::compose
#import forgeax_view::common::{View, FullscreenOutput, fullscreen_triangle, clampLinearHdr, view_atmosphere_aerial_enabled, view_atmosphere_fast_ap_depth, view_atmosphere_affects_height_fog}
#import forgeax_view::fog::{FogSample, HeightFogLights, height_fog_lit, height_fog_from_eye}
#import forgeax_atmosphere::optics::{AtmosphereTransport, atmosphere_solar_transmittance}
#import forgeax_atmosphere::coordinates::{atmosphere_view_ray}
#import forgeax_atmosphere::sampling::{atmosphere_aerial_sample, atmosphere_aerial_sample_packed_tables, atmosphere_fast_aerial_sample, atmosphere_fast_aerial_coordinate, atmosphere_fast_finish}
@group(0) @binding(0) var<uniform> v:View;
#ifdef ATMOSPHERE_MSAA
@group(0) @binding(1) var depth:texture_depth_multisampled_2d;
#else
@group(0) @binding(1) var depth:texture_depth_2d;
#endif
@group(0) @binding(2) var transmittance:texture_2d<f32>;
@group(0) @binding(3) var multiple:texture_2d<f32>;
@group(0) @binding(4) var luminance:texture_3d<f32>;
@group(0) @binding(5) var extinction:texture_3d<f32>;
@group(0) @binding(6) var distant:texture_2d<f32>;
@group(0) @binding(7) var filtering:sampler;
@group(0) @binding(8) var packed:texture_2d<u32>;
@group(0) @binding(10) var fastAtlas:texture_2d<f32>;
#ifdef LIGHT_SHAFT_OCCLUSION
@group(0) @binding(9) var light_shaft_occlusion: texture_2d<f32>;
#endif
@vertex fn atmosphere_compose_vs(@builtin(vertex_index) id:u32)->FullscreenOutput{return fullscreen_triangle(id);}
struct AtmosphereSurface {world:vec3<f32>, depth:f32,}
fn atmosphere_surface(input:FullscreenOutput)->AtmosphereSurface{
  let z=textureLoad(depth,vec2<i32>(input.position.xy),0);
  // Reverse-Z depth 0 reconstructs the camera far plane. The independent
  // height medium must not stop at the optical planet intersection. Finite
  // surfaces use their actual depth; background aerial transport stays the
  // identity because the sky already carries its atmosphere radiance.
  let projected=v.inverseViewProj*vec4<f32>(input.uv*vec2<f32>(2.0,-2.0)+vec2<f32>(-1.0,1.0),z,1.0);
  // At infinity the homogeneous point is a direction. Give the fog integral
  // a finite endpoint 1000 km down that ray without dividing by zero.
  if abs(projected.w) < 1e-12 {
    let towards = projected.xyz - v.cameraPos * projected.w;
    return AtmosphereSurface(v.cameraPos + towards * (1e6 / max(length(towards), 0.00001)), z);
  }
  return AtmosphereSurface(projected.xyz/projected.w,z);
}
// Fullscreen atmosphere-compose views never run SSR and pack
// (Fog.sunScatter, eye density, cutoff in metres, frame PreExposure) in View tail float offsets 324..327.
fn atmosphere_fog_sun_scatter_strength() -> f32 { return max(v.ssrQuality.x, 0.0); }
fn atmosphere_pre_exposure() -> f32 { return select(1.0, v.ssrQuality.w, v.ssrQuality.w > 0.0); }
fn atmosphere_fog_sun_scatter(world: vec3<f32>, solar: vec3<f32>) -> vec3<f32> {
  let strength = atmosphere_fog_sun_scatter_strength();
  let towards = world - v.cameraPos;
  var ray = towards / max(length(towards), 0.00001);
  if v.temporalProjection.z > 0.5 {
    ray = -normalize(vec3<f32>(v.worldViewProj[0].z, v.worldViewProj[1].z, v.worldViewProj[2].z));
  }
  return v.lightColor * solar * pow(max(dot(ray, normalize(-v.lightDir)), 0.0), 8.0) * strength;
}
fn atmosphere_fog_lights() -> HeightFogLights {
  // packAtmosphereComposeViewUniform supplies these two rows for the
  // secondary light instead of SSR history in this full-screen view.
  return HeightFogLights(vec4f(-v.lightDir,atmosphere_fog_sun_scatter_strength()),
    v.groundSolar,v.temporalPreviousCameraPos,v.ssrParams);
}
fn atmosphere_fog_source()->vec3<f32> {
  var source=v.fogColorDensity.rgb;
  if view_atmosphere_affects_height_fog(v) {
    // HeightFogCommon.ush: distant sky light is independent of directional scatter.
    source+=textureLoad(distant,vec2<i32>(0),0).rgb * v.groundSolar.w;
  }
  return source;
}
fn atmosphere_combine(world:vec3<f32>,depth:f32,air:AtmosphereTransport)->AtmosphereTransport {
  if v.ssrQuality.z > 0.0 && distance(world,v.cameraPos)>v.ssrQuality.z {return air;}
  if v.fogHeightOpacity.y==0.0 || (depth>0.0 && v.fogSky.y>0.5) {return air;}
  if depth<=0.0 && v.surfaceMipBias.w>0.5 && v.clippingControl.x>0.5 {
    let clipPlane=v.clippingPlanes[0];
    let camSide=dot(v.cameraPos,clipPlane.xyz)+clipPlane.w;
    let rayAlign=dot(world-v.cameraPos,clipPlane.xyz);
    if (camSide<0.0 && rayAlign<=0.0) || (camSide>0.0 && rayAlign>=0.0) {return air;}
  }
  var source=atmosphere_fog_source();
  // Linear/exp2 are separate, non-height fog laws with an authored sun lobe.
  if (v.fogHeightOpacity.y < 0.0 || v.fogColorDensity.w < 0.0) && atmosphere_fog_sun_scatter_strength()>0.0 {
    var solar=vec3<f32>(1.0);
    if view_atmosphere_affects_height_fog(v) {
      let ground=vec3<f32>(0.0,v.atmosphere.originRadius.w+0.001,0.0);
      solar=atmosphere_solar_transmittance(v.atmosphere,ground,normalize(-v.lightDir),transmittance,filtering);
    }
    source+=atmosphere_fog_sun_scatter(world,solar);
  }
  return atmosphere_apply_fog(height_fog_lit(v,world,source,atmosphere_fog_lights()),depth,air);
}
fn atmosphere_apply_fog(sample:FogSample,depth:f32,air:AtmosphereTransport)->AtmosphereTransport {
  var fog=sample;
  // Fog.skyOpacity scales the fog opacity on background pixels only; 1 keeps
  // the physical distant fog, 0 leaves the sky exactly unfogged.
  if depth<=0.0 && v.fogSky.x<1.0 {
    let s=saturate(v.fogSky.x);
    fog=FogSample(fog.inscatter*s,1.0-(1.0-fog.transmittance)*s);
  }
  return AtmosphereTransport(fog.inscatter+fog.transmittance*air.luminance,fog.transmittance*air.transmittance);
}
fn transport(input:FullscreenOutput)->AtmosphereTransport {
  let surface=atmosphere_surface(input);
  var air=AtmosphereTransport(vec3<f32>(0.0),vec3<f32>(1.0));
  if surface.depth>0.0 {air=atmosphere_aerial_sample(v,surface.world,transmittance,multiple,luminance,extinction,filtering);}
  return atmosphere_combine(surface.world,surface.depth,air);
}
fn transport_packed(input:FullscreenOutput)->AtmosphereTransport {
  let surface=atmosphere_surface(input);
  var air=AtmosphereTransport(vec3<f32>(0.0),vec3<f32>(1.0));
  if surface.depth>0.0 {air=atmosphere_aerial_sample_packed_tables(v,surface.world,transmittance,multiple,packed,filtering);}
  return atmosphere_combine(surface.world,surface.depth,air);
}
#ifdef LIGHT_SHAFT_OCCLUSION
fn atmosphere_shaft_mask(uv: vec2<f32>) -> f32 {
  let occDims = max(vec2<f32>(textureDimensions(light_shaft_occlusion)), vec2<f32>(1.0));
  let occHalf = vec2<f32>(0.5) / occDims;
  let occUv = clamp(uv, occHalf, vec2<f32>(1.0) - occHalf);
  return textureSampleLevel(light_shaft_occlusion, filtering, occUv, 0.0).r;
}
#endif
fn atmosphere_inscatter_rgb(uv: vec2<f32>, radiance: vec3<f32>) -> vec3<f32> {
  let exposed = radiance * atmosphere_pre_exposure();
#ifdef LIGHT_SHAFT_OCCLUSION
  return clampLinearHdr(exposed * saturate(atmosphere_shaft_mask(uv)));
#else
  return clampLinearHdr(exposed);
#endif
}
fn aerial_result(uv:vec2<f32>, value:vec4<f32>)->vec4<f32> {
  return vec4<f32>(atmosphere_inscatter_rgb(uv,value.rgb),value.a);
}
// Two draws in one attachment pass implement RGB destination attenuation without
// a scene-color copy or optional dual-source blending. Coverage is preserved.
@fragment fn atmosphere_extinction_fs(input:FullscreenOutput)->@location(0) vec4<f32>{return vec4<f32>(transport(input).transmittance,1.0);}
@fragment fn atmosphere_inscatter_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  return aerial_result(input.uv, vec4<f32>(transport(input).luminance,0.0));
}
@fragment fn atmosphere_packed_extinction_fs(input:FullscreenOutput)->@location(0) vec4<f32>{return vec4<f32>(transport_packed(input).transmittance,1.0);}
@fragment fn atmosphere_packed_inscatter_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  return aerial_result(input.uv, vec4<f32>(transport_packed(input).luminance,0.0));
}

fn atmosphere_fast_composite(surface:AtmosphereSurface,air:AtmosphereTransport,uv:vec2<f32>)->vec4<f32> {
  return atmosphere_fast_result(atmosphere_combine(surface.world,surface.depth,air),uv);
}
fn atmosphere_height_composite(surface:AtmosphereSurface,air:AtmosphereTransport,uv:vec2<f32>)->vec4<f32> {
  if v.ssrQuality.z > 0.0 && distance(surface.world,v.cameraPos)>v.ssrQuality.z {
    return atmosphere_fast_result(air,uv);
  }
  let fog=height_fog_from_eye(v,surface.world,atmosphere_fog_source(),atmosphere_fog_lights());
  return atmosphere_fast_result(atmosphere_apply_fog(fog,surface.depth,air),uv);
}
fn atmosphere_fast_result(result:AtmosphereTransport,uv:vec2<f32>)->vec4<f32> {
  return aerial_result(uv,vec4<f32>(result.luminance,result.transmittance.r));
}
// The fast-height entries are admitted only for perspective views. Other
// projections need the per-pixel ray origin, including the orthographic near offset.
fn atmosphere_fast_air(surface:AtmosphereSurface,uv:vec2<f32>,origin:vec3<f32>)->AtmosphereTransport {
  var air=AtmosphereTransport(vec3<f32>(0.0),vec3<f32>(1.0));
  if surface.depth>0.0 {air=atmosphere_fast_aerial_sample(v,uv,surface.world-origin,luminance,filtering);}
  return air;
}
@fragment fn atmosphere_fast_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  let surface=atmosphere_surface(input);
  return atmosphere_fast_composite(surface,atmosphere_fast_air(surface,input.uv,atmosphere_view_ray(v,input.uv).origin),input.uv);
}
@fragment fn atmosphere_fast_height_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  let surface=atmosphere_surface(input);
  return atmosphere_height_composite(surface,atmosphere_fast_air(surface,input.uv,v.cameraPos),input.uv);
}
// Match clamp-to-edge on each 32x32 plane, including the first and last
// texel centers. Filtering across two adjacent planes is explicit.
fn atmosphere_fast_atlas_sample(lut:texture_2d<f32>, linearSampler:sampler, uvw:vec3<f32>, layers:f32)->vec4<f32> {
  let xy=clamp(uvw.xy,vec2<f32>(0.5/32.0),vec2<f32>(31.5/32.0));
  let z=clamp(uvw.z*layers-0.5,0.0,layers-1.0);
  let y=(floor(z)+xy.y)/layers;
  let a=textureSampleLevel(lut,linearSampler,vec2<f32>(xy.x,y),0.0);
  let w=fract(z);
  if w==0.0 {return a;}
  let b=textureSampleLevel(lut,linearSampler,vec2<f32>(xy.x,y+1.0/layers),0.0);
  return mix(a,b,w);
}
fn atmosphere_packed_fast_air(surface:AtmosphereSurface,uv:vec2<f32>,origin:vec3<f32>)->AtmosphereTransport {
  let empty=AtmosphereTransport(vec3<f32>(0.0),vec3<f32>(1.0));
  if surface.depth<=0.0 || !view_atmosphere_aerial_enabled(v) {return empty;}
  let layers=f32(view_atmosphere_fast_ap_depth(v));
  let point=atmosphere_fast_aerial_coordinate(v,uv,surface.world-origin,layers);
  if point.weight==0.0 {return empty;}
  return atmosphere_fast_finish(v,atmosphere_fast_atlas_sample(fastAtlas,filtering,point.uvw,layers),point.weight);
}
@fragment fn atmosphere_packed_fast_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  let surface=atmosphere_surface(input);
  return atmosphere_fast_composite(surface,atmosphere_packed_fast_air(surface,input.uv,atmosphere_view_ray(v,input.uv).origin),input.uv);
}
@fragment fn atmosphere_packed_fast_height_fs(input:FullscreenOutput)->@location(0) vec4<f32>{
  let surface=atmosphere_surface(input);
  return atmosphere_height_composite(surface,atmosphere_packed_fast_air(surface,input.uv,v.cameraPos),input.uv);
}

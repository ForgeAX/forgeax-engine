#define_import_path forgeax_atmosphere::luts_fragment
#import forgeax_view::common::{View, FullscreenOutput, fullscreen_triangle, view_atmosphere_fast_ap, view_atmosphere_fast_ap_samples, view_atmosphere_fast_ap_depth}
#import forgeax_atmosphere::table_kernels::{AtmosphereTableView, atmosphere_transmittance_texel, atmosphere_multiple_scattering_texel, atmosphere_sky_view_texel, atmosphere_aerial_texel, atmosphere_distant_sky_sample, atmosphere_pack_scalar}

@group(0) @binding(0) var<uniform> parameters: AtmosphereTableView;
@group(0) @binding(1) var transmittance: texture_2d<f32>;
@group(0) @binding(2) var multiple: texture_2d<f32>;
@group(0) @binding(3) var filtering: sampler;
@group(0) @binding(9) var<uniform> sphereDirections: array<vec4f, 64>;
@group(0) @binding(4) var distant: texture_2d<f32>;

@vertex
fn atmosphere_tables_vs(@builtin(vertex_index) i: u32) -> FullscreenOutput {
  return fullscreen_triangle(i);
}
@fragment
fn atmosphere_transmittance_fragment(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  return atmosphere_transmittance_texel(parameters.view.atmosphere, p.xy/vec2f(256,64));
}
@fragment
fn atmosphere_multiple_scattering_fragment(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  return atmosphere_multiple_scattering_texel(parameters.view.atmosphere, p.xy/32.0, transmittance, filtering);
}
@fragment
fn atmosphere_sky_view_fragment(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  return atmosphere_sky_view_texel(parameters, p.xy/vec2f(192,104), vec2f(192,104), transmittance, multiple, filtering);
}

@fragment
fn atmosphere_distant_sky_light_fragment()->@location(0) vec4<f32> {
  var light=vec3<f32>(0.0);
  for(var i=0u;i<64u;i+=1u){light+=atmosphere_distant_sky_sample(parameters,sphereDirections[i].xyz,transmittance,multiple,filtering);}
  return vec4f(light/64.0,0.0);
}
// The viewport covers only the disjoint footer. Its normalized interpolation
// addresses that local rectangle; builtin position would include its origin.
@fragment
fn atmosphere_packed_medium_fragment(input:FullscreenOutput)->@location(0) vec4<u32> {
  let point=vec2<u32>(input.uv*vec2<f32>(1024.0,18.0));let index=point.y*1024u+point.x;
  var value=vec4<f32>(0.0);
  if index<16384u {value=textureLoad(transmittance,vec2<i32>(i32(index%256u),i32(index/256u)),0);}
  else if index<17408u {let i=index-16384u;value=textureLoad(multiple,vec2<i32>(i32(i%32u),i32(i/32u)),0);}
  else if index==17408u {value=textureLoad(distant,vec2<i32>(0),0);}
  return bitcast<vec4<u32>>(value);
}
@fragment
fn atmosphere_packed_aerial_fragment(input:FullscreenOutput)->@location(0) vec4<u32> {
  let fast=view_atmosphere_fast_ap(parameters.view);
  let depth=select(32u,view_atmosphere_fast_ap_depth(parameters.view),fast);
  let point=vec2<u32>(input.uv*vec2<f32>(1024.0,f32(depth)));
  let id=vec3<u32>(point.x%32u,point.x/32u,point.y);
  let samples=select(64u,view_atmosphere_fast_ap_samples(parameters.view,id.z),fast);
  let ray=atmosphere_aerial_texel(parameters,id,vec3<u32>(32u,32u,depth),f32(samples),transmittance,multiple,filtering).combined;
  let extinction=select(ray.transmittance,vec3<f32>(dot(ray.transmittance,vec3<f32>(1.0/3.0))),fast);
  return vec4<u32>(pack2x16float(ray.luminance.rg),pack2x16float(vec2<f32>(ray.luminance.b,extinction.r)),pack2x16float(extinction.gb),0u);
}

// The fast volume stores one RGBA16F texel per sample. Stack complete XY
// planes so a bilinear read cannot interpolate across the old row boundaries.
@fragment
fn atmosphere_fast_atlas_fragment(input:FullscreenOutput)->@location(0) vec4<f32> {
  let layers=view_atmosphere_fast_ap_depth(parameters.view);
  let point=vec2<u32>(input.uv*vec2<f32>(32.0,32.0*f32(layers)));
  let id=vec3<u32>(point.x,point.y%32u,point.y/32u);
  let ray=atmosphere_aerial_texel(parameters,id,vec3<u32>(32u,32u,layers),f32(view_atmosphere_fast_ap_samples(parameters.view,id.z)),transmittance,multiple,filtering).combined;
  return vec4<f32>(ray.luminance,dot(ray.transmittance,vec3<f32>(1.0/3.0)));
}

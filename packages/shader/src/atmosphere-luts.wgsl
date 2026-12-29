#define_import_path forgeax_atmosphere::luts
#import forgeax_view::common::{View, FullscreenOutput, fullscreen_triangle, view_atmosphere_fast_ap, view_atmosphere_fast_ap_samples, view_atmosphere_fast_ap_depth}
#import forgeax_atmosphere::table_kernels::{AtmosphereTableView, atmosphere_transmittance_texel, atmosphere_multiple_scattering_texel, atmosphere_sky_view_texel, atmosphere_aerial_texel, atmosphere_distant_sky_sample, atmosphere_pack_scalar}
#import forgeax_atmosphere::optics::{AtmosphereScattering}

@group(0) @binding(0) var<uniform> parameters: AtmosphereTableView;
@group(0) @binding(1) var transmittance: texture_2d<f32>;
@group(0) @binding(2) var multiple: texture_2d<f32>;
@group(0) @binding(3) var filtering: sampler;
@group(0) @binding(9) var<uniform> sphereDirections: array<vec4f, 64>;

@group(0) @binding(4) var output2d: texture_storage_2d<rgba16float,write>;
@group(0) @binding(5) var output3d: texture_storage_3d<rgba16float,write>;
@group(0) @binding(6) var outputTransmittance: texture_storage_3d<rgba16float,write>;
@group(0) @binding(7) var outputSmall: texture_storage_2d<rgba8unorm,write>;

@compute @workgroup_size(8,8)
fn atmosphere_transmittance(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output2d);
  if any(id.xy >= size) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
  textureStore(output2d,vec2i(id.xy),atmosphere_transmittance_texel(parameters.view.atmosphere,uv));
}

@compute @workgroup_size(8,8)
fn atmosphere_transmittance_small(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(outputSmall);
  if any(id.xy >= size) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
  textureStore(outputSmall,vec2i(id.xy),atmosphere_transmittance_texel(parameters.view.atmosphere,uv));
}

@compute @workgroup_size(8,8)
fn atmosphere_multiple_scattering(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output2d);
  if any(id.xy >= size) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
  textureStore(output2d, vec2i(id.xy),
    atmosphere_multiple_scattering_texel(parameters.view.atmosphere, uv, transmittance, filtering));
}

@compute @workgroup_size(8,8)
fn atmosphere_sky_view(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output2d);
  if any(id.xy >= size) { return; }
  let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
  textureStore(output2d,vec2i(id.xy),
    atmosphere_sky_view_texel(parameters,uv,vec2f(size),transmittance,multiple,filtering));
}

@compute @workgroup_size(4,4,4)
fn atmosphere_aerial_perspective(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output3d);
  if any(id >= size) { return; }
  let ray = atmosphere_aerial_texel(parameters,id,size,64.0,transmittance,multiple,filtering).combined;
  textureStore(output3d,vec3i(id),atmosphere_pack_scalar(ray));
  textureStore(outputTransmittance,vec3i(id),vec4f(ray.transmittance,1.0));
}

@compute @workgroup_size(4,4,4)
fn atmosphere_aerial_perspective_fast(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output3d);
  if any(id >= size) { return; }
  let count = max(1.0, -parameters.view.atmosphereControl.x * f32(id.z+1u));
  let ray = atmosphere_aerial_texel(parameters,id,size,count,transmittance,multiple,filtering);
  textureStore(output3d,vec3i(id),atmosphere_pack_scalar(ray.combined));
}

@group(0) @binding(10) var rayOnly: texture_storage_3d<rgba16float,write>;
@group(0) @binding(11) var mieOnly: texture_storage_3d<rgba16float,write>;

// Both separated lookups use exactly the same sample locations as the combined
// volume. Only the material path that uses independent starts requests these stores.
fn atmosphere_store_split(id: vec3u, ray: AtmosphereScattering) {
  textureStore(output3d,vec3i(id),atmosphere_pack_scalar(ray.combined));
  textureStore(rayOnly,vec3i(id),atmosphere_pack_scalar(ray.ray));
  textureStore(mieOnly,vec3i(id),atmosphere_pack_scalar(ray.mie));
}

@compute @workgroup_size(4,4,4)
fn atmosphere_aerial_split(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output3d);
  if any(id >= size) { return; }
  let count = max(1.0, -parameters.view.atmosphereControl.x*f32(id.z+1u));
  atmosphere_store_split(id,atmosphere_aerial_texel(parameters,id,size,count,transmittance,multiple,filtering));
}

@compute @workgroup_size(4,4,4)
fn atmosphere_aerial_split_rgb(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output3d);
  if any(id >= size) { return; }
  let ray = atmosphere_aerial_texel(parameters,id,size,64.0,transmittance,multiple,filtering);
  atmosphere_store_split(id,ray);
  textureStore(outputTransmittance,vec3i(id),vec4f(ray.combined.transmittance,1.0));
}

var<workgroup> distantSamples: array<vec3f,64>;
@compute @workgroup_size(8,8)
fn atmosphere_distant_sky_light(@builtin(local_invocation_index) i:u32) {
  distantSamples[i] = atmosphere_distant_sky_sample(parameters,sphereDirections[i].xyz,
    transmittance,multiple,filtering);
  for (var step=32u; step>0u; step >>= 1u) {
    workgroupBarrier();
    if i < step { distantSamples[i] += distantSamples[i+step]; }
  }
  if i == 0u {
    textureStore(output2d, vec2i(0), vec4f(distantSamples[0]/64.0,0.0));
  }
}

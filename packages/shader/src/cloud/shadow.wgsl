#define_import_path forgeax_cloud::shadow

// VolumetricCloudCommon.ush: all consumers filter the encoded column before
// evaluating Beer transmittance, including maps residing in a surface atlas.
fn cloud_shadow_optical_depth(column: vec3f, receiverMeters: f32) -> f32 {
  return min(column.z, column.y*max(0.0, receiverMeters*0.001-column.x)*1000.0);
}

fn cloud_shadow_load_region(shadowMap: texture_2d<f32>, uv: vec2f, first: vec2i, size: vec2i) -> vec3f {
  let position = saturate(uv)*vec2f(size)-0.5;
  let base = first + vec2i(floor(position));
  let t = fract(position);
  let last = first+size-1;
  let a = textureLoad(shadowMap,clamp(base,first,last),0).xyz;
  let b = textureLoad(shadowMap,clamp(base+vec2i(1,0),first,last),0).xyz;
  let c = textureLoad(shadowMap,clamp(base+vec2i(0,1),first,last),0).xyz;
  let d = textureLoad(shadowMap,clamp(base+vec2i(1,1),first,last),0).xyz;
  return mix(mix(a,b,t.x),mix(c,d,t.x),t.y);
}

fn cloud_shadow_uv(offset: vec3f,right: vec3f,up: vec3f,widthMeters: f32) -> vec2f {
  return vec2f(dot(offset,right),dot(offset,up))/widthMeters + 0.5;
}

fn cloud_shadow_query_tau(shadowMap: texture_2d<f32>, uv: vec2f, depthMeters: f32, farMeters: f32) -> f32 {
  let column = cloud_shadow_load_region(shadowMap,uv,vec2i(0),vec2i(textureDimensions(shadowMap)));
  return cloud_shadow_optical_depth(column,clamp(depthMeters,0.0,farMeters));
}

fn cloud_shadow_visibility(shadowMap: texture_2d<f32>, position: vec3f, originFar: vec4f,
    right: vec3f, up: vec3f, width: f32, strength: f32) -> f32 {
  if strength <= 0.0 || width <= 0.0 { return 1.0; }
  let offset=position-originFar.xyz;
  let uv=cloud_shadow_uv(offset,right,up,width);
  let depth=dot(offset,-normalize(cross(right,up)));
  let tau=cloud_shadow_query_tau(shadowMap,uv,depth,originFar.w);
  return saturate(mix(1.0,exp(-tau),strength));
}

#ifdef CLOUD_AP_ONLY
// SkyAtmosphere.usf: sample the cloud depth after its material integration.
// The atmosphere light maps are independent of cloud self-shadow settings.
@group(0) @binding(4) var air_noise: texture_2d<f32>;
@group(0) @binding(1) var air_cloud: texture_2d<f32>;
@group(0) @binding(2) var air_depth: texture_2d<f32>;
@group(0) @binding(15) var secondaryShadow: texture_2d<f32>;
@group(0) @binding(17) var skyOcclusion: texture_2d<f32>;
@group(0) @binding(22) var cloud_multiple: texture_2d<f32>;

fn cloud_air_position(m: AtmosphereMedium, p: vec3f) -> vec3f {
  return (p - vec3f(0,m.originRadius.w,0) + m.originRadius.xyz) * 1000.0;
}
fn cloud_air_map(map: CloudMap, tex: texture_2d<f32>, position: vec3f) -> f32 {
  return cloud_shadow_visibility(tex, position, map.origin, map.right.xyz,
    map.up.xyz, map.right.w, map.up.w);
}
fn atmosphere_scene_visibility(m: AtmosphereMedium, p: vec3f) -> f32 {
  let position = cloud_air_position(m,p);
  var visibility = 1.0;
  if cloud_light.ap.w == 1.0 { visibility = cloud_opaque_shadow(position); }
#ifdef CLOUD_SHADOW_0
  visibility *= cloud_air_map(cloud_light.maps[0], cloud_map0, position);
#endif
  return visibility;
}
fn atmosphere_map_visibility(m: AtmosphereMedium, p: vec3f, tex: texture_2d<f32>, slot: u32) -> f32 {
  let position = cloud_air_position(m,p);
  if slot == 1u { return cloud_air_map(cloud_light.skyAO, tex, position); }
  var visibility = cloud_air_map(cloud_light.maps[1], tex, position);
  if cloud_light.ap.w == 2.0 { visibility *= cloud_opaque_shadow(position); }
  return visibility;
}

// The primary and closest color lanes share one depth witness (SkyAtmosphere.usf:958).
// Integrate the air once and apply the resulting transport to each lane separately.
fn cloud_integrate_air(ray: CloudRay, depth: f32,pixel:vec2u) -> vec4f {
  var offset=0.3;
  if cloud.jitter.w>0.0 { offset=cloud_scalar_noise(air_noise,pixel,u32(cloud.jitter.z)); }
  let m = cloud_light.medium;
  let start = max(m.geometry.z,cloud.exposure.w*0.001);
  let eye = atmosphere_observer(m,ray.origin);
  let top = atmosphere_sphere(eye,ray.direction,m.originRadius.w + m.geometry.x);
  if top.y <= 0.0 { return vec4f(0.0,0.0,0.0,1.0); }
  let origin = eye + ray.direction * (max(top.x,0.0) + start);
  let interval = atmosphere_interval(m,origin,ray.direction,depth);
  let params = cloud_light.ap;
  let count = mix(params.x,params.y,saturate((interval.y-interval.x)/params.z));
  let sun = cloud_light.suns[0];
  let second = cloud_light.suns[1];
  let factor = cloud_light.skyFactor.rgb;
  let air = atmosphere_integrate_lights(m,origin,ray.direction,depth,
    AtmosphereIncident(sun.direction.xyz,sun.outer.rgb * factor),
    AtmosphereIncident(second.direction.xyz,second.outer.rgb * factor),
    cloud_transmittance,cloud_multiple,cloud_linear,count,m.geometry.w,true,true,offset).combined;
  return vec4f(air.luminance,dot(air.transmittance,vec3f(1.0/3.0)));
}
fn cloud_apply_air(value: vec4f, air: vec4f, relative: vec3f) -> vec4f {
  if value.a > 0.999 { return CLOUD_CLEAR; }
  let radiance = value.rgb * cloud.exposure.y * air.a + (1.0-value.a) * air.rgb;
  var result = vec4f(radiance,value.a);
  if cloud.transport.y == 0.0 { result = cloud_fog_transport(relative,result); }
  return vec4f(result.rgb * cloud.exposure.x,value.a);
}
#else
#ifdef CLOUD_AP
#ifndef CLOUD_AP_SPLIT
#ifdef CLOUD_AP_PACKED
@group(0) @binding(17) var cloud_ap: texture_2d<u32>;
#else
@group(0) @binding(17) var cloud_ap: texture_3d<f32>;
#endif
#endif
#ifdef CLOUD_AP_SPLIT
@group(0) @binding(18) var cloud_ray_ap: texture_3d<f32>;
@group(0) @binding(19) var cloud_mie_ap: texture_3d<f32>;
#endif
#endif
#ifdef CLOUD_AP_NO_VOLUME
@group(0) @binding(22) var cloud_multiple: texture_2d<f32>;
#endif

// SkyAtmosphereCommon.ush, GetAerialPerspectiveLuminanceTransmittance.
fn cloud_ap_coord(uv: vec2f, depth: f32, start: f32, fade: f32, slices: f32) -> vec4f {
  let t = max(depth-start,0.0);
  let w = sqrt(t / 96.0);
  let n = w * slices;
  return vec4f(uv,w,saturate(2.0*n*n)*saturate(t*fade));
}
fn cloud_ap_weight(sample: vec4f, weight: f32) -> vec4f {
  return vec4f(sample.rgb*weight,1.0-weight*(1.0-sample.a));
}
fn cloud_ap_uv(relative: vec3f) -> vec2f {
#ifdef CLOUD_CAPTURE
  let dir = normalize(relative);
  let azimuth = atan2(dir.z,dir.x)/(2.0*ATMOSPHERE_PI);
  let uv = vec2f(select(azimuth,azimuth+1.0,azimuth<0.0),dir.y*0.5+0.5);
  return (uv * 32.0 + 0.5) / 33.0;
#else
  return cloud_screen_uv(cloud_fog.relativeToClip * vec4f(relative,1.0));
#endif
}
fn cloud_aerial_transport(relative: vec3f, packed: vec4f) -> vec4f {
  if cloud_light.ambient.w == 0.0 || all(relative == vec3f(0.0)) { return packed; }
  let depth = length(relative)*0.001;
  let m = cloud_light.medium;
  let start = m.geometry.z;
  var air = vec4f(0,0,0,1);
#ifdef CLOUD_AP_NO_VOLUME
  let origin = atmosphere_observer(m,cloud.camera.xyz);
  let dir = normalize(relative);
  let light0 = cloud_light.suns[0];
  let light1 = cloud_light.suns[1];
  let count = mix(cloud_light.ap.x,cloud_light.ap.y,saturate(depth/cloud_light.ap.z));
  let result = atmosphere_integrate_lights(m,origin+dir*start,dir,max(depth-start,0.0),
    AtmosphereIncident(light0.direction.xyz,light0.outer.xyz),
    AtmosphereIncident(light1.direction.xyz,light1.outer.xyz),
    cloud_transmittance,cloud_multiple,cloud_linear,count,m.geometry.w,true,true).combined;
  air = vec4f(result.luminance,dot(result.transmittance,vec3f(1.0/3.0)));
#else
#ifdef CLOUD_AP
  let uv = cloud_ap_uv(relative);
#ifdef CLOUD_AP_SPLIT
  let separate = cloud_light.separate;
  let slices = f32(textureDimensions(cloud_ray_ap).z);
  let cr = cloud_ap_coord(uv,depth,max(start,separate.x),separate.y,slices);
  let cm = cloud_ap_coord(uv,depth,max(start,separate.z),separate.w,slices);
  let ray = cloud_ap_weight(textureSampleLevel(cloud_ray_ap,cloud_linear,cr.xyz,0.0),cr.w);
  let mie = cloud_ap_weight(textureSampleLevel(cloud_mie_ap,cloud_linear,cm.xyz,0.0),cm.w);
  air = vec4f(ray.rgb+mie.rgb,ray.a*mie.a);
#else
#ifdef CLOUD_AP_PACKED
  let slices = textureDimensions(cloud_ap).y;
  let c = cloud_ap_coord(uv,depth,start,100000.0,f32(slices));
  air = cloud_ap_weight(atmosphere_fast_packed_sample(cloud_ap,c.xyz,slices),c.w);
#else
  let c = cloud_ap_coord(uv,depth,start,100000.0,f32(textureDimensions(cloud_ap).z));
  air = cloud_ap_weight(textureSampleLevel(cloud_ap,cloud_linear,c.xyz,0.0),c.w);
#endif
#endif
#endif
#endif
  return vec4f(air.rgb * (1.0-packed.a) + air.a * packed.rgb,packed.a);
}
#endif

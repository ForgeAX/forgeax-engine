#define_import_path forgeax_atmosphere::coordinates
#import forgeax_view::common::{View, AtmosphereMedium}
#import forgeax_atmosphere::optics::{ATMOSPHERE_PI, atmosphere_position}

struct AtmosphereRay { origin: vec3<f32>, direction: vec3<f32>, };
fn atmosphere_view_ray(v: View, uv: vec2<f32>) -> AtmosphereRay {
  return atmosphere_camera_ray(v.inverseViewProj, v.cameraPos, v.temporalProjection, uv);
}

// Pass only the ray inputs at full-screen call sites. A by-value View can
// materialize every uniform array per fragment on mobile GLSL backends.
fn atmosphere_camera_ray(inverseViewProj: mat4x4<f32>, cameraPos: vec3<f32>, temporalProjection: vec4<f32>, uv: vec2<f32>) -> AtmosphereRay {
  let ndc=vec2<f32>(uv.x*2.0-1.0,1.0-uv.y*2.0);
  let far4=inverseViewProj*vec4<f32>(ndc,0.0,1.0);
  if (temporalProjection.z > 0.5) {
    let near4=inverseViewProj*vec4<f32>(ndc,1.0,1.0);
    let near=near4.xyz/near4.w;
    let direction=normalize(far4.xyz-near*far4.w);
    return AtmosphereRay(near-direction*temporalProjection.x,direction);
  }
  // Perspective ray via homogeneous camera subtraction: avoids dividing by near4.w,
  // which crosses zero and flips sign under Lengyel oblique near-plane clipping
  // (PlanarReflection captures), while remaining exact at finite and infinite far planes.
  let direction=normalize(far4.xyz-cameraPos*far4.w);
  return AtmosphereRay(cameraPos,direction);
}
fn atmosphere_observer(m: AtmosphereMedium, worldPosition: vec3<f32>) -> vec3<f32> {
  let p=atmosphere_position(m,worldPosition);
  let radius=length(p);
  return select(vec3<f32>(0.0,m.originRadius.w+0.001,0.0),p/max(radius,0.0001)*max(radius,m.originRadius.w+0.001),radius>0.0001);
}
fn atmosphere_sky_basis(p: vec3<f32>, sun: vec3<f32>) -> mat3x3<f32> {
  let up=normalize(p);
  let projected=sun-up*dot(sun,up);
  var x=projected;
  if dot(x,x)<0.000001 { x=cross(select(vec3<f32>(0.0,1.0,0.0),vec3<f32>(1.0,0.0,0.0),abs(up.y)>0.9),up); }
  x=normalize(x);
  return mat3x3<f32>(x,up,cross(x,up));
}
fn atmosphere_horizon_angle(m: AtmosphereMedium, p: vec3<f32>) -> f32 {
  return 0.5*ATMOSPHERE_PI+acos(saturate(m.originRadius.w/length(p)));
}
// UE 5.9 SkyAtmosphere.usf:215-248 & SkyAtmosphereCommon.ush:195-225:
// Concentrate latitude texels quadratically at the horizon (v = 0.5) on both sides
// so grazing twilight/ocean horizons retain sub-degree precision, and clamp each
// hemisphere strictly within its own half-texel border so bilinear sampling never
// bleeds across the v = 0.5 planet-intersection cliff.
fn atmosphere_sky_direction(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let horizon=atmosphere_horizon_angle(m,p);
  var angle: f32;
  if uv.y<0.5 {
    let upper=1.0-2.0*uv.y;
    angle=horizon*(1.0-upper*upper);
  } else {
    let lower=2.0*uv.y-1.0;
    angle=horizon+(ATMOSPHERE_PI-horizon)*lower*lower;
  }
  let phi=(uv.x*2.0-1.0)*ATMOSPHERE_PI;
  return atmosphere_sky_basis(p,sun)*vec3<f32>(sin(angle)*cos(phi),cos(angle),sin(angle)*sin(phi));
}
fn atmosphere_sky_uv_sized(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>, direction: vec3<f32>, size: vec2<f32>) -> vec2<f32> {
  let local=transpose(atmosphere_sky_basis(p,sun))*direction;
  let angle=acos(clamp(local.y,-1.0,1.0));
  let horizon=atmosphere_horizon_angle(m,p);
  let halfTexelY=0.5/max(size.y,2.0);
  var y: f32;
  if angle<horizon {
    let v=0.5-0.5*sqrt(max(1.0-angle/max(horizon,0.0001),0.0));
    y=clamp(v,halfTexelY,0.5-halfTexelY);
  } else {
    let v=0.5+0.5*sqrt(max((angle-horizon)/max(ATMOSPHERE_PI-horizon,0.0001),0.0));
    y=clamp(v,0.5+halfTexelY,1.0-halfTexelY);
  }
  return vec2<f32>(atan2(local.z,local.x)/(2.0*ATMOSPHERE_PI)+0.5,y);
}
fn atmosphere_sky_uv(m: AtmosphereMedium, p: vec3<f32>, sun: vec3<f32>, direction: vec3<f32>) -> vec2<f32> {
  return atmosphere_sky_uv_sized(m,p,sun,direction,vec2<f32>(192.0,208.0));
}

// UE desktop SkyView gives latitude samples on each side of the horizon.
fn atmosphere_ue5_sky_direction(m: AtmosphereMedium, p: vec3f, sun: vec3f,
  texelUv: vec2f, size: vec2f) -> vec3f {
  let uv = saturate((texelUv - 0.5 / size) * size / (size - 1.0));
  let horizon = atmosphere_horizon_angle(m, p);
  let upper = 1.0 - 2.0 * uv.y;
  let lower = 2.0 * uv.y - 1.0;
  let angle = select(horizon * (1.0 - upper * upper),
    horizon + (ATMOSPHERE_PI - horizon) * lower * lower, uv.y >= 0.5);
  let azimuth = uv.x * 2.0 * ATMOSPHERE_PI;
  return atmosphere_sky_basis(p, sun) * vec3f(sin(angle) * cos(azimuth), cos(angle), sin(angle) * sin(azimuth));
}

fn atmosphere_ue5_sky_uv(m: AtmosphereMedium, p: vec3f, sun: vec3f,
  direction: vec3f, size: vec2f) -> vec2f {
  let local = transpose(atmosphere_sky_basis(p, sun)) * direction;
  let angle = acos(clamp(local.y, -1.0, 1.0));
  let horizon = atmosphere_horizon_angle(m, p);
  let halfTexelY = 0.5 / max(size.y, 2.0);
  let rawV = select(0.5 - 0.5 * sqrt(max(0.0, 1.0 - angle / horizon)),
    0.5 + 0.5 * sqrt(max(0.0, (angle - horizon) / max(ATMOSPHERE_PI - horizon, 1e-6))),
    angle >= horizon);
  let u = fract(atan2(local.z, local.x) / (2.0 * ATMOSPHERE_PI) + 1.0);
  let subU = (0.5 + u * (size.x - 1.0)) / size.x;
  let subV = (0.5 + rawV * (size.y - 1.0)) / size.y;
  let clampedV = select(
    clamp(subV, halfTexelY, 0.5 - halfTexelY),
    clamp(subV, 0.5 + halfTexelY, 1.0 - halfTexelY),
    angle >= horizon,
  );
  return vec2f(subU, clampedV);
}

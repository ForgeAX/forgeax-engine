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
  return select(vec3<f32>(0.0,m.originRadius.w+0.005,0.0),p/max(radius,0.0001)*max(radius,m.originRadius.w+0.005),radius>0.0001);
}

// UE ComputeViewData uses ViewForward for both SkyView LUT generation and lookup.
// Perspective clip W is forward depth. Projection jitter changes only the X/Y
// rows, so the W row keeps the camera axis even for off-center and oblique views.
// In orthographic reverse Z, inverse projection maps decreasing depth to forward.
fn atmosphere_sky_forward(worldViewProj: mat4x4f, inverseViewProj: mat4x4f,
  orthographic: bool, worldAxis: bool) -> vec3f {
  // SkyAtmosphereRendering.cpp fixes the capture basis to UE +X (also +X in
  // our X,Z,Y mapping). Fast perspective skies share this axis, not the capture origin.
  if worldAxis { return vec3f(1.0, 0.0, 0.0); }
  if orthographic { return normalize(-inverseViewProj[2].xyz); }
  return normalize(vec3f(worldViewProj[0].w, worldViewProj[1].w, worldViewProj[2].w));
}

// SkyAtmosphereCommonData.cpp, ComputeViewData. Forward, Up and UE Left
// are expressed in the right-handed, Y-up renderer coordinate system.
fn atmosphere_sky_basis(p: vec3f, forward: vec3f) -> mat3x3f {
  let up = normalize(p);
  if abs(dot(up,forward)) > 0.999 {
    let signY = select(-1.0,1.0,up.y >= 0.0);
    let a = -1.0 / (signY + up.y);
    let b = up.x * up.z * a;
    return mat3x3f(vec3f(1.0+signY*up.x*up.x*a, -signY*up.x, signY*b), up,
      vec3f(b, -up.z, signY + up.z*up.z*a));
  }
  let left = normalize(cross(up,forward));
  return mat3x3f(normalize(cross(left,up)), up, left);
}
fn atmosphere_horizon_angle(m: AtmosphereMedium, p: vec3f) -> f32 {
  let r = length(p);
  let horizon = sqrt(max(0.0, r*r - m.originRadius.w*m.originRadius.w));
  return ATMOSPHERE_PI - acos(clamp(horizon / r, -1.0, 1.0));
}
// UE desktop SkyView gives latitude samples on each side of the horizon.
fn atmosphere_sky_direction(m: AtmosphereMedium, p: vec3f, forward: vec3f,
  texelUv: vec2f, size: vec2f) -> vec3f {
  let uv = saturate((texelUv - 0.5 / size) * size / (size - 1.0));
  let horizon = atmosphere_horizon_angle(m, p);
  let upper = 1.0 - 2.0 * uv.y;
  let lower = 2.0 * uv.y - 1.0;
  let angle = select(horizon * (1.0 - upper * upper),
    horizon + (ATMOSPHERE_PI - horizon) * lower * lower, uv.y >= 0.5);
  let azimuth = uv.x * 2.0 * ATMOSPHERE_PI;
  return atmosphere_sky_basis(p, forward) * vec3f(sin(angle) * cos(azimuth), cos(angle), sin(angle) * sin(azimuth));
}

fn atmosphere_sky_uv_sized(m: AtmosphereMedium, p: vec3f, forward: vec3f,
  direction: vec3f, size: vec2f) -> vec2f {
  let local = transpose(atmosphere_sky_basis(p, forward)) * direction;
  return atmosphere_sky_uv_local(local, atmosphere_horizon_angle(m, p), size);
}

fn atmosphere_sky_uv_local(local: vec3f, horizon: f32, size: vec2f) -> vec2f {
  let angle = acos(clamp(local.y, -1.0, 1.0));
  let rawV = select(0.5 - 0.5 * sqrt(max(0.0, 1.0 - angle / horizon)),
    0.5 + 0.5 * sqrt(max(0.0, (angle - horizon) / max(ATMOSPHERE_PI - horizon, 1e-6))),
    angle >= horizon);
  let u = (atan2(-local.z, -local.x) + ATMOSPHERE_PI) / (2.0 * ATMOSPHERE_PI);
  return (vec2f(u, rawV) * size + 0.5) / (size + 1.0);
}

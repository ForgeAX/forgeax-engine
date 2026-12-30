#define_import_path forgeax_view::fog
#import forgeax_view::common::{View, view_atmosphere_aerial_enabled, view_atmosphere_affects_height_fog}
#import forgeax_view::atmosphere::{view_atmosphere, view_solar_transmittance, view_distant_sky_light}

struct FogViewParams {
  color: vec3<f32>, density: f32,
  heightFalloff: f32, maxOpacity: f32,
}
struct FogRay { origin: vec3<f32>, direction: vec3<f32>, distance: f32, }
// Fog between the camera and one surface: out = in * transmittance + inscatter.
struct FogSample { inscatter: vec3<f32>, transmittance: f32, }

// Analytical exponential height-fog optical depth integral (Wenzel 2006 / Beer-Lambert). Fog density and falloff
// arrive in metres with the log(2) factors already folded in. Only the
// negative side of the exponent is bounded. Tall upward rays still divide
// by their full height difference.
const FOG_LN2 = 0.6931471805599453;
fn fogHeightIntegral(t: f32) -> f32 {
  let falloff = max(-127.0 * FOG_LN2, t);
  if abs(falloff) <= 0.01 * FOG_LN2 { return 1.0 - 0.5 * falloff; }
  return (1.0 - exp2(-falloff / FOG_LN2)) / falloff;
}

fn height_fog_density(density: f32, exponent: f32) -> f32 {
  return density * exp2(clamp(exponent / FOG_LN2, -125.0, 126.0));
}

fn height_segment_depth(rho: f32, distance: f32, t: f32) -> f32 {
  return rho * fogHeightIntegral(t) * distance;
}

fn fogOpticalDepth(params: FogViewParams, ray: FogRay) -> f32 {
  let rho = height_fog_density(params.density, -params.heightFalloff * ray.origin.y);
  return height_segment_depth(rho, ray.distance, params.heightFalloff * ray.direction.y * ray.distance);
}

// Directional inscattering uses an independent start distance and is not capped
// by maxOpacity. Heights and distances are in metres throughout.
struct HeightFogLights {
  primary: vec4f,          // xyz = light0 direction toward sun, w = hasPrimary (1 or 0)
  ground: vec4f,           // xyz = light0 post-transmittance illuminance, w = heightFogContribution
  secondary: vec4f,        // xyz = light1 direction toward sun, w = exponent ([1e-6, 1000])
  secondaryGround: vec4f,  // xyz = light1 post-transmittance illuminance, w = directional start distance
  directionalColor: vec4f, // xyz = directionalInscatteringLuminance * Y(sunColor), w = unused
}

fn height_fog_directional(lights:HeightFogLights, ray:vec3f, sharedIntegral:f32, distance:f32) -> vec3f {
  let remaining = max(distance - lights.secondaryGround.w, 0.0);
  if remaining <= 0.0 { return vec3f(0.0); }
  let exponent = clamp(lights.secondary.w, 1e-6, 1000.0);
  let base = max(lights.directionalColor.rgb, vec3f(0.0));
  let skyScale = max(lights.ground.w, 0.0) / (4.0 * 3.141592653589793);
  var incident = vec3f(0.0);
  if lights.primary.w > 0.0 {
    let c0 = base + lights.ground.rgb * skyScale;
    let mu0 = saturate(dot(ray, lights.primary.xyz));
    if mu0 > 0.0 && any(c0 > vec3f(0.0)) {
      incident += c0 * pow(mu0, exponent);
    }
  }
  if any(lights.secondaryGround.rgb > vec3f(0.0)) {
    let c1 = base + lights.secondaryGround.rgb * skyScale;
    let mu1 = saturate(dot(ray, lights.secondary.xyz));
    if mu1 > 0.0 && any(c1 > vec3f(0.0)) {
      incident += c1 * pow(mu1, exponent);
    }
  }
  if all(incident == vec3f(0.0)) { return vec3f(0.0); }
  return incident * (1.0 - exp(-sharedIntegral * remaining));
}

fn height_fog_integrate(source:vec3f, maxOpacity:f32, sharedIntegral:f32, distance:f32,
    direction:vec3f, lights:HeightFogLights) -> FogSample {
  let transmittance = max(1.0-maxOpacity,exp(-sharedIntegral*distance));
  let direct = height_fog_directional(lights,direction,sharedIntegral,distance);
  return FogSample(source*(1.0-transmittance)+direct, transmittance);
}

// A perspective segment starting at the eye has one density per view.
// Offset 325 is private to atmosphere composition (not the shared scene View).
fn height_fog_from_eye(v: View, worldPos: vec3f, source:vec3f, lights:HeightFogLights) -> FogSample {
  let delta = worldPos - v.cameraPos;
  let distance = length(delta);
  if distance < 0.00001 { return FogSample(vec3f(0.0), 1.0); }
  let integral = v.ssrQuality.y * fogHeightIntegral(v.fogHeightOpacity.x * delta.y);
  return height_fog_integrate(source,v.fogHeightOpacity.y,integral,distance,delta/distance,lights);
}

// Three.js laws use camera view depth (Three's vFogDepth): clip w under a
// perspective projection, the camera-plane ray length under orthographic.
// The host signs the law into the existing lanes (view-ubo.ts):
//   linear: fogHeightOpacity.y = -maxOpacity, near = .x, far = fogColorDensity.w
//   exp2:   fogColorDensity.w = -density
fn three_fog_opacity(v: View, worldPos: vec3<f32>, rayLength: f32) -> f32 {
  var depth = rayLength;
  if v.temporalProjection.z < 0.5 && !view_fog_starts_at_mirror(v) {
    depth = (v.worldViewProj * vec4<f32>(worldPos, 1.0)).w;
  }
  if v.fogHeightOpacity.y < 0.0 {
    return -v.fogHeightOpacity.y * smoothstep(v.fogHeightOpacity.x, v.fogColorDensity.w, depth);
  }
  let scaled = v.fogColorDensity.w * depth;
  return v.fogHeightOpacity.y * (1.0 - exp(-scaled * scaled));
}

// A planar reflection capture renders from the mirrored eye under the
// mirror, but its pixels hold the light arriving at the mirror: the display
// view fogs the mirror surface itself (eye to mirror). The capture therefore
// fogs only the segment from the mirror to the surface, which lies on the
// real reflected ray, never the mirrored eye's path through the medium on
// the far side of the plane. The host flags the capture View
// (surfaceMipBias.w); its oblique near plane is the mirror (planar-view.ts).
fn view_fog_starts_at_mirror(v: View) -> bool { return v.surfaceMipBias.w > 0.5; }

// Where the segment from the mirrored eye to worldPos leaves the near plane.
// Reverse-Z: clip z = w on the near plane, z < w in front of it.
fn mirror_fog_origin(v: View, worldPos: vec3<f32>) -> vec3<f32> {
  let m = v.worldViewProj;
  let plane = vec4<f32>(m[0].w - m[0].z, m[1].w - m[1].z, m[2].w - m[2].z, m[3].w - m[3].z);
  let eye = dot(plane, vec4<f32>(v.cameraPos, 1.0));
  let surface = dot(plane, vec4<f32>(worldPos, 1.0));
  // The mirrored eye lies behind the plane (eye < 0) and a drawn surface in front.
  let t = saturate(eye / min(eye - surface, -1e-20));
  return mix(v.cameraPos, worldPos, t);
}

// Every fog consumer (the opaque fog pass and each translucent writer) samples
// the View fog lanes at its own world position, so a translucent surface is
// fogged at its depth rather than inheriting the surface behind it.
// Zero density or opacity yields the identity sample.
fn height_fog_with_start(
  v: View,
  worldPos: vec3f,
  source: vec3f,
  lights: HeightFogLights,
  startDistance: f32,
) -> FogSample {
  var origin = v.cameraPos;
  if v.temporalProjection.z > 0.5 {
    // Orthographic rays start on the camera plane along the view axis. Clip z
    // grows toward the camera under reversed-Z, so -grad(z) is forward.
    let forward = -normalize(vec3<f32>(v.worldViewProj[0].z, v.worldViewProj[1].z, v.worldViewProj[2].z));
    origin = worldPos - forward * dot(worldPos - v.cameraPos, forward);
  } else if view_fog_starts_at_mirror(v) {
    origin = mirror_fog_origin(v, worldPos);
  }
  let delta = worldPos - origin;
  let distance = length(delta);
  if distance < 0.00001 { return FogSample(vec3<f32>(0.0), 1.0); }
  var excludeDist = 0.0;
  if v.fogSky.z < 0.0 {
    let plane = -v.fogSky.z;
    let depth = select((v.worldViewProj * vec4<f32>(worldPos, 1.0)).w, distance, v.temporalProjection.z > 0.5);
    if depth <= plane { return FogSample(vec3<f32>(0.0), 1.0); }
    excludeDist = (plane / depth) * distance;
  }
  if v.fogHeightOpacity.y < 0.0 || v.fogColorDensity.w < 0.0 {
    let opacity = three_fog_opacity(v, worldPos, max(0.0, distance - excludeDist));
    return FogSample(source * opacity, 1.0 - opacity);
  }
  excludeDist = max(excludeDist, max(startDistance, 0.0));
  var segOrigin = origin;
  var segDelta = delta;
  var segDist = distance;
  if excludeDist > 0.0 {
    if distance <= excludeDist { return FogSample(vec3<f32>(0.0), 1.0); }
    let t = excludeDist / distance;
    segOrigin = origin + delta * t;
    segDelta = delta - delta * t;
    segDist = (1.0 - t) * distance;
  }
  let rho = height_fog_density(v.fogColorDensity.w, -v.fogHeightOpacity.x * segOrigin.y);
  let integral = rho * fogHeightIntegral(v.fogHeightOpacity.x * segDelta.y);
  return height_fog_integrate(source, v.fogHeightOpacity.y, integral, segDist, delta / distance, lights);
}

fn height_fog_lit(v: View, worldPos: vec3f, source: vec3f, lights: HeightFogLights) -> FogSample {
  return height_fog_with_start(v, worldPos, source, lights, 0.0);
}

fn height_fog_with_source(v: View, worldPos: vec3f, source:vec3f) -> FogSample {
  return height_fog_lit(v,worldPos,source,HeightFogLights());
}

fn height_fog(v:View, worldPos:vec3<f32>)->FogSample {
  if v.fogHeightOpacity.y==0.0 {return FogSample(vec3<f32>(0.0),1.0);}
  var source=v.fogColorDensity.xyz;
  if view_atmosphere_aerial_enabled(v) && view_atmosphere_affects_height_fog(v) {
    // A fixed source preserves the analytic height integral. Ground solar
    // extinction is sampled once, independent of the segment midpoint.
    source+=view_distant_sky_light(v);
    let ground=v.atmosphere.originRadius.xyz*1000.0+vec3<f32>(0.0,1.0,0.0);
    source+=view_solar_transmittance(v,ground)*v.lightColor/(4.0*3.14159265359);
  }
  return height_fog_with_source(v,worldPos,source);
}

struct AtmosphereFogSample { inscatter:vec3<f32>, transmittance:vec3<f32>, }
fn view_fog(v:View, position:vec3<f32>)->AtmosphereFogSample {
  let local=height_fog(v,position);
  let air=view_atmosphere(v,position);
  return AtmosphereFogSample(local.inscatter+local.transmittance*air.luminance,local.transmittance*air.transmittance);
}

// Ordinary Forward height fog carries only T. Its source color is constant
// across the view, so S = source * (1 - T) needs no extra varying. The host
// reserves fogSky.y for this admitted route; zero retains existing consumers.
// Full atmosphere keeps its separate RGB transport and never enters here.
fn vertex_height_fog(v: View, worldPos: vec3<f32>) -> f32 {
  if v.fogSky.y < 0.5 || v.fogHeightOpacity.y == 0.0 { return 1.0; }
  if v.temporalProjection.z > 0.5 {
    return height_fog_with_source(v, worldPos, v.fogColorDensity.xyz).transmittance;
  }
  let delta = worldPos - v.cameraPos;
  let distance = length(delta);
  if distance < 0.00001 { return 1.0; }
  if v.fogHeightOpacity.y < 0.0 || v.fogColorDensity.w < 0.0 {
    return 1.0 - three_fog_opacity(v, worldPos, distance);
  }
  let opticalDepth = height_segment_depth(v.fogSky.z,distance,v.fogHeightOpacity.x * delta.y);
  return max(1.0 - v.fogHeightOpacity.y,exp(-opticalDepth));
}

fn compose_material_fog(fog: AtmosphereFogSample, composition: u32,
  color: vec3<f32>, alpha: f32, backdrop: vec3<f32>, transmission: vec3<f32>) -> vec3<f32> {
  let coverage=select(1.0,alpha,composition==2u);
  let inscatter=select((vec3<f32>(1.0)-transmission)*fog.inscatter*coverage,vec3<f32>(0.0),composition==3u);
  // Backdrop already includes the camera-to-surface medium. Reconstruct the
  // local term without dividing by small T; same-ray / weak-refraction model.
  return (color-backdrop)*fog.transmittance+backdrop+inscatter;
}

// Shared material programs serve opaque and blended draws. Blended draws bind
// the View copy whose fogHeightOpacity.z names their blend composition, so this
// one call fogs a translucent writer at its own depth; opaque draws read the
// unfogged slot (z = 0) because the opaque fog pass already covers them.
//   1 straight alpha (src-alpha, one-minus-src-alpha): color * T + inscatter
//   2 premultiplied (one, one-minus-src-alpha):        color * T + inscatter * alpha
//   3 additive (dst one):                              color * T
fn translucent_fog_transmission(v:View, worldPos:vec3<f32>, color:vec3<f32>, alpha:f32, backdrop:vec3<f32>, transmission:vec3<f32>)->vec3<f32>{
  let composition=u32(v.fogHeightOpacity.z+0.5);
  if composition==0u && all(transmission==vec3<f32>(0.0)) {return color;}
  let fog=view_fog(v,worldPos);
  return compose_material_fog(fog,composition,color,alpha,backdrop,transmission);
}
fn translucent_fog(v: View, worldPos: vec3<f32>, color: vec3<f32>, alpha: f32) -> vec3<f32> {
  return translucent_fog_transmission(v,worldPos,color,alpha,vec3<f32>(0.0),vec3<f32>(0.0));
}

fn thin_sheet_fog(v: View, worldPos: vec3f, vertexT: f32) -> AtmosphereFogSample {
  if v.fogSky.y >= 0.5 {
    return AtmosphereFogSample(v.fogColorDensity.xyz * (1.0 - vertexT), vec3f(vertexT));
  }
  if v.fogHeightOpacity.z < 0.5 { return AtmosphereFogSample(vec3f(0.0), vec3f(1.0)); }
  return view_fog(v, worldPos);
}

fn forward_fog_transmission(v: View, worldPos: vec3<f32>, transmittance: f32,
  color: vec3<f32>, alpha: f32, backdrop: vec3<f32>, transmission: vec3<f32>) -> vec3<f32> {
  if v.fogSky.y < 0.5 {
    return translucent_fog_transmission(v,worldPos,color,alpha,backdrop,transmission);
  }
  return forward_vertex_fog_transmission(v,transmittance,color,alpha,backdrop,transmission);
}

fn forward_vertex_fog_transmission(v: View, transmittance: f32, color: vec3<f32>,
  alpha: f32, backdrop: vec3<f32>, transmission: vec3<f32>) -> vec3<f32> {
  // Slot zero is an ordinary opaque writer on this route. Blended copies
  // retain their existing straight / premultiplied / additive composition.
  let composition=max(1u,u32(v.fogHeightOpacity.z+0.5));
  let fog=AtmosphereFogSample(v.fogColorDensity.xyz * (1.0 - transmittance),vec3<f32>(transmittance));
  return compose_material_fog(fog,composition,color,alpha,backdrop,transmission);
}

fn forward_vertex_fog(v: View, transmittance: f32, color: vec3<f32>, alpha: f32) -> vec3<f32> {
  return forward_vertex_fog_transmission(v,transmittance,color,alpha,vec3<f32>(0.0),vec3<f32>(0.0));
}

// Opaque passes apply fog here only when the View selected vertex height fog.
fn opaque_vertex_fog(v: View, transmittance: f32, color: vec3<f32>, alpha: f32) -> vec3<f32> {
  if v.fogSky.y > 0.5 { return forward_vertex_fog(v, transmittance, color, alpha); }
  return color;
}

fn forward_fog(v: View, worldPos: vec3<f32>, transmittance: f32,
  color: vec3<f32>, alpha: f32) -> vec3<f32> {
  return forward_fog_transmission(v,worldPos,transmittance,color,alpha,vec3<f32>(0.0),vec3<f32>(0.0));
}

// Clip-space producers (GPU particles) project on the GPU and carry only NDC.
fn ndc_world(v: View, ndc: vec3<f32>) -> vec3<f32> {
  let world = v.inverseViewProj * vec4<f32>(ndc, 1.0);
  return world.xyz / world.w;
}

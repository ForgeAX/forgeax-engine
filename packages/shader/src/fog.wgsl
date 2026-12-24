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

fn fogHeightIntegral(t: f32) -> f32 {
  var integral = 1.0 - t * 0.5 + t * t / 6.0;
  if abs(t) >= 0.001 { integral = (1.0 - exp(-t)) / t; }
  return integral;
}

fn fogOpticalDepth(params: FogViewParams, ray: FogRay) -> f32 {
  let rho = params.density * exp(clamp(-params.heightFalloff * ray.origin.y, -60.0, 60.0));
  return height_segment_depth(rho, ray.distance, params.heightFalloff * ray.direction.y * ray.distance);
}

fn height_segment_depth(rho: f32, distance: f32, t: f32) -> f32 {
  return clamp(rho * distance * fogHeightIntegral(clamp(t, -60.0, 60.0)), 0.0, 80.0);
}

// A perspective segment starting at the eye has one density per view.
// Offset 325 is private to atmosphere composition (not the shared scene View).
fn height_fog_from_eye(v: View, worldPos: vec3<f32>, source:vec3<f32>) -> FogSample {
  let delta = worldPos - v.cameraPos;
  let distance = length(delta);
  if distance < 0.00001 { return FogSample(vec3<f32>(0.0), 1.0); }
  let depth = height_segment_depth(v.ssrQuality.y, distance, v.fogHeightOpacity.x * delta.y);
  return height_fog_sample(source, v.fogHeightOpacity.y, depth);
}

fn height_fog_sample(source: vec3<f32>, maxOpacity: f32, depth: f32) -> FogSample {
  let opacity = maxOpacity * (1.0 - exp(-depth));
  return FogSample(source * opacity, 1.0 - opacity);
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
fn height_fog_with_source(v: View, worldPos: vec3<f32>, source:vec3<f32>) -> FogSample {
  var origin = v.cameraPos;
  if v.temporalProjection.z > 0.5 {
    // Orthographic rays start on the camera plane along the view axis. Clip z
    // grows toward the camera under reversed-Z, so -grad(z) is forward.
    let forward = -normalize(vec3<f32>(v.worldViewProj[0].z, v.worldViewProj[1].z, v.worldViewProj[2].z));
    origin = worldPos - forward * dot(worldPos - v.cameraPos, forward);
  } else if view_fog_starts_at_mirror(v) {
    origin = mirror_fog_origin(v, worldPos);
  }
  if v.fogSky.z < 0.0 {
    let plane = -v.fogSky.z;
    let depth = select((v.worldViewProj * vec4<f32>(worldPos, 1.0)).w, length(worldPos - origin), v.temporalProjection.z > 0.5);
    if depth <= plane { return FogSample(vec3<f32>(0.0), 1.0); }
    origin += (worldPos - origin) * (plane / depth);
  }
  let delta = worldPos - origin;
  let distance = length(delta);
  if distance < 0.00001 { return FogSample(vec3<f32>(0.0), 1.0); }
  if v.fogHeightOpacity.y < 0.0 || v.fogColorDensity.w < 0.0 {
    let opacity = three_fog_opacity(v, worldPos, distance);
    return FogSample(source * opacity, 1.0 - opacity);
  }
  let params = FogViewParams(v.fogColorDensity.xyz, v.fogColorDensity.w,
    v.fogHeightOpacity.x, v.fogHeightOpacity.y);
  return height_fog_sample(source, params.maxOpacity, fogOpticalDepth(params, FogRay(origin, delta / distance, distance)));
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
  let t = clamp(v.fogHeightOpacity.x * delta.y, -60.0, 60.0);
  let opticalDepth = clamp(v.fogSky.z * distance * fogHeightIntegral(t), 0.0, 80.0);
  return 1.0 - v.fogHeightOpacity.y * (1.0 - exp(-opticalDepth));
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


struct AnalyticFogView {
  worldViewProj: mat4x4<f32>,
  lightDir: vec3<f32>,
  lightingChannels: u32,
  lightColor: vec3<f32>,
  viewportWidth: f32,
  cameraPos: vec3<f32>,
  viewportHeight: f32,
  lightViewProj_A: mat4x4<f32>,
  inverseViewProj: mat4x4<f32>,
  _pad_shadow_temporal: array<vec4<f32>, 42>,
  temporalProjection: vec4<f32>,
  _pad_post_proj: array<vec4<f32>, 13>,
  fogColorDensity: vec4<f32>,
  fogHeightOpacity: vec4<f32>,
  _pad_atmo: array<vec4<f32>, 7>,
  fogSky: vec4<f32>,
  // Dedicated fullscreen fog view tail (float offsets 324..327):
  // x = hasPrimary (1 or 0), y = directional exponent [1e-6, 1000], z = Fog.cutoffDistance in metres, w = frame PreExposure.
  fogScatterExposure: vec4<f32>,
  // float offsets 328..331: xyz = directionalInscatteringLuminance * Y(sunColor), w = unused.
  directionalColor: vec4<f32>,
  _pad_tail: array<vec4<f32>, 4>,
  // x = exponential height-fog startDistance in metres; w = fogStartsAtMirror.
  surfaceMipBias: vec4<f32>,
};

struct FullscreenOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

fn fullscreen_triangle(index: u32) -> FullscreenOutput {
  let x = select(-1.0, 3.0, index == 1u);
  let y = select(-1.0, 3.0, index == 2u);
  var out: FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

fn view_fog_starts_at_mirror(v: AnalyticFogView) -> bool {
  return v.surfaceMipBias.w > 0.5;
}

fn mirror_fog_origin(v: AnalyticFogView, worldPos: vec3<f32>) -> vec3<f32> {
  let m = v.worldViewProj;
  let plane = vec4<f32>(m[0].w - m[0].z, m[1].w - m[1].z, m[2].w - m[2].z, m[3].w - m[3].z);
  let eye = dot(plane, vec4<f32>(v.cameraPos, 1.0));
  let surface = dot(plane, vec4<f32>(worldPos, 1.0));
  let t = saturate(eye / min(eye - surface, -1e-20));
  return mix(v.cameraPos, worldPos, t);
}

fn three_fog_opacity(v: AnalyticFogView, worldPos: vec3<f32>, rayLength: f32) -> f32 {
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

fn height_fog_with_source(v: AnalyticFogView, worldPos: vec3<f32>, source: vec3<f32>) -> FogSample {
  var origin = v.cameraPos;
  if v.temporalProjection.z > 0.5 {
    let forward = -normalize(vec3<f32>(v.worldViewProj[0].z, v.worldViewProj[1].z, v.worldViewProj[2].z));
    origin = worldPos - forward * dot(worldPos - v.cameraPos, forward);
  } else if view_fog_starts_at_mirror(v) {
    origin = mirror_fog_origin(v, worldPos);
  }
  let delta = worldPos - origin;
  let distance = length(delta);
  if distance < 0.00001 {
    return FogSample(vec3<f32>(0.0), 1.0);
  }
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
  if v.fogScatterExposure.z > 0.0 && distance > v.fogScatterExposure.z { return FogSample(vec3f(0),1.0); }
  excludeDist = max(excludeDist, max(v.surfaceMipBias.x, 0.0));
  var segOrigin = origin;
  var segDelta = delta;
  var segDist = distance;
  if excludeDist > 0.0 {
    if distance <= excludeDist { return FogSample(vec3f(0.0), 1.0); }
    let t = excludeDist / distance;
    segOrigin = origin + delta * t;
    segDelta = delta - delta * t;
    segDist = (1.0 - t) * distance;
  }
  let density = height_fog_density(v.fogColorDensity.w,-v.fogHeightOpacity.x*segOrigin.y);
  let integral = density * fogHeightIntegral(v.fogHeightOpacity.x * segDelta.y);
  let lights = HeightFogLights(
    vec4f(-v.lightDir, v.fogScatterExposure.x),
    vec4f(0.0),
    vec4f(0.0, 0.0, 0.0, v.fogScatterExposure.y),
    vec4f(0.0, 0.0, 0.0, v.fogSky.w),
    vec4f(v.directionalColor.rgb, 0.0),
  );
  return height_fog_integrate(source,v.fogHeightOpacity.y,integral,segDist,delta / distance,lights);
}

fn height_fog(v: AnalyticFogView, worldPos: vec3<f32>) -> FogSample {
  if v.fogHeightOpacity.y == 0.0 {
    return FogSample(vec3<f32>(0.0), 1.0);
  }
  return height_fog_with_source(v, worldPos, v.fogColorDensity.xyz);
}

@group(0) @binding(0) var<uniform> fog_view: AnalyticFogView;
#ifdef LIGHT_SHAFT_OCCLUSION
@group(0) @binding(3) var light_shaft_occlusion: texture_2d<f32>;
@group(0) @binding(4) var light_shaft_occlusion_sampler: sampler;
#endif

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

fn fog_at_depth(position: vec2<f32>, size: vec2<u32>, depth: f32) -> vec4<f32> {
  if depth <= 0.0 {
    return vec4<f32>(0.0);
  }
  let uv = position / vec2<f32>(max(size, vec2<u32>(1u)));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let projected = fog_view.inverseViewProj * ndc;
  let inv_w = select(1.0 / projected.w, 0.0, abs(projected.w) < 1e-7);
  let fog = height_fog(fog_view, projected.xyz * inv_w);
  let preExposure = select(
    1.0,
    fog_view.fogScatterExposure.w,
    fog_view.fogScatterExposure.w > 0.0,
  );
#ifdef LIGHT_SHAFT_OCCLUSION
  let occDims = max(vec2<f32>(textureDimensions(light_shaft_occlusion)), vec2<f32>(1.0));
  let occHalf = vec2<f32>(0.5) / occDims;
  let occUv = clamp(uv, occHalf, vec2<f32>(1.0) - occHalf);
  let occ = saturate(textureSampleLevel(light_shaft_occlusion, light_shaft_occlusion_sampler, occUv, 0.0).r);
  return vec4<f32>(fog.inscatter * preExposure * occ, 1.0 - fog.transmittance);
#else
  return vec4<f32>(fog.inscatter * preExposure, 1.0 - fog.transmittance);
#endif
}

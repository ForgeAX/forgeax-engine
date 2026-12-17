#define_import_path forgeax_material::water_underwater
#ifndef WATER_UNDERWATER_KERNEL_PASS
#import forgeax_view::common::{view, view_atmosphere_light_direction}
#import forgeax_scene_temporal::{sceneTemporalDepthTexel, sceneTemporalRasterUv, sceneViewZ}
#import forgeax_material::water_waves::{waterBodyData, waterMaterialDrawData, waterBodyHeightDepth, waterBodyVelocity, waterBodyPhaseAtWorldPosition, evaluateWaterWavesForward}

@group(0) @binding(1) var underwaterSceneColor: texture_2d<f32>;
@group(0) @binding(2) var underwaterSceneDepth: texture_depth_2d;
struct UnderwaterSelection { surfaceYM: f32, immersionM: f32, blendWeight: f32, timeSeconds: f32 };
@group(0) @binding(3) var<uniform> underwaterSelection: UnderwaterSelection;

@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4<f32> {
  let uv = vec2<f32>(f32((vertex << 1u) & 2u), f32(vertex & 2u));
  return vec4<f32>(uv * 2.0 - vec2<f32>(1.0), 0.0, 1.0);
}
#endif

fn waterlineRampIntegral(edge: f32, width: f32) -> f32 {
  let ramp = clamp(edge, 0.0, width);
  return ramp * ramp / (2.0 * width) + max(edge - width, 0.0);
}

fn waterlineBandCoverage(deltaM: f32, radiusM: f32, hardness: f32, footprintM: f32) -> f32 {
  // The wet meniscus is a screen-space detail. Grazing rays on the virtual
  // near plane can project the authored world-space radius across the view.
  // Cap its projected support and integrate the authored profile over a pixel.
  let radius = clamp(radiusM / footprintM, 0.0, 1.5);
  let feather = max(radius * (1.0 - clamp(hardness, 0.0, 1.0)), 0.00001);
  let center = clamp(deltaM / footprintM, -2.0, 2.0);
  let left = clamp(center - 0.5, -radius, radius);
  let right = clamp(center + 0.5, -radius, radius);
  return clamp(
    waterlineRampIntegral(right + radius, feather) - waterlineRampIntegral(left + radius, feather) -
    waterlineRampIntegral(right - radius + feather, feather) +
    waterlineRampIntegral(left - radius + feather, feather),
    0.0, 1.0,
  );
}

#ifndef WATER_UNDERWATER_KERNEL_PASS
@fragment fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  let size = vec2<f32>(textureDimensions(underwaterSceneColor));
  let uv = position.xy / size;
  let rasterUv = sceneTemporalRasterUv(uv, view.worldViewProj, view.temporalCurrentViewProj);
  // The after-tonemap depth target uses the output lattice. Convert only the
  // reconstruction UV so it can use the shared raster inverse projection.
  let depthPixel = sceneTemporalDepthTexel(uv, textureDimensions(underwaterSceneDepth));
  let rawDepth = textureLoad(underwaterSceneDepth, depthPixel, 0);
  let h = view.inverseViewProj * vec4<f32>(rasterUv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), max(rawDepth, 0.00001), 1.0);
  let scenePosition = h.xyz / h.w;
  let viewRight = vec3<f32>(view.temporalCurrentViewProj[0].x, view.temporalCurrentViewProj[1].x, view.temporalCurrentViewProj[2].x);
  let viewUp = vec3<f32>(view.temporalCurrentViewProj[0].y, view.temporalCurrentViewProj[1].y, view.temporalCurrentViewProj[2].y);
  let orthographic = view.temporalProjection.z > 0.5;
  let viewForward = vec3<f32>(view.temporalCurrentViewProj[0].w, view.temporalCurrentViewProj[1].w, view.temporalCurrentViewProj[2].w);
  let cameraDirection = normalize(select(viewForward, -cross(viewRight, viewUp), orthographic));
  let toCamera = select(normalize(view.cameraPos - scenePosition), -cameraDirection, orthographic);
  let sceneDepthM = max(-sceneViewZ(view.worldViewProj * vec4<f32>(scenePosition, 1.0), view.temporalProjection), 0.0);
  let distanceM = min(sceneDepthM, material.underwaterMaximumDistanceM);
  let absorption = exp(-distanceM * material.underwaterAbsorptionPerM);
  let fog = exp(-distanceM * material.underwaterFogPerM);
  let g = material.underwaterPhaseG;
  let cosine = dot(view_atmosphere_light_direction(view), toCamera);
  let denominator = 1.0 + g * cosine;
  let phase = (1.0 - g * g) / (12.5663706144 * denominator * denominator);
  let scatter = phase * material.underwaterScatterColor + material.underwaterAmbientColor;
  let original = textureLoad(underwaterSceneColor, pixel, 0);
  let core = mix(scatter, original.rgb * absorption, fog);
  let perspectiveNearPoint = view.cameraPos - toCamera / max(abs(dot(toCamera, cameraDirection)), 0.00001) * material.underwaterNearPlaneM;
  let nearPoint = select(perspectiveNearPoint,
    scenePosition + cameraDirection * (material.underwaterNearPlaneM - sceneDepthM), orthographic);
  let bodyIndex = waterMaterialDrawData.bodyIndex;
  let body = waterBodyData[bodyIndex];
  let heightDepth = waterBodyHeightDepth(bodyIndex, nearPoint.xz, vec3<f32>(0.0));
  // Fullscreen white vertex color decodes to maximum flow at angle 2*pi.
  let vertexFlowAngle = 6.28318530718;
  let vertexFlow = vec2<f32>(cos(vertexFlowAngle), sin(vertexFlowAngle)) * material.maximumFlowVelocityMPerSec;
  let velocity = waterBodyVelocity(bodyIndex, nearPoint.xz, vertexFlow);
  let wavePhaseXZ = waterBodyPhaseAtWorldPosition(bodyIndex, nearPoint.xz);
  let wave = evaluateWaterWavesForward(bodyIndex, wavePhaseXZ, heightDepth.y, body.timeAndMask.x);
  let waveMask = 1.0 - clamp(length(velocity), 0.0, 1.0);
  let delta = heightDepth.x + wave.displacement.y * waveMask - nearPoint.y;
  let footprintM = max(fwidth(delta), 0.0000001);
  let wetWidthM = max(material.underwaterWetAlphaM, footprintM);
  let wet = clamp(0.5 + (delta + 0.5 * material.underwaterWetAlphaM) / wetWidthM, 0.0, 1.0);
  let underwater = mix(original.rgb, core, wet);
  // The graph transforms a view direction; translation never enters the band radius.
  let radiusM = material.underwaterWetRadiusM * length(cameraDirection.xz);
  let bandMask = waterlineBandCoverage(delta - material.underwaterWetLocationM, radiusM,
    material.underwaterWetHardness, footprintM);
  let bandPhase = clamp(-delta / material.underwaterBandWidthM + material.underwaterBandOffset, 0.0, 1.0);
  let bandColor = mix(material.underwaterBandColor * 0.5, material.underwaterBandColor * 2.0, bandPhase) * phase;
  let band = mix(underwater, bandColor, bandMask * material.underwaterBandOpacity);
  return vec4<f32>(mix(original.rgb, band, clamp(underwaterSelection.blendWeight, 0.0, 1.0)), original.a);
}
#endif
#ifdef WATER_UNDERWATER_KERNEL_PASS
const WATER_UNDERWATER_MAX_BODIES: u32 = 8u;
const WATER_UNDERWATER_MAX_WAVES: i32 = 4;

struct WaterUnderwaterKernelBody {
  // xy: boundsMinXZ, zw: boundsMaxXZ
  bounds_xz: vec4<f32>,
  // x: surface level y, y: wave amplitude, z: wave count, w: immersionDepthM
  surface: vec4<f32>,
  // xy: flow velocity in XZ (m/s)
  flow: vec4<f32>,
  // Two rows per wave: (direction x, z, amplitude m, wavenumber 1/m), (angular speed 1/s, 0, 0, 0)
  waves: array<vec4<f32>, 8>,
};

struct WaterUnderwaterKernelUniforms {
  inv_view_proj: mat4x4<f32>,
  // xyz: camera world pos, w: body count
  cam_water: vec4<f32>,
  // xyz: underwaterAbsorptionPerM, w: timeSeconds
  abs_time: vec4<f32>,
  // xyz: underwaterScatterColor, w: causticsIntensity
  scatter_caustics: vec4<f32>,
  // xyz: underwaterAmbientColor, w: underwaterFogPerM
  ambient_fog: vec4<f32>,
  // xyz: underwaterBandColor, w: blendWeight
  band_color_weight: vec4<f32>,
  // x: foamIntensity, y: underwaterPhaseG, z: underwaterMaximumDistanceM, w: meniscusBand
  wave_foam: vec4<f32>,
  // x: underwaterWetRadiusM, y: underwaterWetHardness, z: underwaterNearPlaneM, w: underwaterWetAlphaM
  wet_optics: vec4<f32>,
  // xyz: toward-sun dir, w: 0 = disabled, 1 = full, 2 = underwater/meniscus only (SLW handles above-water)
  sun_enabled: vec4<f32>,
  // Bodies in overlap order; a point belongs to the first body whose bounds contain it.
  bodies: array<WaterUnderwaterKernelBody, 8>,
};

struct WaterUnderwaterVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> WaterUnderwaterVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return WaterUnderwaterVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_water: WaterUnderwaterKernelUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
#ifdef WATER_UNDERWATER_MSAA_DEPTH
@group(0) @binding(2) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var t_depth: texture_depth_2d;
#endif

// Height of a body's surface above its level in the drawn surface's Gerstner phase convention.
fn eval_wave_height(body: i32, xz: vec2<f32>, t: f32) -> f32 {
  let count = min(i32(u_water.bodies[body].surface.z), WATER_UNDERWATER_MAX_WAVES);
  var height = 0.0;
  for (var i = 0; i < count; i += 1) {
    let a = u_water.bodies[body].waves[i * 2];
    let b = u_water.bodies[body].waves[i * 2 + 1];
    height += a.z * cos(dot(xz, a.xy) * a.w - b.x * t);
  }
  return height;
}

// A12 analytic wave-Hessian caustic focusing: inverse Jacobian determinant of the refracted ray map
// det(I + depth * (1 - 1/1.33) * H), where H is the height-field Hessian.
fn eval_wave_focus(body: i32, xz: vec2<f32>, t: f32, depth: f32) -> f32 {
  let count = min(i32(u_water.bodies[body].surface.z), WATER_UNDERWATER_MAX_WAVES);
  var hxx = 0.0;
  var hxz = 0.0;
  var hzz = 0.0;
  for (var i = 0; i < count; i += 1) {
    let a = u_water.bodies[body].waves[i * 2];
    let b = u_water.bodies[body].waves[i * 2 + 1];
    let curve = -a.z * a.w * a.w * cos(dot(xz, a.xy) * a.w - b.x * t);
    hxx += curve * a.x * a.x;
    hxz += curve * a.x * a.y;
    hzz += curve * a.y * a.y;
  }
  let e = depth * 0.2481203;
  let area = (1.0 + e * hxx) * (1.0 + e * hzz) - e * e * hxz * hxz;
  return 1.0 / max(abs(area), 0.25);
}

fn water_body_at(xz: vec2<f32>) -> i32 {
  let count = min(i32(u_water.cam_water.w), i32(WATER_UNDERWATER_MAX_BODIES));
  for (var i = 0; i < count; i += 1) {
    let bounds = u_water.bodies[i].bounds_xz;
    if (xz.x >= bounds.x && xz.x <= bounds.z && xz.y >= bounds.y && xz.y <= bounds.w) {
      return i;
    }
  }
  return -1;
}

fn eval_caustics(body: i32, world_pos: vec3<f32>, depth_below: f32, sun_dir: vec3<f32>, t: f32) -> f32 {
  let sun_xz = sun_dir.xz / max(abs(sun_dir.y), 0.25);
  let surface_xz = world_pos.xz + sun_xz * depth_below;
  let drifted = surface_xz - u_water.bodies[body].flow.xy * t;
  let p = drifted * 1.45;
  let c1 = sin(p.x * 3.1 + sin(p.y * 2.7 + t * 1.6) + t * 1.3) * cos(p.y * 3.3 - cos(p.x * 2.3 - t * 1.4));
  let q = drifted * 2.35 + vec2<f32>(1.7, -2.3);
  let c2 = sin(q.x * 2.9 - sin(q.y * 3.2 - t * 1.9)) * cos(q.y * 2.6 + cos(q.x * 2.8 + t * 1.5));
  let focus = eval_wave_focus(body, surface_xz, t, depth_below);
  return pow(clamp((c1 + c2) * 0.5 + 0.5, 0.0, 1.0), 3.0) * focus;
}

fn reconstruct_world_safe(uv: vec2<f32>, raw_depth: f32) -> vec4<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, max(raw_depth, 0.00001), 1.0);
  let world_h = u_water.inv_view_proj * ndc;
  let inv_w = select(0.0, 1.0 / world_h.w, abs(world_h.w) > 1e-7);
  let wp_raw = world_h.xyz * inv_w;
  let valid = raw_depth > 0.0 && abs(world_h.w) > 1e-7 && all(wp_raw == wp_raw) && all(abs(wp_raw) < vec3<f32>(1.0e7));
  return vec4<f32>(select(u_water.cam_water.xyz, wp_raw, valid), select(0.0, 1.0, valid));
}

@fragment
fn fs_main(in: WaterUnderwaterVsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let c_coord = clamp(vec2<i32>(in.uv * vec2<f32>(c_dims)), vec2<i32>(0), max(c_dims - vec2<i32>(1), vec2<i32>(0)));
  let base_col = textureLoad(t_color, c_coord, 0);
  if (u_water.sun_enabled.w < 0.5 || u_water.cam_water.w < 0.5) {
    return base_col;
  }

#ifdef WATER_UNDERWATER_MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let d_coord = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), max(d_dims - vec2<i32>(1), vec2<i32>(0)));
  let raw_d = textureLoad(t_depth, d_coord, 0);

  let rec = reconstruct_world_safe(in.uv, raw_d);
  let is_sky = rec.w < 0.5;
  let wp = rec.xyz;

  let t = u_water.abs_time.w;
  let cam_pos = u_water.cam_water.xyz;
  let cam_body = water_body_at(cam_pos.xz);
  let cam_in_bounds = cam_body >= 0;
  let cam_surface = u_water.bodies[max(cam_body, 0)].surface;
  let cam_surface_y = cam_surface.x + eval_wave_height(max(cam_body, 0), cam_pos.xz, t);
  let point_body = water_body_at(wp.xz);
  let inside_bounds = point_body >= 0;
  let medium_body = max(select(point_body, cam_body, point_body < 0), 0);
  let surface = u_water.bodies[medium_body].surface;
  let wave_amp = surface.y;
  let local_surface_y = surface.x + eval_wave_height(medium_body, wp.xz, t);

  let blend_weight = clamp(u_water.band_color_weight.w, 0.0, 1.0);
  var col = base_col.rgb;
  let cam_underwater = cam_in_bounds && (cam_pos.y < cam_surface_y);

  let meniscus_half = max(u_water.wave_foam.w, 0.001);
  let meniscus_dist = abs(cam_pos.y - cam_surface_y);
  let meniscus_uv_y = clamp(0.5 + (cam_pos.y - cam_surface_y) / max(meniscus_half * 2.0, 0.02), 0.0, 1.0);
  if (cam_in_bounds && meniscus_dist < meniscus_half) {
    let footprint = max(fwidth(in.uv.y), 1.0 / max(f32(c_dims.y), 1.0));
    let wet_radius = max(u_water.wet_optics.x, 0.001);
    let wet_hardness = clamp(u_water.wet_optics.y, 0.0, 1.0);
    let band_cov = waterlineBandCoverage(in.uv.y - meniscus_uv_y, wet_radius, wet_hardness, footprint);
    let band_gauss = exp(-pow((in.uv.y - meniscus_uv_y) * 28.0, 2.0));
    let band = max(band_gauss, band_cov * 0.65);
    col = mix(col, u_water.band_color_weight.rgb, band * 0.45 * blend_weight);
  }

  if (cam_underwater) {
    let max_dist = max(u_water.wave_foam.z, 1.0);
    let ray_dist = select(min(length(wp - cam_pos), max_dist), min(45.0, max_dist), is_sky);
    let absorption = max(u_water.abs_time.xyz, vec3<f32>(0.01));
    let trans = exp(-absorption * ray_dist);
    let to_cam = select(normalize(cam_pos - wp), vec3<f32>(0.0, 1.0, 0.0), is_sky || ray_dist < 1e-4);
    let g = clamp(u_water.wave_foam.y, -0.95, 0.95);
    let phase_den = 1.0 + g * dot(u_water.sun_enabled.xyz, to_cam);
    let phase = (1.0 - g * g) / (12.5663706144 * max(phase_den * phase_den, 1e-6));
    let scatter_rad = phase * u_water.scatter_caustics.rgb + u_water.ambient_fog.rgb;
    if (!is_sky && wp.y < local_surface_y && u_water.scatter_caustics.w > 0.001) {
      let depth_below = max(local_surface_y - wp.y, 0.0);
      let caustics = eval_caustics(medium_body, wp, depth_below, u_water.sun_enabled.xyz, t);
      let c_atten = exp(-depth_below * 0.14) * u_water.scatter_caustics.w;
      col = col + vec3<f32>(0.65, 0.92, 1.0) * caustics * c_atten;
    }
    let fog_per_m = max(u_water.ambient_fog.w, 0.0);
    let core = select(
      col * trans + scatter_rad * (vec3<f32>(1.0) - trans),
      mix(scatter_rad, col * trans, exp(-ray_dist * fog_per_m)),
      fog_per_m > 1e-5,
    );
    col = mix(base_col.rgb, core, blend_weight);
    return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
  }

  if (!is_sky && inside_bounds && u_water.sun_enabled.w < 1.5) {
    let sub_depth = local_surface_y - wp.y;
    if (sub_depth > 0.0 && sub_depth < 18.0) {
      let trans = exp(-max(u_water.abs_time.xyz, vec3<f32>(0.01)) * sub_depth * 0.65);
      if (u_water.scatter_caustics.w > 0.001) {
        let caustics = eval_caustics(medium_body, wp, sub_depth, u_water.sun_enabled.xyz, t);
        let c_atten = exp(-sub_depth * 0.25) * u_water.scatter_caustics.w * 0.55;
        col = col + vec3<f32>(0.6, 0.9, 1.0) * caustics * c_atten;
      }
      col = mix(u_water.ambient_fog.rgb, col, trans);
    }
    if (u_water.wave_foam.x > 0.001) {
      let shore = 1.0 - smoothstep(0.0, 0.35 + wave_amp * 0.8, abs(sub_depth));
      let foam_noise = 0.5 + 0.5 * sin(wp.x * 6.5 + t * 2.2) * cos(wp.z * 6.1 - t * 1.8);
      let foam_w = clamp(shore * (0.45 + 0.55 * foam_noise) * u_water.wave_foam.x, 0.0, 0.85);
      col = mix(col, vec3<f32>(0.92, 0.96, 0.98), foam_w);
    }
  }

  return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
}
#endif

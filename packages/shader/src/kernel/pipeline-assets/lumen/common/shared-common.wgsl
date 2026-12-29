
const PI: f32 = 3.141592654;
const RC_INVALID_PROBE_INDEX: u32 = 0xffffffffu;
const RC_USED_PROBE_INDEX: u32 = 0xfffffffeu;
const RC_FRAME_NEVER_TRACED: u32 = 0u;
const RC_REPROJECTION_RADIUS_SCALE: f32 = 1.5;
const RC_SQRT3: f32 = 1.73205081;
const SCENE_VELOCITY_BIAS: f32 = 32767.0 / 65535.0;
const SCENE_VELOCITY_SCALE: f32 = 0.2495;
const SCENE_VELOCITY_INVALID_MOTION: u32 = 0xffffffffu;
const SCENE_VELOCITY_INVALID_DEPTH: u32 = 0xffffffffu;
const SCENE_VELOCITY_FLAG_MASK: u32 = 0xc0000000u;
const SCENE_VELOCITY_DEPTH_MASK: u32 = 0x3ffffff0u;
const LUMEN_SM_DEFAULT_LIT: u32 = 1u;
const LUMEN_SM_SUBSURFACE: u32 = 2u;
const LUMEN_SM_PREINTEGRATED_SKIN: u32 = 3u;
const LUMEN_SM_CLEAR_COAT: u32 = 4u;
const LUMEN_SM_SUBSURFACE_PROFILE: u32 = 5u;
const LUMEN_SM_TWO_SIDED_FOLIAGE: u32 = 6u;
// UE 5.9.0 LumenScreenSpaceBentNormal.cpp:58 GLumenMaxShortRangeAOMultibounceAlbedo = 0.5.
const LUMEN_MAX_AO_MULTIBOUNCE_ALBEDO: f32 = 0.5;
const SCENE_RT_TEX_TABLE_SIZE: u32 = 4096u;
const RT_MAT_FLAG_DOUBLE_SIDED: u32 = 1u << 0u;
const RT_MAT_FLAG_ALPHA_MASKED: u32 = 1u << 1u;
const RT_MAT_FLAG_HAS_NORMAL_MAP: u32 = 1u << 2u;
const RT_MAT_FLAG_UNLIT: u32 = 1u << 3u;
const RT_MAT_FLAG_FLIP_Y_BASE: u32 = 1u << 4u;
const RT_MAT_FLAG_TWO_SIDED_FOLIAGE: u32 = 1u << 5u;
const RT_MAT_FLAG_HAS_ALPHA_TEX: u32 = 1u << 6u;
const RT_MAT_FLAG_CUSTOM_SURFACE: u32 = 1u << 7u;
const RT_MAT_FLAG_USE_VERTEX_COLOR: u32 = 1u << 20u;
// UE 5.9 RayTracingDefinitions.h aligned TLAS visibility masks:
//   0x01 = OPAQUE, 0x02 = MASKED, 0x04 = TRANSPARENT, 0x08 = OPAQUE_SHADOW (castShadow != false).
const RT_MASK_OPAQUE_GI: u32 = 0x03u;
const RT_MASK_OPAQUE_REFLECTION: u32 = 0x03u;
const RT_MASK_OPAQUE_SHADOW: u32 = 0x08u;
const LUMEN_REFL_FLAG_RC_REFL: u32 = 1u << 0u;
const LUMEN_REFL_FLAG_SECONDARY: u32 = 1u << 1u;
const LUMEN_REFL_FLAG_SKIP_DENOISE: u32 = 1u << 2u;
const LUMEN_REFL_FLAG_STOCHASTIC_INTERPOLATION: u32 = 1u << 3u;
const LUMEN_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT: u32 = 1u << 4u;
const LUMEN_REFL_FLAG_DISTANT_SCREEN_TRACES: u32 = 1u << 5u;
const LUMEN_REFL_FLAG_USE_FULL_RES_HZB: u32 = 1u << 6u;

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct SceneRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};

fn lumen_safe_normalize(v: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
  let len2 = dot(v, v);
  if (len2 > 1e-12 && len2 <= 1e30) {
    return v * inverseSqrt(len2);
  }
  return fallback;
}

fn lumen_sanitize_f32(v: f32, lo: f32, hi: f32, fallback: f32) -> f32 {
  let ok = (v >= -1e30) && (v <= 1e30);
  let safe = select(fallback, v, ok);
  return select(fallback, clamp(safe, lo, hi), ok);
}

fn lumen_sanitize_rgb(v: vec3<f32>) -> vec3<f32> {
  let ok = (v >= vec3<f32>(-1e30)) & (v <= vec3<f32>(1e30));
  let finite = select(vec3<f32>(0.0), v, ok);
  return clamp(finite, vec3<f32>(0.0), vec3<f32>(65000.0));
}

fn lumen_sanitize_signed_rgb(v: vec3<f32>) -> vec3<f32> {
  let ok = (v >= vec3<f32>(-1e30)) & (v <= vec3<f32>(1e30));
  let finite = select(vec3<f32>(0.0), v, ok);
  return clamp(finite, vec3<f32>(-65000.0), vec3<f32>(65000.0));
}

fn oct_unpack_snorm2x16(packed: u32) -> vec3<f32> {
  let e = unpack2x16snorm(packed);
  var n = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  return lumen_safe_normalize(n, vec3<f32>(0.0, 1.0, 0.0));
}

struct LumenUniforms {
  view_proj: mat4x4<f32>,          // 0..64    (jittered curr VP matching GBuffer/HZB)
  inv_view_proj: mat4x4<f32>,      // 64..128  (inv jittered curr VP)
  prev_view_proj: mat4x4<f32>,     // 128..192 (prev unjittered VP)
  inv_view: mat4x4<f32>,           // 192..256
  cam_pos_maxdist: vec4<f32>,      // 256..272: xyz = camPos, w = maxRayDistance
  sun_dir_intensity: vec4<f32>,    // 272..288: xyz = toward-sun dir (normalized), w = intensity
  sun_color_bounce: vec4<f32>,     // 288..304: rgb = sun linear color, w = bounceFill
  sky_color_intensity: vec4<f32>,  // 304..320: rgb = sky linear color, w = sky intensity
  screen_frame: vec4<f32>,         // 320..336: x = renderW, y = renderH, z = frameIdx, w = normalMode
  gi_params: vec4<f32>,            // 336..352: x = giIntensity, y = raysPerProbe, z = modeCode (0=off,1=field,2=probe), w = temporalAlpha
  refl_params: vec4<f32>,          // 352..368: x = reflIntensity, y = maxRoughness, z = reflEnabled, w = historyValid
  probe_grid: vec4<f32>,           // 368..384: x = probeGridW, y = probeGridH, z = hwrtEnabled, w = aoRadius
  rc_origin0: vec4<f32>,           // 384..400: x=probeAtlasH, y=maxAdaptiveProbes, z=maxSpHwrtRays, w=localFastUpdateAmount
  rc_origin1: vec4<f32>,           // 400..416: xyz = level1 origin cell (f32), w = level1 cellSpacing
  rc_prev_origin0: vec4<f32>,      // 416..432: env_rotation quaternion (x, y, z, w)
  rc_prev_origin1: vec4<f32>,      // 432..448: x = envIntensity, y = envSpecMaxMip, z = envFlags, w = aoIntensity
  prev_cam_pos: vec4<f32>,         // 448..464: xyz = previous frame camera position, w = lightingMode
  clip_to_prev_clip: mat4x4<f32>,  // 464..528: unjittered prevUnjitVP * inv(currUnjitVP) (UE View.ClipToPrevClip)
  pre_exposure: vec4<f32>,         // 528..544: x = preExposure, y = oneOverPreExposure, z = prevPreExposureCorrection, w = globalLightingJustChanged (0/1)
  solar_transmittance: vec4<f32>,  // 544..560: rgb = ground solar transmittance, w = atmosphere sun light index (-1 if none)
  local_dirty_sphere: vec4<f32>,   // 560..576: xyz = active local-light dirty sphere center, w = radius (<= 0 when inactive)
  far_field0: vec4<f32>,           // 576..592: x = farFieldEnabled, y = occlusionOnly, z = maxTraceDistance (10000m), w = bias (5m)
  far_field1: vec4<f32>,           // 592..608: x = nearFieldSceneRadius (300m), y = ditherScale (2m), z = activeLightCount, w = oneOverCachedLightingPreExposure
  prev_inv_view_proj: mat4x4<f32>, // 608..672: inv prev unjittered VP (3D velocity reprojection)
  fog_params0: vec4<f32>,          // 672..688: rgb = fogColor (+ skyAtmosphere height-fog contrib), w = mode (0=none,1=exp,2=exp2,3=linear)
  fog_params1: vec4<f32>,          // 688..704: x = density * pvtShift, y = heightFalloff, z = near, w = far
  fog_params2: vec4<f32>,          // 704..720: x = maxOpacity, y = skyOpacity, z = sampleHeightFog (r.Lumen.HeightFog), w = sampleHeightFogOnGI
  atmo_aerial: array<vec4<f32>, 7>,// 720..832: authoritative packAtmosphereAerialUniform layout (matches ViewUniform.atmo_aerial)
  refl_extra: vec4<f32>,           // 832..848: x = reflDownsampleFactor (1=full, 2=half), y = maxReflRays, z = reflMaxRoughnessForFoliage, w = reflFlags (bit0=rcRefl, bit1=secondary, bit2=skipDenoise, bit3=stochasticInterpolation, bit4=sampleSceneColorAtHit, bit5=distantScreenTraces, bit6=useFullResHzb)
  sp_scalability: vec4<f32>,       // 848..864: x = spDownsampleFactor (8/16/32), y = spTracingOctRes (8/16), z = spNumAdaptiveProbes (4/8/16), w = spIrradianceFormat (0=SH3, 1=Oct6x6+2)
  ao_scalability: vec4<f32>,       // 864..880: x = shortRangeAoDownsampleFactor (1/2), y = shortRangeAoSliceCount (1/2), z = shortRangeAoBentNormal (0/1), w = hzbMipCount
  cloud_shadow_origin: vec4<f32>,  // 880..896: xyz = light-plane origin (translated world), w = extentMeters
  cloud_shadow_dir: vec4<f32>,     // 896..912: xyz = unit directionToLight, w = depthMeters
  cloud_shadow_right: vec4<f32>,   // 912..928: xyz = right axis, w = strength (<= 0 disables cloud shadow)
  cloud_shadow_up: vec4<f32>,      // 928..944: xyz = up axis, w = reserved (0)
};

fn lumen_has_backface_diffuse(shading_model: u32) -> bool {
  return shading_model == LUMEN_SM_TWO_SIDED_FOLIAGE;
}

// UE 5.9.0 LumenMaterial.ush:792-841: TwoSidedFoliage and Subsurface require spherical visibility.
fn lumen_has_spherical_visibility(shading_model: u32) -> bool {
  return shading_model == LUMEN_SM_TWO_SIDED_FOLIAGE || shading_model == LUMEN_SM_SUBSURFACE;
}

fn lumen_pre_exposure(u: LumenUniforms) -> f32 {
  return select(1.0, u.pre_exposure.x, u.pre_exposure.x > 0.0);
}

fn lumen_prev_pre_exp_corr(u: LumenUniforms) -> f32 {
  return select(1.0, u.pre_exposure.z, u.pre_exposure.z > 0.0);
}

// UE 5.9.0 Quantization.ush:14-23 stochastic FP16 mantissa rounding (eliminates systematic truncation bias in rgba16float).
fn lumen_quantize_fp16(c: vec3<f32>, rnd: f32) -> vec3<f32> {
  let safe = lumen_sanitize_rgb(c);
  let u = bitcast<vec3<u32>>(safe);
  let frac = vec3<u32>(u32(clamp(rnd, 0.0, 0.999) * 8192.0));
  return bitcast<vec3<f32>>((u + frac) & vec3<u32>(0xffffe000u));
}

// 256-byte Sparse Indirection 4-Clipmap Radiance Cache uniform contract.
struct RcUniforms {
  clipmap_origin: array<vec4<f32>, 4>,      // xyz = origin cell (integer as f32), w = cell spacing (m)
  prev_clipmap_origin: array<vec4<f32>, 4>, // xyz = prev origin cell, w = prev valid (>0.5)
  // x=clipmapRes(48), y=numClipmaps(4), z=maxProbes(8192), w=octRes(16)
  params0: vec4<u32>,
  // x=rcFrameNumber(>=1), y=traceBudget(128), z=maxTracePerFrame(1024), w=framesToKeep(8)
  params1: vec4<u32>,
  // x=needsClear(0/1), y=rcActive(0/1), z=poolW(128), w=poolShift(7)
  params2: vec4<u32>,
  // x=irrBorderRes(8), y=finalOctRes(18), z=occBorderRes(18), w=irrInteriorRes(6)
  params3: vec4<f32>,
  // x=poolH(64), y=tempPoolW(32), z=tempPoolShift(5), w=flags (bit0=useCachedPreExposure, bit1=enableSkyVisibility, bit2=isTvRc)
  params4: vec4<u32>,
  // x = rcLightingEpoch, y = localChangeRcFrame, z = bitcast<u32>(downsampleDistM), w = bitcast<u32>(cachedLightingPreExposure)
  params5: vec4<u32>,
  // xyz = affected local-light dirty world sphere center, w = radius (<= 0 when none)
  local_dirty_sphere: vec4<f32>,
};

// 64-byte per-probe physical pool metadata.
struct RcProbeMeta {
  // xyz = world integer cell, w = clipmap level (0..3, or -1 if free)
  world_cell_level: vec4<i32>,
  // xyz = GBuffer anti-wall world offset (m), w = probeValid (0.0 or 1.0)
  world_offset_valid: vec4<f32>,
  // x = lastUsedFrame, y = lastTracedFrame (0 = never traced), z = isActive (0/1), w = traceDownsample (0/1)
  frames: vec4<u32>,
  reserved: vec4<u32>,
};

// 32-byte compact per-frame trace queue item.
struct RcTraceEntry {
  // xyz = un-offset probe world center (m), w = cell spacing (m)
  world_center_spacing: vec4<f32>,
  // x = probeIndex, y = clipmapLevel, z = downsample (0/1), w = tempAtlasSlot
  info: vec4<u32>,
};

// 48-byte wave-compacted Screen Probe HWRT ray entry.
struct SpHwrtRay {
  origin_tmin: vec4<f32>,  // xyz = ray origin, w = screen-cleared TMin
  dir_tmax: vec4<f32>,     // xyz = ray dir (normalized), w = RC cutoff or max_dist
  probe_info: vec4<u32>,   // x = probeIdx, y = flatRayIdx (0..63), z = f32bits(probeSpeed), w = pack2x16(jit)
};

struct LumenReprojResult {
  prev_uv: vec2<f32>,
  valid: bool,
  has_obj_vel: bool,
};

fn lumen_ign(p: vec2<f32>, frame: f32) -> f32 {
  let q = p + vec2<f32>(frame * 5.588238, frame * 3.141593);
  return fract(52.9829189 * fract(dot(q, vec2<f32>(0.06711056, 0.00583715))));
}

// Jarzynski & Olano PCG3D (matches UE5 Random.ush Rand3DPCG).
fn lumen_pcg3d(v_in: vec3<u32>) -> vec3<u32> {
  var v = v_in * 1664525u + vec3<u32>(1013904223u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> vec3<u32>(16u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

fn lumen_hammersley8(idx: u32) -> vec2<f32> {
  let i = idx & 7u;
  let r = ((i & 1u) << 2u) | (i & 2u) | ((i & 4u) >> 2u);
  return vec2<f32>(f32(i) * 0.125, f32(r) * 0.125);
}

fn lumen_hammersley(i: u32, n: u32) -> vec2<f32> {
  var b = i;
  b = (b << 16u) | (b >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xaaaaaaaau) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xccccccccu) >> 2u);
  b = ((b & 0x0f0f0f0fu) << 4u) | ((b & 0xf0f0f0f0u) >> 4u);
  b = ((b & 0x00ff00ffu) << 8u) | ((b & 0xff00ff00u) >> 8u);
  return vec2<f32>(f32(i) / max(f32(n), 1.0), f32(b) * 2.3283064365386963e-10);
}

fn lumen_sobol8_u32(idx: u32) -> vec2<u32> {
  // Exact 8-point 2D Sobol (0,2)-net in 3-bit integer form [0..7]^2:
  //   x = [0, 4, 2, 6, 1, 5, 3, 7]  (strictly alternates <4 / >=4 every frame)
  //   y = [0, 4, 6, 2, 5, 1, 3, 7]  (exact 2D Latin hypercube; visits all 4 quadrants every 4 frames)
  let i = idx & 7u;
  let rx = ((i & 1u) << 2u) | (i & 2u) | ((i & 4u) >> 2u);
  var ry = 0u;
  if ((i & 1u) != 0u) {
    ry ^= 4u;
  }
  if ((i & 2u) != 0u) {
    ry ^= 6u;
  }
  if ((i & 4u) != 0u) {
    ry ^= 5u;
  }
  return vec2<u32>(rx, ry);
}

fn lumen_sobol8(idx: u32) -> vec2<f32> {
  return vec2<f32>(lumen_sobol8_u32(idx)) * 0.125;
}

fn lumen_screen_tile_jitter(frame_u: u32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * 16.0)), vec2<i32>(0), vec2<i32>(15));
}

fn lumen_bayer4x4(p: vec2<i32>) -> f32 {
  let x = u32(p.x) & 3u;
  let y = u32(p.y) & 3u;
  let xy = x ^ y;
  let b = ((xy & 1u) << 3u) | ((y & 1u) << 2u) | ((xy & 2u) << 0u) | ((y & 2u) >> 1u);
  return (f32(b) + 0.5) * (1.0 / 16.0);
}

// Spatio-temporal stratified 2D blue noise (orthogonal IGN + XOR-scrambled 8-frame 2D Sobol).
// Matches UE 5.9.0 STBN / Hammersley16 digital shift + MaxRayDirections = 8:
// - 90-degree rotated second IGN channel prevents linear 1D diagonal collapse between U and V.
// - Base-2 XOR digital shift preserves the exact (0,2)-net property (every pixel visits all 4
//   quadrants once every 4 frames and twice every 8 frames) with uniform screen-wide quadrant balance.
fn lumen_upsample_blue_noise(px: vec2<i32>, frame_u: u32) -> vec2<f32> {
  let p = vec2<f32>(px);
  let base_u = lumen_ign(p, 0.0);
  let base_v = lumen_ign(vec2<f32>(f32(-px.y + 17), f32(px.x + 31)), 0.0);
  let bu = u32(clamp(floor(base_u * 65536.0), 0.0, 65535.0));
  let bv = u32(clamp(floor(base_v * 65536.0), 0.0, 65535.0));
  let s = lumen_sobol8_u32(frame_u);
  return vec2<f32>(f32((s.x << 13u) ^ bu), f32((s.y << 13u) ^ bv)) * (1.0 / 65536.0);
}

// UE 5.9.0 LumenScreenProbeTracingCommon.ush:14 + MaxRayDirections = 8.
fn lumen_probe_texel_center(probe_coord: vec2<i32>, frame_u: u32) -> vec2<f32> {
  return lumen_upsample_blue_noise(probe_coord, frame_u);
}

fn lumen_probe_jitter(probe_coord: vec2<i32>, _oct_cell: vec2<u32>, frame_u: u32) -> vec2<f32> {
  return lumen_probe_texel_center(probe_coord, frame_u);
}

fn lumen_refl_sample_3d(px: vec2<i32>, frame_u: u32) -> vec3<f32> {
  let h = lumen_pcg3d(vec3<u32>(bitcast<u32>(px.x), bitcast<u32>(px.y), 0x9e3779b9u));
  let base = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
  let r3 = vec3<f32>(0.8191725134, 0.6710436067, 0.5497004779) * f32(frame_u & 63u);
  return fract(base + r3);
}

fn lumen_clamp_ray_intensity(rad: vec3<f32>, max_int: f32) -> vec3<f32> {
  let c = lumen_sanitize_rgb(rad);
  let m = max(c.r, max(c.g, c.b));
  return select(c, c * (max_int / max(m, 1e-5)), m > max_int);
}

fn lumen_decode_scene_velocity(word: u32) -> vec2<f32> {
  let curved = (unpack2x16unorm(word) - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  return curved * abs(curved) * vec2<f32>(0.25, -0.25);
}

fn lumen_decode_scene_velocity_prev_depth(word: u32) -> f32 {
  let masked = word & SCENE_VELOCITY_DEPTH_MASK;
  if (masked < 0x10u) {
    return bitcast<f32>(max((word & ~SCENE_VELOCITY_FLAG_MASK), 1u) - 1u);
  }
  return bitcast<f32>(masked - 0x10u);
}

// Reconstruct previous-frame world position of a moving surface pixel using:
//   1. Previous-frame 3D velocity device Z (vel.y in rg32uint) + prev_inv_view_proj.
//   2. Fallback when velocity is 2D-only (r32uint, vel.y == 0): previous-frame camera ray
//      through prev_uv scaled by t_geom_hist.z (previous linear camera distance).
fn lumen_reconstruct_prev_world_3d(
  uv: vec2<f32>,
  prev_uv: vec2<f32>,
  curr_wp: vec3<f32>,
  t_vel: texture_2d<u32>,
  t_geom_hist: texture_2d<f32>,
  u: LumenUniforms,
) -> vec3<f32> {
  let v_dims = vec2<i32>(textureDimensions(t_vel, 0));
  let vp = clamp(vec2<i32>(uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
  let vel_y = textureLoad(t_vel, vp, 0).y;
  if (vel_y != 0u && vel_y != SCENE_VELOCITY_INVALID_DEPTH) {
    let prev_z = lumen_decode_scene_velocity_prev_depth(vel_y);
    if (prev_z > 0.0 && prev_z <= 1.0) {
      return lumen_reconstruct_world(prev_uv, prev_z, u.prev_inv_view_proj);
    }
  }
  let ray_pt = lumen_reconstruct_world(prev_uv, 0.5, u.prev_inv_view_proj);
  let ray_vec = ray_pt - u.prev_cam_pos.xyz;
  let ray_len = length(ray_vec);
  if (ray_len <= 1e-5) {
    return curr_wp;
  }
  let g_dims = vec2<i32>(textureDimensions(t_geom_hist, 0));
  let hp = clamp(vec2<i32>(prev_uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
  let prev_dist = textureLoad(t_geom_hist, hp, 0).z;
  let use_dist = select(length(curr_wp - u.prev_cam_pos.xyz), prev_dist, prev_dist > 1e-3);
  return u.prev_cam_pos.xyz + (ray_vec / ray_len) * use_dist;
}

fn lumen_reproject_pixel(
  depth_uv: vec2<f32>,
  depth: f32,
  t_vel: texture_2d<u32>,
  u: LumenUniforms,
) -> LumenReprojResult {
  let v_dims = vec2<i32>(textureDimensions(t_vel, 0));
  let vp = clamp(vec2<i32>(depth_uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
  let packed_x = textureLoad(t_vel, vp, 0).x;
  if (packed_x == SCENE_VELOCITY_INVALID_MOTION) {
    return LumenReprojResult(vec2<f32>(-1.0), false, true);
  }
  if (packed_x != 0u) {
    let motion_uv = lumen_decode_scene_velocity(packed_x);
    let prev_uv = depth_uv - motion_uv;
    let in_b = prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0;
    return LumenReprojResult(prev_uv, in_b, true);
  }
  let ndc_curr = vec4<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0, depth, 1.0);
  let prev_clip = u.clip_to_prev_clip * ndc_curr;
  if (prev_clip.w <= 1e-4) {
    return LumenReprojResult(vec2<f32>(-1.0), false, false);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  let in_b = prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0;
  return LumenReprojResult(prev_uv, in_b, false);
}

// UE 5.9.0 LumenScreenTracing: reproject a true unjittered 3D hit point into previous-frame
// unjittered clip space (matching TemporalAAHistory / PrevSceneColor without TAA jitter error),
// while preserving dynamic object motion vectors from `t_scene_velocity`.
fn lumen_reproject_world_hit(
  hit_pos: vec3<f32>,
  hit_uv: vec2<f32>,
  hit_dev_z: f32,
  t_vel: texture_2d<u32>,
  u: LumenUniforms,
) -> LumenReprojResult {
  let r = lumen_reproject_pixel(hit_uv, hit_dev_z, t_vel, u);
  if (r.has_obj_vel) {
    return r;
  }
  let prev_clip = u.prev_view_proj * vec4<f32>(hit_pos, 1.0);
  if (prev_clip.w <= 1e-4) {
    return LumenReprojResult(vec2<f32>(-1.0), false, false);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  let in_b = prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0;
  return LumenReprojResult(prev_uv, in_b, false);
}

fn lumen_pack_gi_frames_fast(num_frames: f32, fast_update: f32) -> f32 {
  let nf_q = floor(clamp(num_frames, 0.0, 15.0) * 4.0 + 0.5);
  let fu_q = floor(saturate(fast_update) * 31.0 + 0.5);
  return nf_q * 32.0 + fu_q;
}

fn lumen_unpack_gi_frames(packed: f32) -> f32 {
  return floor(max(packed, 0.0) / 32.0) * 0.25;
}

fn lumen_unpack_gi_fast(packed: f32) -> f32 {
  let p = max(packed, 0.0);
  return saturate((p - floor(p / 32.0) * 32.0) / 31.0);
}

fn lumen_decode_normal(raw_n: vec3<f32>, n_mode: u32, inv_view: mat4x4<f32>) -> vec3<f32> {
  var wn = raw_n;
  if (n_mode == 0u) {
    wn = (inv_view * vec4<f32>(raw_n, 0.0)).xyz;
  } else if (n_mode == 1u) {
    wn = (inv_view * vec4<f32>(raw_n * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let l = length(wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn / l, l > 1e-4);
}

fn lumen_reconstruct_world(uv: vec2<f32>, depth: f32, inv_vp: mat4x4<f32>) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = inv_vp * ndc;
  return wp_h.xyz / max(abs(wp_h.w), 1e-5) * select(-1.0, 1.0, wp_h.w >= 0.0);
}

fn lumen_onb(n: vec3<f32>) -> mat3x3<f32> {
  let nn = lumen_safe_normalize(n, vec3<f32>(0.0, 1.0, 0.0));
  let up = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(nn.y) < 0.99);
  let t = lumen_safe_normalize(cross(up, nn), vec3<f32>(1.0, 0.0, 0.0));
  let b = cross(nn, t);
  return mat3x3<f32>(t, b, nn);
}

fn oct_decode(e_in: vec2<f32>) -> vec3<f32> {
  var v = vec3<f32>(e_in.x, e_in.y, 1.0 - abs(e_in.x) - abs(e_in.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return lumen_safe_normalize(v, vec3<f32>(0.0, 1.0, 0.0));
}

fn oct_encode(n_in: vec3<f32>) -> vec2<f32> {
  let inv_l1 = 1.0 / max(abs(n_in.x) + abs(n_in.y) + abs(n_in.z), 1e-6);
  let n = n_in * inv_l1;
  var e = n.xy;
  if (n.z < 0.0) {
    e = vec2<f32>(
      (1.0 - abs(n.y)) * select(-1.0, 1.0, n.x >= 0.0),
      (1.0 - abs(n.x)) * select(-1.0, 1.0, n.y >= 0.0),
    );
  }
  return e;
}

// UE 5.8.1 MonteCarlo.ush:159-210 Clarberg Equal-Area Octahedral Mapping.
fn rc_equi_area_decode(uv_in: vec2<f32>) -> vec3<f32> {
  let uv = uv_in * 2.0 - vec2<f32>(1.0);
  let d = 1.0 - (abs(uv.x) + abs(uv.y));
  let r = 1.0 - abs(d);
  let phi = select((PI * 0.25) * ((abs(uv.y) - abs(uv.x)) / max(r, 1e-6) + 1.0), 0.0, r <= 1e-6);
  let f = r * sqrt(max(2.0 - r * r, 0.0));
  let sx = select(-1.0, 1.0, uv.x >= 0.0);
  let sy = select(-1.0, 1.0, uv.y >= 0.0);
  let sd = select(-1.0, 1.0, d >= 0.0);
  return lumen_safe_normalize(
    vec3<f32>(f * sx * abs(cos(phi)), f * sy * abs(sin(phi)), sd * (1.0 - r * r)),
    vec3<f32>(0.0, 1.0, 0.0),
  );
}

fn rc_equi_area_encode(dir_in: vec3<f32>) -> vec2<f32> {
  let dir = lumen_safe_normalize(dir_in, vec3<f32>(0.0, 1.0, 0.0));
  let ad = abs(dir);
  let r = sqrt(max(1.0 - ad.z, 0.0));
  let x = min(ad.x, ad.y) / (max(ad.x, ad.y) + 1e-20);
  const t1: f32 = 0.000004067585662467885;
  const t2: f32 = 0.6362265452740161;
  const t3: f32 = 0.006157201789828021;
  const t4: f32 = -0.24733373328126894;
  const t5: f32 = 0.08817706647753163;
  const t6: f32 = 0.04190388180291657;
  const t7: f32 = -0.02513909723434835;
  var phi = t6 + t7 * x;
  phi = t5 + phi * x;
  phi = t4 + phi * x;
  phi = t3 + phi * x;
  phi = t2 + phi * x;
  phi = t1 + phi * x;
  phi = select(phi, 1.0 - phi, ad.x < ad.y);
  var uv = vec2<f32>(r - phi * r, phi * r);
  if (dir.z < 0.0) {
    uv = vec2<f32>(1.0 - uv.y, 1.0 - uv.x);
  }
  uv.x *= select(1.0, -1.0, dir.x < 0.0);
  uv.y *= select(1.0, -1.0, dir.y < 0.0);
  return saturate(uv * 0.5 + vec2<f32>(0.5));
}

// Exact octahedral border wrap for any grid resolution N and border width <= N.
fn oct_wrap_n(c: vec2<i32>, n: i32) -> vec2<i32> {
  var x = c.x;
  var y = c.y;
  if (x < 0) {
    x = -1 - x;
    y = (n - 1) - y;
  } else if (x >= n) {
    x = 2 * n - 1 - x;
    y = (n - 1) - y;
  }
  if (y < 0) {
    y = -1 - y;
    x = (n - 1) - x;
  } else if (y >= n) {
    y = 2 * n - 1 - y;
    x = (n - 1) - x;
  }
  return clamp(vec2<i32>(x, y), vec2<i32>(0), vec2<i32>(n - 1));
}

fn rc_indir_index(lc: vec3<i32>, clipmap: u32, res: u32) -> u32 {
  let r = i32(res);
  let plane = res * res;
  let vol = plane * res;
  return clipmap * vol + u32(lc.z) * plane + u32(lc.y) * res + u32(lc.x);
}

fn rc_pool_coord(probe_idx: u32, pool_w: u32, pool_shift: u32) -> vec2<i32> {
  return vec2<i32>(i32(probe_idx & (pool_w - 1u)), i32(probe_idx >> pool_shift));
}

fn eval_sh1_channel(sh0: f32, sh1: vec3<f32>, n: vec3<f32>) -> f32 {
  if (sh0 <= 1e-5) {
    return 0.0;
  }
  return max(sh0 + 2.0 * dot(sh1, n), 0.0);
}

fn eval_sh1_rgb(sh0: vec3<f32>, shx: vec3<f32>, shy: vec3<f32>, shz: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    eval_sh1_channel(sh0.r, vec3<f32>(shx.r, shy.r, shz.r), n),
    eval_sh1_channel(sh0.g, vec3<f32>(shx.g, shy.g, shz.g), n),
    eval_sh1_channel(sh0.b, vec3<f32>(shx.b, shy.b, shz.b), n),
  );
}

fn lumen_luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn lumen_sky_radiance(dir: vec3<f32>, sky_col: vec3<f32>, sky_int: f32, sun_dir: vec3<f32>, sun_col: vec3<f32>) -> vec3<f32> {
  if (sky_int <= 1e-4) {
    return vec3<f32>(0.0);
  }
  let sky_luma = max(max(sky_col.r, sky_col.g), sky_col.b);
  if (sky_luma <= 1e-4) {
    return vec3<f32>(0.0);
  }
  var sky = sky_col * sky_int;
  let _unused_sun = dot(dir, sun_dir) * sun_col.r * 0.0;
  sky += vec3<f32>(_unused_sun);
  if (dir.y < 0.0) {
    let ground_t = saturate(-dir.y * 4.0);
    sky = mix(sky, sky_col * vec3<f32>(0.18, 0.16, 0.13) * sky_int, ground_t);
  }
  return max(sky, vec3<f32>(0.0));
}

fn lumen_sample_sky(
  dir: vec3<f32>,
  lod_rough: f32,
  t_sky_env: texture_cube<f32>,
  s_lin: sampler,
  u: LumenUniforms,
) -> vec3<f32> {
  let env_intensity = u.rc_prev_origin1.x;
  let env_flags = u32(max(u.rc_prev_origin1.z, 0.0) + 0.5);
  if ((env_flags & 1u) != 0u && env_intensity > 1e-4) {
    let er = u.rc_prev_origin0;
    let eqi = vec3<f32>(-er.x, -er.y, -er.z);
    let rt = 2.0 * cross(eqi, dir);
    var d = dir + er.w * rt + cross(eqi, rt);
    if ((env_flags & 2u) != 0u) {
      d.y = -d.y;
    }
    let spec_max_mip = max(u.rc_prev_origin1.y, 0.0);
    let lod = select(
      min(1.5, spec_max_mip),
      clamp(lod_rough * spec_max_mip, 0.0, spec_max_mip),
      lod_rough >= 0.0,
    );
    let c = textureSampleLevel(t_sky_env, s_lin, d, lod).rgb * env_intensity;
    return select(vec3<f32>(0.0), min(c, vec3<f32>(65000.0)), c >= vec3<f32>(0.0));
  }
  return lumen_sky_radiance(
    dir,
    u.sky_color_intensity.rgb,
    u.sky_color_intensity.w,
    lumen_safe_normalize(u.sun_dir_intensity.xyz, vec3<f32>(0.0, 1.0, 0.0)),
    u.sun_color_bounce.rgb,
  );
}

fn sample_rc_backface_weight(to_probe: vec3<f32>, wn: vec3<f32>, spacing: f32) -> f32 {
  return smoothstep(0.0, 0.25 * spacing, dot(to_probe, wn));
}

// UE 5.9.0 ShadingCommon.ush AOMultiBounce (Jimenez 2016 cubic fit) +
// LumenScreenSpaceBentNormal.cpp:58 GLumenMaxShortRangeAOMultibounceAlbedo = 0.5.
fn lumen_ao_multi_bounce(base_color: vec3<f32>, ao: f32) -> vec3<f32> {
  let c = clamp(base_color, vec3<f32>(0.0), vec3<f32>(LUMEN_MAX_AO_MULTIBOUNCE_ALBEDO));
  let a = 2.0404 * c - vec3<f32>(0.3324);
  let b = -4.7951 * c + vec3<f32>(0.6417);
  let d = 2.7552 * c + vec3<f32>(0.6903);
  return max(vec3<f32>(ao), ((ao * a + b) * ao + d) * ao);
}

// UE 5.9.0 LumenScreenSpaceBentNormal.ush:27-52 directional cone-cone specular occlusion.
fn lumen_approx_cone_cone_intersection(arc0: f32, arc1: f32, angle_between: f32) -> f32 {
  let angle_diff = abs(arc0 - arc1);
  let denom = max(arc0 + arc1 - angle_diff, 1e-4);
  return smoothstep(0.0, 1.0, 1.0 - saturate((angle_between - angle_diff) / denom));
}

fn lumen_calc_specular_occlusion(
  n: vec3<f32>,
  roughness: f32,
  ao: f32,
  v: vec3<f32>,
  bent_normal_occ: vec3<f32>,
) -> f32 {
  let refl_cone_angle = max(roughness, 0.1) * PI;
  let unoccluded_angle = ao * PI;
  let refl_vec = reflect(-v, n);
  let cos_ang = clamp(dot(bent_normal_occ, refl_vec) / max(ao, 0.001), -1.0, 1.0);
  let angle_between = acos(cos_ang);
  let spec_occ = lumen_approx_cone_cone_intersection(refl_cone_angle, unoccluded_angle, angle_between);
  // Can't rely on the direction of the bent normal when close to fully occluded, lerp to shadowed.
  return mix(0.0, spec_occ, saturate((unoccluded_angle - 0.1) / 0.2));
}

fn lumen_tonemap_lighting(c: vec3<f32>) -> vec3<f32> {
  return c / (1.0 + lumen_luma(max(c, vec3<f32>(0.0))));
}

fn lumen_inverse_tonemap_lighting(c: vec3<f32>) -> vec3<f32> {
  return c / max(1.0 - lumen_luma(max(c, vec3<f32>(0.0))), 1e-4);
}

// UE 5.8.1 SHCommon.ush 3-band SH basis (9 coefficients).
fn lumen_sh3_basis(d: vec3<f32>, idx: u32) -> f32 {
  switch (idx) {
    case 0u: { return 0.28209479; }
    case 1u: { return -0.48860251 * d.y; }
    case 2u: { return 0.48860251 * d.z; }
    case 3u: { return -0.48860251 * d.x; }
    case 4u: { return 1.09254843 * d.x * d.y; }
    case 5u: { return -1.09254843 * d.y * d.z; }
    case 6u: { return 0.31539157 * (3.0 * d.z * d.z - 1.0); }
    case 7u: { return -1.09254843 * d.x * d.z; }
    default: { return 0.54627422 * (d.x * d.x - d.y * d.y); }
  }
}

// Diffuse transfer SH3 divided by PI so uniform white hemisphere integrates to 1.0 (E(n)/PI).
fn lumen_sh3_diffuse_transfer_div_pi(n: vec3<f32>, idx: u32) -> f32 {
  let y = lumen_sh3_basis(n, idx);
  if (idx == 0u) {
    return y;
  }
  if (idx < 4u) {
    return y * 0.66666669;
  }
  return y * 0.25;
}

// Constant-mip HZB lookup (.x = Furthest-HZB min_z, .y = Closest-HZB max_z) across mips 0..3.
// Static mip literals keep SPIR-V OpImageQuerySizeLod / OpImageFetch uniform-LOD safe across
// SIMD software rasterizers (Lavapipe LLVMpipe) as well as hardware Metal/DX12/Vulkan GPUs.
fn lumen_hzb_load_mip(t_hzb: texture_2d<f32>, uv: vec2<f32>, mip: i32) -> vec2<f32> {
  if (mip <= 0) {
    let d = vec2<i32>(textureDimensions(t_hzb, 0));
    return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 0).xy;
  }
  if (mip == 1) {
    let d = vec2<i32>(textureDimensions(t_hzb, 1));
    return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 1).xy;
  }
  if (mip == 2) {
    let d = vec2<i32>(textureDimensions(t_hzb, 2));
    return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 2).xy;
  }
  let d = vec2<i32>(textureDimensions(t_hzb, 3));
  return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 3).xy;
}

// UE 5.8.1 LumenReflectionCommon.ush: 4-rooks 2x2 tile jitter so all 4 full-res pixels trace over 4 frames.
fn refl_tile_jitter(tp: vec2<i32>, frame_u: u32) -> vec2<i32> {
  let cx = u32(tp.x) & 1u;
  let cy = u32(tp.y) & 1u;
  let idx = (cx + cy * 2u + frame_u) & 3u;
  return vec2<i32>(select(0, 1, (idx & 2u) != 0u), select(1, 0, (idx & 1u) != 0u));
}

fn refl_rgb_to_ds(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / (1.0 + lumen_luma(c) * 0.1);
}

fn refl_ds_to_rgb(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / max(1.0 - lumen_luma(c) * 0.1, 0.01);
}

fn refl_rgb_to_ycocg(c: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
     0.25 * c.r + 0.5 * c.g + 0.25 * c.b,
     0.5  * c.r             - 0.5  * c.b,
    -0.25 * c.r + 0.5 * c.g - 0.25 * c.b,
  );
}

fn refl_ycocg_to_rgb(y: vec3<f32>) -> vec3<f32> {
  let t = y.x - y.z;
  return max(vec3<f32>(t + y.y, y.x + y.z, t - y.y), vec3<f32>(0.0));
}

fn refl_d_ggx(a2: f32, ndh: f32) -> f32 {
  let d = (ndh * a2 - ndh) * ndh + 1.0;
  return a2 / max(PI * d * d, 1e-6);
}

// UE 5.9.0 LumenReflectionsCombine.ush:27-31 (GLumenReflectionRoughnessFadeLength = 0.1):
// Smooth weight in [0, 1] for dedicated reflection rays approaching MaxRoughnessToTrace.
fn lumen_combine_reflections_alpha(roughness: f32, max_roughness_to_trace: f32) -> f32 {
  return saturate((max_roughness_to_trace - roughness) * 10.0);
}

// UE 5.9.0 MonteCarlo.ush:410-480: Dupuy-Benyoub (2023) Spherical Cap + Eto-Tokuyoshi (2023)
// Bounded GGX VNDF importance sampling for reflections.
// Returns (H_local.xyz, ray_pdf) with exact bounded ray PDF = D_GGX / (2 * (k * V.z + |a * V.xy, V.z|)).
// Convention: u.x = polar/elevation (biased by 1 - GGXSamplingBias in callers), u.y = azimuth [0, 1).
fn refl_sample_ggx_vndf_pdf(ve: vec3<f32>, alpha: f32, u: vec2<f32>) -> vec4<f32> {
  let a = clamp(alpha, 0.001, 1.0);
  let v = lumen_safe_normalize(vec3<f32>(ve.x, ve.y, max(ve.z, 1e-4)), vec3<f32>(0.0, 0.0, 1.0));
  let v_stretch = vec3<f32>(a * v.x, a * v.y, v.z);
  let len_v = max(length(v_stretch), 1e-4);
  let vh = v_stretch / len_v;
  let s = 1.0 + length(v.xy);
  let a2 = a * a;
  let s2 = s * s;
  let k = (s2 - a2 * s2) / (s2 + a2 * v.z * v.z);
  let phi = 2.0 * PI * u.y;
  let z = mix(1.0, -k * vh.z, clamp(u.x, 0.0, 0.999999));
  let sin_theta = sqrt(saturate(1.0 - z * z));
  let nh = vec3<f32>(sin_theta * cos(phi), sin_theta * sin(phi), z) + vh;
  let h = lumen_safe_normalize(vec3<f32>(a * nh.x, a * nh.y, max(nh.z, 1e-6)), vec3<f32>(0.0, 0.0, 1.0));
  let d_h = refl_d_ggx(a2, max(h.z, 0.0));
  let ray_pdf = max(d_h / max(2.0 * (k * v.z + len_v), 1e-6), 1e-4);
  return vec4<f32>(h, ray_pdf);
}

// UE 5.9.0 LumenTracingCommon.ush:134-155 & HeightFogCommon.ush:204-260:
// Exponential Height Fog + SkyAtmosphere Aerial Perspective integration along traced Lumen rays.
// Reusable across reflections, FarField, and optional GI rays (`r.Lumen.HeightFog` / `HeightFogOnGI`).
fn lumen_ray_height_fog(
  ray_origin: vec3<f32>,
  ray_dir: vec3<f32>,
  hit_dist: f32,
  is_hit: bool,
  u: LumenUniforms,
) -> vec4<f32> {
  let fog_mode = u32(max(u.fog_params0.w, 0.0) + 0.5);
  let max_op = saturate(u.fog_params2.x);
  if (u.fog_params2.z < 0.5 || fog_mode == 0u || max_op <= 0.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let density = max(u.fog_params1.x, 0.0);
  let falloff = max(u.fog_params1.y, 0.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * ray_origin.y, -60.0, 60.0));
    let kr = falloff * ray_dir.y;
    var optical_depth = 0.0;
    if (is_hit) {
      let d = max(hit_dist, 0.0);
      let x = kr * d;
      let line_int = select(
        (1.0 - exp(-clamp(x, -60.0, 60.0))) / kr,
        d * (1.0 - x * 0.5 + x * x / 6.0),
        abs(x) < 0.001,
      );
      optical_depth = clamp(rho * line_int, 0.0, 80.0);
    } else if (kr > 1e-5) {
      // Exact analytical sky-miss integral (d -> inf) without saturating zenith rays.
      optical_depth = clamp(rho / kr, 0.0, 80.0);
    } else {
      optical_depth = select(0.0, 80.0, rho > 1e-8);
    }
    fog_f = 1.0 - exp(-optical_depth);
  } else if (fog_mode == 2u) {
    let dd = max(hit_dist, 0.0) * density;
    fog_f = select(select(0.0, 1.0, density > 1e-8), 1.0 - exp(-(dd * dd)), is_hit);
  } else {
    let f_near = u.fog_params1.z;
    let f_far = max(u.fog_params1.w, f_near + 0.001);
    let t = select(1.0, saturate((hit_dist - f_near) / (f_far - f_near)), is_hit);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = saturate(fog_f) * max_op;
  if (!is_hit) {
    fog_f *= saturate(u.fog_params2.y);
  }
  return vec4<f32>(max(u.fog_params0.rgb, vec3<f32>(0.0)) * fog_f, 1.0 - fog_f);
}

struct LumenRayMediumTransport {
  inscatter: vec3<f32>,
  transmittance: vec3<f32>,
};

fn lumen_aerial_sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2<f32>(-1.0);
  }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}

fn lumen_aerial_seg_int(ext: vec3<f32>, dist: f32) -> vec3<f32> {
  let x = ext * dist;
  let reg = (vec3<f32>(1.0) - exp(-x)) / max(ext, vec3<f32>(1e-20));
  return select(reg, dist * (vec3<f32>(1.0) - x * 0.5 + x * x / 6.0), x < vec3<f32>(0.001));
}

fn lumen_aerial_sun_transmittance(
  sp: vec3<f32>,
  sun_dir: vec3<f32>,
  bottom_r: f32,
  top_r: f32,
  u: LumenUniforms,
) -> vec3<f32> {
  let g_hit = lumen_aerial_sphere_hit(sp, sun_dir, bottom_r);
  if (g_hit.x > 0.0 && g_hit.y > 0.0) {
    return vec3<f32>(0.0);
  }
  let t_hit = lumen_aerial_sphere_hit(sp, sun_dir, top_r);
  if (t_hit.y <= 0.0) {
    return vec3<f32>(1.0);
  }
  let s_start = max(t_hit.x, 0.0);
  let s_ds = max(t_hit.y - s_start, 0.0) * 0.25;
  let ray_b = u.atmo_aerial[3].xyz;
  let hr = max(u.atmo_aerial[3].w, 1e-3);
  let mie_ext = u.atmo_aerial[4].x + u.atmo_aerial[4].y;
  let hm = max(u.atmo_aerial[4].z, 1e-3);
  let oz_b = u.atmo_aerial[5].xyz;
  let oz_h = u.atmo_aerial[5].w;
  let oz_w = max(u.atmo_aerial[6].x, 1e-3);
  var tau = vec3<f32>(0.0);
  for (var j = 0u; j < 4u; j += 1u) {
    let tp = sp + sun_dir * (s_start + (f32(j) + 0.5) * s_ds);
    let th = max(length(tp) - bottom_r, 0.0);
    let tdm = exp(-th / hm);
    let text = ray_b * exp(-th / hr) + vec3<f32>(mie_ext * tdm) + oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
    tau += text * s_ds;
  }
  return exp(-tau);
}

fn lumen_ray_aerial_perspective(
  ray_origin: vec3<f32>,
  ray_dir: vec3<f32>,
  hit_dist: f32,
  is_hit: bool,
  u: LumenUniforms,
) -> LumenRayMediumTransport {
  let ap_scale = u.atmo_aerial[2].z;
  let bottom_r = u.atmo_aerial[2].x;
  if (!is_hit || ap_scale <= 0.0 || bottom_r <= 0.0 || hit_dist <= 1e-3) {
    return LumenRayMediumTransport(vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let dist_km = hit_dist * 0.001 * ap_scale;
  let top_r = bottom_r + max(u.atmo_aerial[2].y, 0.1);
  var origin = (ray_origin - u.rc_origin1.xyz) * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(vec3<f32>(0.0, bottom_r + 0.001, 0.0), origin * ((bottom_r + 0.001) / orig_len), orig_len > 1e-4);
  }
  let sun_raw = u.atmo_aerial[0].xyz;
  let sun_dir = lumen_safe_normalize(sun_raw, vec3<f32>(0.0, 1.0, 0.0));
  let sky_irradiance = u.atmo_aerial[1].rgb * max(u.atmo_aerial[0].w, 0.0);
  let mu = dot(ray_dir, sun_dir);
  let pr = 3.0 * (1.0 + mu * mu) / (16.0 * PI);
  let g = clamp(u.atmo_aerial[1].w, -0.95, 0.95);
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * mu, 1e-4);
  let pm = (1.0 - g2) / (4.0 * PI * denom * sqrt(denom));
  let ms = max(u.atmo_aerial[2].w, 0.0);
  let ray_b = u.atmo_aerial[3].xyz;
  let hr = max(u.atmo_aerial[3].w, 1e-3);
  let mie_s = u.atmo_aerial[4].x;
  let mie_a = u.atmo_aerial[4].y;
  let hm = max(u.atmo_aerial[4].z, 1e-3);
  let exp_s = max(u.atmo_aerial[4].w, 0.0);
  let oz_b = u.atmo_aerial[5].xyz;
  let oz_h = u.atmo_aerial[5].w;
  let oz_w = max(u.atmo_aerial[6].x, 1e-3);

  let ds = dist_km * 0.25;
  var transmittance = vec3<f32>(1.0);
  var inscatter = vec3<f32>(0.0);
  for (var i = 0u; i < 4u; i += 1u) {
    let sp = origin + ray_dir * ((f32(i) + 0.5) * ds);
    let h = max(length(sp) - bottom_r, 0.0);
    let m_r = ray_b * exp(-h / hr);
    let dm = exp(-h / hm);
    let m_s = vec3<f32>(mie_s * dm);
    let m_oz = oz_b * max(0.0, 1.0 - abs(h - oz_h) / oz_w);
    let m_ext = m_r + m_s + vec3<f32>(mie_a * dm) + m_oz;
    let sun_t = lumen_aerial_sun_transmittance(sp, sun_dir, bottom_r, top_r, u);
    let s = (m_r * pr + m_s * pm) * sun_t + (m_r + m_s) * (ms * 0.04);
    inscatter += transmittance * s * lumen_aerial_seg_int(m_ext, ds) * sky_irradiance;
    transmittance *= exp(-m_ext * ds);
  }
  return LumenRayMediumTransport(inscatter * exp_s, transmittance);
}

// UE 5.9.0 LumenTracingCommon.ush:151-155 GetFogOnLuminance (pre-exposed luminance space):
// Applies sky-atmosphere aerial perspective (on finite hits) followed by exponential height fog
// (on both finite hits at OpaqueHitDistance and sky misses at infinity).
fn lumen_get_fog_on_luminance(
  surface_lum: vec3<f32>,
  ray_origin: vec3<f32>,
  ray_dir: vec3<f32>,
  hit_dist: f32,
  is_hit: bool,
  pre_exp: f32,
  u: LumenUniforms,
) -> vec3<f32> {
  var lum = surface_lum;
  if (is_hit && u.atmo_aerial[2].z > 0.0) {
    let air = lumen_ray_aerial_perspective(ray_origin, ray_dir, hit_dist, true, u);
    lum = lum * air.transmittance + air.inscatter * pre_exp;
  }
  if (u.fog_params2.z > 0.5) {
    let fog = lumen_ray_height_fog(ray_origin, ray_dir, hit_dist, is_hit, u);
    lum = lum * fog.a + fog.rgb * pre_exp;
  }
  return lum;
}

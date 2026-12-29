
__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__

struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};

fn rt_eval_light_modulation(
  light_index: u32,
  light: SceneLightGpu,
  tw_pos: vec3<f32>,
  cam_pos_tw: vec3<f32>,
) -> vec3<f32> {
  var mod_color = vec3<f32>(1.0);
  let lf_idx = light_index + 1u;
  if (lf_idx < arrayLength(&s_light_function_info)) {
    let lf_info = s_light_function_info[lf_idx];
    if (lf_info.worldToLight[3].w != 0.0) {
      let atlas = s_light_function_info[0].params;
      mod_color = evaluateLightFunctionInfo(
        lf_info,
        tw_pos,
        cam_pos_tw,
        t_light_function_atlas,
        s_light_modifier,
        atlas.x,
        u32(atlas.y),
      );
      if (max(mod_color.r, max(mod_color.g, mod_color.b)) <= 1e-6) {
        return vec3<f32>(0.0);
      }
    }
  }
  let mod_idx = light_index + 1u;
  if (mod_idx >= arrayLength(&s_light_modifiers)) {
    return mod_color;
  }
  let modifier = s_light_modifiers[mod_idx];
  let ies_slice = modifier.slices.x;
  let cookie_slice = modifier.slices.y;
  if (ies_slice == 0u && cookie_slice == 0u && modifier.projection.z == 0.0) {
    return mod_color;
  }
  let outgoing = tw_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) {
    return mod_color;
  }
  let kind = light.flags_meta.x;
  var ies = 1.0;
  var cookie = vec3<f32>(1.0);
  let direction = select(
    lightModifierLocalDirection(outgoing, modifier.axis_x.xyz, modifier.axis_y.xyz),
    spotModifierLocalDirection(outgoing, light.direction_intensity.xyz, modifier.projection.x),
    kind == 2u,
  );
  if (ies_slice > 0u) {
    ies = sampleIesTexture(t_light_ies, s_light_modifier, direction, ies_slice - 1u);
  }
  if (cookie_slice > 0u) {
    if (kind == 2u) {
      cookie = sampleSpotCookieTexture(
        t_light_cookie,
        s_light_modifier,
        direction,
        light.color_outer_cos.w,
        modifier.projection.y,
        cookie_slice - 1u,
      );
    } else if (kind == 3u) {
      let front = cross(modifier.axis_x.xyz, modifier.axis_y.xyz);
      let dist_to_plane = max(dot(front, outgoing), 1e-4);
      let hw = max(modifier.axis_x.w, 1e-4);
      let hh = max(modifier.axis_y.w, 1e-4);
      let uv = vec2<f32>(
        0.5 + 0.5 * dot(modifier.axis_x.xyz, outgoing) / hw,
        0.5 - 0.5 * dot(modifier.axis_y.xyz, outgoing) / hh,
      );
      let footprint = dist_to_plane * inverseSqrt(max(hw * hh, 1e-8));
      let level = clamp(log2(max(footprint, 1e-8)) + 6.0, 0.0, 8.0);
      let fine = floor(level);
      let coarse = min(fine + 1.0, 8.0);
      let b0 = 0.5 / max(256.0 / exp2(fine), 1.0);
      let b1 = 0.5 / max(256.0 / exp2(coarse), 1.0);
      let s0 = textureSampleLevel(
        t_light_cookie,
        s_light_modifier,
        clamp(uv, vec2<f32>(b0), vec2<f32>(1.0 - b0)),
        cookie_slice - 1u,
        fine,
      ).rgb;
      let s1 = textureSampleLevel(
        t_light_cookie,
        s_light_modifier,
        clamp(uv, vec2<f32>(b1), vec2<f32>(1.0 - b1)),
        cookie_slice - 1u,
        coarse,
      ).rgb;
      cookie = max(mix(s0, s1, level - fine), vec3<f32>(0.0));
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = saturate(1.0 - range_term * range_term);
  return mod_color * ies * cookie * (range_factor * range_factor);
}

const RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT: u32 = 24u;
const RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK: u32 = 1u << 27u;

// Extracts 3-bit UE LightingChannelMask ([0..2]) packed into unused SceneRtInstance.geom.z bits [24..26].
// Legacy/default instances with bits [24..27] == 0 default to channel 0 (1u) so existing scenes stay lit.
fn rt_extract_lighting_channel_mask(mat_flags: u32) -> u32 {
  let raw_mask = (mat_flags >> RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT) & 0x7u;
  let explicit_mask = (mat_flags & RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK) != 0u;
  return select(select(1u, raw_mask, raw_mask != 0u), raw_mask, explicit_mask);
}

struct RtHitSurface {
  albedo: vec3<f32>,
  roughness: f32,
  emissive: vec3<f32>,
  metallic: f32,
  world_normal: vec3<f32>,
  invalid_backface: f32,
  subsurface: vec4<f32>,
  mat_flags: u32,
  clearcoat: vec2<f32>,
  mc_idx: u32,
  geometry_normal: vec3<f32>,
  anisotropy: f32,
  world_tangent: vec4<f32>,
  lighting_channel_mask: u32,
};

// Beer-Lambert transmittance of the cloud layer toward a directional light at translated-world pos.
// Reads the 4 cloud-shadow vec4s packed directly in `LumenUniforms` (`lumen-hwrt-uniforms.ts`),
// matching `pbr/shared/cloud-shadow.wgsl` and returning 1.0 with zero texture fetch when disabled.
fn lumen_cloud_shadow(
  to_light: vec3<f32>,
  world_pos: vec3<f32>,
  t_cloud_shadow: texture_2d<f32>,
  u: LumenUniforms,
) -> f32 {
  let strength = u.cloud_shadow_right.w;
  let extent_m = u.cloud_shadow_origin.w;
  let map_dir = u.cloud_shadow_dir.xyz;
  if (strength <= 0.0 || extent_m <= 0.0 || dot(to_light, map_dir) < 0.999) {
    return 1.0;
  }
  let offset = world_pos - u.cloud_shadow_origin.xyz;
  let uv = vec2<f32>(dot(offset, u.cloud_shadow_right.xyz), dot(offset, u.cloud_shadow_up.xyz))
    / extent_m + vec2<f32>(0.5);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(t_cloud_shadow));
  if (dims.x <= 1 && dims.y <= 1) {
    return 1.0;
  }
  let texel = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(texel));
  let frac = fract(texel);
  let last = dims - vec2<i32>(1);
  let a = textureLoad(t_cloud_shadow, clamp(base, vec2<i32>(0), last), 0).xyz;
  let b = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0).xyz;
  let c = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0).xyz;
  let d = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0).xyz;
  // 65024 in the first lane marks a column the map could not encode: no occlusion known.
  if (max(max(a.x, b.x), max(c.x, d.x)) >= 65024.0) {
    return 1.0;
  }
  let column = mix(mix(a, b, frac.x), mix(c, d, frac.x), frac.y);
  let depth_m = clamp(dot(offset, -map_dir), 0.0, max(u.cloud_shadow_dir.w, 0.0));
  let path_m = max(0.0, depth_m - column.x * 1000.0);
  let tau = min(column.z, column.y * path_m);
  return mix(1.0, exp(-tau), saturate(strength));
}

// Decodes vertex tangent from SceneRtTriangle.w2.z + handedness sign bit (w2.w >> 16),
// transforms into world space orthonormal to `wn`, and rotates around `wn` by `aniso_rot`.
fn rt_decode_world_tangent(
  inst: SceneRtInstance,
  prim_idx: u32,
  wn: vec3<f32>,
  aniso_rot: f32,
  rt_triangles_len: u32,
) -> vec4<f32> {
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  if (prim_idx >= tri_cnt || (tri_off + prim_idx) >= rt_triangles_len) {
    return vec4<f32>(0.0);
  }
  let tri = rt_triangles[tri_off + prim_idx];
  let face_ln = oct_unpack_snorm2x16(tri.w2.y);
  let face_wn4 = rt_transform_normal(inst.world, face_ln);
  let is_backface = dot(face_wn4.xyz, wn) < 0.0;
  let face_t = oct_unpack_snorm2x16(tri.w2.z);
  let wt_raw = (inst.world * vec4<f32>(face_t, 0.0)).xyz;
  let t_proj = wt_raw - wn * dot(wt_raw, wn);
  let t_len2 = dot(t_proj, t_proj);
  if (t_len2 <= 1e-8) {
    return vec4<f32>(0.0);
  }
  let det_sign = face_wn4.w;
  let t_sign = select(1.0, -1.0, ((tri.w2.w >> 16u) & 1u) != 0u);
  let handedness = t_sign * det_sign;
  let t_base = t_proj * inverseSqrt(t_len2);
  let t0 = select(t_base, -t_base, is_backface);
  let b0 = cross(wn, t0) * handedness;
  if (abs(aniso_rot) <= 1e-5) {
    return vec4<f32>(t0, handedness);
  }
  let ca = cos(aniso_rot);
  let sa = sin(aniso_rot);
  let rot_t = lumen_safe_normalize(t0 * ca + b0 * sa, t0);
  return vec4<f32>(rot_t, handedness);
}

fn rt_effective_albedo(raw_albedo: vec3<f32>) -> vec3<f32> {
  return clamp(raw_albedo, vec3<f32>(0.0), vec3<f32>(0.96));
}

// Reconstruct previous-frame world position of hit_pos using SceneRtInstance.world and prev_world.
fn rt_prev_world_pos(inst: SceneRtInstance, hit_pos: vec3<f32>) -> vec3<f32> {
  let dp = hit_pos - inst.world[3].xyz;
  let c0 = inst.world[0].xyz;
  let c1 = inst.world[1].xyz;
  let c2 = inst.world[2].xyz;
  let lx = dot(dp, c0) / max(dot(c0, c0), 1e-8);
  let ly = dot(dp, c1) / max(dot(c1, c1), 1e-8);
  let lz = dot(dp, c2) / max(dot(c2, c2), 1e-8);
  return (inst.prev_world * vec4<f32>(lx, ly, lz, 1.0)).xyz;
}

fn rt_transform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec4<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let len2 = dot(wn, wn);
  let out_n = select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-12);
  return vec4<f32>(out_n, det_sign);
}

fn rt_decode_hit_uv(tri: SceneRtTriangle, bary: vec2<f32>) -> vec2<f32> {
  let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
  let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
  let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
  let w0 = 1.0 - bary.x - bary.y;
  return uv0 * w0 + uv1 * bary.x + uv2 * bary.y;
}

fn rt_apply_uv_xform(uv: vec2<f32>, inst: SceneRtInstance, flip_y: bool) -> vec2<f32> {
  let m = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  return select(m, vec2<f32>(m.x, 1.0 - m.y), flip_y);
}

fn rt_mirror_coord(c: f32) -> f32 {
  return 1.0 - abs(fract(c * 0.5) * 2.0 - 1.0);
}

// Samples t_rt_textures[slot] honoring per-material (U, V) address modes packed in mat_flags[16..19]:
//   0 = repeat (hardware s_rt_rep), 1 = clamp-to-edge (hardware s_lin), 2 = mirror-repeat.
fn rt_sample_tex(slot: u32, uv: vec2<f32>, lod: f32, mat_flags: u32) -> vec4<f32> {
  let addr_u = (mat_flags >> 16u) & 3u;
  let addr_v = (mat_flags >> 18u) & 3u;
  if (addr_u == 0u && addr_v == 0u) {
    return textureSampleLevel(t_rt_textures[slot], s_rt_rep, uv, lod);
  }
  if (addr_u != 0u && addr_v != 0u) {
    let su = select(uv.x, rt_mirror_coord(uv.x), addr_u == 2u);
    let sv = select(uv.y, rt_mirror_coord(uv.y), addr_v == 2u);
    return textureSampleLevel(t_rt_textures[slot], s_lin, vec2<f32>(su, sv), lod);
  }
  let dims = vec2<f32>(max(textureDimensions(t_rt_textures[slot], 0), vec2<u32>(1u)));
  let half_px = min(vec2<f32>(0.5) * exp2(clamp(lod, 0.0, 12.0)) / dims, vec2<f32>(0.499));
  var su = uv.x;
  var sv = uv.y;
  if (addr_u == 1u) {
    su = clamp(su, half_px.x, 1.0 - half_px.x);
  } else if (addr_u == 2u) {
    su = clamp(rt_mirror_coord(su), half_px.x, 1.0 - half_px.x);
  }
  if (addr_v == 1u) {
    sv = clamp(sv, half_px.y, 1.0 - half_px.y);
  } else if (addr_v == 2u) {
    sv = clamp(rt_mirror_coord(sv), half_px.y, 1.0 - half_px.y);
  }
  return textureSampleLevel(t_rt_textures[slot], s_rt_rep, vec2<f32>(su, sv), lod);
}

// Akenine-Moller / UE5 RayTracingCommon ray-cone base mip LOD (computed ONCE per hit; zero pow/sqrt).
fn rt_compute_base_mip_lod(
  tri: SceneRtTriangle,
  inst: SceneRtInstance,
  hit_t: f32,
  cone_spread: f32,
  ndotv: f32,
) -> f32 {
  let raw_q = tri.w2.w & 0xffffu;
  let signed_q = select(f32(raw_q), f32(raw_q) - 65536.0, raw_q >= 32768u);
  let tri_lod_bias = signed_q * (1.0 / 256.0);
  let sx2 = max(dot(inst.world[0].xyz, inst.world[0].xyz), 1e-6);
  let sy2 = max(dot(inst.world[1].xyz, inst.world[1].xyz), 1e-6);
  let sz2 = max(dot(inst.world[2].xyz, inst.world[2].xyz), 1e-6);
  let log_inst_scale = max(log2(sx2 * sy2 * sz2) * (1.0 / 6.0), -10.0);
  let uv_det = max(abs(inst.uv_xform0.x * inst.uv_xform0.w - inst.uv_xform0.y * inst.uv_xform0.z), 1e-6);
  let cone_w = max(hit_t * cone_spread, 1e-4);
  return tri_lod_bias
    + log2(max(cone_w / max(ndotv, 0.2), 1e-5))
    + 0.5 * log2(uv_det)
    - log_inst_scale;
}

fn rt_mip_lod_for_dims(base_lod: f32, tex_dims: vec2<u32>) -> f32 {
  let tex_area = f32(max(tex_dims.x * tex_dims.y, 1u));
  return clamp(base_lod + 0.5 * log2(tex_area), 0.0, 12.0);
}

fn rt_eval_alpha_candidate(
  inst_idx: u32,
  prim_idx: u32,
  bary: vec2<f32>,
  rt_triangles_len: u32,
) -> bool {
  if (inst_idx >= arrayLength(&rt_instances)) {
    return true;
  }
  let inst = rt_instances[inst_idx];
  let mat_flags = inst.geom.z;
  if ((mat_flags & RT_MAT_FLAG_ALPHA_MASKED) == 0u) {
    return true;
  }
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  var uv = vec2<f32>(0.5, 0.5);
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < rt_triangles_len) {
    uv = rt_decode_hit_uv(rt_triangles[tri_off + prim_idx], bary);
  }
  let flip_base = (mat_flags & RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
  let base_slot = inst.tex_slots.x & 0xffffu;
  var alpha = 1.0;
  if (base_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let uv_base = rt_apply_uv_xform(uv, inst, flip_base);
    alpha *= rt_sample_tex(base_slot, uv_base, 0.0, mat_flags).a;
  }
  if ((mat_flags & RT_MAT_FLAG_HAS_ALPHA_TEX) != 0u) {
    let alpha_slot = inst.tex_slots.z & 0xffffu;
    if (alpha_slot < SCENE_RT_TEX_TABLE_SIZE) {
      let uv_a = rt_apply_uv_xform(uv, inst, ((mat_flags >> 12u) & 1u) != 0u);
      let raw_a = rt_sample_tex(alpha_slot, uv_a, 0.0, mat_flags);
      let ch = inst.geom.w & 3u;
      let ind_a = select(
        select(raw_a.r, raw_a.g, ch == 1u),
        select(raw_a.b, raw_a.a, ch == 3u),
        ch >= 2u,
      );
      alpha *= ind_a;
    }
  }
  return alpha > inst.uv_xform1.w;
}

// UE 5.9.0 LumenHardwareRayTracingMaterials.cpp:25-38 & LumenHardwareRayTracingCommon.cpp:163 (meters):
const RT_SKIP_BACKFACE_HIT_DIST: f32 = 0.05;
const RT_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;
const RT_MIN_TRACE_DIST_SURFACE_CACHE: f32 = 0.10;

fn rt_hit_sidedness(
  inst_idx: u32,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  tri_len: u32,
) -> vec2<u32> {
  if (inst_idx >= arrayLength(&rt_instances)) {
    return vec2<u32>(0u, 0u);
  }
  let inst = rt_instances[inst_idx];
  let mat_flags = inst.geom.z;
  let is_two_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  var is_backface = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    let face_ln = oct_unpack_snorm2x16(tri.w2.y);
    let face_wn = rt_transform_normal(inst.world, face_ln).xyz;
    is_backface = dot(face_wn, ray_dir) > 0.0;
  }
  return vec2<u32>(select(0u, 1u, is_two_sided), select(0u, 1u, is_backface));
}

fn rt_trace_primary_masked_once(
  origin: vec3<f32>,
  rd: vec3<f32>,
  tmin: f32,
  tmax: f32,
  mask: u32,
) -> RayIntersection {
  var rq: ray_query;
  rayQueryInitialize(&rq, scene_tlas, RayDesc(0x00u, mask, tmin, tmax, origin, rd));
  let tri_len = arrayLength(&rt_triangles);
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 16u) {
      rayQueryConfirmIntersection(&rq);
      rayQueryTerminate(&rq);
      if (steps > 17u) {
        break;
      }
      continue;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (rt_eval_alpha_candidate(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
      }
    }
  }
  return rayQueryGetCommittedIntersection(&rq);
}

// UE 5.9.0 AvoidSelfIntersections = 3 (LumenHardwareRayTracingCommon.ush:1196-1231,
// LumenHardwareRayTracingMaterials.cpp:25-38):
//   - Skip first two-sided hit within RT_SKIP_TWO_SIDED_HIT_DIST (0.01m) by advancing TMin.
//   - Skip single-sided backface hits within RT_SKIP_BACKFACE_HIT_DIST (0.05m) via retrace.
//   - Bounded retrace loop shared by Screen Probe HWRT and Reflections HWRT.
fn rt_trace_primary_masked(
  origin: vec3<f32>,
  rd: vec3<f32>,
  tmin: f32,
  tmax: f32,
  mask: u32,
) -> RayIntersection {
  var hit = rt_trace_primary_masked_once(origin, rd, tmin, tmax, mask);
  if (hit.kind == RAY_QUERY_INTERSECTION_NONE || tmin >= RT_SKIP_BACKFACE_HIT_DIST) {
    return hit;
  }
  let tri_len = arrayLength(&rt_triangles);
  var skipped_two_sided = false;
  for (var iter = 0u; iter < 2u; iter = iter + 1u) {
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE || hit.t >= RT_SKIP_BACKFACE_HIT_DIST) {
      break;
    }
    let side = rt_hit_sidedness(hit.instance_custom_data, hit.primitive_index, rd, tri_len);
    var skip_dist = -1.0;
    if (side.x != 0u) {
      if (!skipped_two_sided && hit.t < RT_SKIP_TWO_SIDED_HIT_DIST) {
        skip_dist = hit.t + 0.0005;
        skipped_two_sided = true;
      }
    } else if (side.y != 0u && hit.t < RT_SKIP_BACKFACE_HIT_DIST) {
      skip_dist = max(hit.t + 0.0005, RT_SKIP_BACKFACE_HIT_DIST);
    }
    if (skip_dist <= 0.0 || skip_dist >= tmax) {
      break;
    }
    hit = rt_trace_primary_masked_once(origin, rd, skip_dist, tmax, mask);
  }
  return hit;
}

fn rt_eval_hit_surface(
  inst: SceneRtInstance,
  prim_idx: u32,
  bary: vec2<f32>,
  ray_dir: vec3<f32>,
  hit_t: f32,
  cone_spread: f32,
  rt_triangles_len: u32,
  need_spec_surface: bool,
) -> RtHitSurface {
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let mat_flags = inst.geom.z;
  let is_double_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;
  let lighting_channel_mask = rt_extract_lighting_channel_mask(mat_flags);

  var uv = vec2<f32>(0.5, 0.5);
  var wn = -ray_dir;
  var face_wn = -ray_dir;
  var det_sign = 1.0;
  var has_tri = false;
  var tri = SceneRtTriangle(vec4<u32>(0u), vec4<u32>(0u), vec4<u32>(0u));

  if (prim_idx < tri_cnt && (tri_off + prim_idx) < rt_triangles_len) {
    tri = rt_triangles[tri_off + prim_idx];
    uv = rt_decode_hit_uv(tri, bary);
    let n0 = oct_unpack_snorm2x16(tri.w1.z);
    let n1 = oct_unpack_snorm2x16(tri.w1.w);
    let n2 = oct_unpack_snorm2x16(tri.w2.x);
    let w0 = 1.0 - bary.x - bary.y;
    let ln_raw = n0 * w0 + n1 * bary.x + n2 * bary.y;
    let ln_len2 = dot(ln_raw, ln_raw);
    let face_ln = oct_unpack_snorm2x16(tri.w2.y);
    let ln = select(face_ln, ln_raw * inverseSqrt(ln_len2), ln_len2 > 1e-6);
    let wn4 = rt_transform_normal(inst.world, ln);
    let fwn4 = rt_transform_normal(inst.world, face_ln);
    wn = wn4.xyz;
    face_wn = fwn4.xyz;
    det_sign = wn4.w;
    has_tri = true;
  }

  let is_backface = has_tri && dot(face_wn, ray_dir) > 0.0;
  let _unused_need_spec = need_spec_surface;
  if (is_backface && !is_double_sided) {
    return RtHitSurface(
      vec3<f32>(0.0),
      inst.albedo_roughness.w,
      vec3<f32>(0.0),
      inst.emissive_metallic.w,
      -face_wn,
      1.0,
      vec4<f32>(0.0),
      mat_flags,
      vec2<f32>(0.0),
      SC_INVALID_MESH_CARDS,
      -face_wn,
      0.0,
      vec4<f32>(0.0),
      lighting_channel_mask,
    );
  }
  let eff_front = !is_backface;
  if (is_backface) {
    wn = -wn;
    face_wn = -face_wn;
  }
  // Prevent grazing smooth normals from dipping below the geometric plane.
  if (dot(wn, ray_dir) > 0.0) {
    wn = lumen_safe_normalize(wn - ray_dir * (dot(wn, ray_dir) + 0.05), face_wn);
  }

  let ndotv = clamp(abs(dot(face_wn, -ray_dir)), 0.05, 1.0);
  let flip_base = (mat_flags & RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
  let uv_base = rt_apply_uv_xform(uv, inst, flip_base);
  let base_lod = rt_compute_base_mip_lod(tri, inst, hit_t, cone_spread, ndotv);

  var albedo_raw = inst.albedo_roughness.rgb;
  if (has_tri && (mat_flags & RT_MAT_FLAG_USE_VERTEX_COLOR) != 0u) {
    let vc = tri.w2.w >> 17u;
    let vcol = vec3<f32>(
      f32(vc & 31u),
      f32((vc >> 5u) & 31u),
      f32((vc >> 10u) & 31u),
    ) * (1.0 / 31.0);
    albedo_raw *= vcol;
  }
  let base_slot = inst.tex_slots.x & 0xffffu;
  if (base_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let dims = textureDimensions(t_rt_textures[base_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    albedo_raw *= rt_sample_tex(base_slot, uv_base, lod, mat_flags).rgb;
  }

  var emissive = inst.emissive_metallic.rgb;
  let emissive_slot = inst.tex_slots.x >> 16u;
  if (emissive_slot < SCENE_RT_TEX_TABLE_SIZE && max(emissive.r, max(emissive.g, emissive.b)) > 1e-5) {
    let uv_em = rt_apply_uv_xform(uv, inst, ((mat_flags >> 11u) & 1u) != 0u);
    let dims = textureDimensions(t_rt_textures[emissive_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    emissive *= rt_sample_tex(emissive_slot, uv_em, lod, mat_flags).rgb;
  }

  var roughness = inst.albedo_roughness.w;
  var metallic = inst.emissive_metallic.w;
  let mr_slot = inst.tex_slots.y >> 16u;
  if (mr_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let uv_mr = rt_apply_uv_xform(uv, inst, ((mat_flags >> 10u) & 1u) != 0u);
    let dims = textureDimensions(t_rt_textures[mr_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    let mr = rt_sample_tex(mr_slot, uv_mr, lod, mat_flags);
    roughness = clamp(roughness * mr.g, 0.04, 1.0);
    metallic = saturate(metallic * mr.b);
  }

  var world_tangent = vec4<f32>(0.0);
  if (has_tri) {
    let face_t = oct_unpack_snorm2x16(tri.w2.z);
    let wt_raw = (inst.world * vec4<f32>(face_t, 0.0)).xyz;
    let t_proj = wt_raw - wn * dot(wt_raw, wn);
    let t_len2 = dot(t_proj, t_proj);
    let t_sign = select(1.0, -1.0, ((tri.w2.w >> 16u) & 1u) != 0u);
    let handedness = t_sign * det_sign;
    if (t_len2 > 1e-8) {
      let t0 = t_proj * inverseSqrt(t_len2);
      let t_vec = select(-t0, t0, eff_front);
      world_tangent = vec4<f32>(t_vec, handedness);
      let normal_slot = inst.tex_slots.y & 0xffffu;
      if ((mat_flags & RT_MAT_FLAG_HAS_NORMAL_MAP) != 0u && normal_slot < SCENE_RT_TEX_TABLE_SIZE) {
        let uv_n = rt_apply_uv_xform(uv, inst, ((mat_flags >> 9u) & 1u) != 0u);
        let dims = textureDimensions(t_rt_textures[normal_slot], 0);
        let lod = rt_mip_lod_for_dims(base_lod, dims);
        let raw_n = rt_sample_tex(normal_slot, uv_n, lod, mat_flags).xy * 2.0 - vec2<f32>(1.0);
        let n_scale_y_dec = unpack2x16float(inst.geom.w).y;
        let n_scale_y = select(inst.uv_xform1.z, n_scale_y_dec, (inst.geom.w >> 16u) != 0u);
        let n_xy = raw_n * vec2<f32>(inst.uv_xform1.z, n_scale_y);
        let n_z = sqrt(max(1.0 - dot(raw_n, raw_n), 1e-4));
        let n_ts = lumen_safe_normalize(vec3<f32>(n_xy, n_z), vec3<f32>(0.0, 0.0, 1.0));
        let b_vec = cross(wn, t_vec) * handedness;
        let pert = lumen_safe_normalize(t_vec * n_ts.x + b_vec * n_ts.y + wn * n_ts.z, wn);
        if (dot(pert, face_wn) > 0.05) {
          wn = pert;
          let tp2 = t_vec - wn * dot(t_vec, wn);
          let tp2_len2 = dot(tp2, tp2);
          if (tp2_len2 > 1e-8) {
            world_tangent = vec4<f32>(tp2 * inverseSqrt(tp2_len2), handedness);
          }
        }
      }
    }
  }

  let cc_packed = inst.tex_slots.z >> 16u;
  let cc_val = select(
    vec2<f32>(0.0),
    vec2<f32>(
      f32(cc_packed & 0xffu) * (1.0 / 255.0),
      clamp(f32((cc_packed >> 8u) & 0xffu) * (1.0 / 255.0), 0.04, 1.0),
    ),
    cc_packed != 0u && cc_packed != 0xffffu,
  );

  return RtHitSurface(
    rt_effective_albedo(albedo_raw),
    roughness,
    emissive,
    metallic,
    wn,
    0.0,
    inst.subsurface,
    mat_flags,
    cc_val,
    inst.tex_slots.w,
    face_wn,
    0.0,
    world_tangent,
    lighting_channel_mask,
  );
}

fn trace_hwrt_shadow(origin: vec3<f32>, sun_dir: vec3<f32>, max_dist: f32) -> f32 {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x04u, RT_MASK_OPAQUE_SHADOW, 0.004, max_dist, origin, sun_dir),
  );
  let tri_len = arrayLength(&rt_triangles);
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 16u) {
      rayQueryConfirmIntersection(&rq);
      rayQueryTerminate(&rq);
      if (steps > 17u) {
        break;
      }
      continue;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (rt_eval_alpha_candidate(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
        rayQueryTerminate(&rq);
      }
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
    return 0.0;
  }
  // UE 5.9.0 RayTracingLightingCommon.ush:239-256: Far Field shadow continuation when enabled.
  if (u_lumen.far_field0.x > 0.5) {
    let ff_tmax = max(max_dist, u_lumen.far_field0.z);
    var ff_rq: ray_query;
    rayQueryInitialize(
      &ff_rq,
      far_field_tlas,
      RayDesc(0x04u, RT_MASK_OPAQUE_SHADOW, 0.05, ff_tmax, origin, sun_dir),
    );
    rayQueryProceed(&ff_rq);
    let ff_hit = rayQueryGetCommittedIntersection(&ff_rq);
    if (ff_hit.kind != RAY_QUERY_INTERSECTION_NONE) {
      return 0.0;
    }
  }
  return 1.0;
}

// UE 5.9.0 `LumenHardwareRayTracingCommon.ush:123-140`:
// Clips near-field ray to NearFieldSceneRadius around camera and applies IGN dither to blend the
// near/far transition smoothly without hard rings.
fn rt_clip_and_dither_near_field(
  origin: vec3<f32>,
  rd: vec3<f32>,
  noise_coord: vec2<u32>,
  near_radius: f32,
  near_max_dist: f32,
  dither_scale: f32,
  frame_u: u32,
) -> f32 {
  if (near_radius <= 0.0) {
    return near_max_dist;
  }
  let rel = origin - u_lumen.cam_pos_maxdist.xyz;
  let b = dot(rel, rd);
  let c = dot(rel, rel) - near_radius * near_radius;
  let disc = b * b - c;
  if (disc <= 0.0) {
    return near_max_dist;
  }
  let sq = sqrt(disc);
  let t0 = -b - sq;
  let t1 = -b + sq;
  if (t0 < 0.0 && t1 > 0.0) {
    let fc = vec2<f32>(noise_coord) + vec2<f32>(f32(frame_u & 7u) * 5.588238);
    let ign = fract(52.9829189 * fract(dot(fc, vec2<f32>(0.06711056, 0.00583715))));
    return max(min(t1, near_max_dist) - ign * dither_scale, 0.05);
  }
  return near_max_dist;
}

// UE 5.9.0 `LumenHardwareRayTracingCommon.ush:1244-1267` `TraceSurfaceCacheFarFieldRay`:
// Traces miss-continuation segment `[max(near_end_t - 0.08, farFieldBias), farFieldMaxTraceDistance]`
// against the dedicated `ERayTracingSceneLayer::FarField` TLAS. Returns `vec4(radiance, hit_t)`
// with `hit_t < 0.0` on miss.
fn rt_trace_far_field_continuation_impl(
  origin: vec3<f32>,
  rd: vec3<f32>,
  near_end_t: f32,
  mask: u32,
  cone_spread: f32,
  base_seed: u32,
  allow_hit_lighting: bool,
  stoch: vec3<f32>,
  t_cloud_shadow: texture_2d<f32>,
  use_cloud_shadow: bool,
) -> vec4<f32> {
  if (u_lumen.far_field0.x <= 0.5) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let ff_max = max(u_lumen.far_field0.z, near_end_t + 1.0);
  let ff_bias = max(u_lumen.far_field0.w, 0.05);
  // UE 5.9.0 PullbackBias = 0.08m (8cm).
  let ff_tmin = max(near_end_t - 0.08, ff_bias);
  if (ff_tmin >= ff_max) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let occ_only = u_lumen.far_field0.y > 0.5;
  let ray_flags = select(0x01u, 0x05u, occ_only); // TERMINATE_ON_FIRST_HIT when occlusionOnly
  var rq: ray_query;
  rayQueryInitialize(&rq, far_field_tlas, RayDesc(ray_flags, mask, ff_tmin, ff_max, origin, rd));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  if (occ_only) {
    return vec4<f32>(0.0, 0.0, 0.0, hit.t);
  }
  let inst_idx = hit.instance_custom_data;
  if (inst_idx >= arrayLength(&far_field_instances)) {
    return vec4<f32>(0.0, 0.0, 0.0, hit.t);
  }
  let inst = far_field_instances[inst_idx];
  let hit_pos = origin + rd * hit.t;
  let tri_len = arrayLength(&rt_triangles);
  let sc_fast = lumen_eval_surface_cache_fast_ex(inst, hit.primitive_index, rd, hit_pos, tri_len);
  if (sc_fast.status < -0.5) {
    return vec4<f32>(0.0, 0.0, 0.0, hit.t);
  }
  if (sc_fast.status > 0.5) {
    return vec4<f32>(sc_fast.radiance, hit.t);
  }
  if (allow_hit_lighting) {
    let surf = rt_eval_hit_surface(inst, hit.primitive_index, hit.barycentrics, rd, hit.t, cone_spread, tri_len, false);
    if (surf.invalid_backface <= 0.5) {
      let rad = lumen_eval_hit_lighting_impl(
        hit_pos,
        -rd,
        surf,
        hit.t,
        ff_max,
        stoch,
        base_seed ^ 0x517cc1b7u,
        false,
        false,
        t_cloud_shadow,
        use_cloud_shadow,
      );
      return vec4<f32>(rad, hit.t);
    }
  }
  return vec4<f32>(max(inst.emissive_metallic.rgb, vec3<f32>(0.0)), hit.t);
}

fn rt_trace_far_field_continuation_cloud(
  origin: vec3<f32>,
  rd: vec3<f32>,
  near_end_t: f32,
  mask: u32,
  cone_spread: f32,
  base_seed: u32,
  allow_hit_lighting: bool,
  stoch: vec3<f32>,
  t_cloud_shadow: texture_2d<f32>,
) -> vec4<f32> {
  return rt_trace_far_field_continuation_impl(
    origin,
    rd,
    near_end_t,
    mask,
    cone_spread,
    base_seed,
    allow_hit_lighting,
    stoch,
    t_cloud_shadow,
    true,
  );
}

fn rt_trace_far_field_continuation(
  origin: vec3<f32>,
  rd: vec3<f32>,
  near_end_t: f32,
  mask: u32,
  cone_spread: f32,
  base_seed: u32,
  allow_hit_lighting: bool,
  stoch: vec3<f32>,
) -> vec4<f32> {
  return rt_trace_far_field_continuation_impl(
    origin,
    rd,
    near_end_t,
    mask,
    cone_spread,
    base_seed,
    allow_hit_lighting,
    stoch,
    t_sc_depth,
    false,
  );
}

fn rt_eval_distance_atten(d_sq: f32, inv_range_sq: f32, decay: f32) -> f32 {
  let safe_d = max(d_sq, 1e-4);
  let w = saturate(1.0 - (safe_d * inv_range_sq) * (safe_d * inv_range_sq));
  if (decay == 2.0) {
    return (w * w) / safe_d;
  }
  if (decay == 0.0) {
    return w * w;
  }
  let log_d = log2(safe_d);
  if (log_d < 0.0 && decay >= 2.0 * log2(1e-4) / log_d) {
    return (w * w) / 1e-4;
  }
  if (log_d > 0.0 && decay >= 254.0 / log_d) {
    return 0.0;
  }
  return (w * w) / max(pow(safe_d, 0.5 * decay), 1e-4);
}

fn rt_eval_spot_cone(cos_inner: f32, cos_outer: f32, cos_theta: f32) -> f32 {
  if (cos_inner <= cos_outer) {
    return step(cos_outer, cos_theta);
  }
  return smoothstep(cos_outer, cos_inner, cos_theta);
}

fn rt_eval_ggx_spec(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  ndl: f32,
) -> vec3<f32> {
  let h_raw = v + l;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 < 1e-8 || ndl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h = h_raw * inverseSqrt(h_len2);
  let ndv = max(dot(n, v), 1e-3);
  let ndh = max(dot(n, h), 0.0);
  let vdh = max(dot(v, h), 0.0);
  let a = max(roughness * roughness, 0.0016);
  let a2 = a * a;
  let denom = ndh * ndh * (a2 - 1.0) + 1.0;
  let d_term = a2 / max(PI * denom * denom, 1e-7);
  let vis_v = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
  let vis_l = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
  let vis = 0.5 / max(vis_v + vis_l, 1e-5);
  let one_m = 1.0 - vdh;
  let f5 = one_m * one_m * one_m * one_m * one_m;
  let fres = f0 + (vec3<f32>(1.0) - f0) * f5;
  return fres * (d_term * vis * ndl);
}

fn rt_eval_ggx_spec_aniso(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  anisotropy: f32,
  world_tangent: vec4<f32>,
  ndl: f32,
) -> vec3<f32> {
  if (abs(anisotropy) <= 0.001) {
    return rt_eval_ggx_spec(n, v, l, f0, roughness, ndl);
  }
  let h_raw = v + l;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 < 1e-8 || ndl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h = h_raw * inverseSqrt(h_len2);
  let ndv = max(dot(n, v), 1e-3);
  let ndh = max(dot(n, h), 0.0);
  let vdh = max(dot(v, h), 0.0);
  let t_raw = world_tangent.xyz - n * dot(world_tangent.xyz, n);
  let t_len2 = dot(t_raw, t_raw);
  let has_wt = t_len2 > 1e-6;
  let onb = lumen_onb(n);
  let t = select(onb[0], t_raw * inverseSqrt(t_len2), has_wt);
  let b_sign = select(1.0, world_tangent.w, abs(world_tangent.w) > 0.5);
  let b = select(onb[1], cross(n, t) * b_sign, has_wt);
  let a = max(roughness * roughness, 0.0016);
  let aniso = clamp(anisotropy, -0.98, 0.98);
  let ax = max(a * (1.0 + aniso), 0.0016);
  let ay = max(a * (1.0 - aniso), 0.0016);
  let xdh = dot(t, h);
  let ydh = dot(b, h);
  let a2 = ax * ay;
  let v_d = vec3<f32>(ay * xdh, ax * ydh, a2 * ndh);
  let v_d2 = dot(v_d, v_d);
  let d_term = (a2 * a2 * a2) / max(PI * v_d2 * v_d2, 1e-7);
  let xdv = dot(t, v);
  let ydv = dot(b, v);
  let xdl = dot(t, l);
  let ydl = dot(b, l);
  let vis_v = ndl * length(vec3<f32>(ax * xdv, ay * ydv, ndv));
  let vis_l = ndv * length(vec3<f32>(ax * xdl, ay * ydl, ndl));
  let vis = 0.5 / max(vis_v + vis_l, 1e-5);
  let one_m = 1.0 - vdh;
  let f5 = one_m * one_m * one_m * one_m * one_m;
  let fres = f0 + (vec3<f32>(1.0) - f0) * f5;
  return fres * (d_term * vis * ndl);
}

fn rt_eval_foliage_transmission(signed_ndl: f32, vdotl: f32) -> f32 {
  // UE 5.9 TwoSidedBxDF (ShadingModels.ush:953-959): Wrap = 0.5, D_GGX(a2 = 0.36, saturate(-VoL)).
  let wrap = saturate((0.5 - signed_ndl) / 2.25);
  let ndh = saturate(-vdotl);
  let a2 = 0.36;
  let denom = (ndh * a2 - ndh) * ndh + 1.0;
  let scatter = a2 / max(PI * denom * denom, 1e-12);
  return wrap * scatter;
}

fn rt_edge_form_factor(v1: vec3<f32>, v2: vec3<f32>) -> vec3<f32> {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  let rational = a / b;
  let theta_over_sin = select(
    0.5 * inverseSqrt(max(1.0 - x * x, 1e-7)) - rational,
    rational,
    x > 0.0,
  );
  return cross(v1, v2) * theta_over_sin;
}

// Exact analytic clipped-sphere cosine diffuse form factor for a rectangle (zero LTC textures).
fn rt_eval_rect_diffuse_ff(
  n: vec3<f32>,
  tw_pos: vec3<f32>,
  center: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  flip_winding: bool,
) -> f32 {
  let r0 = center - half_w - half_h - tw_pos;
  let r1_raw = center + half_w - half_h - tw_pos;
  let r2 = center + half_w + half_h - tw_pos;
  let r3_raw = center - half_w + half_h - tw_pos;
  let r1 = select(r1_raw, r3_raw, flip_winding);
  let r3 = select(r3_raw, r1_raw, flip_winding);
  let fallback = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.x) < 0.9);
  let tangent = lumen_safe_normalize(cross(fallback, n), vec3<f32>(1.0, 0.0, 0.0));
  let bitangent = -cross(n, tangent);
  let to_local = transpose(mat3x3<f32>(tangent, bitangent, n));
  let c0 = lumen_safe_normalize(to_local * r0, vec3<f32>(0.0, 0.0, 1.0));
  let c1 = lumen_safe_normalize(to_local * r1, vec3<f32>(0.0, 0.0, 1.0));
  let c2 = lumen_safe_normalize(to_local * r2, vec3<f32>(0.0, 0.0, 1.0));
  let c3 = lumen_safe_normalize(to_local * r3, vec3<f32>(0.0, 0.0, 1.0));
  let vf =
    rt_edge_form_factor(c0, c1) +
    rt_edge_form_factor(c1, c2) +
    rt_edge_form_factor(c2, c3) +
    rt_edge_form_factor(c3, c0);
  let mag = length(vf);
  return max((mag * mag + vf.z) / (mag + 1.0), 0.0);
}

// Karis / UE representative-point analytic specular approximation for Rect area lights.
fn rt_eval_rect_spec(
  n: vec3<f32>,
  v: vec3<f32>,
  tw_pos: vec3<f32>,
  center: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_n: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
) -> vec3<f32> {
  let r_dir = reflect(-v, n);
  let denom = dot(r_dir, light_n);
  var closest = center;
  if (abs(denom) > 1e-4) {
    let t = dot(center - tw_pos, light_n) / denom;
    let plane_pt = select(center, tw_pos + r_dir * t, t > 0.0);
    let rel = plane_pt - center;
    let hw_len2 = max(dot(half_w, half_w), 1e-6);
    let hh_len2 = max(dot(half_h, half_h), 1e-6);
    let u = clamp(dot(rel, half_w) / hw_len2, -1.0, 1.0);
    let w = clamp(dot(rel, half_h) / hh_len2, -1.0, 1.0);
    closest = center + half_w * u + half_h * w;
  }
  let to_rep = closest - tw_pos;
  let dist_sq = max(dot(to_rep, to_rep), 1e-4);
  let dist = sqrt(dist_sq);
  let l_rep = to_rep / dist;
  let ndl = max(dot(n, l_rep), 0.0);
  if (ndl <= 0.001) {
    return vec3<f32>(0.0);
  }
  let hw_len = sqrt(max(dot(half_w, half_w), 1e-6));
  let hh_len = sqrt(max(dot(half_h, half_h), 1e-6));
  let area = 4.0 * hw_len * hh_len;
  let cos_l = max(abs(dot(light_n, -l_rep)), 0.05);
  let solid_angle = min((area * cos_l) / dist_sq, 2.0 * PI);
  let eff_radius = sqrt(area / PI);
  let a = max(roughness * roughness, 0.0016);
  let a_prime = clamp(a + eff_radius / (2.0 * dist), 0.0016, 1.0);
  let norm_e = (a * a) / max(a_prime * a_prime, 1e-5);
  return rt_eval_ggx_spec(n, v, l_rep, f0, sqrt(a_prime), ndl) * norm_e * (solid_angle / PI);
}

fn rt_jitter_cone_dir(dir: vec3<f32>, sin_half_angle: f32, u: vec2<f32>) -> vec3<f32> {
  if (sin_half_angle <= 1e-5) {
    return dir;
  }
  let onb = lumen_onb(dir);
  let r = sqrt(saturate(u.x)) * sin_half_angle;
  let phi = 2.0 * PI * u.y;
  let offset = onb[0] * (r * cos(phi)) + onb[1] * (r * sin(phi));
  return lumen_safe_normalize(dir + offset, dir);
}

// Unified UE 5.8.1 Hit Lighting shared across Screen Probe HWRT (018), Reflections HWRT (020),
// and Sparse Radiance Cache trace (013):
//   - Stackless 3D s_light_tree BVH walk over Directional / Point / Spot / Rect lights
//   - UE ApplyPositionBias + ShadowMode=2 soft area shadows with alpha-masked AnyHit
//   - Full Diffuse + GGX Direct Specular (when eval_specular is true)
//   - UE TwoSidedBxDF back-lit foliage transmission with -N shadow bias (no self-shadowing)
fn rt_light_cast_shadow(light: SceneLightGpu) -> bool {
  return (light.flags_meta.y & 1u) != 0u;
}

fn rt_light_indirect_scale(light: SceneLightGpu) -> f32 {
  if ((light.flags_meta.y & 2u) == 0u) {
    return 1.0;
  }
  return max(unpack2x16float(light.flags_meta.y).y, 0.0);
}

const WLG_NUM_CLIPMAPS: u32 = 8u;
const WLG_RESOLUTION: u32 = 16u;
const WLG_FIRST_EXTENT: f32 = 16.0;
const WLG_MAX_COUNT: u32 = 128u;
const WLG_TOTAL_CELLS: u32 = 32768u;
const WLG_UNBOUNDED_COUNT_IDX: u32 = 32768u;
const WLG_UNBOUNDED_LIST_BASE: u32 = 32769u;
const WLG_MAX_UNBOUNDED: u32 = 256u;
const WLG_DATA_BASE: u32 = 33025u;
const WLG_MIN_SAMPLE_WEIGHT: f32 = 0.001;
const WLG_ATTEN_FALLOFF: f32 = 0.18;

fn rt_wlg_clipmap_index(rel: vec3<f32>) -> u32 {
  let d = max(abs(rel.x), max(abs(rel.y), abs(rel.z)));
  if (d <= WLG_FIRST_EXTENT) {
    return 0u;
  }
  return u32(ceil(log2(d / WLG_FIRST_EXTENT)));
}

fn rt_wlg_cell_index(rel: vec3<f32>, clipmap: u32) -> u32 {
  let ext = WLG_FIRST_EXTENT * f32(1u << clipmap);
  let coord = clamp(
    vec3<i32>(floor(f32(WLG_RESOLUTION) * (rel + vec3<f32>(ext)) / (2.0 * ext))),
    vec3<i32>(0),
    vec3<i32>(i32(WLG_RESOLUTION) - 1),
  );
  return u32(coord.x)
    + WLG_RESOLUTION * (u32(coord.y) + WLG_RESOLUTION * (u32(coord.z) + WLG_RESOLUTION * clipmap));
}

// UE 5.9.0 `LightCulling.ush:60-71` `SmoothFalloffMask`: smooth blend out near energy cull threshold.
fn rt_smooth_falloff_mask(x: f32, threshold: f32) -> f32 {
  if (x <= 0.0) {
    return 0.0;
  }
  let r = threshold / x;
  let r2 = r * r;
  let m = saturate(1.0 - r2 * r2);
  return m * m;
}

fn rt_eval_clearcoat_layer(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  cc: vec2<f32>,
  ndl: f32,
  base_brdf: vec3<f32>,
) -> vec3<f32> {
  if (cc.x <= 0.001 || ndl <= 0.0) {
    return base_brdf;
  }
  let h_raw = v + l;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 < 1e-8) {
    return base_brdf;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let ndh = max(dot(n, h), 0.0);
  let vdh = max(dot(v, h), 0.0);
  let a = max(cc.y * cc.y, 0.0016);
  let a2 = a * a;
  let denom = ndh * ndh * (a2 - 1.0) + 1.0;
  let d_term = a2 / max(PI * denom * denom, 1e-7);
  let vis = 0.25 / max(vdh * vdh, 1e-4);
  let om = 1.0 - vdh;
  let f5 = om * om * om * om * om;
  let cc_f = 0.04 + 0.96 * f5;
  return base_brdf * (1.0 - cc.x * cc_f) + vec3<f32>(cc.x * cc_f * d_term * vis * ndl);
}

fn rt_eval_rect_clearcoat(
  n: vec3<f32>,
  v: vec3<f32>,
  tw_pos: vec3<f32>,
  center: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_n: vec3<f32>,
  cc: vec2<f32>,
  base_brdf: vec3<f32>,
) -> vec3<f32> {
  if (cc.x <= 0.001) {
    return base_brdf;
  }
  let r_dir = reflect(-v, n);
  let denom = dot(r_dir, light_n);
  var closest = center;
  if (abs(denom) > 1e-4) {
    let t = dot(center - tw_pos, light_n) / denom;
    let plane_pt = select(center, tw_pos + r_dir * t, t > 0.0);
    let rel = plane_pt - center;
    let hw_len2 = max(dot(half_w, half_w), 1e-6);
    let hh_len2 = max(dot(half_h, half_h), 1e-6);
    let u = clamp(dot(rel, half_w) / hw_len2, -1.0, 1.0);
    let w = clamp(dot(rel, half_h) / hh_len2, -1.0, 1.0);
    closest = center + half_w * u + half_h * w;
  }
  let to_rep = closest - tw_pos;
  let dist_sq = max(dot(to_rep, to_rep), 1e-4);
  let dist = sqrt(dist_sq);
  let l_rep = to_rep / dist;
  let ndl = max(dot(n, l_rep), 0.0);
  if (ndl <= 0.001) {
    return base_brdf;
  }
  let hw_len = sqrt(max(dot(half_w, half_w), 1e-6));
  let hh_len = sqrt(max(dot(half_h, half_h), 1e-6));
  let area = 4.0 * hw_len * hh_len;
  let cos_l = max(abs(dot(light_n, -l_rep)), 0.05);
  let solid_angle = min((area * cos_l) / dist_sq, 2.0 * PI);
  let eff_radius = sqrt(area / PI);
  let a = max(cc.y * cc.y, 0.0016);
  let a_prime = clamp(a + eff_radius / (2.0 * dist), 0.0016, 1.0);
  let norm_e = (a * a) / max(a_prime * a_prime, 1e-5);
  let h_raw = v + l_rep;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 < 1e-8) {
    return base_brdf;
  }
  let h = h_raw * inverseSqrt(h_len2);
  let om = 1.0 - max(dot(v, h), 0.0);
  let f5 = om * om * om * om * om;
  let cc_f = 0.04 + 0.96 * f5;
  let cc_lobe = rt_eval_clearcoat_layer(
    n,
    v,
    l_rep,
    vec2<f32>(cc.x, sqrt(a_prime)),
    ndl,
    vec3<f32>(0.0),
  ) * (norm_e * (solid_angle / PI));
  return base_brdf * (1.0 - cc.x * cc_f) + cc_lobe;
}

// UE 5.9.0 `RayTracingLightingCommon.ush:156-396` `ComputeDirectLighting`:
// evaluates a single light deterministically (zero RIS multi-light variance), applying UE
// `PassesLightGridEnergyCull` + `SmoothFalloffMask` on WorldLightGrid local lights and
// volumetric cloud shadows on directional lights (skipping HWRT shadow rays when occluded).
fn rt_eval_single_hit_light_cloud(
  li: u32,
  tw_pos: vec3<f32>,
  hit_n: vec3<f32>,
  view_dir: vec3<f32>,
  sh_origin_front: vec3<f32>,
  sh_origin_back: vec3<f32>,
  diffuse_albedo: vec3<f32>,
  trans_albedo: vec3<f32>,
  f0: vec3<f32>,
  roughness: f32,
  clearcoat: vec2<f32>,
  anisotropy: f32,
  world_tangent: vec4<f32>,
  is_foliage: bool,
  trans_a: f32,
  max_dist: f32,
  ray_seed: u32,
  frame_u: u32,
  eval_specular: bool,
  apply_energy_cull: bool,
  lighting_channel_mask: u32,
  t_cloud_shadow: texture_2d<f32>,
  use_cloud_shadow: bool,
) -> vec3<f32> {
  let light = s_lights[li];
  let light_channel_mask = light.flags_meta.w & 0x7u;
  if ((lighting_channel_mask & light_channel_mask) == 0u) {
    return vec3<f32>(0.0);
  }
  let indirect_scale = rt_light_indirect_scale(light);
  let intensity = light.direction_intensity.w * indirect_scale;
  if (intensity <= 1e-5) {
    return vec3<f32>(0.0);
  }
  let casts_shadow = rt_light_cast_shadow(light);
  let kind = light.flags_meta.x;
  var lcol = light.color_outer_cos.rgb * intensity;
  if (
    kind == 0u &&
    u_lumen.solar_transmittance.w >= -0.5 &&
    li == u32(u_lumen.solar_transmittance.w + 0.5)
  ) {
    lcol *= u_lumen.solar_transmittance.rgb;
  }
  let cam_pos_tw = u_lumen.cam_pos_maxdist.xyz;
  lcol *= rt_eval_light_modulation(li, light, tw_pos, cam_pos_tw);
  if (max(lcol.r, max(lcol.g, lcol.b)) <= 1e-6) {
    return vec3<f32>(0.0);
  }
  let h_rnd = lumen_pcg3d(vec3<u32>(ray_seed, li, frame_u));
  let u_sh = vec2<f32>(h_rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);

  if (kind == 0u) {
    let d_len = length(light.direction_intensity.xyz);
    let l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
    if (use_cloud_shadow) {
      let cloud_t = lumen_cloud_shadow(l, tw_pos, t_cloud_shadow, u_lumen);
      if (cloud_t <= 0.001) {
        return vec3<f32>(0.0);
      }
      lcol *= cloud_t;
    }
    let signed_ndl = dot(hit_n, l);
    let sin_r = clamp(light.source_ext.w, 0.00465, 0.12);
    var c_dir = vec3<f32>(0.0);
    var sh_o = sh_origin_front;
    var sh_d = l;
    if (signed_ndl > 0.002) {
      sh_d = rt_jitter_cone_dir(l, sin_r, u_sh);
      if (dot(sh_d, hit_n) <= 0.005) {
        sh_d = l;
      }
      var brdf = (diffuse_albedo / PI) * signed_ndl;
      if (eval_specular) {
        brdf += rt_eval_ggx_spec_aniso(hit_n, view_dir, l, f0, roughness, anisotropy, world_tangent, signed_ndl);
        brdf = rt_eval_clearcoat_layer(hit_n, view_dir, l, clearcoat, signed_ndl, brdf);
      }
      c_dir = brdf * lcol;
    } else if (is_foliage && trans_a > 1e-4 && signed_ndl < -0.002) {
      sh_o = sh_origin_back;
      sh_d = rt_jitter_cone_dir(l, sin_r, u_sh);
      if (dot(sh_d, hit_n) >= -0.005) {
        sh_d = l;
      }
      let thin_t = rt_eval_foliage_transmission(signed_ndl, dot(view_dir, l));
      c_dir = trans_albedo * thin_t * lcol;
    }
    if (lumen_luma(c_dir) <= 1e-6) {
      return vec3<f32>(0.0);
    }
    if (!casts_shadow) {
      return c_dir;
    }
    return c_dir * trace_hwrt_shadow(sh_o, sh_d, max_dist);
  }

  if (kind == 3u) {
    let center = light.position_range.xyz;
    let hw_len = max(light.position_range.w, 1e-4);
    let hh_len = max(light.extra.w, 1e-4);
    let half_w = light.direction_intensity.xyz * hw_len;
    let half_h = light.extra.xyz * hh_len;
    let ln_raw = cross(half_w, half_h);
    let ln_len2 = dot(ln_raw, ln_raw);
    if (ln_len2 < 1e-10) {
      return vec3<f32>(0.0);
    }
    let side = dot(ln_raw, tw_pos - center);
    let two_sided = (light.flags_meta.z & 1u) != 0u;
    if (!two_sided && side <= 0.0) {
      return vec3<f32>(0.0);
    }
    var smooth_mask = 1.0;
    if (apply_energy_cull) {
      let to_c = center - tw_pos;
      let d_sq = max(dot(to_c, to_c), 0.01);
      let est = (lumen_luma(lcol) * 4.0 * hw_len * hh_len) / (PI * d_sq);
      if (est < WLG_MIN_SAMPLE_WEIGHT) {
        return vec3<f32>(0.0);
      }
      smooth_mask = rt_smooth_falloff_mask(est, WLG_MIN_SAMPLE_WEIGHT * (1.0 + WLG_ATTEN_FALLOFF));
    }
    let flip_w = side < 0.0;
    let ff_front = rt_eval_rect_diffuse_ff(hit_n, tw_pos, center, half_w, half_h, flip_w);
    var ff_back = 0.0;
    if (is_foliage && trans_a > 1e-4) {
      ff_back = rt_eval_rect_diffuse_ff(-hit_n, tw_pos, center, half_w, half_h, flip_w);
    }
    if (ff_front <= 1e-4 && ff_back <= 1e-4) {
      return vec3<f32>(0.0);
    }
    let sample_pt = center + half_w * (u_sh.x * 2.0 - 1.0) + half_h * (u_sh.y * 2.0 - 1.0);
    let to_sh = sample_pt - tw_pos;
    let sh_len = length(to_sh);
    if (sh_len < 1e-4) {
      return vec3<f32>(0.0);
    }
    let sh_dir = to_sh / sh_len;
    let sh_max = max(sh_len - 0.02, 0.006);
    var acc = vec3<f32>(0.0);
    if (ff_front > 1e-4) {
      var brdf_rect = diffuse_albedo * ff_front;
      if (eval_specular) {
        let light_n = ln_raw * inverseSqrt(ln_len2) * select(1.0, -1.0, flip_w);
        brdf_rect += rt_eval_rect_spec(hit_n, view_dir, tw_pos, center, half_w, half_h, light_n, f0, roughness);
        brdf_rect = rt_eval_rect_clearcoat(hit_n, view_dir, tw_pos, center, half_w, half_h, light_n, clearcoat, brdf_rect);
      }
      let c_f = brdf_rect * (lcol * smooth_mask);
      if (lumen_luma(c_f) > 1e-6) {
        let vis = select(1.0, trace_hwrt_shadow(sh_origin_front, sh_dir, sh_max), casts_shadow);
        acc += c_f * vis;
      }
    }
    if (ff_back > 1e-4) {
      let c_b = trans_albedo * lcol * (ff_back * smooth_mask);
      if (lumen_luma(c_b) > 1e-6) {
        let vis_b = select(1.0, trace_hwrt_shadow(sh_origin_back, sh_dir, sh_max), casts_shadow);
        acc += c_b * vis_b;
      }
    }
    return acc;
  }

  // Point (kind==1) or Spot (kind==2) light.
  let to_light = light.position_range.xyz - tw_pos;
  let raw_d_sq = dot(to_light, to_light);
  let range = light.position_range.w;
  if (range > 0.0 && range < 1e8 && raw_d_sq >= range * range) {
    return vec3<f32>(0.0);
  }
  let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
  var atten = rt_eval_distance_atten(raw_d_sq, inv_rng_sq, light.extra.y);
  var smooth_mask = 1.0;
  if (apply_energy_cull) {
    let est = (lumen_luma(lcol) * atten) / PI;
    if (est < WLG_MIN_SAMPLE_WEIGHT) {
      return vec3<f32>(0.0);
    }
    smooth_mask = rt_smooth_falloff_mask(est, WLG_MIN_SAMPLE_WEIGHT * (1.0 + WLG_ATTEN_FALLOFF));
  }
  let dist = sqrt(max(raw_d_sq, 1e-4));
  let l = to_light / dist;
  let signed_ndl = dot(hit_n, l);
  let front_lit = signed_ndl > 0.002;
  let back_lit = is_foliage && trans_a > 1e-4 && signed_ndl < -0.002;
  if (!front_lit && !back_lit) {
    return vec3<f32>(0.0);
  }
  if (kind == 2u) {
    let sd_len = length(light.direction_intensity.xyz);
    let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
    let cos_theta = dot(-l, spot_dir);
    let outer_cos = light.color_outer_cos.w;
    let inner_cos = max(light.extra.x, outer_cos);
    atten *= rt_eval_spot_cone(inner_cos, outer_cos, cos_theta);
  }
  if (atten <= 1e-5) {
    return vec3<f32>(0.0);
  }
  let radiance = lcol * (atten * smooth_mask);
  var c_loc = vec3<f32>(0.0);
  var sh_o = sh_origin_front;
  if (front_lit) {
    var brdf = (diffuse_albedo / PI) * signed_ndl;
    if (eval_specular) {
      brdf += rt_eval_ggx_spec_aniso(hit_n, view_dir, l, f0, roughness, anisotropy, world_tangent, signed_ndl);
      brdf = rt_eval_clearcoat_layer(hit_n, view_dir, l, clearcoat, signed_ndl, brdf);
    }
    c_loc = brdf * radiance;
  } else {
    sh_o = sh_origin_back;
    let thin_t = rt_eval_foliage_transmission(signed_ndl, dot(view_dir, l));
    c_loc = trans_albedo * thin_t * radiance;
  }
  if (lumen_luma(c_loc) <= 1e-6) {
    return vec3<f32>(0.0);
  }
  if (!casts_shadow) {
    return c_loc;
  }
  let src_r = clamp(light.source_ext.w, 0.0, dist * 0.45);
  var sh_target = light.position_range.xyz;
  if (src_r > 1e-4) {
    let onb = lumen_onb(l);
    let r_d = sqrt(saturate(u_sh.x)) * src_r;
    let phi_d = 2.0 * PI * u_sh.y;
    sh_target += onb[0] * (r_d * cos(phi_d)) + onb[1] * (r_d * sin(phi_d));
  }
  let sh_vec = sh_target - tw_pos;
  let sh_len = max(length(sh_vec), 1e-4);
  let vis_l = trace_hwrt_shadow(sh_o, sh_vec / sh_len, max(sh_len - 0.02, 0.006));
  return c_loc * vis_l;
}

// UE 5.9.0 LumenHardwareRayTracingCommon.ush:938-947:
// Sample Surface Cache `IndirectLighting` atlas for off-screen Hit Lighting multi-bounce
// when Sparse Radiance Cache has no marked/valid probes covering `world_pos`.
// Returns `vec4(irradiance / PI, valid_flag)` in the same radiance-equivalent unit as `rc_mb`.
fn sample_lumen_card_indirect_ex(
  card: GpuCardData,
  mc_pos: vec3<f32>,
  mostly_two_sided: bool,
) -> vec4<f32> {
  let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
  let packed_axes = packed_meta & 0x1ffu;
  let has_pages = ((packed_meta >> 24u) & 1u) != 0u;
  let is_far_field_card = ((packed_meta >> 25u) & 1u) != 0u;
  let pages_x = card.page_meta.x & 0xffffu;
  let pages_y = (card.page_meta.x >> 16u) & 0xffffu;
  if (!has_pages || pages_x == 0u || pages_y == 0u) {
    return vec4<f32>(0.0);
  }

  let local_p = scf_shuffle_axes(mc_pos - card.mc_origin_axes.xyz, packed_axes);
  let local_ext = max(scf_shuffle_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
  let card_uv = vec2<f32>(
    (local_p.x / local_ext.x) * 0.5 + 0.5,
    -(local_p.y / local_ext.y) * 0.5 + 0.5,
  );
  if (card_uv.x < -0.02 || card_uv.x > 1.02 || card_uv.y < -0.02 || card_uv.y > 1.02) {
    return vec4<f32>(0.0);
  }
  let clamped_uv = clamp(card_uv, vec2<f32>(0.0), vec2<f32>(0.999999));
  let v_coord = clamped_uv * vec2<f32>(f32(pages_x), f32(pages_y));
  let v_page = min(vec2<u32>(floor(v_coord)), vec2<u32>(pages_x - 1u, pages_y - 1u));
  let pt_idx = card.page_meta.y + v_page.x + v_page.y * pages_x;
  if (pt_idx >= arrayLength(&s_page_table)) {
    return vec4<f32>(0.0);
  }
  let pt = s_page_table[pt_idx];
  let res_x = 1u << ((pt.x >> 24u) & 0xfu);
  let res_y = 1u << ((pt.x >> 28u) & 0xfu);
  if (res_x < 8u || res_y < 8u) {
    return vec4<f32>(0.0);
  }

  let bias_px = vec2<f32>(f32((pt.x & 0xfffu) * 8u), f32(((pt.x >> 12u) & 0xfffu) * 8u));
  let scale_px = vec2<f32>(f32(min(res_x, 128u)), f32(min(res_y, 128u)));
  let page_uv = fract(v_coord);
  let coord_in_page = clamp(
    page_uv * scale_px,
    vec2<f32>(0.5),
    scale_px - vec2<f32>(0.5 + 1.0 / 512.0),
  );
  let atlas_px = bias_px + coord_in_page;

  let raw_query_depth = 0.5 - 0.5 * (local_p.z / local_ext.z);
  if (raw_query_depth < -0.1 || raw_query_depth > 1.1) {
    return vec4<f32>(0.0);
  }
  let query_depth = saturate(raw_query_depth);
  let card_depth_range = 2.0 * local_ext.z;
  let base_depth_bias = select(0.10, 10.0, is_far_field_card);
  let depth_bias = max(base_depth_bias, card.mc_extent_texel.w * 2.0) + select(0.0, 0.50, mostly_two_sided);

  let min_i = vec2<i32>(bias_px);
  let max_i = min_i + vec2<i32>(scale_px) - vec2<i32>(1, 1);
  let f = atlas_px - vec2<f32>(0.5);
  let base_i = vec2<i32>(floor(f));
  let frac = saturate(fract(f));

  var irr_acc = vec3<f32>(0.0);
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let c = clamp(base_i + vec2<i32>(dx, dy), min_i, max_i);
      let d = textureLoad(t_sc_depth, c, 0).r;
      if (d >= SC_DEPTH_INVALID) {
        continue;
      }
      let err_m = abs(d - query_depth) * card_depth_range;
      if (err_m > depth_bias) {
        continue;
      }
      let depth_w = clamp(1.0 - err_m / max(depth_bias, 1e-4), 0.05, 1.0);
      let w = wx * wy * depth_w;
      let raw_ind = textureLoad(t_sc_indirect, c, 0).rgb;
      irr_acc += max(raw_ind, vec3<f32>(0.0)) * (1.0 / PI) * w;
      w_acc += w;
    }
  }
  if (w_acc > 1e-5) {
    // UE 5.9.0 LumenHardwareRayTracingCommon.ush:865-950: t_sc_indirect is stored pre-exposed
    // by CachedLightingPreExposure; undo it with oneOverCachedLightingPreExposure (far_field1.w).
    let inv_pre_exp = select(1.0, u_lumen.far_field1.w, u_lumen.far_field1.w > 0.0);
    return vec4<f32>((irr_acc / w_acc) * inv_pre_exp, w_acc);
  }
  return vec4<f32>(0.0);
}

fn sample_lumen_mesh_cards_indirect(
  mesh_cards_index: u32,
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
) -> vec4<f32> {
  let num_mc = arrayLength(&s_mesh_cards);
  let num_cards = arrayLength(&s_cards);
  if (mesh_cards_index == SC_INVALID_MESH_CARDS || mesh_cards_index >= num_mc) {
    return vec4<f32>(0.0);
  }
  let mc = s_mesh_cards[mesh_cards_index];
  let mc_origin = vec3<f32>(mc.rot0_origin_x.w, mc.rot1_origin_y.w, mc.rot2_origin_z.w);
  let rel = world_pos - mc_origin;
  let mc_pos = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, rel),
    dot(mc.rot1_origin_y.xyz, rel),
    dot(mc.rot2_origin_z.xyz, rel),
  );
  let mc_n_raw = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, world_normal),
    dot(mc.rot1_origin_y.xyz, world_normal),
    dot(mc.rot2_origin_z.xyz, world_normal),
  );
  let mc_n_len = length(mc_n_raw);
  let mc_n = select(vec3<f32>(0.0, 1.0, 0.0), mc_n_raw / mc_n_len, mc_n_len > 1e-5);
  let axis_w = mc_n * mc_n;
  let card_offset = mc.meta_lookup01.x;
  let mostly_two_sided = ((mc.meta_lookup01.y >> 17u) & 1u) != 0u;

  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var axis = 0u; axis < 3u; axis = axis + 1u) {
    let comp = select(select(mc_n.z, mc_n.y, axis == 1u), mc_n.x, axis == 0u);
    let aw = select(select(axis_w.z, axis_w.y, axis == 1u), axis_w.x, axis == 0u);
    if (aw < 1e-4) {
      continue;
    }
    let dir_idx = axis * 2u + select(0u, 1u, comp >= 0.0);
    var mask = scf_lookup_mask(mc, dir_idx);
    while (mask != 0u) {
      let bit = scf_ctz32(mask);
      mask = mask & ~(1u << bit);
      let card_idx = card_offset + bit;
      if (card_idx >= num_cards) {
        continue;
      }
      let s = sample_lumen_card_indirect_ex(s_cards[card_idx], mc_pos, mostly_two_sided);
      if (s.w > 1e-5) {
        let w = aw * s.w;
        irr_sum += s.rgb * w;
        w_sum += w;
      }
    }
  }
  if (w_sum > 1e-5) {
    return vec4<f32>(irr_sum / w_sum, 1.0);
  }
  return vec4<f32>(0.0);
}

// Unified UE 5.9.0 Hit Lighting shared across Screen Probe HWRT, Reflections HWRT,
// and Sparse Radiance Cache trace:
//   - UE 5.9.0 WorldLightGrid (8 clipmaps x 16^3 cells, deterministic direct lighting, zero RIS variance)
//   - UE ApplyPositionBias + ShadowMode=2 soft area shadows with alpha-masked AnyHit
//   - Full Diffuse + GGX Direct Specular (when eval_specular is true)
//   - UE TwoSidedBxDF back-lit foliage transmission with -N shadow bias
//   - Multi-bounce RC term: (DiffuseAndSubsurface + 0.45 * F0 * include_rc_spec) * RC
fn lumen_eval_hit_lighting_impl(
  hit_pos: vec3<f32>,
  view_dir: vec3<f32>,
  surf: RtHitSurface,
  hit_t: f32,
  max_dist: f32,
  stoch: vec3<f32>,
  ray_seed: u32,
  eval_specular: bool,
  include_rc_spec: bool,
  t_cloud_shadow: texture_2d<f32>,
  use_cloud_shadow: bool,
) -> vec3<f32> {
  if ((surf.mat_flags & RT_MAT_FLAG_UNLIT) != 0u) {
    return surf.albedo + surf.emissive;
  }

  let hit_n = surf.world_normal;
  let is_foliage = (surf.mat_flags & RT_MAT_FLAG_TWO_SIDED_FOLIAGE) != 0u;
  let trans_a = select(0.0, saturate(surf.subsurface.w), is_foliage);
  let trans_albedo = trans_a * (1.0 - surf.metallic) * surf.subsurface.rgb;
  let diffuse_albedo = surf.albedo * (1.0 - surf.metallic);
  let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);

  // hit_pos, cam_pos, s_lights, and WorldLightGrid are all in translated-world space.
  // UE 5.9.0 ApplyPositionBias: bias shadow rays along geometric normal (prevents normal-map self-shadowing).
  let tw_pos = hit_pos;
  let wlg_origin = u_lumen.cam_pos_maxdist.xyz;
  let sh_bias = 0.012 + hit_t * 0.0008;
  let geom_n = select(hit_n, surf.geometry_normal, dot(surf.geometry_normal, surf.geometry_normal) > 0.5);
  let sh_origin_front = hit_pos + geom_n * sh_bias;
  let sh_origin_back = hit_pos - geom_n * sh_bias;

  let light_len = arrayLength(&s_lights);
  let frame_u = u32(u_lumen.screen_frame.z);
  var direct = vec3<f32>(0.0);

  let use_wlg = arrayLength(&s_wlg) >= WLG_DATA_BASE + WLG_TOTAL_CELLS * WLG_MAX_COUNT;
  if (use_wlg) {
    // 1. Directional & unbounded lights from compact prefix list.
    let ub_count = min(s_wlg[WLG_UNBOUNDED_COUNT_IDX], WLG_MAX_UNBOUNDED);
    for (var ui = 0u; ui < ub_count; ui = ui + 1u) {
      let li = s_wlg[WLG_UNBOUNDED_LIST_BASE + ui];
      if (li < light_len) {
        direct += rt_eval_single_hit_light_cloud(
          li, tw_pos, hit_n, view_dir, sh_origin_front, sh_origin_back,
          diffuse_albedo, trans_albedo, f0, surf.roughness, surf.clearcoat, surf.anisotropy, surf.world_tangent,
          is_foliage, trans_a, max_dist, ray_seed, frame_u, eval_specular, false, surf.lighting_channel_mask, t_cloud_shadow, use_cloud_shadow,
        );
      }
    }
    // 2. Local lights from UE 5.9.0 WorldLightGrid cell at `tw_pos - wlg_origin`.
    let rel = tw_pos - wlg_origin;
    let clipmap = rt_wlg_clipmap_index(rel);
    if (clipmap < WLG_NUM_CLIPMAPS) {
      let cell_idx = rt_wlg_cell_index(rel, clipmap);
      let cell_count = min(s_wlg[cell_idx], WLG_MAX_COUNT);
      let data_off = WLG_DATA_BASE + cell_idx * WLG_MAX_COUNT;
      for (var k = 0u; k < cell_count; k = k + 1u) {
        let li = s_wlg[data_off + k];
        if (li < light_len) {
          direct += rt_eval_single_hit_light_cloud(
            li, tw_pos, hit_n, view_dir, sh_origin_front, sh_origin_back,
            diffuse_albedo, trans_albedo, f0, surf.roughness, surf.clearcoat, surf.anisotropy, surf.world_tangent,
            is_foliage, trans_a, max_dist, ray_seed, frame_u, eval_specular, true, surf.lighting_channel_mask, t_cloud_shadow, use_cloud_shadow,
          );
        }
      }
    }
  } else {
    // Fallback when WLG is not injected (e.g. standalone shader tests): full s_light_tree walk.
    let tree_len = arrayLength(&s_light_tree);
    var i_at: u32 = 0u;
    loop {
      if (i_at == 0xffffffffu || i_at >= tree_len) {
        break;
      }
      let node = s_light_tree[i_at];
      let inside = all(tw_pos >= node.box_min) && all(tw_pos <= node.box_max);
      var i_next = select(node.skip, i_at + 1u, inside && node.light == 0xffffffffu);
      if (i_next <= i_at) {
        i_next = 0xffffffffu;
      }
      i_at = i_next;
      if (!inside || node.light == 0xffffffffu) {
        continue;
      }
      let li = node.light;
      if (li < light_len) {
        direct += rt_eval_single_hit_light_cloud(
          li, tw_pos, hit_n, view_dir, sh_origin_front, sh_origin_back,
          diffuse_albedo, trans_albedo, f0, surf.roughness, surf.clearcoat, surf.anisotropy, surf.world_tangent,
          is_foliage, trans_a, max_dist, ray_seed, frame_u, eval_specular, false, surf.lighting_channel_mask, t_cloud_shadow, use_cloud_shadow,
        );
      }
    }
  }

  // Multi-bounce indirect lighting (UE 5.9.0 LumenHardwareRayTracingCommon.ush:865-950):
  //   1. Prefer Sparse Radiance Cache when covered (`rc_mb.a >= 0.5`).
  //   2. Fall back to Surface Cache `IndirectLighting / PI` for off-screen cached geometry
  //      where Sparse RC probes are unmarked (`CalculateSurfaceCacheLighting().IndirectLighting`).
  //   3. Fall back to SkyLight irradiance (`GetHitIndirectIrradiance`) when both RC and Surface
  //      Cache are uncovered (e.g. off-screen skinned characters or uncaptured far-field meshes).
  let rc_mb = sample_rc_sh_stoch_fast(hit_pos, hit_n, view_dir, min(hit_t * 0.45, 0.75), stoch);
  var mb_irr = rc_mb.rgb;
  if (rc_mb.a < 0.5) {
    // UE 5.9.0 LumenHardwareRayTracingCommon.ush:651-656: zero Surface Cache lighting on
    // diffuse Screen Probe GI hits (`!eval_specular`) closer than MinTraceDistanceToSampleSurfaceCache
    // (0.10m) to prevent self-feedback loops. Specular reflection rays (`eval_specular`) pass 0.0.
    var sc_ind = vec4<f32>(0.0);
    if (!eval_specular && hit_t < RT_MIN_TRACE_DIST_SURFACE_CACHE && surf.mc_idx != SC_INVALID_MESH_CARDS) {
      sc_ind = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    } else {
      sc_ind = sample_lumen_mesh_cards_indirect(surf.mc_idx, hit_pos, hit_n);
    }
    let fb_irr = select(
      lumen_sample_sky(hit_n, 1.0, t_sky_env, s_lin, u_lumen),
      sc_ind.rgb,
      sc_ind.w > 0.5,
    );
    mb_irr = mix(fb_irr, rc_mb.rgb, saturate(rc_mb.a * 2.0));
  }
  let diffuse_and_sss = diffuse_albedo + trans_albedo;
  let cc_f_mb = surf.clearcoat.x * 0.04;
  let spec_mb = select(vec3<f32>(0.0), f0 * (0.45 * (1.0 - cc_f_mb)) + vec3<f32>(cc_f_mb * 0.45), include_rc_spec);
  return surf.emissive + direct + (diffuse_and_sss * (1.0 - cc_f_mb) + spec_mb) * mb_irr;
}

fn lumen_eval_hit_lighting_cloud(
  hit_pos: vec3<f32>,
  view_dir: vec3<f32>,
  surf: RtHitSurface,
  hit_t: f32,
  max_dist: f32,
  stoch: vec3<f32>,
  ray_seed: u32,
  eval_specular: bool,
  include_rc_spec: bool,
  t_cloud_shadow: texture_2d<f32>,
) -> vec3<f32> {
  return lumen_eval_hit_lighting_impl(
    hit_pos,
    view_dir,
    surf,
    hit_t,
    max_dist,
    stoch,
    ray_seed,
    eval_specular,
    include_rc_spec,
    t_cloud_shadow,
    true,
  );
}

// Backward-compatible 9-arg wrapper (cloud shadows disabled so non-cloud-bound callers never
// sample an unrelated texture even when `u_lumen.cloud_shadow_right.w > 0`).
fn lumen_eval_hit_lighting(
  hit_pos: vec3<f32>,
  view_dir: vec3<f32>,
  surf: RtHitSurface,
  hit_t: f32,
  max_dist: f32,
  stoch: vec3<f32>,
  ray_seed: u32,
  eval_specular: bool,
  include_rc_spec: bool,
) -> vec3<f32> {
  return lumen_eval_hit_lighting_impl(
    hit_pos,
    view_dir,
    surf,
    hit_t,
    max_dist,
    stoch,
    ray_seed,
    eval_specular,
    include_rc_spec,
    t_sc_depth,
    false,
  );
}

// Fast UE 5.8.1 Surface Cache hit evaluation: reads only geometric face normal (1 triangle fetch,
// zero bindless texture reads, zero shadow rays, zero light-tree walk) and samples FinalLightingAtlas.
// Returns vec4(radiance, status):
//   status =  1.0 -> valid Surface Cache radiance (use directly!)
//   status = -1.0 -> invalid single-sided backface hit (caller discards / marks backface)
//   status =  0.0 -> missing card coverage or skinned mesh (caller falls back to Hit Lighting)
struct ScFastResult {
  radiance: vec3<f32>,
  status: f32,
  card_idx: u32,
  page_xy: vec2<u32>,
  card_max_ext: f32,
  card_uv: vec2<f32>,
};

fn lumen_eval_surface_cache_fast_core(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  rt_triangles_len: u32,
  allow_foliage_sc: bool,
) -> ScFastResult {
  var out = ScFastResult(vec3<f32>(0.0), 0.0, SC_INVALID_MESH_CARDS, vec2<u32>(0u), 0.0, vec2<f32>(0.0));
  let mc_idx = inst.tex_slots.w;
  if (mc_idx == SC_INVALID_MESH_CARDS || mc_idx >= arrayLength(&s_mesh_cards)) {
    return out;
  }
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let mat_flags = inst.geom.z;
  // Thin backlit Two-Sided Foliage requires view-dependent subsurface transmission via Hit Lighting,
  // except in pure Surface-Cache mode (`allow_foliage_sc == true`) where Hit Lighting is absent.
  if (!allow_foliage_sc && (mat_flags & RT_MAT_FLAG_TWO_SIDED_FOLIAGE) != 0u) {
    return out;
  }
  let is_double_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;

  var face_wn = -ray_dir;
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < rt_triangles_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    let face_ln = oct_unpack_snorm2x16(tri.w2.y);
    face_wn = rt_transform_normal(inst.world, face_ln).xyz;
    has_tri = true;
  }
  let is_backface = has_tri && dot(face_wn, ray_dir) > 0.0;
  if (is_backface && !is_double_sided) {
    out.status = -1.0;
    return out;
  }
  if (is_backface) {
    face_wn = -face_wn;
  }
  let inv_pre_exp = select(1.0, u_lumen.far_field1.w, u_lumen.far_field1.w > 0.0);
  let sc = sample_lumen_mesh_cards_final_ex(mc_idx, hit_pos, face_wn, inv_pre_exp);
  if (sc.valid) {
    out.radiance = sc.radiance;
    out.status = 1.0;
    out.card_idx = sc.best_card_idx;
    out.page_xy = sc.best_page_xy;
    out.card_max_ext = sc.best_card_max_ext;
    out.card_uv = sc.card_uv;
  }
  return out;
}

fn lumen_eval_surface_cache_fast_ex(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  rt_triangles_len: u32,
) -> ScFastResult {
  return lumen_eval_surface_cache_fast_core(inst, prim_idx, ray_dir, hit_pos, rt_triangles_len, false);
}

// UE 5.9.0 LumenHardwareRayTracingCommon.cpp:163, .ush:651-656:
// Enforce MinTraceDistanceToSampleSurfaceCache (0.10m) to zero Surface Cache radiance on
// near-origin hits and prevent self-feedback loops.
fn lumen_eval_surface_cache_fast_dist_ex(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  hit_t: f32,
  rt_triangles_len: u32,
  allow_foliage_sc: bool,
) -> ScFastResult {
  let r = lumen_eval_surface_cache_fast_core(inst, prim_idx, ray_dir, hit_pos, rt_triangles_len, allow_foliage_sc);
  if (r.status > 0.5 && hit_t < RT_MIN_TRACE_DIST_SURFACE_CACHE) {
    return ScFastResult(vec3<f32>(0.0), r.status, r.card_idx, r.page_xy, r.card_max_ext, r.card_uv);
  }
  return r;
}

fn lumen_eval_surface_cache_fast_dist(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  hit_t: f32,
  rt_triangles_len: u32,
) -> ScFastResult {
  return lumen_eval_surface_cache_fast_dist_ex(inst, prim_idx, ray_dir, hit_pos, hit_t, rt_triangles_len, false);
}

fn lumen_eval_surface_cache_fast(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  rt_triangles_len: u32,
) -> vec4<f32> {
  let r = lumen_eval_surface_cache_fast_core(inst, prim_idx, ray_dir, hit_pos, rt_triangles_len, false);
  return vec4<f32>(r.radiance, r.status);
}

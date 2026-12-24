
__FX_TPL_0__
__FX_TPL_1__

struct RtHitSurface {
  albedo: vec3<f32>,
  roughness: f32,
  emissive: vec3<f32>,
  metallic: f32,
  world_normal: vec3<f32>,
  invalid_backface: f32,
  subsurface: vec4<f32>,
  mat_flags: u32,
};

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
    alpha *= textureSampleLevel(t_rt_textures[base_slot], s_lin, uv_base, 0.0).a;
  }
  if ((mat_flags & RT_MAT_FLAG_HAS_ALPHA_TEX) != 0u) {
    let alpha_slot = inst.tex_slots.z & 0xffffu;
    if (alpha_slot < SCENE_RT_TEX_TABLE_SIZE) {
      let uv_a = rt_apply_uv_xform(uv, inst, ((mat_flags >> 12u) & 1u) != 0u);
      let raw_a = textureSampleLevel(t_rt_textures[alpha_slot], s_lin, uv_a, 0.0);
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

fn rt_trace_primary_masked(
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
      break;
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
  let is_double_sided = (mat_flags & RT_MAT_FLAG_DOUBLE_SIDED) != 0u;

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
    );
  }
  let eff_front = !is_backface;
  if (is_backface) {
    wn = -wn;
    face_wn = -face_wn;
  }
  // Prevent grazing smooth normals from dipping below the geometric plane.
  if (dot(wn, ray_dir) > 0.0) {
    wn = normalize(wn - ray_dir * (dot(wn, ray_dir) + 0.05));
  }

  let ndotv = clamp(abs(dot(face_wn, -ray_dir)), 0.05, 1.0);
  let flip_base = (mat_flags & RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
  let uv_base = rt_apply_uv_xform(uv, inst, flip_base);
  let base_lod = rt_compute_base_mip_lod(tri, inst, hit_t, cone_spread, ndotv);

  var albedo_raw = inst.albedo_roughness.rgb;
  let base_slot = inst.tex_slots.x & 0xffffu;
  if (base_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let dims = textureDimensions(t_rt_textures[base_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    albedo_raw *= textureSampleLevel(t_rt_textures[base_slot], s_lin, uv_base, lod).rgb;
  }

  var emissive = inst.emissive_metallic.rgb;
  let emissive_slot = inst.tex_slots.x >> 16u;
  if (emissive_slot < SCENE_RT_TEX_TABLE_SIZE && max(emissive.r, max(emissive.g, emissive.b)) > 1e-5) {
    let uv_em = rt_apply_uv_xform(uv, inst, ((mat_flags >> 11u) & 1u) != 0u);
    let dims = textureDimensions(t_rt_textures[emissive_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    emissive *= textureSampleLevel(t_rt_textures[emissive_slot], s_lin, uv_em, lod).rgb;
  }

  var roughness = inst.albedo_roughness.w;
  var metallic = inst.emissive_metallic.w;
  let mr_slot = inst.tex_slots.y >> 16u;
  if (mr_slot < SCENE_RT_TEX_TABLE_SIZE && (need_spec_surface || metallic > 1e-4)) {
    let uv_mr = rt_apply_uv_xform(uv, inst, ((mat_flags >> 10u) & 1u) != 0u);
    let dims = textureDimensions(t_rt_textures[mr_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    let mr = textureSampleLevel(t_rt_textures[mr_slot], s_lin, uv_mr, lod);
    roughness = clamp(roughness * mr.g, 0.04, 1.0);
    metallic = saturate(metallic * mr.b);
  }

  let normal_slot = inst.tex_slots.y & 0xffffu;
  if (need_spec_surface && has_tri && (mat_flags & RT_MAT_FLAG_HAS_NORMAL_MAP) != 0u && normal_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let uv_n = rt_apply_uv_xform(uv, inst, ((mat_flags >> 9u) & 1u) != 0u);
    let dims = textureDimensions(t_rt_textures[normal_slot], 0);
    let lod = rt_mip_lod_for_dims(base_lod, dims);
    let raw_n = textureSampleLevel(t_rt_textures[normal_slot], s_lin, uv_n, lod).xy * 2.0 - vec2<f32>(1.0);
    let n_xy = raw_n * inst.uv_xform1.z;
    let n_z = sqrt(max(1.0 - dot(raw_n, raw_n), 1e-4));
    let n_ts = normalize(vec3<f32>(n_xy, n_z));
    let face_t = oct_unpack_snorm2x16(tri.w2.z);
    let wt_raw = (inst.world * vec4<f32>(face_t, 0.0)).xyz;
    let t_proj = wt_raw - wn * dot(wt_raw, wn);
    let t_len2 = dot(t_proj, t_proj);
    if (t_len2 > 1e-8) {
      let t0 = t_proj * inverseSqrt(t_len2);
      let t_sign = select(1.0, -1.0, ((tri.w2.w >> 16u) & 1u) != 0u);
      let t_vec = select(-t0, t0, eff_front);
      let b_vec = cross(wn, t0) * (t_sign * det_sign);
      let pert = normalize(t_vec * n_ts.x + b_vec * n_ts.y + wn * n_ts.z);
      if (dot(pert, face_wn) > 0.05) {
        wn = pert;
      }
    }
  }

  return RtHitSurface(
    rt_effective_albedo(albedo_raw),
    roughness,
    emissive,
    metallic,
    wn,
    0.0,
    inst.subsurface,
    mat_flags,
  );
}

fn trace_hwrt_shadow(origin: vec3<f32>, sun_dir: vec3<f32>, max_dist: f32) -> f32 {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x04u, 0xffu, 0.004, max_dist, origin, sun_dir),
  );
  let tri_len = arrayLength(&rt_triangles);
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 16u) {
      rayQueryConfirmIntersection(&rq);
      rayQueryTerminate(&rq);
      break;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (rt_eval_alpha_candidate(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
        rayQueryTerminate(&rq);
        break;
      }
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(1.0, 0.0, hit.kind != RAY_QUERY_INTERSECTION_NONE);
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
  let tangent = normalize(cross(fallback, n));
  let bitangent = -cross(n, tangent);
  let to_local = transpose(mat3x3<f32>(tangent, bitangent, n));
  let c0 = normalize(to_local * r0);
  let c1 = normalize(to_local * r1);
  let c2 = normalize(to_local * r2);
  let c3 = normalize(to_local * r3);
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
  return normalize(dir + offset);
}

// Unified UE 5.8.1 Hit Lighting shared across Screen Probe HWRT (018), Reflections HWRT (020),
// and Sparse Radiance Cache trace (013):
//   - Stackless 3D s_light_tree BVH walk over Directional / Point / Spot / Rect lights
//   - UE ApplyPositionBias + ShadowMode=2 soft area shadows with alpha-masked AnyHit
//   - Full Diffuse + GGX Direct Specular (when eval_specular is true)
//   - UE TwoSidedBxDF back-lit foliage transmission with -N shadow bias (no self-shadowing)
//   - Multi-bounce RC term: (DiffuseAndSubsurface + 0.45 * F0 * include_rc_spec) * RC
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
  if ((surf.mat_flags & RT_MAT_FLAG_UNLIT) != 0u) {
    return surf.albedo + surf.emissive;
  }

  let hit_n = surf.world_normal;
  let is_foliage = (surf.mat_flags & RT_MAT_FLAG_TWO_SIDED_FOLIAGE) != 0u;
  let trans_a = select(0.0, saturate(surf.subsurface.w), is_foliage);
  let trans_albedo = trans_a * (1.0 - surf.metallic) * surf.subsurface.rgb;
  let diffuse_albedo = surf.albedo * (1.0 - surf.metallic);
  let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);

  // Align world-space RT hit position with translated-world s_lights / s_light_tree.
  let tw_pos = hit_pos + u_lumen.rc_origin1.xyz;
  let sh_bias = 0.012 + hit_t * 0.0008;
  let sh_origin_front = hit_pos + hit_n * sh_bias;
  let sh_origin_back = hit_pos - hit_n * sh_bias;

  let tree_len = arrayLength(&s_light_tree);
  let light_len = arrayLength(&s_lights);
  let frame_u = u32(u_lumen.screen_frame.z);

  // Two unbiased 1-sample Weighted Reservoirs (RIS) collapse all light shadows into
  // AT MOST 2 trace_hwrt_shadow call sites (1 directional + 1 local light):
  //   - Exact (zero variance) when <= 1 directional and <= 1 local light contribute.
  //   - O(1) shadow rays for arbitrary multi-light scenes (7..64+ local lights).
  //   - Dramatically reduces Metal register pressure & ray_query inlining overhead.
  var dir_w_sum = 0.0;
  var dir_w = 0.0;
  var dir_contrib = vec3<f32>(0.0);
  var dir_sh_origin = sh_origin_front;
  var dir_sh_dir = vec3<f32>(0.0, 1.0, 0.0);

  var loc_w_sum = 0.0;
  var loc_w = 0.0;
  var loc_contrib = vec3<f32>(0.0);
  var loc_sh_origin = sh_origin_front;
  var loc_sh_dir = vec3<f32>(0.0, 1.0, 0.0);
  var loc_sh_max = 1.0;

  var i_at: u32 = 0u;
  var visited: u32 = 0u;
  loop {
    if (i_at == 0xffffffffu || i_at >= tree_len || visited >= 64u) {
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
    if (li >= light_len) {
      continue;
    }
    visited += 1u;

    let light = s_lights[li];
    let intensity = light.direction_intensity.w;
    if (intensity <= 1e-5) {
      continue;
    }
    let kind = light.flags_meta.x;
    var lcol = light.color_outer_cos.rgb * intensity;
    if (
      kind == 0u &&
      u_lumen.solar_transmittance.w >= -0.5 &&
      li == u32(u_lumen.solar_transmittance.w + 0.5)
    ) {
      lcol *= u_lumen.solar_transmittance.rgb;
    }
    let h_rnd = lumen_pcg3d(vec3<u32>(ray_seed, li, frame_u));
    let u_sh = vec2<f32>(h_rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
    let u_pick = f32(h_rnd.z & 0xffffu) * (1.0 / 65536.0);

    if (kind == 0u) {
      // Directional light with UE ShadowMode=2 angular disk jitter.
      let d_len = length(light.direction_intensity.xyz);
      let l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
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
          brdf += rt_eval_ggx_spec(hit_n, view_dir, l, f0, surf.roughness, signed_ndl);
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
      let w = lumen_luma(c_dir);
      if (w > 1e-6) {
        dir_w_sum += w;
        if (dir_w == 0.0 || u_pick * dir_w_sum < w) {
          dir_w = w;
          dir_contrib = c_dir;
          dir_sh_origin = sh_o;
          dir_sh_dir = sh_d;
        }
      }
    } else if (kind == 3u) {
      // Rect area light (analytic diffuse form factor + representative-point GGX + area soft shadow).
      let center = light.position_range.xyz;
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let half_h = light.extra.xyz * light.extra.w;
      let ln_raw = cross(half_w, half_h);
      let ln_len2 = dot(ln_raw, ln_raw);
      if (ln_len2 < 1e-10) {
        continue;
      }
      let side = dot(ln_raw, tw_pos - center);
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      if (!two_sided && side <= 0.0) {
        continue;
      }
      let flip_w = side < 0.0;
      let ff_front = rt_eval_rect_diffuse_ff(hit_n, tw_pos, center, half_w, half_h, flip_w);
      var ff_back = 0.0;
      if (is_foliage && trans_a > 1e-4) {
        ff_back = rt_eval_rect_diffuse_ff(-hit_n, tw_pos, center, half_w, half_h, flip_w);
      }
      if (ff_front <= 1e-4 && ff_back <= 1e-4) {
        continue;
      }
      let sample_pt = center + half_w * (u_sh.x * 2.0 - 1.0) + half_h * (u_sh.y * 2.0 - 1.0);
      let to_sh = sample_pt - tw_pos;
      let sh_len = length(to_sh);
      if (sh_len < 1e-4) {
        continue;
      }
      let sh_dir = to_sh / sh_len;
      let sh_max = max(sh_len - 0.02, 0.006);
      if (ff_front > 1e-4) {
        var c_f = diffuse_albedo * lcol * ff_front;
        if (eval_specular) {
          let light_n = ln_raw * inverseSqrt(ln_len2) * select(1.0, -1.0, flip_w);
          c_f += rt_eval_rect_spec(hit_n, view_dir, tw_pos, center, half_w, half_h, light_n, f0, surf.roughness) * lcol;
        }
        let w = lumen_luma(c_f);
        if (w > 1e-6) {
          loc_w_sum += w;
          if (loc_w == 0.0 || u_pick * loc_w_sum < w) {
            loc_w = w;
            loc_contrib = c_f;
            loc_sh_origin = sh_origin_front;
            loc_sh_dir = sh_dir;
            loc_sh_max = sh_max;
          }
        }
      }
      if (ff_back > 1e-4) {
        let c_b = trans_albedo * lcol * ff_back;
        let w_b = lumen_luma(c_b);
        if (w_b > 1e-6) {
          let u_pick_b = f32((h_rnd.z >> 16u) & 0xffffu) * (1.0 / 65536.0);
          loc_w_sum += w_b;
          if (loc_w == 0.0 || u_pick_b * loc_w_sum < w_b) {
            loc_w = w_b;
            loc_contrib = c_b;
            loc_sh_origin = sh_origin_back;
            loc_sh_dir = sh_dir;
            loc_sh_max = sh_max;
          }
        }
      }
    } else {
      // Point (kind==1) or Spot (kind==2) light.
      let to_light = light.position_range.xyz - tw_pos;
      let raw_d_sq = dot(to_light, to_light);
      let range = light.position_range.w;
      if (range > 0.0 && range < 1e8 && raw_d_sq >= range * range) {
        continue;
      }
      let dist = sqrt(max(raw_d_sq, 1e-4));
      let l = to_light / dist;
      let signed_ndl = dot(hit_n, l);
      let front_lit = signed_ndl > 0.002;
      let back_lit = is_foliage && trans_a > 1e-4 && signed_ndl < -0.002;
      if (!front_lit && !back_lit) {
        continue;
      }
      let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
      var atten = rt_eval_distance_atten(raw_d_sq, inv_rng_sq, light.extra.y);
      if (kind == 2u) {
        let sd_len = length(light.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
        let inner_cos = max(light.extra.x, outer_cos);
        atten *= rt_eval_spot_cone(inner_cos, outer_cos, cos_theta);
      }
      if (atten <= 1e-5) {
        continue;
      }
      let radiance = lcol * atten;
      var c_loc = vec3<f32>(0.0);
      var sh_o = sh_origin_front;
      if (front_lit) {
        var brdf = (diffuse_albedo / PI) * signed_ndl;
        if (eval_specular) {
          brdf += rt_eval_ggx_spec(hit_n, view_dir, l, f0, surf.roughness, signed_ndl);
        }
        c_loc = brdf * radiance;
      } else {
        sh_o = sh_origin_back;
        let thin_t = rt_eval_foliage_transmission(signed_ndl, dot(view_dir, l));
        c_loc = trans_albedo * thin_t * radiance;
      }
      let w = lumen_luma(c_loc);
      if (w > 1e-6) {
        loc_w_sum += w;
        if (loc_w == 0.0 || u_pick * loc_w_sum < w) {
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
          loc_w = w;
          loc_contrib = c_loc;
          loc_sh_origin = sh_o;
          loc_sh_dir = sh_vec / sh_len;
          loc_sh_max = max(sh_len - 0.02, 0.006);
        }
      }
    }
  }

  var direct = vec3<f32>(0.0);
  if (dir_w_sum > 0.0 && dir_w > 0.0) {
    let vis_d = trace_hwrt_shadow(dir_sh_origin, dir_sh_dir, max_dist);
    direct += dir_contrib * (dir_w_sum / dir_w) * vis_d;
  }
  if (loc_w_sum > 0.0 && loc_w > 0.0) {
    let vis_l = trace_hwrt_shadow(loc_sh_origin, loc_sh_dir, loc_sh_max);
    direct += loc_contrib * (loc_w_sum / loc_w) * vis_l;
  }

  // Multi-bounce indirect lighting from Sparse Radiance Cache:
  // UE 5.8.1: (DiffuseAndSubsurface + 0.45 * F0 * include_rc_spec) * RC.
  let rc_mb = sample_rc_sh_stoch_fast(hit_pos, hit_n, view_dir, min(hit_t * 0.45, 0.75), stoch);
  let diffuse_and_sss = diffuse_albedo + trans_albedo;
  let spec_mb = select(vec3<f32>(0.0), f0 * 0.45, include_rc_spec);
  return surf.emissive + direct + (diffuse_and_sss + spec_mb) * rc_mb.rgb;
}

// Fast UE 5.8.1 Surface Cache hit evaluation: reads only geometric face normal (1 triangle fetch,
// zero bindless texture reads, zero shadow rays, zero light-tree walk) and samples FinalLightingAtlas.
// Returns vec4(radiance, status):
//   status =  1.0 -> valid Surface Cache radiance (use directly!)
//   status = -1.0 -> invalid single-sided backface hit (caller discards / marks backface)
//   status =  0.0 -> missing card coverage or skinned mesh (caller falls back to Hit Lighting)
fn lumen_eval_surface_cache_fast(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  hit_pos: vec3<f32>,
  rt_triangles_len: u32,
) -> vec4<f32> {
  let mc_idx = inst.tex_slots.w;
  if (mc_idx == SC_INVALID_MESH_CARDS || mc_idx >= arrayLength(&s_mesh_cards)) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let mat_flags = inst.geom.z;
  // Thin backlit Two-Sided Foliage requires view-dependent subsurface transmission via Hit Lighting.
  if ((mat_flags & RT_MAT_FLAG_TWO_SIDED_FOLIAGE) != 0u) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let is_double_sided = (mat_flags & RT_MAT_FLAG_DOUBLE_SIDED) != 0u;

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
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  if (is_backface) {
    face_wn = -face_wn;
  }
  let sc = sample_lumen_mesh_cards_final(mc_idx, hit_pos, face_wn);
  if (sc.valid) {
    return vec4<f32>(sc.radiance, 1.0);
  }
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}

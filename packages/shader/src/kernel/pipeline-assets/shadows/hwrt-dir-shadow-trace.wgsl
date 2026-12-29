// UE 5.9-aligned Hardware Ray-Traced Primary Directional Light Shadow Trace
// (RayTracingDirectionalLight.ush UniformSampleConeRobust + RayTracingCommon.ush ApplyPositionBias
// + alpha-masked foliage candidate testing).

enable wgpu_ray_query;
enable wgpu_binding_array;

const SCENE_RT_TEX_TABLE_SIZE: u32 = 1024u;
const RT_MAT_FLAG_ALPHA_MASKED: u32 = 1u << 1u;
const RT_MAT_FLAG_FLIP_Y_BASE: u32 = 1u << 4u;
const RT_MAT_FLAG_HAS_ALPHA_TEX: u32 = 1u << 6u;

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

struct HwrtDirShadowUniform {
  inv_view_proj: mat4x4<f32>,
  // xyz = camera world position, w = abs(proj[1][1]) (1 / tan(half_fov_y))
  cam_pos_proj11: vec4<f32>,
  // xyz = normalized toward-light direction, w = sin(0.5 * sourceAngle)
  light_dir_sin_ang: vec4<f32>,
  // x = width, y = height, z = frame_index, w = max_ray_dist
  screen_meta: vec4<f32>,
  // x = near, y = far, z = is_ortho (0|1), w = enabled (0|1)
  proj_meta: vec4<f32>,
};

// Use read-only storage buffer for u_sh because wgpu implicit layouts disallow mixing
// var<uniform> and binding_array<...> in the same bind group.
@group(0) @binding(0) var<storage, read> u_sh: HwrtDirShadowUniform;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(4) var t_rt_textures: binding_array<texture_2d<f32>, 1024>;
@group(0) @binding(5) var s_lin: sampler;
@group(0) @binding(6) var t_depth: texture_depth_2d;
@group(0) @binding(7) var out_raw: texture_storage_2d<rgba8unorm, write>;

fn hwsh_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}

fn hwsh_world_pos(pixel: vec2<i32>, dims: vec2<f32>, d: f32) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let wp = u_sh.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn hwsh_reconstruct_normal(
  pixel: vec2<i32>,
  idims: vec2<i32>,
  dims: vec2<f32>,
  d_c: f32,
  p_c: vec3<f32>,
  is_ortho: bool,
) -> vec3<f32> {
  let p_l = clamp(pixel + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(pixel + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(pixel + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(pixel + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_depth, p_l, 0);
  let dr = textureLoad(t_depth, p_r, 0);
  let du = textureLoad(t_depth, p_u, 0);
  let dd = textureLoad(t_depth, p_d, 0);
  let use_r = abs(dr - d_c) < abs(dl - d_c);
  let use_d = abs(dd - d_c) < abs(du - d_c);
  let dx = select(p_c - hwsh_world_pos(p_l, dims, dl), hwsh_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - hwsh_world_pos(p_u, dims, du), hwsh_world_pos(p_d, dims, dd) - p_c, use_d);
  let n_raw = cross(dy, dx);
  let n_len = length(n_raw);
  if (n_len <= 1e-8) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  var n = n_raw / n_len;
  if (!is_ortho && dot(n, u_sh.cam_pos_proj11.xyz - p_c) < 0.0) {
    n = -n;
  }
  return n;
}

fn hwsh_decode_hit_uv(tri: SceneRtTriangle, bary: vec2<f32>) -> vec2<f32> {
  let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
  let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
  let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
  let w0 = 1.0 - bary.x - bary.y;
  return uv0 * w0 + uv1 * bary.x + uv2 * bary.y;
}

fn hwsh_apply_uv_xform(uv: vec2<f32>, inst: SceneRtInstance, flip_y: bool) -> vec2<f32> {
  let m = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  return select(m, vec2<f32>(m.x, 1.0 - m.y), flip_y);
}

fn hwsh_eval_alpha_candidate(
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
    uv = hwsh_decode_hit_uv(rt_triangles[tri_off + prim_idx], bary);
  }
  let flip_base = (mat_flags & RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
  let base_slot = inst.tex_slots.x & 0xffffu;
  var alpha = 1.0;
  if (base_slot < SCENE_RT_TEX_TABLE_SIZE) {
    let uv_base = hwsh_apply_uv_xform(uv, inst, flip_base);
    alpha *= textureSampleLevel(t_rt_textures[base_slot], s_lin, uv_base, 0.0).a;
  }
  if ((mat_flags & RT_MAT_FLAG_HAS_ALPHA_TEX) != 0u) {
    let alpha_slot = inst.tex_slots.z & 0xffffu;
    if (alpha_slot < SCENE_RT_TEX_TABLE_SIZE) {
      let uv_a = hwsh_apply_uv_xform(uv, inst, ((mat_flags >> 12u) & 1u) != 0u);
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

// UE 5.9 MonteCarlo.ush UniformSampleConeRobust + Duff orthonormal basis.
fn hwsh_sample_solar_cone(to_light: vec3<f32>, sin_theta_max: f32, u: vec2<f32>) -> vec3<f32> {
  if (sin_theta_max <= 1e-5) {
    return to_light;
  }
  let sin2_max = min(sin_theta_max * sin_theta_max, 0.25);
  let one_minus_cos_max = select(
    1.0 - sqrt(max(1.0 - sin2_max, 0.0)),
    sin2_max * (0.5 + 0.125 * sin2_max),
    sin2_max < 0.01,
  );
  let cos_theta = 1.0 - u.x * one_minus_cos_max;
  let sin_theta = sqrt(max(1.0 - cos_theta * cos_theta, 0.0));
  let phi = 6.283185307 * u.y;
  let sgn = select(-1.0, 1.0, to_light.z >= 0.0);
  let a = -1.0 / (sgn + to_light.z);
  let b_val = to_light.x * to_light.y * a;
  let t = vec3<f32>(1.0 + sgn * to_light.x * to_light.x * a, sgn * b_val, -sgn * to_light.x);
  let b = vec3<f32>(b_val, sgn + to_light.y * to_light.y * a, -to_light.y);
  return normalize(t * (cos(phi) * sin_theta) + b * (sin(phi) * sin_theta) + to_light * cos_theta);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims_u = textureDimensions(out_raw);
  if (gid.x >= dims_u.x || gid.y >= dims_u.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  if (u_sh.proj_meta.w < 0.5) {
    textureStore(out_raw, px, vec4<f32>(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let depth_dims_u = textureDimensions(t_depth, 0);
  let depth_idims = vec2<i32>(depth_dims_u);
  let depth_px = clamp(
    vec2<i32>((vec2<f32>(gid.xy) + vec2<f32>(0.5)) * vec2<f32>(depth_dims_u) / max(vec2<f32>(dims_u), vec2<f32>(1.0))),
    vec2<i32>(0),
    depth_idims - vec2<i32>(1),
  );
  let d_c = textureLoad(t_depth, depth_px, 0);
  if (d_c <= 0.0) {
    textureStore(out_raw, px, vec4<f32>(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let depth_dims = vec2<f32>(depth_dims_u);
  let near = max(u_sh.proj_meta.x, 1e-4);
  let far = max(u_sh.proj_meta.y, near + 0.1);
  let is_ortho = u_sh.proj_meta.z > 0.5;
  let pos_c = hwsh_world_pos(depth_px, depth_dims, d_c);
  let geom_n = hwsh_reconstruct_normal(depth_px, depth_idims, depth_dims, d_c, pos_c, is_ortho);
  let to_light = normalize(u_sh.light_dir_sin_ang.xyz);
  let sin_theta_max = max(u_sh.light_dir_sin_ang.w, 0.0);

  let fi = f32(u32(max(u_sh.screen_meta.z, 0.0)) & 63u);
  let p0 = vec2<f32>(gid.xy) + vec2<f32>(5.588238, 5.588238) * fi;
  let p1 = vec2<f32>(gid.xy) + vec2<f32>(17.0, 31.0) + vec2<f32>(3.171572, 7.236068) * fi;
  let u0 = fract(52.9829189 * fract(dot(p0, vec2<f32>(0.06711056, 0.00583715))));
  let u1 = fract(52.9829189 * fract(dot(p1, vec2<f32>(0.06711056, 0.00583715))));
  var ray_dir = hwsh_sample_solar_cone(to_light, sin_theta_max, vec2<f32>(u0, u1));
  let ndotl_signed = dot(geom_n, to_light);
  if (ndotl_signed > 0.0 && dot(geom_n, ray_dir) <= 0.0) {
    ray_dir = to_light;
  }

  // UE 5.9 RayTracingCommon.ush ApplyPositionBias (r.RayTracing.NormalBias ~ 1mm + float32 ULP):
  // keep normal offset well below thin cloth/wall thickness while staying >= 3 * t_min.
  let view_dist = select(
    length(pos_c - u_sh.cam_pos_proj11.xyz),
    hwsh_linear_depth(d_c, near, far, true),
    is_ortho,
  );
  let ndotl = abs(ndotl_signed);
  let grazing = mix(1.25, 1.0, clamp(ndotl * 4.0, 0.0, 1.0));
  let normal_bias = clamp((0.0015 + 0.00015 * view_dist) * grazing, 0.0015, 0.006);
  let origin = pos_c + geom_n * normal_bias;
  let max_dist = max(u_sh.screen_meta.w, 100.0);

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x04u, 0xffu, 0.0005, max_dist, origin, ray_dir),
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
      if (hwsh_eval_alpha_candidate(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
        rayQueryTerminate(&rq);
      }
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  let occluded = hit.kind != RAY_QUERY_INTERSECTION_NONE;
  let vis = select(1.0, 0.0, occluded);
  let hit_dist_norm = select(0.0, clamp(hit.t * (1.0 / 16.0), 0.0, 1.0), occluded);
  textureStore(out_raw, px, vec4<f32>(vis, hit_dist_norm, 0.0, 1.0));
}

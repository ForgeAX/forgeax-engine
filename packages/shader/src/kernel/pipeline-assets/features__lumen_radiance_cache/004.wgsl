
__FX_TPL_0__

// Rust scene_accel::extract_material_rt_surface already multiplies baseColorFactor by any bound
// baseColorTexture average linear RGB, so untextured bright plaster preserves smooth, monotonic
// multi-bounce reflectance up to white-furnace limits without a >0.90 step cliff.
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

// Returns vec4(world_normal, is_invalid_backface). Single-sided opaque geometry returns w=1.0 on
// backface hits (matching UE5 Lumen worldHitBackface -> zero radiance) so probes inside walls
// never leak sunlit radiance into shadowed interiors.
fn fetch_hit_world_normal_sided(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  rt_triangles_len: u32,
) -> vec4<f32> {
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  var wn = -ray_dir;
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < rt_triangles_len) {
    let ln = rt_triangles[tri_off + prim_idx].xyz;
    let t_n = (inst.world * vec4<f32>(ln, 0.0)).xyz;
    let l = length(t_n);
    if (l > 1e-4) {
      wn = t_n / l;
      has_tri = true;
    }
  }
  let is_double_sided = (inst.geom.z & 2u) != 0u;
  if (has_tri && dot(wn, ray_dir) > 0.0) {
    if (!is_double_sided) {
      return vec4<f32>(-wn, 1.0);
    }
    wn = -wn;
  }
  return vec4<f32>(wn, 0.0);
}

fn fetch_hit_world_normal(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  rt_triangles_len: u32,
) -> vec3<f32> {
  return fetch_hit_world_normal_sided(inst, prim_idx, ray_dir, rt_triangles_len).xyz;
}

fn trace_hwrt_shadow(origin: vec3<f32>, sun_dir: vec3<f32>, max_dist: f32) -> f32 {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x05u, 0xffu, 0.004, max_dist, origin, sun_dir),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(1.0, 0.0, hit.kind != RAY_QUERY_INTERSECTION_NONE);
}

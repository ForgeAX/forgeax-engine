
enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__
__FX_TPL_2__

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(4) var<storage, read> refl_ctrl: array<u32>;
@group(0) @binding(5) var<storage, read> refl_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(6) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(7) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(8) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(9) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_refl_raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var t_rt_textures: binding_array<texture_2d<f32>, 1024>;
@group(0) @binding(14) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(15) var<storage, read> s_light_tree: array<LightTreeNode>;
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(16) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(17) var t_sky_env: texture_cube<f32>;
@group(0) @binding(18) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(19) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(20) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(21) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(22) var t_sc_final: texture_2d<f32>;

__FX_TPL_1__

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));
  if (ray_idx >= ray_count) {
    return;
  }

  let ray = refl_hwrt_rays[ray_idx];
  var cur_origin = ray.origin_tmin.xyz;
  var cur_tmin = ray.origin_tmin.w;
  var cur_rd = ray.dir_tmax.xyz;
  let max_dist = ray.dir_tmax.w;
  let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
  let jit = unpack2x16unorm(ray.probe_info.z);
  let init_rough = clamp(bitcast<f32>(ray.probe_info.w), 0.04, 1.0);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));

  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let max_bounces = clamp(u32(u_lumen.rc_origin1.w + 0.5), 1u, 2u);
  let frame_u = u32(u_lumen.screen_frame.z);
  let inst_len = arrayLength(&rt_instances);
  let tri_len = arrayLength(&rt_triangles);
  let base_seed = u32(tp.y) * 4096u + u32(tp.x);

  var traced_rad = vec3<f32>(0.0);
  var throughput = vec3<f32>(1.0);
  var path_rough = init_rough;
  var cone_spread = max(init_rough * init_rough * 0.5, 0.015);
  var hit_dist = max_dist;

  for (var bounce = 0u; bounce < max_bounces; bounce += 1u) {
    let hit = rt_trace_primary_masked(cur_origin, cur_rd, cur_tmin, max_dist, 0xffu);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      traced_rad += throughput * lumen_sample_sky(cur_rd, path_rough, t_sky_env, s_lin, u_lumen);
      break;
    }
    if (bounce == 0u) {
      hit_dist = hit.t;
    }
    let inst_idx = hit.instance_custom_data;
    if (inst_idx >= inst_len) {
      break;
    }
    let inst = rt_instances[inst_idx];
    let hit_pos = cur_origin + cur_rd * hit.t;
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    // UE 5.8.1 lightingMode:
    //   0 ('surface-cache'): terminal/diffuse reflection hits read Surface Cache; smooth mirrors
    //     with remaining bounce budget recurse to bounce 2 (mirror-in-mirror) and read Surface Cache there.
    //   2 ('hit-lighting-for-reflections'): glossy 1st bounce (path_rough < 0.4) uses Hit Lighting; rough/2nd bounce uses Surface Cache.
    //   1 ('hit-lighting'): all bounces use Hit Lighting.
    let inst_rough = clamp(inst.albedo_roughness.w, 0.04, 1.0);
    let next_est_rough = clamp(1.0 - (1.0 - path_rough) * (1.0 - inst_rough), 0.04, 1.0);
    let may_recurse = (bounce + 1u < max_bounces) && (next_est_rough < min(max_rough, 0.30));
    let is_custom_surf = (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
    let want_sc = !may_recurse && ((lighting_mode == 0u) || (lighting_mode == 2u && (bounce > 0u || path_rough >= 0.4 || is_custom_surf)));
    if (want_sc) {
      let sc_fast = lumen_eval_surface_cache_fast(inst, hit.primitive_index, cur_rd, hit_pos, tri_len);
      if (sc_fast.w < -0.5) {
        break;
      }
      if (sc_fast.w > 0.5) {
        traced_rad += throughput * sc_fast.xyz;
        break;
      }
    }
    let need_spec_surf = (bounce == 0u) && (cone_spread < 0.08);
    let surf = rt_eval_hit_surface(inst, hit.primitive_index, hit.barycentrics, cur_rd, hit.t, cone_spread, tri_len, need_spec_surf);
    if (surf.invalid_backface > 0.5) {
      break;
    }

    let hit_n = surf.world_normal;
    let hit_v = -cur_rd;
    let hit_rough = clamp(surf.roughness, 0.04, 1.0);
    // UE 5.8.1 LumenCombineReflectionsAlpha: track accumulated path roughness across bounces.
    let next_path_rough = clamp(1.0 - (1.0 - path_rough) * (1.0 - hit_rough), 0.04, 1.0);
    let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);
    let ndv = clamp(dot(hit_n, hit_v), 0.001, 1.0);
    let one_m = 1.0 - ndv;
    let hit_fresnel = f0 + (vec3<f32>(1.0) - f0) * (one_m * one_m * one_m * one_m * one_m);
    let next_throughput = throughput * hit_fresnel;
    let can_bounce =
      (bounce + 1u < max_bounces) &&
      (next_path_rough < min(max_rough, 0.30)) &&
      ((surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u) &&
      max(next_throughput.x, max(next_throughput.y, next_throughput.z)) >= 0.045;

    let hit_rad = lumen_eval_hit_lighting(
      hit_pos,
      hit_v,
      surf,
      hit.t,
      max_dist,
      stoch,
      base_seed ^ (bounce * 0x9e3779b9u),
      true,
      !can_bounce,
    );
    traced_rad += throughput * hit_rad;

    if (!can_bounce) {
      break;
    }

    var next_rd = reflect(cur_rd, hit_n);
    if (hit_rough > 0.045) {
      let rnd = lumen_pcg3d(vec3<u32>(base_seed, bounce + 1u, frame_u));
      let u2 = vec2<f32>(rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
      let onb = lumen_onb(hit_n);
      let v_local = vec3<f32>(dot(hit_v, onb[0]), dot(hit_v, onb[1]), ndv);
      let h_local = sample_ggx_vndf(v_local, hit_rough * hit_rough, vec2<f32>(u2.x * 0.9, u2.y));
      let h_world = normalize(onb * h_local);
      let cand_rd = reflect(cur_rd, h_world);
      if (dot(cand_rd, hit_n) > 0.01) {
        next_rd = normalize(cand_rd);
      }
    }
    cur_origin = hit_pos + hit_n * (0.012 + hit.t * 0.0008);
    cur_rd = normalize(next_rd);
    cur_tmin = 0.006;
    throughput = next_throughput;
    path_rough = next_path_rough;
    cone_spread = max(cone_spread, hit_rough * hit_rough * 0.5);
  }

  let pre_exp = lumen_pre_exposure(u_lumen);
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(traced_rad * pre_exp, 40.0), hit_dist));
}

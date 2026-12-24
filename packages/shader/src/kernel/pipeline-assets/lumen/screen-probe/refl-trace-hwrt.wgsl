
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
@group(0) @binding(13) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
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
@group(0) @binding(23) var s_rt_rep: sampler;
// UE 5.9.0 FLumenSurfaceCacheFeedback raw ring: [0]=count, [1]=cap, [2+2*i]=PackedA, [3+2*i]=PackedB.
@group(0) @binding(24) var<storage, read_write> s_sc_feedback: array<atomic<u32>>;
@group(0) @binding(25) var<storage, read> s_wlg: array<u32>;
@group(0) @binding(26) var far_field_tlas: acceleration_structure;
@group(0) @binding(27) var<storage, read> far_field_instances: array<SceneRtInstance>;
@group(0) @binding(28) var<storage, read_write> s_custom_ctrl: array<atomic<u32>>;
@group(0) @binding(29) var<storage, read_write> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(30) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(31) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(32) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(33) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(34) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(35) var s_light_modifier: sampler;
@group(0) @binding(36) var t_sc_indirect: texture_2d<f32>;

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
  var b_is_hit = false;

  for (var bounce = 0u; bounce < max_bounces; bounce += 1u) {
    let near_tmax = select(
      max_dist,
      rt_clip_and_dither_near_field(
        cur_origin,
        cur_rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      ),
      u_lumen.far_field0.x > 0.5,
    );
    let hit = rt_trace_primary_masked(cur_origin, cur_rd, cur_tmin, near_tmax, RT_MASK_OPAQUE_REFLECTION);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      let lighting_mode_ff = u32(u_lumen.prev_cam_pos.w + 0.5);
      let ff_allow_hl = lighting_mode_ff != 0u && bounce == 0u;
      let ff = rt_trace_far_field_continuation(
        cur_origin,
        cur_rd,
        near_tmax,
        RT_MASK_OPAQUE_REFLECTION,
        cone_spread,
        base_seed ^ (bounce * 0x9e3779b9u),
        ff_allow_hl,
        stoch,
      );
      if (ff.w >= 0.0) {
        if (bounce == 0u) {
          hit_dist = ff.w;
          b_is_hit = true;
        }
        traced_rad += throughput * ff.rgb;
      } else {
        // UE 5.9.0 LumenReflectionHardwareRayTracing.usf:353 -> EvaluateSkyRadiance(ConeDirection, 4096.0f):
        // sample sky cubemap at mip 0.0 so glossy sky/sun/cloud reflections are not double-blurred.
        if (bounce == 0u) {
          hit_dist = min(max(max_dist, u_lumen.far_field0.z), 60000.0);
        }
        traced_rad += throughput * lumen_sample_sky(cur_rd, 0.0, t_sky_env, s_lin, u_lumen);
      }
      break;
    }
    if (bounce == 0u) {
      hit_dist = hit.t;
      b_is_hit = true;
    }
    let inst_idx = hit.instance_custom_data;
    if (inst_idx >= inst_len) {
      break;
    }
    let inst = rt_instances[inst_idx];
    let hit_pos = cur_origin + cur_rd * hit.t;
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    // UE 5.9.0 LumenReflectionHardwareRayTracing.cpp:60-74,544-656 & LumenHardwareRayTracingCommon.ush:1070-1155:
    //   0 ('surface-cache'): ALWAYS evaluate Surface Cache (`FRecursiveReflectionTraces = false`
    //     in ERayTracingPass::Default — never bypass Surface Cache into Hit Lighting on smooth mirrors).
    //   2 ('hit-lighting-for-reflections'): `HitLightingForceEnabled = 1` — ALL reflection bounces inside
    //     TraceLumenHitLightingRay evaluate Hit Lighting regardless of roughness (except non-compute-evaluable
    //     custom surfaces without a custom bin, which fall back to their Surface Cache card).
    //   1 ('hit-lighting'): all bounces evaluate Hit Lighting.
    let is_custom_surf = (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
    let custom_bin = select(RT_CUSTOM_BIN_NONE, rt_lookup_custom_bin(inst.ids.w), is_custom_surf);
    let want_sc =
      (lighting_mode == 0u) ||
      (lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE));
    if (want_sc) {
      let sc_fast = lumen_eval_surface_cache_fast_dist(inst, hit.primitive_index, cur_rd, hit_pos, hit.t, tri_len);
      if (sc_fast.status < -0.5) {
        break;
      }
      if (sc_fast.status > 0.5) {
        // UE 5.9.0 LumenSurfaceCacheFeedback (TileSize=16 bit-reversed Morton jitter, ResLevelBias=-0.5):
        if (bounce == 0u && sc_fast.card_idx != SC_INVALID_MESH_CARDS) {
          let jf = frame_u & 255u;
          let mx = (jf & 1u) | (((jf >> 2u) & 1u) << 1u) | (((jf >> 4u) & 1u) << 2u) | (((jf >> 6u) & 1u) << 3u);
          let my = ((jf >> 1u) & 1u) | (((jf >> 3u) & 1u) << 1u) | (((jf >> 5u) & 1u) << 2u) | (((jf >> 7u) & 1u) << 3u);
          let jx = reverseBits(mx) >> 28u;
          let jy = reverseBits(my) >> 28u;
          if ((u32(tp.x) & 15u) == jx && (u32(tp.y) & 15u) == jy) {
            let cap = (arrayLength(&s_sc_feedback) - 2u) >> 1u;
            if (cap > 0u) {
              let sample_radius = max(hit.t * cone_spread, 0.01);
              let sample_res = (2.0 * max(sc_fast.card_max_ext, 0.01)) / sample_radius;
              let desired_res = clamp(u32(max(floor(log2(max(sample_res, 1.0)) - 0.5), 3.0)), 3u, 11u);
              let slot = atomicAdd(&s_sc_feedback[0], 1u);
              if (slot < cap) {
                let packed_a = (sc_fast.card_idx & 0xffffffu) | (desired_res << 24u);
                let packed_b = (sc_fast.page_xy.x & 0xffu) | ((sc_fast.page_xy.y & 0xffu) << 8u);
                atomicStore(&s_sc_feedback[2u + slot * 2u], packed_a);
                atomicStore(&s_sc_feedback[3u + slot * 2u], packed_b);
              }
            }
          }
        }
        traced_rad += throughput * sc_fast.radiance;
        break;
      }
    }
    if (lighting_mode != 0u && custom_bin != RT_CUSTOM_BIN_NONE) {
      let packed_bin_meta =
        (custom_bin & 0xffffu) |
        ((bounce & 0xffu) << 16u) |
        ((u32(saturate(path_rough) * 255.0 + 0.5) & 0xffu) << 24u);
      let rec = RtCustomHitRecord(
        vec4<f32>(cur_origin, hit.t),
        vec4<f32>(cur_rd, cone_spread),
        vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), packed_bin_meta),
        vec4<u32>(u32(tp.x), u32(tp.y), base_seed ^ (bounce * 0x9e3779b9u), ray.probe_info.z),
        vec4<f32>(throughput, hit_dist),
        vec4<f32>(traced_rad, max_dist),
      );
      if (rt_enqueue_custom_hit(custom_bin, rec)) {
        return;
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
      (lighting_mode != 0u) &&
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
  // UE 5.9.0 LumenReflectionHardwareRayTracing.usf:359-362: apply Exponential Height Fog + Aerial Perspective
  // along the primary reflection ray (evaluated at OpaqueHitDistance on hit, and at infinity on sky miss).
  let fogged_rad = lumen_get_fog_on_luminance(
    traced_rad * pre_exp,
    ray.origin_tmin.xyz,
    ray.dir_tmax.xyz,
    hit_dist,
    b_is_hit,
    pre_exp,
    u_lumen,
  );
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(fogged_rad, 40.0), min(hit_dist, 65000.0)));
}

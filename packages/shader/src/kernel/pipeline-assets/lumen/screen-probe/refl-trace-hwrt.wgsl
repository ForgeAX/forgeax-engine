
enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__
__FX_TPL_2__

// Compact 64-byte Standard PBR Hit Bookmark Record (UE 5.9.0 FLumenRayHitBookmark + FTraceMaterialId).
// Written by Stage 1 (`cs_trace_stage1`) for coherent Stage 2 (`cs_shade_pbr_hits`) Hit Lighting
// with zero sky/miss/custom-hit SIMT divergence.
const REFL_PBR_FLAG_FAR_FIELD: u32 = 1u << 0u;

struct ReflPbrHitBookmark {
  origin_hit_t: vec4<f32>, // xyz = ray origin, w = hit_t
  rd_cone: vec4<f32>,      // xyz = ray dir (normalized), w = cone_spread
  hit_geom: vec4<u32>,     // x = inst_id, y = tri_id, z = pack2x16unorm(bary), w = px_x | (px_y << 16)
  meta_flags: vec4<u32>,   // x = mat_hash (inst.ids.w), y = flags | (unorm16(init_rough) << 16), z = jit_packed, w = bitcast<u32>(max_dist)
};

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
// Bound only by Stage 1 (`cs_trace_stage1`) & Stage 2 (`cs_shade_pbr_hits`); pruned from `cs_main` auto-BGL.
@group(0) @binding(37) var<storage, read_write> s_pbr_hit_ctrl: array<atomic<u32>>;
@group(0) @binding(38) var<storage, read_write> s_pbr_hit_queue: array<ReflPbrHitBookmark>;
@group(0) @binding(39) var<storage, read> s_pbr_hit_indirect: array<u32>;

__FX_TPL_1__

// UE 5.9.0 LumenSurfaceCacheSampling.ush:150-163 (TileSize=16 bit-reversed Morton jitter, ResLevelBias=-0.5):
//   SampleResolution = max(Card.LocalExtent.x, Card.LocalExtent.y) / max(SampleRadius, 0.01m)
//   DesiredResLevel  = clamp(floor(log2(max(SampleResolution, 1.0)) - 0.5), 3, 11)
//   LevelSizeInPages = GetSizeInPages(Card, DesiredResLevel)
//   LocalPageCoord   = floor(CardUV * LevelSizeInPages)
fn refl_emit_surface_cache_feedback(
  mc_idx: u32,
  card_idx: u32,
  card_max_ext: f32,
  hit_pos: vec3<f32>,
  hit_t: f32,
  cone_spread: f32,
  tp: vec2<i32>,
  frame_u: u32,
) {
  if (card_idx == SC_INVALID_MESH_CARDS || mc_idx == SC_INVALID_MESH_CARDS) {
    return;
  }
  if (card_idx >= arrayLength(&s_cards) || mc_idx >= arrayLength(&s_mesh_cards)) {
    return;
  }
  let jf = frame_u & 255u;
  let mx = (jf & 1u) | (((jf >> 2u) & 1u) << 1u) | (((jf >> 4u) & 1u) << 2u) | (((jf >> 6u) & 1u) << 3u);
  let my = ((jf >> 1u) & 1u) | (((jf >> 3u) & 1u) << 1u) | (((jf >> 5u) & 1u) << 2u) | (((jf >> 7u) & 1u) << 3u);
  let jx = reverseBits(mx) >> 28u;
  let jy = reverseBits(my) >> 28u;
  if ((u32(tp.x) & 15u) != jx || (u32(tp.y) & 15u) != jy) {
    return;
  }
  let cap = (arrayLength(&s_sc_feedback) - 2u) >> 1u;
  if (cap == 0u) {
    return;
  }
  let sample_radius = max(hit_t * cone_spread, 0.01);
  let sample_res = max(card_max_ext, 0.01) / sample_radius;
  let desired_res = clamp(u32(max(floor(log2(max(sample_res, 1.0)) - 0.5), 3.0)), 3u, 11u);

  let mc = s_mesh_cards[mc_idx];
  let mc_origin = vec3<f32>(mc.rot0_origin_x.w, mc.rot1_origin_y.w, mc.rot2_origin_z.w);
  let rel = hit_pos - mc_origin;
  let mc_pos = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, rel),
    dot(mc.rot1_origin_y.xyz, rel),
    dot(mc.rot2_origin_z.xyz, rel),
  );
  let card = s_cards[card_idx];
  let packed_axes = bitcast<u32>(card.mc_origin_axes.w) & 0x1ffu;
  let local_p = scf_shuffle_axes(mc_pos - card.mc_origin_axes.xyz, packed_axes);
  let local_ext = max(scf_shuffle_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
  let card_uv = clamp(
    vec2<f32>(
      (local_p.x / local_ext.x) * 0.5 + 0.5,
      -(local_p.y / local_ext.y) * 0.5 + 0.5,
    ),
    vec2<f32>(0.0),
    vec2<f32>(0.999999),
  );
  let bias_x = card.page_meta.z & 0xffu;
  let bias_y = (card.page_meta.z >> 8u) & 0xffu;
  let res_lvl_x = clamp(select(0u, desired_res - bias_x, desired_res > bias_x), 3u, 11u);
  let res_lvl_y = clamp(select(0u, desired_res - bias_y, desired_res > bias_y), 3u, 11u);
  let level_pages = vec2<u32>(scf_res_level_to_pages(res_lvl_x), scf_res_level_to_pages(res_lvl_y));
  let local_page = min(vec2<u32>(floor(card_uv * vec2<f32>(level_pages))), level_pages - vec2<u32>(1u));

  let slot = atomicAdd(&s_sc_feedback[0], 1u);
  if (slot < cap) {
    let packed_a = (card_idx & 0xffffffu) | (desired_res << 24u);
    let packed_b = (local_page.x & 0xffu) | ((local_page.y & 0xffu) << 8u);
    atomicStore(&s_sc_feedback[2u + slot * 2u], packed_a);
    atomicStore(&s_sc_feedback[3u + slot * 2u], packed_b);
  }
}

fn refl_store_raw_fogged(
  tp: vec2<i32>,
  traced_rad: vec3<f32>,
  origin: vec3<f32>,
  rd: vec3<f32>,
  hit_dist: f32,
  b_is_hit: bool,
) {
  let pre_exp = lumen_pre_exposure(u_lumen);
  // UE 5.9.0 LumenReflectionHardwareRayTracing.usf:359-362: apply Exponential Height Fog + Aerial Perspective
  // along the primary reflection ray (evaluated at OpaqueHitDistance on hit, and at infinity on sky miss).
  let fogged_rad = lumen_get_fog_on_luminance(
    traced_rad * pre_exp,
    origin,
    rd,
    hit_dist,
    b_is_hit,
    pre_exp,
    u_lumen,
  );
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(fogged_rad, 40.0), min(hit_dist, 65000.0)));
}

// Single-pass Surface Cache & backwards-compatible reflection HWRT entry point.
// Used directly when `lightingMode == 'surface-cache'` (zero extra pass overhead).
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
        if (bounce == 0u) {
          refl_emit_surface_cache_feedback(
            inst.tex_slots.w,
            sc_fast.card_idx,
            sc_fast.card_max_ext,
            hit_pos,
            hit.t,
            cone_spread,
            tp,
            frame_u,
          );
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

  refl_store_raw_fogged(tp, traced_rad, ray.origin_tmin.xyz, ray.dir_tmax.xyz, hit_dist, b_is_hit);
}

// =============================================================================
// UE 5.9.0 Two-Stage Standard PBR Hit Lighting Bookmark / Compaction Pass Split
// (`LumenReflectionHardwareRayTracing.cpp:41,544-656`):
//   Stage 1 (`cs_trace_stage1`): Minimal traversal + SurfaceCache / Sky fast path.
//     Zero WorldLightGrid / LightTree / RC / light-modifier bindings -> low register pressure.
//     Enqueues compact 64-byte `ReflPbrHitBookmark` records via workgroup compaction.
//   Stage 2 (`cs_shade_pbr_hits`): Indirectly dispatched ONLY for standard PBR Hit Lighting hits
//     (ceil(hitCount / 64) workgroups), evaluating 4096 bindless textures + WorldLightGrid +
//     soft shadow rays + glossy bounce-2 coherently with zero sky/miss/custom-hit divergence.
// =============================================================================

var<workgroup> wg_pbr_hit_cnt: atomic<u32>;
var<workgroup> wg_pbr_hit_base: u32;

@compute @workgroup_size(64, 1, 1)
fn cs_trace_stage1(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (lid.x == 0u) {
    atomicStore(&wg_pbr_hit_cnt, 0u);
    wg_pbr_hit_base = 0u;
  }
  workgroupBarrier();

  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));

  var has_pbr_hit = false;
  var local_pbr_idx = 0u;
  var pbr_rec = ReflPbrHitBookmark(
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    vec4<u32>(0u),
    vec4<u32>(0u),
  );

  if (ray_idx < ray_count) {
    let ray = refl_hwrt_rays[ray_idx];
    let origin = ray.origin_tmin.xyz;
    let tmin = ray.origin_tmin.w;
    let rd = ray.dir_tmax.xyz;
    let max_dist = ray.dir_tmax.w;
    let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
    let px_packed = (u32(tp.x) & 0xffffu) | ((u32(tp.y) & 0xffffu) << 16u);
    let init_rough = clamp(bitcast<f32>(ray.probe_info.w), 0.04, 1.0);
    let init_rough_q = (u32(saturate(init_rough) * 65535.0 + 0.5) & 0xffffu) << 16u;
    let cone_spread = max(init_rough * init_rough * 0.5, 0.015);
    let frame_u = u32(u_lumen.screen_frame.z);
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    let inst_len = arrayLength(&rt_instances);
    let tri_len = arrayLength(&rt_triangles);
    let base_seed = u32(tp.y) * 4096u + u32(tp.x);

    let near_tmax = select(
      max_dist,
      rt_clip_and_dither_near_field(
        origin,
        rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      ),
      u_lumen.far_field0.x > 0.5,
    );
    let hit = rt_trace_primary_masked(origin, rd, tmin, near_tmax, RT_MASK_OPAQUE_REFLECTION);

    var write_now = false;
    var traced_rad = vec3<f32>(0.0);
    var hit_dist = max_dist;
    var b_is_hit = false;

    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      // Lean Far-Field continuation without pulling Hit Lighting bindings into Stage 1.
      var ff_handled = false;
      if (u_lumen.far_field0.x > 0.5) {
        let ff_max = max(u_lumen.far_field0.z, near_tmax + 1.0);
        let ff_bias = max(u_lumen.far_field0.w, 0.05);
        let ff_tmin = max(near_tmax - 0.08, ff_bias);
        if (ff_tmin < ff_max) {
          let occ_only = u_lumen.far_field0.y > 0.5;
          let ff_flags = select(0x01u, 0x05u, occ_only);
          var ff_rq: ray_query;
          rayQueryInitialize(&ff_rq, far_field_tlas, RayDesc(ff_flags, RT_MASK_OPAQUE_REFLECTION, ff_tmin, ff_max, origin, rd));
          rayQueryProceed(&ff_rq);
          let ff_hit = rayQueryGetCommittedIntersection(&ff_rq);
          if (ff_hit.kind != RAY_QUERY_INTERSECTION_NONE) {
            ff_handled = true;
            hit_dist = ff_hit.t;
            b_is_hit = true;
            let ff_inst_idx = ff_hit.instance_custom_data;
            if (occ_only || ff_inst_idx >= arrayLength(&far_field_instances)) {
              write_now = true;
            } else {
              let ff_inst = far_field_instances[ff_inst_idx];
              let ff_pos = origin + rd * ff_hit.t;
              let sc_ff = lumen_eval_surface_cache_fast_ex(ff_inst, ff_hit.primitive_index, rd, ff_pos, tri_len);
              if (sc_ff.status > 0.5) {
                traced_rad = sc_ff.radiance;
                write_now = true;
              } else if (lighting_mode != 0u) {
                pbr_rec = ReflPbrHitBookmark(
                  vec4<f32>(origin, ff_hit.t),
                  vec4<f32>(rd, cone_spread),
                  vec4<u32>(ff_inst_idx, ff_hit.primitive_index, pack2x16unorm(ff_hit.barycentrics), px_packed),
                  vec4<u32>(ff_inst.ids.w, REFL_PBR_FLAG_FAR_FIELD | init_rough_q, ray.probe_info.z, bitcast<u32>(ff_max)),
                );
                local_pbr_idx = atomicAdd(&wg_pbr_hit_cnt, 1u);
                has_pbr_hit = true;
              } else {
                traced_rad = max(ff_inst.emissive_metallic.rgb, vec3<f32>(0.0));
                write_now = true;
              }
            }
          }
        }
      }
      if (!ff_handled) {
        hit_dist = min(max(max_dist, u_lumen.far_field0.z), 60000.0);
        traced_rad = lumen_sample_sky(rd, 0.0, t_sky_env, s_lin, u_lumen);
        write_now = true;
      }
    } else {
      hit_dist = hit.t;
      b_is_hit = true;
      let inst_idx = hit.instance_custom_data;
      if (inst_idx >= inst_len) {
        write_now = true;
      } else {
        let inst = rt_instances[inst_idx];
        let hit_pos = origin + rd * hit.t;
        let is_custom_surf = (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
        let custom_bin = select(RT_CUSTOM_BIN_NONE, rt_lookup_custom_bin(inst.ids.w), is_custom_surf);
        let want_sc =
          (lighting_mode == 0u) ||
          (lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE));
        if (want_sc) {
          let sc_fast = lumen_eval_surface_cache_fast_dist(inst, hit.primitive_index, rd, hit_pos, hit.t, tri_len);
          if (sc_fast.status < -0.5) {
            write_now = true;
          } else if (sc_fast.status > 0.5) {
            refl_emit_surface_cache_feedback(
              inst.tex_slots.w,
              sc_fast.card_idx,
              sc_fast.card_max_ext,
              hit_pos,
              hit.t,
              cone_spread,
              tp,
              frame_u,
            );
            traced_rad = sc_fast.radiance;
            write_now = true;
          }
        }
        if (!write_now) {
          var routed_custom = false;
          if (lighting_mode != 0u && custom_bin != RT_CUSTOM_BIN_NONE) {
            let packed_bin_meta =
              (custom_bin & 0xffffu) |
              ((u32(saturate(init_rough) * 255.0 + 0.5) & 0xffu) << 24u);
            let rec = RtCustomHitRecord(
              vec4<f32>(origin, hit.t),
              vec4<f32>(rd, cone_spread),
              vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), packed_bin_meta),
              vec4<u32>(u32(tp.x), u32(tp.y), base_seed, ray.probe_info.z),
              vec4<f32>(vec3<f32>(1.0), hit_dist),
              vec4<f32>(vec3<f32>(0.0), max_dist),
            );
            routed_custom = rt_enqueue_custom_hit(custom_bin, rec);
          }
          if (!routed_custom) {
            pbr_rec = ReflPbrHitBookmark(
              vec4<f32>(origin, hit.t),
              vec4<f32>(rd, cone_spread),
              vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), px_packed),
              vec4<u32>(inst.ids.w, init_rough_q, ray.probe_info.z, bitcast<u32>(max_dist)),
            );
            local_pbr_idx = atomicAdd(&wg_pbr_hit_cnt, 1u);
            has_pbr_hit = true;
          }
        }
      }
    }

    if (write_now) {
      refl_store_raw_fogged(tp, traced_rad, origin, rd, hit_dist, b_is_hit);
    }
  }

  workgroupBarrier();
  let local_total = atomicLoad(&wg_pbr_hit_cnt);
  if (lid.x == 0u && local_total > 0u) {
    wg_pbr_hit_base = atomicAdd(&s_pbr_hit_ctrl[0], local_total);
  }
  workgroupBarrier();

  if (has_pbr_hit) {
    let cap = min(atomicLoad(&s_pbr_hit_ctrl[1]), arrayLength(&s_pbr_hit_queue));
    let dst = wg_pbr_hit_base + local_pbr_idx;
    if (dst < cap) {
      s_pbr_hit_queue[dst] = pbr_rec;
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_shade_pbr_hits(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hit_idx = gid.x;
  let hit_count = min(s_pbr_hit_indirect[3], arrayLength(&s_pbr_hit_queue));
  if (hit_idx >= hit_count) {
    return;
  }

  let rec = s_pbr_hit_queue[hit_idx];
  let origin = rec.origin_hit_t.xyz;
  let hit_t = rec.origin_hit_t.w;
  let rd = rec.rd_cone.xyz;
  let cone_spread = rec.rd_cone.w;
  let inst_idx = rec.hit_geom.x;
  let prim_idx = rec.hit_geom.y;
  let bary = unpack2x16unorm(rec.hit_geom.z);
  let tp = vec2<i32>(i32(rec.hit_geom.w & 0xffffu), i32(rec.hit_geom.w >> 16u));
  let flags = rec.meta_flags.y & 0xffffu;
  let is_ff = (flags & REFL_PBR_FLAG_FAR_FIELD) != 0u;
  let init_rough = clamp(f32(rec.meta_flags.y >> 16u) * (1.0 / 65535.0), 0.04, 1.0);
  let jit = unpack2x16unorm(rec.meta_flags.z);
  let max_dist = bitcast<f32>(rec.meta_flags.w);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));

  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let max_bounces = clamp(u32(u_lumen.rc_origin1.w + 0.5), 1u, 2u);
  let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
  let frame_u = u32(u_lumen.screen_frame.z);
  let tri_len = arrayLength(&rt_triangles);
  let base_seed = u32(tp.y) * 4096u + u32(tp.x);

  var traced_rad = vec3<f32>(0.0);
  var inst_valid = false;
  var inst: SceneRtInstance;
  if (is_ff) {
    if (inst_idx < arrayLength(&far_field_instances)) {
      inst = far_field_instances[inst_idx];
      inst_valid = true;
    }
  } else if (inst_idx < arrayLength(&rt_instances)) {
    inst = rt_instances[inst_idx];
    inst_valid = true;
  }

  if (inst_valid) {
    let need_spec_surf = !is_ff && (cone_spread < 0.08);
    let surf = rt_eval_hit_surface(inst, prim_idx, bary, rd, hit_t, cone_spread, tri_len, need_spec_surf);
    if (surf.invalid_backface <= 0.5) {
      let hit_pos = origin + rd * hit_t;
      let hit_n = surf.world_normal;
      let hit_v = -rd;
      let hit_rough = clamp(surf.roughness, 0.04, 1.0);
      let next_path_rough = clamp(1.0 - (1.0 - init_rough) * (1.0 - hit_rough), 0.04, 1.0);
      let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);
      let ndv = clamp(dot(hit_n, hit_v), 0.001, 1.0);
      let one_m = 1.0 - ndv;
      let hit_fresnel = f0 + (vec3<f32>(1.0) - f0) * (one_m * one_m * one_m * one_m * one_m);
      let can_bounce =
        !is_ff &&
        (lighting_mode != 0u) &&
        (max_bounces > 1u) &&
        (next_path_rough < min(max_rough, 0.30)) &&
        ((surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u) &&
        max(hit_fresnel.x, max(hit_fresnel.y, hit_fresnel.z)) >= 0.045;

      traced_rad = lumen_eval_hit_lighting(
        hit_pos,
        hit_v,
        surf,
        hit_t,
        max_dist,
        stoch,
        select(base_seed, base_seed ^ 0x517cc1b7u, is_ff),
        !is_ff,
        !is_ff && !can_bounce,
      );

      // Coherent bounce-2 continuation for glossy/mirror primary hits.
      if (can_bounce) {
        var next_rd = reflect(rd, hit_n);
        if (hit_rough > 0.045) {
          let rnd = lumen_pcg3d(vec3<u32>(base_seed, 1u, frame_u));
          let u2 = vec2<f32>(rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
          let onb = lumen_onb(hit_n);
          let v_local = vec3<f32>(dot(hit_v, onb[0]), dot(hit_v, onb[1]), ndv);
          let h_local = sample_ggx_vndf(v_local, hit_rough * hit_rough, vec2<f32>(u2.x * 0.9, u2.y));
          let h_world = normalize(onb * h_local);
          let cand_rd = reflect(rd, h_world);
          if (dot(cand_rd, hit_n) > 0.01) {
            next_rd = normalize(cand_rd);
          }
        }
        next_rd = normalize(next_rd);
        let b2_origin = hit_pos + hit_n * (0.012 + hit_t * 0.0008);
        let b2_cone = max(cone_spread, hit_rough * hit_rough * 0.5);
        let b2_seed = base_seed ^ 0x9e3779b9u;
        let b2_near_tmax = select(
          max_dist,
          rt_clip_and_dither_near_field(
            b2_origin,
            next_rd,
            vec2<u32>(tp),
            u_lumen.far_field1.x,
            max_dist,
            u_lumen.far_field1.y,
            frame_u,
          ),
          u_lumen.far_field0.x > 0.5,
        );
        let b2_hit = rt_trace_primary_masked(b2_origin, next_rd, 0.006, b2_near_tmax, RT_MASK_OPAQUE_REFLECTION);
        if (b2_hit.kind == RAY_QUERY_INTERSECTION_NONE) {
          let ff = rt_trace_far_field_continuation(
            b2_origin,
            next_rd,
            b2_near_tmax,
            RT_MASK_OPAQUE_REFLECTION,
            b2_cone,
            b2_seed,
            false,
            stoch,
          );
          if (ff.w >= 0.0) {
            traced_rad += hit_fresnel * ff.rgb;
          } else {
            traced_rad += hit_fresnel * lumen_sample_sky(next_rd, 0.0, t_sky_env, s_lin, u_lumen);
          }
        } else {
          let b2_inst_idx = b2_hit.instance_custom_data;
          if (b2_inst_idx < arrayLength(&rt_instances)) {
            let b2_inst = rt_instances[b2_inst_idx];
            let b2_hit_pos = b2_origin + next_rd * b2_hit.t;
            var b2_done = false;
            let b2_is_custom = (b2_inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
            if (lighting_mode == 2u && b2_is_custom) {
              let sc_b2 = lumen_eval_surface_cache_fast_dist(b2_inst, b2_hit.primitive_index, next_rd, b2_hit_pos, b2_hit.t, tri_len);
              if (sc_b2.status < -0.5) {
                b2_done = true;
              } else if (sc_b2.status > 0.5) {
                traced_rad += hit_fresnel * sc_b2.radiance;
                b2_done = true;
              }
            }
            if (!b2_done) {
              let b2_surf = rt_eval_hit_surface(
                b2_inst,
                b2_hit.primitive_index,
                b2_hit.barycentrics,
                next_rd,
                b2_hit.t,
                b2_cone,
                tri_len,
                false,
              );
              if (b2_surf.invalid_backface <= 0.5) {
                let b2_rad = lumen_eval_hit_lighting(
                  b2_hit_pos,
                  -next_rd,
                  b2_surf,
                  b2_hit.t,
                  max_dist,
                  stoch,
                  b2_seed,
                  true,
                  true,
                );
                traced_rad += hit_fresnel * b2_rad;
              }
            }
          }
        }
      }
    }
  }

  refl_store_raw_fogged(tp, traced_rad, origin, rd, hit_t, true);
}
